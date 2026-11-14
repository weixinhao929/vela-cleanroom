//! 应用图标提取与磁盘缓存：`get_app_icon`、缓存键/失效/逐出、mtime 探测。

use crate::command_result::{blocking_msg, CommandResult};

use super::common::reject_unc_path;

//
#[tauri::command]
pub async fn get_app_icon(
    window: tauri::Window,
    app: tauri::AppHandle,
    path: String,
) -> CommandResult<Option<String>> {
    // R3：图标提取按任意路径触碰 Shell（.exe/.lnk 都会真去读文件）——与
    // `list_apps` 同档，布尔档 → `Cap::Ui`。
    crate::require_cap(&window, crate::Cap::Ui)?;
    blocking_msg(move || Ok::<_, String>(icon_cached(&app, &path))).await
}

/** 图标缓存条目上限（按文件数；超限按 mtime 逐最旧清理）。 */
const ICON_CACHE_CAP: usize = 1024;

//
fn icon_cached(app: &tauri::AppHandle, path: &str) -> Option<String> {
    let dir = crate::vela_data_dir(app).ok().map(|d| d.join("icon-cache"));
    let Some(dir) = dir else {
        return extract_icon_base64(path);
    };
    if std::fs::create_dir_all(&dir).is_err() {
        return extract_icon_base64(path);
    }
    let file = dir.join(format!("{:016x}.b64", icon_cache_key(path)));
    if let Ok(hit) = std::fs::read_to_string(&file) {
        if !hit.is_empty() {
            return Some(hit);
        }
    }
    let b64 = extract_icon_base64(path)?;
    if crate::storage_util::write_text_atomic(&file, &b64).is_ok() {
        prune_icon_cache(&dir, ICON_CACHE_CAP);
    }
    Some(b64)
}

//
const ICON_CACHE_VERSION: u32 = 2;

/// 缓存键：版本前缀 + 路径归一的 FNV-64——小写 + 正斜杠统一反斜杠
/// （Windows 两种分隔符混用、大小写不敏感，同一文件只占一个缓存槽）。
fn icon_cache_key(path: &str) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    let normed = format!(
        "icon-cache-v{}\u{1}{}",
        ICON_CACHE_VERSION,
        path.to_lowercase().replace('/', "\\")
    );
    for b in normed.bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

//
pub fn invalidate_icon_cache(app: &tauri::AppHandle, path: &str) {
    let Some(dir) = crate::vela_data_dir(app).ok().map(|d| d.join("icon-cache")) else {
        return;
    };
    let _ = std::fs::remove_file(dir.join(format!("{:016x}.b64", icon_cache_key(path))));
}

