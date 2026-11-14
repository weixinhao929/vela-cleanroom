//! wallpaper：壁纸跟随主题的系统侧（§4.4，Material You / matugen 思想内置实现）。
//!
//! 职责：
//!  1. 定位当前壁纸文件——`SystemParametersInfoW(SPI_GETDESKWALLPAPER)`。注意
//!     Windows 对「填充 / 适应」壁纸会转码，SPI 返回的可能是
//!     `%APPDATA%\Microsoft\Windows\Themes\TranscodedWallpaper`（无扩展名的 JPEG），
//!     SPI 为空 / 文件不存在时也回退到该转码副本；解码一律按内容嗅探格式而非扩展名。
//!  2. 解码 + 取色——复用 palette.rs 公共 Oklab 管线，输出主 / 次 / 中性三色候选。
//!  3. `path + mtime` 缓存去抖：同一壁纸（含幻灯片同图重放）不重复解码；命令与
//!     监听线程共享同一缓存。
//!  4. 变化监听——隐藏顶层窗口接收 `WM_SETTINGCHANGE("Wallpaper")` 广播（message-only
//!     窗口收不到广播，故必须是真实顶层窗口，只是永不 Show），400ms 合并抖动后重算，
//!     缓存键变化才 emit `wallpaper:changed`；另每 30s 轮询一次兜底（部分换壁纸工具
//!     不广播，幻灯片切图也走此路）。
//!
//! 前端（lib/wallpaper-theme.ts）在挂载时 `get_wallpaper_palette` 取一次，之后只吃事件。

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::UNIX_EPOCH;

use tauri::AppHandle;

use crate::command_result::{blocking_msg, CommandResult};
use crate::models::{WallpaperPalette, WallpaperPaletteInfo};
use crate::palette;

/// 壁纸变化事件名（载荷 [`WallpaperPaletteInfo`]）。
pub const WALLPAPER_CHANGED_EVENT: &str = "wallpaper:changed";

/// 解码上限：壁纸超过 64MB 极不正常（多半不是图片），直接放弃。
const MAX_WALLPAPER_BYTES: usize = 64 * 1024 * 1024;

/// 缓存键：路径 + 修改时间（毫秒）。幻灯片切到同一张图 mtime 不变即命中。
#[derive(Clone, Debug, PartialEq, Eq)]
struct CacheKey {
    path: PathBuf,
    mtime_ms: u64,
}

struct Cached {
    key: CacheKey,
    info: WallpaperPaletteInfo,
}

static CACHE: Mutex<Option<Cached>> = Mutex::new(None);
/// 解码串行化：命令与监听线程同时到达时只解一次，第二个进来直接命中缓存。
static COMPUTE_GATE: Mutex<()> = Mutex::new(());

fn mtime_ms(path: &Path) -> Option<u64> {
    let meta = std::fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let m = meta.modified().ok()?;
    Some(m.duration_since(UNIX_EPOCH).ok()?.as_millis() as u64)
}

/// 缓存判定（供单测与生产共用）：键相同直接复用；否则 `compute` 并回填。
/// `compute` 失败（None）时保留旧缓存不动——下一次调用会再试。
///
/// R4-17：`compute`（`fs::read` + 解码）在**锁外**执行，写回时才短暂持锁。
/// 此前 `current_palette` 持有 `CACHE` 锁跑解码，期间连「无锁快路径」的缓存
/// 命中都要排队等这把锁（一块 64MB / 1<<26 像素上限的图可达数百毫秒）。
/// 串行化由调用方持有的 `COMPUTE_GATE` 负责，与缓存锁职责分离。
fn resolve_cached<F>(
    slot: &Mutex<Option<Cached>>,
    key: CacheKey,
    compute: F,
) -> Option<WallpaperPaletteInfo>
where
    F: FnOnce() -> Option<WallpaperPaletteInfo>,
{
    if let Some(c) = slot.lock().unwrap_or_else(|p| p.into_inner()).as_ref() {
        if c.key == key {
            return Some(c.info.clone());
        }
    }
    let info = compute()?;
    *slot.lock().unwrap_or_else(|p| p.into_inner()) = Some(Cached {
        key,
        info: info.clone(),
    });
    Some(info)
}

