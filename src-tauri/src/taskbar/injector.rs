//! 任务栏外观引擎的主进程半边（TB-INJECT / M5.4）。
//!
//! # 边界（M5.4 之后）
//!
//! 会话执行面（加载 DLL、建 TAP 管道、装钩子、握手、心跳判死、断连重连、
//! 拆除恢复、重启 explorer）已下沉到 **taskbar-host**。本文件保留决策面：
//!
//! - 配置权威与外观求值：`build_appearance_messages` 等纯函数在这里，配置来源
//!   是 `taskbar::current_config`；
//! - 每屏注册表（哪些任务栏窗口、在哪块屏）：窗口枚举是只读查询，留在主进程
//!   没有隔离收益，省掉了每次状态变化的一次跨进程往返；
//! - 每屏去重、预览挂起、重同步节流；
//! - **explorer 崩溃循环的判定**与状态文案：这是策略与用户可见状态，不是
//!   explorer 交互；
//! - 注入失败是终态（R1），恢复入口只有三个：用户重新应用、explorer 重启、
//!   应用重启。
//!
//! host 通过 `HostEvent` 上报 `Injecting / Ready / Disconnected / Failed`，
//! 本文件把事件投影成 [`set_phase`]，所以 `apply_config` 的「等就绪」仍是轮询
//! phase——只是相位来源从进程内变成了跨进程事件。
//!
//! # 生效链路
//!
//! [`apply_config`]（mod.rs `apply_taskbar_config` 调用）：enabled=false →
//! [`restore_all`]（host 侧 RestoreAll + 卸钩 + Idle）；enabled=true →
//! [`ensure_started`]（幂等：host 侧已在跑就只下发新外观表）→
//! [`send_appearance`] 按当前求值结果下发 ApplyAppearance /
//! SetBorderVisibility → 返回失败项列表。
//!
//! # 为什么 35s 握手的超时不在这里
//!
//! 握手发生在 host 内的注入线程里，`TaskbarEnsure` 只等「线程已起」；本文件
//! 用 `APPLY_WAIT_READY` 等 phase 变 Ready——两者是不同的问题，混成一个超时
//! 会让「注入慢」被误报成「host 挂了」。

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use host_protocol::{HostEvent, HostKind, HostOp};
use taskbar_common::protocol::TapMessage;

use crate::models::{TaskbarCapabilities, TaskbarPhase, TaskbarStatus};
use crate::shared::host_supervisor;
use crate::taskbar::detect::{self, TaskbarType};
use crate::taskbar::{self, StateResolution, TaskbarAccent, TaskbarAppearance, TaskbarSettings};

/* ================== 可调参数（锚点） ================== */

/// explorer 重启后等它把任务栏建完再重注入。
pub const REBUILD_SETTLE: Duration = Duration::from_millis(800);
/// 崩溃循环保护窗口（标杆 :1443-1456：30s）。
pub const CRASH_LOOP_WINDOW_MS: u64 = 30_000;
/// apply 等待注入就绪的上限（稳态下亚秒；首启注入通常 1-2s）。
pub const APPLY_WAIT_READY: Duration = Duration::from_secs(10);

/// 注入标记事件名（Local\ 命名空间 = 当前会话；存在即「本次为注入加载」）。
///
/// M5.4 起由 taskbar-host 创建；这里保留定义只因为**诊断日志与文档**仍按名
/// 引用它，且 DLL 侧的约定不能有两份措辞。
pub fn marker_event_name(explorer_pid: u32) -> String {
    format!(r"Local\velatap-inject-{explorer_pid}")
}

/// 墙钟毫秒（元数据/状态展示用；测试注入假值）。
///
/// 实现收敛到 [`crate::time_util`]（容错与单位不变）；`taskbar` 是 `pub mod`，
/// 这里保留 `now_ms` 这个名字的再导出，避免外部/测试侧的既有路径断掉。
pub use crate::time_util::now_unix_ms as now_ms;

/// 单调毫秒（自进程锚点）：崩溃窗口计时用。
///
/// 墙钟（SystemTime）在系统睡眠唤醒、NTP 校时、手动改钟下会跳变——用它算
/// 「30s 窗口」会在改钟后把正常重启误判成崩溃循环。
fn mono_ms() -> u64 {
    static ANCHOR: OnceLock<std::time::Instant> = OnceLock::new();
    ANCHOR
        .get_or_init(std::time::Instant::now)
        .elapsed()
        .as_millis() as u64
}

/* ================== 纯函数（单测锚点） ================== */

/// FNV-1a 64：DLL 内容指纹（仅变化检测用，非安全哈希；避免为此引依赖）。
pub fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in bytes {
        h ^= b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h
}

/// DLL 内容指纹（完整性职责，M2）：算法已上收 `host_protocol`（§3.12）——
/// 主进程算哈希、taskbar-host 加载前复核，同一份实现才能保证跨进程一致。
/// 这里再导出保持既有调用路径与单测不变。
pub use host_protocol::dll_hash64;

/// 崩溃循环判定：30s 窗口内 ≥2 次 TaskbarCreated（:1443-1456
/// 的「两次 explorer 重启间隔 <30s」语义收严为事件计数）。
pub fn is_crash_loop(created_ts_ms: &[u64], now: u64) -> bool {
    created_ts_ms
        .iter()
        .filter(|t| now.saturating_sub(**t) < CRASH_LOOP_WINDOW_MS)
        .count()
        >= 2
}

/// 降级（D7，UpgradeBlur）：blur 不可用时整体转 acrylic。
/// 返回 (外观, 是否降级)。
pub fn degrade_appearance(
    app: &TaskbarAppearance,
    caps: &TaskbarCapabilities,
) -> (TaskbarAppearance, bool) {
    if caps.supports_blur || app.accent != TaskbarAccent::Blur {
        return (app.clone(), false);
    }
    let mut out = app.clone();
    out.accent = TaskbarAccent::Acrylic;
    (out, true)
}

/// 一个 monitor 目标的一组下发消息（ApplyAppearance + SetBorderVisibility，
/// 顺序固定；每屏去重以这组消息整体为键）。
pub fn appearance_messages(monitor: u64, app: &TaskbarAppearance) -> Vec<TapMessage> {
    vec![
        TapMessage::ApplyAppearance {
            monitor,
            accent: app.accent.into(),
            color_abgr: app.color_abgr(),
            blur_radius: app.blur_radius,
        },
        TapMessage::SetBorderVisibility {
            monitor,
            visible: app.show_line,
        },
    ]
}

/// 由当前配置构造下发消息集（F-6 每屏）：每个目标 `(slot, monitor 线值)` 一组
/// [`appearance_messages`]。外观来源按优先级：
/// 1. 引擎已上报过该槽位 → 用其**当前状态键 + 命中规则**从（新）配置重取
///    外观（[`taskbar::appearance_for_slot_state`]：apply 时即时基线，不闪桌面态）；
/// 2. 无缓存（刚就绪 / 新屏）→ 该槽位生效配置的桌面态；
/// 3. 无槽位（注册表空 → 单条 monitor=0 广播）→ 基础配置桌面态。
///
/// 引擎随后的精确重求值（`request_reevaluate`）覆盖 1/2 的近似。
/// 返回 (消息集, 降级备注)。
pub fn build_appearance_messages(
    config: &TaskbarSettings,
    caps: &TaskbarCapabilities,
    targets: &[(Option<u32>, u64)],
    cached: &[(u32, StateResolution)],
) -> (Vec<TapMessage>, Vec<String>) {
    let inputs = taskbar::StateInputs::default();
    let mut msgs = Vec::with_capacity(targets.len() * 2);
    let mut degraded_any = false;
    for &(slot, monitor) in targets {
        let appearance = match slot {
            Some(s) => match cached.iter().find(|(k, _)| *k == s) {
                Some((_, res)) => taskbar::appearance_for_slot_state(
                    config,
                    s,
                    res.state,
                    res.matched_rule.as_deref(),
                ),
                None => taskbar::resolve_active_state_for_slot(config, &inputs, 0, s).appearance,
            },
            None => taskbar::resolve_active_state(config, &inputs, 0).appearance,
        };
        let (app, degraded) = degrade_appearance(&appearance, caps);
        degraded_any |= degraded;
        msgs.extend(appearance_messages(monitor, &app));
    }
    let mut notes = Vec::new();
    if degraded_any {
        notes.push("当前系统任务栏不支持 blur，已降级为 acrylic".to_string());
    }
    (msgs, notes)
}

/* ================== 每屏任务栏注册表（F-6 · TB-MONITOR） ================== */

/// 一台任务栏窗口的登记项。
/// - `hmonitor`：所在显示器（标杆 GetTaskbarMonitor cpp:1120-1164——对每台
///   显示器四边 `ABM_GETAUTOHIDEBAREX` 探测，自动隐藏任务栏停靠屏外时
///   `MonitorFromWindow` 会错；探不到回退 `MonitorFromWindow`）。同时是线协议
///   `ApplyAppearance.monitor` 的值（DLL 侧对任务栏 XAML 岛 `MonitorFromWindow`
///   得同值，见 protocol.rs）。
/// - `slot`：该显示器的稳定槽位（[`taskbar::state::monitor_entries`] 与
///   monitor.rs `monitor:slots` 几何对齐；覆盖表键 = [`taskbar::slot_key`]）。
///   None = HMONITOR 不在显示器表里（瞬时拓扑切换），只能收 monitor=0 广播。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TaskbarEntry {
    pub hwnd: isize,
    pub hmonitor: isize,
    pub slot: Option<u32>,
}

/// 任务栏 `(hwnd, hmonitor)` × 显示器 `(hmonitor, slot)` → 登记项（纯函数）。
/// hwnd 去重；同一槽位只保留先到的任务栏（病理：拓扑切换瞬间新旧并存）；
/// hmonitor=0 / 不在显示器表 → `slot=None`。
pub fn build_registry(taskbars: &[(isize, isize)], monitors: &[(isize, u32)]) -> Vec<TaskbarEntry> {
    let mut out: Vec<TaskbarEntry> = Vec::with_capacity(taskbars.len());
    for &(hwnd, hmonitor) in taskbars {
        if hwnd == 0 || out.iter().any(|e| e.hwnd == hwnd) {
            continue;
        }
        let slot = if hmonitor == 0 {
            None
        } else {
            monitors
                .iter()
                .find(|(m, _)| *m == hmonitor)
                .map(|(_, s)| *s)
        };
        if slot.is_some() && out.iter().any(|e| e.slot == slot) {
            continue;
        }
        out.push(TaskbarEntry {
            hwnd,
            hmonitor,
            slot,
        });
    }
    out
}

