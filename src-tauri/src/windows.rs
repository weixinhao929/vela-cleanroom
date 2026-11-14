//! 窗口辅助：widget 层窗口枚举、设置窗口唤起、全局速记窗口、命令面板全局呼出编排。
//! 从 lib.rs 拆出，供托盘、全局快捷键与 setup 共用。

use crate::command_result::{blocking_msg, CommandResult};
use crate::satellite_window::{
    PhysicalPlacement, PhysicalRect, SatelliteActivation, SatelliteFallback, SatelliteGeometry,
    SatellitePaint, SatelliteReveal, SatelliteShell, SatelliteSpec,
};
use crate::webview_builder::SecureWebview;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;

use tauri::{Emitter, Listener, Manager};

/* ------------------------------------------------------------------ */
/* P1-3：本地窗口的导航守卫                                             */
/* ------------------------------------------------------------------ */

/// 本地窗口是否允许导航到该 URL。
///
/// 受信判定只看 `window.label()`，不看当前文档 origin：任一 `widget-*` 窗口
/// 一旦发生远程导航（中键点击链接、把 URL 拖进窗口、页面内 `location.href`），
/// label 仍是 `widget-0`，而这个 label 在 `trusted_window` 白名单里——远程页
/// 就此接管一个受信 label，可以调自定义命令、读 asset 协议图片。
///
/// 生产环境只允许应用自身的 origin；开发环境另放行 vite devUrl（仅 debug 构建）。
pub(crate) fn navigation_allowed(url: &tauri::Url) -> bool {
    let host = url.host_str().unwrap_or("");
    match url.scheme() {
        // macOS / Linux 的自有协议
        "tauri" => host == "localhost",
        // Windows 上 tauri://localhost 映射为 http://tauri.localhost；
        // 不允许任何其它 http(s) 目标（含 asset.localhost 的文档化导航）。
        "http" | "https" => {
            host == "tauri.localhost"
                || (cfg!(debug_assertions) && matches!(host, "localhost" | "127.0.0.1"))
        }
        // 内联资源不作为文档导航目标，但 WebView 内部会用它们做局部加载。
        "asset" | "data" | "blob" | "about" => true,
        _ => false,
    }
}

/// `window.open` / 目标 `_blank` 的统一处置：一律拒绝在应用内新建窗口，
/// 交给系统默认浏览器外开——否则远程页会拿到一个新的受信 webview。
pub(crate) fn deny_new_window<R: tauri::Runtime>(
    url: tauri::Url,
    _features: tauri::webview::NewWindowFeatures,
) -> tauri::webview::NewWindowResponse<R> {
    if matches!(url.scheme(), "http" | "https" | "mailto") {
        let _ = crate::files::open_url_external(url.as_str());
    }
    tauri::webview::NewWindowResponse::Deny
}

/// All widget-layer windows (one transparent full-screen window per monitor).
/// The settings window ("settings") is excluded.
pub fn all_widget_windows(app: &tauri::AppHandle) -> Vec<tauri::WebviewWindow> {
    app.webview_windows()
        .into_iter()
        .filter(|(label, _)| label.starts_with("widget-"))
        .map(|(_, w)| w)
        .collect()
}

/// 显示/隐藏小组件层：任一桌面窗口可见则全部隐藏，否则全部显示。
/// Ctrl+Alt+D 全局快捷键与 `--toggle-layer` 命令面共用同一行为。
///
/// 显隐编排（层显隐淡入淡出）：隐藏前向每个桌面 WebView 发 `layer:fade-out`
/// （前端挂 `.layer-vanishing` 播 ~180ms 淡出，见 `src/lib/layer-fade.ts`），
/// 到点无条件 hide——WebView 无响应时只是退化为原有瞬时隐藏；显示时先 show
/// 再发 `layer:fade-in`，此刻呈现的正是隐藏前的透明末帧，前端播 keyframes
/// 淡入还原。reduce-motion 由前端全局 0.001s 压缩兜底，无需 Rust 感知。
pub fn toggle_widget_layer(app: &tauri::AppHandle) {
    let windows = all_widget_windows(app);
    let any_visible = windows.iter().any(|w| w.is_visible().unwrap_or(false));
    if !any_visible {
        // P2-01：显示走单一入口（bump 代际 + show + 锚点 + 重采几何 + fade-in）。
        show_widget_layer(app);
        return;
    }
    for w in &windows {
        let _ = tauri::Emitter::emit_to(app, w.label(), "layer:fade-out", ());
    }
    // 层要隐藏了：命令面板呼出期间做的临时置顶/前台编排必须撤销，否则主窗
    // 会永久停在 topmost 且脱离桌面层（RW-05：这条路径此前没有释放点）。
    release_palette_window(app);
    // B-6：spawn 前 bump 代际，淡出线程到点校验——快速连按显隐热键时，
    // 旧 fade 线程不再把「刚 show 回来的层」再 hide 掉。
    let gen = mark_layer_hide();
    let handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(layer_fade_hide_after_ms()));
        if !hide_still_valid(
            gen,
            LAYER_FADE_GENERATION.load(std::sync::atomic::Ordering::Acquire),
            LAYER_WANT_VISIBLE.load(std::sync::atomic::Ordering::Acquire),
        ) {
            return; // 已有更新的显示/隐藏编排：本次 hide 作废。
        }
        for w in all_widget_windows(&handle) {
            let _ = w.hide();
        }
        // P2：淡出线程上的 hide 完成后重采几何（隐藏窗口不参与命中）。本线程
        // 不是主线程，投递执行。
        let tick = handle.clone();
        let _ = handle.run_on_main_thread(move || crate::widget::refresh_geometry_all(&tick));
    });
}

/// 层显隐编排代际：每次 toggle_widget_layer 递增，旧淡出线程据此自杀。
static LAYER_FADE_GENERATION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// 层「期望可见性」（RW-02）：true = 最近一次编排是「显示」。淡出线程到点后
/// 与代际一起复核——代际挡「有更新的编排」，本标志挡「显示发生在 hide 线程
/// spawn 之后、代际自增之前」的窄窗（跨线程调用顺序无法只靠代际表达）。
static LAYER_WANT_VISIBLE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(true);

/// 任何「显示层」的路径都必须调用（RW-02）：作废在飞淡出线程 + 记期望可见。
pub(crate) fn mark_layer_show() {
    use std::sync::atomic::Ordering;
    LAYER_WANT_VISIBLE.store(true, Ordering::Release);
    LAYER_FADE_GENERATION.fetch_add(1, Ordering::AcqRel);
}

/// 「隐藏层」路径统一记账：记期望隐藏并返回本轮代际（hide 线程到点据此复核）。
///
/// P2-15：**任何** 隐藏路径都必须经此——toggle 的隐藏分支、托盘菜单「隐藏
/// 小组件」、单个 widget 窗的 Alt+F4 / CloseRequested。此前后两条只逐窗
/// `hide()`，期望位仍是 true：热插拔 / 空屏对账新建的窗按「层可见」直接出现
/// 在桌面，`toggle_widget_layer` 的 `any_visible` 也随即翻成「可见」（再按热键
/// 方向相反，要按两次）。
pub(crate) fn mark_layer_hide() -> u64 {
    use std::sync::atomic::Ordering;
    LAYER_WANT_VISIBLE.store(false, Ordering::Release);
    LAYER_FADE_GENERATION.fetch_add(1, Ordering::AcqRel) + 1
}

/// 层「期望可见性」只读查询（P2-15）：建窗可见性据此判定，而不是拿某个窗口的
/// 瞬时 `is_visible` 反推——用户可能整层隐藏（各窗都不可见），也可能只关了某
/// 一块屏。期望位是唯一由显隐编排维护的事实源。
/// 层期望可见性的一次性查询（隐藏态新建/重载窗的首帧自愈依据）。
///
/// 新增窗只在期望可见时 show，前端 `layer-fade` 拿不到 `layer:fade-out`
/// 会从 `layerHidden=false` 起步；开机/建窗后主动查一次本命令即可对齐。
#[tauri::command]
pub fn get_layer_visible(window: tauri::Window) -> Result<bool, String> {
    crate::require_trusted(&window)?;
    Ok(layer_want_visible())
}

pub(crate) fn layer_want_visible() -> bool {
    LAYER_WANT_VISIBLE.load(Ordering::Acquire)
}

