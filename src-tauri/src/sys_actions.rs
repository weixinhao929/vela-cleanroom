//

use crate::command_result::{blocking_msg, CommandResult};
use serde::Serialize;
use ts_rs::TS;
use windows::core::BOOL;
use windows::core::PCWSTR;
use windows::Win32::Foundation::{HWND, LPARAM, WPARAM};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYBD_EVENT_FLAGS, KEYEVENTF_KEYUP,
    VIRTUAL_KEY,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetWindowLongPtrW, GetWindowTextW, IsWindowVisible, PostMessageW, GWL_EXSTYLE,
    WM_CLOSE,
};

//
pub const SHELL_CLASSES: [&str; 6] = crate::win_shell::SYS_SKIP_CLASSES;

/// 类名是否在系统壳黑名单内（纯函数，单测覆盖）。
pub fn should_skip_class(class: &str) -> bool {
    SHELL_CLASSES.iter().any(|c| class.eq_ignore_ascii_case(c))
}

/// 组合键四事件序列（修饰键按下 → 主键按下 → 主键抬起 → 修饰键抬起）。
fn chord_inputs(mod_vk: u16, key_vk: u16) -> [INPUT; 4] {
    let mk = |vk: u16, up: bool| INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: VIRTUAL_KEY(vk),
                wScan: 0,
                dwFlags: if up {
                    KEYEVENTF_KEYUP
                } else {
                    KEYBD_EVENT_FLAGS(0)
                },
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };
    [
        mk(mod_vk, false),
        mk(key_vk, false),
        mk(key_vk, true),
        mk(mod_vk, true),
    ]
}

const VK_LWIN: u16 = 0x5B;
const VK_D: u16 = 0x44;
const VK_TAB: u16 = 0x09;

fn send_chord(mod_vk: u16, key_vk: u16) {
    let inputs = chord_inputs(mod_vk, key_vk);
    unsafe {
        //
        let sent = SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
        if sent != inputs.len() as u32 {
            log::warn!("sys_actions: SendInput 只注入了 {sent}/4 个事件");
        }
    }
}

//
pub(crate) fn send_chord_pub(mod_vk: u16, key_vk: u16) {
    send_chord(mod_vk, key_vk);
}

fn window_text(hwnd: HWND) -> String {
    unsafe {
        let mut buf = [0u16; 256];
        let n = GetWindowTextW(hwnd, &mut buf);
        if n <= 0 {
            return String::new();
        }
        String::from_utf16_lossy(&buf[..n as usize])
    }
}

fn window_class(hwnd: HWND) -> String {
    unsafe {
        let mut buf = [0u16; 64];
        let n = windows::Win32::UI::WindowsAndMessaging::GetClassNameW(hwnd, &mut buf);
        String::from_utf16_lossy(&buf[..n.max(0) as usize])
    }
}

fn is_own_process(hwnd: HWND) -> bool {
    crate::win_probe::hwnd_pid(hwnd)
        .map(crate::win_probe::is_own_process)
        .unwrap_or(false)
}

/// 「值得被关」的候选窗口：可见 + 有标题 + 非 TOOLWINDOW + 无属主 +
/// 非自进程 + 非系统壳/输入法类名。
fn closeable_window(hwnd: HWND) -> bool {
    unsafe {
        if !IsWindowVisible(hwnd).as_bool() {
            return false;
        }
        let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as usize;
        if ex & WS_EX_TOOLSTYLE != 0 {
            return false;
        }
        let owner = windows::Win32::UI::WindowsAndMessaging::GetWindow(
            hwnd,
            windows::Win32::UI::WindowsAndMessaging::GW_OWNER,
        );
        if matches!(owner, Ok(h) if !h.0.is_null()) {
            return false; // 有属主的对话框随主窗关。
        }
        if window_text(hwnd).trim().is_empty() {
            return false;
        }
        if is_own_process(hwnd) {
            return false;
        }
        !should_skip_class(&window_class(hwnd))
    }
}

// 常量别名（WS_EX_TOOLWINDOW 位）。
const WS_EX_TOOLSTYLE: usize = 0x0000_0080;

struct EnumCtx {
    items: Vec<(HWND, String)>,
}

//
#[tauri::command]
pub async fn sys_show_desktop(window: tauri::Window) -> CommandResult<()> {
    // R5-04：闸门收口到 `Cap::Ui`（同 `sys_power_action`）。布尔
    // `trusted_window` 把 snip / taskbar-net 也算受信，而这两个零交互窗口
    // 对系统动作没有任何正当用途。
    crate::require_cap(&window, crate::Cap::Ui)?;
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]（闭包已返回 `Result<_, String>`）。
    blocking_msg(|| {
        send_chord(VK_LWIN, VK_D);
        Ok(())
    })
    .await
}

