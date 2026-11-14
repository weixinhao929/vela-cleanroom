//! 前台窗口 / 进程探针（P2-3）：统一 Win32 查询口径。
//!
//! 收敛 8+ 模块重复的 `GetForegroundWindow` + `GetWindowThreadProcessId` +
//! `OpenProcess` + `QueryFullProcessImageNameW`。统一：
//! - `PROCESS_QUERY_LIMITED_INFORMATION` + `PROCESS_NAME_WIN32`（Win32 路径）；
//! - 32768 wchar 缓冲（Windows 长路径上限），避免 260/512/1024 截断差异；
//! - 失败 `log::debug!` 返回 None，调用方按空串/None 降级。
//!
//! 领域逻辑（全屏判定、AUMID 解析、呼出前快照回退）不并入本模块。

#[cfg(windows)]
use std::path::PathBuf;
#[cfg(windows)]
use windows::Win32::Foundation::HWND;

#[cfg(windows)]
#[derive(Debug, Clone)]
#[allow(dead_code)] // pid/path 属探针公开字段，当前消费者只用 file_name/stem
pub(crate) struct ProcessInfo {
    pub pid: u32,
    pub path: PathBuf,
    pub file_name: String,
    pub stem: String,
}

#[cfg(windows)]
pub(crate) fn foreground_hwnd() -> Option<HWND> {
    let hwnd = unsafe { windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow() };
    (!hwnd.0.is_null()).then_some(hwnd)
}

#[cfg(windows)]
pub(crate) fn hwnd_identity(hwnd: HWND) -> Option<(u32, u32)> {
    let mut pid = 0u32;
    let tid = unsafe {
        windows::Win32::UI::WindowsAndMessaging::GetWindowThreadProcessId(hwnd, Some(&mut pid))
    };
    (tid != 0 && pid != 0).then_some((pid, tid))
}

#[cfg(windows)]
pub(crate) fn hwnd_pid(hwnd: HWND) -> Option<u32> {
    hwnd_identity(hwnd).map(|(pid, _)| pid)
}

#[cfg(windows)]
pub(crate) fn process_info(pid: u32) -> Option<ProcessInfo> {
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };
    if pid == 0 {
        return None;
    }
    let handle = match unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) } {
        Ok(h) => h,
        Err(e) => {
            log::debug!("win_probe: OpenProcess(pid={pid}) 失败：{e}");
            return None;
        }
    };
    let mut buf = vec![0u16; 32768];
    let mut len = buf.len() as u32;
    let ok = unsafe {
        QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_WIN32,
            windows::core::PWSTR(buf.as_mut_ptr()),
            &mut len,
        )
    };
    let _ = unsafe { CloseHandle(handle) };
    if ok.is_err() || len == 0 {
        log::debug!("win_probe: QueryFullProcessImageNameW(pid={pid}) 失败");
        return None;
    }
    let path = PathBuf::from(String::from_utf16_lossy(&buf[..len as usize]));
    let file_name = path
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let stem = path
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    Some(ProcessInfo {
        pid,
        path,
        file_name,
        stem,
    })
}

#[cfg(windows)]
pub(crate) fn process_info_for_window(hwnd: HWND) -> Option<ProcessInfo> {
    process_info(hwnd_pid(hwnd)?)
}

#[cfg(windows)]
pub(crate) fn window_class(hwnd: HWND) -> Option<String> {
    let mut buf = [0u16; 256];
    let len = unsafe { windows::Win32::UI::WindowsAndMessaging::GetClassNameW(hwnd, &mut buf) };
    (len > 0).then(|| String::from_utf16_lossy(&buf[..len as usize]))
}

#[cfg(windows)]
pub(crate) fn window_title(hwnd: HWND) -> Option<String> {
    use windows::Win32::UI::WindowsAndMessaging::{GetWindowTextLengthW, GetWindowTextW};
    let len = unsafe { GetWindowTextLengthW(hwnd) };
    if len <= 0 {
        return None;
    }
    let mut buf = vec![0u16; len as usize + 1];
    let n = unsafe { GetWindowTextW(hwnd, &mut buf) };
    (n > 0).then(|| String::from_utf16_lossy(&buf[..n as usize]))
}

#[cfg(windows)]
pub(crate) fn is_own_process(pid: u32) -> bool {
    pid != 0 && pid == std::process::id()
}

/* ---------------- 非 Windows 桩 ---------------- */

#[cfg(not(windows))]
#[derive(Debug, Clone)]
#[allow(dead_code)]
pub(crate) struct ProcessInfo {
    pub pid: u32,
    pub path: std::path::PathBuf,
    pub file_name: String,
    pub stem: String,
}

#[cfg(not(windows))]
pub(crate) fn foreground_hwnd() -> Option<isize> {
    None
}

#[cfg(not(windows))]
pub(crate) fn hwnd_identity(_hwnd: isize) -> Option<(u32, u32)> {
    None
}

#[cfg(not(windows))]
pub(crate) fn hwnd_pid(_hwnd: isize) -> Option<u32> {
    None
}

#[cfg(not(windows))]
pub(crate) fn process_info(_pid: u32) -> Option<ProcessInfo> {
    None
}

#[cfg(not(windows))]
pub(crate) fn process_info_for_window(_hwnd: isize) -> Option<ProcessInfo> {
    None
}

#[cfg(not(windows))]
pub(crate) fn window_class(_hwnd: isize) -> Option<String> {
    None
}

#[cfg(not(windows))]
pub(crate) fn window_title(_hwnd: isize) -> Option<String> {
    None
}

#[cfg(not(windows))]
pub(crate) fn is_own_process(_pid: u32) -> bool {
    false
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn own_process_info_has_file_name_and_stem() {
        let info = process_info(std::process::id()).expect("本进程可查询");
        assert_eq!(info.pid, std::process::id());
        assert!(!info.file_name.is_empty());
        assert!(!info.stem.is_empty());
        assert!(is_own_process(info.pid));
    }

    #[test]
    fn invalid_pid_and_hwnd_degrade_to_none() {
        assert!(process_info(0).is_none());
        assert!(hwnd_pid(HWND(std::ptr::null_mut())).is_none());
        assert!(window_class(HWND(std::ptr::null_mut())).is_none());
        assert!(window_title(HWND(std::ptr::null_mut())).is_none());
        assert!(process_info_for_window(HWND(std::ptr::null_mut())).is_none());
        assert!(!is_own_process(0));
    }

    #[test]
    fn own_pid_is_recognized_and_foreign_pid_is_not() {
        assert!(is_own_process(std::process::id()));
        // 0 已由上一个用例覆盖；这里确认一个几乎不可能等于自身 pid 的值。
        assert!(!is_own_process(u32::MAX));
    }
}
