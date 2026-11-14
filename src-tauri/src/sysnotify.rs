//

use std::collections::{HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use serde::Serialize;
use tauri::AppHandle;

/// 事件名：捕获到一条系统通知（载荷 SysNotificationPayload）。
pub const EVENT_CAPTURED: &str = "sysnotify:captured";
/// 事件名：监听权限状态变化（载荷 { "access": "ok" | "denied" }）。
pub const EVENT_STATUS: &str = "sysnotify:status";

// 设置镜像里读取总开关的字段路径：notifications.systemListener。

/// 运行开关（设置镜像启动时播种，命令实时更新）。
static ENABLED: AtomicBool = AtomicBool::new(true);
/// 最近一次**发起**轮询的时刻（epoch ms；0 = 尚未发起过）。看门狗只看它——
/// 「取不到数据」由轮询自己的日志负责，看门狗专治「轮询压根没在跑」。
static LAST_ATTEMPT_MS: AtomicU64 = AtomicU64::new(0);
/// 最近一次成功取到快照的时刻（诊断用，区分调用挂死与快照冻结）。
static LAST_SNAPSHOT_MS: AtomicU64 = AtomicU64::new(0);
/// 轮询线程代数：看门狗重启时 +1，旧线程据此自弃。
static GENERATION: AtomicU64 = AtomicU64::new(0);

const POLL_INTERVAL_MS: u64 = 2_000;
const ACCESS_RETRY_MS: u64 = 60_000;
const WATCHDOG_INTERVAL_MS: u64 = 10_000;
const WATCHDOG_STALE_MS: u64 = 30_000;
/// 看门狗两次重启之间的最小间隔：卡死线程可能永远不返回，限制堆积速度。
const WATCHDOG_RESTART_MIN_GAP_MS: u64 = 120_000;
/// P2-6：最多允许几条「卡死未返回」的轮询线程。WinRT 调用挂死时旧线程
/// 既不会响应 GENERATION、也不会自己退出——120s 一次重启、一天最多 720 条
/// 僵尸线程（每条都持有一个 UserNotificationListener 与 COM 单元）。
/// 超过此数就不再补 spawn，只记日志：保住「最多 2 条」，代价是彻底放弃该
/// 通道直到重启应用（比无声堆栈泄漏更可控）。
const MAX_STUCK_POLLERS: u32 = 2;
/// 当前仍在运行的轮询线程数（spawn 时 +1，线程正常退出时 -1）。
static LIVE_POLLERS: AtomicU64 = AtomicU64::new(0);
/// RM-01：**进程级**水位线状态。此前 `NotifSyncState` 在 `poll_thread` 内新建，
/// 看门狗重启轮询线程后新线程又回到 `bootstrapped=false`——停摆期间（≥30s）
/// 到达的通知被当存量吞掉，`seen` 集合也一并丢失（回退护栏退化为误判）。
/// 提到进程级静态后，重启沿用同一份水位线/seen，只有**进程首次启动**才
/// bootstrap（那一次本来就该把通知中心的存量当基线）。
static SYNC_STATE: OnceLock<Arc<Mutex<NotifSyncState>>> = OnceLock::new();

/// 取进程级水位线状态（首次调用时创建；看门狗与轮询线程共用同一份）。
fn sync_state() -> &'static Arc<Mutex<NotifSyncState>> {
    SYNC_STATE.get_or_init(|| Arc::new(Mutex::new(NotifSyncState::new())))
}

/// P3-20：`spawn_poll` 给新轮询线程取状态的那一步（独立成函数便于断言接线：
/// 单测验证重启拿到的是**同一个** Arc，而不只是 `NotifSyncState` 结构本身正确）。
fn poll_state_for_restart() -> Arc<Mutex<NotifSyncState>> {
    sync_state().clone()
}

/// 墙钟毫秒：实现收敛到 [`crate::time_util`]（容错与单位不变）。本模块只做
/// 别名导入，调用点保持 `now_ms()` 的短名字读法。
use crate::time_util::now_unix_ms as now_ms;

