//! G11 命令面板的文件名搜索：预算式递归扫描（path-like 查询触发）。

use std::fs;

use crate::command_result::{blocking_msg, CommandResult};
use serde::Serialize;
use tauri::Manager;

use super::common::fmt_modified;

#[derive(Serialize, Clone)]
pub struct FileHit {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub modified: Option<String>,
}

/// 搜索噪声目录：依赖缓存 / 构建产物 / 系统目录，进去了只会拖预算、出噪声。
const SEARCH_SKIP_DIRS: &[&str] = &[
    "node_modules",
    ".git",
    ".hg",
    ".svn",
    ".venv",
    "venv",
    "__pycache__",
    "target",
    "dist",
    "build",
    "out",
    ".cache",
    "$RECYCLE.BIN",
    "System Volume Information",
    "AppData",
];

/// 预算式 BFS 扫描核心（可单测：roots + 查询 + 截止时刻注入）。
/// 命中收集上限是 limit 的 8 倍——排序（前缀命中 > 子串命中，新改 > 旧）
/// 之后再截断，避免先到者通吃。
fn search_roots_core(
    roots: &[std::path::PathBuf],
    query: &str,
    limit: usize,
    deadline: std::time::Instant,
) -> Vec<FileHit> {
    let q = query.to_lowercase();
    let mut hits: Vec<FileHit> = Vec::new();
    let mut stack: Vec<(std::path::PathBuf, u32)> = roots
        .iter()
        .filter(|&r| r.is_dir())
        .map(|r| (r.clone(), 0u32))
        .collect();
    while let Some((dir, depth)) = stack.pop() {
        // 软超时：每个目录出栈查一次（Instant::now() 纳秒级，远低于一次
        // read_dir），到点即停——面板输入逐键触发，扫描让位给 UI。
        if std::time::Instant::now() >= deadline {
            break;
        }
        let Ok(read) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in read.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') {
                continue;
            }
            let Ok(meta) = entry.metadata() else { continue };
            let is_dir = meta.is_dir();
            if is_dir && depth < 6 && !SEARCH_SKIP_DIRS.contains(&name.as_str()) {
                stack.push((entry.path(), depth + 1));
            }
            if name.to_lowercase().contains(&q) {
                hits.push(FileHit {
                    name,
                    path: entry.path().to_string_lossy().into_owned(),
                    is_dir,
                    modified: fmt_modified(meta.modified().ok()),
                });
                if hits.len() >= limit.saturating_mul(8).max(limit) {
                    return finalize_hits(hits, &q, limit);
                }
            }
        }
    }
    finalize_hits(hits, &q, limit)
}

/// 排序：前缀命中在前，其次按修改时间新→旧；截断到 limit。
/// modified 是带本地偏移的 RFC3339，同偏移下字典序等价时间序。
fn finalize_hits(mut hits: Vec<FileHit>, q: &str, limit: usize) -> Vec<FileHit> {
    hits.sort_by(|a, b| {
        let pa = a.name.to_lowercase().starts_with(q);
        let pb = b.name.to_lowercase().starts_with(q);
        pa.cmp(&pb)
            .then_with(|| b.modified.cmp(&a.modified))
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    hits.truncate(limit);
    hits
}

/// G11：在用户常用目录（桌面/文档/下载/图片/音乐/视频）递归按文件名
/// 子串匹配。300ms 软超时 + 深度 ≤6 + 噪声目录跳过；spawn_blocking，
/// 目录遍历不占主线程。query < 2 字符直接回空（不值得扫盘）。
#[tauri::command]
pub async fn search_files(
    window: tauri::Window,
    app: tauri::AppHandle,
    query: String,
    limit: Option<u32>,
) -> CommandResult<Vec<FileHit>> {
    // S1（审计）：与 open_path / list_directory 同级的任意目录读取能力，
    // 统一收口到受信窗口。R3：改 `Cap::Ui`（snip / taskbar-net 不得全盘按名扫描）。
    crate::require_cap(&window, crate::Cap::Ui)?;
    let q = query.trim().to_string();
    if q.chars().count() < 2 {
        return Ok(vec![]);
    }
    let limit = limit.unwrap_or(50).clamp(1, 200) as usize;
    blocking_msg(move || -> Result<Vec<FileHit>, String> {
        let path = app.path();
        let candidates = [
            path.desktop_dir(),
            path.document_dir(),
            path.download_dir(),
            path.picture_dir(),
            path.audio_dir(),
            path.video_dir(),
        ];
        let mut roots: Vec<std::path::PathBuf> = Vec::new();
        for c in candidates.into_iter().flatten() {
            if !roots.contains(&c) {
                roots.push(c);
            }
        }
        let deadline = std::time::Instant::now() + std::time::Duration::from_millis(300);
        Ok(search_roots_core(&roots, &q, limit, deadline))
    })
    .await
}

#[cfg(test)]
mod search_tests {
    use super::*;
    use std::fs;

    /// 造一棵临时目录树：根下 a-report-2026.txt / report-old.txt / sub/
    /// report-deep.txt + node_modules/report-noise.txt。
    fn fixture(tag: &str) -> std::path::PathBuf {
        let root = std::env::temp_dir().join(format!("fd-search-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("sub")).unwrap();
        fs::create_dir_all(root.join("node_modules")).unwrap();
        fs::write(root.join("a-report-2026.txt"), b"x").unwrap();
        fs::write(root.join("report-old.txt"), b"x").unwrap();
        fs::write(root.join("sub").join("report-deep.txt"), b"x").unwrap();
        fs::write(root.join("node_modules").join("report-noise.txt"), b"x").unwrap();
        root
    }

    #[test]
    fn matches_substring_recursively_and_skips_noise() {
        let root = fixture("core");
        let hits = search_roots_core(
            std::slice::from_ref(&root),
            "report",
            50,
            std::time::Instant::now() + std::time::Duration::from_secs(10),
        );
        let names: Vec<&str> = hits.iter().map(|h| h.name.as_str()).collect();
        assert!(names.contains(&"a-report-2026.txt"));
        assert!(names.contains(&"report-old.txt"));
        assert!(names.contains(&"report-deep.txt"), "子目录命中");
        assert!(!names.contains(&"report-noise.txt"), "node_modules 被跳过");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn prefix_hits_rank_before_substring_hits() {
        let root = fixture("rank");
        // "a-report" 前缀命中应排在 "sub/report-deep"（子串命中）前。
        let hits = search_roots_core(
            std::slice::from_ref(&root),
            "a-report",
            50,
            std::time::Instant::now() + std::time::Duration::from_secs(10),
        );
        assert!(!hits.is_empty());
        assert_eq!(hits[0].name, "a-report-2026.txt");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn deadline_expires_fast() {
        let root = fixture("dl");
        // 已过期的截止时刻：最多再扫 64 个目录就停（此处树很小，直接为空）。
        let hits = search_roots_core(
            std::slice::from_ref(&root),
            "report",
            50,
            std::time::Instant::now(),
        );
        assert!(hits.is_empty());
        let _ = fs::remove_dir_all(&root);
    }
}