/// [SYS] 任务视图：模拟 Win+Tab。
#[tauri::command]
pub async fn sys_task_view(window: tauri::Window) -> CommandResult<()> {
    // R5-04：闸门收口到 `Cap::Ui`（同 `sys_power_action`）。布尔
    // `trusted_window` 把 snip / taskbar-net 也算受信，而这两个零交互窗口
    // 对系统动作没有任何正当用途。
    crate::require_cap(&window, crate::Cap::Ui)?;
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]。
    blocking_msg(|| {
        send_chord(VK_LWIN, VK_TAB);
        Ok(())
    })
    .await
}

/// [SYS] 关前台应用：优雅 WM_CLOSE；前台是自身/系统壳时不动作（返回 false）。
#[tauri::command]
pub async fn sys_close_foreground(window: tauri::Window) -> CommandResult<bool> {
    // R5-04：闸门收口到 `Cap::Ui`（同 `sys_power_action`）。布尔
    // `trusted_window` 把 snip / taskbar-net 也算受信，而这两个零交互窗口
    // 对系统动作没有任何正当用途。
    crate::require_cap(&window, crate::Cap::Ui)?;
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]。
    blocking_msg(|| {
        /* §3.12：前台 HWND 统一走 win_probe（空句柄归一）。 */
        let Some(fg) = crate::win_probe::foreground_hwnd() else {
            return Ok(false);
        };
        if !closeable_window(fg) {
            return Ok(false);
        }
        // 优雅关闭：让应用走自己的保存/确认流程。
        let ok = unsafe { PostMessageW(Some(fg), WM_CLOSE, WPARAM(0), LPARAM(0)) };
        Ok(ok.is_ok())
    })
    .await
}

/// 关闭全部窗口 · 第一段：枚举候选并回报数量与标题样本（不执行）。
#[derive(Debug, Clone, Serialize, TS)]
#[ts(export, export_to = "../../src/types/bindings/")]
pub struct CloseAllSummary {
    #[ts(type = "number")]
    pub count: i64,
    /// 最多 5 条标题样本（确认对话框展示用）。
    pub samples: Vec<String>,
    /// 候选窗口句柄（第二段执行时重新校验，防第一段后窗口已自关/换主）。
    #[ts(type = "number[]")]
    pub handles: Vec<isize>,
}

/// 单次「关闭全部窗口」的上限（两段共用，R5-09）。
///
/// 此前第一段回报**全量**候选（确认框提示「将关闭 N 个窗口」），第二段执行侧
/// 硬截断 `.take(64)`：候选超过 64 时确认框的数字与实际下发数量不一致，用户
/// 以为关掉的窗口没关（toast 回报的是真实值，两段口径互相矛盾）。改为第一段
/// 就按同一上限收敛——确认框数字 = 句柄数 = 实际会下发的关闭数。
const CLOSE_ALL_MAX: usize = 64;

/// 取前 [`CLOSE_ALL_MAX`] 条候选（两段统一口径；纯函数，单测覆盖）。
fn candidates_within_cap<T>(items: &[T]) -> &[T] {
    &items[..items.len().min(CLOSE_ALL_MAX)]
}

#[tauri::command]
pub async fn sys_close_all_stage1(window: tauri::Window) -> CommandResult<CloseAllSummary> {
    // R5-04：闸门收口到 `Cap::Ui`（同 `sys_power_action`）。布尔
    // `trusted_window` 把 snip / taskbar-net 也算受信，而这两个零交互窗口
    // 对系统动作没有任何正当用途。
    crate::require_cap(&window, crate::Cap::Ui)?;
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]（闭包已返回 `Result<_, String>`）。
    blocking_msg(|| {
        let mut ctx = Box::new(EnumCtx { items: Vec::new() });
        let ctx_ptr = &mut *ctx as *mut EnumCtx;
        unsafe {
            // EnumWindows 按 z 序回调；collect 到 ctx（闭包返回 TRUE 继续枚举）。
            let _ = EnumWindows(Some(enum_proc), LPARAM(ctx_ptr as isize));
        }
        // R5-09：与执行侧同一上限（见 CLOSE_ALL_MAX）。
        let items = candidates_within_cap(&ctx.items);
        let samples = items.iter().take(5).map(|(_, t)| t.clone()).collect();
        Ok(CloseAllSummary {
            count: items.len() as i64,
            samples,
            handles: items.iter().map(|(h, _)| h.0 as isize).collect(),
        })
    })
    .await
}

