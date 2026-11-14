//

use crate::command_result::{blocking_msg, CommandResult};
use crate::satellite_window::{
    PhysicalRect, SatelliteActivation, SatelliteFallback, SatelliteGeometry, SatellitePaint,
    SatelliteReveal, SatelliteShell, SatelliteSpec,
};
use crate::shared::host_supervisor;
use host_protocol::HostOp;
use std::sync::Mutex;

use tauri::{Manager, WebviewUrl};

/// 一次待处理的冻结帧元数据（snip 窗口就绪后向前端提供）。
#[derive(Debug, Clone, serde::Serialize, ts_rs::TS)]
#[ts(export, export_to = "../../src/types/bindings/")]
pub struct SnipFrame {
    /// PNG 落盘路径（<appdata>/snip/ 下）。
    pub path: String,
    /// 物理像素宽高。
    #[ts(type = "number")]
    pub phys_w: u32,
    #[ts(type = "number")]
    pub phys_h: u32,
    /// 显示器缩放（物理 → 逻辑 CSS 像素换算）。
    pub scale: f64,
}

static PENDING_FRAME: Mutex<Option<SnipFrame>> = Mutex::new(None);

/// RM-06：dataURL 的 base64 段长度上限，与
/// `clipboard::copy_image_to_clipboard_blocking` 的 `MAX_DATA_URL_BYTES` 同值
/// （50MB base64 ≈ 37MB 二进制）。剪贴板路径早就有这道闸，截图钉图/保存此前
/// 只校验前缀与魔数——任一 widget 渲染层被注入后一次调用就能让解码瞬时分配
/// 数百 MB（并发可叠加），低配机 OOM。
const MAX_DATA_URL_BYTES: usize = 50 * 1024 * 1024;

/// RM-06：PNG 解码的尺寸/分配上界，与 `clipboard::decode_image_with_limits`
/// 同口径（8192² 且 ≤2^24 像素，分配峰值按 4 字节/像素 + 1MiB 余量）。高压缩比
/// PNG 可以几百 KB 解出数 GB 位图，必须先限再解。
const MAX_IMAGE_EDGE: u32 = 8192;
const MAX_IMAGE_ALLOC: u64 = (1u64 << 24) * 4 + 1024 * 1024;

fn snip_dir(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = crate::vela_data_dir(app)
        .map_err(|e| format!("数据目录不可用：{e}"))?
        .join("snip");
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建截图目录失败：{e}"))?;
    Ok(dir)
}

/// 抓光标所在显示器 → 落盘 → 建 snip 覆盖窗。托盘 / 快捷键 / 命令面板共用。
pub fn start_snip_internal(app: &tauri::AppHandle) -> Result<(), String> {
    // 已有 snip 窗在跑：先关掉重来（连续触发的逃生门）。
    if let Some(w) = app.get_webview_window("snip") {
        let _ = w.close();
    }
    let monitor = app
        .cursor_position()
        .ok()
        .and_then(|pos| app.monitor_from_point(pos.x, pos.y).ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten());
    let Some(m) = monitor else {
        return Err("没有可用显示器".to_string());
    };
    let scale = m.scale_factor();
    let phys = m.size();
    let pos = m.position();
    // 物理尺寸裁到 GDI 可承受范围（防畸形显示器上报溢出；host 侧还有一道
    // 同样的上限，这里裁是为了不把明显无效的请求发出去）。
    let w = phys.width.min(16_384);
    let h = phys.height.min(16_384);
    let dir = snip_dir(app)?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let path = dir.join(format!("frame-{stamp}.png"));
    let out_path = path.to_string_lossy().into_owned();

    host_supervisor::call(
        host_protocol::HostKind::Capture,
        &HostOp::Capture {
            x: pos.x,
            y: pos.y,
            width: w,
            height: h,
            out_path,
        },
        host_supervisor::CALL_TIMEOUT_CAPTURE,
    )?;

    // 清掉 3 天前的旧帧（截图目录只是中转站，钉图/保存有自己的副本）。
    cleanup_old_frames(&dir);
    let frame = SnipFrame {
        path: path.to_string_lossy().into_owned(),
        phys_w: w,
        phys_h: h,
        scale,
    };
    if let Ok(mut g) = PENDING_FRAME.lock() {
        *g = Some(frame);
    }
    show_snip_window(app, pos.x, pos.y, w, h, scale);
    Ok(())
}

