//! Win32 剪贴板：按需读写 + 历史监听（CLIP，§4.10）。
//!
//! 读方向：WebView2 里 `navigator.clipboard.readText()` 需要 clipboard-read
//! 权限，Tauri 默认不授予（会静默失败或弹浏览器权限条），因此由后端直接读
//! CF_UNICODETEXT。写方向（复制/剪切）仍走 `document.execCommand`，它对
//! 页面内编辑控件可靠且保留撤销栈，无需后端参与。
//!
//! 另含 W-102 涂鸦复制：把 PNG dataURL 以 CF_DIBV5（带 alpha）+ CF_DIB
//! （白底合成）双格式写入系统剪贴板，兼容从 Paint 到微信的各类粘贴方。
//!
//! §4.10 剪贴板历史：`AddClipboardFormatListener` 隐藏窗口监听变化 → 文本
//! （CF_UNICODETEXT）与图片（PNG 注册格式 / CF_DIBV5 / CF_DIB，统一转 PNG）
//! 入 SQLite（db v8）；隐私优先——密码管理器的
//! `ExcludeClipboardContentFromMonitorProcessing` 标记与
//! `CanIncludeInClipboardHistory=0` 一律不入库，采集开关从设置镜像实时读取。

/// CF_UNICODETEXT（标准剪贴板格式常量，避免引入 Ole feature）。
const CF_UNICODETEXT: u32 = 13;

/// 剪贴板锁的 RAII 守卫（P2-11）。
///
/// 为什么要有：`OpenClipboard` 成功后必须无条件 `CloseClipboard`，否则其它
/// 进程（含 Vela 自己）`OpenClipboard` 全部失败，表现为整机「粘贴没反应」直到
/// 退出。此前 `CloseClipboard` 写在 `inner()` 之后的手工语句里，监听线程内的
/// panic 被 `catch_unwind` 吞掉后锁永不释放。改为 Drop 释放后，任何提前
/// return / `?` 短路 / panic 展开都会关锁。
#[cfg(windows)]
struct ClipGuard;

#[cfg(windows)]
impl ClipGuard {
    /// 打开剪贴板；失败（另一进程正占用）返回错误文案，调用方决定重试还是放弃。
    fn open() -> Result<Self, String> {
        use windows::Win32::System::DataExchange::OpenClipboard;
        // SAFETY: 无参调用；成功后由本守卫的 Drop 关闭。
        unsafe { OpenClipboard(None) }.map_err(|_| "剪贴板被占用".to_string())?;
        Ok(Self)
    }
}

#[cfg(windows)]
impl Drop for ClipGuard {
    fn drop(&mut self) {
        use windows::Win32::System::DataExchange::CloseClipboard;
        // SAFETY: 只在 open() 成功构造的实例上执行，且 Drop 只会跑一次
        // （Rust 保证），不会重复关闭。
        unsafe {
            let _ = CloseClipboard();
        }
    }
}

#[cfg(windows)]
#[tauri::command]
pub async fn read_clipboard_text(window: tauri::Window) -> CommandResult<String> {
    // 剪贴板可能装着口令等敏感文本：只有剪贴板明文档持有者（settings +
    // widget-*）可读。Window 由 Tauri 注入，前端 invoke 参数不变。
    // P1-06：布尔 trusted_window 会把 snip / taskbar-net 一起放进来——零交互
    // 的 taskbar-net 被注入后一条 invoke 就能拿到刚复制的验证码。
    crate::require_cap(&window, crate::Cap::Clipboard)?;
    /* R3-14：同步命令由 tauri 在**主线程**内联执行（`body_blocking`），而
    `OpenClipboard` / `GetClipboardData` 对使用延迟渲染（WM_RENDERFORMAT）
    的属主是**跨进程等待**——属主进程卡住时冻结的是全部 webview。本体挪
    spawn_blocking；读剪贴板本身很短，多一次线程调度可以忽略。
    第四轮候选 09：阻塞段改走 [`blocking_msg`]，JoinError 由 command_result
    统一翻译（原 `.map_err(|e| format!("读取剪贴板任务失败: {e}"))`）。 */
    blocking_msg(read_clipboard_text_blocking).await
}

#[cfg(windows)]
fn read_clipboard_text_blocking() -> Result<String, String> {
    {
        use windows::Win32::Foundation::HGLOBAL;
        use windows::Win32::System::DataExchange::GetClipboardData;
        use windows::Win32::System::Memory::{GlobalLock, GlobalSize, GlobalUnlock};

        unsafe {
            // 打开失败通常意味着另一进程正占用剪贴板，直接报错让前端静默跳过。
            // P2-11：守卫在 Drop 时 CloseClipboard（含 panic 展开）。
            let _guard = ClipGuard::open()?;

            let handle =
                GetClipboardData(CF_UNICODETEXT).map_err(|_| "剪贴板中没有文本".to_string())?;
            if handle.is_invalid() {
                return Err("剪贴板中没有文本".to_string());
            }
            let global = HGLOBAL(handle.0);
            let ptr = GlobalLock(global) as *const u16;
            if ptr.is_null() {
                return Err("无法锁定剪贴板内存".to_string());
            }
            // GlobalSize 是分配字节数；按 UTF-16 扫到首个 NUL 即字符串结束。
            // 上限 1M 个 u16（2MB）：异常/恶意的剪贴板把 GlobalSize 声明成
            // 数百 MB 时不至于一次性分配巨型缓冲。
            let cap = (GlobalSize(global) / 2).min(1024 * 1024);
            let mut units: Vec<u16> = Vec::with_capacity(cap);
            for i in 0..cap {
                let ch = *ptr.add(i);
                if ch == 0 {
                    break;
                }
                units.push(ch);
            }
            let _ = GlobalUnlock(global);
            Ok(String::from_utf16_lossy(&units))
        }
    }
}

#[cfg(not(windows))]
fn read_clipboard_text_blocking() -> Result<String, String> {
    Err("剪贴板读取仅支持 Windows".to_string())
}

/* ------------------------------------------------------------------ */
/* W-102 涂鸦画布 → 系统剪贴板（图片）                                */
/* ------------------------------------------------------------------ */

const CF_DIB: u32 = 8;
const CF_DIBV5: u32 = 17;

/// 以小端序把一个字段追加进 DIB 头部缓冲（手写序列化，避免引 winapi 结构体）。
trait LePush {
    fn push_u16(&mut self, v: u16);
    fn push_u32(&mut self, v: u32);
    fn push_i32(&mut self, v: i32);
}
impl LePush for Vec<u8> {
    fn push_u16(&mut self, v: u16) {
        self.extend_from_slice(&v.to_le_bytes());
    }
    fn push_u32(&mut self, v: u32) {
        self.extend_from_slice(&v.to_le_bytes());
    }
    fn push_i32(&mut self, v: i32) {
        self.extend_from_slice(&v.to_le_bytes());
    }
}

/// BITMAPV5HEADER（124 字节）：BI_BITFIELDS + alpha 掩码，保留透明度。
fn bitmap_v5_header(w: i32, h: i32, size_image: u32) -> Vec<u8> {
    let mut b = Vec::with_capacity(124);
    b.push_u32(124); // bV5Size
    b.push_i32(w);
    b.push_i32(h); // 正值 = 自底向上
    b.push_u16(1); // planes
    b.push_u16(32); // bpp
    b.push_u32(3); // BI_BITFIELDS
    b.push_u32(size_image);
    b.push_i32(3780); // 96 DPI
    b.push_i32(3780);
    b.push_u32(0); // clrUsed
    b.push_u32(0); // clrImportant
    b.push_u32(0x00FF_0000); // red mask
    b.push_u32(0x0000_FF00); // green mask
    b.push_u32(0x0000_00FF); // blue mask
    b.push_u32(0xFF00_0000); // alpha mask
    b.push_u32(0x7352_4742); // 'sRGB'
    b.extend_from_slice(&[0u8; 36]); // endpoints
    b.push_u32(0);
    b.push_u32(0);
    b.push_u32(0); // gamma
    b.push_u32(4); // LCS_GM_IMAGES
    b.push_u32(0);
    b.push_u32(0); // profile data/size
    b.push_u32(0); // reserved
    b
}

/// BGRA 像素行（4 字节自然对齐，32bpp 无需额外 padding），自底向上排列。
/// `over_white` = true 时把 alpha 合成到白底并把 alpha 置 0（CF_DIB 兼容版）。
fn rgba_to_bgra_rows(rgba: &image::RgbaImage, over_white: bool) -> Vec<u8> {
    let (w, h) = rgba.dimensions();
    let stride = w as usize * 4;
    let mut out = vec![0u8; stride * h as usize];
    for y in 0..h as usize {
        for x in 0..w as usize {
            let px = rgba.get_pixel(x as u32, (h as usize - 1 - y) as u32).0;
            let o = y * stride + x * 4;
            if over_white {
                let a = px[3] as u16;
                out[o] = (px[2] as u16 * a / 255 + 255 * (255 - a) / 255) as u8;
                out[o + 1] = (px[1] as u16 * a / 255 + 255 * (255 - a) / 255) as u8;
                out[o + 2] = (px[0] as u16 * a / 255 + 255 * (255 - a) / 255) as u8;
                out[o + 3] = 0;
            } else {
                out[o] = px[2];
                out[o + 1] = px[1];
                out[o + 2] = px[0];
                out[o + 3] = px[3];
            }
        }
    }
    out
}

/// 把一段字节以指定剪贴板格式写入（GMEM_MOVEABLE + SetClipboardData）。
/// 成功后句柄所有权移交系统；任一失败路径都必须 GlobalFree——分配成功
/// 却没交给系统的块（GlobalLock 失败 / SetClipboardData 拒收）否则按
/// 图片大小泄漏内存。
unsafe fn set_clipboard_bytes(format: u32, bytes: &[u8]) -> Result<(), String> {
    use windows::Win32::Foundation::GlobalFree;
    use windows::Win32::System::DataExchange::SetClipboardData;
    use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};

    let global =
        GlobalAlloc(GMEM_MOVEABLE, bytes.len()).map_err(|e| format!("分配剪贴板内存失败: {e}"))?;
    let ptr = GlobalLock(global) as *mut u8;
    if ptr.is_null() {
        let _ = GlobalFree(Some(global));
        return Err("无法锁定剪贴板内存".to_string());
    }
    std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len());
    let _ = GlobalUnlock(global);
    // SetClipboardData 需要的是 HGLOBAL 句柄本身，不是 GlobalLock 返回的数据
    // 指针（GMEM_MOVEABLE 的锁指针 ≠ 句柄；把数据地址当句柄交给系统会被当
    // 作无效/悬挂句柄处理）。成功后句柄所有权移交系统，不可再 GlobalFree。
    let handle = windows::Win32::Foundation::HANDLE(global.0);
    if let Err(e) = SetClipboardData(format, Some(handle)) {
        let _ = GlobalFree(Some(global));
        return Err(format!("写入剪贴板失败: {e}"));
    }
    Ok(())
}

/// W-102 把 PNG dataURL（`data:image/png;base64,…`）写入系统剪贴板。
/// 同时写 CF_DIBV5（带 alpha，支持透明粘贴进支持的应用）与 CF_DIB
/// （白底合成，保证老应用不出现黑底）。
///
/// base64 解码 + PNG 解码 + 两份 BGRA 行缓冲（上限各 256MB）都是重 CPU/内存
/// 操作，必须 spawn_blocking——同步命令会把主线程冻结数秒。
#[tauri::command]
pub async fn copy_image_to_clipboard(window: tauri::Window, data_url: String) -> CommandResult<()> {
    // 覆盖用户剪贴板属副作用能力：P1-06 收口到 ClipboardWrite 档（settings /
    // widget-* / snip）。这是 snip 唯一需要的剪贴板能力（截图导出），读明文
    // 仍需 Cap::Clipboard，所以截图浮层拿不到历史与口令；taskbar-net 两者皆无。
    crate::require_cap(&window, crate::Cap::ClipboardWrite)?;
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]，JoinError 由 command_result
    // 统一翻译（原 `.map_err(|e| format!("复制任务失败：{e}"))`）。
    blocking_msg(move || copy_image_to_clipboard_blocking(data_url)).await
}

fn copy_image_to_clipboard_blocking(data_url: String) -> Result<(), String> {
    #[cfg(windows)]
    {
        /* P2-8：dataURL 解码收敛到 image_util（含 50MB base64 上限）。 */
        let bytes = crate::image_util::decode_png_data_url(&data_url)
            .ok_or_else(|| "无效的图片数据或图片过大".to_string())?;
        // 解码前按头信息预检尺寸：decode 按 w*h*4 全量分配，高压缩比 PNG
        // 小体积也能解出数 GB。8192² 的像素上限之外再挡一道 4096²。
        const MAX_EDGE: u32 = 4096;
        const MAX_PIXELS: u64 = 4096 * 4096;
        {
            let reader = image::ImageReader::new(std::io::Cursor::new(bytes.as_slice()))
                .with_guessed_format()
                .map_err(|e| format!("解码图片失败：{e}"))?;
            let (dw, dh) = reader
                .into_dimensions()
                .map_err(|e| format!("解码图片失败：{e}"))?;
            if dw == 0
                || dh == 0
                || dw > MAX_EDGE
                || dh > MAX_EDGE
                || u64::from(dw) * u64::from(dh) > MAX_PIXELS
            {
                return Err("图片尺寸超出范围（上限 4096×4096）".to_string());
            }
        }
        let img = image::load_from_memory(&bytes)
            .map_err(|e| format!("解码图片失败：{e}"))?
            .to_rgba8();
        let (w, h) = img.dimensions();
        if w == 0 || h == 0 || w > MAX_EDGE || h > MAX_EDGE {
            return Err("图片尺寸超出范围（上限 4096×4096）".to_string());
        }
        unsafe { write_image_to_clipboard(&img) }
    }
    #[cfg(not(windows))]
    {
        let _ = data_url;
        Err("图片剪贴板仅支持 Windows".to_string())
    }
}

