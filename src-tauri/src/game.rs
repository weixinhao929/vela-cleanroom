//! Fullscreen/game detection helpers. The 1s polling watcher itself moved to
//! `presence.rs` (§4.6: foreground fullscreen + input idle merged into one
//! presence thread); this module keeps the foreground-window probe shared by
//! the presence watcher and the diagnostics command below, plus the legacy
//! event names documented for consumers.
//!
//! 「全屏」的判定口径（[`classify_fullscreen`]）：几何覆盖整屏只是必要条件，
//! 还要排除**最大化**与[`is_exempt_foreground`] 的三类豁免（自身进程窗口 /
//! 桌面壳 `Progman`·`WorkerW` / 输入法宿主 `TextInputHost.exe`）。
//!
//! 这不是理论洁癖：2026-10-17 在真机上枚举「覆盖整屏的可见顶层窗」，全屏只有
//! 三支——`focus-desk.exe` 的小组件层、`explorer.exe` 的 `Progman`、以及
//! `TextInputHost.exe`。纯几何判定把这三支全当成「全屏游戏」，于是用户只要
//! 坐在桌面上（或点一下小组件），`focus:game-paused-entered` 就发出去、整层
//! 小组件淡出；而前台停在这两个窗口上不会再变化，`focus:game-paused-exited`
//! 永不触发——小组件一直不显示，直到点开别的应用。这就是「没有在游戏，他也
//! 会暂停，不显示桌面组件」。

use serde::Serialize;
use std::sync::Mutex;

/// Snapshot of the foreground window state.
#[derive(Clone, Debug, Serialize)]
pub struct ForegroundApp {
    pub process_name: String,
    pub window_title: String,
    pub is_fullscreen: bool,
    /// 前台窗口是否最大化（IsZoomed）。presence 的 covered 判定消费：单屏
    /// 最大化 = 桌面层被完全遮挡；与 is_fullscreen（rect ≥ 整屏）互补——
    /// 最大化窗 rect 止于工作区，不会命中 fullscreen 判定。
    pub is_maximized: bool,
}

//
#[derive(Clone, Debug)]
pub(crate) struct ForegroundSnapshot {
    /// 前台窗口句柄（isize 以便跨线程静态存放）。
    pub hwnd: isize,
    pub app: ForegroundApp,
}

pub(crate) static LAST_SUMMON_FG: Mutex<Option<ForegroundSnapshot>> = Mutex::new(None);

/// 抓当前前台快照并写入静态（窗口编排前调用）。
pub(crate) fn capture_foreground_snapshot() {
    #[cfg(windows)]
    {
        use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
        let hwnd = unsafe { GetForegroundWindow() };
        if hwnd.0.is_null() {
            return;
        }
        if let Some(app) = foreground_app() {
            let mut guard = LAST_SUMMON_FG.lock().unwrap_or_else(|p| p.into_inner());
            *guard = Some(ForegroundSnapshot {
                hwnd: hwnd.0 as isize,
                app,
            });
        }
    }
}

/// 取最近一次快照（不消费；isize 句柄 + 进程信息）。
pub(crate) fn last_summon_snapshot() -> Option<ForegroundSnapshot> {
    LAST_SUMMON_FG
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clone()
}

/// Returns the currently focused window's process name and whether it covers
/// the entire screen it lives on (i.e. a fullscreen game / app).
#[cfg(windows)]
pub(crate) fn foreground_app() -> Option<ForegroundApp> {
    use windows::Win32::UI::WindowsAndMessaging::{GetWindowRect, IsZoomed};

    let hwnd = crate::win_probe::foreground_hwnd()?;
    let is_self = crate::win_probe::hwnd_pid(hwnd)
        .map(crate::win_probe::is_own_process)
        .unwrap_or(false);
    let process_name = crate::win_probe::process_info_for_window(hwnd)
        .map(|p| p.file_name)
        .unwrap_or_default();
    let class_name = crate::win_probe::window_class(hwnd).unwrap_or_default();

    // True if the window rect covers the screen the window actually lives on.
    //
    // RW-01：此前用 `GetSystemMetrics(SM_CXSCREEN/SM_CYSCREEN)`（**主屏**尺寸）
    // 与前台窗口在自己屏幕上的 `GetWindowRect` 比较——多屏不同分辨率时双向
    // 误判：副屏真全屏（1080p 屏上的全屏游戏，主屏 4K）测出 w < 3840 → 判不
    // 出全屏（游戏不暂停）；大副屏上的普通大窗口（≥ 主屏尺寸）→ 误判成全屏
    // （误暂停 / 整层淡出）。改为 `MonitorFromWindow(MONITOR_DEFAULTTONEAREST)`
    // 取该窗口所在显示器的 `rcMonitor` 逐窗比较。
    let mut rect = windows::Win32::Foundation::RECT::default();
    // SAFETY: output buffer.
    let _ = unsafe { GetWindowRect(hwnd, &mut rect) };
    let w = rect.right - rect.left;
    let h = rect.bottom - rect.top;
    let covers_screen = window_covers_own_monitor(hwnd, (rect.left, rect.top, w, h));
    // SAFETY: simple query（最大化管理态，非几何推断——自动隐藏任务栏的
    // 最大化窗 rect 可能暂时够到整屏，几何法会把它误判成全屏）。
    let is_maximized = unsafe { IsZoomed(hwnd) }.as_bool();
    let is_fullscreen = classify_fullscreen(
        covers_screen,
        is_maximized,
        is_exempt_foreground(is_self, &class_name, &process_name),
    );

    // Window title (best-effort).
    let window_title = crate::win_probe::window_title(hwnd).unwrap_or_default();

    Some(ForegroundApp {
        process_name,
        window_title,
        is_fullscreen,
        is_maximized,
    })
}

