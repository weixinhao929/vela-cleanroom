//! 启动台（Launcher）—— Dock 栏左侧「开始」按钮唤起的大号应用选择面板。
//!
//! 形态对齐 Windows 开始菜单 / 系统启动台：**独立全屏置顶窗**（透明，
//! `launcher.html` 精简入口），前端在窗口中央画一块玻璃面板，列出全部已安装
//! 应用并提供搜索与键盘导航。
//!
//! 为什么不复用小组件层窗口：`widget-*` 的语义是「桌面上的常驻小组件」——
//! 锚定 Progman、点击穿透、不抢焦点；启动台是**临时浮层**，必须盖住普通
//! 应用并拿到键盘焦点。两者职责不同，因此单开一个 label（也不参与
//! `monitor.rs` 的窗口对账，避免把临时窗算进小组件层）。
//!
//! 生命周期：首次唤起建窗（`visible(false)` + 前端就绪握手），之后只 hide/show
//! ——反复点开始按钮不该每次付一次 WebView2 冷启动（约 300–800ms）。失焦即收，
//! 与开始菜单一致。

use crate::satellite_window::{
    PhysicalRect, SatelliteActivation, SatelliteFallback, SatelliteGeometry, SatellitePaint,
    SatelliteReveal, SatelliteShell, SatelliteSpec,
};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter, Manager, WebviewUrl};

/// 窗口 label（trusted_window / Cap::Ui 的放行名单以它为准）。
pub const LABEL: &str = "launcher";

/// 窗口已存在、再次唤起时发给前端的复位事件（清空搜索 / 回到顶部）。
pub const EVENT_OPEN: &str = "launcher:open";

/// 启动台收起时广播给其他窗口的事件：Dock 的「开始」按钮据此复位 active 态。
pub const EVENT_CLOSED: &str = "launcher:closed";

/// 最近一次「把启动台显示出来」的时刻。
///
/// Windows 在 `show()` 之后、窗口真正拿到激活之前会补发一次 `Focused(false)`
/// ——此时若按「失焦即收」立刻 hide，表现就是**点了开始按钮什么都没出现**
/// （窗口确实建了、也显示了，随即被自己收掉）。因此显示后的一小段宽限期
/// 内忽略失焦事件。
static LAST_SHOWN_AT: Mutex<Option<Instant>> = Mutex::new(None);

/// 宽限期：够覆盖 show → 激活（通常 <100ms），又不至于让「点别处」收不掉。
const FOCUS_GRACE: Duration = Duration::from_millis(500);

/// 首帧兜底时长（前端一直不调 `launcher_ready` 时强制露窗）。
const READY_FALLBACK_MS: u64 = 1600;

/// 前端是否已完成过首帧握手（当前这扇窗）。
///
/// 兜底显示只看它：**窗口显示后前端就绪的那一刻起，兜底必须失效**——否则
/// 「首开 → 点了应用 / 按 Esc 收起」会在 1.6s 到点后被兜底重新 show 一次，
/// 真机表现就是「启动台已经关了又闪一下」（旧实现用通用 spawn_show_fallback，
/// 它只判 `is_visible()`，不知道用户已经主动收起）。
static READY: AtomicBool = AtomicBool::new(false);

/// 窗口是否已经真正露出过一次（正常握手或兜底显示）。
///
/// 用于迟到握手：兜底先亮窗、用户随后收起、前端这时才 ready——不能把已经
/// 关掉的窗口再弹回来。
static SHOWN_ONCE: AtomicBool = AtomicBool::new(false);

/// 窗口代际：每次建窗自增。旧的兜底线程醒来时据此退役——否则「建窗 A →
/// WebView 崩溃销毁 → 立刻重建 B」时，A 的兜底会在 B 还没就绪时抢先 show。
static GENERATION: AtomicU64 = AtomicU64::new(0);

/// 当前这扇窗的建窗时刻（FF-04）。
///
/// READY 闸门原本是「前端没举手就永远不理复用请求」，而前端握手只有挂载时
/// 那一次 + 两次补发；一旦这三发都失败（IPC 抖动 / 前端异常早退），此后每次
/// 点开始按钮都被 Rust 静默忽略，直到进程重启。有了建窗时刻就能给闸门加
/// 时间上限：等够 [`READY_WAIT_LIMIT`] 还没就绪就按「内容已加载、只是握手
/// 丢了」自愈（置 READY 并正常显示），而不是永久卡死。
static CREATED_AT: Mutex<Option<Instant>> = Mutex::new(None);