unsafe extern "system" fn enum_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
    /* RW-10：`extern "system"` 回调里 panic 会 abort 整个进程。这里会走
    closeable_window 的多次 FFI 与 window_text 的字符串分配，任何一处意外都
    只应让「本窗口漏收集」（接着枚举下一个），而不是带走整个应用——照
    widget.rs 的 hook_proc 范式包 catch_unwind。 */
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| unsafe {
        let ctx = &mut *(lparam.0 as *mut EnumCtx);
        if closeable_window(hwnd) {
            ctx.items.push((hwnd, window_text(hwnd)));
        }
    }));
    BOOL(1)
}

/// 关闭全部窗口 · 第二段：逐个 WM_CLOSE（执行时重新校验每个句柄，静默跳过
/// 失效/新变得不可关的窗口），返回实际下发关闭的数量。
#[tauri::command]
pub async fn sys_close_all_execute(
    window: tauri::Window,
    handles: Vec<isize>,
) -> CommandResult<i64> {
    // R5-04：闸门收口到 `Cap::Ui`（同 `sys_power_action`）。布尔
    // `trusted_window` 把 snip / taskbar-net 也算受信，而这两个零交互窗口
    // 对系统动作没有任何正当用途。
    crate::require_cap(&window, crate::Cap::Ui)?;
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]（闭包已返回 `Result<_, String>`）。
    blocking_msg(move || {
        let mut closed = 0i64;
        for h in handles.into_iter().take(CLOSE_ALL_MAX) {
            let hwnd = HWND(h as *mut core::ffi::c_void);
            if hwnd.0.is_null() {
                continue;
            }
            if !unsafe { windows::Win32::UI::WindowsAndMessaging::IsWindow(Some(hwnd)) }.as_bool() {
                continue;
            }
            if !closeable_window(hwnd) {
                continue; // 第一段之后窗口可能已自关/最小化到托盘。
            }
            let _ = unsafe { PostMessageW(Some(hwnd), WM_CLOSE, WPARAM(0), LPARAM(0)) };
            closed += 1;
        }
        Ok(closed)
    })
    .await
}

/**/
pub const POWER_ACTIONS: [&str; 5] = ["lock", "sleep", "logoff", "shutdown", "restart"];

/// 在独立线程执行一个电源动作（spawn_blocking 内调用；子进程 detach 收尸）。
fn run_power_action(action: &str) -> Result<(), String> {
    match action {
        // 睡眠：直调 API（Hibernate=FALSE, Force=FALSE——有未保存文档时系统自行弹确认）。
        "sleep" => unsafe {
            if windows::Win32::System::Power::SetSuspendState(false, false, false) {
                Ok(())
            } else {
                Err("进入睡眠失败".to_string())
            }
        },
        //
        "lock" => std::process::Command::new("rundll32")
            .args(["user32.dll,LockWorkStation"])
            .spawn()
            .map(crate::files::reap_child)
            .map_err(|e| format!("锁屏失败: {e}")),
        // 注销 / 关机 / 重启：shutdown.exe（/t 0 立即执行；EWX 直调会被本进程
        // 的常驻退出门控干扰，且 shutdown.exe 是系统标准入口）。
        "logoff" => std::process::Command::new("shutdown")
            .args(["/l"])
            .spawn()
            .map(crate::files::reap_child)
            .map_err(|e| format!("注销失败: {e}")),
        "shutdown" => std::process::Command::new("shutdown")
            .args(["/s", "/t", "0"])
            .spawn()
            .map(crate::files::reap_child)
            .map_err(|e| format!("关机失败: {e}")),
        "restart" => std::process::Command::new("shutdown")
            .args(["/r", "/t", "0"])
            .spawn()
            .map(crate::files::reap_child)
            .map_err(|e| format!("重启失败: {e}")),
        _ => Err(format!("未知电源动作：{action}")),
    }
}

/// [POWER] 电源/会话动作（lock/sleep/logoff/shutdown/restart）。关机与重启
/// 的确认对话框由前端负责（本命令只执行；与 CLI 命令面同门槛的受信窗口）。
#[tauri::command]
pub async fn sys_power_action(window: tauri::Window, action: String) -> CommandResult<()> {
    // P1-5：关机/重启/休眠属系统级副作用，只给全功能 UI 档。
    crate::require_cap(&window, crate::Cap::Ui)?;
    if !POWER_ACTIONS.contains(&action.as_str()) {
        return Err(format!("未知电源动作：{action}").into());
    }
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]（闭包已返回 `Result<_, String>`）。
    blocking_msg(move || run_power_action(&action)).await
}

