//! 会话结束（Windows 关机 / 注销）时的 clean-exit 标记。
//!
//! tao 0.37 在窗口过程里收到 `WM_ENDSESSION` 会**直接 `process::exit(0)`**
//! （`tao/src/platform_impl/windows/event_loop.rs`），既不发
//! `RunEvent::ExitRequested` 也不发 `RunEvent::Exit`——于是 M5 的
//! `shutdown.clean` 只覆盖「托盘退出」，关机 / 注销会被下次启动误判成异常退出
//! 并进安全模式（正是 M5 真机矩阵里挂着的那条）。
//!
//! 补法：进程内建一个**不可见的顶层窗口**，自己处理这两条系统消息——
//! - `WM_QUERYENDSESSION`：先写 clean marker。tao 明确忽略这条消息
//!   （`// We don't process WM_QUERYENDSESSION yet ...`），这是唯一能保证抢在
//!   `process::exit` 之前的落盘时机；关机被取消时随后会收到
//!   `WM_ENDSESSION(FALSE)`，在那里删掉标记。
//! - `WM_ENDSESSION(TRUE)`：再写一次（幂等），兜底「有人没回 query 直接发 end」。
//!
//! 这里只做「写标记 + flush 日志」这类毫秒级动作：窗口过程里不能做任务栏恢复
//! 或等 host 退出的重活（Windows 关机时只给每个应用几秒）。任务栏 / 卫星的优雅
//! 收尾仍归托盘「退出」与 `RunEvent::Exit` 的清理路径。

use std::path::PathBuf;
use std::sync::Mutex;

/// 写入标记用的数据目录（`<app_data>`，clean marker 就在这一级）。
/// 测试会在同进程里反复换目录，故用 `Mutex` 而不是 `OnceLock`。
static DATA_DIR: Mutex<Option<PathBuf>> = Mutex::new(None);

/// 登记数据目录并建好隐藏窗口（幂等：重复调用只更新目录）。
///
/// 必须在消息循环起来之前调用（tauri `run()` 的最早期）；建窗失败只记日志、
/// 不阻断启动——这只是「关机时补一个正常退出标记」的增强。
pub fn install(data_dir: impl Into<PathBuf>) {
    let dir = data_dir.into();
    if let Ok(mut slot) = DATA_DIR.lock() {
        *slot = Some(dir);
    } else {
        log::warn!("session_end: 数据目录锁被污染，关机标记可能写不出来");
    }
    imp::ensure_window();
}

/// 记录一次系统会话结束（幂等）。窗口过程与测试共用。
fn mark_clean() {
    let dir = match DATA_DIR.lock() {
        Ok(guard) => guard.clone(),
        Err(_) => None,
    };
    let Some(dir) = dir else {
        log::warn!("session_end: 未登记数据目录，跳过 clean marker");
        return;
    };
    crate::crash_dump::write_clean_marker(&dir);
    log::logger().flush();
}

/// 关机被取消（`WM_ENDSESSION` 的 wParam 为 FALSE）：把刚写的标记撤掉，
/// 免得「取消关机后又被硬杀」在下次启动被当成正常退出。
fn clear_marker() {
    let dir = match DATA_DIR.lock() {
        Ok(guard) => guard.clone(),
        Err(_) => None,
    };
    let Some(dir) = dir else { return };
    let marker = dir.join(crate::crash_dump::CLEAN_MARKER);
    if let Err(e) = std::fs::remove_file(&marker) {
        if e.kind() != std::io::ErrorKind::NotFound {
            log::warn!("session_end: 删除 clean marker 失败: {e}");
        }
    }
}

