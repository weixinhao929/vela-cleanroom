//

use std::sync::atomic::{AtomicBool, Ordering};

use tauri::Manager;

/// 最近一次已知的防捕获开关（启动时同步读镜像播种，之后由 watcher 维护）。
/// 建窗点读它避免每次建窗都打一次 SQLite。
static ANTI_CAPTURE_ON: AtomicBool = AtomicBool::new(false);

/// 防捕获覆盖的窗口 label（纯函数，单测覆盖）。snip 截图覆盖窗一并排除：
/// 录屏中呼出截图工具时选择框不会入镜；其冻结帧抓屏同样会跳过已排除的
/// Vela 窗口（GDI BitBlt 尊重 display affinity），截图本身体现一致隐私语义。
/// launcher（RS-05）：全屏启动台会列出全部已安装应用与用户搜索词，开启防
/// 捕获后同样不得入镜。
pub fn is_protected_label(label: &str) -> bool {
    label.starts_with("widget-")
        || matches!(
            label,
            "settings"
                | "quick-note"
                | "fullscreen"
                | "super-panel"
                | "web-preview"
                | "taskbar-net"
                | "launcher"
                | "snip"
        )
}

/// 从设置快照 (`state:prefs` 的 settings 子对象 / 镜像 `app:settings:v1`) 提取
/// `extra.antiCapture`；缺失 / 非布尔 → None（增量回填不得把局部快照当成
/// 「关」，与 tray.rs 的 taskbar_enabled_in_settings_value 同口径）。
pub fn anti_capture_in_settings_value(v: &serde_json::Value) -> Option<bool> {
    v.get("extra")?.get("antiCapture")?.as_bool()
}

/// 字符串入口（仅单测使用）。
#[cfg(test)]
pub fn anti_capture_in_settings_json(json: &str) -> Option<bool> {
    let v: serde_json::Value = serde_json::from_str(json).ok()?;
    anti_capture_in_settings_value(&v)
}

/// 读镜像取当前开关（任何失败 → false，默认关）。
fn read_enabled(app: &tauri::AppHandle) -> bool {
    crate::settings_mirror::view(app)
        .extra
        .anti_capture
        .unwrap_or(false)
}

/// 启动时同步播种开关（在首批窗口创建之前调用一次）。
pub fn prime_from_mirror(app: &tauri::AppHandle) {
    let on = read_enabled(app);
    ANTI_CAPTURE_ON.store(on, Ordering::SeqCst);
}

/// 建窗点挂钩：开关开启时对新窗口应用防捕获。幂等（静态量关闭时零成本）。
/// 主线程调用（建窗路径本身在主线程）。
pub fn apply_if_enabled(win: &tauri::WebviewWindow) {
    if !ANTI_CAPTURE_ON.load(Ordering::SeqCst) {
        return;
    }
    apply_to(win, true);
}