/// 读文件 → 按内容嗅探格式解码 → 公共管线取色。
fn compute_info(path: &Path, mtime_ms: u64) -> Option<WallpaperPaletteInfo> {
    let bytes = match std::fs::read(path) {
        Ok(b) => b,
        Err(e) => {
            log::warn!("wallpaper read failed {}: {e}", path.display());
            return None;
        }
    };
    if bytes.is_empty() || bytes.len() > MAX_WALLPAPER_BYTES {
        log::warn!(
            "wallpaper size out of range ({} bytes): {}",
            bytes.len(),
            path.display()
        );
        return None;
    }
    // TranscodedWallpaper 没有扩展名，`image::open` 会因猜不到格式失败；
    // 一律走 with_guessed_format 按魔数识别。
    // P3-12：解码走统一 Limits 入口（8K 壁纸 7680×4320 在界内；30000×30000
    // 的解压炸弹在分配前被拒，不再先吃数百 MB）。
    const MAX_SIDE: u32 = 16384;
    const MAX_PIXELS: u64 = 1 << 26;
    let Some(img) = crate::files::decode_bytes_with_limits(&bytes, MAX_SIDE, MAX_PIXELS) else {
        log::warn!("wallpaper decode failed: {}", path.display());
        return None;
    };
    let p = palette::extract_palette(&img);
    Some(WallpaperPaletteInfo {
        path: path.to_string_lossy().into_owned(),
        mtime_ms,
        palette: WallpaperPalette {
            primary: p.primary.hex(),
            secondary: p.secondary.map(|c| c.hex()),
            neutral: p.neutral.hex(),
        },
    })
}

/// `SPI_GETDESKWALLPAPER` 返回的路径（可能为空串 = 纯色桌面 / 幻灯片过渡瞬间）。
#[cfg(windows)]
fn spi_wallpaper_path() -> Option<PathBuf> {
    use windows::Win32::UI::WindowsAndMessaging::{
        SystemParametersInfoW, SPI_GETDESKWALLPAPER, SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS,
    };
    // 长路径上限（u16 数量）；SPI 按 uiParam 截断，不会越界。
    let mut buf = [0u16; 32_768];
    let ok = unsafe {
        SystemParametersInfoW(
            SPI_GETDESKWALLPAPER,
            buf.len() as u32,
            Some(buf.as_mut_ptr() as *mut _),
            SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0),
        )
    };
    if ok.is_err() {
        return None;
    }
    let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    if len == 0 {
        return None;
    }
    Some(PathBuf::from(String::from_utf16_lossy(&buf[..len])))
}

/// 转码副本候选（SPI 路径不可用时兜底）。`TranscodedWallpaper` 是当前实际显示的
/// 那一张（含填充 / 适应处理），取色效果反而更贴近用户所见。
fn transcoded_candidates() -> Vec<PathBuf> {
    let Some(appdata) = std::env::var_os("APPDATA") else {
        return Vec::new();
    };
    let themes = PathBuf::from(appdata)
        .join("Microsoft")
        .join("Windows")
        .join("Themes");
    vec![
        themes.join("TranscodedWallpaper"),
        themes.join("TranscodedWallpaper.jpg"),
    ]
}

/// 解析出一个确实存在的壁纸文件。
fn resolve_wallpaper_file() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        if let Some(p) = spi_wallpaper_path() {
            if p.is_file() {
                return Some(p);
            }
            log::debug!(
                "SPI wallpaper path not a file, trying transcoded copies: {}",
                p.display()
            );
        }
    }
    transcoded_candidates().into_iter().find(|p| p.is_file())
}

/// 当前壁纸的取色快照（缓存命中不解码）。取不到壁纸文件 / 解码失败返回 None。
pub fn current_palette() -> Option<WallpaperPaletteInfo> {
    let path = resolve_wallpaper_file()?;
    let mtime = mtime_ms(&path)?;
    let key = CacheKey {
        path: path.clone(),
        mtime_ms: mtime,
    };
    // 快路径：不持解码闸门直接查缓存。
    if let Some(c) = CACHE.lock().unwrap_or_else(|p| p.into_inner()).as_ref() {
        if c.key == key {
            return Some(c.info.clone());
        }
    }
    let _gate = COMPUTE_GATE.lock().unwrap_or_else(|p| p.into_inner());
    // 进闸后再查一次（等待期间可能已被另一线程算好），未命中则**在 CACHE 锁外**
    // 解码——见 [`resolve_cached`] 的 R4-17 说明。
    resolve_cached(&CACHE, key, || compute_info(&path, mtime))
}

