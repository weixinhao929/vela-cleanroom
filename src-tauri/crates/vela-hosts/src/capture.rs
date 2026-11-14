//! capture-host 能力面：GDI 整屏抓取（M5.2 / ADR-0013）。
//!
//! 这段代码原来在主进程 `snip.rs` 里。下沉的理由是 ADR-0013 的「可挂起」一类：
//! `BitBlt` 走显示驱动与 DWM 合成路径，驱动异常时可以在内核里挂住；一旦挂在
//! 主进程，带走的就不只是一张截图，还有状态权威与全部窗口。
//!
//! 关键坑（沿用主进程时期的结论，都是踩过的）：
//! - DIB 的 alpha 通道必须统一刷 255，否则 PNG 解码器把整张图当全透明；
//! - `CAPTUREBLT` 必须带，否则截不到层叠窗口（Vela 的桌面层本身就是 layered）；
//! - 负 `biHeight` 走 top-down 行序，省一次垂直翻转；
//! - 失败分支必须显式释放 DC/DIB：进程 GDI 句柄上限 10000，泄漏会拖垮整个
//!   host 的绘制（现在至少只拖垮 host，但恢复后仍会立刻复发）。

use host_protocol::CaptureReport;
use std::path::Path;

/// GDI 可承受的边长上限（防畸形显示器上报溢出）。
pub const MAX_CAPTURE_EDGE: u32 = 16_384;

/// 抓取虚拟桌面物理坐标区域并编码成 PNG 落盘。帧不走管道（4K 一帧 24 MB，
/// 远超单帧上限），所以 host 自己写文件、只回元数据。
pub fn capture_to_png(
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    out_path: &str,
) -> Result<CaptureReport, String> {
    if width == 0 || height == 0 {
        return Err("抓屏区域为空".to_string());
    }
    if width > MAX_CAPTURE_EDGE || height > MAX_CAPTURE_EDGE {
        return Err(format!(
            "抓屏区域超过 GDI 上限: {width}×{height} > {MAX_CAPTURE_EDGE}"
        ));
    }
    let rgba = capture_region(x, y, width, height)?;
    let path = Path::new(out_path);
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)
            .map_err(|e| format!("创建截图目录失败（{}）: {e}", dir.display()))?;
    }
    let image = image::RgbaImage::from_raw(width, height, rgba)
        .ok_or_else(|| "抓屏缓冲尺寸与图像不匹配".to_string())?;
    image
        .save_with_format(path, image::ImageFormat::Png)
        .map_err(|e| format!("截图落盘失败（{}）: {e}", path.display()))?;
    let bytes = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    Ok(CaptureReport {
        width,
        height,
        bytes,
    })
}

/// BGRA（内存序 B,G,R,A）转 RGBA；alpha 统一 255（DIB 半透明陷阱）。
pub fn bgra_to_rgba(buf: &[u8], w: u32, h: u32) -> Vec<u8> {
    let mut out = vec![0u8; (w as usize) * (h as usize) * 4];
    for y in 0..h as usize {
        for x in 0..w as usize {
            let i = (y * w as usize + x) * 4;
            let o = i;
            out[o] = buf[i + 2];
            out[o + 1] = buf[i + 1];
            out[o + 2] = buf[i];
            out[o + 3] = 255;
        }
    }
    out
}

/// GDI 整屏抓取：物理坐标 (sx, sy) 起 w×h 区域 → RGBA 字节。
#[cfg(windows)]
fn capture_region(sx: i32, sy: i32, w: u32, h: u32) -> Result<Vec<u8>, String> {
    use windows::Win32::Graphics::Gdi::{
        BitBlt, CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GdiFlush, GetDC,
        ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, CAPTUREBLT, DIB_RGB_COLORS,
        HGDIOBJ, SRCCOPY,
    };

    // SAFETY: 全部句柄在本函数内成对创建/释放；DIB 像素缓冲的生命周期由
    // CreateDIBSection 保证到最后一次使用（拷贝发生在删除之前）。
    unsafe {
        let hdc_screen = GetDC(None);
        if hdc_screen.is_invalid() {
            return Err("获取屏幕 DC 失败".into());
        }
        let hdc_mem = CreateCompatibleDC(Some(hdc_screen));
        let bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w as i32,
                // 负高 = top-down 行序（省一次垂直翻转）。
                biHeight: -(h as i32),
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut bits: *mut std::ffi::c_void = std::ptr::null_mut();
        let hbmp = match CreateDIBSection(Some(hdc_mem), &bmi, DIB_RGB_COLORS, &mut bits, None, 0) {
            Ok(h) => h,
            Err(_) => {
                let _ = DeleteDC(hdc_mem);
                let _ = ReleaseDC(None, hdc_screen);
                return Err("创建 DIB 截面失败".into());
            }
        };
        if bits.is_null() {
            let _ = DeleteObject(HGDIOBJ(hbmp.0));
            let _ = DeleteDC(hdc_mem);
            let _ = ReleaseDC(None, hdc_screen);
            return Err("DIB 像素缓冲为空".into());
        }
        let old = SelectObject(hdc_mem, HGDIOBJ(hbmp.0));
        let blit = BitBlt(
            hdc_mem,
            0,
            0,
            w as i32,
            h as i32,
            Some(hdc_screen),
            sx,
            sy,
            SRCCOPY | CAPTUREBLT,
        );
        if blit.is_ok() {
            // 让 GDI 把像素真正落进 DIB（部分驱动下显式 GdiFlush 更稳）。
            let _ = GdiFlush();
        }
        let buf = blit.ok().map(|_| {
            let len = (w as usize) * (h as usize) * 4;
            std::slice::from_raw_parts(bits as *const u8, len).to_vec()
        });
        let _ = SelectObject(hdc_mem, old);
        let _ = DeleteObject(HGDIOBJ(hbmp.0));
        let _ = DeleteDC(hdc_mem);
        let _ = ReleaseDC(None, hdc_screen);
        match buf {
            Some(bytes) => Ok(bgra_to_rgba(&bytes, w, h)),
            None => Err("BitBlt 抓屏失败".into()),
        }
    }
}

#[cfg(not(windows))]
fn capture_region(_sx: i32, _sy: i32, _w: u32, _h: u32) -> Result<Vec<u8>, String> {
    Err("抓屏仅支持 Windows".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bgra_to_rgba_swaps_channels_and_forces_opaque() {
        // 1×1 像素：B=0x10 G=0x20 R=0x30 A=0（DIB 常见 alpha=0）。
        let out = bgra_to_rgba(&[0x10, 0x20, 0x30, 0x00], 1, 1);
        assert_eq!(out, vec![0x30, 0x20, 0x10, 0xff]);
    }

    #[test]
    fn bgra_to_rgba_row_order_is_top_down() {
        // 两行单像素：第一行 B=1，第二行 B=2 → 输出保持输入行序（不翻转）。
        let buf = [1u8, 0, 0, 0, 2, 0, 0, 0];
        let out = bgra_to_rgba(&buf, 1, 2);
        assert_eq!(&out[0..4], &[0, 0, 1, 255]);
        assert_eq!(&out[4..8], &[0, 0, 2, 255]);
    }

    #[test]
    fn empty_region_is_rejected_before_touching_gdi() {
        let err = capture_to_png(0, 0, 0, 100, "ignored.png").expect_err("empty");
        assert!(err.contains("为空"));
    }

    #[test]
    fn oversized_region_is_rejected() {
        let err =
            capture_to_png(0, 0, MAX_CAPTURE_EDGE + 1, 10, "ignored.png").expect_err("oversize");
        assert!(err.contains("GDI 上限"));
    }
}