/// 对单个窗口应用 / 解除 display affinity。非 Vela 自有 label 不碰。
fn apply_to(win: &tauri::WebviewWindow, enabled: bool) {
    if !is_protected_label(win.label()) {
        return;
    }
    #[cfg(windows)]
    {
        use windows::Win32::UI::WindowsAndMessaging::{
            SetWindowDisplayAffinity, WDA_EXCLUDEFROMCAPTURE, WDA_NONE,
        };
        let Ok(hwnd) = win.hwnd() else {
            return;
        };
        let affinity = if enabled {
            WDA_EXCLUDEFROMCAPTURE
        } else {
            WDA_NONE
        };
        // SAFETY: hwnd 来自 Tauri 持有的活窗口；SetWindowDisplayAffinity 对
        // 自有进程窗口跨线程调用安全（user32 属性设置类 API）。
        let result = unsafe { SetWindowDisplayAffinity(hwnd, affinity) };
        if result.is_err() {
            // 旧版 Win10（<2004）不支持 0x11：降级为无效果，仅记录告警。
            log::warn!(
                "anticapture: set affinity {} on '{}' failed: {:?}",
                if enabled { "exclude" } else { "none" },
                win.label(),
                result
            );
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (win, enabled);
    }
}

/// 对当前全部 Vela 窗口重放应用 / 解除（watcher 首轮与开关翻转时用）。
fn apply_all(app: &tauri::AppHandle, enabled: bool) {
    for (_, win) in app.webview_windows() {
        apply_to(&win, enabled);
    }
}

/// 某一轮 watcher 是否需要重放窗口 affinity（纯函数，单测覆盖）。
///
/// `first_round`（RS-10）：**首轮无条件重放**。启动时序上 `prime_from_mirror`
/// 晚于部分建窗点（taskbar-net / 启动台等），这些窗口建出来时
/// `ANTI_CAPTURE_ON` 仍是 false、`apply_if_enabled` 直接早退；播种之后开关
/// 「没变」，旧的「只在翻转时 apply_all」让它们整个会话都裸奔在录屏里。
/// 首轮补一次是幂等的（`SetWindowDisplayAffinity` 可重复设置，关闭态写
/// `WDA_NONE` 对未设过属性的窗口无害）。
fn should_apply_round(first_round: bool, changed: bool) -> bool {
    first_round || changed
}

/// 镜像变更监视线程：变更即醒（settings_mirror Condvar）+ 60s 兜底重读。
/// 值未变时不动窗口（省 user32 调用；display affinity 无需周期重放，窗口
/// 重建由建窗点挂钩覆盖）。
pub fn start_anticapture_watcher(app: tauri::AppHandle) {
    /* RS-12：线程配额/内存耗尽时 `spawn` 失败——此前 `.expect` 会让整个
    应用在 setup 期 panic（窗口/托盘已建好，用户看到的是「起不来」）。
    防捕获只是隐私增强，装不上就降级：投递侧 `apply_if_enabled` 仍按镜像
    播种值生效，只是开关翻转不再热重放到既有窗口。 */
    let spawned = std::thread::Builder::new()
        .name("vela-anticapture".to_string())
        .spawn(move || {
            let mut first_round = true;
            loop {
                // P1-2（missed-wakeup）：代数先于镜像读取——变更若落在「读取之后、
                // 进入等待之前」，wait_for_change_since 因代数已前进而立即返回，
                // 防截屏开关不再等 60s 兜底。
                let seen = crate::settings_mirror::generation();
                let on = read_enabled(&app);
                let prev = ANTI_CAPTURE_ON.swap(on, Ordering::SeqCst);
                let first = std::mem::replace(&mut first_round, false);
                if should_apply_round(first, on != prev) {
                    if first {
                        log::info!("anticapture: first round replay (on={on})");
                    } else {
                        log::info!("anticapture: {} -> applying to all windows", on);
                    }
                    let app2 = app.clone();
                    let _ = app.run_on_main_thread(move || apply_all(&app2, on));
                }
                crate::settings_mirror::wait_for_change_since(
                    seen,
                    std::time::Duration::from_secs(60),
                );
            }
        });
    if let Err(e) = spawned {
        log::error!(
            "anticapture: failed to spawn watcher thread: {e}（防捕获开关将不再热生效，仅建窗期生效）"
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn protected_labels_cover_all_vela_windows() {
        // 画布层（全部槽位）与所有辅助窗都受保护。
        for label in [
            "widget-0",
            "widget-3",
            "settings",
            "quick-note",
            "fullscreen",
            "super-panel",
            "web-preview",
            "taskbar-net",
            "launcher",
            "snip",
        ] {
            assert!(is_protected_label(label), "{label} 应受防捕获保护");
        }
    }

    #[test]
    fn launcher_is_protected() {
        // RS-05：启动台列出全部已安装应用与搜索词，必须与其它 Vela 窗同保护。
        assert!(is_protected_label("launcher"));
    }

    #[test]
    fn first_round_always_replays_affinity() {
        // RS-10：首轮无论开关是否「翻转」都要重放（补播种前建出的窗口）。
        assert!(should_apply_round(true, false));
        assert!(should_apply_round(true, true));
        // 之后只在翻转时重放，避免 60s 兜底空转打 user32。
        assert!(!should_apply_round(false, false));
        assert!(should_apply_round(false, true));
    }

    #[test]
    fn unknown_labels_are_untouched() {
        // 未知 label（未来窗口 / 拼写错误）不碰，宁可漏保护也不误伤第三方。
        for label in ["", "unknown", "widgetify", "settings2", "main"] {
            assert!(!is_protected_label(label), "{label} 不应被保护");
        }
    }

    #[test]
    fn state_prefs_payload_is_unwrapped_before_reading_anti_capture() {
        // state:prefs 的载荷是 { revision, settings }；settings 内才是 extra。
        let payload = serde_json::json!({
            "revision": 7,
            "settings": { "extra": { "antiCapture": true } }
        });
        let settings = payload.get("settings").unwrap();
        assert_eq!(anti_capture_in_settings_value(settings), Some(true));
        // 根上直接放 extra（旧镜像形状）在包装载荷里读不到——监听必须先解包。
        assert_eq!(anti_capture_in_settings_value(&payload), None);
    }

    #[test]
    fn anti_capture_extracts_only_explicit_bool() {
        // 镜像快照与旧跨窗载荷同形。
        assert_eq!(
            anti_capture_in_settings_json(r#"{"extra":{"antiCapture":true}}"#),
            Some(true)
        );
        assert_eq!(
            anti_capture_in_settings_json(
                r#"{"instanceId":"w1","extra":{"antiCapture":false},"general":{}}"#
            ),
            Some(false)
        );
        // 缺字段 / 类型错 / 非 JSON → None（增量回填不动状态）。
        assert_eq!(anti_capture_in_settings_json(r#"{"extra":{}}"#), None);
        assert_eq!(
            anti_capture_in_settings_json(r#"{"extra":{"antiCapture":"yes"}}"#),
            None
        );
        assert_eq!(anti_capture_in_settings_json(r#"{"general":{}}"#), None);
        assert_eq!(anti_capture_in_settings_json("{oops"), None);
        assert_eq!(anti_capture_in_settings_json(""), None);
        assert_eq!(anti_capture_in_settings_json("[]"), None);
    }
}
