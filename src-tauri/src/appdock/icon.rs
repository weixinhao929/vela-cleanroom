//! 应用栏图标：`IShellItemImageFactory` 高清提取（128/256px），
//! 磁盘缓存与 `files.rs` 的 icon-cache 同目录但**键不同**（`-appdock-` 后缀），
//! 因此不会与快捷方式图标的 `ICON_CACHE_VERSION` 互相失效。

use crate::command_result::CommandResult;
/* 只有 Windows 变体真正跑阻塞提取（非 Windows 直接 `Ok(None)`），单独门控
以免非 Windows 构建把该导入判成未使用。 */
#[cfg(windows)]
use crate::command_result::blocking_msg;

/// 单边上限：超过 256 的请求按 256 提取（Dock 最大档 64 逻辑像素，200% DPI 也只到 128）。
const MAX_SIDE: u32 = 256;

fn fnv1a(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in bytes {
        h ^= u64::from(*b);
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h
}

/// 缓存命中直接返回 base64 PNG；未命中提取后落盘（失败不写空文件）。
pub fn icon_cached(app: &tauri::AppHandle, path: &str, size: u32) -> Option<String> {
    /* P3-16：判据改走模块级 `is_network_or_device_path`——此前只认 `\\` 前缀，
    `//server/share`（正斜杠 UNC）与 `\\?\` / `\\.\` 设备命名空间可绕过，一次
    拖入就能让 `SHCreateItemFromParsingName` 卡在 SMB/设备解析上，把
    spawn_blocking 并发池占满（图标全不出现，启动台跟着卡住）。 */
    if super::is_network_or_device_path(path) {
        return None;
    }
    let size = size.clamp(16, MAX_SIDE);
    let dir = crate::vela_data_dir(app).ok().map(|d| d.join("icon-cache"));
    let Some(dir) = dir else {
        return extract_base64(path, size);
    };
    if std::fs::create_dir_all(&dir).is_err() {
        return extract_base64(path, size);
    }
    /* `v2`：alpha 全 0 的修复上线后，旧缓存里存的是“全透明 PNG”——长度与
    base64 合法性都正常，光靠内容校验拦不住，只能换键让它们自然失效。
    旧文件留在目录里不读（体积几 KB/条，下次清缓存一并消失）。 */
    let file = dir.join(format!(
        "{:016x}-appdock-v2-{:03}.b64",
        fnv1a(path.as_bytes()),
        size
    ));
    if let Ok(hit) = std::fs::read_to_string(&file) {
        /* 基本合法性校验：只认完整的 base64 串（长度是 4 的倍数、无空白）。
        历史坏文件（空文件 / 半截写）如果继续被当命中返回，即使提取逻辑修好，
        用户看到的仍是一张永远不显示的图标。
        阈值取 64：最小档 16px 的单色 PNG 压缩后只有百余字节，按 256 卡会把
        「小尺寸 + 纯色图标」当坏文件，变成每次启动都重新提取一遍。 */
        let hit = hit.trim();
        if hit.len() >= 64 && hit.len() % 4 == 0 && !hit.contains(char::is_whitespace) {
            return Some(hit.to_string());
        }
    }
    let b64 = extract_base64(path, size)?;
    let _ = std::fs::write(&file, &b64);
    Some(b64)
}

#[cfg(not(windows))]
fn extract_base64(_path: &str, _size: u32) -> Option<String> {
    None
}

#[cfg(windows)]
fn extract_base64(path: &str, size: u32) -> Option<String> {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::SIZE;
    use windows::Win32::Graphics::Gdi::DeleteObject;
    use windows::Win32::UI::Shell::{
        IShellItemImageFactory, SHCreateItemFromParsingName, SIIGBF_BIGGERSIZEOK, SIIGBF_ICONONLY,
    };

    // spawn_blocking 线程里跑：IShellItemImageFactory 是 COM 对象，先按 STA 初始化。
    let _com = match crate::win_com::enter(crate::win_com::Apartment::Sta) {
        Some(g) => g,
        None => {
            log::warn!("appdock_icon: COM 初始化失败，跳过提取");
            return None;
        }
    };

    let wide: Vec<u16> = path.encode_utf16().chain(std::iter::once(0)).collect();
    let factory: IShellItemImageFactory =
        unsafe { SHCreateItemFromParsingName(PCWSTR(wide.as_ptr()), None) }.ok()?;
    let hbmp = unsafe {
        factory.GetImage(
            SIZE {
                cx: size as i32,
                cy: size as i32,
            },
            SIIGBF_ICONONLY | SIIGBF_BIGGERSIZEOK,
        )
    }
    .ok()?;

    let result = hbitmap_to_base64(hbmp, size);

    unsafe {
        let _ = DeleteObject(hbmp.into());
    }
    result
}

/// HBITMAP → PNG base64（实现收敛到 `image_util`，alpha 修复统一）。
#[cfg(windows)]
fn hbitmap_to_base64(hbmp: windows::Win32::Graphics::Gdi::HBITMAP, _want: u32) -> Option<String> {
    crate::image_util::hbitmap_to_png_base64(hbmp)
}

#[cfg(windows)]
#[tauri::command]
pub async fn appdock_icon(
    window: tauri::Window,
    app: tauri::AppHandle,
    path: String,
    size: u32,
) -> CommandResult<Option<String>> {
    crate::require_cap(&window, crate::Cap::Ui)?;
    if path.is_empty() || path.len() > 1024 {
        return Ok(None);
    }
    /* 阻塞段走命令结果面的单点入口：`icon_cached` 里的 COM 提取 + 磁盘缓存
    都是阻塞 IO，JoinError 由 [`blocking_msg`] 统一翻译（线上仍是裸串）。
    取不到图标是**正常结果**（`None`），不是错误——调用方据此画占位。 */
    blocking_msg(move || Ok::<_, String>(icon_cached(&app, &path, size))).await
}

#[cfg(not(windows))]
#[tauri::command]
pub async fn appdock_icon(
    window: tauri::Window,
    _app: tauri::AppHandle,
    _path: String,
    _size: u32,
) -> CommandResult<Option<String>> {
    crate::require_cap(&window, crate::Cap::Ui)?;
    Ok(None)
}