/// 下发目标（纯函数）：有槽位的登记项 → `(Some(slot), HMONITOR 线值)`，按槽位
/// 升序；一个都没有（注册表空 / 全部无槽位）→ 单条 `(None, 0)` 广播（对齐
/// 协议「0 = 全部任务栏」，逐屏语义退化为统一）。
pub fn send_targets(registry: &[TaskbarEntry]) -> Vec<(Option<u32>, u64)> {
    let mut out: Vec<(Option<u32>, u64)> = registry
        .iter()
        .filter_map(|e| e.slot.map(|s| (Some(s), e.hmonitor as u64)))
        .collect();
    if out.is_empty() {
        out.push((None, 0));
    }
    out.sort_by_key(|(s, _)| *s);
    out
}

static REGISTRY: Mutex<Vec<TaskbarEntry>> = Mutex::new(Vec::new());

/// 当前注册表快照。
pub fn registry_snapshot() -> Vec<TaskbarEntry> {
    REGISTRY.lock().unwrap_or_else(|p| p.into_inner()).clone()
}

/// 重枚举任务栏窗口并重建 HMONITOR / 槽位映射（注入就绪 / 显示器变化 /
/// 任务栏建毁 / 重置时调用）。**后台线程执行**：含向 explorer 的
/// `SHAppBarMessage` 跨进程调用，不得在消息窗 / 事件分发线程内直接调。
pub fn refresh_registry() -> Vec<TaskbarEntry> {
    let taskbars = enumerate_taskbars();
    let monitors: Vec<(isize, u32)> = taskbar::state::monitor_entries()
        .into_iter()
        .map(|m| (m.hmonitor, m.slot))
        .collect();
    let reg = build_registry(&taskbars, &monitors);
    log::info!(
        "taskbar: 每屏任务栏注册表 {} 台：{}",
        reg.len(),
        reg.iter()
            .map(|e| format!(
                "hwnd={:#x} monitor={:#x} slot={}",
                e.hwnd,
                e.hmonitor,
                e.slot.map_or("-".to_string(), |s| s.to_string())
            ))
            .collect::<Vec<_>>()
            .join("; ")
    );
    *REGISTRY.lock().unwrap_or_else(|p| p.into_inner()) = reg.clone();
    reg
}

fn hmonitor_for_slot(slot: u32) -> Option<isize> {
    REGISTRY
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .iter()
        .find(|e| e.slot == Some(slot))
        .map(|e| e.hmonitor)
}

/// 每屏上次求值缓存（slot → 分辨率；引擎 apply 回调写入）：apply / 重连 /
/// 注册表刷新时即时基线的来源（[`build_appearance_messages`] 规则 1）。
/// Vec 而非 HashMap：`static` 需 const 构造，显示器 ≤16 台线性查找足够。
static LAST_RESOLUTIONS: Mutex<Vec<(u32, StateResolution)>> = Mutex::new(Vec::new());

fn remember_resolution(slot: u32, res: &StateResolution) {
    let mut cache = LAST_RESOLUTIONS.lock().unwrap_or_else(|p| p.into_inner());
    match cache.iter_mut().find(|(k, _)| *k == slot) {
        Some(entry) => entry.1 = res.clone(),
        None => cache.push((slot, res.clone())),
    }
}

fn last_resolutions() -> Vec<(u32, StateResolution)> {
    LAST_RESOLUTIONS
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clone()
}

fn clear_resolutions() {
    LAST_RESOLUTIONS
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clear();
}

/// 每屏去重缓存：`monitor` → 上次成功下发的消息组。
///
/// M5.4 前它在注入引擎的 `EngineShared` 里；引擎搬走后这个缓存属于**决策面**
/// （「这屏的外观算出来没变」只有算了才知道），所以留在主进程。Vec 而非
/// HashMap：与 LAST_RESOLUTIONS 同因（`static` 需 const 构造）。
static LAST_SENT: Mutex<Vec<(u64, Vec<TapMessage>)>> = Mutex::new(Vec::new());

fn cached_sent(monitor: u64) -> Option<Vec<TapMessage>> {
    LAST_SENT
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .iter()
        .find(|(m, _)| *m == monitor)
        .map(|(_, msgs)| msgs.clone())
}

fn store_sent(monitor: u64, msgs: Vec<TapMessage>) {
    let mut cache = LAST_SENT.lock().unwrap_or_else(|p| p.into_inner());
    match cache.iter_mut().find(|(m, _)| *m == monitor) {
        Some(entry) => entry.1 = msgs,
        None => cache.push((monitor, msgs)),
    }
}

/// 清空每屏去重缓存：注入重建 / 重连成功后必须重发外观（对端已经回到默认）。
fn clear_sent() {
    LAST_SENT.lock().unwrap_or_else(|p| p.into_inner()).clear();
}

/// 把消息按 monitor 分组并按需去重后交给 host。
///
/// 返回实际下发的**组**数（0 = 全部命中缓存）。任何一组发送失败都清空缓存
/// 并把错误上抛——写入失败说明会话已不可用，重连后必须整套重发。
///
/// `wait_reply` 区分两种调用面：apply / 预览要等 host 确认（结果影响
/// `store_config` 的「已生效」前提）；状态机回调不等（它跑在求值线程上，
/// 跨进程往返会拖住状态切换）。
fn dispatch_messages(msgs: Vec<TapMessage>, wait_reply: bool) -> Result<usize, String> {
    let mut groups: Vec<(u64, Vec<TapMessage>)> = Vec::new();
    for msg in msgs {
        let Some(monitor) = message_monitor(&msg) else {
            log::debug!("taskbar: 跳过不带 monitor 目标的消息 {msg:?}");
            continue;
        };
        match groups.last_mut() {
            Some((m, list)) if *m == monitor => list.push(msg),
            _ => groups.push((monitor, vec![msg])),
        }
    }
    let mut pending: Vec<TapMessage> = Vec::new();
    let mut sent_groups = 0usize;
    for (monitor, group) in &groups {
        if cached_sent(*monitor).as_ref() == Some(group) {
            continue;
        }
        sent_groups += 1;
        pending.extend(group.iter().cloned());
    }
    if pending.is_empty() {
        return Ok(0);
    }
    let op = HostOp::TaskbarSend {
        messages: pending.clone(),
    };
    // P2-13：DLL 侧单帧写超时 2s，多屏逐帧写会超过固定 8s。按消息数给预算，
    // 上限 60s，避免「host 还在写、主进程先判失败并清 LAST_SENT」。
    let send_timeout = std::time::Duration::from_secs(
        (host_supervisor::CALL_TIMEOUT_TASKBAR_SEND.as_secs()
            + (pending.len() as u64).saturating_mul(2))
        .min(60),
    );
    let result = if wait_reply {
        host_supervisor::call(HostKind::Taskbar, &op, send_timeout).map(|_| ())
    } else {
        host_supervisor::post(HostKind::Taskbar, &op)
    };
    match result {
        Ok(()) => {
            for (monitor, group) in groups {
                store_sent(monitor, group);
            }
            Ok(sent_groups)
        }
        Err(e) => {
            // 发送失败 = 会话不可用：清空缓存让重连后的重发不会误判「没变化」。
            clear_sent();
            Err(format!("任务栏外观下发失败: {e}"))
        }
    }
}

/// 消息的 monitor 目标（仅 ApplyAppearance / SetBorderVisibility 携带）。
fn message_monitor(msg: &TapMessage) -> Option<u64> {
    match msg {
        TapMessage::ApplyAppearance { monitor, .. }
        | TapMessage::SetBorderVisibility { monitor, .. } => Some(*monitor),
        _ => None,
    }
}

/// STATE 引擎 apply 回调（引擎线程；防抖 + 去重后每屏**变化**才到这里，分辨率
/// 已按该屏生效配置求得）：缓存 → 查注册表取该槽位 HMONITOR → 下发。未就绪 /
/// 槽位未登记只缓存——就绪或注册表刷新后的重应用补发。
fn on_state_resolved(slot: u32, res: &StateResolution) {
    remember_resolution(slot, res);
    // F-8 预览挂起（TB-POLISH 接缝）：预览会话期间状态机的实时输出不下发，
    // 否则预览期间切一次窗口就会把预览外观顶掉（预览与真实状态切换打架）。
    // 缓存照常更新——预览结束（Restore 按真实配置强制重发）后回到正确状态。
    if crate::taskbar::preview_hold_active() {
        return;
    }
    let cell = phase_cell();
    if cell.phase != TaskbarPhase::Ready {
        return;
    }
    let Some(caps) = cell.caps else {
        return;
    };
    let Some(hmon) = hmonitor_for_slot(slot) else {
        log::debug!("taskbar: 槽位 {slot} 尚无任务栏登记，待注册表刷新后补发");
        return;
    };
    let (app, _) = degrade_appearance(&res.appearance, &caps);
    let monitor = hmon as u64;
    match dispatch_messages(appearance_messages(monitor, &app), false) {
        Ok(1) => log::info!(
            "taskbar: 下发 slot={slot} monitor={monitor:#x} state={:?} accent={:?}",
            res.state,
            app.accent
        ),
        Ok(_) => {}
        Err(e) => log::warn!("taskbar: slot={slot} 下发失败: {e}"),
    }
}

static STATE_BRIDGE_INSTALLED: AtomicBool = AtomicBool::new(false);