/// 复用路径最多为「首帧握手」等这么久。
///
/// 前端重试节奏是 0 / 300 / 1000ms（`launcher-ready.ts`），首帧兜底 1.6s；
/// 取 2.5s = 两者都过点之后，仍未 READY 只可能是握手链整体丢包。
const READY_WAIT_LIMIT: Duration = Duration::from_millis(2500);

fn mark_shown() {
    if let Ok(mut slot) = LAST_SHOWN_AT.lock() {
        *slot = Some(Instant::now());
    }
}

fn within_focus_grace() -> bool {
    match LAST_SHOWN_AT.lock() {
        // Option<Instant> 是 Copy：解引用取出后 map，别把 guard 借出去。
        Ok(slot) => (*slot)
            .map(|at| at.elapsed() < FOCUS_GRACE)
            .unwrap_or(false),
        Err(_) => false,
    }
}

/// 复用路径是否允许直接显示（纯函数，单测覆盖；FF-04）。
///
/// - `ready`：前端已握手；
/// - `waited`：建窗至今的时长（`None` = 无建窗记录，理论上不该出现）。
///
/// 未就绪但已等够 [`READY_WAIT_LIMIT`] → 允许（自愈，见 [`CREATED_AT`]）；
/// 未就绪且还在等 → 不允许，交给握手 / 1.6s 兜底显示，避免露出半帧空窗。
fn reuse_allowed(ready: bool, waited: Option<Duration>) -> bool {
    if ready {
        return true;
    }
    match waited {
        Some(d) => d >= READY_WAIT_LIMIT,
        // 有窗口却没有建窗记录（不该发生）：宁可放行也不永久卡住。
        None => true,
    }
}

/// READY 闸门 + 时间上限自愈：返回 true 表示复用路径可以显示。
fn ready_or_adopt() -> bool {
    if READY.load(Ordering::SeqCst) {
        return true;
    }
    let waited = CREATED_AT
        .lock()
        .ok()
        .and_then(|slot| *slot)
        .map(|at| at.elapsed());
    if !reuse_allowed(false, waited) {
        return false;
    }
    log::warn!(
        "launcher: frontend never signalled ready within {}ms; adopting window as ready (FF-04)",
        READY_WAIT_LIMIT.as_millis()
    );
    READY.store(true, Ordering::SeqCst);
    true
}

/// 光标所在显示器（取不到时退主屏）。
fn cursor_monitor(app: &AppHandle) -> Option<tauri::Monitor> {
    app.cursor_position()
        .ok()
        .and_then(|pos| app.monitor_from_point(pos.x, pos.y).ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten())
}

fn show_and_focus(window: &tauri::WebviewWindow) {
    mark_shown();
    SHOWN_ONCE.store(true, Ordering::SeqCst);
    let _ = window.unminimize();
    let _ = window.show();
    if let Err(e) = window.set_focus() {
        // 抢前台被系统拒绝时窗口仍是可见的（面板画在窗口里），只影响键盘焦点；
        // 记一条便于区分「没显示」与「显示了但没拿到焦点」。
        log::warn!("launcher: set_focus failed: {e}");
    }
    if !window.is_visible().unwrap_or(false) {
        log::warn!("launcher: show() 之后仍不可见（窗口可能被系统隐藏）");
    } else {
        log::info!("launcher: shown");
    }
    /* 前台锁定（Windows 的 SetForegroundWindow 限制）会让第一次 set_focus 静默
    失败，窗口于是「可见但收不到键盘」——搜索框打不了字，看起来像半坏。
    窗口此时已可见，隔一拍补一次通常就能拿到焦点。 */
    let retry = window.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(140));
        if !retry.is_focused().unwrap_or(true) {
            let _ = retry.set_focus();
        }
    });
}

/// 把复用窗重新铺到光标所在屏（用户可能把 Dock 挪到了副屏 / 换了主屏）。
fn fit_to_cursor_monitor(app: &AppHandle, window: &tauri::WebviewWindow) {
    let Some(m) = cursor_monitor(app) else {
        return;
    };
    let pos = m.position();
    let size = m.size();
    // 物理落位：`set_position/set_size` 走物理坐标，不做 per-屏换算，
    // 混合 DPI 下与建窗期（builder 逻辑单位 × 主屏 scale）结果一致。
    let _ = window.set_position(tauri::PhysicalPosition::new(pos.x, pos.y));
    let _ = window.set_size(tauri::PhysicalSize::new(size.width, size.height));
}