fn now_instant() -> std::time::Instant {
    std::time::Instant::now()
}

/**/
pub const SEEN_ID_CAPACITY: usize = 512;

/// 轮询水位线状态（Arc<Mutex> 共享给监督线程做恢复重置）。
#[derive(Debug, Default)]
pub struct NotifSyncState {
    pub bootstrapped: bool,
    pub watermark: u32,
    seen: VecDeque<u32>,
    seen_set: HashSet<u32>,
}

/// 一次快照推进的判定结果。
#[derive(Debug, PartialEq, Eq)]
pub enum AdvanceOutcome {
    /// 快照为空（通知中心本来就没通知）。
    Empty,
    /// 首帧：只建水位线，不弹存量。
    Bootstrap,
    /// 有新通知，载荷为按时间升序的新 ID 列表。
    New(Vec<u32>),
    /// 检测到计数器回退，水位线已重置（本轮不弹）。
    CounterRolledBack,
    /// 无变化（快照里的都是旧通知）。
    NoChange,
}

impl NotifSyncState {
    pub fn new() -> Self {
        Self::default()
    }

    fn remember_seen(&mut self, ids: &[u32]) {
        for &id in ids {
            if self.seen_set.insert(id) {
                self.seen.push_back(id);
            }
        }
        while self.seen.len() > SEEN_ID_CAPACITY {
            if let Some(evict) = self.seen.pop_front() {
                self.seen_set.remove(&evict);
            }
        }
    }

    //
    pub fn advance(&mut self, snapshot_ids: &[u32]) -> AdvanceOutcome {
        if snapshot_ids.is_empty() {
            return AdvanceOutcome::Empty;
        }
        let max = snapshot_ids.iter().copied().max().unwrap_or(0);
        if max == 0 {
            return AdvanceOutcome::NoChange;
        }
        if !self.bootstrapped {
            self.bootstrapped = true;
            self.watermark = max;
            self.remember_seen(snapshot_ids);
            return AdvanceOutcome::Bootstrap;
        }
        if max > self.watermark {
            let mut fresh: Vec<u32> = snapshot_ids
                .iter()
                .copied()
                .filter(|&id| id > self.watermark)
                .collect();
            fresh.sort_unstable();
            self.watermark = max;
            self.remember_seen(snapshot_ids);
            return AdvanceOutcome::New(fresh);
        }
        if max < self.watermark && !self.seen_set.contains(&max) {
            // 回退且从未见过：平台计数器被重置，重置水位线恢复后续捕获。
            self.watermark = max;
            self.remember_seen(snapshot_ids);
            return AdvanceOutcome::CounterRolledBack;
        }
        self.remember_seen(snapshot_ids);
        AdvanceOutcome::NoChange
    }
}

/// 单行归一化：控制字符（含 \r\n\t）与连续空白一律折叠成一个空格、去首尾空白。
/// emoji 的代理对不受影响（逐 char 追加，顺序不变）。
pub fn normalize_single_line(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut pending_space = false;
    for c in text.chars() {
        if c.is_control() || c.is_whitespace() {
            pending_space = !out.is_empty();
            continue;
        }
        if pending_space {
            out.push(' ');
            pending_space = false;
        }
        out.push(c);
    }
    out
}

/// 从 Toast 的 XML 内容里提取 <text> 元素文本（title = 第一个，其余为正文）。
/// 只做轻量扫描 + 基本实体反转义；畸形 XML 返回已解析到的部分。
pub fn extract_toast_texts(xml: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = xml;
    while let Some(start) = rest.find('<') {
        let after = &rest[start..];
        if let Some(tag_len) = after.find('>') {
            let tag = &after[1..tag_len];
            let inner = &after[tag_len + 1..];
            let is_text = tag.starts_with("text")
                && (tag.len() == 4 || tag.as_bytes()[4] == b' ' || tag.as_bytes()[4] == b'\t');
            if is_text {
                if let Some(end) = inner.find("</text") {
                    out.push(decode_entities(inner[..end].trim()));
                    rest = &inner[end..];
                    continue;
                }
                // 无闭合（自闭合 <text/> 已被 trim 掉属性的场景等）：放弃剩余。
                return out;
            }
            rest = inner;
        } else {
            return out;
        }
    }
    out
}