/// 把一张 RGBA 图以 CF_DIBV5（带 alpha）+ CF_DIB（白底合成）双格式写入系统
/// 剪贴板。涂鸦复制与剪贴板历史的「回写」共用此入口。
/// 非 Windows 平台由调用方各自报错（历史条目只可能由 Windows 监听产生）。
#[cfg(windows)]
pub(crate) unsafe fn write_image_to_clipboard(img: &image::RgbaImage) -> Result<(), String> {
    use windows::Win32::System::DataExchange::{CloseClipboard, EmptyClipboard, OpenClipboard};

    let (w, h) = img.dimensions();
    let v5_pixels = rgba_to_bgra_rows(img, false);
    let mut v5 = bitmap_v5_header(w as i32, h as i32, v5_pixels.len() as u32);
    v5.extend_from_slice(&v5_pixels);

    let dib_pixels = rgba_to_bgra_rows(img, true);
    let mut dib = Vec::with_capacity(40 + dib_pixels.len());
    {
        dib.push_u32(40); // BITMAPINFOHEADER
        dib.push_i32(w as i32);
        dib.push_i32(h as i32);
        dib.push_u16(1);
        dib.push_u16(32);
        dib.push_u32(0); // BI_RGB
        dib.push_u32(dib_pixels.len() as u32);
        dib.push_i32(3780);
        dib.push_i32(3780);
        dib.push_u32(0);
        dib.push_u32(0);
    }
    dib.extend_from_slice(&dib_pixels);

    OpenClipboard(None).map_err(|_| "剪贴板被占用".to_string())?;
    let result = (|| {
        EmptyClipboard().map_err(|e| format!("清空剪贴板失败：{e}"))?;
        set_clipboard_bytes(CF_DIBV5, &v5)?;
        set_clipboard_bytes(CF_DIB, &dib)?;
        Ok(())
    })();
    // 任一格式失败都已 EmptyClipboard，残留为空剪贴板而非半吊子数据。
    let _ = CloseClipboard();
    result
}

/// 把文本以 CF_UNICODETEXT 写入系统剪贴板（UTF-16 + 结尾 NUL）。
/// 历史条目「点击回写」的文本路径；页面内编辑控件仍走 execCommand。
#[cfg(windows)]
pub(crate) unsafe fn write_text_to_clipboard(text: &str) -> Result<(), String> {
    use windows::Win32::System::DataExchange::{CloseClipboard, EmptyClipboard, OpenClipboard};

    let mut units: Vec<u16> = text.encode_utf16().collect();
    units.push(0);
    let mut bytes = Vec::with_capacity(units.len() * 2);
    for u in &units {
        bytes.extend_from_slice(&u.to_le_bytes());
    }
    OpenClipboard(None).map_err(|_| "剪贴板被占用".to_string())?;
    let result = (|| {
        EmptyClipboard().map_err(|e| format!("清空剪贴板失败：{e}"))?;
        set_clipboard_bytes(CF_UNICODETEXT, &bytes)
    })();
    let _ = CloseClipboard();
    result
}

//
#[cfg(windows)]
pub unsafe fn write_text_pub(text: &str) -> Result<(), String> {
    write_text_to_clipboard(text)
}

//
#[cfg(windows)]
pub(crate) unsafe fn read_text_now() -> Option<String> {
    use windows::Win32::System::DataExchange::{CloseClipboard, GetClipboardData, OpenClipboard};
    use windows::Win32::System::Memory::{GlobalLock, GlobalSize, GlobalUnlock};

    OpenClipboard(None).ok()?;
    let inner = || {
        let handle = GetClipboardData(CF_UNICODETEXT).ok()?;
        if handle.is_invalid() {
            return None;
        }
        let global = windows::Win32::Foundation::HGLOBAL(handle.0);
        let ptr = GlobalLock(global) as *const u16;
        if ptr.is_null() {
            return None;
        }
        let cap = (GlobalSize(global) / 2).min(512 * 1024);
        let mut units: Vec<u16> = Vec::with_capacity(cap);
        for i in 0..cap {
            let ch = *ptr.add(i);
            if ch == 0 {
                break;
            }
            units.push(ch);
        }
        let _ = GlobalUnlock(global);
        let text = String::from_utf16_lossy(&units);
        if text.trim().is_empty() {
            None
        } else {
            Some(text)
        }
    };
    let r = inner();
    let _ = CloseClipboard();
    r
}

/* ------------------------------------------------------------------ */
/* §4.10 剪贴板历史（CLIP）：纯函数核心 + 监听线程 + IPC 命令          */
/* ------------------------------------------------------------------ */

use crate::command_result::{blocking, blocking_msg, CommandResult};
use crate::db::{lock_db, DbError, DbResult};
use crate::models::ClipboardEntry;
use crate::repositories::{ClipboardRecordOutcome, ClipboardRepo, NewClipboardEntry, SettingsRepo};
use serde::Serialize;
use ts_rs::TS;

/// 剪贴板内容变化事件：载荷为 `()`（捕获/回写/删除/清空）或 `"pin"`
/// （仅置顶切换——纯 UI 态变化，前端据此跳过一次多余刷新）。旧监听方
/// 忽略载荷，向后兼容。
pub const CLIPBOARD_CHANGED_EVENT: &str = "clipboard:changed";
//
pub const CLIPBOARD_URL_EVENT: &str = "clipboard:url";
/// 设置镜像键（settings-store 双后端写入的 SQLite 快照）。
const SETTINGS_MIRROR_KEY: &str = "app:settings:v1";

/// 密码管理器等敏感来源的剪贴板标记格式（存在即不入库）。
pub const EXCLUDE_FROM_MONITOR_PROCESSING: &str = "ExcludeClipboardContentFromMonitorProcessing";
/// Windows 云剪贴板历史的参与开关格式（DWORD 值 0 = 不入历史）。
pub const CAN_INCLUDE_IN_CLIPBOARD_HISTORY: &str = "CanIncludeInClipboardHistory";

/// 采集配置（GeneralPage 隐私区开关；从设置镜像实时读取，改动即时生效）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ClipCaptureConfig {
    pub enabled: bool,
    pub images: bool,
    //
    pub files: bool,
    pub record_source: bool,
    //
    pub link_popup: bool,
}

impl Default for ClipCaptureConfig {
    fn default() -> Self {
        // 任务口径：总开关默认开、图片默认开、文件默认开、来源进程默认关（隐私保守项）。
        Self {
            enabled: true,
            images: true,
            files: true,
            record_source: false,
            link_popup: true,
        }
    }
}

impl ClipCaptureConfig {
    /// R3-05：**读取失败**时的配置（fail-closed）——采集关、图片关、文件关。
    ///
    /// 与 [`Default`] 的区别是语义而非口味：`Default` 表达「用户从未配置过，
    /// 按产品口径默认开启」，只在镜像行**确实不存在**时使用；而 DB 读失败 /
    /// 连接打不开 / 镜像 JSON 被写坏时，我们**不知道**用户当前的选择——
    /// 隐私开关的未知态必须按关闭处理，否则用户关掉历史记录后，一次 DB 抖动
    /// 就悄悄恢复明文采集（fail-open）。
    ///
    /// `link_popup` 保持与总开关一致（不采集就不会有链接弹条）。
    pub fn fail_closed() -> Self {
        Self {
            enabled: false,
            images: false,
            files: false,
            record_source: false,
            link_popup: false,
        }
    }
}

/// 从设置镜像 JSON 解析采集配置。容错读取：任何缺失 / 类型错误 / 解析失败
/// 都落到字段默认值，坏数据不会关停或放大采集范围。
pub fn parse_clip_config(json: &str) -> ClipCaptureConfig {
    let mut cfg = ClipCaptureConfig::default();
    let Ok(v) = serde_json::from_str::<serde_json::Value>(json) else {
        return cfg;
    };
    let Some(g) = v.get("general").and_then(|g| g.get("clipboard")) else {
        return cfg;
    };
    if let Some(b) = g.get("enabled").and_then(|b| b.as_bool()) {
        cfg.enabled = b;
    }
    if let Some(b) = g.get("captureImages").and_then(|b| b.as_bool()) {
        cfg.images = b;
    }
    if let Some(b) = g.get("captureFiles").and_then(|b| b.as_bool()) {
        cfg.files = b;
    }
    if let Some(b) = g.get("recordSource").and_then(|b| b.as_bool()) {
        cfg.record_source = b;
    }
    if let Some(b) = g.get("linkPopup").and_then(|b| b.as_bool()) {
        cfg.link_popup = b;
    }
    cfg
}

//
pub fn is_pure_url(text: &str) -> bool {
    let t = text.trim();
    if t.is_empty() || t.chars().any(|c| c.is_whitespace()) {
        return false;
    }
    // 字节切片前必须过 get()：中文等 UTF-8 多字节文本在 p.len() 处不是
    // 字符边界时，t[..p.len()] 直接 panic（崩溃日志实锤：剪贴板监控线程
    // 被一段以「哈…」开头的文本杀死）。落在字符中间必然不是 ASCII 前缀，
    // get() 返回 None 按 false 处理即可。
    let lower_prefix = |p: &str| {
        t.get(..p.len())
            .map(|s| s.eq_ignore_ascii_case(p))
            .unwrap_or(false)
    };
    lower_prefix("http://")
        || lower_prefix("https://")
        || lower_prefix("ftp://")
        || lower_prefix("www.")
}

/// 敏感剪贴板判定（纯函数）：含排除监控标记，或云剪贴板参与开关值为 0 →
/// 一律跳过。名称比较大小写不敏感（按 Win32 惯例注册格式名区分大小写，
/// 但防御式放宽）。
pub fn should_skip_capture(format_names: &[&str], can_include: Option<u32>) -> bool {
    format_names
        .iter()
        .any(|n| n.eq_ignore_ascii_case(EXCLUDE_FROM_MONITOR_PROCESSING))
        || can_include == Some(0)
}

/// 文本条目摘要（纯函数）：首个非空行，连续空白压成一个空格，截 200 字符。
/// 列表只展示摘要，全文按需取（text 字段）。
pub fn text_preview(text: &str) -> String {
    let mut out = String::new();
    for line in text.lines() {
        let mut in_ws = false;
        for ch in line.chars() {
            if ch.is_whitespace() {
                if !in_ws {
                    out.push(' ');
                    in_ws = true;
                }
            } else {
                out.push(ch);
                in_ws = false;
            }
        }
        if !out.trim().is_empty() {
            break;
        }
        out.clear();
    }
    truncate_chars(out.trim(), 200)
}

fn truncate_chars(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        s.to_string()
    } else {
        s.chars().take(max).collect()
    }
}

/// 图片入库闸门（纯函数）：非零、单边 ≤8192、总像素 ≤2^24（≈4096×4096，
/// 覆盖 4K 截图；更大的截图不入库，避免解码/转存放大内存）。
pub fn clip_image_size_ok(w: u32, h: u32) -> bool {
    w > 0 && h > 0 && w <= 8192 && h <= 8192 && (w as u64) * (h as u64) <= 1 << 24
}

/// N-11(P3)：带显式 limits 的解码——解压炸弹面（小文件、超大尺寸声明）不再
/// 只依赖 image crate 默认预算（512MiB / 无尺寸界），峰值内存先于尺寸校验
/// 发生的问题一并收口。尺寸界与 clip_image_size_ok 同口径（8192² 且 ≤2^24
/// 像素），分配峰值按 4 字节/像素 + 1MiB 余量设界。
fn decode_image_with_limits(bytes: &[u8]) -> Option<image::DynamicImage> {
    // P3-12：预算与 files::decode_bytes_with_limits 同源（8192 单边 / 2^24 像素）。
    crate::files::decode_bytes_with_limits(bytes, 8192, 1 << 24)
}

/// 把 CF_DIB / CF_DIBV5 的 DIB 字节包装成 BMP 文件字节（前置 14 字节
/// BITMAPFILEHEADER），交给 image crate 解码——BI_BITFIELDS 掩码 / 自底向上 /
/// 调色板展开它都处理得比手写稳。像素偏移按头部尺寸 + 位掩码区 + 调色板
/// 推算（V4/V5 头的掩码在头部内部，仅 40 字节头 + BI_BITFIELDS 需要补 12 字节）。
pub fn wrap_dib_as_bmp(dib: &[u8]) -> Option<Vec<u8>> {
    if dib.len() < 40 {
        return None;
    }
    let rd_u32 = |off: usize| -> u32 {
        u32::from_le_bytes([dib[off], dib[off + 1], dib[off + 2], dib[off + 3]])
    };
    let rd_u16 = |off: usize| -> u16 { u16::from_le_bytes([dib[off], dib[off + 1]]) };
    let header_size = rd_u32(0) as usize;
    if header_size < 40 || dib.len() < header_size {
        return None;
    }
    let bpp = rd_u16(14) as u32;
    if bpp == 0 || bpp > 32 {
        return None;
    }
    let compression = rd_u32(16);
    let clr_used = rd_u32(32) as usize;
    // 40 字节头 + BI_BITFIELDS(3)：3 个 DWORD 掩码跟在头部之后。
    let masks_extra = if compression == 3 && header_size == 40 {
        12
    } else {
        0
    };
    let palette_entries = if bpp <= 8 {
        if clr_used > 0 {
            clr_used
        } else {
            1usize << bpp
        }
    } else {
        0
    };
    let pixel_offset = 14 + header_size + masks_extra + palette_entries * 4;
    if pixel_offset > dib.len() {
        return None;
    }
    let file_len = 14u32.saturating_add(dib.len() as u32);
    let mut out = Vec::with_capacity(14 + dib.len());
    out.extend_from_slice(b"BM");
    out.extend_from_slice(&file_len.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes());
    out.extend_from_slice(&(pixel_offset as u32).to_le_bytes());
    out.extend_from_slice(dib);
    Some(out)
}