/// 当前壁纸取色快照（缓存命中不解码；无壁纸 / 解码失败返回 null）。
/// 壁纸是公开桌面属性，任何窗口都可读，不设窗口闸门（速记窗也要跟随主题）。
#[tauri::command]
pub async fn get_wallpaper_palette(
    window: tauri::Window,
) -> CommandResult<Option<WallpaperPaletteInfo>> {
    // E-6：壁纸路径 + 主色对外部页面是环境侧信道，收本地 UI 窗名单
    // （trusted + super-panel/fullscreen，壁纸主题取色需要）。
    crate::require_local_ui(&window)?;
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]；JoinError 文案由
    // command_result 统一给，闭包只回裸值故补 `Ok::<_, String>`。
    blocking_msg(|| Ok::<_, String>(current_palette())).await
}

/// Windows：`SystemParametersInfoW(SPI_SETDESKWALLPAPER)` 把桌面壁纸设为指定
/// 图片。SPIF_UPDATEINIFILE | SPIF_SENDCHANGE 让系统广播 WM_SETTINGCHANGE——
/// 本模块的监听线程据此在防抖后重发 `wallpaper:changed`，样式页的「当前壁纸」
/// 高亮随之刷新，无需前端再主动拉取。
#[cfg(windows)]
fn set_wallpaper_impl(path: &str) -> Result<(), String> {
    use windows::Win32::UI::WindowsAndMessaging::{
        SystemParametersInfoW, SPIF_SENDCHANGE, SPIF_UPDATEINIFILE, SPI_SETDESKWALLPAPER,
        SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS,
    };
    // P3-61：`is_file()` 对 UNC 会触发 SMB 认证（NetNTLMv2 外泄），先拦。
    crate::files::reject_unc_path(path)?;
    let p = PathBuf::from(path);
    if !p.is_file() {
        return Err(format!("壁纸文件不存在: {path}"));
    }
    // SPI 需要 UTF-16 且以 NUL 结尾的完整路径。
    let mut wide: Vec<u16> = path.encode_utf16().collect();
    wide.push(0);
    let ok = unsafe {
        SystemParametersInfoW(
            SPI_SETDESKWALLPAPER,
            0,
            Some(wide.as_ptr() as *mut core::ffi::c_void),
            SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(SPIF_UPDATEINIFILE.0 | SPIF_SENDCHANGE.0),
        )
    };
    ok.map_err(|e| format!("设置壁纸失败: {e}"))
}

#[cfg(not(windows))]
fn set_wallpaper_impl(_path: &str) -> Result<(), String> {
    Err("当前平台不支持设置桌面壁纸".into())
}

/// 把桌面壁纸设为指定图片（样式页「壁纸」区）。仅受信窗口可调用——
/// 更换系统壁纸与 set_desktop_icons 同级，属于可感知的系统状态变更。
#[tauri::command]
pub async fn set_desktop_wallpaper(window: tauri::Window, path: String) -> CommandResult<()> {
    if !crate::trusted_window(window.label()) {
        return Err("untrusted window".into());
    }
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]（闭包已返回 `Result<_, String>`）。
    blocking_msg(move || set_wallpaper_impl(&path)).await
}

/// 单张缩略图：解码 → 最长边 ≤ `MAX_EDGE` → PNG → base64 data URL。
/// 与 `files::read_image_data_url` 的差异是面向批量小图（列表网格），
/// 上限小得多，单张失败返回 None 不影响整批。
fn thumbnail_data_url(path: &str) -> Option<String> {
    use base64::Engine as _;
    const MAX_EDGE: u32 = 320;
    const MAX_BYTES: u64 = 64 * 1024 * 1024;
    // R4-16：`\\attacker\share\x` 这类 UNC 路径会在 `metadata`/解码时触发 SMB
    // 认证（NetNTLMv2 外泄）。`set_wallpaper_impl` 早已拦，缩略图这条漏了——
    // 可达路径是持久化/导入的 `recentWallpapers`（`StylePage` 直接喂给本命令），
    // 故在**触盘前**先拦（`list_directory` 的 UNC 拦截管不到这条）。
    crate::files::reject_unc_path(path).ok()?;
    if std::fs::metadata(path).ok()?.len() > MAX_BYTES {
        return None;
    }
    // `image::open` 只按扩展名选解码器，网图常见 JPEG 字节存成 .png 的
    // 扩展名错位会解码失败（网格显示破损占位）。与 compute_info 一致：
    // 按魔数嗅探格式，嗅探不出时保留扩展名兜底。
    // P3-12：同款 Limits 预算（此前裸 decode：声明 30000×30000 的几十 KB
    // PNG 会先分配数百 MB 再缩略）。
    const MAX_SIDE: u32 = 16384;
    const MAX_PIXELS: u64 = 1 << 26;
    let img =
        crate::files::decode_path_with_limits(std::path::Path::new(path), MAX_SIDE, MAX_PIXELS)?;
    let img = if img.width() > MAX_EDGE || img.height() > MAX_EDGE {
        img.thumbnail(MAX_EDGE, MAX_EDGE)
    } else {
        img
    };
    let mut png = std::io::Cursor::new(Vec::new());
    img.write_to(&mut png, image::ImageFormat::Png).ok()?;
    let b64 = base64::engine::general_purpose::STANDARD.encode(png.into_inner());
    Some(format!("data:image/png;base64,{b64}"))
}

