//! 图库本地图片与缩略图：原图复制进 app data 的 gallery 目录，缩略图落在
//! `gallery/thumbs`，前端经 asset 协议直接显示文件。

use crate::command_result::{blocking_msg, CommandResult};
use serde::Serialize;
use std::fs;

use super::common::reject_unc_path;

/* ------------------------------------------------------------------ */
/* 图库本地图片：复制进 app data 的 gallery 目录，前端经 asset 协议     */
/* 直接显示文件 —— 图片字节不再经过 localStorage（5MB 配额 + 常驻内   */
/* 存 + 同步序列化卡顿三重问题一并消除）。                            */
/* ------------------------------------------------------------------ */

pub(crate) fn gallery_dir(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = crate::vela_data_dir(app)
        .map_err(|e| format!("无法获取数据目录: {e}"))?
        .join("gallery");
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建图库目录: {e}"))?;
    Ok(dir)
}

/// 缩略图目录：`gallery/thumbs`。与原图同级便于整体删除/迁移。
fn thumbs_dir(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = gallery_dir(app)?.join("thumbs");
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建缩略图目录: {e}"))?;
    Ok(dir)
}

/// 缩略图长边像素。3 列网格在 2x DPI 下单格约 140 逻辑像素，320 足够清晰，
/// 又能把 4000×3000 的手机照片从 ~5MB 压到 ~30KB。
const THUMB_MAX_EDGE: u32 = 320;

/// 允许导入的扩展名。`avif` 在列表内但不参与缩略图生成（未启用解码 feature）。
const GALLERY_EXTS: &[&str] = &["png", "jpg", "jpeg", "webp", "gif", "bmp", "avif"];

/// 单张图片的导入结果。
#[derive(Serialize)]
pub struct GalleryImport {
    /// 原图在 app data 内的绝对路径。
    pub path: String,
    /// 缩略图绝对路径；解码失败或无需缩放时为 `None`，前端回退用原图。
    pub thumb: Option<String>,
}

/// 生成缩略图，返回缩略图路径。任何失败都返回 `None`（降级为使用原图），
/// 因为缩略图只是性能优化，不该让导入本身失败。
fn make_thumb(src: &std::path::Path, thumbs: &std::path::Path) -> Option<std::path::PathBuf> {
    // 解码前先看文件体积：高压缩比"图片炸弹"解压后可达数 GB，image::open
    // 会全量解码进内存再返回，先按文件大小挡掉异常输入。
    if std::fs::metadata(src)
        .ok()
        .is_none_or(|m| m.len() > 128 * 1024 * 1024)
    {
        return None;
    }
    // 扩展名可能伪装（JPEG 字节存成 .png），`image::open` 按扩展名选解码器
    // 会失败；与 wallpaper::compute_info 一致按魔数嗅探，嗅探不出再按扩展名兜底。
    // P2：像素上限必须在 **decode() 之前**用头信息量尺寸——decode 会按 w*h*4
    // 全量分配内存，50MB 的高压缩比 PNG 声明 20000×20000 时解码即数 GB（OOM），
    // 事后再查 `img.width()` 已经晚了。into_dimensions 只读头。
    const MAX_PIXELS: u64 = 8192 * 8192;
    let (dim_w, dim_h) = image::ImageReader::open(src)
        .ok()?
        .with_guessed_format()
        .ok()?
        .into_dimensions()
        .ok()?;
    if dim_w as u64 * dim_h as u64 > MAX_PIXELS {
        return None;
    }
    let img = image::ImageReader::open(src)
        .ok()?
        .with_guessed_format()
        .ok()?
        .decode()
        .ok()?;
    // 原图已经比缩略图还小，再生成一份纯属浪费磁盘。
    if img.width() <= THUMB_MAX_EDGE && img.height() <= THUMB_MAX_EDGE {
        return None;
    }
    // thumbnail 使用近邻+三角混合，比 resize(Lanczos3) 快数倍，
    // 在 320px 目标尺寸下肉眼差异可忽略。
    let small = img.thumbnail(THUMB_MAX_EDGE, THUMB_MAX_EDGE);
    let stem = src.file_stem()?.to_string_lossy().into_owned();
    // 统一存 PNG：无需按源格式分支，且始终无损、始终可解码。
    let dest = thumbs.join(format!("{stem}.png"));
    small
        .save_with_format(&dest, image::ImageFormat::Png)
        .ok()?;
    Some(dest)
}