/// 一次性接线（首次就绪时）：引擎 apply 回调 → 每屏下发；任务栏窗口建毁 →
/// 注册表重同步；启动状态检测。检测线程**进程生命周期内常驻**：模块关闭时
/// 引擎 evaluate 按 `enabled=false` 自行静默，不走 stop/start（避免 RUNNING
/// 闸的停启竞态）。
fn install_state_bridge_once() {
    if STATE_BRIDGE_INSTALLED.swap(true, Ordering::SeqCst) {
        return;
    }
    taskbar::state::set_apply_callback(Some(Arc::new(on_state_resolved)));
    struct TrayLifecycle;
    impl taskbar::win_event::TrayWindowEventCallback for TrayLifecycle {
        fn on_tray_window_created(&self, _hwnd: isize) {
            schedule_resync("任务栏窗口创建", REGISTRY_SETTLE);
        }
        fn on_tray_window_destroyed(&self, _hwnd: isize) {
            schedule_resync("任务栏窗口销毁", REGISTRY_SETTLE);
        }
    }
    taskbar::win_event::register_tray_window_callback(Arc::new(TrayLifecycle));
    taskbar::start_state_detection();
}

/// 注入 / 重连就绪后的每屏接线：刷新注册表 → 一次性装桥 → 清每屏去重 →
/// 即时基线（缓存 / 桌面）→ 请引擎全量重求值（精确状态覆盖基线）。
fn on_ready() {
    refresh_registry();
    clear_sent();
    install_state_bridge_once();
    let _ = apply_current_config();
    taskbar::state::request_reevaluate();
}

/// P2-3：就绪接线串行合并。worker 先排空积压信号，再跑一轮 on_ready；
/// on_ready 期间到达的新信号让循环再跑一轮（只保留最新一轮的效果）。
fn schedule_on_ready() {
    static READY_TX: std::sync::OnceLock<std::sync::mpsc::Sender<()>> = std::sync::OnceLock::new();
    static READY_WORKER: AtomicBool = AtomicBool::new(false);
    let tx = READY_TX.get_or_init(|| {
        let (tx, rx) = std::sync::mpsc::channel::<()>();
        let spawned = std::thread::Builder::new()
            .name("vela-tap-ready".to_string())
            .spawn(move || {
                while rx.recv().is_ok() {
                    while rx.try_recv().is_ok() {}
                    if std::panic::catch_unwind(std::panic::AssertUnwindSafe(on_ready)).is_err() {
                        log::error!("taskbar: on_ready panic（worker 继续）");
                    }
                }
            });
        READY_WORKER.store(spawned.is_ok(), Ordering::SeqCst);
        if spawned.is_err() {
            log::error!("taskbar: spawn 就绪接线线程失败（改为事件线程同步执行）");
        }
        tx
    });
    if READY_WORKER.load(Ordering::SeqCst) {
        let _ = tx.send(());
    } else {
        on_ready();
    }
}

/// 任务栏窗口建毁后等 explorer 建完再重枚举（比 explorer 整体重启的
/// [`REBUILD_SETTLE`] 短）。
pub const REGISTRY_SETTLE: Duration = Duration::from_millis(400);

/// 重同步进行中闸（整轮串行：settle 期间合并重复请求，且闸门一直握到本轮
/// 重枚举 + 下发结束——R6-06：此前在 refresh_registry 之前就放开，重建窗口里
/// 可以并发起多份重同步，每份都要进一次 `SHAppBarMessage`（同步跨进程、无超时））。
static RESYNCING: AtomicBool = AtomicBool::new(false);

/// RESYNCING 的 RAII 释放：线程体 panic 展开时也必然复位。否则闸门永久为真，
/// 之后所有热插拔 / 任务栏建毁的重同步都被静默吞掉（外观停在旧拓扑上）。
struct ResyncGate;

impl Drop for ResyncGate {
    fn drop(&mut self) {
        RESYNCING.store(false, Ordering::SeqCst);
    }
}

/// 注册表重同步（F-6 热插拔：显示器拓扑变化 / 任务栏窗口建毁）：settle →
/// 重枚举映射 → 清每屏去重 → 按缓存 / 桌面基线重应用 → 请引擎全量重求值
/// （新屏按其生效配置——统一或覆盖——拿到精确状态）。后台线程执行，回调
/// 线程不阻塞；模块未启用直接忽略。
fn schedule_resync(reason: &'static str, settle: Duration) {
    if phase_cell().phase == TaskbarPhase::Idle {
        return;
    }
    if RESYNCING.swap(true, Ordering::SeqCst) {
        return;
    }
    let spawned = std::thread::Builder::new()
        .name("vela-tap-resync".to_string())
        .spawn(move || {
            // 闸门覆盖整轮重活（settle + 重枚举 + 下发），见 RESYNCING 的注释。
            let _gate = ResyncGate;
            std::thread::sleep(settle);
            log::info!("taskbar: {reason}，重同步每屏任务栏注册表");
            refresh_registry();
            clear_sent();
            if phase_cell().phase == TaskbarPhase::Ready {
                let _ = apply_current_config();
                taskbar::state::request_reevaluate();
            }
        })
        .is_ok();
    if !spawned {
        RESYNCING.store(false, Ordering::SeqCst);
    }
}

/// win_watcher `WM_DISPLAYCHANGE` 挂点（F-6 热插拔；消息窗线程调用，只排后台
/// 重同步）。STATE 引擎同时收到同一事件做自己的显示器重建。
pub fn on_display_change() {
    schedule_resync("显示器拓扑变化", REBUILD_SETTLE);
}

/* ================== DLL 定位与解包（§1.4） ================== */

/// 附加搜索根（tauri resource 目录，start 时注入）。
static EXTRA_DLL_DIR: OnceLock<Option<PathBuf>> = OnceLock::new();

/// 定位随应用分发的 velatap.dll：exe 同目录（dev：target/debug；bundle 布局
/// 由 TB-TAP/TB-DOCS 定）→ deps 上一级（cargo test 进程在 target/debug/deps）
/// → resource 目录。找不到返回 None（DLL 未交付时注入报 Failed）。
pub fn locate_dll() -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("velatap.dll"));
            if let Some(parent) = dir.parent() {
                candidates.push(parent.join("velatap.dll"));
            }
        }
    }
    if let Some(Some(res)) = EXTRA_DLL_DIR.get() {
        candidates.push(res.join("velatap.dll"));
    }
    candidates.into_iter().find(|p| p.is_file())
}

/// 解包根：`%TEMP%\vela\tap`。
pub fn tap_root() -> PathBuf {
    std::env::temp_dir().join("vela").join("tap")
}

/// DLL 解包：`%TEMP%\vela\tap\<sha256 前 8 字节 hex>\velatap.dll`。同哈希复用
/// （内容未变不复制），但复用前**重算内容哈希**——目录在用户可写的 `%TEMP%`，
/// 文件可能被替换 / 损坏，不校验就会原样交给 host 注入 explorer（§5.4）。
/// 哈希变了落新目录——旧 explorer 仍占用旧目录也不影响新版本。
pub fn unpack_dll(src: &Path, hash: u64) -> Result<PathBuf, String> {
    let dir = tap_root().join(format!("{hash:016x}"));
    let dst = dir.join("velatap.dll");
    if dst.is_file() {
        let intact = std::fs::read(&dst)
            .map(|bytes| dll_hash64(&bytes) == hash)
            .unwrap_or(false);
        if intact {
            return Ok(dst);
        }
        log::warn!(
            "taskbar: 已解包的 velatap.dll 哈希不符（{}），重新复制",
            dst.display()
        );
        if let Err(e) = std::fs::remove_file(&dst) {
            return Err(format!(
                "已解包的 velatap.dll 校验失败且无法替换（{e}），请重启资源管理器后重试"
            ));
        }
    }
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("创建 DLL 解包目录失败（{}）: {e}", dir.display()))?;
    std::fs::copy(src, &dst)
        .map_err(|e| format!("复制 velatap.dll 到 {} 失败: {e}", dst.display()))?;
    Ok(dst)
}

/* ================== 注入元数据（恢复线 4 / F-10） ================== */

/// 上次成功注入的记录（`%TEMP%\vela\tap\metadata.json`）。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InjectMetadata {
    pub dll_hash: u64,
    pub protocol_version: u32,
    pub explorer_pid: u32,
    pub ts_ms: u64,
}

pub fn metadata_path() -> PathBuf {
    tap_root().join("metadata.json")
}

/// 容错读取（坏 JSON / 缺文件 → None）。
pub fn read_metadata() -> Option<InjectMetadata> {
    let text = std::fs::read_to_string(metadata_path()).ok()?;
    serde_json::from_str(&text).ok()
}

/// best-effort 写入（失败只记日志——元数据仅用于升级提示，不做正确性依赖）。
pub fn write_metadata(meta: &InjectMetadata) {
    let write = || -> Result<(), String> {
        std::fs::create_dir_all(tap_root()).map_err(|e| e.to_string())?;
        let text = serde_json::to_string_pretty(meta).map_err(|e| e.to_string())?;
        std::fs::write(metadata_path(), text).map_err(|e| e.to_string())
    };
    if let Err(e) = write() {
        log::warn!("taskbar: 写入注入元数据失败: {e}");
    }
}

/// 升级残留提示（恢复线 4）：上次注入的 DLL 哈希 ≠ 当前、且 explorer 仍
/// 挂着 velatap.dll → 提示重启资源管理器（D6：不主动杀）。当前 DLL 缺失
/// （TB-TAP 未交付）时静默跳过。
pub fn residual_hint(
    recorded: Option<InjectMetadata>,
    current_dll: Option<&Path>,
) -> Option<String> {
    let meta = recorded?;
    let src = current_dll?;
    let cur_hash = dll_hash64(&std::fs::read(src).ok()?);
    if cur_hash == meta.dll_hash {
        return None;
    }
    if !explorer_has_velatap() {
        return None; // 旧进程已不在（explorer 已重启过），无需提示。
    }
    Some(STALE_RESIDENT_HINT.to_string())
}

/// 旧版本 DLL 仍驻留 explorer 时的统一文案（启动提示与注入拒绝共用）。
pub const STALE_RESIDENT_HINT: &str =
    "检测到旧版本的任务栏 DLL 仍在资源管理器中，建议重启资源管理器以完成升级";

