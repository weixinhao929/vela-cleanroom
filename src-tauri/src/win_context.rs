//

use crate::command_result::{blocking_msg, CommandResult};
use windows::core::{Interface, BSTR};
use windows::Win32::Foundation::HWND;
use windows::Win32::System::Com::{CoCreateInstance, IDispatch, CLSCTX_ALL};
use windows::Win32::System::Variant::{VariantClear, VariantInit, VARIANT, VT_BSTR, VT_I4};
use windows::Win32::UI::Accessibility::{
    CUIAutomation, IUIAutomation, IUIAutomationCondition, TreeScope_Descendants,
    UIA_ControlTypePropertyId, UIA_EditControlTypeId, UIA_ValueValuePropertyId,
};
use windows::Win32::UI::Shell::{IShellWindows, IWebBrowser2, ShellWindows};

/// 前台窗口句柄：优先「呼出前快照」（热键 dispatch 在窗口编排前抓的真正
/// 前台——面板打开后 GetForegroundWindow 只会得到 Vela 自己），无快照回
/// 当前前台（窗口内 Ctrl+K 场景，上下文大概率为空，返回 None 由调用方兜底）。
fn context_hwnd() -> Option<HWND> {
    if let Some(snap) = crate::game::last_summon_snapshot() {
        let h = HWND(snap.hwnd as *mut core::ffi::c_void);
        if !h.0.is_null() {
            return Some(h);
        }
    }
    crate::win_probe::foreground_hwnd()
}

/// 构造 VT_I4 VARIANT（UIA 条件参数 / ShellWindows 索引共用）。
fn variant_i4(v: i32) -> VARIANT {
    let mut var = unsafe { VariantInit() };
    unsafe {
        (*var.Anonymous.Anonymous).vt = VT_I4;
        (*var.Anonymous.Anonymous).Anonymous.lVal = v;
    }
    var
}

/// 取 VARIANT 里的 BSTR 文本（非 BSTR / 空文本为 None；调用方负责 VariantClear
/// 之外的清理——本函数只在克隆出的字符串上工作，不移动值的所有权语义）。
fn variant_bstr_string(v: &VARIANT) -> Option<String> {
    unsafe {
        if (*v.Anonymous.Anonymous).vt != VT_BSTR {
            return None;
        }
        let b: &BSTR = &(*v.Anonymous.Anonymous).Anonymous.bstrVal;
        let s = b.to_string();
        let t = s.trim();
        if t.is_empty() {
            None
        } else {
            Some(t.to_string())
        }
    }
}

/* ------------------------- Explorer 当前路径 ------------------------- */

/// file:/// URL → 文件系统路径（资源管理器 LocationURL 的形态）；百分号转义
/// 解码（非法序列按原样保留，纯函数，单测覆盖）。
///
/// RW-08：解码全程在**字节**上做。旧实现用 `&rest[i + 1..i + 3]` 按字节偏移
/// 切 `str`——`%` 后面跟中文等非 ASCII 字符时偏移落在字符中间，直接 panic
/// （`byte index N is not a char boundary`），而调用链 `with_sta` 当时没有
/// panic 围栏，`read_explorer_path` 会带着半初始化的 COM 计数崩掉。现在只看
/// 两个字节的十六进制值，非 ASCII / 非法百分号原样透传，不做任何字符串切片。
pub fn url_to_fs_path(url: &str) -> Option<String> {
    let rest = url.strip_prefix("file:///")?;
    if rest.is_empty() {
        return None;
    }
    let bytes = rest.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_digit(bytes[i + 1]), hex_digit(bytes[i + 2])) {
                out.push(hi << 4 | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).ok()
}