/// 建窗：全屏透明、无边框、置顶、不占任务栏、开场即聚焦。
///
/// 与 `snip.rs::show_snip_window` 同一范式——builder 只给中立位置，建窗后
/// （`visible(false)` 期间）用**物理**坐标精确落位，避免混合 DPI 下错位。
/// 五步（harden → 建窗 → 物理落位 → 防捕获 → 显窗时序）统一走
/// [`crate::satellite_window::build_satellite_window`]，本函数只留启动台
/// 自己的就绪/代际记账与失焦即收。
fn build_window(app: &AppHandle, m: &tauri::Monitor) -> Result<tauri::WebviewWindow, String> {
    // 新窗口代际：上一扇窗（若被 WebView 崩溃销毁）的就绪/已显示标记不继承。
    GENERATION.fetch_add(1, Ordering::SeqCst);
    READY.store(false, Ordering::SeqCst);
    SHOWN_ONCE.store(false, Ordering::SeqCst);
    // FF-04：记录建窗时刻，复用路径的 READY 闸门据此算等待时长。
    if let Ok(mut slot) = CREATED_AT.lock() {
        *slot = Some(Instant::now());
    }
    let spec = SatelliteSpec {
        label: LABEL,
        title: "Vela 启动台",
        // C-10 同款：独立精简入口（vite 多页），不背主包 3.5 万行 CSS。
        url: WebviewUrl::App("launcher.html".into()),
        shell: SatelliteShell::Overlay,
        /* 透明窗首次 show 会闪一下白蒙版（WebView2 重定向位图未初始化，
        上游 tauri#5170）；`TransparentNoRedirection` 在建窗期就去掉那张
        位图并给控制器透明底色，是根治这两层的唯一位置。 */
        paint: SatellitePaint::TransparentNoRedirection,
        geometry: SatelliteGeometry::monitor_fill(
            PhysicalRect::from_monitor(m),
            m.scale_factor().max(1.0),
        ),
        // 建窗期不抢焦点（`visible(false)` 下 focused 会让隐藏窗先夺焦）；
        // 主路径的键盘焦点由前端首帧就绪后 `launcher_ready` 的 show + set_focus
        // 接管，兜底也由本模块的代际闸门版 `spawn_ready_fallback` 负责
        // （通用版「就绪即失效」不成立，见该函数注释）。
        reveal: SatelliteReveal {
            activation: SatelliteActivation::Deferred,
            fallback: SatelliteFallback::SiteManaged,
        },
    };
    let win = crate::satellite_window::build_satellite_window(app, &spec)
        .map_err(|e| format!("创建启动台窗口失败: {e}"))?;
    /* 窗口层背景刷的清理放在 `launcher_ready`（show 之前）——那里拿到的是
    `tauri::Window`，`Window::set_background_color(None)` 只碰窗口层，
    创建期拿到的 webview 透明背景保持不变；webview 底色的幂等补设与物理落位
    已由 [`crate::satellite_window::build_satellite_window`] 完成。 */
    // 失焦即收：点任务栏 / 切到别的应用 = 用户明确离开。启动应用同样会
    // 触发失焦，因此「点图标 → 窗口消失」自带正确的关闭语义。
    //
    // 两处加固（都是「点了开始按钮什么都没出现」的候选成因）：
    //  1. 宽限期内的失焦不算（见 FOCUS_GRACE）——那是 show 之后系统补发的瞬态；
    //  2. 过了宽限期也不立刻收，隔一拍复核 `is_focused()`：焦点可能被桌面层
    //     窗口瞬时抢走又还回来，直接 hide 会让面板一闪即逝。
    let handle = win.clone();
    win.on_window_event(move |event| {
        if matches!(event, tauri::WindowEvent::Destroyed) {
            // 窗口销毁（WebView 崩溃 / 应用退出）：下一次重建从「未就绪」开始，
            // 否则残留的 READY=true 会让新窗跳过首帧握手、带着空白内容提前露出。
            READY.store(false, Ordering::SeqCst);
            SHOWN_ONCE.store(false, Ordering::SeqCst);
            // FF-04：建窗时刻一并作废，避免拿上一扇窗的「已等够久」误判新窗。
            if let Ok(mut slot) = CREATED_AT.lock() {
                *slot = None;
            }
            return;
        }
        if matches!(event, tauri::WindowEvent::Focused(false)) {
            if within_focus_grace() {
                log::info!("launcher: 忽略显示宽限期内的失焦");
                return;
            }
            let handle = handle.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(220));
                /* 这 220ms 里用户可能已经重新唤起（再点一次开始按钮 / 快捷键）：
                此时窗口刚 show、**还没拿到焦点**，只凭 `is_focused() == false`
                就 hide，会把刚打开的面板又收回去（表现为「闪一下就不见」）。
                所以落 hide 之前再判一次宽限期。 */
                if within_focus_grace() || handle.is_focused().unwrap_or(false) {
                    return;
                }
                let _ = handle.hide();
                let _ = handle.emit(EVENT_CLOSED, ());
                log::info!("launcher: hidden (blur)");
            });
        }
    });
    /* RS-05：启动台是全屏浮层，列出全部已安装应用与用户搜索词，录屏 / 共享时
    必须与其它 Vela 窗同保护——防捕获已由配方在建窗后统一应用（开关关闭时
    `apply_if_enabled` 零成本早退），这里不再重复调用。 */
    Ok(win)
}