/// 批量读取图片缩略图（样式页壁纸网格）：与请求顺序一一对应，单张失败为 null。
/// 每批**解码**上限 32 张（防一次 IPC 拉爆内存）；超出部分不再解码，但仍在
/// 结果里占位为 null，保证「下标 ↔ 路径」一一对应不被静默破坏（R4-16）。
/// 仅受信窗口可调用。
#[tauri::command]
pub async fn read_image_thumbnails(
    window: tauri::Window,
    paths: Vec<String>,
) -> CommandResult<Vec<Option<String>>> {
    if !crate::trusted_window(window.label()) {
        return Err("untrusted window".into());
    }
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]（闭包本身返回 `Result<_, String>`）。
    blocking_msg(move || {
        const MAX_THUMBS: usize = 32;
        let mut out: Vec<Option<String>> = paths
            .iter()
            .take(MAX_THUMBS)
            .map(|p| thumbnail_data_url(p))
            .collect();
        // R4-16：截断不再缩短返回值——超限项补 null（当前唯一消费者
        // `StylePage` 自己按 32 分批，永远走不到这里，但契约不再靠调用方自律）。
        out.resize(paths.len(), None);
        if paths.len() > MAX_THUMBS {
            log::warn!(
                "read_image_thumbnails: {} paths requested, only {MAX_THUMBS} decoded",
                paths.len()
            );
        }
        Ok(out)
    })
    .await
}

/// 启动壁纸变化监听线程（非 Windows 为 no-op）。
pub fn start_wallpaper_watcher(app: AppHandle) {
    #[cfg(windows)]
    win_watcher::start(app);
    #[cfg(not(windows))]
    {
        let _ = app;
        log::info!("wallpaper watcher: unsupported platform, skipped");
    }
}

#[cfg(windows)]
mod win_watcher {
    use std::cell::RefCell;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Mutex;

