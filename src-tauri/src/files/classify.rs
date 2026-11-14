//! 快捷方式落盘的路径分类：`.url` / `.lnk` 解析与 `PathKind` 判定。

use crate::command_result::{blocking_msg, CommandResult};

use super::common::{has_url_scheme, reject_unc_path};

/// Classifies a dropped / picked path for the shortcuts widget: returns the
/// display label (file name without extension) and kind (`url` / `folder` /
/// `file`). The frontend stores both with the path, then extracts the real
/// icon via `get_app_icon`.
///
/// spawn_blocking：is_dir/existence 会 stat 磁盘（网络盘可挂起），同 open_path。
#[tauri::command]
pub async fn classify_path(
    window: tauri::Window,
    path: String,
) -> CommandResult<crate::models::PathKind> {
    // R3：分类会 stat / 解析 .lnk/.url（触盘 + COM），与 open_path 同级收口
    // 到 `Cap::Ui`（snip / taskbar-net 不再可达）。
    crate::require_cap(&window, crate::Cap::Ui)?;
    blocking_msg(move || classify_path_impl(&path)).await
}

fn classify_path_impl(path: &str) -> Result<crate::models::PathKind, String> {
    if has_url_scheme(path) {
        let label = path
            .split("://")
            .nth(1)
            .unwrap_or(path)
            .trim_start_matches("www.")
            .trim_matches('/')
            .to_string();
        return Ok(crate::models::PathKind {
            label,
            kind: "url".into(),
            path: None,
        });
    }
    // P3-61 口径：`exists()` / `.lnk` 解析都会触盘，UNC 先拒（路径可由用户
    // 或导入的布局配置给出，探测一下就外泄 NetNTLMv2）。
    reject_unc_path(path)?;
    let p = std::path::PathBuf::from(path);
    if !p.exists() {
        return Err(format!("路径不存在: {path}"));
    }
    // 盘符根目录（C:\）file_stem 为空，退回完整路径。
    let label = p
        .file_stem()
        .or_else(|| p.file_name())
        .map(|s| s.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| path.to_string());
    // 快捷方式解析成目标：入口存目标路径，桌面上的 .lnk 被删后仍可用；目标
    // 是文件夹时 kind 归位 folder（此前 .lnk 一律按 file 处理）。解析失败
    // （损坏/非标准链接）回退原路径按普通 file 处理。
    let ext = p
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase());
    if ext.as_deref() == Some("lnk") || ext.as_deref() == Some("url") {
        let target = if ext.as_deref() == Some("lnk") {
            resolve_lnk_target(path)
        } else {
            read_url_target(&p)
        };
        if let Some(target) = target {
            if has_url_scheme(&target) {
                return Ok(crate::models::PathKind {
                    label,
                    kind: "url".into(),
                    path: Some(target),
                });
            }
            let kind = if std::path::Path::new(&target).is_dir() {
                "folder"
            } else {
                "file"
            };
            return Ok(crate::models::PathKind {
                label,
                kind: kind.into(),
                path: Some(target),
            });
        }
    }
    let kind = if p.is_dir() { "folder" } else { "file" };
    Ok(crate::models::PathKind {
        label,
        kind: kind.into(),
        path: None,
    })
}

/// `.url`（Internet 快捷方式）的目标：读 INI 风格文本的 `URL=` 行。系统生成的
/// .url 常为 UTF-16 编码，按 BOM 分流解码。
fn read_url_target(p: &std::path::Path) -> Option<String> {
    // P3：改名成 .url 的大文件不再整读进内存（解码炸弹修复未覆盖此路径），
    // 64KB 上限远超任何正常 .url，超限按无法解析处理。
    const MAX_URL_BYTES: u64 = 64 * 1024;
    if std::fs::metadata(p).ok().map(|m| m.len()).unwrap_or(0) > MAX_URL_BYTES {
        return None;
    }
    let bytes = std::fs::read(p).ok()?;
    let text = if bytes.starts_with(&[0xFF, 0xFE]) {
        let wide: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        String::from_utf16_lossy(&wide)
    } else if bytes.starts_with(&[0xFE, 0xFF]) {
        let wide: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|c| u16::from_be_bytes([c[0], c[1]]))
            .collect();
        String::from_utf16_lossy(&wide)
    } else {
        String::from_utf8_lossy(&bytes).into_owned()
    };
    for line in text.lines() {
        let t = line.trim();
        if t.len() >= 4 && t.as_bytes()[..4].eq_ignore_ascii_case(b"url=") {
            let v = t[4..].trim();
            if !v.is_empty() {
                return Some(v.to_string());
            }
        }
    }
    None
}