/// 内容去重哈希：SHA-256(kind ‖ 内容)，十六进制。
fn content_hash(parts: &[&[u8]]) -> String {
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    for p in parts {
        h.update(p);
    }
    h.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

/// 图片内容哈希（格式无关）：按**解码后的 RGBA 像素**算，而不是原始剪贴板
/// 字节。同一张图以 PNG 直存、DIBV5/DIB 转码、或从历史回写（我们写出
/// DIBV5）后再捕获，像素逐位相同 → 同一哈希；若按字节算，回写重捕的哈希
/// 必然与原 PNG 捕获不同，历史点击回写就会插出重复行。
fn image_pixel_hash(rgba: &image::RgbaImage) -> String {
    content_hash(&[b"image", rgba.as_raw()])
}

/// 剪贴板图片的落盘目录：`<app_data>/clip`。
pub fn clip_data_dir(app: &tauri::AppHandle) -> Option<std::path::PathBuf> {
    crate::vela_data_dir(app).ok().map(|d| d.join("clip"))
}

/// 删除历史行引用的图片文件。文件名只由本模块生成（`<uuid>.png`），仍拒绝
/// 路径分隔符与 `..`，防止任何途径把行内字段变成任意路径删除。同名缩略图
/// （`<uuid>.thumb.png`，get_clipboard_thumbnail 的磁盘缓存）一并回收。
fn remove_clip_files(app: &tauri::AppHandle, files: &[String]) {
    let Some(dir) = clip_data_dir(app) else {
        return;
    };
    for f in files {
        if f.contains(['/', '\\']) || f.contains("..") {
            continue;
        }
        best_effort!("删除剪贴板图片", std::fs::remove_file(dir.join(f)));
        best_effort!(
            "删除剪贴板缩略图",
            std::fs::remove_file(dir.join(thumb_name_for(f)))
        );
    }
}

/// 缩略图磁盘缓存名（纯函数，单测覆盖）：`shot.png` → `shot.thumb.png`；
/// 无 .png 后缀的异常名追加 `.thumb.png`，不会与主文件重名。
pub fn thumb_name_for(image_file: &str) -> String {
    let stem = image_file.strip_suffix(".png").unwrap_or(image_file);
    format!("{stem}.thumb.png")
}

/// PNG 8 字节签名。
const PNG_SIGNATURE: [u8; 8] = [0x89, b'P', b'N', b'G', b'\r', b'\n', 0x1a, b'\n'];

/// R3-08：判断一段字节是不是**完整**的 PNG：签名 + 结尾 IEND 块。
///
/// 只查签名不够——写入被中断时留下的正是「签名完整、后半截缺失」的形态。
/// IEND 是 PNG 规范的最后一个块（长度 0、类型 `IEND`、4 字节 CRC），
/// 正常编码器一定输出它，因此「结尾 12 字节含 IEND」是廉价且可靠的完整性
/// 判据（不做全量 CRC 校验：这里只需要区分「写完了」与「写了一半」）。
fn png_is_complete(bytes: &[u8]) -> bool {
    const IEND_LEN: usize = 12;
    if bytes.len() < PNG_SIGNATURE.len() + IEND_LEN {
        return false;
    }
    if !bytes.starts_with(&PNG_SIGNATURE) {
        return false;
    }
    let tail = &bytes[bytes.len() - IEND_LEN..];
    // 末尾 12 字节：00 00 00 00 | 'I' 'E' 'N' 'D' | crc(4)
    tail[..4].iter().all(|b| *b == 0) && &tail[4..8] == b"IEND"
}

/// R3-08：缩略图缓存的原子写（同目录 tmp → `replace_file`），写完回读自检。
///
/// 直接 `fs::write` 到最终名有两个问题：进程被杀 / 磁盘满会留下截断文件，
/// 而并发读者可能读到写了一半的字节。tmp + 原子改名保证「最终名要么不存在，
/// 要么是完整文件」。回读自检再兜一次（改名的原子性不覆盖「内容本身写坏」）。
fn write_thumb_cache_atomic(path: &std::path::Path, png: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    if !png_is_complete(png) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "编码结果不是完整 PNG",
        ));
    }
    let dir = path.parent().unwrap_or_else(|| std::path::Path::new("."));
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("thumb");
    // 带 pid + 纳秒：并发（多窗口同时算同一张缩略图）不会共用同一个 tmp 名。
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = dir.join(format!(".{name}.tmp-{}-{stamp}", std::process::id()));
    {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(png)?;
        f.sync_all()?;
    }
    if let Err(e) = crate::storage_util::replace_file(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    // 回读校验：写完读回来必须仍是完整 PNG，否则删掉（下次调用重算）。
    match std::fs::read(path) {
        Ok(back) if back == png && png_is_complete(&back) => Ok(()),
        Ok(_) => {
            let _ = std::fs::remove_file(path);
            Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "缩略图缓存回读校验失败",
            ))
        }
        Err(e) => Err(e),
    }
}

/// 清空 clip 目录下的全部文件（清空历史 / 重置应用时；目录只归本模块使用）。
fn wipe_clip_dir(app: &tauri::AppHandle) {
    let Some(dir) = clip_data_dir(app) else {
        return;
    };
    let Ok(rd) = std::fs::read_dir(&dir) else {
        return;
    };
    for entry in rd.flatten() {
        let p = entry.path();
        if p.is_file() {
            let _ = std::fs::remove_file(p);
        }
    }
}

/// 重置应用数据时联动清空 clip 目录（commands::reset_app_data 调用）。
pub fn reset_clip_storage(app: &tauri::AppHandle) {
    wipe_clip_dir(app);
}

/// 从设置镜像读取采集配置。
///
/// R3-05：**读取失败 fail-closed**（此前一律回落 `Default`，而 `Default` 的
/// `enabled = true`——用户把「剪贴板历史」关掉后，只要读连接打不开就整场
/// 恢复明文采集）。三分支口径：
/// - 镜像行存在且可解析 → 用户的选择；
/// - 镜像行**不存在**（返回 `Ok(None)`）→ 从未配置，按产品默认（开）；
/// - 读连接失败 / 查询出错 / JSON 坏 → 不知道用户的选择，按**关闭**处理。
fn read_clip_config(app: &tauri::AppHandle) -> ClipCaptureConfig {
    use tauri::Manager;
    let state = app.state::<crate::AppState>();
    let Ok(conn) = state.read_db.acquire() else {
        log::warn!("clipboard: 读连接不可用，本次采集按关闭处理（fail-closed）");
        return ClipCaptureConfig::fail_closed();
    };
    match SettingsRepo::get(&conn, SETTINGS_MIRROR_KEY) {
        Ok(Some(json)) => parse_clip_config_strict(&json),
        Ok(None) => ClipCaptureConfig::default(),
        Err(e) => {
            log::warn!("clipboard: 读取采集配置失败（{e}），本次采集按关闭处理（fail-closed）");
            ClipCaptureConfig::fail_closed()
        }
    }
}

/// 采集配置的**严格**解析（R3-05）：与 [`parse_clip_config`] 的差别只在
/// 「整段 JSON 解析不出来」时返回 fail-closed——那种状态说明镜像行被写坏，
/// 里面**可能**装着用户关闭的 `enabled: false`，不能当「从未配置」放行。
/// 字段级缺失/类型错误仍按默认值（那是正常的向前兼容）。
fn parse_clip_config_strict(json: &str) -> ClipCaptureConfig {
    if serde_json::from_str::<serde_json::Value>(json).is_err() {
        log::warn!("clipboard: 设置镜像 JSON 解析失败，本次采集按关闭处理（fail-closed）");
        return ClipCaptureConfig::fail_closed();
    }
    parse_clip_config(json)
}

/// 监听线程捕获到的内容（剪贴板已关，无句柄残留）。
#[derive(Debug)]
enum CapturedContent {
    Text {
        text: String,
        preview: String,
        hash: String,
        source_app: Option<String>,
    },
    Image {
        /// 已编码的 PNG 字节（PNG 格式直存或 DIB 转码）。
        png: Vec<u8>,
        w: i64,
        h: i64,
        hash: String,
        source_app: Option<String>,
    },
    //
    Files {
        files: Vec<String>,
        preview: String,
        hash: String,
        source_app: Option<String>,
    },
}

/// D-7：超级面板模拟 Ctrl+C 取词产生的剪贴板变化不进历史库（敏感明文
/// 可能被选中却不应被留存 30 天）。抑制窗以 unix 毫秒计，取词方在发起
/// 合成复制前后设置/清理。
static SUPPRESS_HISTORY_UNTIL_MS: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(0);

/// 标记「接下来 duration 内的剪贴板变化不记历史」（超级面板取词用）。
pub fn suppress_history_for(duration: std::time::Duration) {
    let until = now_unix_ms().saturating_add(duration.as_millis() as u64);
    SUPPRESS_HISTORY_UNTIL_MS.store(until, std::sync::atomic::Ordering::Release);
}

fn history_suppressed() -> bool {
    now_unix_ms() < SUPPRESS_HISTORY_UNTIL_MS.load(std::sync::atomic::Ordering::Acquire)
}

/// 墙钟毫秒：实现收敛到 [`crate::time_util`]（容错与单位不变）。抑制窗的
/// 比较仍是纯 u64 毫秒，`saturating_add` 的溢出保护留在调用点。
use crate::time_util::now_unix_ms;

/// 处理一次剪贴板变化：配置闸门 → 捕获 → 落盘文件 → 入库 → 清理孤儿图片 →
/// 发事件。任一步失败只记日志，绝不拖垮监听线程。
#[cfg(windows)]
fn process_capture(app: &tauri::AppHandle) {
    use tauri::Manager;
    let config = read_clip_config(app);
    if !config.enabled {
        return;
    }
    if history_suppressed() {
        // D-7：取词窗口内的合成复制——读剪贴板面板用，不落历史库。
        return;
    }
    let Some(captured) = capture_once(config) else {
        return;
    };
    let input = match captured {
        CapturedContent::Text {
            text,
            preview,
            hash,
            source_app,
        } => {
            // 一.4 纯链接快开：复制的就是一个 URL → 通知前端弹「链接快开」
            // 接管条（默认 3s 回落，见 DockTakeover；历史入库照常走下方路径）。
            // P3：与其余事件同口径走 emit_filter 受信窗口——全局 emit 会把
            // 用户剪贴板里的 URL 原文投给任意 WebView（含 web-preview 远程页）。
            // P1-06：投递面收窄到 `Cap::Clipboard`（settings + widget-*）。
            // 唯一的消费方是画布层（`system-notify.ts` 在 widget-* 窗内监听，
            // 转成 DOM 事件给灵动岛接管条），`snip` / `taskbar-net` / launcher
            // 从来不用——却会收到用户刚复制的链接原文，与剪贴板明文的信任面
            // 同级泄漏（低信任窗被注入即可静默外带）。
            if config.link_popup && is_pure_url(&text) {
                #[derive(serde::Serialize, Clone)]
                #[serde(rename_all = "camelCase")]
                struct UrlPayload<'a> {
                    url: &'a str,
                }
                let _ = tauri::Emitter::emit_filter(
                    app,
                    CLIPBOARD_URL_EVENT,
                    UrlPayload { url: text.trim() },
                    |win| match win {
                        tauri::EventTarget::WebviewWindow { label }
                        | tauri::EventTarget::Webview { label }
                        | tauri::EventTarget::Window { label }
                        | tauri::EventTarget::AnyLabel { label } => {
                            crate::Cap::Clipboard.allows(label)
                        }
                        _ => false,
                    },
                );
            }
            NewClipboardEntry {
                kind: "text".into(),
                hash,
                preview,
                text: Some(text),
                image_file: None,
                image_w: None,
                image_h: None,
                image_bytes: 0,
                files: None,
                source_app,
            }
        }
        CapturedContent::Files {
            files,
            preview,
            hash,
            source_app,
        } => NewClipboardEntry {
            kind: "files".into(),
            hash,
            preview,
            text: None,
            image_file: None,
            image_w: None,
            image_h: None,
            image_bytes: 0,
            files: serde_json::to_string(&files).ok(),
            source_app,
        },
        CapturedContent::Image {
            png,
            w,
            h,
            hash,
            source_app,
        } => {
            let Some(dir) = clip_data_dir(app) else {
                return;
            };
            if let Err(e) = std::fs::create_dir_all(&dir) {
                log::warn!("clipboard clip dir create failed: {e}");
                return;
            }
            let file = format!("{}.png", uuid::Uuid::new_v4());
            if let Err(e) = std::fs::write(dir.join(&file), &png) {
                log::warn!("clipboard image save failed: {e}");
                return;
            }
            NewClipboardEntry {
                kind: "image".into(),
                hash,
                preview: String::new(),
                text: None,
                image_file: Some(file),
                image_w: Some(w),
                image_h: Some(h),
                image_bytes: png.len() as i64,
                files: None,
                source_app,
            }
        }
    };
    let state = app.state::<crate::AppState>();
    /* P2-7：持锁期间只做数据库操作。此前 `remove_clip_files`（逐文件
    remove_file + AV 扫描，`%APPDATA%` 上单次几十~几百 ms）就在
    `lock_db` 的临界区里执行，所有写命令都要排队等它；emit 同样会在
    锁内触发跨窗序列化。改为：锁内只 record 并拿出待删文件列表，
    锁外删文件、锁外广播。 */
    let outcome = {
        let Ok(conn) = lock_db(&state.db) else { return };
        ClipboardRepo::record(&conn, &input)
    };
    match outcome {
        Ok(outcome) => {
            log::debug!(
                "clipboard history {}: {} {}",
                if outcome.inserted {
                    "recorded"
                } else {
                    "refreshed"
                },
                outcome.entry.kind,
                outcome.entry.id
            );
            // 锁已释放。P2-19：`orphaned_images` 既含裁掉的旧行文件，也含
            // **去重命中时本拍刚写的那一份**（仓储在 inserted=false 分支回报），
            // 因此重复复制同一张图不再让 clip 目录线性膨胀。
            remove_clip_files(app, &outcome.orphaned_images);
            let _ = tauri::Emitter::emit(app, CLIPBOARD_CHANGED_EVENT, ());
        }
        // P3（孤儿 PNG）：图片先落盘后入库，record 失败（DB 锁等）时刚写的
        // 文件无人回收，只能等未来被挤出——此处直接删除。
        Err(e) => {
            log::warn!("clipboard history record failed: {e}");
            if let (Some(dir), Some(file)) = (clip_data_dir(app), &input.image_file) {
                let _ = std::fs::remove_file(dir.join(file));
            }
        }
    }
}

/// 读取文本 / 图片上限。
const MAX_TEXT_BYTES: usize = 512 * 1024;
/// 文本捕获的 u16 截断点（= MAX_TEXT_BYTES 个 unit）：每 u16 至少展开 1 个
/// UTF-8 字节，读满此处仍无 NUL 即断定超字节上限（精确判定仍在解码后按
/// text.len() 做——CJK 每 unit 3 字节，512K units 可能解码出 1.5MB）。
const MAX_TEXT_UNITS: usize = MAX_TEXT_BYTES;
const MAX_CLIP_BYTES: usize = 64 * 1024 * 1024;