/// 崩溃循环保护触发时的统一文案（on_taskbar_created 与 set_phase 机器码推导
/// 共用——P1-2：该 reason 原先没有稳定 code，前端只能比对中文文案）。
pub const CRASH_LOOP_HINT: &str = "检测到资源管理器频繁重启，已暂停任务栏自定义";

/// explorer 是否仍挂着 velatap.dll（升级残留检测）。
///
/// 这是**只读模块枚举**：与窗口查询同类，留在主进程没有隔离收益，而且它要在
/// host 还没起来时就能用（启动提示先于任何注入）。
pub fn explorer_has_velatap() -> bool {
    resident_velatap_path().is_some()
}

/// explorer 内已驻留的 velatap.dll 完整路径（None = 未驻留）。
///
/// §3.12：与 host 侧 `resident_velatap_path` **有意保留两份**——差异不只是错误
/// 处理（主进程用 `win_shell` / `win_probe`，host 直接 `FindWindowW`），更是
/// 跨进程边界：主进程这份要在 host 尚未启动时可用（启动提示先于任何注入），
/// host 那份要能在自己的会话里独立复核。合成一个 windows-only helper crate
/// 会把 `windows` 依赖推进协议层，收益不抵这层边界。
#[cfg(windows)]
fn resident_velatap_path() -> Option<PathBuf> {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Module32FirstW, Module32NextW, MODULEENTRY32W, TH32CS_SNAPMODULE,
    };

    // SAFETY: 只读快照 + 只读查询；快照句柄在使用后关闭。
    unsafe {
        let tray = crate::win_shell::find_main_tray()?;
        let pid = crate::win_probe::hwnd_pid(tray)?;
        let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPMODULE, pid).ok()?;
        let mut entry = MODULEENTRY32W {
            dwSize: std::mem::size_of::<MODULEENTRY32W>() as u32,
            ..Default::default()
        };
        let mut found: Option<PathBuf> = None;
        if Module32FirstW(snapshot, &mut entry).is_ok() {
            loop {
                let end = entry
                    .szModule
                    .iter()
                    .position(|&c| c == 0)
                    .unwrap_or(entry.szModule.len());
                let name = String::from_utf16_lossy(&entry.szModule[..end]);
                if name.eq_ignore_ascii_case("velatap.dll") {
                    let end = entry
                        .szExePath
                        .iter()
                        .position(|&c| c == 0)
                        .unwrap_or(entry.szExePath.len());
                    found = Some(PathBuf::from(String::from_utf16_lossy(
                        &entry.szExePath[..end],
                    )));
                    break;
                }
                if Module32NextW(snapshot, &mut entry).is_err() {
                    break;
                }
            }
        }
        let _ = CloseHandle(snapshot);
        found
    }
}

#[cfg(not(windows))]
fn resident_velatap_path() -> Option<PathBuf> {
    None
}

/* ================== 引擎状态（PHASE，由 host 事件驱动） ================== */

/// 状态机（F-10）：Idle→Injecting→Ready/Failed(reason)/Degraded(reason)；
/// 迁移即 emit `taskbar:status`（经 mod.rs EVENTS 区）。
///
/// M5.4 起相位由 taskbar-host 的事件投影而来（[`register_host_events`]），
/// 本进程不再自己跑注入线程。
#[derive(Debug, Clone, PartialEq, Eq)]
struct PhaseCell {
    phase: TaskbarPhase,
    reason: Option<String>,
    /// 与 reason 配对的稳定机器码（见 set_phase 内的推导），前端据此挂动作。
    code: Option<String>,
    taskbar_type: TaskbarType,
    caps: Option<TaskbarCapabilities>,
}

impl PhaseCell {
    fn initial() -> Self {
        PhaseCell {
            phase: TaskbarPhase::Idle,
            reason: None,
            code: None,
            taskbar_type: TaskbarType::Unknown,
            caps: None,
        }
    }
}

static PHASE: Mutex<Option<PhaseCell>> = Mutex::new(None);

fn phase_cell() -> PhaseCell {
    PHASE
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clone()
        .unwrap_or_else(PhaseCell::initial)
}

/// 状态迁移 + 变化即 emit。emit 走 mod.rs `emit_status`（start 之前为
/// 安全 no-op）。reason 同时推导稳定机器码 `code`（不随文案/i18n 变化），
/// 前端据此挂专属动作（`stale_dll_resident` → 一键/自动重启资源管理器），
/// 而不是比对中文文案。
fn set_phase(phase: TaskbarPhase, reason: Option<String>) {
    let code = match reason.as_deref() {
        Some(STALE_RESIDENT_HINT) => Some("stale_dll_resident".to_string()),
        Some(CRASH_LOOP_HINT) => Some("explorer_crash_loop".to_string()),
        // P2-16：0.4.7 的抖动终态此前只有文案，设置页无法机器识别。
        Some(host_protocol::TASKBAR_FLAPPING_REASON) => Some("taskbar_flapping".to_string()),
        _ => None,
    };
    let mut guard = PHASE.lock().unwrap_or_else(|p| p.into_inner());
    let cell = guard.get_or_insert_with(PhaseCell::initial);
    if cell.phase != phase || cell.reason != reason || cell.code != code {
        cell.phase = phase;
        cell.reason = reason.clone();
        cell.code = code;
        log::info!("taskbar: phase → {phase:?} reason={reason:?}");
        let status = status_snapshot_locked(cell);
        drop(guard);
        taskbar::emit_status(status);
    }
}

fn set_caps(caps: TaskbarCapabilities, taskbar_type: TaskbarType) {
    {
        let mut guard = PHASE.lock().unwrap_or_else(|p| p.into_inner());
        let cell = guard.get_or_insert_with(PhaseCell::initial);
        cell.caps = Some(caps.clone());
        cell.taskbar_type = taskbar_type;
    }
    /* 托盘「自定义任务栏外观」勾选项跟随能力位（2026-10-19）：Win10 经典
    任务栏 path = "none" 时禁用，避免「点完勾选闪一下就回弹、无任何提示」。
    与设置页 TaskbarPage 的整块禁用同一口径。句柄未挂上时内部 no-op。 */
    crate::tray::set_taskbar_menu_supported(!matches!(caps.path, crate::models::TaskbarPath::None));
    taskbar::emit_capabilities(caps);
}

fn status_snapshot_locked(cell: &PhaseCell) -> TaskbarStatus {
    TaskbarStatus {
        phase: cell.phase,
        reason: cell.reason.clone(),
        code: cell.code.clone(),
        taskbar_type: cell.taskbar_type,
        protocol_version: taskbar_common::protocol::PROTOCOL_VERSION,
    }
}

/* ================== 崩溃循环（策略留在主进程） ================== */

/// 全量重建重入保护（m_ResettingState）。
static REBUILDING: AtomicBool = AtomicBool::new(false);
/// TaskbarCreated 时间戳（崩溃循环窗口判定）。
static CREATED_TS: Mutex<Vec<u64>> = Mutex::new(Vec::new());

/// P1-2（审计修复）：计划内 explorer 重启的豁免计数。restart_explorer 是本
/// 应用的正规路径（升级残留闭环 / 设置页按钮 / 升级自动重启），其后的
/// TaskbarCreated 是「我们安排的重启」而非崩溃。
///
/// P3-11：豁免带登记时刻（`mono_ms`），过期作废——单屏环境一次计划重启
/// 登记 2 个、实际只消耗 1 个，残留的那 1 个此前永不过期，会让下一次真实
/// 崩溃被静默跳过一次计数。
static PLANNED_RESTARTS: Mutex<(u32, u64)> = Mutex::new((0, 0));

/// P3-11：豁免有效窗口（覆盖主副屏任务栏的 TaskbarCreated 广播窗口）。
pub const PLANNED_RESTART_WINDOW_MS: u64 = 30_000;

/// 登记计划内重启豁免（每次 2 个：主屏 + 可能的副屏）。
fn grant_planned_restarts(now_mono: u64) {
    *PLANNED_RESTARTS.lock().unwrap_or_else(|p| p.into_inner()) = (2, now_mono);
}

/// 消耗一个计划内豁免；过期残留整体作废。纯逻辑封装，单测覆盖。
fn take_planned_exemption(now_mono: u64) -> bool {
    let mut guard = PLANNED_RESTARTS.lock().unwrap_or_else(|p| p.into_inner());
    if guard.0 == 0 {
        return false;
    }
    if now_mono.saturating_sub(guard.1) > PLANNED_RESTART_WINDOW_MS {
        guard.0 = 0;
        return false;
    }
    guard.0 -= 1;
    true
}

/* ================== host 会话操作 ================== */

/// 恢复回调注册闸（win_watcher 的注册表是只增的，进程内只注册一次）。
static CALLBACK_REGISTERED: AtomicBool = AtomicBool::new(false);

fn register_recovery_callback_once() {
    if CALLBACK_REGISTERED.swap(true, Ordering::SeqCst) {
        return;
    }
    struct Recovery;
    impl taskbar::win_watcher::SystemEventCallback for Recovery {
        fn on_taskbar_created(&self) {
            // 消息窗线程内：本函数只做记账与转后台线程（回调不得阻塞）。
            on_taskbar_created();
        }
        fn on_display_change(&self) {
            // F-6 热插拔：只排后台重同步（settle → 重枚举 → 重应用）。
            on_display_change();
        }
    }
    taskbar::win_watcher::register_callback(Arc::new(Recovery));
}