/// 十六进制数字值（ASCII 0-9/a-f/A-F）；其它字节返回 None（非法转义按原样保留）。
fn hex_digit(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// 枚举 Shell 窗口，找与 `target` 一致的资源管理器窗口，返回其当前路径。
/// 优先 LocationURL（file:/// 形态解码为文件系统路径）；虚拟位置（此电脑/
/// 回收站等）URL 为空，回退 LocationName（显示名，让上下文段至少有语义）。
fn explorer_path_for_hwnd(target: HWND) -> Option<String> {
    unsafe {
        let shell_windows: IShellWindows =
            CoCreateInstance(&ShellWindows, None, CLSCTX_ALL).ok()?;
        let count = shell_windows.Count().ok()?;
        for i in 0..count {
            let idx = variant_i4(i);
            // Item(VT_I4) 返回该 Explorer 窗口的 IDispatch——IWebBrowser2 是标准面。
            let dispatch: IDispatch = match shell_windows.Item(&idx) {
                Ok(d) => d,
                Err(_) => continue,
            };
            let browser: IWebBrowser2 = match dispatch.cast() {
                Ok(b) => b,
                Err(_) => continue,
            };
            let same = browser
                .HWND()
                .map(|h| h.0 == target.0 as isize)
                .unwrap_or(false);
            if !same {
                continue;
            }
            let url = browser
                .LocationURL()
                .map(|b| b.to_string())
                .unwrap_or_default();
            if let Some(p) = url_to_fs_path(&url) {
                return Some(p);
            }
            let name = browser
                .LocationName()
                .map(|b| b.to_string())
                .unwrap_or_default();
            if !name.trim().is_empty() {
                return Some(name);
            }
            return None;
        }
        None
    }
}

/* --------------------------- 浏览器地址栏 --------------------------- */

/// 前台浏览器窗口的地址栏文本（读不到为 None）。调用方按进程名先判断是
/// 浏览器（chrome/msedge/firefox/opera/brave/vivaldi…）再调本探针。
/// 手法：UIA 在前台窗口后代里找第一个 Edit 控件，读它的 Value——浏览器
/// 工具栏里的 Edit 几乎只有地址栏（Chromium 命名「地址和搜索栏」）。
fn browser_url_for_hwnd(hwnd: HWND) -> Option<String> {
    unsafe {
        let auto: IUIAutomation = CoCreateInstance(&CUIAutomation, None, CLSCTX_ALL).ok()?;
        let root = auto.ElementFromHandle(hwnd).ok()?;
        let cond: IUIAutomationCondition = auto
            .CreatePropertyCondition(
                UIA_ControlTypePropertyId,
                &variant_i4(UIA_EditControlTypeId.0),
            )
            .ok()?;
        let first_edit = root.FindFirst(TreeScope_Descendants, &cond).ok()?;
        let mut val = first_edit
            .GetCurrentPropertyValue(UIA_ValueValuePropertyId)
            .ok()?;
        let out = variant_bstr_string(&val);
        let _ = VariantClear(&mut val);
        out
    }
}

/* ------------------------------ 命令面 ------------------------------ */

/// 在 STA 上跑一段 UIA/Shell 代码（配对初始化/反初始化；S_FALSE 也配对）。
///
/// RW-08：`f()` 包 `catch_unwind`——此前的裸调用一旦 panic（非法 URL 字节
/// 切片、COM 抛出的异常面）会带着「已 CoInitializeEx 未 CoUninitialize」的
/// 状态展开，COM 初始化计数在 spawn_blocking 线程池里失去配对（该线程随后
/// 被复用，STA 语义被污染）。现在 panic 只让本次探针失败（返回 None）。
fn with_sta<T>(f: impl FnOnce() -> Option<T>) -> Option<T> {
    let _com = crate::win_com::enter(crate::win_com::Apartment::Sta)?;
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)) {
        Ok(v) => v,
        Err(p) => {
            log::warn!("window context probe panicked: {}", panic_msg(&p));
            None
        }
    }
}

