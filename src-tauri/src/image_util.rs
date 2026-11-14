//! 图像原语（P2-8）：HBITMAP → RGBA → PNG/base64、dataURL 编解码。
//!
//! 合并 `files.rs::extract_icon_base64` 与 `appdock/icon.rs::hbitmap_to_base64`
//! 两份 GDI/DIB/PNG 代码，并**统一 alpha 修复**：GDI 32bpp 位图常见 alpha 全 0
//! （不少 shell 图标源如此），全 0 时按不透明处理，避免图标整块透明。
//!
//! GDI 句柄释放（DeleteDC / DeleteObject）全部在 helper 内完成；调用方只负责
//! 自己的 HICON / HBITMAP 生命周期。

/// HBITMAP → RGBA（top-down，BGRA→RGBA，alpha 全 0 修复）。
#[cfg(windows)]
pub(crate) fn hbitmap_to_rgba(
    hbmp: windows::Win32::Graphics::Gdi::HBITMAP,
) -> Option<image::RgbaImage> {
    use std::mem::size_of;
    use windows::Win32::Graphics::Gdi::{
        CreateCompatibleDC, DeleteDC, GetDIBits, GetObjectW, BITMAP, BITMAPINFO, BITMAPINFOHEADER,
        BI_RGB, DIB_RGB_COLORS,
    };

    let mut bmp: BITMAP = unsafe { std::mem::zeroed() };
    let got = unsafe {
        GetObjectW(
            hbmp.into(),
            size_of::<BITMAP>() as i32,
            Some(&mut bmp as *mut _ as *mut _),
        )
    };
    if got == 0 || bmp.bmWidth <= 0 || bmp.bmHeight <= 0 {
        return None;
    }
    let w = bmp.bmWidth;
    let h = bmp.bmHeight;

    let dc = unsafe { CreateCompatibleDC(None) };
    if dc.0.is_null() {
        return None;
    }

    let mut bi: BITMAPINFO = unsafe { std::mem::zeroed() };
    bi.bmiHeader.biSize = size_of::<BITMAPINFOHEADER>() as u32;
    bi.bmiHeader.biWidth = w;
    bi.bmiHeader.biHeight = -h; // top-down
    bi.bmiHeader.biPlanes = 1;
    bi.bmiHeader.biBitCount = 32;
    bi.bmiHeader.biCompression = BI_RGB.0;

    let size = w as usize * 4 * h as usize;
    let mut buf: Vec<u8> = vec![0u8; size];
    let lines = unsafe {
        GetDIBits(
            dc,
            hbmp,
            0,
            h as u32,
            Some(buf.as_mut_ptr() as *mut _),
            &mut bi,
            DIB_RGB_COLORS,
        )
    };
    unsafe {
        let _ = DeleteDC(dc);
    };
    if lines == 0 {
        return None;
    }

    let any_alpha = buf.chunks_exact(4).any(|chunk| chunk[3] != 0);
    let mut rgba = Vec::with_capacity(size);
    for chunk in buf.chunks_exact(4) {
        rgba.push(chunk[2]);
        rgba.push(chunk[1]);
        rgba.push(chunk[0]);
        rgba.push(if any_alpha { chunk[3] } else { 0xff });
    }
    image::RgbaImage::from_raw(w as u32, h as u32, rgba)
}

/// RGBA → PNG 字节 → base64（裸串，不含 dataURL 前缀）。
pub(crate) fn rgba_to_png_base64(img: &image::RgbaImage) -> Option<String> {
    use base64::Engine as _;
    use image::ImageEncoder;
    let mut png: Vec<u8> = Vec::new();
    let encoder = image::codecs::png::PngEncoder::new(&mut png);
    encoder
        .write_image(
            img.as_raw(),
            img.width(),
            img.height(),
            image::ExtendedColorType::Rgba8,
        )
        .ok()?;
    Some(base64::engine::general_purpose::STANDARD.encode(&png))
}

/// HBITMAP → PNG base64 的便捷入口（alpha 修复已包含）。
#[cfg(windows)]
pub(crate) fn hbitmap_to_png_base64(
    hbmp: windows::Win32::Graphics::Gdi::HBITMAP,
) -> Option<String> {
    let img = hbitmap_to_rgba(hbmp)?;
    rgba_to_png_base64(&img)
}

/// 裸 base64 → `data:image/png;base64,…`（已是 data: 的原样透传）。
pub(crate) fn png_base64_to_data_url(b64: &str) -> String {
    if b64.starts_with("data:") {
        b64.to_string()
    } else {
        format!("data:image/png;base64,{b64}")
    }
}

/// PNG dataURL → 字节（上限 50MB base64，与剪贴板写入的历史闸门一致）。
pub(crate) fn decode_png_data_url(data_url: &str) -> Option<Vec<u8>> {
    use base64::Engine as _;
    let b64 = data_url.split_once(',').map(|(_, b)| b.trim())?;
    if b64.len() > 50 * 1024 * 1024 {
        return None;
    }
    base64::engine::general_purpose::STANDARD.decode(b64).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rgba_png_base64_roundtrips_through_data_url() {
        let img = image::RgbaImage::from_pixel(2, 2, image::Rgba([10, 20, 30, 40]));
        let b64 = rgba_to_png_base64(&img).expect("encode");
        assert!(!b64.starts_with("data:"));
        let data_url = png_base64_to_data_url(&b64);
        assert!(data_url.starts_with("data:image/png;base64,"));
        // 已是 dataURL 时原样透传（避免二次加前缀）。
        assert_eq!(png_base64_to_data_url(&data_url), data_url);
        let bytes = decode_png_data_url(&data_url).expect("decode");
        assert_eq!(&bytes[..8], b"\x89PNG\r\n\x1a\n");
    }

    #[test]
    fn decode_png_data_url_rejects_malformed_input() {
        assert!(decode_png_data_url("no-comma").is_none());
        assert!(decode_png_data_url("data:image/png;base64,!!!not-base64!!!").is_none());
    }

    #[cfg(windows)]
    #[test]
    fn hbitmap_with_zero_alpha_is_treated_as_opaque() {
        use windows::Win32::Graphics::Gdi::{
            CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, BITMAPINFO,
            BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HGDIOBJ,
        };

        let dc = unsafe { CreateCompatibleDC(None) };
        assert!(!dc.0.is_null(), "CreateCompatibleDC failed");
        let bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: 2,
                biHeight: -2,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut bits: *mut std::ffi::c_void = std::ptr::null_mut();
        let hbmp = unsafe { CreateDIBSection(Some(dc), &bmi, DIB_RGB_COLORS, &mut bits, None, 0) }
            .expect("CreateDIBSection failed");
        assert!(!bits.is_null());
        // BGRA 红色 + alpha 全 0：Shell 图标源的典型坏 alpha。
        unsafe {
            let px = std::slice::from_raw_parts_mut(bits as *mut u8, 2 * 2 * 4);
            for chunk in px.chunks_exact_mut(4) {
                chunk[0] = 0;
                chunk[1] = 0;
                chunk[2] = 255;
                chunk[3] = 0;
            }
        }

        let img = hbitmap_to_rgba(hbmp).expect("hbitmap_to_rgba failed");
        unsafe {
            let _ = DeleteObject(HGDIOBJ(hbmp.0));
            let _ = DeleteDC(dc);
        }
        assert_eq!(img.dimensions(), (2, 2));
        assert_eq!(
            img.get_pixel(0, 0).0,
            [255, 0, 0, 255],
            "alpha 全 0 应按不透明修复"
        );
    }
}