/// explorer 重启（恢复线 3）：崩溃循环判定 + 全量重建。
///
/// 判定留在主进程的理由：它要跨多次事件累计时间戳、要在用户可见状态条上给出
/// 「已暂停任务栏自定义」的理由，还要尊重「我们安排的重启」豁免——全是策略，
/// 不是 explorer 交互。真正的重建动作（拆会话 + 重注入）经 host 执行。
pub fn on_taskbar_created() {
    // 先查启用再计数：模块关闭时 explorer 重启与我们无关（没有注入就没有
    // 因注入引发的崩溃循环），不该进重建，也不污染崩溃时间窗。
    if phase_cell().phase == TaskbarPhase::Idle {
        log::info!("taskbar: explorer（重）启动但模块未启用，跳过重建");
        return;
    }
    let now = mono_ms();
    // P1-2：计划内重启豁免——见 PLANNED_RESTARTS 注释。仅跳过崩溃计数，
    // 重建照常（注入的会话必须重新建立）。
    if take_planned_exemption(now) {
        log::info!("taskbar: 计划内 explorer 重启的 TaskbarCreated，跳过崩溃计数");
    } else {
        let crashed = {
            let mut ts = CREATED_TS.lock().unwrap_or_else(|p| p.into_inner());
            ts.push(now);
            ts.retain(|t| now.saturating_sub(*t) < CRASH_LOOP_WINDOW_MS * 2);
            is_crash_loop(&ts, now)
        };
        if crashed {
            // 崩溃循环保护（标杆 :1443-1456；不弹系统对话框，用状态事件）。
            CREATED_TS.lock().unwrap_or_else(|p| p.into_inner()).clear();
            log::error!("taskbar: 30s 内 explorer 两次重启——自动停用任务栏模块");
            teardown();
            set_phase(TaskbarPhase::Degraded, Some(CRASH_LOOP_HINT.to_string()));
            return;
        }
    }
    if REBUILDING.swap(true, Ordering::SeqCst) {
        log::info!("taskbar: 重建进行中，跳过重入（m_ResettingState 语义）");
        return;
    }
    let spawned = std::thread::Builder::new()
        .name("vela-tap-rebuild".to_string())
        .spawn(|| {
            // 等 explorer 把任务栏窗口/可视树建完再重注入。
            std::thread::sleep(REBUILD_SETTLE);
            // settle 窗口内用户可能已停用模块（apply_config(false) →
            // restore_all）：此时必须取消重注入，否则刚停用的模块会被本线程
            // 无条件 ensure_started “复活”。
            if phase_cell().phase == TaskbarPhase::Idle {
                log::info!("taskbar: settle 后模块已停用，取消重建重注入");
                REBUILDING.store(false, Ordering::SeqCst);
                return;
            }
            log::info!("taskbar: explorer 重启，全量重建（拆会话→重枚举→重注入→重求值）");
            teardown();
            // 会话已拆：相位回到 Injecting 再拉起（teardown 不清相位，由
            // ensure_started 的 set_phase 推进）。
            ensure_started();
            REBUILDING.store(false, Ordering::SeqCst);
        })
        .is_ok();
    if !spawned {
        REBUILDING.store(false, Ordering::SeqCst);
    }
}

/// 幂等启动注入：本进程解析并解包 DLL（文件面归主进程），host 只负责注入与
/// 建管道。已就绪时 host 侧幂等返回，不重复注入。
pub fn ensure_started() {
    register_recovery_callback_once();
    taskbar::win_watcher::start();
    install_state_bridge_once();
    let src = match locate_dll() {
        Some(p) => p,
        None => {
            set_phase(
                TaskbarPhase::Failed,
                Some("未找到 velatap.dll（注入 DLL 未随应用交付）".to_string()),
            );
            return;
        }
    };
    let bytes = match std::fs::read(&src) {
        Ok(b) => b,
        Err(e) => {
            set_phase(
                TaskbarPhase::Failed,
                Some(format!("读取 velatap.dll 失败: {e}")),
            );
            return;
        }
    };
    let hash = dll_hash64(&bytes);
    let dll_path = match unpack_dll(&src, hash) {
        Ok(p) => p,
        Err(e) => {
            set_phase(TaskbarPhase::Failed, Some(e));
            return;
        }
    };
    // 相位先转 Injecting：`TaskbarEnsure` 只等 host 把注入线程拉起来，真正的
    // Ready 由 host 事件驱动（35s 握手的超时在 host 内）。
    if phase_cell().phase != TaskbarPhase::Ready {
        set_phase(TaskbarPhase::Injecting, None);
    }
    let op = HostOp::TaskbarEnsure {
        dll_path: dll_path.to_string_lossy().into_owned(),
        dll_hash: hash,
    };
    if let Err(e) = host_supervisor::call(
        HostKind::Taskbar,
        &op,
        host_supervisor::CALL_TIMEOUT_TASKBAR_CONTROL,
    ) {
        set_phase(TaskbarPhase::Failed, Some(e));
    }
}

/// 拆除会话（停用 / 退出 / 重建前）：host 侧 RestoreAll → 卸钩 → Idle。
/// 幂等；host 不可用时静默（DLL 侧断连即恢复默认）。
///
/// 只在 host 已经活着时才发指令：`call` 会按需拉起进程，而退出路径
/// （panic hook / RunEvent::Exit）起动一个新 host 只为拆掉它毫无意义。
pub fn teardown() {
    clear_sent();
    clear_resolutions();
    if !host_supervisor::is_running(HostKind::Taskbar) {
        return;
    }
    let _ = host_supervisor::call(
        HostKind::Taskbar,
        &HostOp::TaskbarTeardown,
        host_supervisor::CALL_TIMEOUT_TASKBAR_CONTROL,
    );
}

/// 重启资源管理器（DLL 升级残留的闭环动作；explorer 交互归 host）。
pub fn restart_explorer() -> Result<(), String> {
    // P1-2：登记计划内重启——随后的 TaskbarCreated 不计崩溃循环。
    grant_planned_restarts(mono_ms());
    host_supervisor::call(
        HostKind::Taskbar,
        &HostOp::TaskbarRestartExplorer,
        host_supervisor::CALL_TIMEOUT_TASKBAR_RESTART,
    )
    .map(|_| ())
}

fn apply_current_config() -> Result<Vec<String>, String> {
    // 注入期间用户改过配置（apply_config 的 StillInjecting 分支）→ 就绪后
    // 优先应用那份，成功才存底；否则回放上次生效的配置。
    if let Some(pending) = taskbar::take_pending_config() {
        let notes = send_appearance(&pending);
        if notes.is_ok() {
            taskbar::store_config(&pending);
            return notes;
        }
        // P2-4：take 走的值在失败时必须重新挂起，不能丢——用户注入期改的
        // 配置应在下一轮 Ready 优先重试。
        taskbar::store_pending_config(&pending);
        log::warn!("taskbar: 待生效配置应用失败，已重新挂起并回退到存底配置");
    }
    send_appearance(&taskbar::current_config())
}

/* ================== 对外入口（mod.rs 消费） ================== */

/// 把 host 事件投影成本进程的相位与接线。**必须在 setup 内调用一次**，
/// 早于任何 `ensure_started`（否则首个 Ready 事件会丢，状态条永远停在
/// Injecting）。
pub fn register_host_events() {
    // 托盘「重新启用高级集成」会再走一次 start_enabled；重复注册会让同一事件
    // 触发两次 on_ready（两轮重枚举 + 两套下发）。
    static EVENTS_REGISTERED: AtomicBool = AtomicBool::new(false);
    if EVENTS_REGISTERED.swap(true, Ordering::SeqCst) {
        return;
    }
    host_supervisor::on_event(
        HostKind::Taskbar,
        Arc::new(|event: &HostEvent| match event {
            HostEvent::TaskbarInjecting => set_phase(TaskbarPhase::Injecting, None),
            HostEvent::TaskbarReady {
                dll_hash,
                explorer_pid,
            } => {
                // 注入元数据（恢复线 4）：主进程在每次 Ready（注入 / 唤醒驻留 /
                // 管道重连）写同一份记录，供下次启动判定 stale_dll_resident。
                // 旧 host 无字段 → 0，跳过写入，不覆盖已有元数据。
                if *dll_hash != 0 {
                    write_metadata(&InjectMetadata {
                        dll_hash: *dll_hash,
                        protocol_version: taskbar::PROTOCOL_VERSION,
                        explorer_pid: *explorer_pid,
                        ts_ms: now_ms(),
                    });
                }
                set_phase(TaskbarPhase::Ready, None);
                // P2-3：就绪接线（重枚举注册表 + 下发外观）必须串行合并，
                // 否则抖动/快速重连会并发多轮 on_ready 互相覆盖 LAST_SENT。
                schedule_on_ready();
            }
            HostEvent::TaskbarDisconnected { reason } => {
                clear_sent();
                set_phase(TaskbarPhase::Degraded, Some(reason.clone()));
            }
            HostEvent::TaskbarFailed { reason } => {
                clear_sent();
                set_phase(TaskbarPhase::Failed, Some(reason.clone()));
            }
            HostEvent::HostDied { reason } => {
                // P1-3：host 崩溃/被杀/心跳判死时，explorer 侧 DLL 已恢复
                // 系统默认外观；状态条必须同步降级，不能停在 Ready。
                clear_sent();
                set_phase(TaskbarPhase::Failed, Some(reason.clone()));
            }
        }),
    );
}

/// 启动入口（mod.rs `start` 调用）：登记 DLL 搜索根 → 探测能力并 emit（无论
/// 开关，供 UI）→ 升级残留检测（恢复线 4）→ 读设置镜像
/// `general.taskbar.enabled`（模式 C）决定是否自动起。
pub fn start_enabled(app: &tauri::AppHandle) {
    use tauri::Manager;
    if !taskbar::advanced_enabled() {
        log::warn!("taskbar: 安全模式/高级集成关闭，跳过 start_enabled");
        return;
    }
    register_host_events();
    #[cfg(windows)]
    if let Ok(res) = app.path().resource_dir() {
        let _ = EXTRA_DLL_DIR.set(Some(res));
    }

    // 探测在后台做（枚举 explorer 模块虽快，但启动路径不冒险）。
    if let Err(e) = std::thread::Builder::new()
        .name("vela-tap-probe".to_string())
        .spawn(|| {
            let caps = detect::probe_capabilities();
            let kind = detect::detect_taskbar_type();
            set_caps(caps, kind);
            // 升级残留：Idle 附带 reason 提示（不改变 phase 语义，状态条
            // 展示文案；F-10）。code 供前端挂一键/自动重启动作。
            if let Some(hint) = residual_hint(read_metadata(), locate_dll().as_deref()) {
                let mut guard = PHASE.lock().unwrap_or_else(|p| p.into_inner());
                let cell = guard.get_or_insert_with(PhaseCell::initial);
                if cell.phase == TaskbarPhase::Idle {
                    cell.reason = Some(hint.clone());
                    cell.code = Some("stale_dll_resident".to_string());
                    let status = status_snapshot_locked(cell);
                    drop(guard);
                    taskbar::emit_status(status);
                }
            }
        })
    {
        log::error!("taskbar: spawn 启动探测线程失败: {e}（升级残留提示将缺席，注入路径自行重探）");
    }

    if let Some(cfg) = read_taskbar_from_mirror(app) {
        // 整份存底（不只 .enabled）：注入自动启动路径的就绪下发、引擎求值、
        // get_taskbar_config 对账都以它为准——否则启动期 Ready 了但引擎读到
        // 的是出厂默认（enabled=false 静默），要等设置窗加载完对账才下发真实
        // 外观。
        taskbar::store_config(&cfg);
        if cfg.enabled {
            log::info!("taskbar: 镜像开关为开，自动启动注入");
            ensure_started();
        }
    }
}