/// 从 catch_unwind 的 payload 里提取可读消息（与 presence.rs/widget.rs 同款）。
fn panic_msg(p: &Box<dyn std::any::Any + Send>) -> String {
    p.downcast_ref::<&str>()
        .map(|s| s.to_string())
        .or_else(|| p.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "unknown".into())
}

/// [CTX] 前台是资源管理器时的当前文件夹路径（file:/// 解码为文件系统路径；
/// 虚拟位置回显示名；读不到为 None——前端据此不出上下文段）。
#[tauri::command]
pub async fn read_explorer_path(window: tauri::Window) -> CommandResult<Option<String>> {
    if !crate::trusted_window(window.label()) {
        return Err("untrusted window".into());
    }
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]；探针回裸 `Option`，
    // 故补 `Ok::<_, String>`（「读不到」仍是 `None`，不是错误）。
    blocking_msg(|| Ok::<_, String>(with_sta(|| explorer_path_for_hwnd(context_hwnd()?)))).await
}

/// [CTX] 前台浏览器的地址栏 URL（非浏览器前台 / 读不到为 None）。
#[tauri::command]
pub async fn read_browser_url(window: tauri::Window) -> CommandResult<Option<String>> {
    if !crate::trusted_window(window.label()) {
        return Err("untrusted window".into());
    }
    // 第四轮候选 09：同 [`read_explorer_path`]，闭包补 `Ok::<_, String>`。
    blocking_msg(|| Ok::<_, String>(with_sta(|| browser_url_for_hwnd(context_hwnd()?)))).await
}

/// 终端白名单（命令参数；单测覆盖）。
pub const TERMINAL_KINDS: [&str; 3] = ["wt", "powershell", "cmd"];

//
#[tauri::command]
pub async fn open_terminal_at(
    window: tauri::Window,
    path: String,
    kind: Option<String>,
) -> CommandResult<()> {
    // R5-04：闸门收口到 `Cap::Ui`（拉起任意终端进程 = 启动器档能力，
    // snip / taskbar-net 不该有）。消费者是 widget-* 的右键菜单。
    crate::require_cap(&window, crate::Cap::Ui)?;
    let kind = kind.unwrap_or_else(|| "wt".to_string());
    if !TERMINAL_KINDS.contains(&kind.as_str()) {
        return Err(format!("未知终端类型：{kind}").into());
    }
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]（闭包已返回 `Result<_, String>`）。
    blocking_msg(move || open_terminal_blocking(&path, &kind)).await
}

fn open_terminal_blocking(path: &str, kind: &str) -> Result<(), String> {
    let p = std::path::PathBuf::from(path);
    if !p.is_dir() {
        return Err(format!("不是文件夹：{path}"));
    }
    // 三种终端都以「进程工作目录 = 目标目录」落地：cmd / powershell 用
    // current_dir（继承起始目录，配合 /K、-NoExit 保持窗口），wt 显式 -d
    //（wt 对继承启动目录的语义不稳定）。
    let spawn = |mut cmd: std::process::Command| -> Result<(), String> {
        cmd.spawn()
            .map(|child| {
                // RUST-4（C-14 范式，lib.rs open_log_dir 同款）：后台线程 wait
                // 回收子进程句柄——常驻桌面进程长期运行，每次打开终端泄漏一个
                // 未 join 的句柄直到进程退出。
                std::thread::spawn(move || {
                    let mut child = child;
                    let _ = child.wait();
                });
            })
            .map_err(|e| format!("打开终端失败: {e}"))
    };
    match kind {
        "wt" => {
            let mut c = std::process::Command::new("wt");
            c.arg("-d").arg(path);
            spawn(c)
        }
        "powershell" => {
            let mut c = std::process::Command::new("powershell");
            c.arg("-NoExit").current_dir(path);
            spawn(c)
        }
        _ => {
            let mut c = std::process::Command::new("cmd");
            c.arg("/K").current_dir(path);
            spawn(c)
        }
    }
}