fn decode_entities(s: &str) -> String {
    if !s.contains('&') {
        return s.to_string();
    }
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(pos) = rest.find('&') {
        out.push_str(&rest[..pos]);
        let tail = &rest[pos..];
        let (decoded, len) = if tail.starts_with("&amp;") {
            (Some('&'), 5)
        } else if tail.starts_with("&lt;") {
            (Some('<'), 4)
        } else if tail.starts_with("&gt;") {
            (Some('>'), 4)
        } else if tail.starts_with("&quot;") {
            (Some('"'), 6)
        } else if tail.starts_with("&apos;") {
            (Some('\''), 6)
        } else {
            (None, 1)
        };
        match decoded {
            Some(c) => out.push(c),
            None => out.push('&'),
        }
        rest = &rest[pos + len..];
    }
    out.push_str(rest);
    out
}

/* ------------------------------------------------------------------ */
/*  事件载荷                                                            */
/* ------------------------------------------------------------------ */

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SysNotificationPayload {
    pub id: u32,
    pub app_name: String,
    pub title: String,
    pub body: String,
    pub aumid: String,
}

/// 本应用 OS toast 的 AUMID（os_notify.rs 用 tauri-winrt-notification 的
/// PowerShell 身份直发）。
///
/// R4-19：**不能**只按它过滤——用户/脚本自己用 PowerShell 发的通知挂在同一
/// AUMID 下，一刀切会把它们一并丢掉。回环过滤的真实判据是「AUMID 命中 **且**
/// 标题+正文与刚发出的自发 toast 指纹一致」，见
/// [`crate::os_notify::is_self_toast`]。本函数退化为「是否可能属于本应用」的
/// 前置判定（避免为每条第三方通知都去查指纹表）。
pub fn is_own_toast_aumid(aumid: &str) -> bool {
    aumid.contains("WindowsPowerShell") && aumid.contains("powershell.exe")
}

/* ------------------------------------------------------------------ */
/*  设置镜像读取                                                        */
/* ------------------------------------------------------------------ */

/// 从设置镜像读 notifications.systemListener（默认 true；读失败回默认）。
/// A-4：镜像读取收敛到 settings_mirror 单一助手。
fn read_enabled_from_mirror(app: &AppHandle) -> bool {
    crate::settings_mirror::view(app)
        .notifications
        .system_listener
        .unwrap_or(true)
}

/// 设置页即时开关（前端持久化镜像负责下次启动；本命令只翻运行时标志）。
#[tauri::command]
pub fn set_sysnotify_enabled(window: tauri::Window, enabled: bool) -> Result<(), String> {
    // 窗口闸门：开关驱动系统通知轮询，不给 web-preview 远程页面。
    if !crate::trusted_window(window.label()) {
        return Err("untrusted window".into());
    }
    ENABLED.store(enabled, Ordering::SeqCst);
    if enabled {
        // 重新打开时清掉旧的水位线陈旧计时，看门狗立刻能看出「轮询在跑」。
        LAST_ATTEMPT_MS.store(now_ms(), Ordering::SeqCst);
    }
    Ok(())
}

/* ------------------------------------------------------------------ */
/*  轮询线程（Windows）                                                 */
/* ------------------------------------------------------------------ */

