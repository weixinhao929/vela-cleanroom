//! §4.12 亮度控制（实验性）：内置屏 `WmiMonitorBrightness(Methods)` +
//! 外接屏 DDC/CI（dxva2 `GetPhysicalMonitorsFromHMONITOR` + VCP 0x10）。
//!
//! # M5.3：硬件读写已下沉到 display-host
//!
//! DDC/CI 走显示器 I2C，硬件层面可以无限期不返回；WMI 在服务异常时也会长期
//! 阻塞。这段原来在主进程里，一块不响应的外接屏就能把状态权威一起拖住。现在
//! 硬件面（枚举 / 读 / 写）在 display-host，主进程保留**决策面**：
//!
//! - **300ms 重启式防抖**：拖动滑条期间的每一次 `set_brightness` 只刷新该屏的
//!   写入截止时刻，停顿 300ms 后才真正写一次（值 = 最后一次）。DDC/CI 写入普遍
//!   有 50–200ms 时滞且部分显示器连续写会丢帧，逐帧下发既慢又会丢。
//! - **物理屏 → 槽位映射**：槽位是 `monitor.rs` 的持久化概念（widget-N 与之
//!   一一对应），不是硬件事实，所以留在主进程。
//! - **失败降级不崩**：host 不可用 / DDC 不响应 / 写入失败都收敛为「该屏
//!   supported=false」或一条 `brightness:write-failed` 事件，绝不 panic。

use serde::Serialize;
use std::collections::HashMap;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};
use ts_rs::TS;

use tauri::Emitter;

use crate::command_result::{blocking_msg, CommandResult};
use crate::shared::host_supervisor;
use host_protocol::{DisplayEntry, HostKind, HostOp, HostOutcome};

/// DDC/CI 写入防抖窗口（重启式）：最后一次拖动后静默 300ms 才写。
const DEBOUNCE_DELAY: Duration = Duration::from_millis(300);

/// 一台显示器的亮度控制条目。
#[derive(Clone, Serialize, TS)]
#[ts(export, export_to = "../../src/types/bindings/")]
pub struct BrightnessMonitor {
    /// 稳定写入口标识：`wmi:<InstanceName>`（内置屏）或 `ddc:<\\.\DISPLAYN>#<物理监视器序号>`（外接屏）。
    pub key: String,
    /// widget 槽位（复用 monitor.rs 物理名映射；映射失败时 None）。
    pub slot: Option<u32>,
    /// 人读名称（显示器描述），空则由前端回退「显示器 N」。
    pub label: String,
    /// "internal"（WMI，笔记本内置屏）| "ddc"（DDC/CI，外接屏）。
    pub kind: String,
    /// 探测是否成功；false = 该屏显示「不支持」。
    pub supported: bool,
    /// 当前亮度 0–100（读不到时 None）。
    pub current: Option<u32>,
}

/* ================================================================== *
 * 防抖：纯状态机（注入时钟，可测）+ 常驻写入线程（condvar）。
 * ------------------------------------------------------------------ */

/// 重启式防抖核心。`set` 每次都把该 key 的截止时刻推到 `now + delay`，
/// 只有连续写入之间出现 ≥delay 的静默期，`pop_due` 才会弹出一项。
pub(crate) struct DebounceState {
    delay: Duration,
    pending: HashMap<String, (u32, Instant)>,
}

impl DebounceState {
    pub(crate) fn new(delay: Duration) -> Self {
        Self {
            delay,
            pending: HashMap::new(),
        }
    }

    pub(crate) fn set(&mut self, key: &str, value: u32, now: Instant) {
        self.pending
            .insert(key.to_string(), (value, now + self.delay));
    }

    /// 弹出全部已到期项 (key, 最后写入值)。
    pub(crate) fn pop_due(&mut self, now: Instant) -> Vec<(String, u32)> {
        let due: Vec<String> = self
            .pending
            .iter()
            .filter(|(_, (_, dl))| *dl <= now)
            .map(|(k, _)| k.clone())
            .collect();
        due.into_iter()
            .filter_map(|k| self.pending.remove(&k).map(|(v, _)| (k, v)))
            .collect()
    }

    pub(crate) fn next_deadline(&self) -> Option<Instant> {
        self.pending.values().map(|(_, dl)| *dl).min()
    }

    #[cfg(test)]
    pub(crate) fn is_empty(&self) -> bool {
        self.pending.is_empty()
    }
}

struct DebounceShared {
    queue: Mutex<DebounceState>,
    signal: Condvar,
}

/// 进程级防抖队列（含写入线程）。首次 set/list 时惰性启动。
static SHARED: std::sync::OnceLock<Arc<DebounceShared>> = std::sync::OnceLock::new();