/// 淡出线程到点后的复核（RW-02 的纯状态机，单测覆盖）：代际被刷新（期间又有
/// 新的显示/隐藏编排）或期望可见位翻回 true → 本次 hide 作废。
fn hide_still_valid(expected_gen: u64, current_gen: u64, want_visible: bool) -> bool {
    current_gen == expected_gen && !want_visible
}

/// 淡出播完再 hide 的保底等待时间：略长于前端标准档淡出（--dur-fx 200ms），
/// 留出事件分发与首帧余量。此前裸 hide() 是整层一帧瞬隐/瞬现，观感突兀。
const LAYER_FADE_HIDE_AFTER_MS: u64 = 240;

/// 前端上报的当前速度档层淡出时长（--dur-fx 毫秒；0 = 未上报）。
/// 设置→动效速度档变化时由 theme-engine.applySettings 推送（set_layer_fade_ms）。
static LAYER_FADE_FX_MS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// 实际 hide 等待 = max(保底 240, 前端淡出 + 40ms 余量)：速度档调慢后 --dur-fx
/// 变长，恒定 240ms 会把淡出从中间掐断；保底下限不变——WebView 无响应时仍
/// 退化为瞬时隐藏，绝不会藏不掉。
fn layer_fade_hide_after_ms() -> u64 {
    use std::sync::atomic::Ordering;
    let fx = LAYER_FADE_FX_MS.load(Ordering::Relaxed);
    if fx == 0 {
        LAYER_FADE_HIDE_AFTER_MS
    } else {
        LAYER_FADE_HIDE_AFTER_MS.max(fx + 40)
    }
}

/// 前端（theme-engine）在速度档应用后上报当前 --dur-fx 毫秒数。
/// E-15：挂受信窗口闸门 + 钳 0..=2000——此前无闸门且 u64 未钳制，被注入的
/// 远程页可上报 u64::MAX 让层隐藏近乎无限延迟。
#[tauri::command]
pub fn set_layer_fade_ms(window: tauri::Window, ms: u64) -> Result<(), String> {
    crate::require_trusted(&window)?;
    use std::sync::atomic::Ordering;
    LAYER_FADE_FX_MS.store(ms.min(2000), Ordering::Relaxed);
    Ok(())
}

/// 窗口 label → 桌面锚定方式（`widget-top-<slot>` 走 topmost，其余贴桌面）。
fn widget_anchor_mode(label: &str) -> crate::desktop_anchor::AnchorMode {
    if label.starts_with("widget-top-") {
        crate::desktop_anchor::AnchorMode::TopmostOnly
    } else {
        crate::desktop_anchor::AnchorMode::Desktop
    }
}

/// 确保小组件层可见：隐藏则全部显示；已可见不动，从不隐藏（与 toggle 语义区分）。
///
/// P2-01：**这是「显示层」的唯一入口**（toggle 显示分支 / 托盘「显示」/ 命令
/// 面板呼出 / 灵动岛面板 / 托盘「显示器 N」全部走这里）。三件事必须成套：
/// 1. `mark_layer_show`——作废在飞淡出线程（RW-02）；
/// 2. `show` + 重贴锚点 + 重采几何——窗口真的可见、命中表当场生效；
/// 3. 补发 `layer:fade-in`——隐藏时前端挂了 `.layer-vanishing`（CSS 常驻
///    `opacity: 0`，只有 fade-in 回调摘类），漏发就得到「窗口可见、命中已生效、
///    DOM 全透明」的隐形吞点击全屏窗，即 RW-02 想消灭的「按了没反应」。
///
/// 此前只有 toggle 的显示分支发 fade-in，另外两条路径只做 1+2。
pub fn show_widget_layer(app: &tauri::AppHandle) {
    let windows = all_widget_windows(app);
    let labels: Vec<String> = windows.iter().map(|w| w.label().to_string()).collect();
    run_layer_show(
        &labels,
        |label| {
            let Some(w) = windows.iter().find(|w| w.label() == label) else {
                return;
            };
            if !w.is_visible().unwrap_or(false) {
                let _ = w.show();
            }
            // 显示后重贴锚点：`ShowWindow(SW_SHOW)` 会把窗口提到普通 band 顶部，
            // 窗口过程虽然也会把它拉回桌面之上，但显式补一次能让首帧就落在正确
            // 位置，避免一帧穿帮。
            crate::desktop_anchor::resnap(w, widget_anchor_mode(w.label()));
        },
        // P2：有窗口从隐藏翻显（或不确定）就重采几何——同 toggle_widget_layer
        // 的理由，重显后立即恢复点击命中。调用方（快捷键 handler/命令面板编排）
        // 都在主线程。
        || crate::widget::refresh_geometry_all(app),
        |label| {
            let _ = tauri::Emitter::emit_to(app, label, "layer:fade-in", ());
        },
    );
}

/// 立即隐藏整层（P2-15 的「隐藏」统一入口）：托盘菜单「隐藏小组件」等不走
/// 淡出编排的入口改调这里——记期望隐藏（作废在飞淡出线程）→ 撤销命令面板
/// 编排 → 逐窗 hide → 重采几何。与 [`toggle_widget_layer`] 的隐藏分支共用
/// [`mark_layer_hide`]，两条路径不再各写一套（此前托盘这条不更新期望位）。
pub fn hide_widget_layer(app: &tauri::AppHandle) {
    mark_layer_hide();
    // RW-05：层被收起后不再有前端关闭事件（面板随层一起消失），临时置顶 /
    // 脱离桌面的编排必须就地撤销。
    release_palette_window(app);
    for w in all_widget_windows(app) {
        /* 托盘「隐藏」不走淡出编排，但前端需要同一个信号把动画/节拍挂起：
        Tauri 的 Win32 hide 不会同步 WebView2 的 visibilityState，漏发就等于
        窗口已不可见而 CSS 动画仍在产帧。立即 hide 只是不播淡出，不碍事。 */
        let _ = tauri::Emitter::emit_to(app, w.label(), "layer:fade-out", ());
        let _ = w.hide();
    }
    // P2：隐藏窗口不参与命中（widget.rs 的 visible 标记），立即重采。
    crate::widget::refresh_geometry_all(app);
}

/// 「显示层」三件套的可测内核（P3-20）：**先** bump 代际与期望位，**再**逐窗
/// 显示 + 贴锚点，然后重采几何，**最后**逐窗补发 `layer:fade-in`。
///
/// 顺序即契约：代际必须早于任何 UI 动作（否则在飞淡出线程可能在显示之后才复核）；
/// fade-in 必须晚于重采几何（前端拿到命中表时已可点击）。
fn run_layer_show(
    labels: &[String],
    show: impl Fn(&str),
    settle: impl Fn(),
    fade_in: impl Fn(&str),
) {
    mark_layer_show();
    for label in labels {
        show(label);
    }
    settle();
    for label in labels {
        fade_in(label);
    }
}

/// 全局呼出命令面板期间对主窗口做的临时编排，面板关闭时按此撤销。
struct PaletteSummon {
    /// 呼出前的前台窗口原生句柄：面板关闭后把前台还给它（Spotlight 语义）。
    prev_foreground: isize,
    /// 所有者（呼出时承担主屏职责的 widget 窗 label）。该窗被销毁（拔屏 /
    /// 空屏对账 / WebView 崩溃）后本次编排已无人撤销，必须就地释放 RW-05。
    owner: String,
    /// 呼出时刻：前端 `command-palette:closed` 丢失（崩溃 / 重载）时的自愈
    /// 基准——超过 [`PALETTE_SUMMON_TTL_MS`] 的编排在下次呼出/释放前先撤销。
    at: std::time::Instant,
}

static PALETTE_SUMMON: Mutex<Option<PaletteSummon>> = Mutex::new(None);

/// 命令面板编排的自愈超时（毫秒）：面板是瞬时 UI，正常停留是秒级。留足
/// 长考/检索余量，但远短于「用户以为应用坏了」的时长——前端漏发关闭事件
/// （崩溃、热重载、被系统挂起）时，主窗不会永久停在 topmost + 脱离桌面层。
const PALETTE_SUMMON_TTL_MS: u64 = 120_000;

/// 编排是否已超时（纯函数，单测覆盖）。
fn palette_summon_expired(age: std::time::Duration, ttl: std::time::Duration) -> bool {
    age >= ttl
}

