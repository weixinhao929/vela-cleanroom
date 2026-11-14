//! Shell / 桌面窗口常量与查找（P2-8）。
//!
//! 类名此前散落在 7 个模块；只收敛「常量 + 找窗口」，任务栏注入状态机仍留在
//! `taskbar/*`。

#[cfg(windows)]
use windows::Win32::Foundation::HWND;
#[cfg(windows)]
use windows::Win32::UI::WindowsAndMessaging::{FindWindowExW, FindWindowW};

pub(crate) const PROGMAN: &str = "Progman";
pub(crate) const WORKERW: &str = "WorkerW";
pub(crate) const SHELL_TRAY: &str = "Shell_TrayWnd";
pub(crate) const SECONDARY_TRAY: &str = "Shell_SecondaryTrayWnd";
pub(crate) const TRAY_NOTIFY: &str = "TrayNotifyWnd";

/// 桌面壳类名（点桌面 / Win+D 后前台可能是其中任意一个）。
pub(crate) const SHELL_CLASSES: [&str; 4] = [PROGMAN, WORKERW, SHELL_TRAY, SECONDARY_TRAY];
//
pub(crate) const SYS_SKIP_CLASSES: [&str; 6] = [
    PROGMAN,
    WORKERW,
    SHELL_TRAY,
    SECONDARY_TRAY,
    "ForegroundStaging",
    "Default IME",
];

#[cfg(windows)]
pub(crate) fn find_main_tray() -> Option<HWND> {
    unsafe { FindWindowW(&windows::core::HSTRING::from(SHELL_TRAY), None) }.ok()
}

#[cfg(windows)]
pub(crate) fn find_tray_notify() -> Option<HWND> {
    let tray = find_main_tray()?;
    unsafe {
        FindWindowExW(
            Some(tray),
            None,
            &windows::core::HSTRING::from(TRAY_NOTIFY),
            None,
        )
    }
    .ok()
}

#[cfg(windows)]
pub(crate) fn find_desktop() -> Option<HWND> {
    unsafe { FindWindowW(&windows::core::HSTRING::from(PROGMAN), None) }.ok()
}

#[cfg(not(windows))]
pub(crate) fn find_main_tray() -> Option<isize> {
    None
}

#[cfg(not(windows))]
pub(crate) fn find_tray_notify() -> Option<isize> {
    None
}

#[cfg(not(windows))]
pub(crate) fn find_desktop() -> Option<isize> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shell_classes_are_exactly_the_four_shell_windows() {
        assert_eq!(SHELL_CLASSES.len(), 4);
        assert!(SHELL_CLASSES.contains(&PROGMAN));
        assert!(SHELL_CLASSES.contains(&WORKERW));
        assert!(SHELL_CLASSES.contains(&SHELL_TRAY));
        assert!(SHELL_CLASSES.contains(&SECONDARY_TRAY));
        assert!(!SHELL_CLASSES.contains(&TRAY_NOTIFY));
    }

    #[test]
    fn sys_skip_covers_every_shell_class_without_duplicates() {
        assert_eq!(SYS_SKIP_CLASSES.len(), 6);
        for class in SHELL_CLASSES {
            assert!(
                SYS_SKIP_CLASSES.contains(&class),
                "关闭窗口跳过名单必须包含壳类 {class}"
            );
        }
        let mut sorted: Vec<&str> = SYS_SKIP_CLASSES.to_vec();
        sorted.sort_unstable();
        sorted.dedup();
        assert_eq!(sorted.len(), SYS_SKIP_CLASSES.len(), "跳过名单不应有重复项");
    }
}
