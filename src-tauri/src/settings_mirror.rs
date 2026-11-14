//! 设置镜像（`app:settings:v1`）读取与变更通知的单一入口（A-4/B-2/G-2）。
//!
//! 此前 super_panel / push_server / double_tap / sysnotify / tray / injector
//! 六处各自复制「acquire read_db → SettingsRepo::get → serde_json 解析 →
//! 容错默认」的样板，默认值与容错各自为政；且配置线程以 2s 周期轮询
//! SQLite 读配置。本模块收敛为：
//!  - [`read_json`]：读镜像并解析为 JSON（失败返回 None，调用方给默认）；
//!  - [`notify_changed`]：写路径（set_setting / 导入 / 重置）落库后调用；
//!  - [`wait_for_change_since`]：Condvar 等待变更（带兜底超时）——镜像线程从
//!    「2s 轮询」变为「变更即醒 + 周期兜底」，生效延迟从最坏 2s 降到即时。

use std::sync::{Condvar, Mutex};
use std::time::Duration;

use tauri::AppHandle;

/// 设置镜像的类型化视图（P2-6）：只声明 Rust 实际消费的字段。
///
/// 字段改名在 Rust 侧编译期可见；跨语言漂移由 `testdata/settings-default.json`
/// fixture 测试兜底。`raw` 保留原 JSON，供需要整包解析的消费者（taskbar）复用。
#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SettingsView {
    pub general: GeneralView,
    pub extra: ExtraView,
    pub notifications: NotificationsView,
    /// 原始镜像 JSON；读不到时为 None。
    #[serde(skip)]
    pub raw: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct GeneralView {
    pub language: String,
    pub double_tap_summon: DoubleTapView,
    pub super_panel: SuperPanelView,
    pub taskbar: TaskbarView,
    pub media: MediaView,
}

#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct DoubleTapView {
    pub enabled: bool,
    pub key: String,
}

#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SuperPanelView {
    pub enabled: bool,
    pub duration_ms: i64,
}

#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct TaskbarView {
    pub enabled: bool,
}

#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct MediaView {
    pub pause_others: Option<bool>,
    pub blocked_sessions: Option<Vec<String>>,
}

#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ExtraView {
    pub anti_capture: Option<bool>,
}

#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct NotificationsView {
    pub system_listener: Option<bool>,
    pub push_enabled: bool,
    pub push_port: Option<i64>,
    pub ingest_enabled: bool,
    pub todoist_enabled: bool,
    pub todoist_interval_sec: Option<i64>,
    pub todoist_confirm_gate: Option<bool>,
    pub todoist_conflict_policy: Option<String>,
    pub todoist_push_enabled: bool,
    pub todoist_push_delete: bool,
}

/// 读取并反序列化为类型化视图；缺失/解析失败给全默认。
pub fn view(app: &AppHandle) -> SettingsView {
    let raw = read_json(app);
    let mut view = raw
        .as_ref()
        .and_then(|v| serde_json::from_value::<SettingsView>(v.clone()).ok())
        .unwrap_or_default();
    view.raw = raw;
    view
}

/// 镜像键（历史线协议；改名需同步 DB 存量行迁移）。
pub const MIRROR_KEY: &str = "app:settings:v1";

/// 变更代数（仅作唤醒用途，不比较值）。
static GENERATION: Mutex<u64> = Mutex::new(0);
static COND: Condvar = Condvar::new();

/// 读镜像并解析为 JSON 值。任何一步失败返回 None（调用方按各自默认容错）。
pub fn read_json(app: &AppHandle) -> Option<serde_json::Value> {
    use tauri::Manager;
    let state = app.try_state::<crate::AppState>()?;
    let conn = state.read_db.acquire().ok()?;
    let json = crate::repositories::SettingsRepo::get(&conn, MIRROR_KEY).ok()??;
    serde_json::from_str(&json).ok()
}

/// 写路径在镜像落库后调用：唤醒全部等待线程（立即生效）。
/// F1/P3：中毒锁恢复式获取（与 generation / wait_for_change_since 一致）——
/// 此前 `if let Ok` 在锁中毒时静默跳过，等待线程会睡满兜底周期才重读，
/// 「变更即醒」退化为「最坏兜底超时才醒」。
pub fn notify_changed() {
    let mut g = GENERATION.lock().unwrap_or_else(|p| p.into_inner());
    *g = g.wrapping_add(1);
    COND.notify_all();
}