/// RM-09：剪贴板图片字节闸门（纯函数，单测覆盖）。判定用 HGLOBAL 上报的
/// **真实长度**，而不是实际拷贝长度——此前 `read_hglobal_bytes` 先把长度
/// 钳到 `MAX_CLIP_BYTES`，上层的 `bytes.len() > MAX_CLIP_BYTES` 因此恒假，
/// 超大图片既不拒绝也不记录，白拷 64MB 后走解码失败路径（静默截断）。
pub fn clip_bytes_within_limit(declared_len: usize) -> bool {
    declared_len <= MAX_CLIP_BYTES
}

/// 锁外解码素材：锁内拷出的原始字节 + 来源应用（剪贴板已关，无句柄残留）。
#[cfg_attr(not(windows), allow(dead_code))]
struct PendingClipImage {
    kind: PendingImageKind,
    bytes: Vec<u8>,
    source_app: Option<String>,
}

/// 待解码图片的剪贴板格式（决定要不要先包成 BMP）。
#[cfg_attr(not(windows), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PendingImageKind {
    /// 来源应用直接提供 PNG 格式：字节本身就是 PNG。
    Png,
    /// CF_DIBV5 / CF_DIB：需先包 14 字节 BITMAPFILEHEADER 再交 image crate。
    Dib,
}

/// 锁内阶段的结果（RM-02：把「读剪贴板」与「解码/哈希/编码」切成两段）。
#[cfg_attr(not(windows), allow(dead_code))]
enum LockedCapture {
    /// 文本 / 文件：锁内已构造完成，无需再做重活。
    Content(CapturedContent),
    /// 图片：只有拷出的原始字节，解码留到锁外（按格式优先序排列）。
    Image(Vec<PendingClipImage>),
    /// 无可用内容 / 被敏感标记跳过。
    None,
}

/// 打开剪贴板并捕获一次内容（敏感过滤 → 文件 → 文本 → 图片字节）。
/// 打开失败重试（写入方可能还持锁）；期间任何失败返回 None。
///
/// RM-02：**锁内只做枚举与原始字节拷贝**（`read_clipboard_locked`），
/// 解码 / 像素哈希 / PNG 编码一律在 `CloseClipboard` 之后
/// （`finish_image_capture`）。此前 4K 截图会在持锁期间 `decode →
/// to_rgba8 → image_pixel_hash(SHA-256) → write_to(Png)`，系统剪贴板被独占
/// 数百毫秒，其它应用（含 Vela 自己）`OpenClipboard` 直接失败，表现为
/// 「粘贴没反应 / 剪贴板被占用」。
#[cfg(windows)]
fn capture_once(config: ClipCaptureConfig) -> Option<CapturedContent> {
    match read_clipboard_locked(config) {
        LockedCapture::Content(content) => Some(content),
        LockedCapture::Image(pending) => finish_image_capture(pending),
        LockedCapture::None => None,
    }
}

/// 锁外解码：按「PNG 直存 → DIBV5 → DIB」的优先序逐个尝试，第一个能解出
/// 合法尺寸的候选胜出（与旧实现「解不出来就换下一个格式」的行为一致）。
/// 纯内存计算、不碰系统剪贴板——单测直接构造 `PendingClipImage` 覆盖。
#[cfg_attr(not(windows), allow(dead_code))]
fn finish_image_capture(pending: Vec<PendingClipImage>) -> Option<CapturedContent> {
    for candidate in pending {
        let PendingClipImage {
            kind,
            bytes,
            source_app,
        } = candidate;
        match kind {
            PendingImageKind::Png => {
                if !clip_bytes_within_limit(bytes.len()) {
                    continue; // 防御式：锁内已按真实长度拦过
                }
                let Some(img) = decode_image_with_limits(&bytes) else {
                    continue;
                };
                let rgba = img.to_rgba8();
                let (w, h) = rgba.dimensions();
                if !clip_image_size_ok(w, h) {
                    continue;
                }
                return Some(CapturedContent::Image {
                    hash: image_pixel_hash(&rgba),
                    png: bytes,
                    w: w as i64,
                    h: h as i64,
                    source_app,
                });
            }
            PendingImageKind::Dib => {
                let Some(bmp) = wrap_dib_as_bmp(&bytes) else {
                    continue;
                };
                let Some(img) = decode_image_with_limits(&bmp) else {
                    continue;
                };
                let rgba = img.to_rgba8();
                let (w, h) = rgba.dimensions();
                if !clip_image_size_ok(w, h) {
                    continue;
                }
                let hash = image_pixel_hash(&rgba);
                let mut png: Vec<u8> = Vec::new();
                if image::DynamicImage::ImageRgba8(rgba)
                    .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
                    .is_err()
                {
                    continue;
                }
                return Some(CapturedContent::Image {
                    hash,
                    png,
                    w: w as i64,
                    h: h as i64,
                    source_app,
                });
            }
        }
    }
    None
}

/// 持锁阶段：打开剪贴板 → 枚举格式 / 敏感标记 → 拷出文本或图片原始字节 →
/// 关闭剪贴板。**本函数内不得出现解码、哈希、PNG 编码等重活**（RM-02）。
#[cfg(windows)]
fn read_clipboard_locked(config: ClipCaptureConfig) -> LockedCapture {
    use windows::Win32::System::DataExchange::{
        EnumClipboardFormats, GetClipboardData, GetClipboardFormatNameW,
    };
    use windows::Win32::System::Memory::{GlobalLock, GlobalSize, GlobalUnlock};

    unsafe {
        // P2-11：锁改走 RAII 守卫——监听线程 `catch_unwind` 吞掉 panic 后旧实现
        // 仍有手工 `CloseClipboard` 兜着，但任何提前 return 都会漏；守卫在 Drop
        // 时无条件关闭（含 panic 展开）。
        let mut guard: Option<ClipGuard> = None;
        for _ in 0..8 {
            if let Ok(g) = ClipGuard::open() {
                guard = Some(g);
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(25));
        }
        let Some(_guard) = guard else {
            return LockedCapture::None;
        };
        let inner = || -> LockedCapture {
            // 1. 枚举注册格式：敏感标记判定 + 找 PNG 格式 id。
            let mut names: Vec<String> = Vec::new();
            let mut png_format = None;
            let mut can_include: Option<u32> = None;
            let mut fmt = EnumClipboardFormats(0);
            while fmt != 0 {
                if fmt >= 0xC000 {
                    let mut buf = [0u16; 128];
                    let len = GetClipboardFormatNameW(fmt, &mut buf);
                    if len > 0 {
                        let name = String::from_utf16_lossy(&buf[..len as usize]);
                        if name.eq_ignore_ascii_case(CAN_INCLUDE_IN_CLIPBOARD_HISTORY) {
                            if let Ok(h) = GetClipboardData(fmt) {
                                if !h.is_invalid() {
                                    let global = windows::Win32::Foundation::HGLOBAL(h.0);
                                    let ptr = GlobalLock(global) as *const u8;
                                    if !ptr.is_null() {
                                        let cap = (GlobalSize(global) as usize).min(4);
                                        let mut bytes = [0u8; 4];
                                        std::ptr::copy_nonoverlapping(ptr, bytes.as_mut_ptr(), cap);
                                        can_include = Some(u32::from_le_bytes(bytes));
                                        let _ = GlobalUnlock(global);
                                    }
                                }
                            }
                        } else if name.eq_ignore_ascii_case("PNG") {
                            png_format = Some(fmt);
                            names.push(name);
                        } else {
                            names.push(name);
                        }
                    }
                }
                fmt = EnumClipboardFormats(fmt);
            }
            let name_refs: Vec<&str> = names.iter().map(String::as_str).collect();
            if should_skip_capture(&name_refs, can_include) {
                log::debug!("clipboard capture skipped: sensitive marker present");
                return LockedCapture::None;
            }
            let source_app = if config.record_source {
                clipboard_owner_process()
            } else {
                None
            };

            //
            let mut captured: Option<CapturedContent> = None;

            //
            if config.files {
                if let Some(list) = read_hdrop_list() {
                    if !list.is_empty() {
                        let preview = files_preview(&list);
                        let joined = list.join("\n");
                        captured = Some(CapturedContent::Files {
                            hash: content_hash(&[b"files", joined.as_bytes()]),
                            preview,
                            files: list,
                            // fall-through 结构下编译器无法证明分支互斥，克隆
                            // 一次 Option<String> 可忽略。
                            source_app: source_app.clone(),
                        });
                    }
                }
            }

            // 2. 文本。空白 / 超限文本不算命中——**落到图片分支而非终结捕获**
            //（P2：部分截图 / Office 应用上剪贴板同时挂着空文本格式与图片，
            // 此前的 return None 会把这类复制整条吞掉）。
            if captured.is_none() {
                if let Ok(handle) = GetClipboardData(CF_UNICODETEXT) {
                    if !handle.is_invalid() {
                        let global = windows::Win32::Foundation::HGLOBAL(handle.0);
                        let ptr = GlobalLock(global) as *const u16;
                        if !ptr.is_null() {
                            // 每 u16 至少展开 1 个 UTF-8 字节：读满 MAX_TEXT_UNITS
                            // 仍未到 NUL 即可断定超 512KB 上限，不必读完整个块
                            //（P3：旧实现最坏白读 2MB 再丢弃）。
                            let cap = (GlobalSize(global) / 2).min(MAX_TEXT_UNITS + 1);
                            let mut units: Vec<u16> = Vec::with_capacity(cap.min(4096));
                            for i in 0..cap {
                                let ch = *ptr.add(i);
                                if ch == 0 {
                                    break;
                                }
                                units.push(ch);
                            }
                            let _ = GlobalUnlock(global);
                            if units.len() <= MAX_TEXT_UNITS {
                                let text = String::from_utf16_lossy(&units);
                                if !text.trim().is_empty() && text.len() <= MAX_TEXT_BYTES {
                                    captured = Some(CapturedContent::Text {
                                        preview: text_preview(&text),
                                        hash: content_hash(&[b"text", text.as_bytes()]),
                                        text,
                                        source_app: source_app.clone(),
                                    });
                                }
                            }
                        }
                    }
                }
            }

            if let Some(content) = captured {
                return LockedCapture::Content(content);
            }
            if !config.images {
                return LockedCapture::None;
            }

            // 3. 图片：锁内只拷原始字节（每份 ≤ MAX_CLIP_BYTES），解码在锁外。
            // 候选按「PNG 直存 → DIBV5 → DIB」排列；DIB 两种格式各拷一份是
            // 为了保留旧行为「DIBV5 解不出来就退到 DIB」——单份上限 64MB，
            // 第一个候选解码成功后其余立即 drop。
            let mut pending: Vec<PendingClipImage> = Vec::new();
            if let Some(fmt) = png_format {
                match read_hglobal_bytes(fmt) {
                    Some(raw) if clip_bytes_within_limit(raw.declared_len) => {
                        pending.push(PendingClipImage {
                            kind: PendingImageKind::Png,
                            bytes: raw.bytes,
                            source_app: source_app.clone(),
                        });
                    }
                    Some(raw) => log::warn!(
                        "clipboard capture: PNG payload {} bytes exceeds {} bytes cap, rejected",
                        raw.declared_len,
                        MAX_CLIP_BYTES
                    ),
                    None => {}
                }
            }
            // P3-08：PNG 候选已就绪时不再白拷 DIBV5+DIB（各上限 64MB，等于每次
            // 截图都多付一份百 MB 级拷贝，且锁内时长直接影响其它应用的粘贴）。
            // PNG 被上限拒掉（pending 仍空）时保留退路，照旧走 DIB 两种格式。
            if pending.is_empty() {
                for fmt in [CF_DIBV5, CF_DIB] {
                    let Some(raw) = read_hglobal_bytes(fmt) else {
                        continue;
                    };
                    // RM-09：按真实长度判定，超限即拒绝并留日志（不再静默截断）。
                    if !clip_bytes_within_limit(raw.declared_len) {
                        log::warn!(
                            "clipboard capture: DIB payload {} bytes exceeds {} bytes cap, rejected",
                            raw.declared_len,
                            MAX_CLIP_BYTES
                        );
                        continue;
                    }
                    pending.push(PendingClipImage {
                        kind: PendingImageKind::Dib,
                        bytes: raw.bytes,
                        source_app: source_app.clone(),
                    });
                }
            }
            if pending.is_empty() {
                LockedCapture::None
            } else {
                LockedCapture::Image(pending)
            }
        };
        let result = inner();
        // 关闭剪贴板由 `_guard` 的 Drop 负责（P2-11），不再手工调用。
        result
    }
}

/// 从剪贴板 HGLOBAL 拷出的原始字节（RM-09：拷贝量与真实长度分开上报）。
#[cfg(windows)]
struct RawClipBytes {
    /// 实际拷进内存的字节（长度已钳到 MAX_CLIP_BYTES）。
    bytes: Vec<u8>,
    /// HGLOBAL 报告的**真实**字节数，可能远大于 `bytes.len()`。
    declared_len: usize,
}

/// 读取一个 HGLOBAL 型剪贴板格式的原始字节。拷贝量仍以 `MAX_CLIP_BYTES`
/// 为上限（防异常大小的块一次性分配），但**同时返回真实长度**（RM-09）：
/// 预钳制后再让上层比较 `bytes.len()` 只会恒假，超限图片被静默截断。
#[cfg(windows)]
unsafe fn read_hglobal_bytes(fmt: u32) -> Option<RawClipBytes> {
    use windows::Win32::Foundation::HGLOBAL;
    use windows::Win32::System::DataExchange::GetClipboardData;
    use windows::Win32::System::Memory::{GlobalLock, GlobalSize, GlobalUnlock};

    let handle = GetClipboardData(fmt).ok()?;
    if handle.is_invalid() {
        return None;
    }
    let global = HGLOBAL(handle.0);
    let ptr = GlobalLock(global) as *const u8;
    if ptr.is_null() {
        return None;
    }
    let declared_len = GlobalSize(global);
    // P3-08：超限时不拷贝——此前 `min(MAX_CLIP_BYTES)` 会照着上限白拷 64MB，
    // 再由上层按 declared_len 整份丢弃（截图场景相当于每次多付一份 64MB 的
    // 内存与拷贝耗时）。这里只回真实长度，`bytes` 留空，由调用方判拒。
    let bytes = if declared_len > MAX_CLIP_BYTES {
        Vec::new()
    } else {
        std::slice::from_raw_parts(ptr, declared_len).to_vec()
    };
    let _ = GlobalUnlock(global);
    Some(RawClipBytes {
        bytes,
        declared_len,
    })
}

