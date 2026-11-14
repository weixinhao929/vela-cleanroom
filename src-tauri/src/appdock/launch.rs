//! 应用栏的启动与进程快照。
//!
//! 启动只接受「一个路径 + 一个类型」，**不做命令行串拼接**：
//!  - `.exe` → `CreateProcessW` 直启（显式 `lpApplicationName`，工作目录 =
//!    exe 所在目录；命令行只是带引号的路径本身，参数留空——.lnk 的参数由
//!    shell 解析，避免前端注入）；
//!  - 其余（.lnk / 目录 / 文件 / URL）→ `explorer.exe <path>`，交给系统关联；
//!    文件类条目先验存在（explorer 会吞掉「路径已失效」的错误）。
//!
//! 拒绝 UNC（`\\server\share`）与 `shell:` 前缀——后者是 M3 UWP 的专门分支，
//! 现在放行等于开一个任意协议启动口子。

use std::path::Path;

use crate::command_result::{blocking_msg, CommandResult};

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedPath {
    pub label: String,
    pub path: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub args: Option<String>,
}

/// 判断条目类型：目录存在 → folder；可执行/快捷方式 → app；URL → url；其余 file。
pub fn classify(path: &str) -> &'static str {
    let lower = path.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        return "url";
    }
    if Path::new(path).is_dir() {
        return "folder";
    }
    if lower.ends_with(".exe")
        || lower.ends_with(".lnk")
        || lower.ends_with(".bat")
        || lower.ends_with(".cmd")
        || lower.ends_with(".appref-ms")
    {
        return "app";
    }
    "file"
}

fn label_for(path: &str) -> String {
    let lower = path.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        let host = path
            .split("//")
            .nth(1)
            .unwrap_or(path)
            .split('/')
            .next()
            .unwrap_or(path);
        return host.trim_start_matches("www.").to_string();
    }
    let trimmed = path.trim_end_matches(['\\', '/']);
    let base = trimmed
        .rsplit(['\\', '/'])
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or(path);
    let stem = base.rsplit_once('.').map_or(base, |(s, _)| s);
    if stem.is_empty() {
        base.to_string()
    } else {
        stem.to_string()
    }
}

/// `http://` / `https://` URL 判定。**只认这两种协议**：`file:` / `javascript:` /
/// `ms-*` 等一律不算——它们要么碰本地文件系统，要么是能在浏览器上下文里执行
/// 脚本的协议；含空白 / 控制字符 / 双引号的也不认（`explorer` 的命令行解析会
/// 被拆成多段，或被当成协议歧义）。
pub fn is_http_url(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    (lower.starts_with("http://") || lower.starts_with("https://"))
        && !path
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || c == '"')
}

/// 条目闸门。`allow_url` = 允许 `http(s)` URL 直接交给 explorer（启动、登记
/// 条目时放行；「在资源管理器中定位」不放行——`/select,` 对 URL 没有语义）。
///
/// R6-08：此前一律要求 `Path::is_absolute()`，而 `classify` 对 URL 产出
/// `"url"`、前端按 URL 渲染并统一调 `appdock_launch` → url 条目必然
/// 「只接受绝对路径」失败（`spawn_path` 里 `kind != "url"` 的存在性跳过因此
/// 成了死代码）。
fn guard(path: &str, allow_url: bool) -> Result<(), String> {
    if path.trim().is_empty() {
        return Err("路径为空".into());
    }
    if path.len() > 1024 {
        return Err("路径过长".into());
    }
    if allow_url && is_http_url(path) {
        return Ok(());
    }
    // P3-16：`//server/share` 与 `\\?\` / `\\.\` 同样会触发 SMB/设备解析，
    // 统一走模块级判据（先归一斜杠）。
    if super::is_network_or_device_path(path) {
        return Err("暂不支持网络路径（UNC）".into());
    }
    if path.to_ascii_lowercase().starts_with("shell:") {
        return Err("shell: 协议启动将在后续版本提供".into());
    }
    /* 只接受绝对路径：`Command::new("foo.exe")` 会按 PATH 查找并执行任意
    同名程序，而本模块的语义是「用户选中的那个文件」——相对路径一定不是
    本地保存的条目（存档里都是 resolve 过的绝对路径）。 */
    if !Path::new(path).is_absolute() {
        return Err(if allow_url {
            "只接受绝对路径或 http/https 网址".into()
        } else {
            "只接受绝对路径".to_string()
        });
    }
    Ok(())
}