#[cfg(not(windows))]
pub(crate) fn foreground_app() -> Option<ForegroundApp> {
    None
}

/// 全屏几何判定的边界容差（像素）：真全屏窗的 rect 在 100/125/150% 各缩放
/// 档下实测都等于 `rcMonitor`，留 2px 只为吸收个别驱动的取整误差。放大到
/// 几十像素就会把「几乎整屏的普通窗口」也吞进来，反而制造误判。
const FULLSCREEN_EDGE_TOLERANCE: i32 = 2;

/// 全屏几何判定（纯函数，单测覆盖）：窗口 rect 是否**包含**目标显示器的
/// `rcMonitor`。位置与尺寸都参与比较——多屏时各屏有各自的偏移与分辨率，
/// 只比尺寸会让「大副屏上的普通大窗口」在主屏 4K / 副屏 1080p 的机器上被
/// 误判成全屏，同时让副屏上的真全屏窗（尺寸小于主屏）判不出来。
fn window_rect_covers(win: (i32, i32, i32, i32), monitor: (i32, i32, i32, i32)) -> bool {
    let (wx, wy, ww, wh) = win;
    let (mx, my, mw, mh) = monitor;
    if ww <= 0 || wh <= 0 || mw <= 0 || mh <= 0 {
        return false;
    }
    let tol = FULLSCREEN_EDGE_TOLERANCE;
    wx <= mx + tol && wy <= my + tol && wx + ww >= mx + mw - tol && wy + wh >= my + mh - tol
}

/// 窗口几何是否覆盖它**所在**显示器的整块屏（`rcMonitor`）。
///
/// RW-01：取窗所在显示器用 `MonitorFromWindow(MONITOR_DEFAULTTONEAREST)`——
/// 窗口跨屏或不在任何屏内时返回最近的那块，与 Win32 坐标口径一致。取不到
/// （极罕见）时退回主屏尺寸比较，保持旧行为而不是把「测不到」当成「不是
/// 全屏」。
#[cfg(windows)]
fn window_covers_own_monitor(
    hwnd: windows::Win32::Foundation::HWND,
    win: (i32, i32, i32, i32),
) -> bool {
    use windows::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
    };
    // SAFETY: 只读查询；MONITORINFO 由 cbSize 自述版本。
    let hmon = unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST) };
    if !hmon.0.is_null() {
        let mut info = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        // SAFETY: 合法输出缓冲。
        if unsafe { GetMonitorInfoW(hmon, &mut info) }.as_bool() {
            let r = info.rcMonitor;
            return window_rect_covers(win, (r.left, r.top, r.right - r.left, r.bottom - r.top));
        }
    }
    // SAFETY: 简单查询（回退口径同修复前：主屏尺寸）。
    let (sw, sh) = unsafe {
        use windows::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXSCREEN, SM_CYSCREEN};
        (GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN))
    };
    sw > 0 && sh > 0 && win.2 >= sw && win.3 >= sh
}

/// 桌面壳窗口的类名：`Progman` 是桌面本体，`WorkerW` 是承载桌面图标/壁纸的
/// 那一层（Win10+ 常见双 WorkerW 结构），`Shell_TrayWnd` / `Shell_SecondaryTrayWnd`
/// 是主/副屏任务栏宿主。点击桌面、Win+D、点任务栏之后前台都可能是它们。
const SHELL_WINDOW_CLASSES: [&str; 4] = crate::win_shell::SHELL_CLASSES;