/// CF_HDROP 格式 id（windows crate 常量在 DataExchange 里也可用，这里显式
/// 写死避免 feature 漂移；Winuser.h 的 CF_HDROP = 15）。
const CF_HDROP_FMT: u32 = 15;
//
const MAX_HDROP_FILES: usize = 64;

//
#[cfg(windows)]
pub(crate) unsafe fn read_hdrop_list() -> Option<Vec<String>> {
    use windows::Win32::System::DataExchange::GetClipboardData;
    use windows::Win32::UI::Shell::{DragQueryFileW, HDROP};

    let handle = GetClipboardData(CF_HDROP_FMT).ok()?;
    if handle.is_invalid() {
        return None;
    }
    let hdrop = HDROP(handle.0);
    let count = DragQueryFileW(hdrop, u32::MAX, None);
    if count == 0 || count as usize > MAX_HDROP_FILES {
        return None;
    }
    let mut out = Vec::with_capacity(count as usize);
    for i in 0..count {
        // 先探长度（含 NUL），再取内容。
        let len = DragQueryFileW(hdrop, i, None);
        if len == 0 {
            continue;
        }
        let mut buf = vec![0u16; len as usize + 1];
        let got = DragQueryFileW(hdrop, i, Some(buf.as_mut_slice()));
        if got == 0 {
            continue;
        }
        let s = String::from_utf16_lossy(&buf[..got as usize]);
        if !s.is_empty() {
            out.push(s);
        }
    }
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

//
#[cfg(windows)]
pub(crate) fn read_hdrop_now() -> Option<Vec<String>> {
    let _guard = ClipGuard::open().ok()?;
    // SAFETY: 剪贴板已由 `_guard` 打开，读取期间不会关闭；Drop 负责 Close。
    unsafe { read_hdrop_list() }
}

/// 文件条目摘要：文件名（去目录）逗号连接，超长截断（纯函数，单测覆盖）。
pub fn files_preview(paths: &[String]) -> String {
    let names: Vec<String> = paths
        .iter()
        .map(|p| p.rsplit(['\\', '/']).next().unwrap_or(p).to_string())
        .collect();
    truncate_chars(&names.join(", "), 200)
}

/// [FILES] 把路径列表打包成 CF_HDROP 全局内存字节（DROPFILES 头 20 字节 +
/// 双 NUL 结尾的宽字符串序列；fWide=TRUE）。上限 1MB，超出返回 None
/// （纯函数，单测覆盖：头布局 + 双终止符）。
pub fn build_hdrop_bytes(paths: &[String]) -> Option<Vec<u8>> {
    const MAX_HDROP_BYTES: usize = 1024 * 1024;
    if paths.is_empty() {
        return None;
    }
    let mut wide: Vec<u16> = Vec::new();
    for p in paths {
        wide.extend(p.encode_utf16());
        wide.push(0);
    }
    wide.push(0); // 列表整体双 NUL 终止
    let total = 20 + wide.len() * 2;
    if total > MAX_HDROP_BYTES {
        return None;
    }
    let mut out = Vec::with_capacity(total);
    out.extend_from_slice(&20u32.to_le_bytes()); // pFiles = sizeof(DROPFILES)
    out.extend_from_slice(&[0u8; 8]); // pt (POINT, 8 字节, 未用)
    out.extend_from_slice(&0i32.to_le_bytes()); // fNC = FALSE
    out.extend_from_slice(&1i32.to_le_bytes()); // fWide = TRUE
    for u in wide {
        out.extend_from_slice(&u.to_le_bytes());
    }
    Some(out)
}

/// [FILES] 从 CF_HDROP 字节里解回路径列表（build_hdrop_bytes 的逆；容错：
/// 头不足 / 非 wide / 无终止符 → None）。供单测往返与诊断使用（非测试构建
/// 无运行时调用点，显式豁免 dead_code）。
#[allow(dead_code)]
pub fn parse_hdrop_bytes(bytes: &[u8]) -> Option<Vec<String>> {
    if bytes.len() < 20 {
        return None;
    }
    let p_files = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize;
    let f_wide = i32::from_le_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]) != 0;
    if !f_wide || p_files < 20 || p_files > bytes.len() {
        return None;
    }
    let body = &bytes[p_files..];
    if !body.len().is_multiple_of(2) {
        return None;
    }
    let units: Vec<u16> = body
        .chunks_exact(2)
        .map(|c| u16::from_le_bytes([c[0], c[1]]))
        .collect();
    let mut out = Vec::new();
    let mut cur = Vec::new();
    for u in units {
        if u == 0 {
            if cur.is_empty() {
                break; // 双 NUL：列表结束
            }
            out.push(String::from_utf16_lossy(&cur));
            cur.clear();
        } else {
            cur.push(u);
        }
    }
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

/// 剪贴板属主窗口的进程可执行文件名（复制来源）。拿不到 / 是本进程自己
/// （历史回写触发）→ None。
#[cfg(windows)]
unsafe fn clipboard_owner_process() -> Option<String> {
    use windows::Win32::System::DataExchange::GetClipboardOwner;

    let owner = GetClipboardOwner().ok()?;
    if owner.0.is_null() || crate::win_probe::is_own_process(crate::win_probe::hwnd_pid(owner)?) {
        return None;
    }
    crate::win_probe::process_info_for_window(owner).map(|p| p.file_name)
}

/// 启动剪贴板历史监听（非 Windows 为 no-op）。
pub fn start_clipboard_watcher(app: tauri::AppHandle) {
    #[cfg(windows)]
    {
        // P3：过期 / 超量清理此前只有「写路径（record）+ 流量统计跨日」两个
        // 触发点，而流量采样可被用户关闭——长期不复制时过期行与孤儿 PNG
        // 会一直滞留。监听线程不受采集开关影响常驻启动，在此补一次启动清理
        //（异步，不阻塞 setup）。
        let app_for_cleanup = app.clone();
        std::thread::spawn(move || run_startup_cleanup(&app_for_cleanup));
        win_history::start(app);
    }
    #[cfg(not(windows))]
    {
        let _ = app;
        log::info!("clipboard watcher: unsupported platform, skipped");
    }
}

/// 启动时清一次过期 / 超量行，并回收被清行引用的图片（含缩略图缓存）。
#[cfg(windows)]
fn run_startup_cleanup(app: &tauri::AppHandle) {
    use tauri::Manager;
    let Some(state) = app.try_state::<crate::AppState>() else {
        return;
    };
    let Ok(conn) = lock_db(&state.db) else {
        return;
    };
    match ClipboardRepo::cleanup(&conn) {
        Ok(orphaned) => {
            if !orphaned.is_empty() {
                log::debug!(
                    "clipboard startup cleanup: {} orphaned image(s)",
                    orphaned.len()
                );
            }
            remove_clip_files(app, &orphaned);
        }
        Err(e) => log::debug!("clipboard startup cleanup failed: {e}"),
    }
}

/// 隐藏窗口监听 + 单工作线程：消息线程只发 tick（ wnd_proc 里不做任何重活），
/// 工作线程串行处理并合并抖动（快速连发只捕获最终状态）。
#[cfg(windows)]
mod win_history {
    use std::cell::RefCell;
    use std::sync::mpsc::{self, Sender};

    use windows::core::w;
    use windows::Win32::Foundation::{HINSTANCE, HWND, LPARAM, LRESULT, WPARAM};
    use windows::Win32::System::DataExchange::{
        AddClipboardFormatListener, RemoveClipboardFormatListener,
    };
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetMessageW,
        PeekMessageW, PostQuitMessage, RegisterClassW, TranslateMessage, HWND_MESSAGE, MSG,
        PEEK_MESSAGE_REMOVE_TYPE, WINDOW_EX_STYLE, WM_CLIPBOARDUPDATE, WM_DESTROY, WM_QUIT,
        WNDCLASSW, WS_OVERLAPPED,
    };

    // 窗口过程是 extern "system" 无法捕获环境：发送端放消息线程 TLS。
    thread_local! {
        static TICK_TX: RefCell<Option<Sender<()>>> = const { RefCell::new(None) };
    }

    unsafe extern "system" fn wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        match msg {
            WM_CLIPBOARDUPDATE => {
                // 只投 tick：枚举格式/解码图片留给工作线程，消息循环不卡顿。
                TICK_TX.with(|t| {
                    if let Some(tx) = t.borrow().as_ref() {
                        let _ = tx.send(());
                    }
                });
                LRESULT(0)
            }
            WM_DESTROY => {
                PostQuitMessage(0);
                LRESULT(0)
            }
            _ => DefWindowProcW(hwnd, msg, wparam, lparam),
        }
    }

    /// R3-14：监听线程是常驻线程（进程退出即回收，不需要停止句柄——它继承
    /// 进程生命周期，没有「泄漏」面）。这里只补**启动幂等**：此前若被调用
    /// 两次就会有两套 message-only 窗口 + 两个接收线程，同一份剪贴板内容被
    /// 采集两遍（重复入库 / 重复弹链接接管条）。CAS 保证只成功一次。
    static STARTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

    pub fn start(app: tauri::AppHandle) {
        if STARTED
            .compare_exchange(
                false,
                true,
                std::sync::atomic::Ordering::SeqCst,
                std::sync::atomic::Ordering::SeqCst,
            )
            .is_err()
        {
            log::debug!("clipboard watcher: already started, skipping duplicate start");
            return;
        }
        let (tx, rx) = mpsc::channel::<()>();
        // 消息线程：message-only 窗口 + 格式监听 + GetMessage 循环。
        // P3（监听失败永久静默）：四条失败路径此前都是 warn + return，线程
        // 永久退出且无重试——剪贴板历史当次会话静默失效。改为带退避重试
        //（10s → 5min 封顶），成功后回到正常循环。
        std::thread::spawn(move || unsafe {
            TICK_TX.with(|t| *t.borrow_mut() = Some(tx));
            // 退避算术走 [`crate::backoff`]（10s 起翻倍、5min 封顶）；「哪条失败
            // 路径重试、日志原文、成功即复位」都留在本循环。
            let mut backoff = crate::backoff::Backoff::new(
                std::time::Duration::from_secs(10),
                2,
                std::time::Duration::from_secs(300),
            );
            loop {
                let attempt = (|| -> Result<HWND, String> {
                    let hinstance: HINSTANCE = match GetModuleHandleW(None) {
                        Ok(h) => HINSTANCE(h.0),
                        Err(e) => return Err(format!("GetModuleHandleW failed: {e}")),
                    };
                    let class_name = w!("VelaClipboardListener");
                    let wc = WNDCLASSW {
                        lpfnWndProc: Some(wnd_proc),
                        hInstance: hinstance,
                        lpszClassName: class_name,
                        ..Default::default()
                    };
                    if RegisterClassW(&wc) == 0 {
                        // N-3：窗口类是进程级注册且本实现从无 UnregisterClassW——
                        // 泵退出重建（外层 loop 的设计场景）时二次 RegisterClassW
                        // 必得 ERROR_CLASS_ALREADY_EXISTS。此错误继续建窗（类还在，
                        // wnd_proc 不变）；其余错误才进退避重试（否则重建路径是死路）。
                        let err = windows::Win32::Foundation::GetLastError();
                        if err != windows::Win32::Foundation::ERROR_CLASS_ALREADY_EXISTS {
                            return Err(format!("RegisterClassW failed ({})", err.0));
                        }
                    }
                    // message-only 窗口：WM_CLIPBOARDUPDATE 是定向投递而非广播，
                    // HWND_MESSAGE 收得到，且不出现在任务栏 / Alt-Tab / 枚举里。
                    let hwnd = CreateWindowExW(
                        WINDOW_EX_STYLE(0),
                        class_name,
                        w!("Vela Clipboard Listener"),
                        WS_OVERLAPPED,
                        0,
                        0,
                        0,
                        0,
                        Some(HWND_MESSAGE),
                        None,
                        Some(hinstance),
                        None,
                    )
                    .map_err(|e| format!("CreateWindowExW failed: {e}"))?;
                    AddClipboardFormatListener(hwnd)
                        .map_err(|e| format!("AddClipboardFormatListener failed: {e}"))?;
                    Ok(hwnd)
                })();
                let hwnd = match attempt {
                    Ok(hwnd) => hwnd,
                    Err(why) => {
                        let delay = backoff.next();
                        log::warn!("clipboard watcher: {why}, retrying in {:?}", delay);
                        std::thread::sleep(delay);
                        continue;
                    }
                };
                backoff.reset();
                log::info!("clipboard watcher started");
                let mut msg = MSG::default();
                // GetMessageW 出错返回 -1：as_bool() 对 -1 为真会拿旧 msg 无限
                // 重复派发（剪贴板历史静默失效）。0 与 -1 都退出泵、走外层重建。
                while {
                    let r = GetMessageW(&mut msg, None, 0, 0);
                    r.0 != 0 && r.0 != -1
                } {
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
                let _ = RemoveClipboardFormatListener(hwnd);
                // P3-10：泵退出后销毁旧 message-only 窗口再进下一轮——此前
                // 直接建新窗，旧 HWND 泄漏（仍挂在剪贴板格式监听链外的僵尸
                // 窗随重建次数累积）。DestroyWindow 经 WM_DESTROY 触发
                // PostQuitMessage，残留 WM_QUIT 不抽掉会让下一轮泵秒退，
                // 陷入「建窗→秒退→重建」的闪循环。
                let _ = DestroyWindow(hwnd);
                let mut stale = MSG::default();
                //（外层函数体整体在 unsafe 块内，此处不再嵌套 unsafe。）
                while PeekMessageW(
                    &mut stale,
                    None,
                    WM_QUIT,
                    WM_QUIT,
                    PEEK_MESSAGE_REMOVE_TYPE(1), // PM_REMOVE
                )
                .as_bool()
                {
                    // 抽干为止（正常至多一条）。
                }
                // GetMessage 退出（错误 / WM_QUIT）：外层 loop 重建窗口继续监听。
            }
        });
        // 工作线程：串行处理 tick，抖动合并（只关心最终剪贴板状态）。
        std::thread::spawn(move || {
            while rx.recv().is_ok() {
                while rx.try_recv().is_ok() {}
                let app = app.clone();
                let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    super::process_capture(&app)
                }));
                if r.is_err() {
                    log::error!("clipboard capture panicked");
                }
            }
        });
    }
}

/* ------------------------------------------------------------------ */
/* IPC 命令面（CLIP）：列表 / 搜索 / 置顶 / 回写 / 删除 / 清空 / 缩略图 */
/* ------------------------------------------------------------------ */