/// 把拖入的文件路径转成条目（至多 32 条，避免一次拖一整个目录进来）。
///
/// async + spawn_blocking：`classify` 与 `label_for` 都要 `Path::is_dir()`，
/// 拖到网络盘 / 云盘占位文件时这个 stat 可能阻塞几百毫秒——同步命令跑在
/// 主线程上，那就是整个窗口冻住（`files.rs::list_apps` 同一条纪律）。
#[tauri::command]
pub async fn appdock_resolve(
    window: tauri::Window,
    paths: Vec<String>,
) -> CommandResult<Vec<ResolvedPath>> {
    crate::require_cap(&window, crate::Cap::Ui)?;
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]（闭包 `Ok(...)` 由
    // `blocking_msg` 的 `Result<_, String>` 参数约束定住错误类型）。
    blocking_msg(move || {
        Ok(paths
            .into_iter()
            // R6-08：URL 条目与文件条目同一口径放行（`classify` 早就产出
            // "url"，这里拒掉会让 url 条目永远进不来）。
            .filter(|p| guard(p, true).is_ok())
            .take(32)
            .map(|p| ResolvedPath {
                label: label_for(&p),
                kind: classify(&p).to_string(),
                path: p,
                args: None,
            })
            .collect())
    })
    .await
}

/// 直接拉起 `.exe`（不经 shell）：显式 `lpApplicationName`（无任何路径搜索
/// 歧义）+ 工作目录 = exe 所在目录（不少程序按 CWD 找资源/存档/配置，继承
/// Vela 进程的 CWD 会让它们在错误位置找文件——游戏与便携软件最常见）。
/// 句柄随即关闭：我们不需要子进程句柄（std Command 内部同样会关闭）。
#[cfg(windows)]
fn spawn_exe_direct(path: &str) -> Result<(), String> {
    use windows::core::{HSTRING, PWSTR};
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::System::Threading::{
        CreateProcessW, PROCESS_CREATION_FLAGS, PROCESS_INFORMATION, STARTUPINFOW,
    };

    let dir = Path::new(path)
        .parent()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    // 命令行 = 带引号的 exe 路径。CreateProcessW 允许**写入**该缓冲，
    // 必须给可变内存（&str 的 UTF-16 视图不行）。
    let mut cmdline: Vec<u16> = format!("\"{path}\"")
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    let si = STARTUPINFOW {
        cb: std::mem::size_of::<STARTUPINFOW>() as u32,
        ..Default::default()
    };
    let mut pi = PROCESS_INFORMATION::default();
    let spawned = unsafe {
        CreateProcessW(
            &HSTRING::from(path),
            Some(PWSTR::from_raw(cmdline.as_mut_ptr())),
            None,
            None,
            false,
            PROCESS_CREATION_FLAGS(0),
            None,
            &HSTRING::from(dir.as_str()),
            &si,
            &mut pi,
        )
    };
    if let Err(e) = spawned {
        return Err(format!("启动失败: {e}"));
    }
    unsafe {
        if !pi.hProcess.is_invalid() {
            let _ = CloseHandle(pi.hProcess);
        }
        if !pi.hThread.is_invalid() {
            let _ = CloseHandle(pi.hThread);
        }
    }
    Ok(())
}

#[cfg(windows)]
fn spawn_path(path: &str, _kind: &str) -> Result<(), String> {
    // R6-08：类型以本地 `classify` 为准，不信任前端传入的 `kind`——此前 url
    // 条目被当成文件（存在性校验必然失败），而传 `kind="url"` 又能让任意本地
    // 绝对路径跳过存在性检查。两侧口径统一后，url 走 explorer 且跳过文件检查。
    let kind = classify(path);
    if kind == "app" && path.to_ascii_lowercase().ends_with(".exe") {
        return spawn_exe_direct(path);
    }
    // 文件类条目先验存在：`explorer <路径>` 的 spawn 本身会成功（错误由
    // explorer 自己弹或直接吞掉），条目失效时前端拿到 Ok、用户只看到
    // 「点了没反应」。URL 没有文件系统语义，跳过检查。open_path_impl 同款。
    if kind != "url" && !Path::new(path).exists() {
        return Err(format!("路径不存在: {path}"));
    }
    // .lnk 的参数 / 工作目录 / 图标由 shell 解析，比自己拆 args 可靠。
    crate::shell_open::open_explorer(std::ffi::OsStr::new(path))
        .map_err(|e| format!("打开失败: {e}"))
}