fn cleanup_old_frames(dir: &std::path::Path) {
    const MAX_AGE: std::time::Duration = std::time::Duration::from_secs(3 * 24 * 3600);
    // P3（冻结帧无数量上限）：4K 全屏 PNG 单张数 MB，高频截图在 3 天窗口内
    // 可累积数百 MB 纯垃圾（PENDING_FRAME 只留最新一张元数据）。mtime 倒序
    // 保留最新 20 帧，其余删除。
    const MAX_COUNT: usize = 20;
    if let Ok(entries) = std::fs::read_dir(dir) {
        let mut frames: Vec<(std::path::PathBuf, std::time::SystemTime)> = entries
            .flatten()
            .filter(|e| e.path().extension().and_then(|s| s.to_str()) == Some("png"))
            .filter_map(|e| {
                let mtime = e.metadata().and_then(|m| m.modified()).ok()?;
                Some((e.path(), mtime))
            })
            .collect();
        frames.sort_by_key(|(_, mtime)| std::cmp::Reverse(*mtime)); // 新 → 旧
        for (i, (p, mtime)) in frames.iter().enumerate() {
            let stale_age = mtime.elapsed().map(|age| age > MAX_AGE).unwrap_or(false);
            if i >= MAX_COUNT || stale_age {
                let _ = std::fs::remove_file(p);
            }
        }
    }
}

/// 无边框置顶覆盖窗：铺满目标显示器（逻辑坐标换算），就绪握手 + 3s 兜底。
///
/// 建窗五步（harden → 建窗 → 物理落位 → 防捕获 → 兜底）统一走
/// [`crate::satellite_window::build_satellite_window`]；本函数只提供 label /
/// URL 与「铺满哪块屏」这一个变量。
fn show_snip_window(app: &tauri::AppHandle, mx: i32, my: i32, pw: u32, ph: u32, scale: f64) {
    let spec = SatelliteSpec {
        label: "snip",
        title: "Vela 截图",
        // C-10：snip.html 精简入口（vite 多页）——不再共用 index.html 全量
        // 主包（3.5 万行 CSS 大头 + 双 store 水合）；旧 hash 由 main.tsx
        // 重定向兜底。
        url: WebviewUrl::App("snip.html".into()),
        shell: SatelliteShell::Overlay,
        paint: SatellitePaint::Opaque { shadow: false },
        // P2：builder 的 position/inner_size 是逻辑单位，创建期按主屏 scale 回乘
        // 物理坐标——混合 DPI（主屏 100% + 副屏 150%）下除以目标屏 scale 的坐标
        // 会被错误换算，覆盖窗与实际屏幕错位。改为建窗后（visible(false) 期间）
        // 用**物理**坐标精确落位。
        geometry: SatelliteGeometry::monitor_fill(PhysicalRect::new(mx, my, pw, ph), scale),
        // 前端首帧握手自行 show，3s 内仍不可见则强显（WebView 崩溃兜底）。
        reveal: SatelliteReveal {
            activation: SatelliteActivation::OnBuild,
            fallback: SatelliteFallback::Generic(3000),
        },
    };
    if let Err(e) = crate::satellite_window::build_satellite_window(app, &spec) {
        log::warn!("snip: build window failed: {e}");
    }
}

#[tauri::command]
pub async fn start_snip(window: tauri::Window) -> CommandResult<()> {
    // R3：抓屏 → 落盘 → 建覆盖窗是「执行 + 写盘」面，收口到 `Cap::Ui`
    // （settings + widget-* + launcher + super-panel）。布尔档会把
    // `taskbar-net`（零交互）与 `snip` 自身也算受信——后者无意义，前者是
    // 任意触发全屏覆盖层的诱导面。
    crate::require_cap(&window, crate::Cap::Ui)?;
    // 命令面板等桌面层入口：直接在主线程外的执行器里跑（抓屏跨进程 + 落盘
    // 都有等待，spawn 避免阻塞调用方 webview）。
    let app = window.app_handle().clone();
    blocking_msg(move || start_snip_internal(&app)).await
}

/// snip 覆盖窗就绪后取冻结帧元数据（取走即清空，防陈旧帧复用）。
/// D-9：截图帧路径 + 屏幕物理尺寸只放行给 snip 覆盖窗——低信任窗口
/// （含 web-preview 远程页）没有理由读待处理的截图。
#[tauri::command]
pub fn get_snip_frame(window: tauri::Window) -> Option<SnipFrame> {
    if crate::require_cap(&window, crate::Cap::Snip).is_err() {
        return None;
    }
    PENDING_FRAME.lock().ok().and_then(|mut g| g.take())
}