/// 编排的所有者是否就是该 label（纯函数，单测覆盖）：窗口销毁时只有所有者
/// 才该触发撤销——别的屏的 widget 窗被销毁不影响面板所在窗的编排。
fn palette_owner_matches(owner: &str, label: &str) -> bool {
    !owner.is_empty() && owner == label
}

/// 全局呼出命令面板（Ctrl+Alt+K / `--toggle-palette`）前的窗口编排：
/// 1. 隐藏的层先全部显示；
/// 2. 主小组件窗临时置顶——层窗口默认 always_on_bottom，tao 在每次
///    WM_WINDOWPOSCHANGING 都把它压回 HWND_BOTTOM，仅 set_focus 只拿到键盘焦点、
///    z 序不变，面板会被前台应用整个挡住；置顶与沉底两个标志在 tao 里不互斥，
///    必须先清沉底再置顶；
/// 3. 聚焦主小组件窗——层建窗时 `focused(false)`，其他应用在前台时面板输入框
///    打不进字、Esc 也落到别的窗口。
///
/// 取窗不写死 `"widget-0"`（口径同 [`primary_widget_label`]）：没有 slot 0 的
/// 机器上命令面板会静默失去置顶与聚焦，输入框打不进字。
///
/// 面板已开时再按一次（切换关闭）不重复记录，撤销以第一次呼出时的状态为准。
/// RW-05：编排记录带所有者与时间戳——所有者窗已消失、或上一轮编排超时未撤销
/// （前端漏发 `command-palette:closed`）时先就地自愈，避免「后续呼出不再置顶」。
pub fn summon_palette_window(app: &tauri::AppHandle) {
    show_widget_layer(app);
    let Some(owner) = primary_widget_label(app) else {
        return;
    };
    let Some(primary) = app.get_webview_window(&owner) else {
        return;
    };
    // 自愈：上一轮编排失效（所有者窗已不存在 / 前端漏发关闭事件）→ 先撤销。
    let mut stale = false;
    {
        let guard = PALETTE_SUMMON.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(current) = guard.as_ref() {
            let owner_alive = app.get_webview_window(&current.owner).is_some();
            stale = !owner_alive
                || palette_summon_expired(
                    current.at.elapsed(),
                    std::time::Duration::from_millis(PALETTE_SUMMON_TTL_MS),
                );
        }
    }
    if stale {
        log::warn!("palette summon state was stale (owner gone or timed out); releasing first");
        release_palette_window(app);
    }
    {
        let mut guard = PALETTE_SUMMON.lock().unwrap_or_else(|p| p.into_inner());
        if guard.is_none() {
            // 主小组件窗临时置顶。先解除桌面锚定再置顶：锚定期间窗口过程的
            // WM_WINDOWPOSCHANGING 会把插入点拉回 Progman，HWND_TOPMOST 会被当场吃掉。
            crate::desktop_anchor::detach(&primary);
            let _ = primary.set_always_on_top(true);
            *guard = Some(PaletteSummon {
                prev_foreground: foreground_window_handle(),
                owner,
                at: std::time::Instant::now(),
            });
        }
    }
    let _ = primary.set_focus();
}

/// 面板关闭后的撤销（前端 primary 窗口发 `command-palette:closed` 驱动）：把
/// 主小组件窗送回沉底、前台还给呼出前的应用。窗口内 Ctrl+K 打开的面板没有编排
/// 记录，此处 no-op。
///
/// RW-05：这是**多条**释放路径共用的唯一实现体——前端关闭事件、widget 窗
/// Destroyed（[`release_palette_window_if_owner`]）、层隐藏（toggle/托盘）、
/// 超时自愈（下次呼出时）都走这里。
pub fn release_palette_window(app: &tauri::AppHandle) {
    let Some(summon) = PALETTE_SUMMON
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .take()
    else {
        return;
    };
    // 优先还到编排的所有者窗：主屏职责可能在面板打开期间易主（另一块屏被
    // 拔掉），按最小槽位重算会把 topmost 撤到「另一扇窗」上，被置顶的那扇
    // 反而永久留在 topmost band 里。
    let target = app
        .get_webview_window(&summon.owner)
        .or_else(|| primary_widget_label(app).and_then(|l| app.get_webview_window(&l)));
    if let Some(primary) = target {
        // 关掉置顶后必须重新贴回桌面：否则窗口停在普通窗口 band 顶部，
        // 盖住用户正在用的应用（与旧的 set_always_on_bottom(true) 同职，
        // 但锚点是 Progman 而不是绝对最底）。
        let _ = primary.set_always_on_top(false);
        crate::desktop_anchor::install(&primary, crate::desktop_anchor::AnchorMode::Desktop);
    } else {
        // 所有者窗已不存在：至少把 topmost 状态记入日志，便于现场排查
        // 「某扇窗一直盖住应用」时确认是不是漏撤的编排。
        log::warn!(
            "palette summon released without owner window '{}'; topmost may linger",
            summon.owner
        );
    }
    restore_foreground_window(summon.prev_foreground);
}

/// 超时自愈：编排超过 [`PALETTE_SUMMON_TTL_MS`] 则撤销。
///
/// P2-02：TTL 判定此前只在 `summon_palette_window` 开头跑一次——面板打开时按
/// Alt+F4 / 前端 close 后既不释放、也不再有下一次呼出来触发判定，主窗就永久
/// 停在 topmost + 脱离桌面锚定。现在两条路都补上：`CloseRequested` 直接
/// `release_palette_window_if_owner`，外加本函数由低频心跳（
/// [`start_palette_sentinel`]）复核——前端崩溃/重载漏发关闭事件也能落地。
pub fn release_palette_window_if_expired(app: &tauri::AppHandle) {
    let expired = {
        let guard = PALETTE_SUMMON.lock().unwrap_or_else(|p| p.into_inner());
        match guard.as_ref() {
            Some(s) => {
                palette_summon_expired(
                    s.at.elapsed(),
                    std::time::Duration::from_millis(PALETTE_SUMMON_TTL_MS),
                ) || app.get_webview_window(&s.owner).is_none()
            }
            None => false,
        }
    };
    if expired {
        log::warn!("palette summon expired (no close event); releasing topmost/desktop detach");
        release_palette_window(app);
    }
}

/// 编排 TTL 心跳：低频（30s）复核一次，只在前端漏发关闭事件的异常路径上才
/// 真正动作——`release_palette_window` 本身是幂等的。
pub fn start_palette_sentinel(app: tauri::AppHandle) {
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_secs(30));
        let tick = app.clone();
        let _ = app.run_on_main_thread(move || release_palette_window_if_expired(&tick));
    });
}

/// widget 窗销毁时调用（lib.rs 的 RunEvent::WindowEvent/Destroyed 接线）：
/// 只有被销毁的正是编排所有者时才撤销，其余屏的窗口销毁与面板无关。
pub fn release_palette_window_if_owner(app: &tauri::AppHandle, label: &str) {
    let owned = PALETTE_SUMMON
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .as_ref()
        .map(|s| palette_owner_matches(&s.owner, label))
        .unwrap_or(false);
    if owned {
        log::info!("palette summon owner '{label}' destroyed; releasing topmost/desktop detach");
        release_palette_window(app);
    }
}

/// 主小组件窗 label：现存 `widget-*` 窗口中槽位最小者（= 承担主屏职责的那个）。
///
/// 不能写死 `"widget-0"`：槽位映射按显示器设备名持久化（`monitor:slots`），
/// 曾接过多块屏的机器会出现「没有任何显示器落在 slot 0」的状态——此时
/// widget-0 压根不会被创建，写死取窗只会静默拿到 None，依赖主屏的功能
/// （热键定向、待确认日程落盘等）全部无声失效。口径与 lib.rs 心跳、
/// shortcuts.rs 热键的既有 failover 注释一致：主屏职责由最小槽位的幸存窗口
/// 接管，重建出更低槽位后自动回到它。一个 widget 窗都没有时返回 None。
pub fn primary_widget_label(app: &tauri::AppHandle) -> Option<String> {
    app.webview_windows()
        .into_keys()
        .filter_map(|label| {
            label
                .strip_prefix("widget-")
                .and_then(|slot| slot.parse::<usize>().ok())
                .map(|slot| (slot, label))
        })
        .min_by_key(|(slot, _)| *slot)
        .map(|(_, label)| label)
}

