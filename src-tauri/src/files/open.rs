//! 系统「打开」类原语：文件/文件夹/URL/系统位置、资源管理器定位、带参启动，
//! 以及子进程句柄回收。

use crate::command_result::{blocking_msg, CommandResult};
use tauri::Manager;

use super::common::{has_url_scheme, reject_unc_path};
use super::shell_open;

/// C-14：spawn 出的子进程交后台线程 `wait()` 回收。直接 drop `Child` 会让
/// 进程句柄一直挂到 explorer 退出，常驻应用每打开一次文件/链接就累积一个。
/// 与 lib.rs `open_log_dir` 同一做法。
pub(crate) fn reap_child(child: std::process::Child) {
    shell_open::reap_child(child);
}

fn open_path_impl(path: &str) -> Result<(), String> {
    reject_unc_path(path)?;
    // A URL (http/https/mailto/…) is opened via the default handler.
    if has_url_scheme(path) {
        return shell_open::open_explorer(std::ffi::OsStr::new(path))
            .map_err(|e| format!("无法打开链接: {e}"));
    }

    // Shell namespace URIs (shell:AppsFolder\… for UWP apps, W-090). These are
    // not filesystem paths, so skip the existence check below.
    if path.starts_with("shell:") {
        return shell_open::open_explorer(std::ffi::OsStr::new(path))
            .map_err(|e| format!("无法打开: {e}"));
    }

    //
    if path.starts_with("ms-settings:") {
        return shell_open::open_explorer(std::ffi::OsStr::new(path))
            .map_err(|e| format!("无法打开设置页: {e}"));
    }

    let p = std::path::PathBuf::from(path);
    if !p.exists() {
        return Err(format!("路径不存在: {path}"));
    }

    // Explorer opens folders, resolves .lnk shortcuts and opens files with
    // their default handler. (It exits with code 1 even on success, so only
    // the spawn result is checked.)
    shell_open::open_explorer(std::ffi::OsStr::new(path)).map_err(|e| format!("无法打开: {e}"))
}

/// P1-3：把窗口内产生的 http(s)/mailto 链接交给系统默认浏览器（导航守卫与
/// `window.open` 拦截共用）。只接受带 scheme 的 URL，不接受文件路径。
pub(crate) fn open_url_external(url: &str) -> Result<(), String> {
    if !has_url_scheme(url) {
        return Err("仅支持链接".into());
    }
    shell_open::open_url_default(url)
}

/// spawn_blocking：存在性检查会 stat 磁盘（冷启动/网络盘可挂起数秒），
/// 进程创建本身也要几十毫秒 —— 同步命令跑在主线程，两者都会冻结所有窗口。
#[tauri::command]
pub async fn open_path(window: tauri::Window, path: String) -> CommandResult<()> {
    /* S1（审计）+ P2-14：open_path 经系统默认处理器可启动任意可执行文件/
    脚本与注册协议——执行原语统一收口到 `Cap::Ui`（settings + widget-* +
    launcher）。布尔 `trusted_window` 把零交互的 `taskbar-net` 与注入面
    最大的 `snip` 也算受信，破坏面与全功能窗同级。 */
    crate::require_cap(&window, crate::Cap::Ui)?;
    blocking_msg(move || open_path_impl(&path)).await
}

/// 批量打开（单 IPC）：顺序调 `open_path_impl`，逐项收集错误（`None` = 成功，
/// 有值为该条失败原因）。FileBrowserWidget 批量选择「打开所选」用——此前前端
/// 逐条 invoke，N 次 IPC 往返 + 每次一次 spawn_blocking 调度。
#[tauri::command]
pub async fn open_paths(
    window: tauri::Window,
    paths: Vec<String>,
) -> CommandResult<Vec<Option<String>>> {
    // S1（审计）+ P2-14：与 open_path 同级，同走 `Cap::Ui`。
    crate::require_cap(&window, crate::Cap::Ui)?;
    blocking_msg(move || -> Result<Vec<Option<String>>, String> {
        Ok(paths
            .into_iter()
            .map(|p| open_path_impl(&p).err())
            .collect())
    })
    .await
}

/// Shell namespaces for well-known system locations.
const SYSTEM_LOCATIONS: &[(&str, &str)] = &[
    ("recycle", "shell:RecycleBinFolder"),
    ("computer", "shell:MyComputerFolder"),
    ("documents", "shell:Personal"),
    ("downloads", "shell:Downloads"),
    ("pictures", "shell:My Pictures"),
    ("music", "shell:My Music"),
    ("videos", "shell:My Video"),
    ("desktop", "shell:Desktop"),
];

/// Opens a well-known system location (回收站 / 此电脑 / 文档 …) in Explorer.
/// `kind` is one of the SYSTEM_LOCATIONS keys; unknown keys are ignored.
/// spawn_blocking：进程创建在主线程上足以造成可感知的窗口卡顿。
#[tauri::command]
pub async fn open_system_location(window: tauri::Window, kind: String) -> CommandResult<()> {
    // A-5：同文件其余命令（open_path/classify_path/...）均有信任窗口闸门，
    // 白名单 shell: 位置虽低危，低信任窗也不应能弹 explorer（防御纵深一致）。
    // R3：`require_trusted`（含 snip / taskbar-net）→ `Cap::Ui`。
    crate::require_cap(&window, crate::Cap::Ui)?;
    blocking_msg(move || -> Result<(), String> {
        let Some((_, shell)) = SYSTEM_LOCATIONS.iter().find(|(k, _)| *k == kind) else {
            return Err(format!("未知位置: {kind}"));
        };
        shell_open::open_explorer(std::ffi::OsStr::new(shell))
            .map_err(|e| format!("无法打开 {kind}: {e}"))
    })
    .await
}