/// 「保存」出口：把前端合成的 PNG dataURL 写到用户指定路径。
/// D-4：任意路径 + 任意内容的文件写原语不允许暴露给全部 trusted 窗口
/// （widget 层渲染歌词/邮件主题等不可信内容）——收窄到 snip 覆盖窗，
/// 且载荷必须是真 PNG（魔数校验，防把任意字节写进 .png 名下）。
#[tauri::command]
pub async fn write_snip_png(
    window: tauri::Window,
    data_url: String,
    path: String,
) -> CommandResult<()> {
    crate::require_cap(&window, crate::Cap::Snip)?;
    if path.trim().is_empty() {
        return Err("保存路径为空".into());
    }
    let app = window.app_handle().clone();
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]（闭包本身返回 `Result<_, String>`）。
    blocking_msg(move || -> Result<(), String> {
        let bytes = decode_png_data_url(&data_url)?;
        let p = std::path::PathBuf::from(&path);
        /* P3-62：扩展名白名单 + 作用域围栏。此前是「任意路径 + 任意后缀」
        写原语（只校验 PNG 魔数）——被注入的截图窗能把 PNG 字节写成
        `%APPDATA%\...\Startup\x.bat` 这类启动项，或在系统目录铺文件。 */
        let png_ext = p
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("png"));
        if !png_ext {
            return Err("只允许保存为 .png 文件".into());
        }
        if crate::files::path_is_protected_for_write(&p) {
            return Err("不允许写入系统目录或应用数据目录".into());
        }
        /* F8-05：落点语义收紧——此前只要不是系统/数据目录就能写，于是被注入
        的截图窗可以**静默覆盖用户任意一张 .png**（截图窗是注入面最大的本地
        webview，等于给了一个「覆盖任意用户文件」的原语）。现在：
        1. 应用自身作用域（`snip/` 冻结帧、`gallery/` 钉图）内：自家的缓存，
           覆盖无害，直接放行；
        2. 作用域外：只允许**新建**（目标不存在）；要覆盖已存在的用户文件，
           必须是用户在本进程的原生「另存为」对话框里刚选过的那个路径
           （`snip_choose_save_path` 登记的一次性授权，5 分钟有效）。
        没有授权就覆盖 = 拒绝（用户改个名字即可，不会毁掉既有文件）。 */
        if !in_snip_scope(&app, &p) {
            let exists = p.exists();
            if exists && !take_save_grant(&path) {
                return Err("该文件已存在：请换一个文件名（不允许覆盖任意文件）".into());
            }
        }
        if let Some(parent) = p.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("创建目录失败：{e}"))?;
        }
        std::fs::write(&p, &bytes).map_err(|e| format!("写入文件失败：{e}"))
    })
    .await
}

/// 应用自身写出作用域（`snip/` 与 `gallery/`）：这里覆盖本地缓存是无害的。
fn in_snip_scope(app: &tauri::AppHandle, p: &std::path::Path) -> bool {
    let dirs = [snip_dir(app).ok(), crate::files::gallery_dir(app).ok()];
    dirs.into_iter().flatten().any(|dir| {
        crate::files::path_within(&dir, p)
            || p.parent().is_some_and(|parent| {
                std::fs::canonicalize(parent)
                    .is_ok_and(|real| dir.canonicalize().map(|d| d == real).unwrap_or(false))
            })
    })
}

/// F8-05：用户「另存为」明确选择过的路径（一次性、5 分钟）。
///
/// 前端当前走 `plugin-dialog` 的 `save()`（对话框在插件侧，Rust 看不到结果），
/// 因此这份授权暂时只覆盖改走 `snip_choose_save_path` 的调用方；未授权的路径
/// 仍可**新建**，只是不能覆盖既有文件。前端接线见修复记录的「跨文件需求」。
static SAVE_GRANTS: Mutex<Vec<(String, std::time::Instant)>> = Mutex::new(Vec::new());

const SAVE_GRANT_TTL: std::time::Duration = std::time::Duration::from_secs(300);

fn grant_save_path(path: &str) {
    if let Ok(mut g) = SAVE_GRANTS.lock() {
        g.retain(|(_, t)| t.elapsed() < SAVE_GRANT_TTL);
        g.push((path.to_string(), std::time::Instant::now()));
    }
}