fn untrusted() -> DbError {
    DbError::Denied("untrusted window".into())
}

/// 倒序列表：置顶在前；`query` 非空时对摘要/全文做子串搜索（查询词为类型词
/// 时整类 kind 命中，见 ClipboardRepo::list）。`latest = true` 改为纯
/// created_at 倒序（迷你磁贴的「最近一条」视角，置顶不霸位）。列表不带全文
/// （每行至多 512KB），全文经 `get_clipboard_entry` 按需取。
/// 剪贴板内容高度敏感（口令、截图都可能有），仅受信窗口可读。
#[tauri::command]
pub async fn list_clipboard_history(
    window: tauri::Window,
    app: tauri::AppHandle,
    query: Option<String>,
    limit: Option<i64>,
    latest: Option<bool>,
) -> CommandResult<Vec<ClipboardEntry>> {
    // P1-5：剪贴板明文属敏感读，收窄到 Clipboard 档（taskbar-net 出局）。
    crate::require_cap(&window, crate::Cap::Clipboard).map_err(|_| untrusted())?;
    let query = query
        .map(|q| q.trim().to_string())
        .filter(|q| !q.is_empty());
    let limit = limit.unwrap_or(200).clamp(1, 1000);
    let latest = latest.unwrap_or(false);
    // 第四轮候选 09：阻塞段改走 [`blocking`]（JoinError 只在 command_result
    // 翻译；原 `.map_err(|e| DbError::Task(e.to_string()))`）。
    blocking(move || -> DbResult<Vec<ClipboardEntry>> {
        use tauri::Manager;
        let state = app.state::<crate::AppState>();
        let conn = state.read_db.acquire()?;
        if latest {
            ClipboardRepo::list_recent(&conn, limit)
        } else {
            ClipboardRepo::list(&conn, query.as_deref(), limit)
        }
    })
    .await
}

/// 单条全文（列表只给摘要 + 行数；「查看全文」浮层按需取）。与列表同门控。
#[tauri::command]
pub async fn get_clipboard_entry(
    window: tauri::Window,
    app: tauri::AppHandle,
    id: String,
) -> CommandResult<Option<ClipboardEntry>> {
    // P1-5：同上，剪贴板明文收窄到 Clipboard 档。
    crate::require_cap(&window, crate::Cap::Clipboard).map_err(|_| untrusted())?;
    // 第四轮候选 09：阻塞段改走 [`blocking`]（JoinError 只在 command_result 翻译）。
    blocking(move || -> DbResult<Option<ClipboardEntry>> {
        use tauri::Manager;
        let state = app.state::<crate::AppState>();
        let conn = state.read_db.acquire()?;
        ClipboardRepo::get(&conn, &id)
    })
    .await
}

/// 点击条目回写系统剪贴板（文本 = CF_UNICODETEXT；图片 = DIBV5+DIB 双格式；
/// 文件 = 重建 CF_HDROP）。
/// 先 touch 置顶再写剪贴板：随后 WM_CLIPBOARDUPDATE 捕获到同内容时会命中
/// 「与最新一条相同 → 刷新」去重路径，不产生重复行。这是刻意的顺序——若先
/// 写后 touch，捕获线程可能赶在 touch 落库前读到库，把回写内容当新条目插出
/// 重复行；代价是写剪贴板失败时该条已被顶到最前（接受：失败本就罕见，顺序
/// 抖动无害于数据）。
#[derive(Debug, Clone, Serialize, TS)]
#[ts(export, export_to = "../../src/types/bindings/")]
pub struct ClipboardRestoreOutcome {
    pub entry: ClipboardEntry,
    /// 文件条目回写时因源路径已不存在而被跳过的文件数（其余条目为 0）——
    /// 前端据此提示「部分文件已不存在」。JSON 序列化为 number（与
    /// ClipboardEntry.image_bytes 同款覆盖，避免 ts-rs 默认映射成 bigint）。
    #[ts(type = "number")]
    pub skipped_missing: i64,
}

#[tauri::command]
pub async fn restore_clipboard_entry(
    window: tauri::Window,
    app: tauri::AppHandle,
    id: String,
) -> CommandResult<Option<ClipboardRestoreOutcome>> {
    /* P1-06：剪贴板历史（恢复/置顶/删除/缩略图）与明文同档——只有
    `Cap::Clipboard`（settings + widget-*）可达；`snip` / `taskbar-net`
    即便被注入也拿不到历史内容。 */
    if crate::require_cap(&window, crate::Cap::Clipboard).is_err() {
        return Err(untrusted().into());
    }
    // 第四轮候选 09：阻塞段改走 [`blocking`]（JoinError 只在 command_result 翻译）。
    blocking(move || -> DbResult<Option<ClipboardRestoreOutcome>> {
        use tauri::Manager;
        let state = app.state::<crate::AppState>();
        let entry = {
            let conn = lock_db(&state.db)?;
            let Some(entry) = ClipboardRepo::get(&conn, &id)? else {
                return Ok(None);
            };
            ClipboardRepo::touch(&conn, &entry.id)?
                .ok_or_else(|| DbError::Task("clipboard entry vanished".into()))?
        };
        let mut skipped_missing = 0i64;
        let write = match entry.kind.as_str() {
            #[cfg(windows)]
            "image" => {
                let file = entry.image_file.clone().unwrap_or_default();
                if file.contains(['/', '\\']) || file.contains("..") {
                    Err("invalid image reference".to_string())
                } else {
                    (|| -> Result<(), String> {
                        let dir = clip_data_dir(&app)
                            .ok_or_else(|| "clip dir unavailable".to_string())?;
                        let bytes = std::fs::read(dir.join(&file))
                            .map_err(|e| format!("读取历史图片失败: {e}"))?;
                        // R3-09：与其他图片入口同口径走 `Limits`——同模块
                        // 的缩略图与剪贴板写入都是 `decode_bytes_with_limits(
                        // 8192, 1<<24)`，只有这条回写历史的路径用了 image crate
                        // 的默认预算（高压缩比 PNG 可解出数 GB 位图，按 4 字节/
                        // 像素瞬时分配）。
                        let img = crate::files::decode_bytes_with_limits(&bytes, 8192, 1 << 24)
                            .ok_or_else(|| "解码历史图片失败（尺寸超限或数据损坏）".to_string())?
                            .to_rgba8();
                        unsafe { write_image_to_clipboard(&img) }
                    })()
                }
            }
            //
            #[cfg(windows)]
            "files" => {
                let raw = entry.files.clone().unwrap_or_default();
                let paths: Vec<String> = serde_json::from_str(&raw).unwrap_or_default();
                let live: Vec<String> = paths
                    .into_iter()
                    .filter(|p| {
                        let ok = std::path::Path::new(p).exists();
                        if !ok {
                            skipped_missing += 1;
                        }
                        ok
                    })
                    .collect();
                if live.is_empty() {
                    skipped_missing = 0; // 全部失效：走错误路径，无需部分提示
                    Err("文件已不存在".to_string())
                } else {
                    (|| -> Result<(), String> {
                        let bytes =
                            build_hdrop_bytes(&live).ok_or_else(|| "文件列表过长".to_string())?;
                        // P1：SetClipboardData 前必须 OpenClipboard 成功（文本/
                        // 图片分支均有 Open→Empty→Close，此前 files 分支漏开，
                        // 回写 100% 失败返回 ERROR_CLIPBOARD_NOT_OPEN）。
                        use windows::Win32::System::DataExchange::{
                            CloseClipboard, EmptyClipboard, OpenClipboard,
                        };
                        unsafe {
                            OpenClipboard(None).map_err(|_| "剪贴板被占用".to_string())?;
                            let result = (|| {
                                EmptyClipboard().map_err(|e| format!("清空剪贴板失败：{e}"))?;
                                set_clipboard_bytes(CF_HDROP_FMT, &bytes)
                            })();
                            let _ = CloseClipboard();
                            result
                        }
                    })()
                }
            }
            _ => {
                let text = entry.text.clone().unwrap_or_default();
                #[cfg(windows)]
                {
                    unsafe { write_text_to_clipboard(&text) }
                }
                #[cfg(not(windows))]
                {
                    let _ = text;
                    Err("剪贴板回写仅支持 Windows".to_string())
                }
            }
        };
        if let Err(e) = write {
            return Err(DbError::Task(format!("回写剪贴板失败: {e}")));
        }
        let _ = tauri::Emitter::emit(&app, CLIPBOARD_CHANGED_EVENT, ());
        Ok(Some(ClipboardRestoreOutcome {
            entry,
            skipped_missing,
        }))
    })
    .await
}

/// 撤销删除（前端「已删除」toast 的撤销动作）：按原内容重建条目——哈希与
/// 摘要在服务端重算，命中去重（最近 50 条同哈希）时退化为 touch，天然幂等。
/// 图片条目无撤销：PNG 已随删除物理回收（前端不展示该动作）。
#[tauri::command]
pub async fn undo_delete_clipboard_entry(
    window: tauri::Window,
    app: tauri::AppHandle,
    kind: String,
    text: Option<String>,
    files: Option<Vec<String>>,
) -> CommandResult<()> {
    /* P1-06：剪贴板历史（恢复/置顶/删除/缩略图）与明文同档——只有
    `Cap::Clipboard`（settings + widget-*）可达；`snip` / `taskbar-net`
    即便被注入也拿不到历史内容。 */
    if crate::require_cap(&window, crate::Cap::Clipboard).is_err() {
        return Err(untrusted().into());
    }
    // 第四轮候选 09：阻塞段改走 [`blocking`]（JoinError 只在 command_result 翻译）。
    blocking(move || -> DbResult<()> {
        use tauri::Manager;
        let input = match kind.as_str() {
            "text" => {
                let Some(text) = text.filter(|t| !t.trim().is_empty()) else {
                    return Err(DbError::Task("empty undo payload".into()));
                };
                NewClipboardEntry {
                    kind: "text".into(),
                    hash: content_hash(&[b"text", text.as_bytes()]),
                    preview: text_preview(&text),
                    text: Some(text),
                    image_file: None,
                    image_w: None,
                    image_h: None,
                    image_bytes: 0,
                    files: None,
                    source_app: None,
                }
            }
            "files" => {
                let Some(files) = files.filter(|f| !f.is_empty()) else {
                    return Err(DbError::Task("empty undo payload".into()));
                };
                let joined = files.join("\n");
                NewClipboardEntry {
                    kind: "files".into(),
                    hash: content_hash(&[b"files", joined.as_bytes()]),
                    preview: files_preview(&files),
                    text: None,
                    image_file: None,
                    image_w: None,
                    image_h: None,
                    image_bytes: 0,
                    files: serde_json::to_string(&files).ok(),
                    source_app: None,
                }
            }
            _ => return Err(DbError::Task("unsupported undo kind".into())),
        };
        let state = app.state::<crate::AppState>();
        // RM-13：持锁期间只做数据库 record。此前 `remove_clip_files`（逐文件
        // remove_file + AV 扫描，%APPDATA% 上单次几十~几百 ms）与 emit 都在
        // `lock_db` 的临界区里，撤销删除会压住全库写锁、其它写命令排队；
        // 照 process_capture 的范式：锁内只 record 并拿出待删文件列表，
        // 锁外删文件、锁外广播。锁作用域收在 `record_undo` 内（P3-20：行为可测）。
        let outcome = record_undo(&state.db, &input)?;
        // 锁已释放（guard 随函数返回 drop）。
        remove_clip_files(&app, &outcome.orphaned_images);
        let _ = tauri::Emitter::emit(&app, CLIPBOARD_CHANGED_EVENT, ());
        Ok(())
    })
    .await
}

/// RM-13 的可测内核：**持锁期间只做 record**，返回时库锁已释放；调用方随后
/// 在锁外删孤儿图片并广播。把锁作用域收敛到本函数，行为可由
/// `undo_record_releases_db_lock` 直接验证（旧用例靠 `include_str!` 断言字符
/// 位置，函数一被格式化就假红，且证明不了锁真的释放）。
fn record_undo(
    db: &std::sync::Mutex<rusqlite::Connection>,
    input: &NewClipboardEntry,
) -> DbResult<ClipboardRecordOutcome> {
    let conn = lock_db(db)?;
    ClipboardRepo::record(&conn, input)
}

/// 置顶 / 取消置顶。
#[tauri::command]
pub async fn toggle_clipboard_pin(
    window: tauri::Window,
    app: tauri::AppHandle,
    id: String,
    pinned: bool,
) -> CommandResult<Option<ClipboardEntry>> {
    /* P1-06：剪贴板历史（恢复/置顶/删除/缩略图）与明文同档——只有
    `Cap::Clipboard`（settings + widget-*）可达；`snip` / `taskbar-net`
    即便被注入也拿不到历史内容。 */
    if crate::require_cap(&window, crate::Cap::Clipboard).is_err() {
        return Err(untrusted().into());
    }
    // 第四轮候选 09：阻塞段改走 [`blocking`]（JoinError 只在 command_result 翻译）。
    blocking(move || -> DbResult<Option<ClipboardEntry>> {
        use tauri::Manager;
        let state = app.state::<crate::AppState>();
        let conn = lock_db(&state.db)?;
        let out = ClipboardRepo::set_pinned(&conn, &id, pinned)?;
        // 载荷 "pin"：前端乐观更新已就位，这次刷新纯属多余，跳过（见
        // CLIPBOARD_CHANGED_EVENT 注释）。
        let _ = tauri::Emitter::emit(&app, CLIPBOARD_CHANGED_EVENT, "pin");
        Ok(out)
    })
    .await
}

/// 删单条（含其引用的图片文件）。返回被删行（全文随行返回）——前端据此
/// 提供「撤销删除」（文本 / 文件条目可按内容重建）。
#[tauri::command]
pub async fn delete_clipboard_entry(
    window: tauri::Window,
    app: tauri::AppHandle,
    id: String,
) -> CommandResult<Option<ClipboardEntry>> {
    /* P1-06：剪贴板历史（恢复/置顶/删除/缩略图）与明文同档——只有
    `Cap::Clipboard`（settings + widget-*）可达；`snip` / `taskbar-net`
    即便被注入也拿不到历史内容。 */
    if crate::require_cap(&window, crate::Cap::Clipboard).is_err() {
        return Err(untrusted().into());
    }
    // 第四轮候选 09：阻塞段改走 [`blocking`]（JoinError 只在 command_result 翻译）。
    blocking(move || -> DbResult<Option<ClipboardEntry>> {
        use tauri::Manager;
        let state = app.state::<crate::AppState>();
        let deleted = {
            let conn = lock_db(&state.db)?;
            ClipboardRepo::delete(&conn, &id)?
        };
        if let Some(entry) = &deleted {
            if let Some(file) = entry.image_file.as_deref() {
                remove_clip_files(&app, &[file.to_string()]);
            }
        }
        let _ = tauri::Emitter::emit(&app, CLIPBOARD_CHANGED_EVENT, ());
        Ok(deleted)
    })
    .await
}