/// 当前变更代数。等待方的正确顺序：先 `generation()` 取 seen → 读镜像并
/// 处理 → `wait_for_change_since(seen, …)`——变更落在「读取之后、进入等待
/// 之前」的窗口时，等待会因代数已前进而立即返回（missed-wakeup 修复）。
pub fn generation() -> u64 {
    *GENERATION.lock().unwrap_or_else(|p| p.into_inner())
}

/// 等待 `seen` 之后的下一次镜像变更，最多 `timeout`（兜底周期：等待方借此
/// 重读配置，防御漏发通知与外部直写 DB 的情况）。进入时先比对代数：已前进
/// （seen 之后发生过变更）立即返回，不再睡满兜底周期。
pub fn wait_for_change_since(seen: u64, timeout: Duration) {
    let g = GENERATION.lock().unwrap_or_else(|p| p.into_inner());
    if *g != seen {
        return;
    }
    let _ = COND.wait_timeout(g, timeout);
}

#[cfg(test)]
mod tests {
    use super::*;

    /* generation/notify 是进程级单例：两个用例并行时，另一条 notify 会让
    「未变更应睡满」的断言提前返回。测试内串行化。 */
    static TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    /// 唤醒语义：notify 后短超时等待立即返回（不睡满）。
    #[test]
    fn notify_wakes_waiter() {
        let _g = TEST_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        let start = std::time::Instant::now();
        let (tx, rx) = std::sync::mpsc::channel::<()>();
        let h = std::thread::spawn(move || {
            wait_for_change_since(generation(), Duration::from_secs(10));
            let _ = tx.send(());
        });
        // 给等待线程拿到锁的时间（CI 慢机留 250ms）。
        std::thread::sleep(Duration::from_millis(250));
        notify_changed();
        rx.recv_timeout(Duration::from_secs(2)).expect("应被唤醒");
        h.join().expect("waiter thread");
        assert!(start.elapsed() < Duration::from_secs(3));
    }

    /// P2-6 跨语言 fixture：TS 默认设置 → JSON → Rust SettingsView。
    /// 字段改名/默认值漂移时此用例失败（TS 侧同名断言见 settings-fixture.test.ts）。
    #[test]
    fn default_fixture_parses_expected_fields() {
        let text = include_str!("../testdata/settings-default.json");
        let value: serde_json::Value = serde_json::from_str(text).expect("fixture JSON");
        let view: SettingsView = serde_json::from_value(value).expect("SettingsView 反序列化");
        assert_eq!(view.general.language, "简体中文");
        assert!(!view.general.double_tap_summon.enabled);
        assert_eq!(view.general.double_tap_summon.key, "ctrl");
        assert!(!view.general.super_panel.enabled);
        assert_eq!(view.general.super_panel.duration_ms, 500);
        assert!(!view.general.taskbar.enabled);
        assert_eq!(view.general.media.pause_others, Some(false));
        assert_eq!(view.extra.anti_capture, Some(false));
        assert_eq!(view.notifications.system_listener, Some(true));
        assert!(!view.notifications.push_enabled);
        assert_eq!(view.notifications.push_port, Some(47310));
        assert!(!view.notifications.ingest_enabled);
        assert!(!view.notifications.todoist_enabled);
        assert_eq!(view.notifications.todoist_interval_sec, Some(60));
        assert_eq!(view.notifications.todoist_confirm_gate, Some(true));
        assert_eq!(
            view.notifications.todoist_conflict_policy.as_deref(),
            Some("poll-wins")
        );
        assert!(!view.notifications.todoist_push_enabled);
        assert!(!view.notifications.todoist_push_delete);
    }

    /// missed-wakeup：seen 取走之后、进入等待之前的变更必须立刻可见
    /// （不等兜底超时）。
    #[test]
    fn change_after_seen_returns_immediately() {
        let _g = TEST_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        let seen = generation();
        notify_changed();
        let start = std::time::Instant::now();
        wait_for_change_since(seen, Duration::from_secs(10));
        /* 只证明「没有睡满 10s 兜底」；并行测试负载下 3s 阈值会偶发抖动。 */
        assert!(start.elapsed() < Duration::from_secs(8));
        /* 未变更时最多睡满兜底周期（这里用短超时验证不会挂死）。
        不要求「必须睡满 150ms」：generation 是进程级单例，其它模块的
        set_setting 合法通知也会唤醒本等待，全局断言必然在并行测试下抖动。 */
        let seen2 = generation();
        let start2 = std::time::Instant::now();
        wait_for_change_since(seen2, Duration::from_millis(150));
        assert!(start2.elapsed() < Duration::from_secs(2));
    }
}