/// 解析 `.lnk` 快捷方式的目标路径（IShellLinkW + IPersistFile，逐调用初始化
/// COM）。取 RAWPATH：目标本身不存在时也返回原始串——落库的是目标而非 .lnk，
/// 桌面快捷方式被删后入口仍可用。None = 非 .lnk / 解析失败（调用方回退）。
#[cfg(windows)]
fn resolve_lnk_target(path: &str) -> Option<String> {
    use windows::core::{Interface, PCWSTR};
    use windows::Win32::System::Com::{
        CoCreateInstance, IPersistFile, CLSCTX_INPROC_SERVER, STGM_READ,
    };
    use windows::Win32::UI::Shell::{IShellLinkW, ShellLink, SLGP_RAWPATH};

    if !path.to_ascii_lowercase().ends_with(".lnk") {
        return None;
    }
    let _com = match crate::win_com::enter(crate::win_com::Apartment::Sta) {
        Some(g) => g,
        None => {
            log::warn!("resolve_lnk: COM 初始化失败，跳过解析");
            return None;
        }
    };
    let wide: Vec<u16> = path.encode_utf16().chain(std::iter::once(0)).collect();
    unsafe {
        let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).ok()?;
        let persist: IPersistFile = link.cast().ok()?;
        persist.Load(PCWSTR(wide.as_ptr()), STGM_READ).ok()?;
        // P3：1024 wchar 缓冲对 \\?\ 长路径（可到 32k）静默截断成半条路径
        // 入库；扩到 32768 并在缓冲写满（无 NUL 终止）时按解析失败降级。
        let mut buf = [0u16; 32768];
        link.GetPath(&mut buf, std::ptr::null_mut(), SLGP_RAWPATH.0 as u32)
            .ok()?;
        let end = buf.iter().position(|c| *c == 0).unwrap_or(buf.len());
        if end == buf.len() {
            return None; // 缓冲写满：路径被截断，宁可不解析也不落半条
        }
        let target = String::from_utf16_lossy(&buf[..end]).trim().to_string();
        (!target.is_empty()).then_some(target)
    }
}

#[cfg(not(windows))]
fn resolve_lnk_target(path: &str) -> Option<String> {
    let _ = path;
    None
}

#[cfg(test)]
mod classify_tests {
    use super::*;
    use std::fs;

    fn tmp_dir(tag: &str) -> std::path::PathBuf {
        let d =
            std::env::temp_dir().join(format!("vela-classify-test-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).expect("创建临时目录");
        d
    }

    #[test]
    fn classifies_folder_and_plain_file() {
        let root = tmp_dir("kinds");
        let dir = root.join("相册");
        fs::create_dir_all(&dir).unwrap();
        let file = root.join("note.txt");
        fs::write(&file, "hi").unwrap();

        let r = classify_path_impl(dir.to_str().unwrap()).unwrap();
        assert_eq!(r.kind, "folder");
        assert_eq!(r.path, None);
        let r = classify_path_impl(file.to_str().unwrap()).unwrap();
        assert_eq!(r.kind, "file");
        assert_eq!(r.label, "note");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn reads_url_target_from_utf8_and_utf16_files() {
        let root = tmp_dir("url");
        // UTF-8 无 BOM
        let a = root.join("a.url");
        fs::write(
            &a,
            "[InternetShortcut]\r\nURL=https://example.com/x\r\nIconIndex=0\r\n",
        )
        .unwrap();
        assert_eq!(
            read_url_target(&a).as_deref(),
            Some("https://example.com/x")
        );
        // UTF-16LE BOM（系统生成形态），键名小写 url= 也能识别
        let b = root.join("b.url");
        let mut wide: Vec<u8> = vec![0xFF, 0xFE];
        for u in "[InternetShortcut]\r\nurl=https://案例.cn/".encode_utf16() {
            wide.extend_from_slice(&u.to_le_bytes());
        }
        fs::write(&b, &wide).unwrap();
        assert_eq!(read_url_target(&b).as_deref(), Some("https://案例.cn/"));
        // 无 URL 行 → None
        let c = root.join("c.url");
        fs::write(&c, "[InternetShortcut]\r\nIconIndex=0").unwrap();
        assert_eq!(read_url_target(&c), None);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn url_shortcut_file_resolves_to_url_kind() {
        let root = tmp_dir("urlfile");
        let f = root.join("站点.url");
        fs::write(&f, "[InternetShortcut]\r\nURL=https://example.com/").unwrap();
        let r = classify_path_impl(f.to_str().unwrap()).unwrap();
        assert_eq!(r.kind, "url");
        assert_eq!(r.path.as_deref(), Some("https://example.com/"));
        assert_eq!(r.label, "站点");
        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(windows)]
    #[test]
    fn non_lnk_input_short_circuits_resolution() {
        assert_eq!(resolve_lnk_target("C:/not-a-link.txt"), None);
    }
}