fn shared(app: &tauri::AppHandle) -> Arc<DebounceShared> {
    SHARED
        .get_or_init(|| {
            let s = Arc::new(DebounceShared {
                queue: Mutex::new(DebounceState::new(DEBOUNCE_DELAY)),
                signal: Condvar::new(),
            });
            let writer = s.clone();
            let app2 = app.clone();
            // 写入线程常驻：等待到期项 → 逐个真正落硬件。DDC 单次写 50–200ms，
            // 在线程里做不阻塞命令路径。
            // RUST-7（第九轮审查）：spawn 失败此前被 let _ = 静默吞掉——
            // 队列永无人冲刷，亮度/对比度调节只进内存不落硬件；OnceLock 已
            // 初始化不会重试，必须留痕。
            if let Err(e) = std::thread::Builder::new()
                .name("brightness-debounce".to_string())
                .spawn(move || debounce_loop(writer, app2))
            {
                log::error!("brightness: spawn 防抖写入线程失败: {e}（亮度调节将无法落硬件）");
            }
            s
        })
        .clone()
}

fn debounce_loop(shared: Arc<DebounceShared>, app: tauri::AppHandle) {
    loop {
        // P3-10：单轮 panic 隔离——这条线程是常驻的，一旦 panic 退出，队列
        // 再也没有人冲刷（亮度/对比度只进内存不落硬件）。隔离后短暂让路再继续。
        let round = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            debounce_once(&shared, &app);
        }));
        if round.is_err() {
            log::error!("brightness: 防抖写入轮次 panic，已隔离并继续");
            std::thread::sleep(Duration::from_millis(200));
        }
    }
}

/// 单轮防抖：等最早到期 → 并行派发每屏写入 → 有界等待完成信号。
fn debounce_once(shared: &DebounceShared, app: &tauri::AppHandle) {
    {
        let mut guard = match shared.queue.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        // 等到「最早的截止时刻已过」或「新写入把截止时刻推后」。
        loop {
            let now = Instant::now();
            if guard.next_deadline().is_some_and(|dl| dl <= now) {
                break;
            }
            let wait = guard
                .next_deadline()
                .map(|dl| dl.saturating_duration_since(now))
                .unwrap_or(Duration::from_secs(3600));
            guard = match shared.signal.wait_timeout(guard, wait) {
                Ok((g, _)) => g,
                Err(p) => p.into_inner().0,
            };
        }
        let due = guard.pop_due(Instant::now());
        drop(guard);
        // P3（慢屏拖累全部）：DDC 写含「枚举 + 写前读 + 写」，一块不响应的
        // 外接屏可挂住数秒——此前串行执行，其它屏的防抖写入全部在队列里干等。
        // 改为每屏一线程并行执行；主循环最多等 2s 收完成信号，慢屏线程在后台
        // 自行收尾（跨进程调用最终会超时返回），不阻塞下一批派发。
        let (tx, rx) = std::sync::mpsc::channel::<()>();
        let deadline = Instant::now() + Duration::from_secs(2);
        let total = due.len();
        for (key, value) in due {
            let tx = tx.clone();
            let app = app.clone();
            // P3-10：spawn 失败不能把常驻防抖线程带走（此前 `std::thread::spawn`
            // 在资源耗尽时直接 panic）。失败即当本屏写入失败处理：留痕 + 通知
            // 前端该屏不可用 + 照常发完成信号，主循环继续等其余屏。
            let spawned = std::thread::Builder::new()
                .name("brightness-write".into())
                .spawn(move || {
                    if let Err(e) = execute_write(&key, value) {
                        log::warn!("brightness write failed for '{key}': {e}");
                        // 写失败（拔线 / HDR / 显示器不响应 / host 不可用）→
                        // 前端该屏标记「不支持」。
                        // R4-08：key 是显示器设备路径（`ddc:\\.\DISPLAYn#0` /
                        // `wmi:DISPLAY\…`），属本地硬件指纹——全局 `emit` 会把它
                        // 投给远程预览页（WebviewUrl::External）。消费者只有亮度
                        // 小组件（BrightnessWidget），按 widget-* 精确投递。
                        let _ = app.emit_filter(
                            "brightness:write-failed",
                            serde_json::json!({ "key": key, "error": e }),
                            |win| match win {
                                tauri::EventTarget::WebviewWindow { label }
                                | tauri::EventTarget::Webview { label }
                                | tauri::EventTarget::Window { label }
                                | tauri::EventTarget::AnyLabel { label } => {
                                    label.starts_with("widget-")
                                }
                                _ => false,
                            },
                        );
                    }
                    drop(tx); // 完成信号（载荷无关）
                });
            if let Err(e) = spawned {
                log::error!("brightness: 写线程 spawn 失败: {e}");
                // tx 已 move 进闭包；失败时闭包被丢弃 → 其 tx 随之 drop，
                // 完成信号已经发出，主循环不会卡死。
            }
        }
        drop(tx);
        let mut remaining = total;
        while remaining > 0 {
            // recv_deadline 尚不稳定（deadline_api）：按剩余时长 recv_timeout。
            match rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
                Ok(()) => remaining -= 1,
                Err(_) => break, // 全部完成（Disconnected）或到 2s 上限（Timeout）
            }
        }
    }
}