/// 本窗口是否承担「主小组件窗」职责（前端 `isPrimaryWidgetWindow()` 的取值源）。
///
/// 前端启动期拉一次并缓存：口径与 [`primary_widget_label`] 同源，避免前端再
/// 写死 `widget-0` 而整族「单例职责」（番茄钟主时钟、通知留档、托盘事件、
/// 外部日程落盘）在无 slot 0 的机器上静默停摆。非 widget 窗（settings /
/// snip …）恒为 false——主屏职责只归 widget 层。
#[tauri::command]
pub fn is_primary_widget_window(window: tauri::Window) -> Result<bool, String> {
    crate::require_local_ui(&window)?;
    Ok(primary_widget_label(window.app_handle()).as_deref() == Some(window.label()))
}

/// Rust → widget-\* 窗：主小组件窗易主（载荷 = 新主窗 label，空串 = 无 widget 窗）。
///
/// widget 窗集增减（显示器热插拔 / 空屏对账销毁）后主屏职责会移交给幸存的
/// 最小槽位窗，而各窗前端启动期缓存的 primary 标记不会自己变——被拔掉主屏
/// 的机器上，幸存窗永远认为「不是我」，外部日程落盘 / 通知留档整族静默停摆
/// （Rust 侧 emit_apply 按实时 label 定向，事件投到了没挂宿主的窗口）。
/// 前端（lib/tauri.ts）收到后重查 [`is_primary_widget_window`] 刷新缓存。
pub const EVENT_PRIMARY_CHANGED: &str = "widget:primary-changed";

/// 广播主小组件窗易主（widget 窗创建/销毁后调用，任意线程可调）。
pub fn emit_primary_widget_changed(app: &tauri::AppHandle) {
    let label = primary_widget_label(app).unwrap_or_default();
    let _ = app.emit_filter(EVENT_PRIMARY_CHANGED, label, |win| match win {
        tauri::EventTarget::WebviewWindow { label }
        | tauri::EventTarget::Webview { label }
        | tauri::EventTarget::Window { label }
        | tauri::EventTarget::AnyLabel { label } => label.starts_with("widget-"),
        _ => false,
    });
}

#[cfg(windows)]
fn foreground_window_handle() -> isize {
    crate::win_probe::foreground_hwnd()
        .map(|h| h.0 as isize)
        .unwrap_or(0)
}

#[cfg(not(windows))]
fn foreground_window_handle() -> isize {
    0
}

#[cfg(windows)]
fn restore_foreground_window(hwnd: isize) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{IsWindow, SetForegroundWindow};
    if hwnd == 0 {
        return;
    }
    let hwnd = HWND(hwnd as *mut std::ffi::c_void);
    // SAFETY: 句柄可能已失效（对方应用已关闭），先 IsWindow 校验；
    // SetForegroundWindow 被拒绝时只是不还前台，无其它副作用。
    unsafe {
        if IsWindow(Some(hwnd)).as_bool() {
            let _ = SetForegroundWindow(hwnd);
        }
    }
}

#[cfg(not(windows))]
fn restore_foreground_window(_hwnd: isize) {}

/// 设置窗的唯一创建路径（原 tauri.conf.json 静态窗口挪成 builder：P0 关窗
/// 即销毁后，重建必须走与首建完全相同的参数，静态配置 + builder 两处定义
/// 会漂移）。所有唤起方（托盘/快捷键/CLI/启动）都经 show_settings_window
/// 到这里，不存在别的创建点。
pub fn create_settings_window(
    app: &tauri::AppHandle,
) -> Result<tauri::WebviewWindow, tauri::Error> {
    let win = tauri::WebviewWindowBuilder::new(
        app,
        "settings",
        tauri::WebviewUrl::App("index.html#/settings".into()),
    )
    .title("Vela")
    .inner_size(1040.0, 720.0)
    .min_inner_size(760.0, 520.0)
    // P1-3：导航守卫 + 新窗口外开（见 navigation_allowed / deny_new_window）。
    .harden()
    .center()
    .decorations(false)
    .transparent(true)
    .shadow(true)
    .skip_taskbar(false)
    .resizable(true)
    .maximizable(true)
    .visible(false)
    .build()?;
    // [ANTICAPTURE]：开关开启时出生即带防截屏属性。
    crate::anticapture::apply_if_enabled(&win);
    // P0：关闭 = 销毁（renderer 随之释放，约省一个 WebView2 渲染进程的
    // 常驻内存）。例外：本窗已是最后一个窗口时只隐藏——全部窗口销毁会触发
    // ExitRequested(code=None)，与「注销/关机会话结束」无法区分，prevent_exit
    // 会把应用挂进「阻止关机」名单（见 lib.rs run-loop 注释），保持常驻
    // 语义必须永远留一个活窗口。
    let close_win = win.clone();
    win.on_window_event(move |event| {
        if let tauri::WindowEvent::CloseRequested { api, .. } = event {
            let app = close_win.app_handle();
            let others = app
                .webview_windows()
                .into_iter()
                .filter(|(label, _)| label != "settings")
                .count();
            if others == 0 {
                api.prevent_close();
                let _ = close_win.hide();
                log::info!("settings is the last window; hidden instead of destroyed");
            } else {
                log::info!("settings window closed; destroying webview (P0 lazy recreate)");
                // 不 prevent_close：默认关闭路径即销毁窗口。
            }
        }
    });
    Ok(win)
}

/// P0-b：仅首次运行弹设置窗。判定用 settings 表的哨兵键（首次落库后永存），
/// 不依赖视图/布局键——它们只在用户编辑后才写，无法区分「新用户」与
/// 「装了但没动过布局的用户」。标记写失败只是下次启动再弹一次，无害。
const BOOT_SETTINGS_SEEN_KEY: &str = "boot:settings-shown";

pub fn show_settings_on_first_boot(app: &tauri::AppHandle) {
    let first_run = match app.try_state::<crate::AppState>() {
        Some(state) => match state.read_db.acquire() {
            Ok(conn) => crate::repositories::SettingsRepo::get(&conn, BOOT_SETTINGS_SEEN_KEY)
                .ok()
                .flatten()
                .is_none(),
            Err(_) => true,
        },
        None => true,
    };
    if !first_run {
        log::info!("boot: not first run — starting in tray + widget layer only");
        return;
    }
    if let Some(state) = app.try_state::<crate::AppState>() {
        if let Ok(conn) = crate::db::lock_db(&state.db) {
            if let Err(e) =
                crate::repositories::SettingsRepo::set(&conn, BOOT_SETTINGS_SEEN_KEY, "1")
            {
                log::warn!("persisting boot-seen flag failed: {e}");
            }
        }
    }
    show_settings_window(app);
}

/// 超时兜底（H1/H2 就绪握手）：设置/速记窗 visible(false) 创建后由前端首帧
/// 自行显示（main.tsx 握手）；前端崩溃或事件路径失效时窗口会永不出现——
/// 这里在超时后检查仍未可见则强制显示。窗口已销毁则 no-op。
pub(crate) fn spawn_show_fallback(app: &tauri::AppHandle, label: &str, timeout_ms: u64) {
    let app = app.clone();
    let label = label.to_string();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(timeout_ms));
        if let Some(w) = app.get_webview_window(&label) {
            if !w.is_visible().unwrap_or(true) {
                log::warn!("window {label} not ready in {timeout_ms}ms; forcing show");
                let _ = w.show();
                let _ = w.set_focus();
            }
        }
    });
}

/// 唤起设置窗口：托盘左键、托盘菜单、Ctrl+Alt+S、CLI `--settings` 与启动
/// 共用同一行为。P0 后设置窗不再常驻：关闭即销毁，唤起时约 1s 冷启动重建。
/// 冷启动（H2）：窗口 visible(false) 创建，等前端首帧就绪握手（main.tsx
/// 自行 show）后再出现——此前 build() 返回即 show()，WebView 尚未加载，
/// 透明+阴影窗口先以一块空影出现再闪进闪屏。热路径（窗口仍在）立即显示。
pub fn show_settings_window(app: &tauri::AppHandle) {
    let window = match app.get_webview_window("settings") {
        Some(w) => w,
        None => {
            // INFO + 耗时：P0 后设置窗「关闭即销毁」，每次冷启动重建都要在主线程
            // 上 build 一个新 WebView2。这条日志是「主线程被建窗堵住多久」的
            // 现场证据（用户报「更多设置后点托盘无响应」时先看这里）。
            let started = std::time::Instant::now();
            match create_settings_window(app) {
                Ok(_) => {
                    log::info!(
                        "settings window recreated in {}ms",
                        started.elapsed().as_millis()
                    );
                    spawn_show_fallback(app, "settings", 3000);
                    return;
                }
                Err(e) => {
                    log::error!("recreating settings window failed: {e}");
                    return;
                }
            }
        }
    };
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
}