/// 设置镜像读取（模式 C）：`app:settings:v1` → `general.taskbar` 整份配置，
/// 任何失败回 None（默认关，D1）。
fn read_taskbar_from_mirror(app: &tauri::AppHandle) -> Option<TaskbarSettings> {
    crate::settings_mirror::view(app)
        .raw
        .as_ref()
        .map(taskbar::parse_taskbar_value)
}

/// 应用配置（`apply_taskbar_config` 的实现体）。返回非致命失败项；致命
/// 错误 Err（对齐 shortcuts.rs reregister 的返回风格）。
///
/// 配置存底**只在生效成功后进行**（enabled=false 的恢复视为成功）：注入失败 /
/// 握手超时时若先把失败配置存底，`get_taskbar_config` 对账会恒相等、设置窗
/// 永远不再重试，故障态就只剩"关总开关再开"一条路。失败时存底保持旧值，
/// 对账发现不等 → 下一次改动自动重试；「重新应用」按钮（走 apply 全链路）
/// 也是显式重试入口。
pub fn apply_config(config: &TaskbarSettings) -> Result<Vec<String>, String> {
    if !taskbar::advanced_enabled() {
        return Err("安全模式已禁用任务栏注入；请从托盘重新启用高级集成".to_string());
    }
    // 任何一次新的 apply 都取代之前挂着的待生效配置。
    let _ = taskbar::take_pending_config();
    if !config.enabled {
        restore_all();
        taskbar::store_config(config); // 关闭 = 恢复系统默认（幂等 best-effort），即刻存底
        return Ok(Vec::new());
    }
    ensure_started();
    match wait_ready(APPLY_WAIT_READY) {
        ReadyWait::Ready => {
            // 即时基线（各屏按当前状态从新配置重取外观）→ 引擎按新配置精确重求值。
            let notes = send_appearance(config);
            let _ = taskbar::state::request_reevaluate();
            if notes.is_ok() {
                taskbar::store_config(config);
            }
            notes
        }
        ReadyWait::Failed(reason) | ReadyWait::Degraded(reason) => Err(reason),
        ReadyWait::StillInjecting => {
            // 注入可能超过等待上限（DLL 侧 IXDE 初始化有 60×500ms 重试）。这里
            // 承诺"完成后自动应用"，就必须把这份配置挂起来交给就绪接线——此前
            // 什么都不存，就绪后回放的是上一次存底（常常是 enabled=false 的
            // 默认），用户打开开关后任务栏毫无变化。
            taskbar::store_pending_config(config);
            Ok(vec![
                "正在注入任务栏模块，完成后将自动应用当前外观".to_string()
            ])
        }
        ReadyWait::Idle => Err("任务栏模块未能启动".to_string()),
    }
}

/// 重置动态状态（托盘/快捷键/预览结束）：重枚举任务栏 + 重求值 + 重下发（绕过
/// 幂等缓存）。故障 / 降级 / 空闲且存底配置为开 → 先重新拉起注入（T-05 的
/// 恢复路径：注入失败是终态，用户显式重置即显式重试）。
pub fn reset_state() -> Result<(), String> {
    if !taskbar::advanced_enabled() {
        return Err("安全模式已禁用任务栏注入；请从托盘重新启用高级集成".to_string());
    }
    if phase_cell().phase != TaskbarPhase::Ready {
        if !taskbar::current_config().enabled {
            log::info!("taskbar: reset_state（模块未启用，无需重发）");
            return Ok(());
        }
        log::info!("taskbar: reset_state：模块未就绪，按存底配置重新拉起注入");
        ensure_started();
        match wait_ready(APPLY_WAIT_READY) {
            ReadyWait::Ready => {}
            ReadyWait::StillInjecting => return Ok(()), // 就绪后自动下发
            ReadyWait::Failed(reason) | ReadyWait::Degraded(reason) => return Err(reason),
            ReadyWait::Idle => return Err("任务栏模块未能启动".to_string()),
        }
    }
    refresh_registry();
    clear_sent();
    let failures = send_appearance(&taskbar::current_config())?;
    taskbar::state::request_reevaluate();
    if failures.is_empty() {
        Ok(())
    } else {
        Err(failures.join("；"))
    }
}

/// 恢复线 1/2：停会话 + RestoreAll + Idle（幂等；Exit/panic/停用共用）。
/// 每屏求值缓存一并清空（重开后以新一轮求值为准）。
pub fn restore_all() {
    teardown();
    set_phase(TaskbarPhase::Idle, None);
    log::info!("taskbar: restore_all 完成");
}

/// 当前状态快照（get_taskbar_status）。
pub fn status() -> TaskbarStatus {
    status_snapshot_locked(&phase_cell())
}

/// 当前能力（F-12 回读，get_taskbar_capabilities）：模块已探测过则返回缓存
/// （与 `taskbar:capabilities` 事件同值）；尚未探测则现场探测一次并登记 + emit。
pub fn current_caps() -> TaskbarCapabilities {
    if let Some(caps) = phase_cell().caps {
        return caps;
    }
    let kind = detect::detect_taskbar_type();
    let (build, ubr) = detect::os_build();
    let caps = detect::capabilities_for(kind, build, ubr);
    set_caps(caps.clone(), kind);
    caps
}

/* ================== 就绪等待与外观下发 ================== */

enum ReadyWait {
    Ready,
    Failed(String),
    Degraded(String),
    StillInjecting,
    Idle,
}