#[tauri::command]
pub async fn gallery_import_file(
    window: tauri::Window,
    app: tauri::AppHandle,
    path: String,
) -> CommandResult<GalleryImport> {
    // S1（审计）：src 为任意路径，无闸门时不可信页面可把磁盘任意图片拷入
    // gallery 再经 asset 协议读出（本地图片外泄通道）。
    // P1-05：闸门从布尔档 `trusted_window` 收到 `Cap::Ui`——此前 `snip` /
    // `taskbar-net`（两窗都不持有任何文件面能力）也能调本命令，把任意绝对
    // 路径的图片搬进 asset 协议可读的 `gallery/`，再经 `<img>`+canvas 读回
    // （与 `read_image_data_url` 刚封掉的是同一条外泄通道）。
    crate::require_cap(&window, crate::Cap::Ui)?;
    blocking_msg(move || -> Result<GalleryImport, String> {
        // P3-61 口径：`is_file()` 会立刻对 UNC 发起 SMB 协商（NetNTLMv2 外泄），
        // 触盘前先拒。
        reject_unc_path(&path)?;
        let src = std::path::Path::new(&path);
        if !src.is_file() {
            return Err(format!("不是有效文件: {path}"));
        }
        let ext = src
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .unwrap_or_default();
        if !GALLERY_EXTS.contains(&ext.as_str()) {
            return Err(format!("不支持的图片格式: .{ext}"));
        }
        // E-4：导入前按原文件体积拦截，避免扩展名伪装的超大文件被完整复制进
        // app data 后才在缩略图阶段被拒（与 read_image_data_url 上限对齐）。
        const GALLERY_MAX_BYTES: u64 = 50 * 1024 * 1024;
        let size = fs::metadata(src)
            .map_err(|e| format!("读取文件信息失败: {e}"))?
            .len();
        if size > GALLERY_MAX_BYTES {
            return Err("图片超过 50MB 上限，请先压缩后再导入".to_string());
        }
        let dir = gallery_dir(&app)?;
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        // 进程 id + 亚秒纳秒做唯一后缀，免引 rand 依赖。
        let suffix = format!(
            "{:x}{:x}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.subsec_nanos())
                .unwrap_or(0)
        );
        let dest = dir.join(format!("img-{stamp}-{suffix}.{ext}"));
        fs::copy(src, &dest).map_err(|e| format!("复制图片失败: {e}"))?;

        // 缩略图在这条 blocking 线程上顺带生成：解码 + 缩放是 CPU 密集操作，
        // 绝不能放主线程（会冻结所有 webview 窗口）。
        let thumb = thumbs_dir(&app)
            .ok()
            .and_then(|t| make_thumb(&dest, &t))
            .map(|p| p.to_string_lossy().into_owned());

        Ok(GalleryImport {
            path: dest.to_string_lossy().into_owned(),
            thumb,
        })
    })
    .await
}

//
#[tauri::command]
pub async fn gallery_import_bytes(
    window: tauri::Window,
    app: tauri::AppHandle,
    bytes: Vec<u8>,
    name: String,
) -> CommandResult<GalleryImport> {
    // P1-05：同 `gallery_import_file`，闸门收到 `Cap::Ui`。
    crate::require_cap(&window, crate::Cap::Ui)?;
    blocking_msg(move || -> Result<GalleryImport, String> {
        const GALLERY_MAX_BYTES: usize = 50 * 1024 * 1024;
        if bytes.is_empty() || bytes.len() > GALLERY_MAX_BYTES {
            return Err("图片为空或超过 50MB 上限".to_string());
        }
        let ext = std::path::Path::new(&name)
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .unwrap_or_else(|| "png".to_string());
        if !GALLERY_EXTS.contains(&ext.as_str()) {
            return Err(format!("不支持的图片格式: .{ext}"));
        }
        let dir = gallery_dir(&app)?;
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let suffix = format!(
            "{:x}{:x}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.subsec_nanos())
                .unwrap_or(0)
        );
        let dest = dir.join(format!("paste-{stamp}-{suffix}.{ext}"));
        fs::write(&dest, &bytes).map_err(|e| format!("写入图片失败: {e}"))?;
        let thumb = thumbs_dir(&app)
            .ok()
            .and_then(|t| make_thumb(&dest, &t))
            .map(|p| p.to_string_lossy().into_owned());
        Ok(GalleryImport {
            path: dest.to_string_lossy().into_owned(),
            thumb,
        })
    })
    .await
}

#[tauri::command]
pub async fn gallery_delete_file(
    window: tauri::Window,
    app: tauri::AppHandle,
    path: String,
) -> CommandResult<()> {
    // L2：路径已限 gallery 目录，再加窗口闸门作纵深防御。
    // R3：布尔 `trusted_window` 把 `snip` / `taskbar-net` 也算受信——永久删除
    // 原语只给全功能 UI 档（与 `delete_to_recycle_bin` 同档）。
    crate::require_cap(&window, crate::Cap::Ui)?;
    blocking_msg(move || -> Result<(), String> {
        let dir = gallery_dir(&app)?;
        let target = std::path::Path::new(&path);
        // 只允许删除 gallery 目录内的文件，防止路径注入误删任意文件。
        // 注意：canonicalize 后再比较可挡住 `gallery/../../secret` 之类的穿越。
        let dir_real = dir
            .canonicalize()
            .map_err(|e| format!("无法解析图库目录: {e}"))?;
        let target_real = target
            .canonicalize()
            .map_err(|_| "拒绝删除：目标不存在".to_string())?;
        if !target_real.starts_with(&dir_real) || !target_real.is_file() {
            return Err("拒绝删除：目标不在图库目录内".into());
        }
        // 同名缩略图一并清理，避免 thumbs/ 目录成为孤儿文件坟场。
        if let Some(stem) = target_real.file_stem() {
            let thumb = dir_real
                .join("thumbs")
                .join(format!("{}.png", stem.to_string_lossy()));
            if thumb.is_file() {
                let _ = fs::remove_file(&thumb);
            }
        }
        fs::remove_file(&target_real).map_err(|e| format!("删除图片失败: {e}"))
    })
    .await
}