fn take_save_grant(path: &str) -> bool {
    let Ok(mut g) = SAVE_GRANTS.lock() else {
        return false;
    };
    g.retain(|(_, t)| t.elapsed() < SAVE_GRANT_TTL);
    // 大小写/分隔符不敏感的等价写法都认（Windows 路径）。
    let norm = |s: &str| s.replace('/', "\\").to_lowercase();
    let want = norm(path);
    if let Some(i) = g.iter().position(|(p, _)| norm(p) == want) {
        g.remove(i);
        return true;
    }
    false
}

/// F8-05：原生「另存为」对话框（锚定 snip 覆盖窗），选中的路径登记为一次性
/// 授权——这是服务端唯一能**验证**的「明确用户选择」。
#[tauri::command]
pub async fn snip_choose_save_path(window: tauri::Window) -> Option<String> {
    crate::require_cap(&window, crate::Cap::Snip).ok()?;
    // 第四轮候选 09：并入 [`blocking_msg`] 单一入口。本命令的线上形状是
    // `Option`（失败/取消一律 `null`），故 `.ok().flatten()` 保持原样：
    // JoinError 与「用户取消」同样落 `None`，不新增错误分支。
    blocking_msg(move || {
        let picked = crate::files::parented_file_dialog(&window)
            .set_title("保存截图")
            .add_filter("PNG", &["png"])
            .set_file_name(default_snip_file_name())
            .save_file()
            .map(|p| p.to_string_lossy().into_owned());
        if let Some(p) = &picked {
            grant_save_path(p);
        }
        Ok::<_, String>(picked)
    })
    .await
    .ok()
    .flatten()
}

fn default_snip_file_name() -> String {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!("Vela-{stamp}.png")
}

/// 「钉图」出口：合成图落盘 gallery 目录（asset scope 已覆盖），返回路径
/// 与自然尺寸，前端事件让 primary 窗把贴图组件放上画布。
#[tauri::command]
pub async fn pin_snip_image(
    window: tauri::Window,
    app: tauri::AppHandle,
    data_url: String,
) -> CommandResult<SnipPinResult> {
    // R3：钉图 = 往 gallery 写盘 + 给画布发事件，只有 snip 覆盖窗有理由调用
    // （唯一调用方就是 SnipView）。布尔档会把 taskbar-net / 全部 widget 放进来。
    crate::require_cap(&window, crate::Cap::Snip)?;
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]（闭包本身返回 `Result<_, String>`）。
    blocking_msg(move || -> Result<SnipPinResult, String> {
        let bytes = decode_png_data_url(&data_url)?;
        // RM-06：解码前显式限宽高与分配峰值（同 clipboard 的 limits 口径）。
        let img = decode_png_with_limits(&bytes)?;
        let (w, h) = (img.width(), img.height());
        let dir = crate::files::gallery_dir(&app)?;
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let path = dir.join(format!("snip-{stamp}.png"));
        std::fs::write(&path, &bytes).map_err(|e| format!("写入钉图失败：{e}"))?;
        Ok(SnipPinResult {
            path: path.to_string_lossy().into_owned(),
            #[allow(clippy::unnecessary_cast)]
            w: w as i64,
            h: h as i64,
        })
    })
    .await
}

#[derive(Debug, Clone, serde::Serialize, ts_rs::TS)]
#[ts(export, export_to = "../../src/types/bindings/")]
pub struct SnipPinResult {
    pub path: String,
    #[ts(type = "number")]
    pub w: i64,
    #[ts(type = "number")]
    pub h: i64,
}

/// dataURL（data:image/png;base64,…）→ PNG 字节。前缀宽松校验 + D-4 魔数
/// 校验：解码结果必须以 PNG 8 字节签名开头，防「PNG 前缀的 dataURL 里裹
/// 任意字节」绕过写原语的内容约束。RM-06：解码前先卡 base64 段长度。
fn decode_png_data_url(data_url: &str) -> Result<Vec<u8>, String> {
    const PNG_MAGIC: [u8; 8] = [0x89, b'P', b'N', b'G', b'\r', b'\n', 0x1a, b'\n'];
    let comma = data_url.find(',').ok_or("dataURL 格式错误")?;
    let (meta, b64) = data_url.split_at(comma);
    if !meta.starts_with("data:image/png;base64") {
        return Err("仅支持 PNG dataURL".into());
    }
    let b64 = &b64[1..];
    check_data_url_budget(b64.len())?;
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64)
        .map_err(|e| format!("base64 解码失败：{e}"))?;
    if !bytes.starts_with(&PNG_MAGIC) {
        return Err("内容不是有效的 PNG".into());
    }
    Ok(bytes)
}