    use tauri::{AppHandle, Emitter};
    // RM-05：不再需要 PCWSTR——WM_SETTINGCHANGE 的 lParam 一律不解引用。
    use windows::core::w;
    use windows::Win32::Foundation::{HINSTANCE, HWND, LPARAM, LRESULT, WPARAM};
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetMessageW, KillTimer,
        PeekMessageW, PostQuitMessage, RegisterClassW, SetTimer, TranslateMessage, MSG,
        PEEK_MESSAGE_REMOVE_TYPE, WINDOW_EX_STYLE, WM_DESTROY, WM_DISPLAYCHANGE, WM_QUIT,
        WM_SETTINGCHANGE, WM_TIMER, WNDCLASSW, WS_OVERLAPPED,
    };

    use super::WALLPAPER_CHANGED_EVENT;

    // 窗口过程是 `extern "system"` 无法捕获环境：AppHandle 放在消息循环线程的 TLS。
    thread_local! {
        static WATCH_APP: RefCell<Option<AppHandle>> = const { RefCell::new(None) };
    }

    /// 上次已 emit 的缓存键（path, mtime_ms）；相同则不重复下发。
    static LAST_EMITTED: Mutex<Option<(String, u64)>> = Mutex::new(None);
    /// 解码工作线程在飞标志：抖动期内不叠加解码，轮询兜底会补上。
    static IN_FLIGHT: AtomicBool = AtomicBool::new(false);

    const DEBOUNCE_TIMER_ID: usize = 0x5750_4c31; // "WPL1"
    const POLL_TIMER_ID: usize = 0x5750_4c32; // "WPL2"
    const DEBOUNCE_MS: u32 = 400;
    const POLL_MS: u32 = 30_000;
    /// `SPI_SETDESKWALLPAPER`：部分调用方以 wParam 传 SPI 动作而 lParam 为空。
    const SPI_SETDESKWALLPAPER_RAW: usize = 0x0014;

    /// 在工作线程重算；缓存键变化才 emit。`prime=true` 只预热缓存与 LAST_EMITTED
    /// （启动时前端会主动拉一次，此处不发事件，避免首帧双重应用）。
    fn refresh(prime: bool) {
        let Some(app) = WATCH_APP.with(|c| c.borrow().clone()) else {
            return;
        };
        if IN_FLIGHT.swap(true, Ordering::SeqCst) {
            return;
        }
        std::thread::spawn(move || {
            let result = std::panic::catch_unwind(super::current_palette);
            IN_FLIGHT.store(false, Ordering::SeqCst);
            let info = match result {
                Ok(Some(i)) => i,
                Ok(None) => return,
                Err(_) => {
                    log::error!("wallpaper palette computation panicked");
                    return;
                }
            };
            let key = (info.path.clone(), info.mtime_ms);
            let mut last = LAST_EMITTED.lock().unwrap_or_else(|p| p.into_inner());
            if last.as_ref() == Some(&key) {
                return;
            }
            *last = Some(key);
            drop(last);
            if prime {
                return;
            }
            log::info!("wallpaper changed: {} (mtime {})", info.path, info.mtime_ms);
            // RUST-9（第九轮审查，与 live-folder/clipboard 事件同口径）：
            // 载荷含本机壁纸文件绝对路径，全局 emit 会投给任意 WebView（含
            // web-preview 远程页）——emit_filter 限定受信窗口。
            if let Err(e) = app.emit_filter(WALLPAPER_CHANGED_EVENT, info, |win| match win {
                tauri::EventTarget::WebviewWindow { label }
                | tauri::EventTarget::Webview { label }
                | tauri::EventTarget::Window { label }
                | tauri::EventTarget::AnyLabel { label } => crate::trusted_window(label),
                _ => false,
            }) {
                log::warn!("emit {WALLPAPER_CHANGED_EVENT} failed: {e}");
            }
        });
    }

    /// WM_SETTINGCHANGE 是否代表「壁纸变了」（纯判定，无解引用，便于测试）。
    ///
    /// RM-05：**绝不解引用 lParam**。WM_SETTINGCHANGE 的 lParam 是广播方进程
    /// 地址空间里的裸指针（系统不做跨进程封送），本进程对它 `PCWSTR::to_string`
    /// 只可能读到垃圾或直接访问违例——此前本机任意进程发一次畸形广播就能让
    /// Vela 崩在 `wnd_proc` 里。判定因此只用 wParam：
    ///  - `SPI_SETDESKWALLPAPER`（0x0014）：系统/`SystemParametersInfo` 路径的
    ///    标准形态，无论 lParam 是否给出都重算；
    ///  - `wParam == 0 && lParam == 0`：无参数泛化广播（部分第三方壁纸切换器
    ///    如此），重算成本只是一次 stat+解码，放行；
    ///  - 其余（Policy / Environment / intl / 其它 SPI 动作 / 带字符串的第三方
    ///    广播）：忽略。第三方带 "Wallpaper" 标签的广播由此漏掉也无妨——
    ///    30s 兜底轮询（`POLL_TIMER_ID`）会补上。
    ///
    /// P2-09：`wParam == 0` 且 **lParam 非空**的形态（第三方切换器带
    /// "Wallpaper" 标签的广播）此前被判 false——修复 RM-05 时为了防止解引用
    /// 把这一形态一并砍掉了，而前端只吃事件、不自轮询，该形态的壁纸变更要等
    /// 30s 兜底轮询才反映到样式页高亮。
    /// 现按「wParam==0 一律可能是壁纸变更」放行：lParam 仍然**绝不解引用**
    /// （跨进程裸指针），判定只看标量；代价最多是静默期后多算一次壁纸缩略图
    /// （stat + 解码），远小于把真实变更漏掉 30s。
    pub(super) fn setting_change_is_wallpaper(wparam: usize) -> bool {
        wparam == SPI_SETDESKWALLPAPER_RAW || wparam == 0
    }

    /// WM_SETTINGCHANGE 的判定入口（只读标量，无 unsafe 操作）。
    fn is_wallpaper_change(wparam: WPARAM, lparam: LPARAM) -> bool {
        // lParam 只用于判断「是否为空」，不解引用（见 setting_change_is_wallpaper）。
        let _ = lparam;
        setting_change_is_wallpaper(wparam.0)
    }

    unsafe extern "system" fn wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        match msg {
            WM_SETTINGCHANGE => {
                if is_wallpaper_change(wparam, lparam) {
                    // 重置式防抖：连续广播（设置页拖动预览、幻灯片过渡）只在静默 400ms 后重算一次。
                    let _ = SetTimer(Some(hwnd), DEBOUNCE_TIMER_ID, DEBOUNCE_MS, None);
                }
                LRESULT(0)
            }
            // R4：显示器拓扑变化（热插拔/分辨率/DPI/主屏切换）系统会向全部
            // 顶层窗口广播 WM_DISPLAYCHANGE——本窗口顺带转发给 monitor watcher
            // （事件化，取代其 3s 轮询；watcher 侧仍有 30s 兜底轮询）。
            WM_DISPLAYCHANGE => {
                crate::monitor::wake_monitor_watcher();
                // 拓扑变化后壁纸可能跟随重排（每屏壁纸），也重算一次。
                let _ = SetTimer(Some(hwnd), DEBOUNCE_TIMER_ID, DEBOUNCE_MS, None);
                LRESULT(0)
            }
            WM_TIMER => {
                if wparam.0 == DEBOUNCE_TIMER_ID {
                    let _ = KillTimer(Some(hwnd), DEBOUNCE_TIMER_ID);
                    refresh(false);
                } else if wparam.0 == POLL_TIMER_ID {
                    refresh(false);
                }
                LRESULT(0)
            }
            WM_DESTROY => {
                PostQuitMessage(0);
                LRESULT(0)
            }
            _ => DefWindowProcW(hwnd, msg, wparam, lparam),
        }
    }

    pub fn start(app: AppHandle) {
        std::thread::spawn(move || {
            WATCH_APP.with(|c| *c.borrow_mut() = Some(app));
            unsafe {
                let hinstance: HINSTANCE = match GetModuleHandleW(None) {
                    Ok(h) => HINSTANCE(h.0),
                    Err(e) => {
                        log::warn!("wallpaper watcher: GetModuleHandleW failed: {e}");
                        return;
                    }
                };
                let class_name = w!("VelaWallpaperListener");
                let wc = WNDCLASSW {
                    lpfnWndProc: Some(wnd_proc),
                    hInstance: hinstance,
                    lpszClassName: class_name,
                    ..Default::default()
                };
                if RegisterClassW(&wc) == 0 {
                    // N-3：ERROR_CLASS_ALREADY_EXISTS 时类已在（本实现从无
                    // UnregisterClassW），继续建窗；其余错误放弃（见下 N-9 注）。
                    let err = windows::Win32::Foundation::GetLastError();
                    if err != windows::Win32::Foundation::ERROR_CLASS_ALREADY_EXISTS {
                        log::warn!("wallpaper watcher: RegisterClassW failed ({}); wallpaper changes will not be tracked", err.0);
                        return;
                    }
                }
                // N-9(P3)：泵退出后带退避重建（对齐 clipboard watcher 的口径）——
                // 此前 0/-1 退出仅 KillTimer 结束线程，壁纸追踪当次会话静默失效
                // （依赖它的调色板联动一并失效），无重试无自愈。
                let mut backoff = std::time::Duration::from_secs(10);
                loop {
                    // 真实顶层窗口（非 HWND_MESSAGE）才在 WM_SETTINGCHANGE 广播名单里；
                    // 不带 WS_VISIBLE、零尺寸、不 Show，任务栏 / Alt-Tab 均不可见。
                    let hwnd = match CreateWindowExW(
                        WINDOW_EX_STYLE(0),
                        class_name,
                        w!("Vela Wallpaper Listener"),
                        WS_OVERLAPPED,
                        0,
                        0,
                        0,
                        0,
                        None,
                        None,
                        Some(hinstance),
                        None,
                    ) {
                        Ok(h) => h,
                        Err(e) => {
                            log::warn!(
                                "wallpaper watcher: CreateWindowExW failed: {e}, retry in {:?}",
                                backoff
                            );
                            std::thread::sleep(backoff);
                            backoff = (backoff * 2).min(std::time::Duration::from_secs(300));
                            continue;
                        }
                    };
                    backoff = std::time::Duration::from_secs(10);
                    let _ = SetTimer(Some(hwnd), POLL_TIMER_ID, POLL_MS, None);
                    // 预热：缓存当前壁纸并记下键，重建后首次轮询不会误报"变化"。
                    refresh(true);
                    log::info!("wallpaper watcher started");
                    let mut msg = MSG::default();
                    // GetMessageW 出错返回 -1：as_bool() 对 -1 为真会拿旧 msg 无限
                    // 重复派发。0（WM_QUIT）与 -1（错误）都退出泵、走外层重建。
                    while {
                        let r = GetMessageW(&mut msg, None, 0, 0);
                        r.0 != 0 && r.0 != -1
                    } {
                        let _ = TranslateMessage(&msg);
                        DispatchMessageW(&msg);
                    }
                    let _ = KillTimer(Some(hwnd), POLL_TIMER_ID);
                    // P3-10：泵退出后销毁旧窗口再进下一轮——此前直接建新窗，
                    // 旧 HWND 泄漏（WM_SETTINGCHANGE 广播名单里的僵尸顶层窗
                    // 随重建次数累积）。DestroyWindow 会经 WM_DESTROY 触发
                    // PostQuitMessage，残留的 WM_QUIT 若不抽掉，下一轮泵刚建
                    // 好新窗就被它立即退出，陷入「建窗→秒退→重建」的闪循环。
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
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    fn info(path: &str, mtime: u64, primary: &str) -> WallpaperPaletteInfo {
        WallpaperPaletteInfo {
            path: path.to_string(),
            mtime_ms: mtime,
            palette: WallpaperPalette {
                primary: primary.to_string(),
                secondary: None,
                neutral: "#808080".to_string(),
            },
        }
    }

    #[test]
    fn same_key_hits_cache_without_recompute() {
        let slot: Mutex<Option<Cached>> = Mutex::new(None);
        let calls = Cell::new(0);
        let key = CacheKey {
            path: PathBuf::from("C:/wp/a.jpg"),
            mtime_ms: 1000,
        };
        let a = resolve_cached(&slot, key.clone(), || {
            calls.set(calls.get() + 1);
            Some(info("C:/wp/a.jpg", 1000, "#112233"))
        });
        let b = resolve_cached(&slot, key, || {
            calls.set(calls.get() + 1);
            Some(info("C:/wp/a.jpg", 1000, "#ffffff"))
        });
        assert_eq!(calls.get(), 1, "同键第二次不应重算");
        assert_eq!(a.unwrap().palette.primary, "#112233");
        assert_eq!(
            b.unwrap().palette.primary,
            "#112233",
            "应返回缓存结果而非新算值"
        );
    }

    #[test]
    fn mtime_change_forces_recompute_even_for_same_path() {
        let slot: Mutex<Option<Cached>> = Mutex::new(None);
        let calls = Cell::new(0);
        let _ = resolve_cached(
            &slot,
            CacheKey {
                path: PathBuf::from("C:/wp/a.jpg"),
                mtime_ms: 1000,
            },
            || {
                calls.set(calls.get() + 1);
                Some(info("C:/wp/a.jpg", 1000, "#112233"))
            },
        );
        let r = resolve_cached(
            &slot,
            CacheKey {
                path: PathBuf::from("C:/wp/a.jpg"),
                mtime_ms: 2000,
            },
            || {
                calls.set(calls.get() + 1);
                Some(info("C:/wp/a.jpg", 2000, "#445566"))
            },
        );
        assert_eq!(calls.get(), 2);
        assert_eq!(r.unwrap().palette.primary, "#445566");
    }

    #[test]
    fn failed_compute_keeps_previous_cache() {
        let slot: Mutex<Option<Cached>> = Mutex::new(None);
        let old_key = CacheKey {
            path: PathBuf::from("C:/wp/a.jpg"),
            mtime_ms: 1000,
        };
        let _ = resolve_cached(&slot, old_key.clone(), || {
            Some(info("C:/wp/a.jpg", 1000, "#112233"))
        });
        let r = resolve_cached(
            &slot,
            CacheKey {
                path: PathBuf::from("C:/wp/broken.bin"),
                mtime_ms: 5,
            },
            || None,
        );
        assert!(r.is_none());
        // 旧缓存仍在：老键再来直接命中。
        let again = resolve_cached(&slot, old_key, || panic!("不应重算"));
        assert_eq!(again.unwrap().palette.primary, "#112233");
    }

    /// R4-16：UNC 路径在触盘前就被拒（否则 `metadata`/解码会触发 SMB 认证，
    /// NetNTLMv2 外泄）。`/` 混写形态与 `\\` 同判。
    #[test]
    fn thumbnail_rejects_unc_before_touching_disk() {
        for p in [
            r"\\attacker\share\x.png",
            "//attacker/share/x.png",
            r"\/attacker\share\x.png",
        ] {
            assert!(thumbnail_data_url(p).is_none(), "UNC 路径应被拒绝：{p}");
        }
        // 普通绝对路径不受影响（不存在 → None，但走的是解码失败而非 UNC 拦截）。
        assert!(thumbnail_data_url(r"C:\no\such\file.png").is_none());
    }

    #[test]
    fn compute_info_decodes_extensionless_image_by_content() {
        // 模拟 TranscodedWallpaper：无扩展名文件，内容为 PNG。
        let dir = std::env::temp_dir().join(format!("vela-wp-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("TranscodedWallpaper");
        let img = image::RgbaImage::from_pixel(40, 30, image::Rgba([30, 110, 220, 255]));
        let mut bytes: Vec<u8> = Vec::new();
        image::DynamicImage::ImageRgba8(img)
            .write_to(
                &mut std::io::Cursor::new(&mut bytes),
                image::ImageFormat::Png,
            )
            .unwrap();
        std::fs::write(&path, &bytes).unwrap();

        let info = compute_info(&path, 42).expect("应能按内容解码");
        assert_eq!(info.mtime_ms, 42);
        assert_eq!(info.palette.primary, "#1e6edc");
        assert_eq!(info.palette.neutral, "#1e6edc");
        assert!(info.palette.secondary.is_none());
        assert!(info.path.ends_with("TranscodedWallpaper"));

        // 非图片内容：安全返回 None。
        std::fs::write(&path, b"not an image at all").unwrap();
        assert!(compute_info(&path, 43).is_none());
        // 空文件同样 None。
        std::fs::write(&path, b"").unwrap();
        assert!(compute_info(&path, 44).is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn mtime_ms_rejects_missing_and_directories() {
        assert!(mtime_ms(Path::new("C:/definitely/not/here.jpg")).is_none());
        assert!(
            mtime_ms(&std::env::temp_dir()).is_none(),
            "目录不是壁纸文件"
        );
    }

    /// RM-05：WM_SETTINGCHANGE 只信 wParam，lParam 一律不解引用（跨进程裸
    /// 指针）。判定表锁死「哪些广播值得重算」，防止后续把解引用加回来。
    #[cfg(windows)]
    #[test]
    fn wm_settingchange_verdict_only_trusts_wparam() {
        use super::win_watcher::setting_change_is_wallpaper as verdict;
        const SPI_SETDESKWALLPAPER: usize = 0x0014;
        // 标准壁纸广播：重算。
        assert!(verdict(SPI_SETDESKWALLPAPER));
        // wParam==0：无参数泛化广播与第三方带标签广播都放行（P2-09：标签
        // 不可信 ≠ 事件无关；lParam 一律不解引用）。
        assert!(verdict(0));
        // 其它 SPI 动作 / 策略 / 环境变更：忽略。
        assert!(!verdict(0x002F)); // SPI_SETWORKAREA
        assert!(!verdict(0x0019)); // SPI_SETDESKPATTERN
        assert!(!verdict(0x0017)); // SPI_SETMENUANIMATION 等无关项
        assert!(!verdict(0x0071)); // SPI_SETLOGICALDPIOVERRIDE
    }

    #[test]
    fn thumbnail_decodes_mismatched_extension_by_content() {
        // 网图常见错位：JPEG 字节存成 .png 扩展名。缩略图必须按内容嗅探
        // 而非扩展名选解码器，否则网格里只剩破损占位图。
        let dir = std::env::temp_dir().join(format!("vela-thumb-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let img = image::DynamicImage::ImageRgb8(image::RgbImage::from_pixel(
            40,
            30,
            image::Rgb([220, 110, 30]),
        ));
        let mut jpeg: Vec<u8> = Vec::new();
        img.write_to(
            &mut std::io::Cursor::new(&mut jpeg),
            image::ImageFormat::Jpeg,
        )
        .unwrap();
        let fake_png = dir.join("fake.png");
        std::fs::write(&fake_png, &jpeg).unwrap();
        assert!(fake_png.to_string_lossy().ends_with(".png"));

        let url = thumbnail_data_url(fake_png.to_string_lossy().as_ref())
            .expect("JPEG 内容的 .png 应能出缩略图");
        assert!(url.starts_with("data:image/png;base64,"));

        // 真 PNG 与非图片内容两条基线路径不受影响。
        let mut png: Vec<u8> = Vec::new();
        img.write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
            .unwrap();
        let real_png = dir.join("real.png");
        std::fs::write(&real_png, &png).unwrap();
        assert!(thumbnail_data_url(real_png.to_string_lossy().as_ref()).is_some());
        let junk = dir.join("junk.png");
        std::fs::write(&junk, b"not an image").unwrap();
        assert!(thumbnail_data_url(junk.to_string_lossy().as_ref()).is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
