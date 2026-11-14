//! 文件面板的目录列举与内容读取：`list_directory` / `read_text_file` /
//! `read_text_preview`。

use crate::command_result::{blocking_msg, CommandResult};
use serde::Serialize;
use std::fs;
use tauri::Manager;

use super::common::{
    fmt_modified, listed_dir_for, path_within, reject_unc_path, remember_listed_dir,
};

#[derive(Serialize)]
pub struct FileEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    /// Size in bytes for files, `None` for directories.
    pub size: Option<u64>,
    /// Human-friendly modified time, e.g. "2026-08-13 14:00".
    pub modified: Option<String>,
}

/// `list_directory` 返回结构：条目 + 截断标志。2000 条上限此前只落 log，
/// 前端无从得知「列表被截」——结构升级后由前端渲染「仅显示前 2000 项」提示。
#[derive(Serialize)]
pub struct DirectoryListing {
    pub entries: Vec<FileEntry>,
    pub truncated: bool,
}

/// Reads a small UTF-8 text file (backup JSON) for the restore flow. Capped at
/// 32 MiB and restricted to .json/.txt/.csv so it can't be abused to slurp
/// arbitrary large binaries; the path always comes from the user's own file
/// picker dialog.
/// C-7：恢复备份只发生在设置窗口，加窗口闸门，禁止 widget-*/quick-note 调用。
#[tauri::command]
pub async fn read_text_file(window: tauri::Window, path: String) -> CommandResult<String> {
    crate::require_settings_window(&window)?;
    blocking_msg(move || -> Result<String, String> {
        let p = std::path::Path::new(&path);
        if !p.is_file() {
            return Err(format!("不是有效文件: {path}"));
        }
        let ext = p
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .unwrap_or_default();
        if !matches!(ext.as_str(), "json" | "txt" | "csv") {
            return Err("只支持读取 json/txt/csv 文件".into());
        }
        let meta = fs::metadata(p).map_err(|e| format!("无法读取文件信息: {e}"))?;
        const MAX: u64 = 32 * 1024 * 1024;
        if meta.len() > MAX {
            return Err("文件过大（超过 32MB）".into());
        }
        fs::read_to_string(p).map_err(|e| format!("读取文件失败: {e}"))
    })
    .await
}

//
#[tauri::command]
pub async fn read_text_preview(
    window: tauri::Window,
    app: tauri::AppHandle,
    path: String,
    root: Option<String>,
    max_bytes: Option<u64>,
) -> CommandResult<String> {
    use std::io::Read;

    // P2-14：文件内容读取原语只给全功能 UI 档（snip / taskbar-net 不得预览）。
    crate::require_cap(&window, crate::Cap::Ui)?;
    // P2-09：与 `read_image_data_url` 同口径，`is_file()` 触盘前先拒 UNC。
    reject_unc_path(&path)?;
    let caller_label = window.label().to_string();
    blocking_msg(move || -> Result<String, String> {
        let p = std::path::Path::new(&path);
        if !p.is_file() {
            return Err(format!("不是有效文件: {path}"));
        }
        /* P2-13：作用域改由**服务端**持有——`root` 参数由同一不可信调用方给出，
        传 `C://` 就等于没有约束（`list_directory(backups)` +
        `read_text_preview(path, root="C://")` 可读备份/日志/设置镜像）。
        现在只认本窗口上一次 `list_directory` 记录的目录；`root` 参数保留仅为
        兼容旧前端（值被忽略）。没有列举过任何目录时回落桌面。 */
        let _ = root;
        let root = match listed_dir_for(&caller_label) {
            Some(dir) => dir,
            None => app
                .path()
                .desktop_dir()
                .map_err(|e| format!("无法获取桌面目录: {e}"))?,
        };
        if !path_within(&root, p) {
            return Err("预览路径超出当前目录范围".into());
        }
        // 受保护数据目录（设置库 / 备份 / 日志 / 操作记录）一律不给预览：
        // 即便用户真把它列举出来（比如误点到），也不让前 64KB 明文外流。
        // C11：判定收到 `path_policy::is_protected_data`（真实路径比较）。
        if crate::path_policy::is_protected_data(p) {
            return Err("该目录属于受保护的数据目录，不提供预览".into());
        }
        let ext = p
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .unwrap_or_default();
        if !matches!(
            ext.as_str(),
            "txt"
                | "md"
                | "json"
                | "csv"
                | "log"
                | "xml"
                | "html"
                | "htm"
                | "css"
                | "js"
                | "ts"
                | "tsx"
                | "jsx"
                | "py"
                | "rs"
                | "go"
                | "java"
                | "ini"
                | "yml"
                | "yaml"
                | "toml"
        ) {
            return Err("不支持的预览类型".into());
        }
        // 预览只读头部，大文件不整读——这正是预览的意义。
        let max = max_bytes.unwrap_or(2048).min(64 * 1024) as usize;
        let mut file = fs::File::open(p).map_err(|e| format!("无法读取文件: {e}"))?;
        let mut buf = vec![0u8; max];
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("读取文件失败: {e}"))?;
        buf.truncate(n);
        Ok(String::from_utf8_lossy(&buf).into_owned())
    })
    .await
}