/// 矩形会覆盖整屏、但绝不是「全屏应用」的进程。
///
/// 现场实测（1707×960 / 100% 有效缩放下枚举全部覆盖整屏的可见顶层窗）只有
/// 三支：`focus-desk.exe`（本应用的小组件层）、`explorer.exe` 的 `Progman`、
/// `TextInputHost.exe`（输入法「输入体验」宿主，类名 `Windows.UI.Core.CoreWindow`）。
/// 后两者加上自身窗口就是最初的全部误判来源，逐个排掉。
///
/// R4-06：Win10/11 的**系统全屏宿主**还有一批——开始菜单、搜索面板、操作中心
/// （Win10 `ShellExperienceHost` / `StartMenuExperienceHost`）与锁屏
/// （`LockApp`）。它们同为 `Windows.UI.Core.CoreWindow` 类、rect 恰好等于
/// `rcMonitor`、且不最大化，几何法会判成全屏 → 整层淡出 + 番茄钟自动暂停
/// （`focus.tsx` / `useGamePause.ts`）。注意**不**豁免
/// `ApplicationFrameHost.exe`：UWP 全屏游戏/视频仍由它承载，豁免它会漏判真全屏。
const NON_GAME_PROCESSES: [&str; 6] = [
    "TextInputHost.exe",
    "StartMenuExperienceHost.exe",
    "SearchHost.exe",
    "ShellExperienceHost.exe",
    "LockApp.exe",
    "Widgets.exe",
];

/// 类名是否属于桌面壳（大小写不敏感：系统实际返回值固定，但 RTL / 第三方
/// shell 替身可能换大小写）。
fn is_shell_window_class(class_name: &str) -> bool {
    SHELL_WINDOW_CLASSES
        .iter()
        .any(|c| class_name.eq_ignore_ascii_case(c))
}

/// 前台窗口是否根本不该被当成「全屏应用」（哪怕矩形覆盖整屏）。
///
/// 三类豁免逐一对应实测到的整屏窗口：
/// - `is_self`：小组件层本身就是每屏一个覆盖整屏的透明窗，用户点一下小组件、
///   或开着应用内全屏展示窗 / 截图遮罩时，前台就是本进程的全屏窗。
/// - 桌面壳类名：点桌面 / Win+D 后前台是 `Progman`/`WorkerW`，矩形恰好整屏。
/// - 输入法宿主：`TextInputHost.exe` 只在打字时短暂出现，矩形同样是整屏。
///
/// 前两类还是「小组件淡出后再不回来」的直接成因：前台停在这两种窗口上不会
/// 再变化，`focus:game-paused-exited` 永不触发，整层就一直是隐藏态。
fn is_exempt_foreground(is_self: bool, class_name: &str, process_name: &str) -> bool {
    is_self
        || is_shell_window_class(class_name)
        || NON_GAME_PROCESSES
            .iter()
            .any(|p| process_name.eq_ignore_ascii_case(p))
}

/// 全屏判定（纯函数，单测覆盖）：几何覆盖整屏是必要条件，另外两类必须排除。
///
/// - `is_maximized`：任务栏自动隐藏时最大化窗的 rect 会够到整屏（Win10 起的
///   不可见边框还会四边各溢出 8px），几何法会把它当全屏；最大化已经有
///   presence 的 `covered` 单独处理，不该触发「游戏暂停」。
/// - `exempt`：见 [`is_exempt_foreground`]（自身进程 / 桌面壳 / 输入法宿主）。
fn classify_fullscreen(covers_screen: bool, is_maximized: bool, exempt: bool) -> bool {
    covers_screen && !is_maximized && !exempt
}