fn wait_ready(timeout: Duration) -> ReadyWait {
    let deadline = std::time::Instant::now() + timeout;
    loop {
        let cell = phase_cell();
        match cell.phase {
            TaskbarPhase::Ready => return ReadyWait::Ready,
            TaskbarPhase::Failed => {
                return ReadyWait::Failed(cell.reason.unwrap_or_else(|| "注入失败".into()))
            }
            TaskbarPhase::Degraded => {
                return ReadyWait::Degraded(cell.reason.unwrap_or_else(|| "模块降级".into()))
            }
            TaskbarPhase::Idle => return ReadyWait::Idle,
            TaskbarPhase::Injecting => {}
        }
        if std::time::Instant::now() >= deadline {
            return ReadyWait::StillInjecting;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// 按当前配置对注册表内每个目标求基线并下发（每屏幂等：与该目标上次成功
/// 下发相同则跳过）。返回失败项（空 = 全部生效）。
///
/// 预览通道（mod.rs `push_preview_appearance`）也直接走这里：只下发、不存底、
/// 不触发引擎重求值。
pub(crate) fn send_appearance(config: &TaskbarSettings) -> Result<Vec<String>, String> {
    let cell = phase_cell();
    let Some(caps) = cell.caps else {
        return Err("任务栏能力尚未探测完成，请稍后重试".to_string());
    };
    let targets = send_targets(&registry_snapshot());
    let (msgs, notes) = build_appearance_messages(config, &caps, &targets, &last_resolutions());
    // 下发失败即会话不可用（host 会走重连，重连成功后重发存底配置）；
    // `apply_config` 的存底前提是「已生效」，所以这里必须上抛而不是折成 notes。
    dispatch_messages(msgs, true)?;
    Ok(notes)
}

/* ================== 任务栏窗口枚举（只读，留在主进程） ================== */

/// `EnumWindows` 找 `Shell_SecondaryTrayWnd` 副屏任务栏（副屏任务栏是独立顶层
/// 窗口），连同主任务栏一起返回 `(hwnd, hmonitor)`。
fn enumerate_taskbars() -> Vec<(isize, isize)> {
    #[cfg(windows)]
    {
        use windows::Win32::Foundation::LPARAM;
        use windows::Win32::UI::WindowsAndMessaging::EnumWindows;

        let mut hwnds: Vec<isize> = Vec::new();
        // SAFETY: 只读窗口枚举；回调只向本地 Vec push。
        unsafe {
            if let Some(tray) = crate::win_shell::find_main_tray() {
                hwnds.push(tray.0 as isize);
            }
            let _ = EnumWindows(
                Some(enum_secondary_tray_cb),
                LPARAM(&mut hwnds as *mut Vec<isize> as isize),
            );
        }
        let rects = monitor_rects();
        hwnds
            .into_iter()
            .map(|h| (h, taskbar_monitor(h, &rects)))
            .collect()
    }
    #[cfg(not(windows))]
    {
        Vec::new()
    }
}

#[cfg(windows)]
unsafe extern "system" fn enum_secondary_tray_cb(
    hwnd: windows::Win32::Foundation::HWND,
    lparam: windows::Win32::Foundation::LPARAM,
) -> windows::core::BOOL {
    use windows::Win32::UI::WindowsAndMessaging::GetClassNameW;
    // SAFETY: lparam 指向 enumerate_taskbars 栈上的 Vec；GetClassNameW 不发消息。
    unsafe {
        let out = &mut *(lparam.0 as *mut Vec<isize>);
        let mut buf = [0u16; 64];
        let n = GetClassNameW(hwnd, &mut buf);
        if n > 0 {
            let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
            if String::from_utf16_lossy(&buf[..end])
                == crate::taskbar::win_event::SECONDARY_TRAY_CLASS
            {
                let raw = hwnd.0 as isize;
                if !out.contains(&raw) {
                    out.push(raw);
                }
            }
        }
    }
    windows::core::BOOL(1)
}

#[cfg(windows)]
unsafe extern "system" fn enum_monitor_rects_cb(
    hmonitor: windows::Win32::Graphics::Gdi::HMONITOR,
    _hdc: windows::Win32::Graphics::Gdi::HDC,
    rect: *mut windows::Win32::Foundation::RECT,
    lparam: windows::Win32::Foundation::LPARAM,
) -> windows::core::BOOL {
    // SAFETY: EnumDisplayMonitors 回调约定：rect 只读；lparam 指向调用方 Vec。
    unsafe {
        let out = &mut *(lparam.0
            as *mut Vec<(
                windows::Win32::Graphics::Gdi::HMONITOR,
                windows::Win32::Foundation::RECT,
            )>);
        out.push((hmonitor, *rect));
    }
    windows::core::BOOL(1)
}

/// 显示器 → 屏幕矩形表（边探测的 `APPBARDATA.rc` 输入）。
#[cfg(windows)]
fn monitor_rects() -> Vec<(
    windows::Win32::Graphics::Gdi::HMONITOR,
    windows::Win32::Foundation::RECT,
)> {
    use windows::Win32::Foundation::LPARAM;
    use windows::Win32::Graphics::Gdi::{EnumDisplayMonitors, HMONITOR};

    let mut out: Vec<(HMONITOR, windows::Win32::Foundation::RECT)> = Vec::new();
    // SAFETY: 回调只 push；无跨调用可变状态。
    unsafe {
        let _ = EnumDisplayMonitors(
            None,
            None,
            Some(enum_monitor_rects_cb),
            LPARAM(&mut out as *mut Vec<(HMONITOR, windows::Win32::Foundation::RECT)> as isize),
        );
    }
    out
}

#[cfg(not(windows))]
fn monitor_rects() -> Vec<(isize, ())> {
    Vec::new()
}

/// 任务栏所在显示器（标杆 GetTaskbarMonitor cpp:1120-1164）：对每台显示器
/// 四边 `SHAppBarMessage(ABM_GETAUTOHIDEBAREX)`，返回的自动隐藏栏就是本
/// 任务栏 → 该显示器（自动隐藏任务栏停靠屏外时 `MonitorFromWindow` 不可靠）；
/// 都探不到（非自动隐藏 / 探测失败）→ 回退 `MonitorFromWindow`（NEAREST：
/// 任务栏总在某屏边上）。
#[cfg(windows)]
fn taskbar_monitor(
    hwnd: isize,
    rects: &[(
        windows::Win32::Graphics::Gdi::HMONITOR,
        windows::Win32::Foundation::RECT,
    )],
) -> isize {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Graphics::Gdi::{MonitorFromWindow, MONITOR_DEFAULTTONEAREST};
    use windows::Win32::UI::Shell::{
        SHAppBarMessage, ABE_BOTTOM, ABE_LEFT, ABE_RIGHT, ABE_TOP, ABM_GETAUTOHIDEBAREX, APPBARDATA,
    };

    // SAFETY: SHAppBarMessage 只读查询（向 explorer 发送，后台线程调用）；
    // APPBARDATA 按 cbSize 初始化。
    unsafe {
        for (hmon, rc) in rects {
            for edge in [ABE_LEFT, ABE_TOP, ABE_RIGHT, ABE_BOTTOM] {
                let mut abd = APPBARDATA {
                    cbSize: std::mem::size_of::<APPBARDATA>() as u32,
                    uEdge: edge,
                    rc: *rc,
                    ..Default::default()
                };
                let bar = SHAppBarMessage(ABM_GETAUTOHIDEBAREX, &mut abd);
                if bar != 0 && bar as isize == hwnd {
                    return hmon.0 as isize;
                }
            }
        }
        MonitorFromWindow(HWND(hwnd as *mut _), MONITOR_DEFAULTTONEAREST).0 as isize
    }
}

#[cfg(not(windows))]
fn taskbar_monitor(_hwnd: isize, _rects: &[(isize, ())]) -> isize {
    0
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::TaskbarPath;
    // 线协议的冻结形状测试仍在 host 侧；主进程这侧的纯函数测试用同一份定义。
    use taskbar_common::protocol;

    fn caps(blur: bool) -> TaskbarCapabilities {
        TaskbarCapabilities {
            path: TaskbarPath::Xaml,
            supports_blur: blur,
            supports_peek: false,
            supports_line: true,
            supports_battery_state: true,
            os_build: 26200,
        }
    }

    #[test]
    fn crash_loop_needs_two_restarts_within_window() {
        let now = 1_000_000u64;
        assert!(!is_crash_loop(&[now - 100], now), "单次重启不触发");
        assert!(
            is_crash_loop(&[now - 100, now - 5_000], now),
            "30s 内两次触发"
        );
        assert!(
            !is_crash_loop(&[now - 40_000, now - 100], now),
            "第一次超出 30s 窗口不触发"
        );
        assert!(!is_crash_loop(&[], now), "无记录不触发");
    }

    /// P3-11：豁免带时间戳，残留（单屏只消耗 1 个）30s 后作废——此前的
    /// 永久豁免会让下一次真实崩溃跳过一次崩溃计数。
    #[test]
    fn planned_restart_exemptions_expire_after_window() {
        grant_planned_restarts(1_000);
        assert!(take_planned_exemption(1_500), "窗口内第 1 个豁免生效");
        // 单屏场景：第二个豁免无人消耗。30s 窗口过后它必须作废，真实崩溃
        // （哪怕数周后）不再被它跳过。
        assert!(
            !take_planned_exemption(1_000 + PLANNED_RESTART_WINDOW_MS + 1),
            "残留豁免过期后必须作废"
        );
        // 作废是终态：之后即使时间戳回退（测试注入）也无豁免可用。
        assert!(!take_planned_exemption(1_600), "作废后不再放行");
        // 双屏场景：窗口内两个豁免（主屏 + 副屏）都可用，第 3 个没有。
        grant_planned_restarts(10_000);
        assert!(take_planned_exemption(10_100));
        assert!(take_planned_exemption(10_200));
        assert!(!take_planned_exemption(10_300), "超额无豁免");
    }

    #[test]
    fn blur_degrades_to_acrylic_only_when_unsupported() {
        let app = TaskbarAppearance {
            accent: TaskbarAccent::Blur,
            ..TaskbarAppearance::default()
        };
        let (d, yes) = degrade_appearance(&app, &caps(false));
        assert!(yes);
        assert_eq!(d.accent, TaskbarAccent::Acrylic);
        let (_, yes2) = degrade_appearance(&app, &caps(true));
        assert!(!yes2, "支持 blur 时原样下发");
        let (_, yes3) = degrade_appearance(&TaskbarAppearance::default(), &caps(false));
        assert!(!yes3, "非 blur 不降级");
    }

    #[test]
    fn build_messages_uses_desktop_resolution_and_monitor_zero() {
        // 注册表空 → 单条广播目标 (None, 0)：基础配置桌面态（D2 默认 clear +
        // 全透明 + 无顶线）。
        let (msgs, notes) =
            build_appearance_messages(&TaskbarSettings::default(), &caps(true), &[(None, 0)], &[]);
        assert!(notes.is_empty());
        assert_eq!(msgs.len(), 2);
        assert_eq!(
            msgs[0],
            TapMessage::ApplyAppearance {
                monitor: 0,
                accent: protocol::TapAccent::Clear,
                color_abgr: 0,
                blur_radius: 30,
            }
        );
        assert_eq!(
            msgs[1],
            TapMessage::SetBorderVisibility {
                monitor: 0,
                visible: false
            }
        );
    }

    #[test]
    fn build_messages_reports_blur_degradation_note() {
        let mut cfg = TaskbarSettings {
            enabled: true,
            ..TaskbarSettings::default()
        };
        cfg.states.desktop.appearance.accent = TaskbarAccent::Blur;
        cfg.states.desktop.appearance.blur_radius = 240;
        let (msgs, notes) = build_appearance_messages(&cfg, &caps(false), &[(None, 0)], &[]);
        assert_eq!(notes.len(), 1, "D7：blur→acrylic 需回报告知");
        assert!(matches!(
            msgs[0],
            TapMessage::ApplyAppearance {
                accent: protocol::TapAccent::Acrylic,
                blur_radius: 240,
                ..
            }
        ));
        // 多目标同时降级只报一条备注。
        let (_, notes2) =
            build_appearance_messages(&cfg, &caps(false), &[(Some(0), 0x10), (Some(1), 0x20)], &[]);
        assert_eq!(notes2.len(), 1);
    }

    /* ---------------- F-6 每屏注册表 / 目标 / 基线 ---------------- */

    #[test]
    fn build_registry_maps_taskbars_to_slots_and_dedups() {
        let monitors = [(0x10isize, 0u32), (0x20, 3)];
        let reg = build_registry(
            &[
                (0xA, 0x10), // 主任务栏 → 槽 0
                (0xB, 0x20), // 副任务栏 → 槽 3
                (0xB, 0x20), // 重复 hwnd 丢弃
                (0xC, 0x20), // 同屏第二台（瞬时并存）丢弃
                (0xD, 0x30), // 显示器表里没有 → slot None
                (0xE, 0),    // HMONITOR 无效 → slot None
                (0, 0x10),   // 空 hwnd 丢弃
            ],
            &monitors,
        );
        assert_eq!(
            reg,
            vec![
                TaskbarEntry {
                    hwnd: 0xA,
                    hmonitor: 0x10,
                    slot: Some(0)
                },
                TaskbarEntry {
                    hwnd: 0xB,
                    hmonitor: 0x20,
                    slot: Some(3)
                },
                TaskbarEntry {
                    hwnd: 0xD,
                    hmonitor: 0x30,
                    slot: None
                },
                TaskbarEntry {
                    hwnd: 0xE,
                    hmonitor: 0,
                    slot: None
                },
            ]
        );
        assert!(build_registry(&[], &monitors).is_empty());
    }

    #[test]
    fn send_targets_per_slot_or_broadcast_fallback() {
        let reg = vec![
            TaskbarEntry {
                hwnd: 0xB,
                hmonitor: 0x20,
                slot: Some(3),
            },
            TaskbarEntry {
                hwnd: 0xA,
                hmonitor: 0x10,
                slot: Some(0),
            },
            TaskbarEntry {
                hwnd: 0xD,
                hmonitor: 0x30,
                slot: None,
            },
        ];
        // 有槽位的按槽位升序；无槽位的不下发（避免误伤别的屏）。
        assert_eq!(send_targets(&reg), vec![(Some(0), 0x10), (Some(3), 0x20)]);
        // 空注册表 / 全部无槽位 → 单条广播 (None, 0)。
        assert_eq!(send_targets(&[]), vec![(None, 0)]);
        assert_eq!(send_targets(&reg[2..]), vec![(None, 0)]);
    }

    #[test]
    fn build_messages_per_slot_uses_override_and_cached_state() {
        // 基础桌面蓝；槽 1 覆盖桌面红 + 最大化 opaque；per_monitor 开。
        let mut cfg = TaskbarSettings {
            enabled: true,
            per_monitor: true,
            ..TaskbarSettings::default()
        };
        cfg.states.desktop.appearance.color = "#0000ffff".to_string();
        cfg.states.maximized_window.enabled = Some(true);
        let mut ov_states = cfg.states.clone();
        ov_states.desktop.appearance.color = "#ff0000ff".to_string();
        ov_states.maximized_window.appearance.accent = TaskbarAccent::Opaque;
        ov_states.maximized_window.appearance.color = "#00ff00ff".to_string();
        cfg.monitor_overrides.insert(
            "1".to_string(),
            taskbar::TaskbarOverride {
                states: Some(ov_states),
                ..taskbar::TaskbarOverride::default()
            },
        );
        let targets = [(Some(0u32), 0x10u64), (Some(1), 0x20)];
        // 无缓存：两屏各自生效配置的桌面态 → 「逐屏覆盖后两屏桌面态不同」。
        let (msgs, _) = build_appearance_messages(&cfg, &caps(true), &targets, &[]);
        assert_eq!(msgs.len(), 4);
        assert_eq!(
            msgs[0],
            TapMessage::ApplyAppearance {
                monitor: 0x10,
                accent: protocol::TapAccent::Clear,
                color_abgr: protocol::pack_abgr(0, 0, 0xff, 0xff),
                blur_radius: 30,
            }
        );
        assert_eq!(
            msgs[2],
            TapMessage::ApplyAppearance {
                monitor: 0x20,
                accent: protocol::TapAccent::Clear,
                color_abgr: protocol::pack_abgr(0xff, 0, 0, 0xff),
                blur_radius: 30,
            }
        );
        // 有缓存：槽 1 当前最大化态 → 从（新）覆盖配置重取最大化外观，不闪桌面。
        let cached = [(
            1u32,
            StateResolution {
                state: taskbar::TaskbarStateKey::MaximizedWindow,
                appearance: TaskbarAppearance::default(), // 旧外观不参与，只看状态键
                matched_rule: None,
            },
        )];
        let (msgs2, _) = build_appearance_messages(&cfg, &caps(true), &targets, &cached);
        assert_eq!(
            msgs2[2],
            TapMessage::ApplyAppearance {
                monitor: 0x20,
                accent: protocol::TapAccent::Opaque,
                color_abgr: protocol::pack_abgr(0, 0xff, 0, 0xff),
                blur_radius: 30,
            }
        );
        assert!(matches!(
            msgs2[3],
            TapMessage::SetBorderVisibility {
                monitor: 0x20,
                visible: true
            }
        ));
        // 统一模式（per_monitor=false）：两屏同为基础桌面蓝。
        cfg.per_monitor = false;
        let (msgs3, _) = build_appearance_messages(&cfg, &caps(true), &targets, &[]);
        assert_eq!(msgs3[0], with_monitor(msgs3[2].clone(), 0x10));
    }

    /// 测试助手：同一消息换 monitor 目标比较。（P3-1：TapMessage 移入共享
    /// crate 后测试不能再写固有 impl，改为自由函数。）
    fn with_monitor(msg: TapMessage, m: u64) -> TapMessage {
        match msg {
            TapMessage::ApplyAppearance {
                accent,
                color_abgr,
                blur_radius,
                ..
            } => TapMessage::ApplyAppearance {
                monitor: m,
                accent,
                color_abgr,
                blur_radius,
            },
            TapMessage::SetBorderVisibility { visible, .. } => TapMessage::SetBorderVisibility {
                monitor: m,
                visible,
            },
            other => other,
        }
    }

    #[test]
    fn build_messages_disabled_slot_restores_only_that_monitor() {
        let mut cfg = TaskbarSettings {
            enabled: true,
            per_monitor: true,
            ..TaskbarSettings::default()
        };
        cfg.states.desktop.appearance.accent = TaskbarAccent::Acrylic;
        cfg.monitor_overrides.insert(
            "1".to_string(),
            taskbar::TaskbarOverride {
                enabled: Some(false),
                ..taskbar::TaskbarOverride::default()
            },
        );
        let (msgs, _) =
            build_appearance_messages(&cfg, &caps(true), &[(Some(0), 0x10), (Some(1), 0x20)], &[]);
        // 槽 0 照常 acrylic；槽 1 本屏停用 → normal（DLL 还原）+ 顶线可见。
        assert!(matches!(
            msgs[0],
            TapMessage::ApplyAppearance {
                monitor: 0x10,
                accent: protocol::TapAccent::Acrylic,
                ..
            }
        ));
        assert!(matches!(
            msgs[2],
            TapMessage::ApplyAppearance {
                monitor: 0x20,
                accent: protocol::TapAccent::Normal,
                ..
            }
        ));
        assert_eq!(
            msgs[3],
            TapMessage::SetBorderVisibility {
                monitor: 0x20,
                visible: true
            }
        );
    }

    #[test]
    fn message_monitor_extracts_target_only_for_appearance_messages() {
        assert_eq!(
            message_monitor(&TapMessage::SetBorderVisibility {
                monitor: 7,
                visible: true
            }),
            Some(7)
        );
        assert_eq!(message_monitor(&TapMessage::Ping), None);
        assert_eq!(message_monitor(&TapMessage::RestoreAll), None);
    }

    #[test]
    fn resolution_cache_upserts_per_slot() {
        clear_resolutions();
        let res = |c: &str| StateResolution {
            state: taskbar::TaskbarStateKey::Desktop,
            appearance: TaskbarAppearance {
                color: c.to_string(),
                ..TaskbarAppearance::default()
            },
            matched_rule: None,
        };
        remember_resolution(0, &res("#00000000"));
        remember_resolution(1, &res("#11111111"));
        remember_resolution(0, &res("#22222222"));
        let cache = last_resolutions();
        assert_eq!(cache.len(), 2);
        assert_eq!(cache[0].1.appearance.color, "#22222222", "同槽位覆写");
        assert_eq!(cache[1].1.appearance.color, "#11111111");
        clear_resolutions();
        assert!(last_resolutions().is_empty());
    }

    #[test]
    fn fnv1a_is_stable_and_separates_content() {
        assert_eq!(fnv1a64(b"velatap"), fnv1a64(b"velatap"));
        assert_ne!(fnv1a64(b"velatap"), fnv1a64(b"velatap2"));
        assert_eq!(fnv1a64(b""), 0xcbf2_9ce4_8422_2325);
    }

    #[test]
    fn metadata_parses_tolerantly() {
        let m = InjectMetadata {
            dll_hash: 42,
            protocol_version: 1,
            explorer_pid: 1234,
            ts_ms: 99,
        };
        let json = serde_json::to_string(&m).unwrap();
        assert_eq!(serde_json::from_str::<InjectMetadata>(&json).unwrap(), m);
        assert!(serde_json::from_str::<InjectMetadata>("nope").is_err());
    }

    #[test]
    fn residual_hint_requires_different_hash_and_dll() {
        let tmp = std::env::temp_dir().join(format!("vela-tap-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();
        let dll_a = tmp.join("a.dll");
        std::fs::write(&dll_a, b"content-a").unwrap();
        let dll_b = tmp.join("b.dll");
        std::fs::write(&dll_b, b"content-b").unwrap();
        let meta = InjectMetadata {
            dll_hash: dll_hash64(b"content-a"),
            protocol_version: 1,
            explorer_pid: 1,
            ts_ms: 0,
        };
        // 同哈希 → 无提示。
        assert!(residual_hint(Some(meta.clone()), Some(&dll_a)).is_none());
        // 无记录 / 无当前 DLL → 无提示（静默）。
        assert!(residual_hint(None, Some(&dll_a)).is_none());
        assert!(
            residual_hint(
                Some(InjectMetadata {
                    dll_hash: 1,
                    protocol_version: 1,
                    explorer_pid: 1,
                    ts_ms: 0,
                }),
                None
            )
            .is_none(),
            "当前 DLL 缺失（未交付）静默跳过"
        );
        // 不同哈希：Windows 下还需 explorer 真挂着 velatap.dll 才提示——
        // 本机测试环境不满足（None）；仅验证不 panic 且语义分支存在。
        let _ = residual_hint(Some(meta), Some(&dll_b));
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn unpack_dll_reuses_same_hash_dir() {
        let tmp = tap_root();
        std::fs::create_dir_all(&tmp).unwrap();
        let src = tmp.join("test-src-velatap.dll");
        std::fs::write(&src, b"dummy").unwrap();
        let h = fnv1a64(b"dummy");
        let p1 = unpack_dll(&src, h).unwrap();
        assert!(p1.starts_with(tap_root().join(format!("{h:016x}"))));
        // 第二次同哈希：复用（同一路径，不报错）。
        let p2 = unpack_dll(&src, h).unwrap();
        assert_eq!(p1, p2);
        // 复用前重校验：文件被替换 / 损坏 → 删除重拷（T-09）。
        std::fs::write(&p1, b"tampered").unwrap();
        let p3 = unpack_dll(&src, h).unwrap();
        assert_eq!(p1, p3);
        assert_eq!(
            std::fs::read(&p3).unwrap(),
            b"dummy",
            "被篡改的解包副本必须被修复"
        );
        let _ = std::fs::remove_file(&src);
        let _ = std::fs::remove_dir_all(tap_root().join(format!("{h:016x}")));
    }
}