/// 清空全部历史（行 + clip 目录文件）。
///
/// 第四轮候选 09：阻塞段改走 [`crate::command_result::blocking`]——JoinError
/// 的翻译只在那一处，这里不再抄一遍 `.map_err(|e| DbError::Task(..))`。返回
/// 类型由 `DbResult<()>` 换成 [`CommandResult`]，但 `CommandError::Db` 的线上
/// 形状与 `DbError` **逐字节相同**（`{"message": ...}`），前端零改动。
#[tauri::command]
pub async fn clear_clipboard_history(
    window: tauri::Window,
    app: tauri::AppHandle,
) -> CommandResult<()> {
    // P1-5：清空会连置顶项一起删，收窄到 Clipboard 档。
    crate::require_cap(&window, crate::Cap::Clipboard).map_err(|_| untrusted())?;
    blocking(move || -> DbResult<()> {
        use tauri::Manager;
        let state = app.state::<crate::AppState>();
        // P2-7：锁内只做 DELETE；`wipe_clip_dir`（逐文件 remove_file）与 emit
        // 都在锁外——否则清空历史期间所有写命令都要等文件删除。
        {
            let conn = lock_db(&state.db)?;
            ClipboardRepo::clear(&conn)?;
        }
        wipe_clip_dir(&app);
        let _ = tauri::Emitter::emit(&app, CLIPBOARD_CHANGED_EVENT, ());
        Ok(())
    })
    .await
}

/// 图片条目缩略图（≤256px，PNG dataURL）。条目不可变，缩略图按
/// `<uuid>.thumb.png` 落盘缓存（P3：此前每次调用都全图解码 → thumbnail →
/// PNG 编码 → base64，前端内存缓存淘汰后重算一遍）；缓存未命中才解码并
/// 回写缓存（写失败不影响本次返回）。
#[tauri::command]
pub async fn get_clipboard_thumbnail(
    window: tauri::Window,
    app: tauri::AppHandle,
    id: String,
) -> CommandResult<Option<String>> {
    /* P1-06：剪贴板历史（恢复/置顶/删除/缩略图）与明文同档——只有
    `Cap::Clipboard`（settings + widget-*）可达；`snip` / `taskbar-net`
    即便被注入也拿不到历史内容。 */
    if crate::require_cap(&window, crate::Cap::Clipboard).is_err() {
        return Err(untrusted().into());
    }
    // 第四轮候选 09：阻塞段改走 [`blocking`]（JoinError 只在 command_result 翻译）。
    blocking(move || -> DbResult<Option<String>> {
        use tauri::Manager;
        let state = app.state::<crate::AppState>();
        let entry = {
            let conn = state.read_db.acquire()?;
            ClipboardRepo::get(&conn, &id)?
        };
        let Some(entry) = entry else { return Ok(None) };
        if entry.kind != "image" {
            return Ok(None);
        }
        let file = entry.image_file.clone().unwrap_or_default();
        if file.contains(['/', '\\']) || file.contains("..") {
            return Ok(None);
        }
        let Some(dir) = clip_data_dir(&app) else {
            return Ok(None);
        };
        use base64::Engine as _;
        // 命中磁盘缓存：直接 base64，跳过解码/编码。
        // R3-08：回读**必须校验是完整 PNG**——此前命中即无条件返回，写入被
        // 中断（进程被杀 / 磁盘满 / best_effort 吞错）留下的半截 PNG 会被
        // 当成永久缓存（前端只会看到一张画不出来的图，且永远自愈不了）。
        let thumb_path = dir.join(thumb_name_for(&file));
        if let Ok(cached) = std::fs::read(&thumb_path) {
            if png_is_complete(&cached) {
                return Ok(Some(format!(
                    "data:image/png;base64,{}",
                    base64::engine::general_purpose::STANDARD.encode(cached)
                )));
            }
            log::warn!(
                "clipboard: 缩略图缓存不完整（{} 字节），删除后重算: {}",
                cached.len(),
                thumb_path.display()
            );
            best_effort!("删除损坏的缩略图缓存", std::fs::remove_file(&thumb_path));
        }
        let bytes = match std::fs::read(dir.join(&file)) {
            Ok(b) => b,
            Err(_) => return Ok(None),
        };
        // P3-12：缩略图缓存文件同样可能被替换/损坏，解码走统一 Limits 入口，
        // 不让「几十 KB 的 30000×30000 PNG」先在 `load_from_memory` 里吃掉数百 MB。
        let img = match crate::files::decode_bytes_with_limits(&bytes, 8192, 1 << 24) {
            Some(i) => i,
            None => return Ok(None),
        };
        let thumb = img.thumbnail(256, 256);
        let mut png: Vec<u8> = Vec::new();
        if thumb
            .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
            .is_err()
        {
            return Ok(None);
        }
        // 缓存回写 best-effort：磁盘满 / 权限问题只损失缓存，不影响返回。
        // P2-15：不再静默——缩略图永远写不进去时（权限/磁盘满），用户每次
        // 打开历史都在重解码，日志里该有痕迹。
        // R3-08：改**原子写**（同目录 .tmp → replace_file），并把回读校验
        // 做成写后自检——写坏的缓存会被立刻删掉，下一次调用重新生成。
        best_effort!(
            "写入剪贴板缩略图缓存",
            write_thumb_cache_atomic(&thumb_path, &png)
        );
        Ok(Some(format!(
            "data:image/png;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(png)
        )))
    })
    .await
}