/// 投递范围与 media.rs 一致：全部 widget 窗口 + 设置窗（quick-note /
/// taskbar-net 不需要系统通知镜像）。
fn emit_payload(app: &AppHandle, payload: &SysNotificationPayload) {
    use tauri::Emitter;
    let _ = app.emit_filter(EVENT_CAPTURED, payload, |win| match win {
        tauri::EventTarget::WebviewWindow { label }
        | tauri::EventTarget::Webview { label }
        | tauri::EventTarget::Window { label }
        | tauri::EventTarget::AnyLabel { label } => {
            label == "settings" || label.starts_with("widget-")
        }
        _ => false,
    });
}

#[cfg(windows)]
fn poll_thread(app: AppHandle, gen: u64, state: Arc<Mutex<NotifSyncState>>) {
    use windows::UI::Notifications::Management::UserNotificationListener;
    use windows::UI::Notifications::NotificationKinds;

    //
    let Some(_com) = crate::win_com::enter(crate::win_com::Apartment::Mta) else {
        log::error!("sysnotify: COM init failed");
        return;
    };

    // RM-01：状态由 spawn_poll 透传（进程级 SYNC_STATE），不在此新建——否则
    // 看门狗重启后新线程会重新 bootstrap 并吞掉停摆期间的通知。

    let listener = match UserNotificationListener::Current() {
        Ok(l) => l,
        Err(e) => {
            log::warn!("sysnotify: UserNotificationListener unavailable: {e}");
            return;
        }
    };

    let mut access_ok = false;
    let mut last_access_warn = std::time::Instant::now() - Duration::from_secs(ACCESS_RETRY_MS);
    let mut last_rollback_log = std::time::Instant::now() - Duration::from_secs(600);

    loop {
        if GENERATION.load(Ordering::Acquire) != gen {
            return; // 已被看门狗替换：本线程自弃，避免双轮询。
        }
        // P1-2（missed-wakeup）：代数取于 ENABLED 检查之前——变更若落在
        // 「检查之后、进入等待之前」，wait_for_change_since 因代数已前进
        // 立即返回，重开监听不再等 10s 兜底。
        let mirror_seen = crate::settings_mirror::generation();
        if !ENABLED.load(Ordering::SeqCst) {
            // B-5：禁用态不再与启用态同频 2s 空醒——等镜像变更即醒
            // （重新打开监听即时生效），10s 兜底复查。
            crate::settings_mirror::wait_for_change_since(mirror_seen, Duration::from_secs(10));
            continue;
        }
        LAST_ATTEMPT_MS.store(now_ms(), Ordering::SeqCst);

        if !access_ok {
            let access = listener.RequestAccessAsync().map(|op| op.join());
            match access {
                Ok(Ok(windows::UI::Notifications::Management::UserNotificationListenerAccessStatus::Allowed)) => {
                    access_ok = true;
                    log::info!("sysnotify: notification access granted");
                    let _ = tauri::Emitter::emit(&app, EVENT_STATUS, serde_json::json!({ "access": "ok" }));
                }
                _ => {
                    if last_access_warn.elapsed() >= Duration::from_secs(ACCESS_RETRY_MS) {
                        last_access_warn = std::time::Instant::now();
                        let retry_s = ACCESS_RETRY_MS / 1000;
                        log::warn!("sysnotify: access denied (设置 > 隐私和安全性 > 通知)，{retry_s}s 后重试");
                        let _ = tauri::Emitter::emit(&app, EVENT_STATUS, serde_json::json!({ "access": "denied" }));
                    }
                    std::thread::sleep(Duration::from_millis(ACCESS_RETRY_MS.min(POLL_INTERVAL_MS * 8)));
                    continue;
                }
            }
        }

        match listener
            .GetNotificationsAsync(NotificationKinds::Toast)
            .map(|op| op.join())
        {
            Ok(Ok(view)) => {
                LAST_SNAPSHOT_MS.store(now_ms(), Ordering::SeqCst);
                let mut ids = Vec::new();
                let mut notes = Vec::new();
                let size = view.Size().unwrap_or(0);
                for i in 0..size {
                    if let Ok(n) = view.GetAt(i) {
                        if let Ok(id) = n.Id() {
                            ids.push(id);
                        }
                        notes.push(n);
                    }
                }
                // 锁中毒与全仓惯例一致走 into_inner 恢复（此前静默降级 Empty
                // 会让本拍通知全部漏收）；advance 纯内存无 poisoned 不变式风险。
                let outcome = state
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .advance(&ids);
                match outcome {
                    AdvanceOutcome::New(fresh) => {
                        for n in notes {
                            let Ok(id) = n.Id() else { continue };
                            if !fresh.contains(&id) {
                                continue;
                            }
                            if let Some(p) = extract_payload(&n) {
                                log::debug!(
                                    "sysnotify: captured [{}] {} · {}",
                                    p.id,
                                    p.app_name,
                                    p.title
                                );
                                emit_payload(&app, &p);
                            }
                        }
                    }
                    AdvanceOutcome::CounterRolledBack
                        if last_rollback_log.elapsed() >= Duration::from_secs(600) =>
                    {
                        last_rollback_log = std::time::Instant::now();
                        log::warn!(
                            "sysnotify: notification id counter rolled back; watermark reset"
                        );
                    }
                    _ => {}
                }
            }
            Ok(Err(e)) => {
                //
                log::warn!("sysnotify: GetNotificationsAsync failed: {e}");
                access_ok = false;
            }
            Err(e) => {
                log::warn!("sysnotify: GetNotificationsAsync dispatch failed: {e}");
            }
        }

        // 睡眠切成小片，缩短被替换 / 被关闭时的退出延迟。
        let deadline = now_instant() + Duration::from_millis(POLL_INTERVAL_MS);
        while now_instant() < deadline {
            if GENERATION.load(Ordering::Acquire) != gen || !ENABLED.load(Ordering::SeqCst) {
                break;
            }
            std::thread::sleep(Duration::from_millis(250));
        }
    }
}