/* ================================================================== *
 * 硬件面：一律经 display-host（跨进程、带超时）。
 * ------------------------------------------------------------------ */

/// 真正落硬件：转给 display-host。key 的反解与校验都在 host 侧（单一来源），
/// 主进程只要求「写成功/失败」。
fn execute_write(key: &str, value: u32) -> Result<(), String> {
    match host_supervisor::call(
        HostKind::Display,
        &HostOp::SetBrightness {
            key: key.to_string(),
            value: value.min(100),
        },
        host_supervisor::CALL_TIMEOUT_DISPLAY_WRITE,
    )? {
        HostOutcome::Ok => Ok(()),
        other => Err(format!("display-host 意外应答: {other:?}")),
    }
}

/// 硬件枚举：转给 display-host，回来后再做槽位映射。
fn enumerate_blocking(app: &tauri::AppHandle) -> Result<Vec<BrightnessMonitor>, String> {
    let displays = match host_supervisor::call(
        HostKind::Display,
        &HostOp::ListDisplays,
        host_supervisor::CALL_TIMEOUT_DISPLAY_LIST,
    )? {
        HostOutcome::Displays { displays } => displays,
        other => return Err(format!("display-host 意外应答: {other:?}")),
    };

    // 槽位映射：物理矩形/名称 → slot（复用 monitor.rs 持久化映射）。host 给
    // 的 gdi 名与矩形是硬件事实；槽位是应用概念，不能下沉。
    let monitors = app
        .available_monitors()
        .map_err(|e| format!("无法枚举显示器: {e}"))?;
    let slotted = crate::monitor::resolve_monitor_slots(app, &monitors);
    let mut rect_to_slot: HashMap<(i32, i32, u32, u32), u32> = HashMap::new();
    let mut name_to_slot: HashMap<String, u32> = HashMap::new();
    for (slot, m) in &slotted {
        let p = m.position();
        let s = m.size();
        rect_to_slot.insert((p.x, p.y, s.width, s.height), *slot as u32);
        if let Some(n) = m.name() {
            name_to_slot.entry(n.clone()).or_insert(*slot as u32);
        }
    }

    let mut out: Vec<BrightnessMonitor> = displays
        .into_iter()
        .enumerate()
        .map(|(idx, entry)| map_entry(entry, idx, &rect_to_slot, &name_to_slot))
        .collect();

    out.sort_by_key(|m| (m.slot.unwrap_or(u32::MAX), m.label.clone()));
    Ok(out)
}

fn map_entry(
    entry: DisplayEntry,
    idx: usize,
    rect_to_slot: &HashMap<(i32, i32, u32, u32), u32>,
    name_to_slot: &HashMap<String, u32>,
) -> BrightnessMonitor {
    let slot = rect_to_slot
        .get(&(entry.x, entry.y, entry.width, entry.height))
        .or_else(|| name_to_slot.get(&entry.gdi))
        .copied();
    let label = if entry.label.is_empty() {
        format!("显示器 {}", slot.map(|s| s + 1).unwrap_or(idx as u32 + 1))
    } else {
        entry.label
    };
    BrightnessMonitor {
        key: entry.key,
        slot,
        label,
        kind: entry.kind,
        supported: entry.supported,
        current: entry.current,
    }
}

/* ================================================================== *
 * Tauri 命令（trusted_window 门控）。
 * ------------------------------------------------------------------ */

/// 枚举每台显示器的亮度控制通道与当前值。写入侧的防抖线程也随之惰性启动。
#[tauri::command]
pub async fn list_brightness_monitors(
    app: tauri::AppHandle,
    window: tauri::Window,
) -> CommandResult<Vec<BrightnessMonitor>> {
    crate::require_trusted(&window)?;
    shared(&app); // 确保防抖线程在首次使用时就绪
    let app2 = app.clone();
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]，JoinError 由 command_result
    // 统一翻译。
    blocking_msg(move || enumerate_blocking(&app2)).await
}