/// 显示启动台（不存在则先建窗）。
///
/// 首次建窗后**不** emit `EVENT_OPEN`：前端此时刚挂载，监听还没注册；
/// 它自己按初始态渲染，并由就绪握手显示窗口。复用路径才需要复位事件。
pub fn show_launcher(app: &AppHandle) -> Result<(), String> {
    if let Some(w) = app.get_webview_window(LABEL) {
        /* 窗口存在但前端首帧还没举手（建窗后 200ms 内的第二次点击 / 快捷键）：
        此时 show 会露出一块还没画完的透明窗，紧接着握手再「出现」一次。
        等握手自己显示即可——复用路径不抢跑。
        FF-04：这个闸门必须有时间上限——前端握手只有挂载时那一次 + 两次补发，
        三发全丢时旧实现让启动台直到进程重启都打不开。等够 READY_WAIT_LIMIT
        仍未就绪就自愈（见 [`ready_or_adopt`]）。 */
        if !ready_or_adopt() {
            log::info!("launcher: reuse request ignored (frontend not ready yet)");
            return Ok(());
        }
        fit_to_cursor_monitor(app, &w);
        // 复用窗：通知前端复位（清搜索 / 回顶部 / 重新聚焦输入框），再显示。
        let _ = app.emit_to(LABEL, EVENT_OPEN, ());
        show_and_focus(&w);
        log::info!("launcher: reuse existing window");
        return Ok(());
    }
    let m = cursor_monitor(app).ok_or_else(|| {
        log::warn!("launcher: 未找到可用显示器");
        "未找到可用显示器".to_string()
    })?;
    build_window(app, &m)?;
    // 首帧就绪握手：前端挂载完成后调 `launcher_ready` 自行 show，
    // 避免透明空窗先闪一下；兜底只在「前端始终没就绪」时生效
    // （原先 3s：真机上点一下要等三秒才出现，与「没反应」难区分）。
    spawn_ready_fallback(app, GENERATION.load(Ordering::SeqCst));
    log::info!("launcher: window created, waiting for ready handshake");
    Ok(())
}

/// 兜底是否应该强制显窗（纯函数，单测覆盖）：**前端已就绪后一律不显**。
fn fallback_should_show(ready: bool, visible: bool) -> bool {
    !ready && !visible
}

/// 就绪握手是否应该执行显示（纯函数，单测覆盖）。
///
/// - 已可见：show 幂等，顺带把焦点拿回来；
/// - 从未亮过：正常首帧路径，显示；
/// - 亮过又被收起（兜底先亮窗、用户随后关闭）：迟到的握手不得再弹回来。
fn ready_should_show(first_ready: bool, shown_once: bool, visible: bool) -> bool {
    visible || (first_ready && !shown_once)
}