#[cfg(windows)]
mod imp {
    use std::sync::atomic::{AtomicIsize, Ordering};
    use std::sync::OnceLock;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{HINSTANCE, HWND, LPARAM, LRESULT, WPARAM};
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, RegisterClassExW, HMENU, WINDOW_EX_STYLE, WM_ENDSESSION,
        WM_QUERYENDSESSION, WNDCLASSEXW, WS_POPUP,
    };

    /// 隐藏窗口句柄（0 = 还没建成功）。只用于测试里发消息，不暴露给业务代码。
    static WINDOW: AtomicIsize = AtomicIsize::new(0);
    /// 窗口类注册状态：成功后永久复用；失败允许下一次 `ensure_window` 重试
    /// （P3-11：此前 `OnceLock<bool>` 把失败也缓存成永久 false，关机标记
    /// 从此再也装不上）。
    static CLASS_READY: OnceLock<std::sync::Mutex<Option<bool>>> = OnceLock::new();

    fn register_class() -> bool {
        // SAFETY: 注册窗口类只依赖本进程模块句柄与静态类名；失败返回 false。
        unsafe {
            let instance = match GetModuleHandleW(None) {
                Ok(handle) => handle,
                Err(e) => {
                    log::warn!("session_end: GetModuleHandleW 失败: {e}");
                    return false;
                }
            };
            let class = WNDCLASSEXW {
                cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
                style: Default::default(),
                lpfnWndProc: Some(wndproc),
                cbClsExtra: 0,
                cbWndExtra: 0,
                hInstance: HINSTANCE(instance.0),
                hIcon: Default::default(),
                hCursor: Default::default(),
                hbrBackground: Default::default(),
                lpszMenuName: PCWSTR::null(),
                lpszClassName: PCWSTR(CLASS_NAME_W.as_ptr()),
                hIconSm: Default::default(),
            };
            if RegisterClassExW(&class) == 0 {
                log::warn!("session_end: RegisterClassExW 失败");
                return false;
            }
            true
        }
    }

    /// 窗口类名（`PCWSTR` 不是 const 可用的字面量，这里用静态宽字符数组）。
    const CLASS_NAME_W: &[u16] = &[
        b'V' as u16,
        b'e' as u16,
        b'l' as u16,
        b'a' as u16,
        b'S' as u16,
        b'e' as u16,
        b's' as u16,
        b's' as u16,
        b'i' as u16,
        b'o' as u16,
        b'n' as u16,
        b'E' as u16,
        b'n' as u16,
        b'd' as u16,
        0,
    ];

    unsafe extern "system" fn wndproc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        match msg {
            WM_QUERYENDSESSION => {
                super::mark_clean();
                // TRUE：不反对本次关机/注销。
                LRESULT(1)
            }
            WM_ENDSESSION => {
                if wparam.0 == 0 {
                    super::clear_marker();
                } else {
                    super::mark_clean();
                }
                LRESULT(0)
            }
            _ => DefWindowProcW(hwnd, msg, wparam, lparam),
        }
    }

    pub(super) fn ensure_window() {
        if WINDOW.load(Ordering::SeqCst) != 0 {
            return;
        }
        // SAFETY：全部 Win32 调用都在本函数的正常前置条件下执行（进程内、主线程
        // 之前调用）；窗口过程里只做文件写与日志 flush，不跨线程共享可变状态。
        let ready = {
            let gate = CLASS_READY.get_or_init(|| std::sync::Mutex::new(None));
            let mut guard = gate.lock().unwrap_or_else(|p| p.into_inner());
            if *guard == Some(true) {
                true
            } else {
                let ok = register_class();
                *guard = Some(ok);
                ok
            }
        };
        if !ready {
            return;
        }
        // SAFETY：全部 Win32 调用都在本函数的正常前置条件下执行（进程内、主线程
        // 之前调用）；窗口过程里只做文件写与日志 flush，不跨线程共享可变状态。
        unsafe {
            let instance = match GetModuleHandleW(None) {
                Ok(handle) => handle,
                Err(e) => {
                    log::warn!("session_end: GetModuleHandleW 失败: {e}");
                    return;
                }
            };
            let hwnd = CreateWindowExW(
                WINDOW_EX_STYLE(0),
                PCWSTR(CLASS_NAME_W.as_ptr()),
                PCWSTR(CLASS_NAME_W.as_ptr()),
                WS_POPUP,
                0,
                0,
                0,
                0,
                None,
                None::<HMENU>,
                Some(HINSTANCE(instance.0)),
                None,
            );
            match hwnd {
                Ok(handle) => {
                    // 不 ShowWindow：顶层但不可见，仍会收到关机/注销广播。
                    WINDOW.store(handle.0 as isize, Ordering::SeqCst);
                    log::info!(
                        "session_end: 已建关机消息窗口（class=VelaSessionEnd hwnd={}）",
                        handle.0 as isize
                    );
                }
                Err(e) => log::warn!("session_end: CreateWindowExW 失败: {e}"),
            }
        }
    }

    /// 测试用：隐藏窗口句柄（0 表示没建成功）。
    #[cfg(test)]
    pub(super) fn window_handle() -> isize {
        WINDOW.load(Ordering::SeqCst)
    }

    /// 测试用：销毁窗口并复位句柄。
    #[cfg(test)]
    pub(super) fn destroy_window() {
        use windows::Win32::UI::WindowsAndMessaging::DestroyWindow;
        let handle = WINDOW.swap(0, Ordering::SeqCst);
        if handle != 0 {
            // SAFETY：句柄来自本模块创建的窗口，且已从登记位摘除。
            unsafe {
                let _ = DestroyWindow(HWND(handle as *mut _));
            }
        }
    }
}

