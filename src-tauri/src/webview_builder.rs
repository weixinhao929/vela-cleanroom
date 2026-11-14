//! WebView 构造加固（P2-8）：导航守卫 + 新窗口拒绝的唯一装配点。
//!
//! 历史上 8 处 `WebviewWindowBuilder` 各自重复 `.on_navigation(...).on_new_window(...)`；
//! 新增窗口容易漏。改为扩展 trait，链式写法不变。
//!
//! 卫星窗（launcher / snip / super-panel / taskbar-net / quick-note）不再各自
//! 调 `.harden()`，而是整体走 [`crate::satellite_window::build_satellite_window`]
//! ——那里的 builder 链固定带 `harden()`，调用点无从遗漏。仍直接持有
//! `WebviewWindowBuilder` 的只剩：`monitor.rs`（widget 层 / 置顶层）、
//! `windows.rs`（settings / fullscreen）与 `web-preview`（外部 URL，显式豁免，
//! 见 `scripts/check-webview-hardening.mjs` 的 ALLOW）。

use tauri::{Manager, Runtime, WebviewWindowBuilder};

pub(crate) trait SecureWebview<'a, R: Runtime, M: Manager<R>>: Sized {
    /// 挂上 `navigation_allowed` 与 `deny_new_window`。
    fn harden(self) -> WebviewWindowBuilder<'a, R, M>;
}

impl<'a, R: Runtime, M: Manager<R>> SecureWebview<'a, R, M> for WebviewWindowBuilder<'a, R, M> {
    fn harden(self) -> WebviewWindowBuilder<'a, R, M> {
        self.on_navigation(crate::windows::navigation_allowed)
            .on_new_window(crate::windows::deny_new_window)
    }
}