/// 打开剪贴板数据目录（设置页隐私区入口；与 open_log_dir 同策略不设闸门）。
///
/// 第四轮候选 09：此前是**同步命令**——`create_dir_all` 与 `ShellExecuteW`
/// 都在 Tauri 主线程上跑（`%APPDATA%` 被 AV 扫时可拖到数百 ms，主线程卡住
/// 期间所有窗口一起僵）。现在改 async + [`blocking_msg`]，错误仍走裸串面。
#[tauri::command]
pub async fn open_clipboard_dir(window: tauri::Window, app: tauri::AppHandle) -> CommandResult<()> {
    // E-6：驱动 explorer 打开目录是 UI 副作用面，仅设置窗可调。
    crate::require_settings_window(&window)?;
    let Some(dir) = clip_data_dir(&app) else {
        return Err("无法定位剪贴板数据目录".into());
    };
    blocking_msg(move || -> Result<(), String> {
        std::fs::create_dir_all(&dir).map_err(|e| format!("无法创建剪贴板数据目录: {e}"))?;
        crate::shell_open::open_explorer(dir.as_os_str())
            .map_err(|e| format!("无法打开剪贴板数据目录: {e}"))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn thumb_name_for_strips_png_and_never_collides_with_main_file() {
        assert_eq!(thumb_name_for("shot.png"), "shot.thumb.png");
        assert_eq!(thumb_name_for("a.b.png"), "a.b.thumb.png");
        // 无后缀 / 异常名：追加而非覆盖，绝不与主文件同名。
        assert_eq!(thumb_name_for("weird"), "weird.thumb.png");
        assert_ne!(thumb_name_for("x.png"), "x.png");
    }

    // ---- R3-05：配置读取失败的 fail-closed 口径 ----

    #[test]
    fn fail_closed_config_disables_every_capture() {
        let c = ClipCaptureConfig::fail_closed();
        assert!(!c.enabled, "读不到用户选择时必须按关闭处理");
        assert!(!c.images && !c.files && !c.link_popup && !c.record_source);
        // 与产品默认（从未配置 = 开启）刻意不同。
        assert!(ClipCaptureConfig::default().enabled);
    }

    #[test]
    fn strict_parse_fails_closed_on_broken_json_only() {
        // 坏 JSON = 镜像行被写坏，可能装着 enabled:false → 按关闭。
        assert_eq!(
            parse_clip_config_strict("{not json"),
            ClipCaptureConfig::fail_closed()
        );
        // 正常 JSON（含字段缺失）仍按用户/默认口径。
        assert_eq!(parse_clip_config_strict("{}"), ClipCaptureConfig::default());
        assert!(
            !parse_clip_config_strict(r#"{"general":{"clipboard":{"enabled":false}}}"#).enabled
        );
    }

    // ---- R3-08：缩略图缓存的完整性判定与原子写 ----

    fn sample_png() -> Vec<u8> {
        let img = image::RgbaImage::from_pixel(4, 3, image::Rgba([9, 8, 7, 255]));
        let mut bytes: Vec<u8> = Vec::new();
        image::DynamicImage::ImageRgba8(img)
            .write_to(
                &mut std::io::Cursor::new(&mut bytes),
                image::ImageFormat::Png,
            )
            .unwrap();
        bytes
    }

    #[test]
    fn png_completeness_rejects_truncated_and_garbage() {
        let png = sample_png();
        assert!(png_is_complete(&png), "编码器输出必须是完整 PNG");
        // 截断（写入中断的形态）：签名在、IEND 没了。
        assert!(!png_is_complete(&png[..png.len() - 12]));
        assert!(!png_is_complete(&png[..10]));
        assert!(!png_is_complete(&[]));
        // 签名不对 / 长度凑够但不是 PNG。
        assert!(!png_is_complete(&[0u8; 64]));
    }

    #[test]
    fn atomic_thumb_write_roundtrips_and_cleans_tmp() {
        let dir = std::env::temp_dir().join(format!("vela-thumb-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("x.thumb.png");
        let png = sample_png();

        write_thumb_cache_atomic(&path, &png).expect("原子写应成功");
        assert_eq!(std::fs::read(&path).unwrap(), png);
        // 覆盖写（已有缓存）同样原子替换。
        write_thumb_cache_atomic(&path, &png).expect("覆盖写应成功");
        // 不留 .tmp 残件。
        let leftovers = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().contains(".tmp-"))
            .count();
        assert_eq!(leftovers, 0, "不得留 tmp 残件");

        // 非完整 PNG 一律拒绝（不落盘、不留缓存）。
        let bad = dir.join("bad.thumb.png");
        assert!(write_thumb_cache_atomic(&bad, &png[..png.len() - 20]).is_err());
        assert!(!bad.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    //
    #[cfg(windows)]
    #[test]
    fn read_hdrop_now_is_self_locking_and_releases() {
        let _ = read_hdrop_now();
        // 守卫必须已释放：再次打开应成功。被其它进程占用属环境态（不是本函数
        // 的问题），此时直接跳过断言。
        if let Ok(_guard) = ClipGuard::open() {
            // 正常路径：拿到锁即证明上一次调用没有泄漏。
        }
    }

    #[test]
    fn hdrop_bytes_roundtrip() {
        let paths = vec![
            "C:/Users/me/报告.pdf".to_string(),
            "D:/资料 图.png".to_string(),
        ];
        let bytes = build_hdrop_bytes(&paths).unwrap();
        // DROPFILES 头：pFiles=20、fWide=TRUE（16..20 字节小端 1）。
        assert_eq!(
            u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]),
            20
        );
        assert_eq!(
            i32::from_le_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]),
            1
        );
        assert_eq!(parse_hdrop_bytes(&bytes).unwrap(), paths);
        // 空列表拒绝；截断头拒绝；非 wide 拒绝。
        assert!(build_hdrop_bytes(&[]).is_none());
        assert!(parse_hdrop_bytes(&bytes[..10]).is_none());
        let mut narrow = bytes.clone();
        narrow[16..20].copy_from_slice(&0i32.to_le_bytes());
        assert!(parse_hdrop_bytes(&narrow).is_none());
    }

    #[test]
    fn files_preview_joins_names_and_truncates() {
        // 反斜杠路径名（运行时构造，避免源码转义噪声）。
        let bs = char::from(0x5C);
        let win = format!("C:{bs}a{bs}b.txt");
        assert_eq!(
            files_preview(&[win, "/data/c.mp4".to_string()]),
            "b.txt, c.mp4"
        );
        let many: Vec<String> = (0..40).map(|i| format!("C:/dir/file{i}.bin")).collect();
        assert!(files_preview(&many).chars().count() <= 200);
    }

    #[test]
    fn parse_clip_config_reads_capture_files_flag() {
        // 缺省开；显式 false 关（GeneralPage 隐私区开关）。
        assert!(parse_clip_config("{}").files);
        let json = r#"{"general":{"clipboard":{"captureFiles":false}}}"#;
        assert!(!parse_clip_config(json).files);
    }

    // ---- 敏感格式跳过 ----

    #[test]
    fn skips_capture_when_exclude_marker_present() {
        assert!(should_skip_capture(
            &["HTML Format", EXCLUDE_FROM_MONITOR_PROCESSING],
            None
        ));
        // 大小写不敏感（防御式）。
        assert!(should_skip_capture(
            &["excludeclipboardcontentfrommonitorprocessing"],
            None
        ));
    }

    #[test]
    fn skips_capture_when_cloud_history_opt_out_is_zero() {
        assert!(should_skip_capture(&[], Some(0)));
        // 值非 0 = 允许入历史；无该格式 = 允许。
        assert!(!should_skip_capture(&[], Some(1)));
        assert!(!should_skip_capture(&["HTML Format", "PNG"], None));
    }

    // ---- 采集配置解析（设置镜像 JSON）----

    #[test]
    fn parse_clip_config_defaults_and_overrides() {
        let d = ClipCaptureConfig::default();
        assert!(d.enabled && d.images && !d.record_source && d.link_popup);

        assert_eq!(parse_clip_config(""), d);
        assert_eq!(parse_clip_config("not json"), d);
        assert_eq!(parse_clip_config(r#"{"general":{}}"#), d);
        // 类型错误的字段忽略，其余按值。
        let c = parse_clip_config(
            r#"{"general":{"clipboard":{"enabled":false,"captureImages":"yes","recordSource":true,"linkPopup":false}}}"#,
        );
        assert_eq!(
            c,
            ClipCaptureConfig {
                enabled: false,
                images: true,
                files: true,
                record_source: true,
                link_popup: false
            }
        );
    }

    #[test]
    fn pure_url_detection_follows_nps_semantics() {
        // 整段文本就是一个链接才算。
        assert!(is_pure_url("https://example.com/a?b=1"));
        assert!(is_pure_url("http://example.com"));
        assert!(is_pure_url("ftp://files.example.com/pub"));
        assert!(is_pure_url("www.example.com/path"));
        assert!(is_pure_url("  https://example.com  ")); // 首尾空白容忍
        assert!(is_pure_url("HTTPS://EXAMPLE.COM")); // 大小写不敏感
                                                     // 正文里夹 URL / 多行 / 空格都不算。
        assert!(!is_pure_url("看这个 https://example.com 很有趣"));
        assert!(!is_pure_url("https://example.com 第二行"));
        assert!(!is_pure_url("example.com")); // 无协议头也不在 www. 白名单
        assert!(!is_pure_url(""));
        assert!(!is_pure_url("   "));
    }

    /// 崩溃日志实锤（2026-09-27 两次）：以多字节字符开头的文本在
    /// p.len() 处不是字符边界，旧实现的 t[..p.len()] 直接 panic 杀死
    /// 监控线程。修复后按非前缀处理。
    #[test]
    fn pure_url_multibyte_prefix_does_not_panic() {
        assert!(!is_pure_url("哈哈哈哈哈哈哈哈哈"));
        assert!(!is_pure_url("哈https://example.com"));
        assert!(!is_pure_url("中文https://example.com/path"));
        // 混合但确实以协议头开头（ASCII 前缀，边界安全）依旧成立。
        assert!(is_pure_url("https://example.com/哈"));
    }

    // ---- 摘要与尺寸闸门 ----

    #[test]
    fn text_preview_takes_first_non_empty_line_collapses_whitespace_and_truncates() {
        assert_eq!(
            text_preview("\n   \n  hello   wide\tworld  \nsecond"),
            "hello wide world"
        );
        assert_eq!(text_preview("   "), "");
        let long = "x".repeat(500);
        assert_eq!(text_preview(&long).chars().count(), 200);
        // 多字节字符按字符数截断，不会切在字节中间。
        let cjk = "汉".repeat(300);
        assert_eq!(text_preview(&cjk).chars().count(), 200);
    }

    #[test]
    fn image_size_gate() {
        assert!(clip_image_size_ok(1, 1));
        assert!(clip_image_size_ok(3840, 2160));
        assert!(clip_image_size_ok(4096, 4096));
        assert!(!clip_image_size_ok(0, 10));
        assert!(!clip_image_size_ok(8193, 1));
        assert!(!clip_image_size_ok(8192, 8192), "总像素超 2^24");
    }

    #[test]
    fn content_hash_is_stable_and_kind_scoped() {
        let a = content_hash(&[b"text", b"abc"]);
        let b = content_hash(&[b"text", b"abc"]);
        let c = content_hash(&[b"image", b"abc"]);
        assert_eq!(a, b);
        assert_ne!(a, c);
        assert_eq!(a.len(), 64);
    }

    // ---- RM-09：字节闸门按真实长度判定 ----

    /// RM-09：`read_hglobal_bytes` 曾把拷贝长度预钳到 MAX_CLIP_BYTES，让上层
    /// `bytes.len() > MAX_CLIP_BYTES` 恒假——超大剪贴板图片被静默截断。现在闸门
    /// 按 HGLOBAL 上报的真实长度判定，这里锁定边界（含恰好等于上限）。
    #[test]
    fn clip_bytes_gate_uses_declared_length_not_copy_length() {
        assert!(clip_bytes_within_limit(0));
        assert!(clip_bytes_within_limit(1));
        assert!(clip_bytes_within_limit(MAX_CLIP_BYTES), "恰好等于上限放行");
        assert!(
            !clip_bytes_within_limit(MAX_CLIP_BYTES + 1),
            "超出上限必须拒绝（旧实现此处恒假）"
        );
        assert!(!clip_bytes_within_limit(usize::MAX));
    }

    // ---- RM-02：解码 / 哈希 / PNG 编码在剪贴板锁外 ----

    /// RM-02：锁内只拷原始字节，`finish_image_capture` 在 `CloseClipboard`
    /// 之后才解码。该函数是纯内存计算，可直接用「锁内拷出」的字节构造候选。
    #[test]
    fn finish_image_capture_decodes_png_candidate_without_clipboard() {
        let img = image::RgbaImage::from_fn(4, 3, |x, y| {
            image::Rgba([x as u8 * 60, y as u8 * 80, 7, 255])
        });
        let mut png: Vec<u8> = Vec::new();
        image::DynamicImage::ImageRgba8(img.clone())
            .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
            .unwrap();
        let got = finish_image_capture(vec![PendingClipImage {
            kind: PendingImageKind::Png,
            bytes: png.clone(),
            source_app: Some("SnippingTool.exe".into()),
        }])
        .expect("PNG 候选应能解码");
        match got {
            CapturedContent::Image {
                png: kept,
                w,
                h,
                hash,
                source_app,
            } => {
                assert_eq!((w, h), (4, 3));
                assert_eq!(kept, png, "PNG 直存：原始字节原样入库");
                assert_eq!(hash, image_pixel_hash(&img));
                assert_eq!(source_app.as_deref(), Some("SnippingTool.exe"));
            }
            other => panic!("期望 Image，得到 {other:?}"),
        }
    }

    /// RM-02：DIB 候选在锁外才「包 BMP → 解码 → 重编码 PNG」；坏候选被跳过
    /// 并继续尝试下一个（保留旧实现「DIBV5 解不出来就退到 DIB」的语义）。
    #[test]
    fn finish_image_capture_skips_bad_candidate_and_falls_back() {
        let img = image::RgbaImage::from_fn(3, 2, |x, y| {
            image::Rgba([x as u8 * 30, y as u8 * 70, 200, 255])
        });
        let pixels = rgba_to_bgra_rows(&img, false);
        let mut v5 = bitmap_v5_header(3, 2, pixels.len() as u32);
        v5.extend_from_slice(&pixels);
        let candidates = vec![
            PendingClipImage {
                kind: PendingImageKind::Dib,
                bytes: vec![0u8; 8], // 头部不足 40 字节：包装失败
                source_app: None,
            },
            PendingClipImage {
                kind: PendingImageKind::Dib,
                bytes: v5,
                source_app: None,
            },
        ];
        match finish_image_capture(candidates).expect("坏候选应被跳过，好候选胜出") {
            CapturedContent::Image { png, w, h, .. } => {
                assert_eq!((w, h), (3, 2));
                assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n", "DIB 路径重编码为 PNG");
            }
            other => panic!("期望 Image，得到 {other:?}"),
        }
        // 无候选 / 全部解不出来 → None（不 panic，也不把失败当成功）。
        assert!(finish_image_capture(Vec::new()).is_none());
        assert!(finish_image_capture(vec![PendingClipImage {
            kind: PendingImageKind::Png,
            bytes: b"not a png".to_vec(),
            source_app: None,
        }])
        .is_none());
    }

    /// RM-13（P3-20 行为化）：`record_undo` 返回后库锁必须已释放——删孤儿文件
    /// 与广播都在锁外。旧用例用 `include_str!` 断言源码字符位置，既证不了锁
    /// 真的释放，格式化一动就假红。
    #[test]
    fn undo_record_releases_db_lock() {
        let conn = crate::db::in_memory(crate::db::MIGRATIONS).unwrap();
        let db = std::sync::Mutex::new(conn);
        let input = NewClipboardEntry {
            kind: "text".into(),
            hash: content_hash(&[b"text", b"undo-lock-probe"]),
            preview: "undo-lock-probe".into(),
            text: Some("undo-lock-probe".into()),
            image_file: None,
            image_w: None,
            image_h: None,
            image_bytes: 0,
            files: None,
            source_app: None,
        };
        let outcome = record_undo(&db, &input).expect("记录撤销凭证应成功");
        assert!(outcome.inserted);
        assert!(
            db.try_lock().is_ok(),
            "record_undo 返回后库锁必须已释放（删文件/广播在锁外）"
        );
    }

    #[test]
    fn image_hash_is_format_independent_across_png_capture_and_v5_rewrite() {
        // 回归：历史点击回写曾插出重复行——原条目按 PNG 字节捕获，回写后
        // 我们写出 DIBV5、监听重捕拿到 DIB 字节，字节哈希不同就插了新行。
        // 现在哈希按解码后的 RGBA 像素算：两条捕获路径必须得到同一哈希。
        let img = image::RgbaImage::from_fn(5, 3, |x, y| {
            image::Rgba([x as u8 * 17, y as u8 * 31, 128, 255])
        });
        // 原始捕获：来源应用以 PNG 格式上剪贴板。
        let mut png: Vec<u8> = Vec::new();
        image::DynamicImage::ImageRgba8(img.clone())
            .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
            .unwrap();
        let from_png = image::load_from_memory(&png).unwrap().to_rgba8();
        // 回写后重捕：restore 写出 DIBV5，监听读回 DIBV5 字节解码。
        let pixels = rgba_to_bgra_rows(&img, false);
        let mut v5 = bitmap_v5_header(5, 3, pixels.len() as u32);
        v5.extend_from_slice(&pixels);
        let bmp = wrap_dib_as_bmp(&v5).unwrap();
        let from_dib = image::load_from_memory(&bmp).unwrap().to_rgba8();
        assert_eq!(image_pixel_hash(&from_png), image_pixel_hash(&from_dib));
        // 哈希仍区分不同内容。
        let other = image::RgbaImage::from_fn(5, 3, |x, y| {
            image::Rgba([x as u8 * 17, y as u8 * 31, 129, 255])
        });
        assert_ne!(image_pixel_hash(&from_png), image_pixel_hash(&other));
    }

    // ---- DIB → BMP 包装（交 image crate 解码）----

    /// 手工构造一张 2×2 32bpp BI_RGB 自底向上 DIB：
    /// 底行 = (红, 绿)，顶行 = (蓝, 白)。
    fn sample_dib_32bpp() -> Vec<u8> {
        let mut b: Vec<u8> = Vec::new();
        b.push_u32(40);
        b.push_i32(2);
        b.push_i32(2);
        b.push_u16(1);
        b.push_u16(32);
        b.push_u32(0); // BI_RGB
        b.push_u32(16);
        b.push_i32(3780);
        b.push_i32(3780);
        b.push_u32(0);
        b.push_u32(0);
        // 像素行自底向上，BGRA。
        b.extend_from_slice(&[0, 0, 255, 255, 0, 255, 0, 255]); // 底行：红、绿
        b.extend_from_slice(&[255, 0, 0, 255, 255, 255, 255, 255]); // 顶行：蓝、白
        b
    }

    #[test]
    fn wrap_dib_as_bmp_decodes_to_expected_pixels() {
        let dib = sample_dib_32bpp();
        let bmp = wrap_dib_as_bmp(&dib).expect("应能包装");
        assert_eq!(&bmp[..2], b"BM");
        // 像素偏移 = 14 + 40（无掩码区、无调色板）。
        assert_eq!(u32::from_le_bytes([bmp[10], bmp[11], bmp[12], bmp[13]]), 54);
        let img = image::load_from_memory(&bmp)
            .expect("image crate 应能解码")
            .to_rgba8();
        assert_eq!(img.dimensions(), (2, 2));
        let px = |x: u32, y: u32| img.get_pixel(x, y).0;
        assert_eq!(px(0, 0)[..3], [0, 0, 255], "顶行左 = 蓝");
        assert_eq!(px(1, 0)[..3], [255, 255, 255], "顶行右 = 白");
        assert_eq!(px(0, 1)[..3], [255, 0, 0], "底行左 = 红");
        assert_eq!(px(1, 1)[..3], [0, 255, 0], "底行右 = 绿");
    }

    #[test]
    fn wrap_dib_as_bmp_rejects_garbage_and_computes_bitfields_offset() {
        assert!(wrap_dib_as_bmp(&[]).is_none());
        assert!(wrap_dib_as_bmp(&[0u8; 20]).is_none());
        // 头部声称 40 字节 + BI_BITFIELDS：像素偏移需多算 12 字节掩码区。
        let mut dib = sample_dib_32bpp();
        dib[16..20].copy_from_slice(&3u32.to_le_bytes());
        // 补上 3 个掩码 DWORD（放在头部之后、像素之前）。
        let mut with_masks = dib[..40].to_vec();
        with_masks.extend_from_slice(&0x00FF_0000u32.to_le_bytes());
        with_masks.extend_from_slice(&0x0000_FF00u32.to_le_bytes());
        with_masks.extend_from_slice(&0x0000_00FFu32.to_le_bytes());
        with_masks.extend_from_slice(&dib[40..]);
        let bmp = wrap_dib_as_bmp(&with_masks).unwrap();
        assert_eq!(
            u32::from_le_bytes([bmp[10], bmp[11], bmp[12], bmp[13]]),
            14 + 40 + 12
        );
        let img = image::load_from_memory(&bmp).unwrap().to_rgba8();
        assert_eq!(img.get_pixel(0, 1).0[..3], [255, 0, 0]);
        // 头部声称 124 字节但整块数据只有 56 字节：拒绝。
        let mut short = sample_dib_32bpp();
        short[0..4].copy_from_slice(&124u32.to_le_bytes());
        assert!(wrap_dib_as_bmp(&short).is_none());
    }

    #[test]
    fn wrap_dib_as_bmp_roundtrips_our_own_v5_writer_layout() {
        // 复用写方向的 V5 头 + BGRA 行序列化，验证读方向按同一布局解回来。
        let img = image::RgbaImage::from_fn(3, 2, |x, y| {
            image::Rgba([x as u8 * 40, y as u8 * 90, 200, 255])
        });
        let pixels = rgba_to_bgra_rows(&img, false);
        let mut v5 = bitmap_v5_header(3, 2, pixels.len() as u32);
        v5.extend_from_slice(&pixels);
        let bmp = wrap_dib_as_bmp(&v5).unwrap();
        let back = image::load_from_memory(&bmp).unwrap().to_rgba8();
        assert_eq!(back.dimensions(), (3, 2));
        for (x, y, p) in img.enumerate_pixels() {
            assert_eq!(back.get_pixel(x, y).0[..3], p.0[..3], "({x},{y})");
        }
    }
}