/// 单路径修改时间（epoch 秒；不存在/不可读/时间早于纪元 = 0）。可测纯逻辑。
fn mtime_secs(path: &str) -> u64 {
    // P2-09：`metadata()` 一个 UNC 路径会触发 SMB 认证并外泄 NetNTLMv2——快捷
    // 方式目录每 60s 自动复检一次，一条 `\\attacker\share\x` 就能周期性外泄。
    // 这类条目按「不存在」处理（0），不影响同批其它路径的排序。
    if reject_unc_path(path).is_err() {
        return 0;
    }
    std::fs::metadata(path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

//
#[tauri::command]
pub async fn paths_mtimes(window: tauri::Window, paths: Vec<String>) -> CommandResult<Vec<u64>> {
    // R3：任意路径 stat（触盘探测）→ `Cap::Ui`。
    crate::require_cap(&window, crate::Cap::Ui)?;
    const MAX_PATHS: usize = 512;
    // P2-09：UNC 条目在 `mtime_secs` 内逐条拦下（返回 0，不触盘），见该函数。
    blocking_msg(move || -> Result<Vec<u64>, String> {
        Ok(paths
            .iter()
            .take(MAX_PATHS)
            .map(|p| mtime_secs(p))
            .chain(std::iter::repeat_n(
                0,
                paths.len().saturating_sub(MAX_PATHS),
            ))
            .collect())
    })
    .await
}

/// 超上限按修改时间逐最旧删除（读 1k 条目目录的代价远小于一次图标提取）。
fn prune_icon_cache(dir: &std::path::Path, cap: usize) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<(std::path::PathBuf, std::time::SystemTime)> = entries
        .flatten()
        .filter_map(|e| {
            let m = e.metadata().ok()?;
            if !m.is_file() {
                return None;
            }
            let t = m.modified().ok()?;
            Some((e.path(), t))
        })
        .collect();
    if files.len() <= cap {
        return;
    }
    // mtime 为主键、路径名为 tiebreaker（文件系统时间粒度粗时保证确定性）。
    files.sort_by_key(|(p, t)| (*t, p.to_string_lossy().to_string()));
    let excess = files.len() - cap;
    for (p, _) in files.into_iter().take(excess) {
        let _ = std::fs::remove_file(p);
    }
}

#[cfg(windows)]
fn extract_icon_base64(path: &str) -> Option<String> {
    // P3-61：SHGetFileInfo 会触盘（UNC → SMB 认证），先拒网络/设备路径。
    if reject_unc_path(path).is_err() {
        return None;
    }
    use windows::core::PCWSTR;
    use windows::Win32::Graphics::Gdi::DeleteObject;
    use windows::Win32::Storage::FileSystem::FILE_FLAGS_AND_ATTRIBUTES;
    use windows::Win32::UI::Shell::{SHGetFileInfoW, SHFILEINFOW, SHGFI_ICON, SHGFI_LARGEICON};
    use windows::Win32::UI::WindowsAndMessaging::{DestroyIcon, GetIconInfo, ICONINFO};

    let wide: Vec<u16> = path.encode_utf16().chain(std::iter::once(0)).collect();
    let mut sfi: SHFILEINFOW = unsafe { std::mem::zeroed() };
    let ret = unsafe {
        SHGetFileInfoW(
            PCWSTR(wide.as_ptr()),
            FILE_FLAGS_AND_ATTRIBUTES(0),
            Some(&mut sfi),
            std::mem::size_of::<SHFILEINFOW>() as u32,
            SHGFI_ICON | SHGFI_LARGEICON,
        )
    };
    if ret == 0 || sfi.hIcon.0.is_null() {
        return None;
    }
    let hicon = sfi.hIcon;

    let mut ii: ICONINFO = unsafe { std::mem::zeroed() };
    if unsafe { GetIconInfo(hicon, &mut ii) }.is_err() {
        unsafe {
            let _ = DestroyIcon(hicon);
        };
        return None;
    }
    let hbm = ii.hbmColor;
    if hbm.0.is_null() {
        unsafe {
            let _ = DeleteObject(ii.hbmMask.into());
            let _ = DestroyIcon(hicon);
        };
        return None;
    }

    /* 统一的 GDI 抓图 / BGRA→RGBA / alpha 全 0 修复在 image_util；这里只负责
    HICON 与 mask/color 位图的生命周期。 */
    let result = crate::image_util::hbitmap_to_png_base64(hbm);
    unsafe {
        let _ = DeleteObject(ii.hbmMask.into());
        let _ = DeleteObject(hbm.into());
        let _ = DestroyIcon(hicon);
    };
    result
}

#[cfg(not(windows))]
fn extract_icon_base64(_path: &str) -> Option<String> {
    None
}

#[cfg(test)]
mod icon_cache_tests {
    use super::*;
    use std::fs;

    #[test]
    fn cache_key_normalizes_case_and_distinguishes_paths() {
        assert_eq!(icon_cache_key("C:\\A\\B.PDF"), icon_cache_key("c:/a/b.pdf"));
        assert_ne!(
            icon_cache_key("C:\\a\\x.pdf"),
            icon_cache_key("C:\\b\\x.pdf")
        );
    }

    #[test]
    fn mtime_secs_missing_is_zero_and_file_is_positive() {
        assert_eq!(mtime_secs("C:/vela-definitely-not-exist.bin"), 0);
        let p = std::env::temp_dir().join(format!("vela-mtime-test-{}", std::process::id()));
        std::fs::write(&p, b"x").unwrap();
        assert!(mtime_secs(&p.to_string_lossy()) > 0);
        let _ = std::fs::remove_file(&p);
    }

    #[test]
    fn prune_enforces_cap() {
        let dir = std::env::temp_dir().join(format!("vela-icon-cache-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        for i in 0..5 {
            fs::write(dir.join(format!("{i}.b64")), "x").unwrap();
        }
        // 5 个文件、容量 3 → 恰好剩 3 个（mtime 同刻时按路径名确定性淘汰）。
        prune_icon_cache(&dir, 3);
        let left = fs::read_dir(&dir).unwrap().flatten().count();
        assert_eq!(left, 3);
        // 未超限时不动。
        prune_icon_cache(&dir, 3);
        assert_eq!(fs::read_dir(&dir).unwrap().flatten().count(), 3);
        let _ = fs::remove_dir_all(&dir);
    }
}