/// 从 UserNotification 提取展示载荷；提取失败（无 Visual / 无文本）返回 None。
#[cfg(windows)]
fn extract_payload(
    n: &windows::UI::Notifications::UserNotification,
) -> Option<SysNotificationPayload> {
    use windows::core::Interface;
    let id = n.Id().unwrap_or(0);
    let (app_name, aumid) = match n.AppInfo() {
        Ok(info) => {
            let aumid = info
                .AppUserModelId()
                .map(|s| s.to_string())
                .unwrap_or_default();
            let name = info
                .DisplayInfo()
                .and_then(|d| d.DisplayName().map(|s| s.to_string()))
                .unwrap_or_default();
            (name, aumid)
        }
        Err(_) => (String::new(), String::new()),
    };
    let toast = n
        .Notification()
        .ok()?
        .cast::<windows::UI::Notifications::ToastNotification>()
        .ok()?;
    let xml = toast
        .Content()
        .ok()?
        .GetXml()
        .map(|s| s.to_string())
        .unwrap_or_default();
    let texts = extract_toast_texts(&xml);
    if texts.is_empty() {
        return None;
    }
    let title = normalize_single_line(&texts[0]);
    let body = normalize_single_line(&texts[1..].join(" "));
    if title.is_empty() && body.is_empty() {
        return None;
    }
    // R4-19：回环过滤按「内容指纹」而非 AUMID 一刀切——只丢本进程刚发出的
    // 那几条（标题+正文一致且在 TTL 内），用户/脚本用 PowerShell 发的通知
    // 不再被误吞。
    if is_own_toast_aumid(&aumid) && crate::os_notify::is_self_toast(&title, &body) {
        return None;
    }
    Some(SysNotificationPayload {
        id,
        app_name: if app_name.is_empty() {
            "系统通知".into()
        } else {
            app_name
        },
        title,
        body,
        aumid,
    })
}

/* ------------------------------------------------------------------ */
/*  启动入口 + 看门狗监督线程                                           */
/* ------------------------------------------------------------------ */

