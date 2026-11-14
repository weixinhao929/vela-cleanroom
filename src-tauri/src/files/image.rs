//! 图片解码预算与「置入图片」读取：`decode_*_with_limits` 是全 crate 共用
//! 的解码入口（clipboard / wallpaper 等也经 `crate::files::…` 引用）。

use crate::command_result::{blocking_msg, CommandResult};
use tauri::Manager;

use super::common::{listed_dir_for, path_within, reject_unc_path};

/// P3-12：带 `image::Limits` 的字节解码（统一入口）。
///
/// 「小文件声明超大尺寸」的解压炸弹（几十 KB 的 30000×30000 PNG 可展开数百
/// MB）此前只在部分路径被挡：`image::load_from_memory` / 裸 `decode()` 会先按
/// 声明的宽高全量分配再失败。`Limits` 在分配**前**按宽高与总内存上限拒绝，
/// 各模块共用同一套预算，避免各写一份漂移。
pub fn decode_bytes_with_limits(
    bytes: &[u8],
    max_side: u32,
    max_pixels: u64,
) -> Option<image::DynamicImage> {
    let mut reader = image::ImageReader::new(std::io::Cursor::new(bytes))
        .with_guessed_format()
        .ok()?;
    apply_image_limits(&mut reader, max_side, max_pixels);
    reader.decode().ok()
}

/// 同 {@link decode_bytes_with_limits}，但按路径读取并按魔数嗅探格式
/// （网图常见「JPEG 字节 + .png 扩展名」，只认扩展名会解不出来）。
pub fn decode_path_with_limits(
    path: &std::path::Path,
    max_side: u32,
    max_pixels: u64,
) -> Option<image::DynamicImage> {
    let mut reader = image::ImageReader::open(path)
        .ok()?
        .with_guessed_format()
        .ok()?;
    apply_image_limits(&mut reader, max_side, max_pixels);
    reader.decode().ok()
}

fn apply_image_limits<R: std::io::BufRead + std::io::Seek>(
    reader: &mut image::ImageReader<R>,
    max_side: u32,
    max_pixels: u64,
) {
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(max_side);
    limits.max_image_height = Some(max_side);
    // 峰值按 4 字节/像素 + 1MiB 余量（解码中间态）。
    limits.max_alloc = Some(max_pixels.saturating_mul(4).saturating_add(1 << 20));
    reader.limits(limits);
}

/// W-104 置入图片标注：读取本地图片并转成 PNG dataURL 供 canvas 贴图。
/// 超过 2048px 长边的图先缩到 2048（涂鸦画布本身远小于此，保真足够，
/// 又能避免几十 MB 的照片撑爆 dataURL 与 canvas 内存）。
/// C-8：任意路径图片→base64 属读侧门控缺口，收口到可信窗口。
///
/// P2-05：作用域改由**服务端**持有（与 `read_text_preview` 同口径）。此前
/// `root` 由调用方自填——低信任窗（`snip` / `taskbar-net`）传 `root="C:\\"`
/// 就通过 `path_within`，把任意图片（证件照 / 相册 / 敏感截图）读成 ≤128MB
/// 的 base64 dataURL。现在只认本窗口上一次 `list_directory` 记录的目录
/// （没列举过则回落桌面），并复用受保护数据目录拒读。
#[tauri::command]
pub async fn read_image_data_url(
    window: tauri::Window,
    app: tauri::AppHandle,
    path: String,
) -> CommandResult<String> {
    use base64::Engine as _;

    // P2-14：任意路径读图属内容读取原语，只给全功能 UI 档。
    crate::require_cap(&window, crate::Cap::Ui)?;
    // P2-09：读图前拒 UNC / 设备路径（`is_file()` 会触发 SMB 认证）。
    reject_unc_path(&path)?;
    let caller_label = window.label().to_string();
    blocking_msg(move || -> Result<String, String> {
        let p = std::path::Path::new(&path);
        if !p.is_file() {
            return Err(format!("不是有效文件: {path}"));
        }
        let root = match listed_dir_for(&caller_label) {
            Some(dir) => dir,
            None => app
                .path()
                .desktop_dir()
                .map_err(|e| format!("无法获取桌面目录: {e}"))?,
        };
        if !path_within(&root, p) {
            return Err("图片路径超出当前目录范围".into());
        }
        // 受保护数据目录（设置库 / 备份 / 日志 / 操作记录）一律不读：
        // 即便用户真把它列举出来，也不让图片内容以 base64 外流。
        // C11：判定收到 `path_policy::is_protected_data`（真实路径比较）。
        if crate::path_policy::is_protected_data(p) {
            return Err("该目录属于受保护的数据目录，不提供预览".into());
        }
        // 读一次字节进内存再做全部校验与解码：此前尺寸校验与 decode 各 open
        // 一遍同一文件——双倍 I/O 之外，两次 open 之间文件被替换可绕过像素
        // 上限直入 decode（TOCTOU）。字节数检查兼作 128MB 体积上限（且不再
        // 依赖可能过期的 metadata）。扩展名可能伪装（JPEG 字节存成 .png），
        // 按魔数嗅探格式而非扩展名。
        let bytes = std::fs::read(&path).map_err(|e| format!("无法读取图片: {e}"))?;
        if bytes.len() > 128 * 1024 * 1024 {
            return Err("图片过大（超过 128MB）".to_string());
        }
        // P2：像素上限在 decode() **之前**用头信息校验（into_dimensions 只读
        // 头）——decode 按 w*h*4 全量分配，小体积高压缩比 PNG 解码即数 GB。
        const MAX_EDGE: u32 = 2048;
        const MAX_PIXELS: u64 = 8192 * 8192;
        let open_reader = || {
            image::ImageReader::new(std::io::Cursor::new(bytes.as_slice()))
                .with_guessed_format()
                .map_err(|e| format!("无法读取图片: {e}"))
        };
        let (dim_w, dim_h) = open_reader().and_then(|r| {
            r.into_dimensions()
                .map_err(|e| format!("无法读取图片: {e}"))
        })?;
        if dim_w as u64 * dim_h as u64 > MAX_PIXELS {
            return Err("图片尺寸超出范围".to_string());
        }
        let img =
            open_reader().and_then(|r| r.decode().map_err(|e| format!("无法读取图片: {e}")))?;
        let img = if img.width() > MAX_EDGE || img.height() > MAX_EDGE {
            img.thumbnail(MAX_EDGE, MAX_EDGE)
        } else {
            img
        };
        let mut png = std::io::Cursor::new(Vec::new());
        img.write_to(&mut png, image::ImageFormat::Png)
            .map_err(|e| format!("编码 PNG 失败: {e}"))?;
        let b64 = base64::engine::general_purpose::STANDARD.encode(png.into_inner());
        Ok(crate::image_util::png_base64_to_data_url(&b64))
    })
    .await
}