/// FE-1（第八轮审查 P2）：前端唤起设置窗的 IPC 包装。P0「关闭即销毁」后，
/// 前端 `WebviewWindow.getByLabel("settings")` 在窗已销毁时返回 null，
/// openSettingsWindow 此前无创建分支 → 六个前端入口静默失效。建窗参数的
/// 单一事实源在 create_settings_window（勿在前端复刻）；闸门 require_trusted：
/// 唤起入口全部在 widget 窗（卡片深度设置/命令面板/DockTile/画布/更新提醒）。
#[tauri::command]
pub fn reopen_settings_window(window: tauri::Window, app: tauri::AppHandle) -> Result<(), String> {
    crate::require_trusted(&window)?;
    // P0-挂起修复（复现：右键磁贴「更多设置」→ 点托盘整机无响应）：
    // 同步命令跑在主线程，而它是在调用方 WebView 的 IPC 消息回调里被调用的。
    // 若此时设置窗已销毁（P0「关闭即销毁」），本调用会**在 WebView2 事件回调
    // 内联**执行 create_settings_window → build() 新建一个 WebView2：新建
    // 浏览器/渲染进程要等数百 ms～数秒，而内联执行会把主线程整段堵死——
    // 期间托盘、设置窗、所有小组件窗口一起无响应，且**不产生任何日志**
    // （日志要落在同一主线程的消息处理里）。派发到主线程事件循环的下一轮：
    // 经异步线程调 run_on_main_thread（不再是内联），命令本身立即返回。
    // 导航接力不受影响：调用方已先写 pending-nav（见 tauri.ts openSettingsWindow），
    // 新窗挂载期自行消费。
    let app2 = app.clone();
    tauri::async_runtime::spawn(async move {
        let handle = app2.clone();
        let _ = app2.run_on_main_thread(move || show_settings_window(&handle));
    });
    Ok(())
}

/// W-067 全局速记：已存在则置前，否则创建一个无边框置顶小窗（前端
/// P3-60：卫星窗「操作自己」的唯一命令（show / hide）。
///
/// 为什么要有：Tauri 2 的 `core:window:allow-show` / `allow-hide` 等写权限在
/// capability 里是**按 label 定位**的——`getCurrentWindow()` 之外还能
/// `Window.getByLabel("任意")`，被注入的启动台/超级面板因此能弹/藏别的窗口。
/// 把「显示自己」交给 Rust：注入面拿不到 label 参数，命令只作用于调用者本窗。
///
/// P2-14：闸门 = [`crate::local_ui_window`]（受信窗 + super-panel / fullscreen）
/// 加上 `quick-note`——该窗的 allow-show / allow-set-focus / allow-unminimize
/// 已从 capability 删除（此前 quick-note 恰是命令层认定的最低信任窗，却持有
/// 「弹 / 藏 / 抢焦点」任意窗口的能力）。它的首帧自显与关闭退场改由本命令
/// 承担，而命令只作用于调用者本窗；web-preview 远程页与未知 label 仍被拒。
#[tauri::command]
pub fn self_window_action(window: tauri::Window, action: String) -> Result<(), String> {
    if !crate::local_ui_window(window.label()) && !crate::quick_note_self_window(window.label()) {
        return Err("untrusted window".into());
    }
    match action.as_str() {
        "show" => {
            let _ = window.show();
            let _ = window.set_focus();
        }
        "hide" => {
            let _ = window.hide();
        }
        other => return Err(format!("不支持的窗口动作: {other}")),
    }
    Ok(())
}

/// W-067 全局速记：已存在则置前，否则创建一个无边框置顶小窗（前端
/// index.html#quick-note）。
///
/// 落屏跟随鼠标：多屏用户在副屏工作时 `Ctrl+Alt+Q` 应弹在当前屏，而不是
/// 固定主屏（屏坐标跨屏距离可能很远）。取光标所在显示器，失败回主屏；
/// 再失败回固定坐标。
///
/// RW-06：复用分支（窗已存在）此前只 `show + set_focus`——第一次在哪呼出就
/// 永远弹在那块屏，双屏用户在另一块屏工作时速记窗会出现在别屏应用后面。
/// 现在两条分支共用同一套落位计算（光标 → `monitor_from_point` → 物理
/// `set_position/set_size`）。
///
/// P2-16：`quick-note` 现在 **关闭即隐藏**（见 [`show_or_create_quick_note_now`]
/// 的 CloseRequested 处理器），因此热键的常态路径是复用分支；冷建只在进程内首次
/// 呼出时发生，且派发到主线程事件循环的下一轮执行——不在热键回调（主线程）
/// 里内联 `build()` 一个新 WebView2（那会把托盘 / 设置 / 所有 widget 窗一起
/// 堵住数百 ms～数秒，且不产生任何日志）。
pub fn show_or_create_quick_note(app: &tauri::AppHandle) {
    if app.get_webview_window("quick-note").is_none() {
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
            let inner = handle.clone();
            if let Err(e) = handle.run_on_main_thread(move || show_or_create_quick_note_now(&inner))
            {
                log::warn!("quick-note: dispatch create to main thread failed: {e}");
            }
        });
        return;
    }
    show_or_create_quick_note_now(app);
}

/// [`show_or_create_quick_note`] 的实现体（必须在主线程调用：建窗 / 落几何）。
fn show_or_create_quick_note_now(app: &tauri::AppHandle) {
    const QUICK_NOTE_W: f64 = 380.0;
    const QUICK_NOTE_H: f64 = 230.0;
    let placement = quick_note_placement(app, QUICK_NOTE_W, QUICK_NOTE_H);
    match app.get_webview_window("quick-note") {
        Some(w) => {
            if let Some(p) = &placement {
                // 物理坐标：混合 DPI 下不能被逻辑坐标的回乘基准（窗口创建期的
                // 主屏 scale）污染，见首建分支同一段注释。
                let _ = w.set_position(p.position);
                let _ = w.set_size(p.size);
            }
            let _ = w.show();
            let _ = w.set_focus();
            // P2-16（续）：复用分支现在会重复显示同一个 WebView（关闭=隐藏），
            // 前端据此重算落点便签并回收输入框焦点——原来每次呼出都是新挂载，
            // 复用后不再有挂载期的一次性初始化。定向投递到本窗（不必唤醒其余
            // WebView）。
            let _ = w.emit_to(w.label(), "quick-note:shown", ());
        }
        None => {
            let (w, h) = (QUICK_NOTE_W, QUICK_NOTE_H);
            // P2：混合 DPI 下逻辑坐标会被创建期的主屏 scale 错误回乘——
            // 先算物理矩形，建窗后（visible(false) 期间）用物理坐标精确落位。
            let spec = SatelliteSpec {
                label: "quick-note",
                title: "速记",
                url: tauri::WebviewUrl::App("index.html#quick-note".into()),
                // 与 launcher / snip / super-panel 的差别只有「没有去掉 min/max
                // 位」这一条（历史形态），逐位保留在 `OverlayKeepingMinMax`。
                shell: SatelliteShell::OverlayKeepingMinMax,
                paint: SatellitePaint::Opaque { shadow: true },
                // 物理落位：逻辑尺寸 (w,h) × 目标屏 scale = 物理尺寸，中心对齐。
                geometry: SatelliteGeometry::panel(
                    (w, h),
                    Some((240.0, 240.0)),
                    placement.as_ref().map(|p| {
                        PhysicalPlacement::Rect(PhysicalRect::new(
                            p.position.x,
                            p.position.y,
                            p.size.width,
                            p.size.height,
                        ))
                    }),
                ),
                // H1 就绪握手：首帧前不显示（此前瞬现），前端就绪后自行 show +
                // 入场动画；超时由 spawn_show_fallback 兜底。
                reveal: SatelliteReveal {
                    activation: SatelliteActivation::OnBuild,
                    fallback: SatelliteFallback::Generic(3000),
                },
            };
            match crate::satellite_window::build_satellite_window(app, &spec) {
                Err(e) => log::warn!("failed to open quick-note window: {e}"),
                Ok(win) => {
                    // P2-16：关闭 = 隐藏。此前本窗没有 CloseRequested 处理器，
                    // 前端 close() 直接销毁 → 下次热键命中 None 分支、在主线程
                    // 内联冷建 WebView2；RW-06 的复用落位分支因此是死代码。
                    // 隐藏保留整棵 React 树（草稿是组件态），必须通知前端复位，
                    // 否则下次呼出会看到上次残留的正文。
                    let close_win = win.clone();
                    win.on_window_event(move |event| {
                        if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                            api.prevent_close();
                            let _ = close_win.hide();
                            let _ = close_win.emit_to(close_win.label(), "quick-note:hidden", ());
                        }
                    });
                }
            }
        }
    }
}