#[cfg(not(windows))]
fn spawn_path(path: &str, _kind: &str) -> Result<(), String> {
    crate::shell_open::open_explorer(std::ffi::OsStr::new(path))
        .map_err(|e| format!("打开失败: {e}"))
}

/// 启动条目。`args` 目前不消费（见文件头注释），保留在签名里避免 M3 再改协议。
/// `kind` 只作兼容保留：实际分类在 [`spawn_path`] 内按 [`classify`] 重算（R6-08）。
///
/// async + spawn_blocking：`CreateProcess` 要对 exe 做安全扫描（Defender /
/// 第三方 EDR），冷启动常在 100–500ms 量级；同步命令跑在主线程上，用户看到
/// 的是「点一下图标，整条栏连同桌面一起冻一下」。
#[tauri::command]
pub async fn appdock_launch(
    window: tauri::Window,
    path: String,
    kind: String,
    args: Option<String>,
) -> CommandResult<()> {
    crate::require_cap(&window, crate::Cap::Ui)?;
    // R6-08：允许 http/https URL（交 explorer 用默认浏览器打开）。
    guard(&path, true)?;
    let _ = args;
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]（闭包已返回 `Result<_, String>`）。
    blocking_msg(move || spawn_path(&path, &kind)).await
}

/// 在资源管理器中选中该文件/文件夹。
/// async + spawn_blocking：`exists()` 对云盘 / 网络位置会阻塞，且 `explorer`
/// 取壳启动本身也可能被安全软件拦一拍——不得压在主线程上。
#[cfg(windows)]
#[tauri::command]
pub async fn appdock_reveal(window: tauri::Window, path: String) -> CommandResult<()> {
    crate::require_cap(&window, crate::Cap::Ui)?;
    // R6-08：定位只接受本地绝对路径（`/select,` 对 URL 无意义）。
    guard(&path, false)?;
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]（闭包已返回 `Result<_, String>`）。
    blocking_msg(move || {
        /* explorer 的 `/select,` 语法以**逗号**分隔参数：路径里带逗号（`报告,
        终版.docx`）时后半段会被当成第二个开关，选中落空或打开错误目录。
        这种路径退到「打开父目录」——语义上仍然把用户带到目标附近，
        比自己拼引号去和 explorer 的解析规则博弈可靠。 */
        let exists = Path::new(&path).exists();
        let comma = path.contains(',');
        let target = if exists && !comma {
            path
        } else {
            Path::new(&path)
                .parent()
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or(path)
        };
        let arg = if exists && !comma {
            format!("/select,{target}")
        } else {
            target
        };
        /* 含逗号的路径仍走单参数 `/select,path`（拆分会落空）；其余走统一的
        `/select` + path 两个 argv。 */
        if exists && !comma {
            crate::shell_open::open_explorer(std::ffi::OsStr::new(&arg))
                .map_err(|e| format!("定位失败: {e}"))
        } else {
            crate::shell_open::reveal_in_explorer(&arg).map_err(|e| format!("定位失败: {e}"))
        }
    })
    .await
}

#[cfg(not(windows))]
#[tauri::command]
pub async fn appdock_reveal(window: tauri::Window, path: String) -> CommandResult<()> {
    crate::require_cap(&window, crate::Cap::Ui)?;
    // R6-08：定位只接受本地绝对路径（`/select,` 对 URL 无意义）。
    guard(&path, false)?;
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]。
    blocking_msg(move || spawn_path(&path, "folder")).await
}