pub fn start_system_notification_watcher(app: AppHandle) {
    ENABLED.store(read_enabled_from_mirror(&app), Ordering::SeqCst);
    spawn_poll(app.clone());
    // RUST-7（第九轮审查）：看门狗 spawn 失败此前被 .ok() 静默吞掉——轮询
    // 线程一旦停摆将无人重启，系统通知监听永久失效且无痕。
    if let Err(e) = std::thread::Builder::new()
        .name("sysnotify-watchdog".into())
        .spawn(move || watchdog_loop(app))
    {
        log::error!("sysnotify: spawn 看门狗线程失败: {e}（轮询停摆后通知监听将无法自愈）");
    }
}

fn spawn_poll(app: AppHandle) {
    /* P2-6：僵尸线程闸门。WinRT 调用挂死时旧线程永远不会走到退出分支
    （既不检查 GENERATION 也不释放资源），看门狗每 120s 补一条就真的是
    「一天最多 720 条」。数超过 MAX_STUCK_POLLERS 说明前面几条都卡住了：
    停止补 spawn，只留日志——把「无界泄漏」换成「有界放弃」。 */
    let live = LIVE_POLLERS.fetch_add(1, Ordering::AcqRel) + 1;
    if live > u64::from(MAX_STUCK_POLLERS) {
        LIVE_POLLERS.fetch_sub(1, Ordering::AcqRel);
        log::warn!(
            "sysnotify: 已有 {MAX_STUCK_POLLERS} 条轮询线程疑似卡死，跳过本次重启（系统通知监听暂停，重启应用可恢复）"
        );
        return;
    }
    let gen = GENERATION.fetch_add(1, Ordering::AcqRel) + 1;
    LAST_ATTEMPT_MS.store(now_ms(), Ordering::SeqCst);
    // RM-01：水位线状态从进程级静态透传给新轮询线程——看门狗重启沿用同一份
    // `seen` / watermark，只有进程首次启动那一次会 bootstrap。
    // P3-20：取状态的接线收到 `poll_state_for_restart`（单测可直接断言 ptr_eq，
    // 而不是只测状态结构本身）。
    let state = poll_state_for_restart();
    // RUST-7（第九轮审查）：轮询线程 spawn 失败此前被 .ok() 静默吞掉——
    // 系统通知监听本轮不可用；看门狗若在跑会在下一停摆判定后重试本函数。
    if let Err(e) = std::thread::Builder::new()
        .name("sysnotify-poll".into())
        .spawn(move || {
            #[cfg(windows)]
            poll_thread(app, gen, state);
            #[cfg(not(windows))]
            let _ = (app, gen, state);
            // P2-6：线程正常退出时才减计数——卡死的线程永远走不到这里，
            // 计数因此如实反映「还活着/已卡死」的条数上限。
            LIVE_POLLERS.fetch_sub(1, Ordering::AcqRel);
        })
    {
        LIVE_POLLERS.fetch_sub(1, Ordering::AcqRel);
        log::error!("sysnotify: spawn 轮询线程失败: {e}（系统通知监听将不可用）");
    }
}

//
fn watchdog_loop(app: AppHandle) {
    let mut last_restart =
        std::time::Instant::now() - Duration::from_millis(WATCHDOG_RESTART_MIN_GAP_MS);
    let mut last_warn = std::time::Instant::now() - Duration::from_secs(300);
    loop {
        std::thread::sleep(Duration::from_millis(WATCHDOG_INTERVAL_MS));
        if !ENABLED.load(Ordering::SeqCst) {
            continue;
        }
        let attempt = LAST_ATTEMPT_MS.load(Ordering::Acquire);
        if attempt == 0 {
            continue; // 尚未发起过第一轮：交给轮询自己。
        }
        let silent_ms = now_ms().saturating_sub(attempt);
        if silent_ms < WATCHDOG_STALE_MS {
            continue;
        }
        if last_warn.elapsed() >= Duration::from_secs(300) {
            last_warn = std::time::Instant::now();
            let snap = LAST_SNAPSHOT_MS.load(Ordering::Acquire);
            let snap_age = if snap == 0 {
                -1i64
            } else {
                now_ms().saturating_sub(snap) as i64
            };
            log::warn!(
                "sysnotify: watchdog — 轮询已 {silent_ms}ms 没有任何一次发起（上次快照 {snap_age}ms 前），疑似停摆，重启轮询线程"
            );
        }
        if last_restart.elapsed() >= Duration::from_millis(WATCHDOG_RESTART_MIN_GAP_MS) {
            last_restart = std::time::Instant::now();
            spawn_poll(app.clone());
        }
    }
}