/* ------------------------------------------------------------------ */
/* W-074…097 文件浏览 / 快捷方式 / 启动器增强的后端支撑                */
/* ------------------------------------------------------------------ */

/// W-078 根目录快捷 chips：返回常用系统目录的绝对路径（下载/文档/图片/音乐/
/// 视频/桌面），供文件浏览组件一键直达。目录缺失的键不出现在返回值里。
#[tauri::command]
pub fn known_dirs(
    window: tauri::Window,
    app: tauri::AppHandle,
) -> Result<std::collections::HashMap<String, String>, String> {
    // F1/P2-3：回传用户目录绝对路径（本机文件系统布局），敏感级与
    // get_backups_dir 对齐——自定义命令 IPC 不受 capability 门控，web-preview
    // 里的远程页面同样能 invoke。合法调用方 FileBrowserWidget 跑在 widget-*，
    // 闸门不破坏功能。R3：布尔档 → `Cap::Ui`。
    crate::require_cap(&window, crate::Cap::Ui)?;
    use std::collections::HashMap;
    let mut m: HashMap<String, String> = HashMap::new();
    let mut insert = |key: &str, p: Result<std::path::PathBuf, tauri::Error>| {
        if let Ok(p) = p {
            m.insert(key.to_string(), p.to_string_lossy().into_owned());
        }
    };
    insert("downloads", app.path().download_dir());
    insert("documents", app.path().document_dir());
    insert("pictures", app.path().picture_dir());
    insert("music", app.path().audio_dir());
    insert("videos", app.path().video_dir());
    insert("desktop", app.path().desktop_dir());
    Ok(m)
}

/// W-077 在资源管理器中定位文件/文件夹（/select 高亮目标而非打开父目录）。
/// explorer 自己解析整条命令行，必须把 `/select,"path"` 拼成单个参数。
/// spawn_blocking：存在性 stat + 进程创建都不能占主线程。
#[tauri::command]
pub async fn reveal_in_explorer(window: tauri::Window, path: String) -> CommandResult<()> {
    // 审计修复：任意路径可启动 explorer /select，与 open_path 同级收口到 `Cap::Ui`
    //（settings / widget-* / launcher / super-panel；排除 snip / taskbar-net）。
    crate::require_cap(&window, crate::Cap::Ui)?;
    blocking_msg(move || -> Result<(), String> {
        // P3-61 口径：`exists()` 触盘前先拒 UNC（探测即外泄 NetNTLMv2）。
        // explorer 本身也能直接吃 `\\server\share`，所以这里是唯一一道闸。
        reject_unc_path(&path)?;
        let p = std::path::Path::new(&path);
        if !p.exists() {
            return Err(format!("路径不存在: {path}"));
        }
        shell_open::reveal_in_explorer(&path).map_err(|e| format!("无法打开资源管理器: {e}"))
    })
    .await
}

/// W-088 带参数启动应用（exe/lnk/UWP 皆可）。ShellExecuteW 会解析 .lnk 并
/// 把参数传给目标；比 explorer 中转更可控。返回值 >32 视为成功。
/// spawn_blocking：存在性 stat + ShellExecuteW（会解析 .lnk，可能碰盘）
/// 都不该占主线程。
fn launch_app_impl(path: &str, args: Option<&str>) -> Result<(), String> {
    #[cfg(windows)]
    {
        use windows::core::PCWSTR;
        use windows::Win32::UI::Shell::ShellExecuteW;
        use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
        if path.starts_with("shell:") || has_url_scheme(path) {
            return open_path_impl(path);
        }
        let p = std::path::Path::new(path);
        if !p.exists() {
            return Err(format!("路径不存在: {path}"));
        }
        let file: Vec<u16> = path.encode_utf16().chain(std::iter::once(0)).collect();
        let params: Vec<u16> = match args.map(str::trim) {
            Some(a) if !a.is_empty() => a.encode_utf16().chain(std::iter::once(0)).collect(),
            _ => Vec::new(),
        };
        let ret = unsafe {
            ShellExecuteW(
                None,
                PCWSTR::null(),
                PCWSTR(file.as_ptr()),
                if params.is_empty() {
                    PCWSTR::null()
                } else {
                    PCWSTR(params.as_ptr())
                },
                PCWSTR::null(),
                SW_SHOWNORMAL,
            )
        };
        if ret.0 as isize <= 32 {
            return Err(format!("无法启动: {path}"));
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = (path, args);
        Err("仅支持 Windows".into())
    }
}

#[tauri::command]
pub async fn launch_app(
    window: tauri::Window,
    path: String,
    args: Option<String>,
) -> CommandResult<()> {
    // P1-5：任意 exe/lnk 启动是执行原语，只给全功能 UI 档（settings + widget-*）。
    crate::require_cap(&window, crate::Cap::Ui)?;
    blocking_msg(move || launch_app_impl(&path, args.as_deref())).await
}