#[cfg(not(windows))]
mod imp {
    pub(super) fn ensure_window() {}
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 关掉一个假的 clean marker：写 → 读即视为正常退出；关机被取消要把标记撤掉，
    /// 否则「取消关机后再被硬杀」会被误判为正常退出。
    #[test]
    fn session_end_marker_round_trip() {
        let dir = std::env::temp_dir().join(format!(
            "vela-session-end-{}-{}",
            std::process::id(),
            crate::logging::now_ms()
        ));
        install(dir.clone());
        #[cfg(windows)]
        {
            use windows::Win32::Foundation::{LPARAM, WPARAM};
            use windows::Win32::UI::WindowsAndMessaging::{
                SendMessageW, WM_ENDSESSION, WM_QUERYENDSESSION,
            };
            let handle = imp::window_handle();
            assert!(handle != 0, "隐藏窗口应创建成功");
            let hwnd = windows::Win32::Foundation::HWND(handle as *mut _);
            // SAFETY：同线程 SendMessage 直接同步进窗口过程，无需消息循环。
            unsafe {
                SendMessageW(hwnd, WM_QUERYENDSESSION, Some(WPARAM(0)), Some(LPARAM(0)));
            }
            let marker = dir.join(crate::crash_dump::CLEAN_MARKER);
            assert!(marker.exists(), "WM_QUERYENDSESSION 应写 clean marker");
            // SAFETY：同上。
            unsafe {
                SendMessageW(hwnd, WM_ENDSESSION, Some(WPARAM(0)), Some(LPARAM(0)));
            }
            assert!(!marker.exists(), "WM_ENDSESSION(FALSE) 应撤销标记");
            // SAFETY：同上。
            unsafe {
                SendMessageW(hwnd, WM_ENDSESSION, Some(WPARAM(1)), Some(LPARAM(0)));
            }
            assert!(marker.exists(), "WM_ENDSESSION(TRUE) 应再次写标记");
            assert!(
                crate::crash_dump::check_last_shutdown(&dir).is_none(),
                "关机路径写下的标记应让下次启动判定为正常退出"
            );
            let _ = std::fs::remove_dir_all(&dir);
            imp::destroy_window();
        }
        #[cfg(not(windows))]
        {
            mark_clean();
            assert!(dir.join(crate::crash_dump::CLEAN_MARKER).exists());
            let _ = std::fs::remove_dir_all(&dir);
        }
    }
}
