//! 应用清单：开始菜单 / 桌面 .lnk 扫描与 UWP（`Get-StartApps`）枚举。

use crate::command_result::{blocking_msg, CommandResult};
use tauri::Manager;

/// Scans the Start Menu folders (user + all-users) and the desktop (.lnk
/// shortcuts) for installed apps. Returns a name-sorted, deduplicated list.
/// Async + spawn_blocking: recursively statting several trees can take
/// hundreds of ms — on the main thread that would stall every window.
#[tauri::command]
pub async fn list_apps(
    window: tauri::Window,
    app: tauri::AppHandle,
) -> CommandResult<Vec<AppInfo>> {
    // A-5：应用清单是注入面信息（低信任窗不该拿到本机安装列表）。
    // R3：布尔档 → `Cap::Ui`（snip / taskbar-net 不枚举安装列表）。
    crate::require_cap(&window, crate::Cap::Ui)?;
    /* 桌面可能被 OneDrive 重定向（`USERPROFILE\Desktop` 为空）：走 Tauri 的
    Known Folder 解析，不手拼路径。公共桌面无对应 API，用 `PUBLIC`。 */
    let user_desktop = app.path().desktop_dir().ok();
    let public_desktop = std::env::var("PUBLIC")
        .ok()
        .map(|p| std::path::PathBuf::from(p).join("Desktop"));
    blocking_msg(move || -> Result<Vec<AppInfo>, String> {
        let mut apps: Vec<AppInfo> = Vec::new();
        let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();

        let mut roots: Vec<std::path::PathBuf> = Vec::new();
        if let Ok(p) = std::env::var("APPDATA") {
            roots.push(
                std::path::PathBuf::from(p)
                    .join("Microsoft")
                    .join("Windows")
                    .join("Start Menu")
                    .join("Programs"),
            );
        }
        if let Ok(p) = std::env::var("PROGRAMDATA") {
            roots.push(
                std::path::PathBuf::from(p)
                    .join("Microsoft")
                    .join("Windows")
                    .join("Start Menu")
                    .join("Programs"),
            );
        }
        /* 很多应用（微信 / QQ / 各类驱动工具）只在桌面留快捷方式。
        名称去重会抵掉与开始菜单重复的项，所以直接加入两个桌面根。 */
        if let Some(d) = user_desktop {
            roots.push(d);
        }
        if let Some(d) = public_desktop {
            roots.push(d);
        }

        for root in roots {
            collect_lnks(&root, &mut apps, &mut seen, 0);
        }

        Ok(sort_and_cap(apps, MAX_APPS))
    })
    .await
}

/// 应用清单上限。
///
/// 旧值 200 会把按 Unicode 排在后面的中文名应用整段截掉——本机
/// （用户开始菜单 81 + 公共开始菜单 238 = 317 个 .lnk）「微信」正好落在
/// 第 290 位，于是启动台 / 命令面板里都搜不到它。1000 对真实开始菜单
/// （< 400）留足余量，同时仍防病态目录把 IPC 载荷撑大。
const MAX_APPS: usize = 1000;

/// 名称排序 + 上限（纯函数，单测覆盖中文名不被 ASCII 名挤掉）。
fn sort_and_cap(mut apps: Vec<AppInfo>, cap: usize) -> Vec<AppInfo> {
    apps.sort_by_key(|a| a.name.to_lowercase());
    apps.truncate(cap);
    apps
}

#[derive(serde::Serialize)]
pub struct AppInfo {
    pub name: String,
    pub path: String,
}

/// Depth cap for the Start Menu walk: real hierarchies are ≤5 levels deep; the
/// cap also guards against junction/reparse-point loops (unbounded recursion
/// would overflow the stack).
const MAX_LNK_DEPTH: u32 = 6;

fn collect_lnks(
    dir: &std::path::Path,
    out: &mut Vec<AppInfo>,
    seen: &mut std::collections::HashSet<String>,
    depth: u32,
) {
    if depth > MAX_LNK_DEPTH {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_lnks(&path, out, seen, depth + 1);
        } else if path.extension().map(|e| e == "lnk").unwrap_or(false) {
            let name = path
                .file_stem()
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_default();
            if name.is_empty() || seen.contains(&name) {
                continue;
            }
            seen.insert(name.clone());
            out.push(AppInfo {
                name,
                path: path.to_string_lossy().into_owned(),
            });
        }
    }
}