/// RM-06：base64 段长度闸门。抽成纯函数，测试可覆盖「恰好等于上限 / 超一
/// 字节」两个边界，而不必真的构造 50MB 字符串。
fn check_data_url_budget(b64_len: usize) -> Result<(), String> {
    if b64_len > MAX_DATA_URL_BYTES {
        return Err("图片过大（base64 超过 50MB，约 37MB 二进制）".to_string());
    }
    Ok(())
}

/// RM-06：带 `image::Limits` 的解码——钉图只有 snip 覆盖窗可达（R3 收窄到
/// `Cap::Snip`），仍不能只信 PNG 里声明的尺寸。
fn decode_png_with_limits(bytes: &[u8]) -> Result<image::DynamicImage, String> {
    let mut reader = image::ImageReader::new(std::io::Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|e| format!("解码图片失败：{e}"))?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(MAX_IMAGE_EDGE);
    limits.max_image_height = Some(MAX_IMAGE_EDGE);
    limits.max_alloc = Some(MAX_IMAGE_ALLOC);
    reader.limits(limits);
    reader.decode().map_err(|e| format!("解码图片失败：{e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    // 抓屏的 BGRA→RGBA / 行序 / 尺寸上限测试随实现移到了
    // `crates/vela-hosts/src/capture.rs`（M5.2）。

    #[test]
    fn decode_png_data_url_rejects_non_png() {
        assert!(decode_png_data_url("data:image/jpeg;base64,AAAA").is_err());
        assert!(decode_png_data_url("not-a-data-url").is_err());
    }

    #[test]
    fn decode_png_data_url_roundtrip() {
        let png_header_only = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
        use base64::Engine;
        let b64 = base64::engine::general_purpose::STANDARD.encode(png_header_only);
        let url = format!("data:image/png;base64,{b64}");
        assert_eq!(decode_png_data_url(&url).unwrap(), png_header_only);
    }

    // ---- RM-06：dataURL 长度上限 + PNG 解码 Limits ----

    #[test]
    fn data_url_budget_boundary() {
        assert!(check_data_url_budget(0).is_ok());
        assert!(
            check_data_url_budget(MAX_DATA_URL_BYTES).is_ok(),
            "恰好等于上限应放行"
        );
        assert!(
            check_data_url_budget(MAX_DATA_URL_BYTES + 1).is_err(),
            "超一字节即拒绝"
        );
    }

    /// 超限的 dataURL 必须在 base64 解码（一次大分配）之前就被拒。这里用
    /// 「上限 +1 字节」的重复串走完整入口，验闸门位置与错误文案。
    #[test]
    fn decode_png_data_url_rejects_oversized_before_decode() {
        let payload = "A".repeat(MAX_DATA_URL_BYTES + 1);
        let url = format!("data:image/png;base64,{payload}");
        let err = decode_png_data_url(&url).expect_err("超限必须拒绝");
        assert!(err.contains("图片过大"), "错误文案应指明超限，实得 {err}");
    }

    #[test]
    fn decode_png_with_limits_accepts_normal_image() {
        let img = image::RgbaImage::from_pixel(8, 6, image::Rgba([1, 2, 3, 255]));
        let mut bytes: Vec<u8> = Vec::new();
        image::DynamicImage::ImageRgba8(img)
            .write_to(
                &mut std::io::Cursor::new(&mut bytes),
                image::ImageFormat::Png,
            )
            .unwrap();
        let decoded = decode_png_with_limits(&bytes).expect("常规尺寸应能解码");
        assert_eq!((decoded.width(), decoded.height()), (8, 6));
    }

    /// 声明尺寸超上限（宽度 8193）的 PNG：即便体积很小，解码也必须被
    /// Limits 挡下而不是按 w*h*4 全量分配。
    #[test]
    fn decode_png_with_limits_rejects_oversized_dimensions() {
        let img = image::RgbaImage::from_pixel(MAX_IMAGE_EDGE + 1, 1, image::Rgba([0, 0, 0, 255]));
        let mut bytes: Vec<u8> = Vec::new();
        image::DynamicImage::ImageRgba8(img)
            .write_to(
                &mut std::io::Cursor::new(&mut bytes),
                image::ImageFormat::Png,
            )
            .unwrap();
        assert!(
            decode_png_with_limits(&bytes).is_err(),
            "超过 {MAX_IMAGE_EDGE} 宽的图必须被 Limits 拒绝"
        );
    }
}