/// Lists the given directory, or the user's Desktop when `path` is `None`.
/// Async + spawn_blocking: directory scans must never run on the main thread
/// (a sync command would freeze every webview window).
///
/// `show_hidden` opts in to dot-prefixed entries (W-074 隐藏文件开关接通到
/// 后端；此前 Rust 侧无条件过滤，前端的开关形同虚设)。
#[tauri::command]
pub async fn list_directory(
    window: tauri::Window,
    app: tauri::AppHandle,
    path: Option<String>,
    show_hidden: Option<bool>,
) -> CommandResult<DirectoryListing> {
    // S1（审计）+ P2-14：任意目录列举能力与 open_path 同级，同走 Cap::Ui。
    crate::require_cap(&window, crate::Cap::Ui)?;
    let show_hidden = show_hidden.unwrap_or(false);
    // P2-09：枚举 UNC 共享会让 Windows 立刻发起 SMB 认证（外泄 NetNTLMv2），
    // 且会把对端的目录内容真列出来——在 `is_dir()` 触盘之前拒绝。
    if let Some(p) = &path {
        reject_unc_path(p)?;
    }
    // P2-13：记下本窗口「最后列举的目录」，作为 read_text_preview 的服务端作用域。
    let caller_label = window.label().to_string();
    blocking_msg(move || -> Result<DirectoryListing, String> {
        let dir = match path {
            Some(p) => std::path::PathBuf::from(p),
            None => app
                .path()
                .desktop_dir()
                .map_err(|e| format!("无法获取桌面目录: {e}"))?,
        };

        if !dir.is_dir() {
            return Err(format!("不是有效目录: {}", dir.display()));
        }
        // R3-12：应用自身数据目录（backups / operations / 设置镜像）不在文件
        // 面板的浏览范围内——列举一次就拿到备份与撤销栈的文件名与大小，
        // 与「删/写围栏」保护的正是同一批东西。按真实路径判（junction 也挡）。
        // C11：判定收到 `path_policy::is_protected_data`（按真实路径比较，
        // 与删/写围栏同一份受保护根与归一逻辑）。
        if crate::path_policy::is_protected_data(&dir) {
            log::warn!("audit: list_directory DENIED dir={dir:?} (protected data dir)");
            return Err("该目录受保护，不在浏览范围内".into());
        }
        // canonicalize 后记录：预览路径比对两侧都用真实路径，junction/相对段不会错位。
        let real_dir = std::fs::canonicalize(&dir).unwrap_or_else(|_| dir.clone());
        remember_listed_dir(&caller_label, &real_dir);

        // P3（上限 + 系统隐藏属性）：巨型目录全量推给前端会拖垮序列化与渲染；
        // Windows 的系统隐藏文件（desktop.ini / NTUSER.DAT / 用户标记隐藏）不
        // 以 `.` 开头，dot 前缀过滤漏掉它们——补 FILE_ATTRIBUTE_HIDDEN 判定。
        //
        // 截断次序（P3）：此前按枚举顺序直接截 2000 再排序——哪 2000 条存活
        // 取决于目录枚举序（NTFS 恰好近似字母序，exFAT/U 盘/网络共享是任意
        // 序），截断可能把目录条目整批切掉、留下“看起来完整”的列表。改为
        // 先收集到 SCAN 上限、排序后再截 MAX：≤SCAN 的目录截断结果与枚举
        // 顺序无关；stat 数仍受 SCAN 约束（更大的目录退回近似有序截断）。
        const MAX_ENTRIES: usize = 2000;
        const SCAN_CAP: usize = 20_000;
        let mut entries = Vec::new();
        let mut truncated = false;
        let read = fs::read_dir(&dir).map_err(|e| format!("无法读取目录: {e}"))?;
        for entry in read.flatten() {
            if entries.len() >= SCAN_CAP {
                truncated = true;
                break;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let meta = entry.metadata().ok();
            if !show_hidden {
                // Skip hidden/system files (leading dot or Windows hidden attribute).
                if name.starts_with('.') {
                    continue;
                }
                #[cfg(windows)]
                {
                    use std::os::windows::fs::MetadataExt;
                    if meta
                        .as_ref()
                        .map(|m| m.file_attributes() & 0x2 != 0) // FILE_ATTRIBUTE_HIDDEN
                        .unwrap_or(false)
                    {
                        continue;
                    }
                }
            }
            let is_dir = meta.as_ref().map(|m| m.is_dir()).unwrap_or(false);
            let size = if is_dir {
                None
            } else {
                meta.as_ref().map(|m| m.len())
            };
            let modified = fmt_modified(meta.as_ref().and_then(|m| m.modified().ok()));
            entries.push(FileEntry {
                name,
                path: entry.path().to_string_lossy().into_owned(),
                is_dir,
                size,
                modified,
            });
        }
        // Directories first, then files; each group sorted by name.
        // P3（排序 key 预计算）：to_lowercase 每次比较分配两个 String，2 万条
        // 目录的 O(n log n) 次比较放大成可观的分配压力——sort_by_cached_key
        // 每元素只算一次。
        entries.sort_by_cached_key(|e| (!e.is_dir, e.name.to_lowercase()));
        // 排序在截断之前（见上面的截断次序注释）：确定性存活集。
        if entries.len() > MAX_ENTRIES {
            entries.truncate(MAX_ENTRIES);
            truncated = true;
        }
        if truncated {
            log::debug!(
                "list_directory: 目录 {} 条目超过 {MAX_ENTRIES}，已截断",
                dir.display()
            );
        }

        Ok(DirectoryListing { entries, truncated })
    })
    .await
}