/// 清理孤儿缩略图：thumbs/ 里没有对应原图的文件。
/// 历史版本删除原图时不会清理缩略图，升级后调用一次即可回收空间。
#[tauri::command]
pub async fn gallery_clean_thumbs(
    window: tauri::Window,
    app: tauri::AppHandle,
) -> CommandResult<u32> {
    // E-6：无闸门的删除类命令（清 thumbs 缓存）不能对任意 webview 开放。
    // R3：`require_trusted`（含 snip / taskbar-net）→ `Cap::Ui`。
    crate::require_cap(&window, crate::Cap::Ui)?;
    blocking_msg(move || -> Result<u32, String> {
        let dir = gallery_dir(&app)?;
        let thumbs = dir.join("thumbs");
        if !thumbs.is_dir() {
            return Ok(0);
        }
        // 先建立原图 stem 集合，再逐个比对，避免 O(n²) 的目录扫描。
        let mut stems: std::collections::HashSet<String> = std::collections::HashSet::new();
        if let Ok(entries) = fs::read_dir(&dir) {
            for e in entries.flatten() {
                let p = e.path();
                if p.is_file() {
                    if let Some(s) = p.file_stem() {
                        stems.insert(s.to_string_lossy().into_owned());
                    }
                }
            }
        }
        let mut removed = 0u32;
        let Ok(entries) = fs::read_dir(&thumbs) else {
            return Ok(0);
        };
        for e in entries.flatten() {
            let p = e.path();
            if !p.is_file() {
                continue;
            }
            let orphan = p
                .file_stem()
                .map(|s| !stems.contains(s.to_string_lossy().as_ref()))
                .unwrap_or(false);
            if orphan && fs::remove_file(&p).is_ok() {
                removed += 1;
            }
        }
        Ok(removed)
    })
    .await
}

#[cfg(test)]
mod gallery_tests {
    use super::*;

    /// 在临时目录里造一张指定尺寸的 PNG。
    fn write_png(dir: &std::path::Path, name: &str, w: u32, h: u32) -> std::path::PathBuf {
        let p = dir.join(name);
        let img = image::RgbaImage::from_pixel(w, h, image::Rgba([10, 120, 200, 255]));
        img.save_with_format(&p, image::ImageFormat::Png)
            .expect("写入测试图片");
        p
    }

    fn tmp_dir(tag: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("vela-thumb-test-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).expect("创建临时目录");
        d
    }

    #[test]
    fn make_thumb_downscales_large_image_keeping_aspect_ratio() {
        let root = tmp_dir("large");
        let thumbs = root.join("thumbs");
        fs::create_dir_all(&thumbs).unwrap();
        let src = write_png(&root, "img-big.png", 1600, 800);

        let out = make_thumb(&src, &thumbs).expect("大图应生成缩略图");
        assert!(out.is_file());
        // 命名规则：与原图同 stem，扩展名统一为 png，便于删除时按 stem 定位。
        assert_eq!(out.file_name().unwrap().to_string_lossy(), "img-big.png");

        let thumb = image::open(&out).expect("缩略图应可解码");
        // 长边收敛到 320，短边按比例（1600x800 → 320x160）。
        assert_eq!(thumb.width(), 320);
        assert_eq!(thumb.height(), 160);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn make_thumb_skips_images_already_small() {
        let root = tmp_dir("small");
        let thumbs = root.join("thumbs");
        fs::create_dir_all(&thumbs).unwrap();
        let src = write_png(&root, "img-small.png", 200, 150);

        // 已经比 320 小：不该产生多余文件（前端会回退用原图）。
        assert!(make_thumb(&src, &thumbs).is_none());
        assert_eq!(fs::read_dir(&thumbs).unwrap().count(), 0);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn make_thumb_returns_none_for_undecodable_file() {
        let root = tmp_dir("bad");
        let thumbs = root.join("thumbs");
        fs::create_dir_all(&thumbs).unwrap();
        let src = root.join("not-an-image.png");
        fs::write(&src, b"definitely not a png").unwrap();

        // 解码失败必须降级为 None，绝不能让整个导入流程失败。
        assert!(make_thumb(&src, &thumbs).is_none());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn gallery_extension_whitelist_rejects_non_images() {
        assert!(GALLERY_EXTS.contains(&"png"));
        assert!(GALLERY_EXTS.contains(&"jpeg"));
        // 可执行文件 / 脚本必须被挡在导入之外。
        assert!(!GALLERY_EXTS.contains(&"exe"));
        assert!(!GALLERY_EXTS.contains(&"svg"));
    }
}
