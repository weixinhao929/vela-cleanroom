//! 动态壁纸兼容：把小组件层窗口标记成 **工具窗口**。
//!
//! Wallpaper Engine 的「其他应用全屏 / 最大化时暂停」依赖窗口枚举：一个
//! 铺满显示器、可见、且不是桌面壳的普通顶层窗口会被判成全屏应用（即使它
//! 只是透明点击穿透层、且从未获得焦点）。Vela 的小组件窗正是这种形态——
//! 贴桌面层是全屏透明窗，开启桌面小组件后壁纸就会被误暂停。
//!
//! `WS_EX_TOOLWINDOW` 是这类桌面叠加层（Rainmeter 皮肤 / NohBoard 等）的
//! 标准标记：不进任务栏 / Alt-Tab，Wallpaper Engine 的全屏检测也会把它当作
//! 工具窗口而非「其他应用」。`skip_taskbar(true)` 只操作 ITaskbarList，并不
//! 设置该扩展样式，所以必须在这里补。
//!
//! 只改扩展样式，不动 Z 序 / 命中 / 焦点：desktop_anchor 的贴桌面锚定与
//! 点击穿透逻辑都不读该位。必须在 show 之前调用（建窗时即带标记，避免
//! Wallpaper Engine 在首帧看到一瞬「普通全屏窗口」后暂停）。

/// 给窗口补上 `WS_EX_TOOLWINDOW` 并清掉 `WS_EX_APPWINDOW`（幂等：样式已正确
/// 时不写回，避免 WM_STYLECHANGED 递归）。
///
/// **必须可重入调用**：tao 的 `apply_diff` 每次样式变化（点击穿透开关、
/// always_on_top 开关等）都用 `SetWindowLongW(GWL_EXSTYLE, 全量重算值)`
/// 覆写整个扩展样式——它不跟踪 WS_EX_TOOLWINDOW，下一次鼠标进/出交互区
/// 就会把这个位冲掉。因此 desktop_anchor 的子类在 WM_STYLECHANGED 里调用
/// 本函数持续保持（见 desktop_anchor.rs 的 anchor_proc）。
#[cfg(windows)]
pub fn ensure_tool_window(hwnd: windows::Win32::Foundation::HWND) {
    use windows::Win32::UI::WindowsAndMessaging::{
        GetWindowLongPtrW, SetWindowLongPtrW, GWL_EXSTYLE, WS_EX_APPWINDOW, WS_EX_TOOLWINDOW,
    };

    // SAFETY: 调用方保证 hwnd 是活窗口且位于窗口线程（WM_STYLECHANGED 回调
    // / 建窗函数主线程）；GWL_EXSTYLE 的读写均为窗口线程允许的调用。
    unsafe {
        let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as usize;
        let tool = WS_EX_TOOLWINDOW.0 as usize;
        let app = WS_EX_APPWINDOW.0 as usize;
        let next = (ex | tool) & !app;
        if next != ex {
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, next as isize);
        }
    }
}

#[cfg(windows)]
pub fn mark_tool_window(win: &tauri::WebviewWindow) {
    let Ok(hwnd) = win.hwnd() else {
        log::warn!(
            "wallpaper_compat: {} 取 HWND 失败，跳过工具窗口标记",
            win.label()
        );
        return;
    };
    ensure_tool_window(hwnd);
    log::debug!("wallpaper_compat: {} 已标记为工具窗口", win.label());
}

#[cfg(not(windows))]
pub fn mark_tool_window(_win: &tauri::WebviewWindow) {}