/// 速记窗在目标显示器上的物理落位（位置 + 尺寸）。
struct QuickNotePlacement {
    position: tauri::PhysicalPosition<i32>,
    size: tauri::PhysicalSize<u32>,
}

/// 取光标所在显示器（失败回主屏），算出速记窗的物理位置与尺寸。
/// RW-06：首建与复用两条路径都走这里，保证「复用时也跟随光标所在屏」。
fn quick_note_placement(app: &tauri::AppHandle, w: f64, h: f64) -> Option<QuickNotePlacement> {
    let monitor = app
        .cursor_position()
        .ok()
        .and_then(|pos| app.monitor_from_point(pos.x, pos.y).ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten())?;
    let msize = monitor.size();
    let mpos = monitor.position();
    let (x, y, sw, sh) = quick_note_physical_rect(
        (mpos.x, mpos.y, msize.width, msize.height),
        monitor.scale_factor().max(1.0),
        (w, h),
    );
    Some(QuickNotePlacement {
        position: tauri::PhysicalPosition::new(x, y),
        size: tauri::PhysicalSize::new(sw, sh),
    })
}

/// 速记窗物理落位（纯函数，单测覆盖）：目标显示器中心、上移 80 逻辑像素，
/// 尺寸按该屏 scale 换算成物理像素。输入输出都是物理像素——混合 DPI 下
/// 逻辑坐标会被创建期主屏 scale 错误回乘（同 monitor.rs Q-7 的坑）。
fn quick_note_physical_rect(
    monitor: (i32, i32, u32, u32),
    scale: f64,
    logical: (f64, f64),
) -> (i32, i32, u32, u32) {
    let (mx, my, mw, mh) = monitor;
    let (lw, lh) = logical;
    let scale = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    let pw = (lw * scale).round().max(1.0) as u32;
    let ph = (lh * scale).round().max(1.0) as u32;
    let cx = mx as f64 + mw as f64 / 2.0;
    let cy = my as f64 + mh as f64 / 2.0;
    let px = cx - pw as f64 / 2.0;
    let py = cy - ph as f64 / 2.0 - 80.0 * scale;
    (px.round() as i32, py.round() as i32, pw, ph)
}

/**/
pub const FULLSCREEN_KINDS: [&str; 3] = ["clock", "countdown", "pomodoro"];

/* ------------------ Q-36（第四轮审查修复）：全屏窗就绪看门狗 ------------------
 * 全屏专注窗的退出完全依赖前端 JS（FullscreenView 的 Esc/双击监听）：WebView
 * 假死 / chunk 加载失败时，3s 兜底（spawn_show_fallback）只会把这扇无装饰真
 * 全屏窗强制显示出来，用户被困（唯一系统级出口 Alt+F4）。这里在建窗点武装
 * 看门狗：12s 内未收到该代窗口的前端 ready ack → 判定 WebView 不可用 → 关闭
 * 全屏窗并 log warn（用户回到桌面而不是被困）；收到 ack 即失效。正常加载的
 * 窗口在首帧握手时回 ack，完全无感。
 *
 * 代数（generation）设计：每次建窗自增武装代数并注入 URL，前端 ack 原样回
 * 传。复用路径（关旧窗立即重建）下两个竞态都被代数消解——旧窗迟到的 ack 因
 * 代数更小永远追不上新武装；旧看门狗触发时发现武装代数已被替换即自行退役
 * （新窗有自己的看门狗），不会误杀新窗。
 * -------------------------------------------------------------------------- */

/// 前端就绪 ack 事件名（FullscreenView 首帧握手 emit；命名对齐
/// command-palette:closed 的 kebab+冒号惯例）。payload = 建窗代数（数字）。
pub const FULLSCREEN_READY_EVENT: &str = "fullscreen:ready";

/// 看门狗武装代数：每次创建全屏窗自增（从 1 起；0 永不被武装，前端解析失败
/// 回传 0 时等同未 ack，看门狗保持戒备——保守正确）。
static FULLSCREEN_ARM_GEN: AtomicU64 = AtomicU64::new(0);
/// 最近一次 ack 覆盖到的代数（fetch_max 只增不减）。
static FULLSCREEN_ACK_GEN: AtomicU64 = AtomicU64::new(0);

/// 全屏展示窗是否打开。与前台焦点解耦——系统模态对话框可以抢走前台，但
/// 展示窗仍在最上层把桌面层整块盖住，桌面动画/点击穿透没有继续跑的理由。
static FULLSCREEN_DISPLAY_OPEN: AtomicBool = AtomicBool::new(false);
/// 打开态代数：关旧窗→开新窗的复用路径里，旧窗迟到的 Destroyed 不能把新窗
/// 的打开态抹掉。
static FULLSCREEN_DISPLAY_GEN: AtomicU64 = AtomicU64::new(0);

/// 全屏展示窗当前是否打开（presence 的桌面层遮挡判定消费）。
pub(crate) fn fullscreen_display_open() -> bool {
    FULLSCREEN_DISPLAY_OPEN.load(Ordering::Acquire)
}

/// ack 记账：取最大代数——迟到的旧代 ack 无法回退新代的覆盖状态。
fn record_fullscreen_ack(acked: &AtomicU64, gen: u64) {
    acked.fetch_max(gen, Ordering::AcqRel);
}

/// 看门狗触发时的判定：武装代数是否已被 ack 覆盖（≥ 语义）。
fn fullscreen_ack_covers(acked: &AtomicU64, gen: u64) -> bool {
    acked.load(Ordering::Acquire) >= gen
}

/// lib.rs setup 挂接的前端 ack 监听（照 shortcuts.rs 对
/// command-palette:closed 的 listen_any 范式）。event.payload() 是 JSON 序列
/// 化文本（数字 ack 形如 "7"）。
pub fn listen_fullscreen_ready(app: &tauri::AppHandle) {
    app.listen_any(FULLSCREEN_READY_EVENT, |event| {
        if let Ok(gen) = serde_json::from_str::<u64>(event.payload()) {
            record_fullscreen_ack(&FULLSCREEN_ACK_GEN, gen);
        }
    });
}

/// 武装看门狗：12s 后 ack 仍未覆盖本代 → 关闭全屏窗。窗口已被用户正常退出
/// （Esc → close）时 get_webview_window 返回 None，自然 no-op。
fn arm_fullscreen_watchdog(app: &tauri::AppHandle, gen: u64) {
    /// WebView 冷启动（含 vite 分包 chunk 拉取）正常路径 ~1-2s 内完成首帧
    /// 握手；12s 留足慢机器余量，又远短于「被困且无出口」的体验底线。
    const FULLSCREEN_WATCHDOG_MS: u64 = 12_000;
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(FULLSCREEN_WATCHDOG_MS));
        if FULLSCREEN_ARM_GEN.load(Ordering::Acquire) != gen {
            // 已有更新一代的全屏窗接管：本看门狗退役（新窗建窗时已武装自己
            // 的看门狗），不误杀新窗。
            return;
        }
        if fullscreen_ack_covers(&FULLSCREEN_ACK_GEN, gen) {
            return; // 前端已就绪：正常路径，无感。
        }
        if let Some(w) = app.get_webview_window("fullscreen") {
            // X-7（第五轮审查修复）：判定与销毁之间的二次校验——ack 恰在上方
            // fullscreen_ack_covers 返回 false 之后、destroy 生效之前到达
            // （get_webview_window / 日志的微秒级窗口）时，已就绪的窗口会被
            // 误销毁（用户感知「全屏窗刚出现就自动关闭」，重开即恢复）。
            // destroy 前再查一次，把竞态窗口压缩到单条原子 load 级。
            if fullscreen_ack_covers(&FULLSCREEN_ACK_GEN, gen) {
                return;
            }
            log::warn!(
                "fullscreen: webview not ready in {FULLSCREEN_WATCHDOG_MS}ms; closing window to untrap user (Q-36 watchdog)"
            );
            let _ = w.destroy();
        }
    });
}