/// PCWSTR 占位（保持与既有模块一致的空宽串工具；当前未用，留给后续扩展）。
#[allow(dead_code)]
fn _empty_pcwstr() -> PCWSTR {
    PCWSTR(std::ptr::null())
}

/**/

const VK_CONTROL: u16 = 0x11;
const VK_LEFT: u16 = 0x25;
const VK_RIGHT: u16 = 0x27;

/// 双修饰键组合键六事件序列（两修饰按下 → 主键按下 → 主键抬起 → 两修饰抬起；
/// 修饰按注册逆序抬起，模拟系统组合键的自然松开顺序）。
fn chord2_inputs(mod1_vk: u16, mod2_vk: u16, key_vk: u16) -> Vec<INPUT> {
    let mk = |vk: u16, up: bool| INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: VIRTUAL_KEY(vk),
                wScan: 0,
                dwFlags: if up {
                    KEYEVENTF_KEYUP
                } else {
                    KEYBD_EVENT_FLAGS(0)
                },
                time: 0,
                dwExtraInfo: 0,
            },
        },
    };
    vec![
        mk(mod1_vk, false),
        mk(mod2_vk, false),
        mk(key_vk, false),
        mk(key_vk, true),
        mk(mod2_vk, true),
        mk(mod1_vk, true),
    ]
}

fn send_chord2(mod1_vk: u16, mod2_vk: u16, key_vk: u16) {
    let inputs = chord2_inputs(mod1_vk, mod2_vk, key_vk);
    unsafe {
        let sent = SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
        if sent != inputs.len() as u32 {
            log::warn!(
                "sys_actions: SendInput 只注入了 {sent}/{} 个事件",
                inputs.len()
            );
        }
    }
}

fn vd_key(direction: &str) -> Result<u16, String> {
    match direction {
        "left" => Ok(VK_LEFT),
        "right" => Ok(VK_RIGHT),
        _ => Err(format!("未知虚拟桌面方向：{direction}")),
    }
}

//
pub fn move_window_vd_blocking(direction: &str) -> Result<(), String> {
    let key = vd_key(direction)?;
    send_chord2(VK_LWIN, VK_CONTROL, key);
    Ok(())
}

/// 把前台窗口移到相邻虚拟桌面（direction: "left"/"right"）。
#[tauri::command]
pub async fn sys_move_window_virtual_desktop(
    window: tauri::Window,
    direction: String,
) -> CommandResult<()> {
    // R5-04：闸门收口到 `Cap::Ui`（同 `sys_power_action`）。布尔
    // `trusted_window` 把 snip / taskbar-net 也算受信，而这两个零交互窗口
    // 对系统动作没有任何正当用途。
    crate::require_cap(&window, crate::Cap::Ui)?;
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]（闭包已返回 `Result<_, String>`）。
    blocking_msg(move || move_window_vd_blocking(&direction)).await
}

/// 系统代理开关的注册表位置（HKCU；ProxyServer 等其余字段原样保留，
/// 只翻转 ProxyEnable）。
const INET_SETTINGS_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Internet Settings";

/// 纯函数：0/1 → 翻转值（注册表 REG_DWORD 口径）。
fn flip_dword_flag(cur: u32) -> u32 {
    if cur == 0 {
        1
    } else {
        0
    }
}

/// 切换系统代理核心（HKCU ProxyEnable 翻转 + WinInet 广播刷新，使运行中
/// 的浏览器/应用立即生效，无需注销）。返回切换后的开闭状态；未配置过
/// ProxyServer 时开启只是「无效代理」，前端以返回值提示用户先填代理。
/// 快捷键 dispatch 与命令面共用。
pub fn toggle_system_proxy_blocking() -> Result<bool, String> {
    #[cfg(windows)]
    {
        use winreg::enums::{HKEY_CURRENT_USER, KEY_READ, KEY_WRITE};
        use winreg::RegKey;
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let key = hkcu
            .open_subkey_with_flags(INET_SETTINGS_KEY, KEY_READ | KEY_WRITE)
            .map_err(|e| format!("打开 Internet Settings 失败: {e}"))?;
        let cur: u32 = key.get_value("ProxyEnable").unwrap_or(0);
        let next = flip_dword_flag(cur);
        key.set_value("ProxyEnable", &next)
            .map_err(|e| format!("写入 ProxyEnable 失败: {e}"))?;
        refresh_wininet();
        Ok(next == 1)
    }
    #[cfg(not(windows))]
    Err("仅支持 Windows".to_string())
}

