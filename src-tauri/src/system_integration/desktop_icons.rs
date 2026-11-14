//! 桌面图标显隐：定位 `SHELLDLL_DefView`（`Progman` 直挂 / `WorkerW` 兄弟 /
//! 顶层三种布局）后发经典 `WM_COMMAND 0x7402` 切换，并以 Explorer 镜像到
//! 注册表的值作为「已生效」判据（窗口树在两种状态下都可见，答不了这个问题）。

use crate::command_result::{blocking_msg, CommandResult};

/// Explorer mirrors the desktop "Show desktop icons" toggle here (1 = hidden).
/// The value is absent on a fresh profile, which means icons are shown.
const DESKTOP_ICONS_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Explorer\Advanced";
const DESKTOP_ICONS_HIDDEN_VALUE: &str = "HideIcons";
/// Locates the desktop `SHELLDLL_DefView` window. Depending on wallpaper mode
/// Windows parents it either directly under `Progman` or under a `WorkerW`
/// sibling spawned after wallpaper-type changes, so all known layouts are
/// probed before giving up.
#[cfg(windows)]
fn find_shell_view() -> windows::Win32::Foundation::HWND {
    use windows::core::HSTRING;
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{FindWindowExW, FindWindowW};

    let view_class = HSTRING::from("SHELLDLL_DefView");
    // SAFETY: read-only system window handle queries.
    unsafe {
        let progman = crate::win_shell::find_desktop().unwrap_or_default();
        if !progman.0.is_null() {
            let view = FindWindowExW(Some(progman), None, &view_class, None).unwrap_or_default();
            if !view.0.is_null() {
                return view;
            }
        }
        // Dozens of unrelated top-level `WorkerW` windows exist at any time and
        // `FindWindowW` only yields the z-order-first one, so walk them all.
        let workerw_class = HSTRING::from(crate::win_shell::WORKERW);
        let mut after: Option<HWND> = None;
        loop {
            let workerw = FindWindowExW(None, after, &workerw_class, None).unwrap_or_default();
            if workerw.0.is_null() {
                break;
            }
            let view = FindWindowExW(Some(workerw), None, &view_class, None).unwrap_or_default();
            if !view.0.is_null() {
                return view;
            }
            after = Some(workerw);
        }
        // Some shell builds expose the view as a top-level window.
        FindWindowW(&view_class, None).unwrap_or_default()
    }
}

/// Shows or hides the native Windows desktop icons from the shell. Reuses the
/// classic `SHELLDLL_DefView` + `WM_COMMAND` toggle so widgets can fully
/// replace the traditional icon stack.
///
/// async + spawn_blocking：`SendMessageTimeoutW(SMTO_NORMAL, 1000)` 最长阻塞
/// 1 秒（shell 挂起时真会发生）；同步命令跑在 Tauri 主线程上会冻结所有窗口。
#[tauri::command]
pub async fn set_desktop_icons(window: tauri::Window, show: bool) -> CommandResult<()> {
    if !crate::trusted_window(window.label()) {
        return Err("untrusted window".into());
    }
    // 0x7402 is a toggle: two overlapping calls (a quick off→on flip) could
    // both probe before either lands and cancel each other out.
    static DESKTOP_ICONS_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]（闭包已返回 `Result<_, String>`）。
    blocking_msg(move || {
        let _serialized = DESKTOP_ICONS_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        set_desktop_icons_blocking(show)
    })
    .await
}

fn set_desktop_icons_blocking(show: bool) -> Result<(), String> {
    #[cfg(windows)]
    {
        // The 0x7402 command TOGGLES icon visibility, so blindly sending it for
        // the requested state would invert the setting when it already matches
        // (e.g. `set_desktop_icons(false)` with icons already hidden would SHOW
        // them). Query the current state first and only toggle on a difference,
        // which makes the command idempotent.
        if desktop_icons_visible() == show {
            return Ok(());
        }
        use windows::Win32::Foundation::{LPARAM, WPARAM};
        use windows::Win32::UI::WindowsAndMessaging::{
            SendMessageTimeoutW, SMTO_NORMAL, WM_COMMAND,
        };

        // SAFETY: FindWindowW/FindWindowExW/SendMessageTimeoutW operate on
        // system window handles.
        let delivered = unsafe {
            let shell_view = find_shell_view();
            if shell_view.0.is_null() {
                return Err("无法定位桌面视图".to_string());
            }
            let mut result = 0usize;
            const TOGGLE_ICONS_ID: usize = 0x7402;
            SendMessageTimeoutW(
                shell_view,
                WM_COMMAND,
                WPARAM(TOGGLE_ICONS_ID),
                LPARAM(0),
                SMTO_NORMAL,
                1000,
                Some(&mut result),
            )
        };
        // Zero means the call failed or timed out, i.e. explorer never ran it.
        if delivered.0 == 0 {
            return Err("桌面图标切换超时".to_string());
        }
        // Explorer mirrors the new state to the registry shortly after handling
        // the message (~100-300ms observed); confirm it landed rather than
        // assuming success.
        for _ in 0..10 {
            if desktop_icons_visible() == show {
                return Ok(());
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        Err("桌面图标切换未生效".to_string())
    }
    #[cfg(not(windows))]
    {
        let _ = show;
        Err("Desktop icon control is only supported on Windows".to_string())
    }
}
/// Reports whether the native desktop icons are currently visible.
#[tauri::command]
pub fn get_desktop_icons(window: tauri::Window) -> Result<bool, String> {
    crate::require_settings_window(&window)?;
    Ok(desktop_icons_visible())
}

/// Explorer records the toggle in the registry; the window tree cannot answer
/// this because `SHELLDLL_DefView` exists (and reports `IsWindowVisible`) in
/// both states.
fn desktop_icons_visible() -> bool {
    #[cfg(windows)]
    {
        let hkcu = winreg::RegKey::predef(winreg::enums::HKEY_CURRENT_USER);
        hkcu.open_subkey(DESKTOP_ICONS_KEY)
            .and_then(|advanced| advanced.get_value::<u32, _>(DESKTOP_ICONS_HIDDEN_VALUE))
            .map(|hidden| hidden == 0)
            .unwrap_or(true)
    }
    #[cfg(not(windows))]
    {
        true
    }
}