/// [CTX] 把一段文本写入系统剪贴板（上下文动作「复制当前路径 / 复制 URL」的
/// 落点；复用 clipboard.rs 的写入实现）。仅 Windows 生效。
#[tauri::command]
pub async fn copy_text_to_clipboard(window: tauri::Window, text: String) -> CommandResult<()> {
    // R5-04：写剪贴板按能力档收口到 `Cap::ClipboardWrite`（settings +
    // widget-* + snip）——本命令会**覆盖**用户剪贴板内容，而它既不需要
    // 读剪贴板明文（`Cap::Clipboard`），也不该由 taskbar-net 触达。
    crate::require_cap(&window, crate::Cap::ClipboardWrite)?;
    #[cfg(windows)]
    {
        // 第四轮候选 09：阻塞段改走 [`blocking_msg`]（闭包已返回 `Result<_, String>`）。
        blocking_msg(move || unsafe { crate::clipboard::write_text_pub(&text) }).await
    }
    #[cfg(not(windows))]
    {
        let _ = (window, text);
        Err("仅支持 Windows".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn url_to_fs_path_decodes_file_urls() {
        assert_eq!(
            url_to_fs_path("file:///C:/Users/%E6%B5%8B%E8%AF%95"),
            Some("C:/Users/测试".to_string())
        );
        assert_eq!(
            url_to_fs_path("file:///D:/Docs"),
            Some("D:/Docs".to_string())
        );
        assert_eq!(url_to_fs_path("file:///"), None);
        assert_eq!(url_to_fs_path("https://example.com"), None);
        // 非转义字节原样保留（不受影响的多字节字符）。
        assert_eq!(
            url_to_fs_path("file:///C:/中文目录/子目录"),
            Some("C:/中文目录/子目录".to_string())
        );
        // 非法百分号序列按原样保留而不是失败。
        assert_eq!(url_to_fs_path("file:///C:/a%2"), Some("C:/a%2".to_string()));
    }

    /// RW-08：`%` 后面不是十六进制（尤其是跟中文等多字节字符）时，旧实现
    /// 用 `&rest[i+1..i+3]` 按字节切 `str`，偏移落在字符中间直接 panic。
    /// 现在只看字节值，非法转义原样透传——这类 URL 现实存在（explorer 的
    /// LocationURL 在某些 shell 扩展/第三方命名空间下会吐出未转义的原文）。
    #[test]
    fn url_to_fs_path_never_panics_on_non_ascii_after_percent() {
        // %+中文：字节偏移 1..3 落在「中」的字符中间（旧实现 panic 点）。
        assert_eq!(
            url_to_fs_path("file:///C:/a%中文"),
            Some("C:/a%中文".to_string())
        );
        // % 在末尾 / 只剩一个字符：走「不足两位」的透传分支。
        assert_eq!(url_to_fs_path("file:///C:/a%"), Some("C:/a%".to_string()));
        assert_eq!(url_to_fs_path("file:///C:/%中"), Some("C:/%中".to_string()));
        // 中文夹在合法转义之间：两侧都能正确解出，中间原样保留。
        assert_eq!(
            url_to_fs_path("file:///C:/%E4%B8%AD%文%41"),
            Some("C:/中%文A".to_string())
        );
        // % 后面第二个字节才是非 ASCII：同样不 panic。
        assert_eq!(
            url_to_fs_path("file:///C:/%4中x"),
            Some("C:/%4中x".to_string())
        );
        // 小写十六进制同样解码。
        assert_eq!(
            url_to_fs_path("file:///C:/a%2fb"),
            Some("C:/a/b".to_string())
        );
    }

    #[test]
    fn terminal_whitelist_and_missing_dir_rejected() {
        assert_eq!(TERMINAL_KINDS.len(), 3);
        assert!(TERMINAL_KINDS.contains(&"wt"));
        assert!(open_terminal_blocking("Z:\\definitely\\missing", "wt")
            .unwrap_err()
            .contains("不是文件夹"));
    }
}