pub fn show_fullscreen_display(app: &tauri::AppHandle, kind: &str) {
    if !FULLSCREEN_KINDS.contains(&kind) {
        log::warn!("fullscreen: unknown kind {kind}");
        return;
    }
    if let Some(w) = app.get_webview_window("fullscreen") {
        let _ = w.close();
    }
    /* 先落打开态为 false：复用路径要等新窗建好才重新置 true。旧窗迟到的
    Destroyed 事件由代数校验拦住，不会把新窗的 true 抹掉。 */
    FULLSCREEN_DISPLAY_OPEN.store(false, Ordering::Release);
    // Q-36（第四轮审查修复）：武装代数先于建窗自增并注入 URL hash——前端
    // ack 原样回传该代数（防复用路径下旧 ack 让新看门狗失效，见上方机制
    // 注释）。parseFullscreenKind 用 URLSearchParams 按 key 取参，追加的
    // gen 参数不影响其解析；main.tsx 的旧路径重定向整段保留 hash。
    let gen = FULLSCREEN_ARM_GEN.fetch_add(1, Ordering::AcqRel) + 1;
    // fullscreen(true) 由系统放到当前虚拟屏，无需手动解析目标显示器。
    let built = tauri::WebviewWindowBuilder::new(
        app,
        "fullscreen",
        // C-10：fullscreen.html 精简入口（vite 多页），不再共用 index.html
        // 全量主包；hash 段保持 #fullscreen&kind=xx 原样（FullscreenView
        // 靠它解析模式），旧 index.html#fullscreen 路径由 main.tsx 重定向兜底。
        tauri::WebviewUrl::App(format!("fullscreen.html#fullscreen&kind={kind}&gen={gen}").into()),
    )
    .title("Vela 全屏展示")
    .harden()
    .decorations(false)
    .resizable(false)
    .maximizable(false)
    .minimizable(false)
    .skip_taskbar(true)
    .shadow(false)
    .fullscreen(true)
    .visible(false)
    .build();
    if let Err(e) = built {
        log::warn!("fullscreen: build window failed: {e}");
        FULLSCREEN_DISPLAY_OPEN.store(false, Ordering::Release);
    } else {
        if let Ok(w) = &built {
            crate::anticapture::apply_if_enabled(w);
            let open_gen = FULLSCREEN_DISPLAY_GEN.fetch_add(1, Ordering::AcqRel) + 1;
            w.on_window_event(move |event| {
                if matches!(event, tauri::WindowEvent::Destroyed)
                    && FULLSCREEN_DISPLAY_GEN.load(Ordering::Acquire) == open_gen
                {
                    FULLSCREEN_DISPLAY_OPEN.store(false, Ordering::Release);
                }
            });
            FULLSCREEN_DISPLAY_OPEN.store(true, Ordering::Release);
        }
        spawn_show_fallback(app, "fullscreen", 3000);
        // Q-36：WebView 就绪看门狗（必须在每次建窗时随新代数重新武装）。
        arm_fullscreen_watchdog(app, gen);
    }
}

#[tauri::command]
pub async fn show_fullscreen(window: tauri::Window, kind: String) -> CommandResult<()> {
    if !crate::trusted_window(window.label()) {
        return Err("untrusted window".into());
    }
    if !FULLSCREEN_KINDS.contains(&kind.as_str()) {
        return Err("未知的全屏展示模式".into());
    }
    let app = window.app_handle().clone();
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]，JoinError 由 command_result
    // 统一翻译（原 `.map_err(|e| e.to_string())`）；建窗本体无错误返回，
    // 故闭包把 `()` 包成 `Ok(())`。
    blocking_msg(move || -> Result<(), String> {
        show_fullscreen_display(&app, &kind);
        Ok(())
    })
    .await
}

/**/
pub fn show_web_preview(app: &tauri::AppHandle, url: &str) -> Result<(), String> {
    let parsed = url::Url::parse(url).map_err(|_| "无效 URL".to_string())?;
    if parsed.scheme() != "https" && parsed.scheme() != "http" {
        return Err("仅支持 http/https 链接".into());
    }
    crate::system_integration::reject_private_target_pub(url)?;
    if let Some(w) = app.get_webview_window("web-preview") {
        let _ = w.close();
    }
    let built =
        tauri::WebviewWindowBuilder::new(app, "web-preview", tauri::WebviewUrl::External(parsed))
            .title("Vela 网页预览")
            .inner_size(960.0, 660.0)
            .min_inner_size(420.0, 320.0)
            .center()
            .resizable(true)
            .skip_taskbar(false)
            .build();
    if let Err(e) = built {
        log::warn!("web-preview: build window failed: {e}");
        return Err(format!("打开网页浮层失败：{e}"));
    }
    if let Ok(w) = &built {
        crate::anticapture::apply_if_enabled(w);
    }
    Ok(())
}