/// 切换系统代理（快捷键动作 sys-proxy 同核心）。
#[tauri::command]
pub async fn sys_toggle_system_proxy(window: tauri::Window) -> CommandResult<bool> {
    // R5-04：闸门收口到 `Cap::Ui`（同 `sys_power_action`）。布尔
    // `trusted_window` 把 snip / taskbar-net 也算受信，而这两个零交互窗口
    // 对系统动作没有任何正当用途。
    crate::require_cap(&window, crate::Cap::Ui)?;
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]（闭包已返回 `Result<_, String>`）。
    blocking_msg(toggle_system_proxy_blocking).await
}

/// 广播 WinInet 设置变更（SETTINGS_CHANGED + REFRESH，各一次；失败仅降级为
/// 「重启应用后生效」，不算命令失败）。
#[cfg(windows)]
fn refresh_wininet() {
    use windows::Win32::Networking::WinInet::{
        InternetSetOptionW, INTERNET_OPTION_REFRESH, INTERNET_OPTION_SETTINGS_CHANGED,
    };
    unsafe {
        let _ = InternetSetOptionW(None, INTERNET_OPTION_SETTINGS_CHANGED, None, 0);
        let _ = InternetSetOptionW(None, INTERNET_OPTION_REFRESH, None, 0);
    }
}

/// 高对比度标志位（winuser.h HCF_HIGHCONTRASTON）。
const HCF_HIGHCONTRASTON_RAW: u32 = 0x0000_0001;

/// 纯函数：下一个高对比度 dwFlags（开 ↔ 关）。
fn next_high_contrast_flags(cur: u32) -> u32 {
    cur ^ HCF_HIGHCONTRASTON_RAW
}

/// 切换系统高对比度模式核心（SPI_GET/SETHIGHCONTRAST；与「设置→辅助功能」
/// 同一开关）。返回切换后的开闭状态。快捷键 dispatch 与命令面共用。
pub fn toggle_high_contrast_blocking() -> Result<bool, String> {
    #[cfg(windows)]
    {
        use windows::Win32::UI::Accessibility::{
            HCF_HIGHCONTRASTON, HIGHCONTRASTW, HIGHCONTRASTW_FLAGS,
        };
        use windows::Win32::UI::WindowsAndMessaging::{
            SystemParametersInfoW, SPI_GETHIGHCONTRAST, SPI_SETHIGHCONTRAST,
            SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS,
        };
        let mut hc = HIGHCONTRASTW {
            cbSize: std::mem::size_of::<HIGHCONTRASTW>() as u32,
            dwFlags: HIGHCONTRASTW_FLAGS(0),
            lpszDefaultScheme: windows::core::PWSTR::null(),
        };
        // SAFETY: 结构体按 cbSize 约定传入/传出；SPI 动作白名单常量。
        unsafe {
            if !SystemParametersInfoW(
                SPI_GETHIGHCONTRAST,
                hc.cbSize,
                Some(&mut hc as *mut HIGHCONTRASTW as *mut core::ffi::c_void),
                SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0),
            )
            .is_ok()
            {
                return Err("读取高对比度状态失败".to_string());
            }
            hc.dwFlags = HIGHCONTRASTW_FLAGS(next_high_contrast_flags(hc.dwFlags.0));
            if !SystemParametersInfoW(
                SPI_SETHIGHCONTRAST,
                hc.cbSize,
                Some(&mut hc as *mut HIGHCONTRASTW as *mut core::ffi::c_void),
                SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0),
            )
            .is_ok()
            {
                return Err("切换高对比度失败".to_string());
            }
        }
        Ok(hc.dwFlags.0 & HCF_HIGHCONTRASTON.0 != 0)
    }
    #[cfg(not(windows))]
    Err("仅支持 Windows".to_string())
}