/// 首帧兜底：前端在 [`READY_FALLBACK_MS`] 内始终没调 `launcher_ready`（WebView
/// 崩溃 / chunk 加载失败）时，至少把窗口亮出来，别让用户「点了没反应」。
///
/// 与通用 `windows::spawn_show_fallback` 的关键差异：**就绪即失效**。通用版只判
/// `is_visible()`，用户首开→关闭后它会在到点时把已收起的启动台重新弹出来
/// ——真机表现「启动台关了又闪一下」，且一个会话只发生一次（窗口复用后不再建窗），
/// 与用户反馈完全吻合。
fn spawn_ready_fallback(app: &AppHandle, generation: u64) {
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(READY_FALLBACK_MS));
        if GENERATION.load(Ordering::SeqCst) != generation {
            // 窗口已被销毁并重建：这条兜底属于上一代，不得碰新窗。
            log::info!("launcher: stale show fallback retired (generation {generation})");
            return;
        }
        if READY.load(Ordering::SeqCst) {
            log::info!("launcher: ready handshake received; skip show fallback");
            return;
        }
        let Some(w) = app.get_webview_window(LABEL) else {
            return;
        };
        if !fallback_should_show(false, w.is_visible().unwrap_or(true)) {
            return;
        }
        log::warn!(
            "window {} not ready in {}ms; forcing show",
            LABEL,
            READY_FALLBACK_MS
        );
        show_and_focus(&w);
    });
}

/// 首建派发：把建窗甩到主线程事件循环的下一轮。
///
/// 与 `windows.rs::reopen_settings_window` 的 P0-挂起修复同一根因：同步命令跑在
/// 主线程上，而它是在调用方 WebView 的 IPC 回调里被调用的——这里内联 `build()`
/// 新建一个 WebView2 要等数百 ms～数秒，期间主线程整段堵死，托盘 / 设置窗 /
/// 所有小组件窗口一起无响应，且**不产生任何日志**（日志要落在同一条主线程的
/// 消息处理里）。真机表现就是「点开始按钮没反应，随后整机卡死」。
fn spawn_show(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Err(e) = show_launcher(&handle) {
                log::warn!("launcher: {e}");
            }
        });
    });
}

/// 显隐翻转（全局快捷键 / 后续托盘入口共用）。
pub fn toggle_launcher(app: &AppHandle) {
    if let Some(w) = app.get_webview_window(LABEL) {
        if w.is_visible().unwrap_or(false) {
            let _ = w.hide();
            let _ = app.emit(EVENT_CLOSED, ());
            return;
        }
        /* 建窗中 / 首帧未就绪：交给握手或兜底显示，热键这一下不抢跑
        （抢跑的后果是露出半帧透明窗，紧接着又「出现」一次）。FF-04：同样带
        时间上限——握手链整体丢失时自愈，否则热键此后永远「按了没反应」。 */
        if !ready_or_adopt() {
            log::info!("launcher: toggle ignored (frontend not ready yet)");
            return;
        }
        // 复用路径：只是铺屏 + show/focus，不进建窗分支，直接做。
        if let Err(e) = show_launcher(app) {
            log::warn!("launcher: {e}");
        }
        return;
    }
    spawn_show(app);
}

/// 前端唤起（Dock 栏开始按钮 / 命令面板）。闸门：全功能受信窗口。
///
/// 全链路打日志：真机上「点了没反应」有三段可能（点击没到 Rust / 建窗失败 /
/// 建了但没显示），只有日志能区分是哪一段——这条命令此前完全静默。
#[tauri::command]
pub fn show_launcher_window(window: tauri::Window) -> Result<(), String> {
    if let Err(e) = crate::require_trusted(&window) {
        log::warn!("launcher: rejected from window {}", window.label());
        return Err(e);
    }
    let app = window.app_handle().clone();
    /* 复用路径（窗口已在）：铺屏 + show/focus 是便宜的同步操作，失败原因
    能直接写回前端提示。首建路径不能内联——见 [`spawn_show`]，否则就是
    「点了没反应 → 整机卡死、日志为零」。代价是建窗失败不再回传给前端
    （改由 spawn_show 里的 warn 日志 + 1.6s 兑底显窗跟踪）。 */
    if app.get_webview_window(LABEL).is_some() {
        return show_launcher(&app);
    }
    spawn_show(&app);
    Ok(())
}

/// 前端主动收起（Esc / 点面板外 / 启动应用后）。只允许启动台窗自己调用。
#[tauri::command]
pub fn hide_launcher(window: tauri::Window) -> Result<(), String> {
    // 字面量而非 LABEL 常量：窗口闸门扫描器（check-window-gates）要求可见的
    // `label() == "..."` 痕迹；值与 [`LABEL`] 保持一致。
    if window.label() != "launcher" {
        return Err("untrusted window".into());
    }
    let _ = window.hide();
    let _ = window.emit(EVENT_CLOSED, ());
    log::info!("launcher: hidden (frontend request)");
    Ok(())
}