#[tauri::command]
pub async fn open_web_preview(window: tauri::Window, url: String) -> CommandResult<()> {
    // P1-5 收口：布尔 `trusted_window` → `Cap::Ui` 能力档。trusted 名单还含
    // snip / taskbar-net——两个零交互窄窗没有「打开网页浮层」的业务面，不该
    // 借历史粗判据顺带持有（web-preview 是远程内容入口，能开它的窗越少越
    // 好）。url 的 scheme / 内网目标校验原样留在 show_web_preview，不放宽。
    crate::require_cap(&window, crate::Cap::Ui)?;
    let app = window.app_handle().clone();
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]，JoinError 由 command_result
    // 统一翻译（原 `.map_err(|e| e.to_string())`）。
    blocking_msg(move || show_web_preview(&app, &url)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    /// RW-02：淡出线程到点复核的状态机——只有「代际没被刷新」且「期望仍隐藏」
    /// 时才允许 hide。四条分支各自对应一个现场症状：
    /// ① 正常淡出：照常隐藏；
    /// ② 期间按了显示（代际 +1 且期望可见位翻回 true）：hide 作废——否则就是
    ///    「240ms 内的显示被迟到的 hide 吞掉」；
    /// ③ 期间又有一次隐藏编排（代际 +1、期望仍隐藏）：本次作废，由新线程负责
    ///    ——两条线程同时 hide 虽幂等，但会重复重采几何；
    /// ④ 代际相同但期望可见位已是 true（显示发生在 hide 线程 spawn 之后、
    ///    代际自增之前的窄窗）：仍然作废。
    #[test]
    fn hide_is_valid_only_when_still_wanted_hidden() {
        assert!(hide_still_valid(7, 7, false), "① 正常淡出");
        assert!(!hide_still_valid(7, 8, true), "② 期间显示：作废");
        assert!(!hide_still_valid(7, 8, false), "③ 期间又隐藏：交给新线程");
        assert!(!hide_still_valid(7, 7, true), "④ 期望位翻回可见：作废");
    }

    /// 代际/期望位记账的接线自检：mark_layer_show 必须同时推进代际与期望位，
    /// mark_layer_hide 反之——任一漏掉都会让 ④ 那条窄窗重新出现。P2-15 起
    /// 建窗可见性也读这个期望位（layer_want_visible），所以这里一并断言读侧。
    #[test]
    fn show_and_hide_bookkeeping_moves_generation_and_flag() {
        let gen0 = LAYER_FADE_GENERATION.load(std::sync::atomic::Ordering::Acquire);
        mark_layer_show();
        assert!(LAYER_WANT_VISIBLE.load(std::sync::atomic::Ordering::Acquire));
        assert!(layer_want_visible(), "显示后只读查询必须为 true");
        let gen1 = LAYER_FADE_GENERATION.load(std::sync::atomic::Ordering::Acquire);
        assert!(gen1 > gen0, "显示路径必须 bump 代际");

        let hide_gen = mark_layer_hide();
        assert!(!LAYER_WANT_VISIBLE.load(std::sync::atomic::Ordering::Acquire));
        assert!(!layer_want_visible(), "隐藏后只读查询必须为 false");
        assert_eq!(
            hide_gen,
            LAYER_FADE_GENERATION.load(std::sync::atomic::Ordering::Acquire),
            "hide 返回的就是本轮代际"
        );
        // 刚隐藏时本条线程仍然有效。
        assert!(hide_still_valid(
            hide_gen,
            hide_gen,
            LAYER_WANT_VISIBLE.load(std::sync::atomic::Ordering::Acquire)
        ));
        // 收尾复位：后续用例（或下一轮编排）从「期望可见」起步。
        mark_layer_show();
    }

    /// P3-20：显示层「三件套」的接线与顺序——代际先 bump，逐窗显示，重采几何，
    /// 最后逐窗补发 `layer:fade-in`。旧用例只测纯函数，挡不住「某条路径漏发
    /// fade-in → DOM 全透明却吞点击」这类回归。
    #[test]
    fn layer_show_sequence_bumps_then_shows_then_fades_in() {
        use std::cell::RefCell;
        use std::sync::atomic::Ordering;
        let log = RefCell::new(Vec::<String>::new());
        let gen_before = LAYER_FADE_GENERATION.load(Ordering::Acquire);
        run_layer_show(
            &["widget-0".to_string(), "widget-top-0".to_string()],
            |label| {
                assert!(
                    LAYER_FADE_GENERATION.load(Ordering::Acquire) > gen_before,
                    "显示动作之前代际必须已 bump（否则在飞淡出会吞掉本次显示）"
                );
                log.borrow_mut().push(format!("show:{label}"));
            },
            || log.borrow_mut().push("settle".to_string()),
            |label| log.borrow_mut().push(format!("fade:{label}")),
        );
        assert_eq!(
            *log.borrow(),
            vec![
                "show:widget-0",
                "show:widget-top-0",
                "settle",
                "fade:widget-0",
                "fade:widget-top-0",
            ],
            "顺序必须是：显示全部 → 重采几何 → 补发 fade-in"
        );
        // 收尾复位：后续用例从「期望可见」起步。
        mark_layer_show();
    }

    /// RW-05：编排超时自愈的判定边界（>= 即超时；前端漏发 closed 时靠它兜底）。
    #[test]
    fn palette_summon_expires_at_ttl() {
        let ttl = std::time::Duration::from_millis(PALETTE_SUMMON_TTL_MS);
        assert!(!palette_summon_expired(std::time::Duration::ZERO, ttl));
        assert!(!palette_summon_expired(
            ttl - std::time::Duration::from_millis(1),
            ttl
        ));
        assert!(palette_summon_expired(ttl, ttl));
        assert!(palette_summon_expired(ttl * 2, ttl));
    }

    /// RW-05：只有编排所有者窗的销毁才撤销编排；空 owner 永不匹配
    /// （面板从未全局呼出时不得误撤销别处的置顶）。
    #[test]
    fn palette_owner_matching_is_exact() {
        assert!(palette_owner_matches("widget-0", "widget-0"));
        assert!(!palette_owner_matches("widget-0", "widget-1"));
        assert!(!palette_owner_matches("", "widget-0"));
        assert!(!palette_owner_matches("widget-top-0", "widget-0"));
    }

    /// RW-06：速记窗落位是纯物理计算——复用分支与首建分支共用同一份结果，
    /// 所以「跟随光标所在屏」只需保证这段数学按目标屏（而不是主屏）换算。
    #[test]
    fn quick_note_placement_is_physical_and_per_monitor() {
        // 100% 主屏 1920×1080 @ (0,0)：水平居中，顶部上移 80。
        let (x, y, w, h) = quick_note_physical_rect((0, 0, 1920, 1080), 1.0, (380.0, 230.0));
        assert_eq!((w, h), (380, 230));
        assert_eq!(x, (1920 - 380) / 2);
        assert_eq!(y, (1080 - 230) / 2 - 80);

        // 150% 副屏 2560×1440 @ (1920,0)：尺寸 ×1.5，居中点取副屏中心——
        // 若误按主屏 scale 回乘（旧 bug），窗口会偏到副屏之外。
        let (x, y, w, h) = quick_note_physical_rect((1920, 0, 2560, 1440), 1.5, (380.0, 230.0));
        assert_eq!((w, h), (570, 345));
        assert_eq!(x, 1920 + (2560 - 570) / 2);
        assert_eq!(y, 428); // 720 - 345/2 - 80*1.5 = 427.5 → 四舍五入 428

        // 负坐标屏（放在主屏左侧 / 上方）：落位跟着屏原点走，不会被夹到 0。
        let (x, y, _, _) = quick_note_physical_rect((-1920, -200, 1920, 1080), 1.0, (380.0, 230.0));
        assert_eq!(x, -1920 + (1920 - 380) / 2);
        assert_eq!(y, -200 + (1080 - 230) / 2 - 80);

        // 非法 scale（探测失败吐 0 / NaN）：按 1.0 处理，绝不产出 0 尺寸窗口。
        let (_, _, w, h) = quick_note_physical_rect((0, 0, 800, 600), 0.0, (380.0, 230.0));
        assert_eq!((w, h), (380, 230));
        let (_, _, w, h) = quick_note_physical_rect((0, 0, 800, 600), f64::NAN, (380.0, 230.0));
        assert_eq!((w, h), (380, 230));
    }

    /// Q-36（第四轮审查修复）ack 状态机：代数只增不减——
    /// ① 未 ack 的武装代数不被覆盖（看门狗保持戒备）；
    /// ② 旧窗迟到的 ack（代数 ≤ 当前覆盖值）不能撤销对新代的覆盖状态
    ///   （防复用路径下旧 ack 让新看门狗失效）；
    /// ③ 覆盖是 ≥ 语义：新 ack 天然覆盖一切更早的武装代数。
    #[test]
    fn fullscreen_ack_generation_is_monotonic() {
        let acked = AtomicU64::new(0);
        assert!(!fullscreen_ack_covers(&acked, 1), "武装后未 ack：不覆盖");

        record_fullscreen_ack(&acked, 1);
        assert!(fullscreen_ack_covers(&acked, 1), "同代 ack：覆盖");

        // 旧代（第 1 代）的 ack 迟到落在第 2 代武装之后：不得回退覆盖状态。
        record_fullscreen_ack(&acked, 1);
        assert!(fullscreen_ack_covers(&acked, 1));
        assert!(!fullscreen_ack_covers(&acked, 2), "第 2 代未 ack：仍戒备");

        record_fullscreen_ack(&acked, 2);
        assert!(fullscreen_ack_covers(&acked, 2));
        assert!(fullscreen_ack_covers(&acked, 1), "≥ 语义：旧代天然满足");

        // 前端解析失败回传 0（武装代数从 1 起）：等同未 ack，不构成覆盖。
        record_fullscreen_ack(&acked, 0);
        assert!(!fullscreen_ack_covers(&acked, 3), "0 代 ack 无效");
    }

    /// P1-5：open_web_preview 的闸门契约 = Cap::Ui（不再是布尔
    /// trusted_window）——snip / taskbar-net 从放行名单里掉出去（两个零交互
    /// 窄窗没有网页浮层入口，web-preview 又是远程内容窗口，能开它的窗越少
    /// 越好）；settings / widget-* / launcher / super-panel 保持放行。URL 的
    /// scheme / 内网校验仍由 show_web_preview 原样承担，本闸只管调用方身份。
    #[test]
    fn open_web_preview_gate_is_ui_cap() {
        for label in [
            "settings",
            "widget-0",
            "widget-top-0",
            "launcher",
            "super-panel",
        ] {
            assert!(crate::Cap::Ui.allows(label), "{label} 应能打开网页浮层");
        }
        for label in [
            "snip",
            "taskbar-net",
            "web-preview",
            "quick-note",
            "fullscreen",
            "some-random-window",
            "",
        ] {
            assert!(!crate::Cap::Ui.allows(label), "{label} 不得打开网页浮层");
        }
        // 差集钉住：旧布尔闸门对 snip / taskbar-net 是放行的——这正是本次
        // 收窄的两个 label（能力档改动会让这条断言红，提醒复核本闸门）。
        for label in ["snip", "taskbar-net"] {
            assert!(
                crate::trusted_window(label),
                "旧闸门曾放行 {label}（Cap::Ui 收窄点）"
            );
        }
    }
}