/* ------------------------------------------------------------------ */
/*  单元测试（纯逻辑，无 WinRT 依赖）                                   */
/* ------------------------------------------------------------------ */

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bootstrap_sets_watermark_without_emitting() {
        let mut s = NotifSyncState::new();
        assert_eq!(s.advance(&[5, 9, 7]), AdvanceOutcome::Bootstrap);
        assert_eq!(s.watermark, 9);
        assert_eq!(s.advance(&[9]), AdvanceOutcome::NoChange);
    }

    #[test]
    fn new_ids_above_watermark_emit_sorted() {
        let mut s = NotifSyncState::new();
        s.advance(&[9]);
        assert_eq!(s.advance(&[12, 9, 11]), AdvanceOutcome::New(vec![11, 12]));
        assert_eq!(s.watermark, 12);
    }

    #[test]
    fn counter_rollback_resets_watermark_once() {
        let mut s = NotifSyncState::new();
        s.advance(&[100]);
        s.advance(&[105]);
        // 计数器重置：新快照最大 ID 落到水位线下且从未见过。
        assert_eq!(s.advance(&[3]), AdvanceOutcome::CounterRolledBack);
        assert_eq!(s.watermark, 3);
        // 之后的正常递增恢复捕获。
        assert_eq!(s.advance(&[4]), AdvanceOutcome::New(vec![4]));
    }

    #[test]
    fn seen_ids_below_watermark_do_not_trigger_rollback() {
        let mut s = NotifSyncState::new();
        s.advance(&[10, 11]);
        // 通知中心重排后旧通知（已见过）回到快照里：不算回退。
        assert_eq!(s.advance(&[10]), AdvanceOutcome::NoChange);
        assert_eq!(s.watermark, 11);
    }

    #[test]
    fn seen_capacity_is_bounded() {
        let mut s = NotifSyncState::new();
        let ids: Vec<u32> = (1..=600).collect();
        s.advance(&ids);
        assert!(s.seen.len() <= SEEN_ID_CAPACITY);
        // 淘汰掉的老 ID 再出现时会被当成「从未见过」——但它们低于水位线，
        // 走的是回退护栏分支重置水位线，不会静默。
        assert_eq!(s.advance(&[1]), AdvanceOutcome::CounterRolledBack);
    }

    #[test]
    fn empty_snapshot_is_noop() {
        let mut s = NotifSyncState::new();
        assert_eq!(s.advance(&[]), AdvanceOutcome::Empty);
        assert!(!s.bootstrapped);
    }

    /// RM-01：看门狗重启轮询线程后必须沿用同一份状态——否则停摆期间到达的
    /// 通知会被新线程当成存量吞掉（旧实现每次都在 poll_thread 内新建
    /// `NotifSyncState`，重启后 `bootstrapped=false` 又走一次 Bootstrap）。
    #[test]
    fn restart_reuses_watermark_and_seen_state() {
        // 线程 A：进程首次启动，首帧只建水位线（通知中心存量不弹）。
        let state = Arc::new(Mutex::new(NotifSyncState::new()));
        {
            let mut s = state.lock().unwrap();
            assert_eq!(s.advance(&[10, 11]), AdvanceOutcome::Bootstrap);
        }
        // 线程 A 卡死在 WinRT 调用里（>30s），期间到达 12 / 13；看门狗
        // spawn 线程 B，拿到的是同一个 Arc。
        {
            let mut s = state.lock().unwrap();
            assert!(s.bootstrapped, "重启后不得重新 bootstrap");
            assert_eq!(s.advance(&[12, 13]), AdvanceOutcome::New(vec![12, 13]));
            assert_eq!(s.watermark, 13);
        }
        // `seen` 集合同样沿用：通知中心重排把已见旧 ID 放回快照，不得被
        // 误判成「计数器重置」。
        {
            let mut s = state.lock().unwrap();
            assert_eq!(s.advance(&[10, 13]), AdvanceOutcome::NoChange);
            assert_eq!(s.watermark, 13);
        }
        // 对照（旧行为）：每次新建状态时重启首拍又变 Bootstrap，12/13 被吞。
        let mut fresh = NotifSyncState::new();
        assert_eq!(fresh.advance(&[12, 13]), AdvanceOutcome::Bootstrap);
    }

    /// RM-01：水位线状态是进程级单例，`spawn_poll` 每次都取到同一份。
    #[test]
    fn sync_state_is_process_wide_singleton() {
        assert!(
            Arc::ptr_eq(sync_state(), sync_state()),
            "进程级 NotifSyncState 必须唯一（看门狗重启沿用）"
        );
    }

    /// P3-20：接线级断言——`spawn_poll` 取状态的那一步在「已有水位线之后」
    /// 仍返回同一个 Arc，且该状态已 bootstrap（重启不会重新吞存量）。
    #[test]
    fn restart_wiring_reuses_same_state_after_bootstrap() {
        let first = poll_state_for_restart();
        {
            let mut s = first.lock().unwrap_or_else(|p| p.into_inner());
            s.advance(&[1, 2]);
            assert!(s.bootstrapped);
        }
        let second = poll_state_for_restart();
        assert!(
            Arc::ptr_eq(&first, &second),
            "重启必须沿用同一份状态（新实例会重新 bootstrap，停摆期通知被吞）"
        );
        let s = second.lock().unwrap_or_else(|p| p.into_inner());
        assert!(s.bootstrapped, "复用状态下不得再次 bootstrap");
        assert_eq!(s.watermark, 2);
    }

    #[test]
    fn normalize_collapses_control_and_whitespace() {
        assert_eq!(
            normalize_single_line("  hello \r\n\t world  "),
            "hello world"
        );
        assert_eq!(normalize_single_line("a\u{0000}b"), "a b");
        assert_eq!(normalize_single_line("emoji 🎵 ok"), "emoji 🎵 ok");
        assert_eq!(normalize_single_line(""), "");
        assert_eq!(normalize_single_line(" \r\n "), "");
    }

    #[test]
    fn toast_xml_extraction_takes_text_elements_in_order() {
        let xml = "<toast><visual><binding template=\"ToastGeneric\">\
                   <text>标题A</text><text>第一行</text><text>第二行</text>\
                   </binding></visual></toast>";
        assert_eq!(extract_toast_texts(xml), vec!["标题A", "第一行", "第二行"]);
    }

    #[test]
    fn toast_xml_decodes_entities() {
        let xml = "<toast><text>A &amp; B &lt;x&gt;</text></toast>";
        assert_eq!(extract_toast_texts(xml), vec!["A & B <x>"]);
    }

    #[test]
    fn toast_xml_without_text_returns_empty() {
        assert!(extract_toast_texts("<toast><visual></visual></toast>").is_empty());
        assert!(extract_toast_texts("").is_empty());
    }

    #[test]
    fn own_toast_aumid_is_filtered() {
        assert!(is_own_toast_aumid(
            "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe"
        ));
        assert!(!is_own_toast_aumid("com.spotify.Client"));
    }
}