/// 切换系统高对比度模式。返回切换后的开闭状态。
#[tauri::command]
pub async fn sys_toggle_high_contrast(window: tauri::Window) -> CommandResult<bool> {
    // R5-04：闸门收口到 `Cap::Ui`（同 `sys_power_action`）。布尔
    // `trusted_window` 把 snip / taskbar-net 也算受信，而这两个零交互窗口
    // 对系统动作没有任何正当用途。
    crate::require_cap(&window, crate::Cap::Ui)?;
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]（闭包已返回 `Result<_, String>`）。
    blocking_msg(toggle_high_contrast_blocking).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shell_classes_filtered() {
        assert!(should_skip_class("Progman"));
        assert!(should_skip_class("workerw"));
        assert!(should_skip_class("Default IME"));
        assert!(!should_skip_class("Chrome_WidgetWin_1"));
        assert!(!should_skip_class("Notepad"));
    }

    #[test]
    fn chord_structure_down_up_pairs() {
        let inputs = chord_inputs(VK_LWIN, VK_D);
        assert_eq!(inputs.len(), 4);
        let flags: Vec<bool> = inputs
            .iter()
            .map(|i| unsafe { i.Anonymous.ki.dwFlags } == KEYEVENTF_KEYUP)
            .collect();
        assert_eq!(flags, vec![false, false, true, true]);
        let vks: Vec<u16> = inputs
            .iter()
            .map(|i| unsafe { i.Anonymous.ki.wVk }.0)
            .collect();
        assert_eq!(vks, vec![VK_LWIN, VK_D, VK_D, VK_LWIN]);
    }

    // [POWER] 未知动作在白名单层即被拒绝（真正的执行面在命令门面校验后才会走到）。
    #[test]
    fn power_action_whitelist_rejects_unknown() {
        for known in POWER_ACTIONS {
            assert!(POWER_ACTIONS.contains(&known));
        }
        assert!(run_power_action("hibernate").unwrap_err().contains("未知"));
        assert!(run_power_action("").unwrap_err().contains("未知"));
    }

    // [WIN-ACTIONS] 双修饰键序列：按下对、抬起对、键序正确。
    #[test]
    fn chord2_structure_two_modifiers() {
        let inputs = chord2_inputs(VK_LWIN, VK_CONTROL, VK_LEFT);
        assert_eq!(inputs.len(), 6);
        let flags: Vec<bool> = inputs
            .iter()
            .map(|i| unsafe { i.Anonymous.ki.dwFlags } == KEYEVENTF_KEYUP)
            .collect();
        assert_eq!(flags, vec![false, false, false, true, true, true]);
        let vks: Vec<u16> = inputs
            .iter()
            .map(|i| unsafe { i.Anonymous.ki.wVk }.0)
            .collect();
        // 按下顺序 mod1 mod2 key；抬起顺序 key mod2 mod1（逆序松开）。
        assert_eq!(
            vks,
            vec![VK_LWIN, VK_CONTROL, VK_LEFT, VK_LEFT, VK_CONTROL, VK_LWIN]
        );
    }

    #[test]
    fn vd_direction_maps_to_vk_and_rejects_unknown() {
        assert_eq!(vd_key("left").unwrap(), VK_LEFT);
        assert_eq!(vd_key("right").unwrap(), VK_RIGHT);
        assert!(vd_key("up").unwrap_err().contains("未知"));
        assert!(vd_key("").unwrap_err().contains("未知"));
    }

    #[test]
    fn proxy_flag_flips_dword() {
        assert_eq!(flip_dword_flag(0), 1);
        assert_eq!(flip_dword_flag(1), 0);
    }

    /// R5-09：第一段回报的候选必须与第二段执行上限同口径——确认框说「将关闭
    /// N 个窗口」，执行侧就只可能对这 N 个下发 WM_CLOSE。
    #[test]
    fn close_all_candidates_respect_shared_cap() {
        let many: Vec<usize> = (0..100).collect();
        assert_eq!(candidates_within_cap(&many).len(), CLOSE_ALL_MAX);
        let few: Vec<usize> = (0..7).collect();
        assert_eq!(candidates_within_cap(&few), &few[..]);
        let empty: Vec<usize> = Vec::new();
        assert!(candidates_within_cap(&empty).is_empty());
    }

    #[test]
    fn high_contrast_flag_toggles_only_on_bit() {
        // 仅翻转 ON 位，其余标志位（HCF_AVAILABLE 等）原样保留。
        assert_eq!(next_high_contrast_flags(0), HCF_HIGHCONTRASTON_RAW);
        assert_eq!(next_high_contrast_flags(HCF_HIGHCONTRASTON_RAW), 0);
        let other_bits = 0x0000_0002 | 0x0000_0004;
        assert_eq!(
            next_high_contrast_flags(other_bits | HCF_HIGHCONTRASTON_RAW),
            other_bits
        );
    }
}