/// 首帧就绪握手：窗口由 Rust 以 `visible(false)` 建出，前端画完第一帧才显示。
#[tauri::command]
pub fn launcher_ready(window: tauri::Window) -> Result<(), String> {
    if window.label() != "launcher" {
        return Err("untrusted window".into());
    }
    /* 建窗期的 `background_color` 会顺带给**窗口层**设背景刷（(0,0,0,0)）；
    Tao 的 WM_ERASEBKGND 用 RGB 实心填充、忽略 alpha，不清掉就是黑底。
    这里在 show 之前清掉（窗口仍隐藏，无视觉副作用），webview 的透明背景
    不受影响。 */
    if let Err(e) = window.set_background_color(None) {
        log::warn!("launcher: clear window background failed: {e}");
    }
    // 命令拿到的是 `Window`，`show_and_focus` 要 `WebviewWindow`：按 label 回取同一个窗。
    if let Some(w) = window.app_handle().get_webview_window(LABEL) {
        let first_ready = !READY.swap(true, Ordering::SeqCst);
        let visible = w.is_visible().unwrap_or(false);
        /* 迟到握手（兜底已经先亮过窗、用户随后收起）：不再 show——否则就是
        「关掉的启动台又被自己弹回来」。正常路径（从未亮过）照常显示。 */
        if ready_should_show(first_ready, SHOWN_ONCE.load(Ordering::SeqCst), visible) {
            show_and_focus(&w);
            log::info!("launcher: ready handshake -> shown");
        } else {
            log::info!("launcher: late ready handshake ignored (window already dismissed)");
        }
    } else {
        // 前端已经画完却取不到窗口：说明窗口在握手前就被销毁了。
        log::warn!("launcher: ready 握手时窗口已不存在");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{fallback_should_show, ready_should_show, reuse_allowed, READY_WAIT_LIMIT};
    use std::time::Duration;

    /* FF-04 回归守卫：复用路径的 READY 闸门必须有时间上限，否则（前端）一
    次握手彻底失败 = 启动台直到进程重启都打不开（点开始按钮被静默忽略）。 */
    #[test]
    fn reuse_gate_waits_for_early_handshake() {
        // 刚建窗 / 前端还在首帧：不抢跑（避免露出半帧空窗）。
        assert!(!reuse_allowed(false, Some(Duration::from_millis(50))));
        assert!(!reuse_allowed(false, Some(READY_WAIT_LIMIT / 2)));
    }

    #[test]
    fn reuse_gate_self_heals_after_limit() {
        // 等够上限仍未就绪 → 自愈放行（内容早已加载，丢的只是握手）。
        assert!(reuse_allowed(false, Some(READY_WAIT_LIMIT)));
        assert!(reuse_allowed(false, Some(READY_WAIT_LIMIT * 10)));
    }

    #[test]
    fn reuse_gate_allows_ready_and_unknown() {
        // 已握手：随时可复用。
        assert!(reuse_allowed(true, Some(Duration::from_millis(1))));
        assert!(reuse_allowed(true, None));
        // 有窗口却没有建窗记录（不该发生）：宁可放行也不永久卡住。
        assert!(reuse_allowed(false, None));
    }

    /* 回归守卫（真机反馈「首开启动台关了又闪一下」）：兜底一旦在前端就绪后
    仍能显窗，用户首开→点应用/按 Esc 收起就会在 1.6s 到点被重新弹出来。 */
    #[test]
    fn fallback_never_reopens_after_ready() {
        assert!(!fallback_should_show(true, false));
        assert!(!fallback_should_show(true, true));
    }

    #[test]
    fn fallback_shows_only_before_ready_and_while_hidden() {
        assert!(fallback_should_show(false, false));
        assert!(!fallback_should_show(false, true));
    }

    #[test]
    fn ready_shows_normal_first_handshake() {
        assert!(ready_should_show(true, false, false));
    }

    #[test]
    fn late_ready_does_not_resurrect_dismissed_window() {
        // 兜底先亮窗（shown_once）→ 用户收起 → 前端迟到握手：不得重弹。
        assert!(!ready_should_show(true, true, false));
    }

    #[test]
    fn ready_keeps_fallback_visible_window() {
        assert!(ready_should_show(true, true, true));
    }

    #[test]
    fn duplicate_ready_does_not_show_hidden_window() {
        assert!(!ready_should_show(false, true, false));
    }
}
