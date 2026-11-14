//! Windows 任务栏「折叠」——系统级自动隐藏（`SHAppBarMessage(ABM_SETSTATE)`）。
//!
//! Dock 贴底时与任务栏抢同一条边：把任务栏切到系统「自动隐藏」，底边整条
//! 让给 Dock；鼠标触底仍能唤回任务栏，不改变用户随时取用的习惯。
//!
//! 只走官方 `ABM_SETSTATE`——**不**用 `ShowWindow(SW_HIDE)`：
//!  - 隐藏 `Shell_TrayWnd` 会让开始菜单 / 通知中心 / 输入法的锚点错乱；
//!  - explorer 重新拉起任务栏后还会留下半截状态，用户无法自行恢复。
//! 自动隐藏由系统管理位置，关掉开关即恢复 `ABS_ALWAYSONTOP`，无残留。
//!
//! Windows 11 的任务栏（XAML）对 `ABM_SETSTATE` 的支持存在版本差异：
//! [`set_enabled`] 会**读回实际状态**再返回，前端据此提示「系统未接受」，
//! 而不是让用户面对一个「开关开了但没反应」的黑盒。

use windows::Win32::Foundation::{HWND, LPARAM};
use windows::Win32::UI::Shell::{
    SHAppBarMessage, ABM_GETSTATE, ABM_SETSTATE, ABS_ALWAYSONTOP, ABS_AUTOHIDE, APPBARDATA,
};

use crate::command_result::{blocking_msg, CommandResult};

/// `ABM_SETSTATE` 的 lParam：开启 = 自动隐藏，关闭 = 始终在顶（不是位或）。
pub fn lparam_for(enabled: bool) -> isize {
    if enabled {
        ABS_AUTOHIDE as isize
    } else {
        ABS_ALWAYSONTOP as isize
    }
}

/// `ABM_GETSTATE` 的返回值里是否带自动隐藏位（纯函数，单测覆盖）。
pub fn state_says_autohide(state: usize) -> bool {
    state & ABS_AUTOHIDE as usize != 0
}

fn tray_hwnd() -> Option<HWND> {
    crate::win_shell::find_main_tray().filter(|h| !h.is_invalid())
}

/// 系统当前是否处于「任务栏自动隐藏」。读不到时按 false（未折叠）处理。
pub fn is_enabled() -> bool {
    let mut data = APPBARDATA {
        cbSize: std::mem::size_of::<APPBARDATA>() as u32,
        ..Default::default()
    };
    let state = unsafe { SHAppBarMessage(ABM_GETSTATE, &mut data) };
    state_says_autohide(state)
}

/// 设置自动隐藏并返回**实际生效状态**。
///
/// 失败原因（无任务栏窗 / 系统拒绝）返回 Err；`Ok(false)` 表示系统接受了
/// 调用但没有真正切换（Win11 某些版本会忽略 `ABM_SETSTATE`）。
pub fn set_enabled(enabled: bool) -> Result<bool, String> {
    let hwnd = tray_hwnd().ok_or_else(|| "未找到 Windows 任务栏窗口".to_string())?;
    let mut data = APPBARDATA {
        cbSize: std::mem::size_of::<APPBARDATA>() as u32,
        hWnd: hwnd,
        lParam: LPARAM(lparam_for(enabled)),
        ..Default::default()
    };
    let accepted = unsafe { SHAppBarMessage(ABM_SETSTATE, &mut data) } != 0;
    if !accepted {
        return Err("系统拒绝修改任务栏自动隐藏状态".into());
    }
    /* 读回而不是直接返回 enabled：Win11 部分版本会「接受调用但不切换」。 */
    Ok(is_enabled() == enabled)
}

/// 读取系统当前的任务栏自动隐藏状态（设置页可用它显示真实值）。
///
/// 保持同步：`ABM_GETSTATE` 只是给 `Shell_TrayWnd` 发一条查询消息，
/// 量与一次 `IsWindowVisible` 相当，没必要为它加一次线程切换。
#[tauri::command]
pub fn taskbar_get_autohide(window: tauri::Window) -> Result<bool, String> {
    crate::require_trusted(&window)?;
    Ok(is_enabled())
}

/// 折叠 / 还原 Windows 任务栏。返回实际生效状态（false = 系统未接受）。
///
/// ⚠ async + spawn_blocking，**不能**留在主线程：`ABM_SETSTATE` 会让系统给
/// 所有顶层窗口广播 `WM_SETTINGCHANGE("TraySettings")` 并**同步等待**每个
/// 窗口处理完。任意一个不响应的程序都能把这次调用拖到秒级——在主线程上
/// 就是整个应用界面冻住（设置窗切一下开关、Dock 右键切换一次就会触发）。
///
/// 阻塞段走 [`crate::command_result::blocking_msg`]：`spawn_blocking` 的
/// JoinError 只在命令结果面翻译一次；业务错误（无任务栏窗 / 系统拒绝）
/// 原样以裸串上抛，与迁移前的线上形状一致。
#[tauri::command]
pub async fn taskbar_set_autohide(window: tauri::Window, enabled: bool) -> CommandResult<bool> {
    crate::require_trusted(&window)?;
    blocking_msg(move || set_enabled(enabled)).await
}

#[cfg(test)]
mod tests {
    use super::{lparam_for, state_says_autohide};
    use windows::Win32::UI::Shell::{ABS_ALWAYSONTOP, ABS_AUTOHIDE};

    #[test]
    fn lparam_maps_to_single_flag_not_bitmask() {
        assert_eq!(lparam_for(true), ABS_AUTOHIDE as isize);
        assert_eq!(lparam_for(false), ABS_ALWAYSONTOP as isize);
    }

    #[test]
    fn reads_autohide_bit_from_state_word() {
        assert!(state_says_autohide(ABS_AUTOHIDE as usize));
        assert!(!state_says_autohide(ABS_ALWAYSONTOP as usize));
        // 非 Windows 常量路径的位组合也按位判断。
        assert!(state_says_autohide(
            (ABS_AUTOHIDE | ABS_ALWAYSONTOP) as usize
        ));
        assert!(!state_says_autohide(0));
    }
}