//
#[tauri::command]
pub fn get_summon_foreground(window: tauri::Window) -> Option<ForegroundApp> {
    if !crate::trusted_window(window.label()) {
        return None;
    }
    last_summon_snapshot().map(|s| s.app)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 全屏判定：几何 + 两类排除（每一条都对应真机实测到的误判）。
    #[test]
    fn fullscreen_needs_geometry_and_no_exemption() {
        // 真全屏应用（独占 / 无边框游戏、演示）：几何覆盖整屏，两类排除都不成立。
        assert!(classify_fullscreen(true, false, false));
        // 桌面 / 自身窗口 / 输入法宿主：矩形整屏但已被豁免。
        assert!(!classify_fullscreen(true, false, true));
        // 自动隐藏任务栏下的最大化窗：rect 够到整屏，但不是全屏应用。
        assert!(!classify_fullscreen(true, true, false));
        // 几何不覆盖：普通窗口永远不算。
        assert!(!classify_fullscreen(false, false, false));
    }

    /// 豁免判定：实测覆盖整屏的三支窗口（自身 / 桌面壳 / 输入法宿主）全被拦住，
    /// 而普通全屏游戏（Chrome_WidgetWin_1、game.exe）不会被误伤。
    #[test]
    fn exempt_covers_self_shell_and_ime_host() {
        assert!(is_exempt_foreground(true, "Tauri Window", "focus-desk.exe"));
        assert!(is_exempt_foreground(false, "Progman", "explorer.exe"));
        assert!(is_exempt_foreground(false, "WorkerW", "explorer.exe"));
        assert!(is_exempt_foreground(
            false,
            "Windows.UI.Core.CoreWindow",
            "TextInputHost.exe"
        ));
        assert!(!is_exempt_foreground(
            false,
            "Chrome_WidgetWin_1",
            "chrome.exe"
        ));
        assert!(!is_exempt_foreground(false, "SDL_app", "game.exe"));
    }

    /// R4-06：Win11 系统全屏宿主（开始菜单 / 搜索 / 操作中心 / 锁屏）整屏但
    /// 不是游戏，必须豁免；UWP 应用宿主 `ApplicationFrameHost.exe` **不能**豁免
    /// （UWP 全屏游戏/视频由它承载，豁免即漏判）。
    #[test]
    fn exempt_covers_win11_system_hosts() {
        for host in [
            "StartMenuExperienceHost.exe",
            "searchhost.exe", // 大小写不敏感
            "ShellExperienceHost.exe",
            "LockApp.exe",
            "Widgets.exe",
        ] {
            assert!(
                is_exempt_foreground(false, "Windows.UI.Core.CoreWindow", host),
                "{host} 应豁免"
            );
        }
        assert!(!is_exempt_foreground(
            false,
            "ApplicationFrameHost",
            "ApplicationFrameHost.exe"
        ));
    }

    /// 桌面壳类名识别（大小写不敏感，且不吞掉普通窗口类）。
    #[test]
    fn shell_classes_are_recognized() {
        assert!(is_shell_window_class("Progman"));
        assert!(is_shell_window_class("WorkerW"));
        assert!(is_shell_window_class("Shell_TrayWnd"));
        assert!(is_shell_window_class("shell_secondarytraywnd"));
        assert!(!is_shell_window_class("Chrome_WidgetWin_1"));
        assert!(!is_shell_window_class(""));
    }

    /// RW-01：全屏几何按「窗口所在显示器」比较，而不是主屏尺寸。
    ///
    /// 旧实现用 `GetSystemMetrics(SM_CXSCREEN/SM_CYSCREEN)`（主屏）比尺寸：
    /// 主屏 3840×2160 + 副屏 1920×1080 时，副屏上的真全屏游戏（1920×1080）
    /// 被判定为「不覆盖整屏」（游戏不暂停），而副屏上任何 ≥3840 宽的普通窗口
    /// 反被判成全屏（误暂停 + 整层淡出）。下面每条都对应这两类现场误判。
    #[test]
    fn fullscreen_geometry_is_per_monitor() {
        // 主屏 3840×2160 @ (0,0)；副屏 1920×1080 @ (3840,0)。
        let primary = (0, 0, 3840, 2160);
        let secondary = (3840, 0, 1920, 1080);

        // 副屏真全屏：精确等于副屏 rcMonitor → 覆盖。
        assert!(window_rect_covers((3840, 0, 1920, 1080), secondary));
        // 同一窗口若拿主屏矩形去比（旧口径）就不覆盖——这正是漏判来源。
        assert!(!window_rect_covers((3840, 0, 1920, 1080), primary));

        // 主屏全屏照旧成立。
        assert!(window_rect_covers((0, 0, 3840, 2160), primary));

        // 大副屏上的「普通大窗口」（比主屏还宽，但不覆盖副屏整屏）不命中。
        assert!(!window_rect_covers((200, 100, 2400, 1400), secondary));
        // 主屏上最大的普通窗口（未覆盖整屏）不命中。
        assert!(!window_rect_covers((100, 100, 3600, 2000), primary));

        // 跨屏拉通的长窗口：覆盖它所在（最近）的那块屏即算——Windows 把
        // 跨屏窗口归给面积占比最大的显示器，rcMonitor 比较天然是这个语义。
        assert!(window_rect_covers(
            (-100, -40, 2200, 1200),
            (0, 0, 1920, 1080)
        ));

        // 顶部偏移的负坐标屏（副屏放在主屏上方时 y 为负）。
        let above = (0, -1440, 2560, 1440);
        assert!(window_rect_covers((0, -1440, 2560, 1440), above));
        assert!(!window_rect_covers((0, 0, 2560, 1440), above));

        // 2px 容差：个别驱动的取整误差仍判覆盖；再大就不认。
        assert!(window_rect_covers((3841, 1, 1919, 1079), secondary));
        assert!(!window_rect_covers((3848, 8, 1904, 1064), secondary));

        // 退化矩形（零/负尺寸、测不到显示器）一律不算覆盖。
        assert!(!window_rect_covers((0, 0, 0, 1080), secondary));
        assert!(!window_rect_covers((0, 0, 1920, 1080), (0, 0, 0, 0)));
    }
}