/// W-090 UWP / 商店应用：Get-StartApps 里 AppID 带 `!` 的是打包应用，启动
/// 走 `shell:AppsFolder\<AppID>`。PowerShell 输出强制 UTF-8，避免中文应用名
/// 按 OEM 代码页解码成乱码；CREATE_NO_WINDOW 防止 GUI 进程闪控制台黑框。
#[tauri::command]
pub async fn list_uwp_apps(window: tauri::Window) -> CommandResult<Vec<AppInfo>> {
    // A-5：与 list_apps 同一信息类（商店应用清单），同款信任窗口闸门。
    // R3：布尔档 → `Cap::Ui`。
    crate::require_cap(&window, crate::Cap::Ui)?;
    blocking_msg(|| -> Result<Vec<AppInfo>, String> {
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            let script = "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; \
                          Get-StartApps | Where-Object { $_.AppID -like '*!*' } | \
                          ForEach-Object { '{0}|{1}' -f $_.Name, $_.AppID }";
            // spawn + 截止时间等待：PowerShell 偶发被 AV 扫描/受限环境拖住，
            // 无超时的 output() 会把线程和命令 future 永久挂死（重试再挂一个）。
            const UWP_SCAN_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(20);
            let mut child = std::process::Command::new("powershell")
                .args(["-NoProfile", "-NonInteractive", "-Command", script])
                .creation_flags(CREATE_NO_WINDOW)
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped())
                .spawn()
                .map_err(|e| format!("无法启动 PowerShell: {e}"))?;
            let deadline = std::time::Instant::now() + UWP_SCAN_TIMEOUT;
            let mut finished = false;
            while !finished {
                if child
                    .try_wait()
                    .map_err(|e| format!("等待 PowerShell 失败: {e}"))?
                    .is_some()
                {
                    finished = true;
                } else if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err("UWP 应用扫描超时（PowerShell 20s 无响应）".into());
                } else {
                    std::thread::sleep(std::time::Duration::from_millis(50));
                }
            }
            // 输出只有几 KB，不会在轮询期间塞满管道；wait_with_output 收尾读取并回收。
            let out = child
                .wait_with_output()
                .map_err(|e| format!("读取 PowerShell 输出失败: {e}"))?;
            let text = String::from_utf8_lossy(&out.stdout).into_owned();
            Ok(text
                .lines()
                .filter_map(|line| {
                    let line = line.trim();
                    if line.is_empty() {
                        return None;
                    }
                    let (name, appid) = line.split_once('|')?;
                    let (name, appid) = (name.trim(), appid.trim());
                    if name.is_empty() || appid.is_empty() {
                        return None;
                    }
                    Some(AppInfo {
                        name: name.to_string(),
                        path: format!("shell:AppsFolder\\{appid}"),
                    })
                })
                .collect())
        }
        #[cfg(not(windows))]
        {
            Ok(Vec::<AppInfo>::new())
        }
    })
    .await
}

#[cfg(test)]
mod app_scan_tests {
    use super::{sort_and_cap, AppInfo};

    fn app(name: &str) -> AppInfo {
        AppInfo {
            name: name.to_string(),
            path: format!("C:\\{name}.lnk"),
        }
    }

    /// 真机回归：317 个条目、默认上限 200 时「微信」排第 290 位被整段截掉，
    /// 启动台 / 命令面板都搜不到它。
    #[test]
    fn chinese_names_survive_the_default_cap() {
        let mut apps: Vec<AppInfo> = (0..290).map(|i| app(&format!("App{i:03}"))).collect();
        apps.push(app("微信"));
        let out = sort_and_cap(apps, super::MAX_APPS);
        assert!(out.iter().any(|a| a.name == "微信"), "中文名不应被截掉");
    }

    #[test]
    fn cap_keeps_alphabetical_prefix() {
        let out = sort_and_cap(vec![app("zeta"), app("alpha"), app("beta")], 2);
        let names: Vec<&str> = out.iter().map(|a| a.name.as_str()).collect();
        assert_eq!(names, vec!["alpha", "beta"]);
    }
}