/// 防抖写入某屏亮度（0–100）。立即返回；真正落硬件在停顿 300ms 后。
///
/// key 的合法性由 display-host 判定（单一来源）；这里只做「非空」前置，
/// 免得把一条必然失败的空 key 排进防抖队列。
#[tauri::command]
pub fn set_brightness(
    app: tauri::AppHandle,
    window: tauri::Window,
    key: String,
    value: u8,
) -> Result<(), String> {
    crate::require_trusted(&window)?;
    if key.trim().is_empty() {
        return Err("亮度通道为空".to_string());
    }
    let sh = shared(&app);
    let mut guard = match sh.queue.lock() {
        Ok(g) => g,
        Err(p) => p.into_inner(),
    };
    guard.set(&key, value.min(100) as u32, Instant::now());
    drop(guard);
    sh.signal.notify_all();
    Ok(())
}

/* ================================================================== *
 * 测试：防抖时序（注入时钟 + 真实时钟冒烟）、槽位映射回退。
 * 硬件面（key 反解 / VCP 换算 / WMI 归一化）的测试随实现移到了
 * `crates/vela-hosts/src/display.rs`。
 * ------------------------------------------------------------------ */

#[cfg(test)]
mod tests {
    use super::*;

    fn ms(n: u64) -> Duration {
        Duration::from_millis(n)
    }

    #[test]
    fn debounce_burst_writes_once_after_quiet_period() {
        let mut st = DebounceState::new(ms(300));
        let t0 = Instant::now();
        // 连续拖动：5 次 set，间隔 40ms（模拟拖动帧）。
        for i in 0..5u32 {
            st.set("ddc:DISPLAY1#0", 20 + i, t0 + ms(u64::from(i) * 40));
        }
        // 静默不足 300ms：不写。
        assert!(st.pop_due(t0 + ms(160 + 299)).is_empty());
        // 最后一次 set 在 t=160，截止 t=460：此刻恰好到期，且只有一项、值=最后值。
        let due = st.pop_due(t0 + ms(460));
        assert_eq!(due, vec![("ddc:DISPLAY1#0".to_string(), 24u32)]);
        assert!(st.is_empty());
    }

    #[test]
    fn debounce_deadline_restarts_on_each_set() {
        let mut st = DebounceState::new(ms(300));
        let t0 = Instant::now();
        st.set("k", 10, t0);
        st.set("k", 20, t0 + ms(100));
        st.set("k", 30, t0 + ms(200));
        // 若是「首次启动」式防抖，t=300 就会写；重启式必须等到 t=500。
        assert!(st.pop_due(t0 + ms(499)).is_empty());
        assert_eq!(st.pop_due(t0 + ms(500)), vec![("k".to_string(), 30u32)]);
    }

    #[test]
    fn debounce_keys_are_independent() {
        let mut st = DebounceState::new(ms(100));
        let t0 = Instant::now();
        st.set("a", 1, t0);
        st.set("b", 2, t0 + ms(50));
        assert_eq!(st.pop_due(t0 + ms(100)), vec![("a".to_string(), 1u32)]);
        assert!(st.pop_due(t0 + ms(120)).is_empty());
        assert_eq!(st.pop_due(t0 + ms(150)), vec![("b".to_string(), 2u32)]);
    }

    #[test]
    fn entry_mapping_falls_back_to_index_label_and_rect_slot() {
        let mut rect = HashMap::new();
        rect.insert((1920, 0, 3840, 2160), 1u32);
        let names: HashMap<String, u32> = HashMap::new();

        // 矩形命中槽位 1 → 展示名回退为「显示器 2」（槽位 1 = 第二块屏）。
        let entry = DisplayEntry {
            key: r"ddc:\\.\DISPLAY2#0".into(),
            label: String::new(),
            kind: "ddc".into(),
            supported: false,
            current: None,
            gdi: r"\\.\DISPLAY2".into(),
            x: 1920,
            y: 0,
            width: 3840,
            height: 2160,
        };
        let mapped = map_entry(entry, 0, &rect, &names);
        assert_eq!(mapped.slot, Some(1));
        assert_eq!(mapped.label, "显示器 2");
        assert!(!mapped.supported);

        // 矩形与名称都不命中 → slot None，展示名回退到枚举序号 + 1。
        let entry = DisplayEntry {
            key: r"wmi:DISPLAY\X\1_0".into(),
            label: String::new(),
            kind: "internal".into(),
            supported: true,
            current: Some(50),
            gdi: String::new(),
            x: 0,
            y: 0,
            width: 0,
            height: 0,
        };
        let mapped = map_entry(entry, 2, &rect, &names);
        assert_eq!(mapped.slot, None);
        assert_eq!(mapped.label, "显示器 3");
    }
}