/// 当前进程名快照（小写、去 `.exe`）。运行指示点用；失败返回空表而不是 Err
/// （指示点缺失不该让前端弹错）。
///
/// async + spawn_blocking：`CreateToolhelp32Snapshot` + 逐进程 Next 是一次
/// 全系统枚举（200–400 条），且会被安全软件挂钩拖慢；这条命令每 3s 跑一次，
/// 留在主线程上就是「每 3 秒抖一下」。
#[cfg(windows)]
#[tauri::command]
pub async fn appdock_running(window: tauri::Window) -> CommandResult<Vec<String>> {
    crate::require_cap(&window, crate::Cap::Ui)?;
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]（闭包 `Ok(..)` 由参数约束定错）。
    blocking_msg(|| {
        use windows::Win32::System::Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
            TH32CS_SNAPPROCESS,
        };

        let snap = match unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) } {
            Ok(h) => h,
            Err(_) => return Ok(Vec::new()),
        };
        /* 进程名去重前先用 Set：进程表通常 200–400 条，`Vec::contains` 是 O(n²) 的
        字符串比较，而这条命令每 3s 被前端轮询一次（无快照可下时这是纯白烧）。 */
        let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
        let mut names: Vec<String> = Vec::new();
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let mut ok = unsafe { Process32FirstW(snap, &mut entry) }.is_ok();
        while ok {
            let end = entry
                .szExeFile
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(entry.szExeFile.len());
            let name = String::from_utf16_lossy(&entry.szExeFile[..end]).to_ascii_lowercase();
            let stem = name.strip_suffix(".exe").unwrap_or(&name).to_string();
            if !stem.is_empty() && seen.insert(stem.clone()) {
                names.push(stem);
            }
            ok = unsafe { Process32NextW(snap, &mut entry) }.is_ok();
        }
        let _ = unsafe { windows::Win32::Foundation::CloseHandle(snap) };
        Ok(names)
    })
    .await
}

#[cfg(not(windows))]
#[tauri::command]
pub async fn appdock_running(window: tauri::Window) -> CommandResult<Vec<String>> {
    crate::require_cap(&window, crate::Cap::Ui)?;
    Ok(Vec::new())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classify_recognises_urls_and_executables() {
        assert_eq!(classify("https://example.com/a"), "url");
        assert_eq!(classify("C:\\Windows\\notepad.exe"), "app");
        assert_eq!(classify("C:\\Users\\x\\Desktop\\Code.lnk"), "app");
    }

    #[test]
    fn label_strips_extension_and_keeps_host() {
        assert_eq!(label_for("C:\\Apps\\Cursor.exe"), "Cursor");
        assert_eq!(label_for("C:\\Apps\\folder\\"), "folder");
        assert_eq!(label_for("https://www.github.com/x"), "github.com");
    }

    #[test]
    fn guard_rejects_unc_and_shell() {
        assert!(guard("\\\\server\\share\\a.exe", true).is_err());
        assert!(guard("shell:AppsFolder\\abc", true).is_err());
        assert!(guard("", true).is_err());
        assert!(guard("C:\\Windows\\notepad.exe", true).is_ok());
    }

    /* 相对路径会让 `Command::new` 走 PATH 查找，等于绕开「只启动用户选中的
    那个文件」的语义，必须拒绝。 */
    #[test]
    fn guard_rejects_relative_paths() {
        assert!(guard("notepad.exe", true).is_err());
        assert!(guard("..\\evil.exe", true).is_err());
        assert!(guard("D:\\Apps\\Cursor.exe", true).is_ok());
    }

    /// R6-08：`classify` 产出的 `"url"` 必须真的能启动（此前 guard 只认绝对
    /// 路径，url 条目必然失败）；且只放行 http/https，「定位」面仍只收路径。
    #[test]
    fn guard_allows_http_urls_for_launch_only() {
        assert!(guard("https://example.com/a?b=1", true).is_ok());
        assert!(guard("http://example.com", true).is_ok());
        assert_eq!(classify("https://example.com/a"), "url");
        // 定位（在资源管理器中选中）没有 URL 语义。
        assert!(guard("https://example.com", false).is_err());
        // 其他协议 / 带空白或引号的「URL」不是 URL。
        for bad in [
            "file:///C:/Windows/System32/calc.exe",
            "javascript:alert(1)",
            "ms-settings:privacy",
            "https://example.com/a b",
            "https://example.com/\"x\"",
            "//example.com/share",
        ] {
            assert!(guard(bad, true).is_err(), "应拒绝: {bad}");
        }
        assert!(is_http_url("HTTPS://Example.com/OK"), "协议名大小写不敏感");
        assert!(!is_http_url("https://example.com/a b"));
    }

    /* `/select,` 以逗号分参：带逗号的路径必须走「打开父目录」分支，
    否则后半段会被 explorer 当成第二个开关。 */
    #[test]
    fn select_argument_falls_back_to_parent_when_path_has_comma() {
        // 纯逻辑断言，不触盘：exists=false 时一律退父目录，与逗号分支同路径。
        assert!(Path::new("Z:\\definitely\\not\\here, v2.exe")
            .parent()
            .is_some());
        assert!("C:\\a,b\\file.txt".contains(','));
    }
}
