//! Widget window behavior: transparent desktop layer, click-through hit testing,
//! edit mode and always-on-top. Mirrors the "float on wallpaper, never steal
//! focus" model used by desktop-widget apps.

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

use crate::AppState;

/// A logical-pixel rectangle reported by the webview marking an interactive
/// element (button, input, draggable handle, ...). The Rust core uses these
/// to decide when to let the window capture mouse events.
///
/// Widget cards additionally carry their `id` and stacking `z` so the core can
/// bring the clicked widget to the front *directly* — even when the
/// click-through race would otherwise swallow the click before it reaches the
/// webview. Non-widget interactive elements leave `id`/`z` as `None`/0.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct InteractiveRect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub z: i32,
}

/// WebView 自报的 CSS 视口尺寸（视觉 px，与 getBoundingClientRect 同空间）。
///
/// 命中表不能用「物理坐标 / window.scale_factor()」硬算：混合 DPI、建窗期
/// DPI 滞后、WebView2 与窗口 state 短暂不一致时，`scale_factor` 未必等于
/// 「物理客户区宽 / CSS 视口宽」。让前端把**实际**视口尺寸一起报上来，命
/// 中换算就能自校准；缺失时仍回退 scale_factor（兼容旧前端）。
#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
pub struct ViewportCss {
    pub w: f64,
    pub h: f64,
}

/// R1-07：视口量级上限（CSS px）。真实 8K 单屏在 200% 缩放下视口也只有
/// 3840，32768 已是数量级余量；超过它只可能来自伪造/布局塌陷。
const MAX_VIEWPORT_PX: f64 = 32_768.0;
/// R1-07：视口量级下限。任何真实窗口的 CSS 视口都不会小于此值。
const MIN_VIEWPORT_PX: f64 = 32.0;
/// R1-07：物理/CSS 比例的合理区间（等价 25%–800% DPI；Windows 实际
/// 100%–350%）。比例越界说明 `physical` 与 `css` 不是同一帧的测量。
const PLAUSIBLE_RATIO_MIN: f64 = 0.25;
const PLAUSIBLE_RATIO_MAX: f64 = 8.0;
/// R1-07：双轴比例一致性容差。两次 innerWidth/innerHeight 报告跨越一次
/// resize 时，可能一轴已是新值、另一轴还是旧值——这种自相矛盾的视口比
/// 「没有视口」（回退 scale_factor）更糟。
const RATIO_AXIS_TOLERANCE: f64 = 0.10;

impl ViewportCss {
    fn usable(self) -> Option<(f64, f64)> {
        (self.w.is_finite() && self.h.is_finite() && self.w > 0.0 && self.h > 0.0)
            .then_some((self.w, self.h))
    }
}

/// P1-B：钩子热路径的共享快照表（命中矩形 / 视口 / 编辑模式）。
///
/// 三项都是「钩子线程每条鼠标事件都要读」的状态。此前每次都调
/// `app.state::<AppState>()`——Tauri 的 state 管理器是 TypeIdMap + RwLock，
/// 跨线程每次读都要抢一把全局锁；整表替换还会在写锁内 clone 全部屏的
/// 矩形 Vec（O(总矩形数)）。
///
/// 现在：setup 时把 `Arc<HitTables>` 交给本模块的静态入口
/// （[`init_hit_tables`]），钩子回调直接读静态、零 state 锁；每屏矩形存
/// `Arc<[InteractiveRect]>`，写侧只在锁内换外层小 map（O(屏数)）。命令与
/// 几何重采经 `AppState.hit_tables` 访问同一个 Arc——单一事实源，不复制状态。
pub struct HitTables {
    /// label → 该屏的命中矩形（快照 Arc；写侧整表换新，读侧 O(1) clone）。
    pub(crate) regions:
        std::sync::RwLock<Arc<std::collections::HashMap<String, Arc<[InteractiveRect]>>>>,
    /// label → WebView 实际 CSS 视口（视觉 px），与 regions 同生命周期。
    pub(crate) viewports: std::sync::RwLock<Arc<std::collections::HashMap<String, ViewportCss>>>,
    /// 编辑模式：钩子热路径逐事件读，无锁 AtomicBool。
    pub(crate) edit_mode: std::sync::atomic::AtomicBool,
}

impl HitTables {
    pub fn new() -> Self {
        Self {
            regions: std::sync::RwLock::new(Arc::new(std::collections::HashMap::new())),
            viewports: std::sync::RwLock::new(Arc::new(std::collections::HashMap::new())),
            edit_mode: std::sync::atomic::AtomicBool::new(false),
        }
    }
}

impl Default for HitTables {
    fn default() -> Self {
        Self::new()
    }
}

/// 热路径的静态入口（setup 时登记；见 [`HitTables`]）。
static HIT_TABLES: std::sync::OnceLock<Arc<HitTables>> = std::sync::OnceLock::new();

/// setup 时把 `AppState` 里的同一份表登记到静态入口。必须在
/// `start_click_through_poller` 之前调用（钩子首拍就要用）。
pub fn init_hit_tables(tables: Arc<HitTables>) {
    if HIT_TABLES.set(tables).is_err() {
        log::warn!("hit tables already initialised; keeping the first instance");
    }
}

/// 取当前命中表：静态入口优先（钩子线程零 state 锁）；未初始化时回退
/// `AppState`（启动早期 / 单测环境）。
fn hit_tables(app: &AppHandle) -> Arc<HitTables> {
    if let Some(tables) = HIT_TABLES.get() {
        return tables.clone();
    }
    use tauri::Manager as _;
    app.state::<AppState>().hit_tables.clone()
}

/// R1-07：视口闸门（纯函数，单测覆盖）——量级 + 双轴一致性。
///
/// 为什么必须拦：命中换算用 `物理宽/视口宽` 当比例，一个错视口（例如
/// `innerWidth` 在 DPI 切换中途报回的旧值、布局塌陷时的 1×N、伪造的巨大值）
/// 会让该窗的命中表整体落在视口之外——所有点击穿透静默失效，此前只有一条
/// warn 日志，行为照旧。这里改为**拒绝并纠正**：非法视口不进表，读取侧回退
/// 窗口 DPI scale（`physical_to_css_point` 的既有回退），至少保住量级正确。
///
/// 注意闸门**不**拿视口比例与 `window.scale_factor()` 比对：tao 的 scale
/// 在建窗期/混合 DPI 下可能滞后，这正是当初引入「前端上报实际视口」的原因
/// （见 ViewportCss 文档）；拿旧 scale 当金标准会把正确视口误杀。
fn gate_viewport(
    viewport: ViewportCss,
    physical: Option<(u32, u32)>,
) -> Result<ViewportCss, String> {
    let ViewportCss { w, h } = viewport;
    if !w.is_finite() || !h.is_finite() || w <= 0.0 || h <= 0.0 {
        return Err(format!("视口非有限/非正：{w}x{h}"));
    }
    if w < MIN_VIEWPORT_PX || h < MIN_VIEWPORT_PX {
        return Err(format!("视口过小：{w}x{h}"));
    }
    if w > MAX_VIEWPORT_PX || h > MAX_VIEWPORT_PX {
        return Err(format!("视口过大：{w}x{h}"));
    }
    if let Some((pw, ph)) = physical {
        if pw > 0 && ph > 0 {
            let rx = pw as f64 / w;
            let ry = ph as f64 / h;
            if !(PLAUSIBLE_RATIO_MIN..=PLAUSIBLE_RATIO_MAX).contains(&rx)
                || !(PLAUSIBLE_RATIO_MIN..=PLAUSIBLE_RATIO_MAX).contains(&ry)
            {
                return Err(format!(
                    "视口比例越界：physical={pw}x{ph} css={w}x{h} ratio={rx:.3}x{ry:.3}"
                ));
            }
            if (rx - ry).abs() > RATIO_AXIS_TOLERANCE * rx.max(ry) {
                return Err(format!(
                    "视口双轴比例不一致：ratio={rx:.3}x{ry:.3}（跨帧测量）"
                ));
            }
        }
    }
    Ok(viewport)
}

/// 物理鼠标点 → WebView CSS 视口点。
///
/// `physical` / `css` 都可用时优先用实际比例；否则回退窗口 DPI scale。单独
/// 抽成纯函数是为了让混合 DPI、负坐标屏、视口缺失三条分支都有单测锚定。
///
/// R1-07：即使表里已存了视口，读取侧也再核一次比例量级——写入闸门之后的
/// 表项都合法，这层是防御「历史脏值 / 未来新增写入点绕过闸门」，越界即回退
/// scale（命中表不会因一条坏视口整体失效）。
fn physical_to_css_point(
    sx: f64,
    sy: f64,
    origin: (i32, i32),
    physical: (u32, u32),
    css: Option<(f64, f64)>,
    scale: f64,
) -> (f64, f64) {
    let fallback = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    let (rx, ry) = match css {
        Some((cw, ch)) if cw > 0.0 && ch > 0.0 && physical.0 > 0 && physical.1 > 0 => {
            let (rx, ry) = (physical.0 as f64 / cw, physical.1 as f64 / ch);
            let plausible = |r: f64| r.is_finite() && (0.05..=20.0).contains(&r);
            if plausible(rx) && plausible(ry) {
                (rx, ry)
            } else {
                (fallback, fallback)
            }
        }
        _ => (fallback, fallback),
    };
    ((sx - origin.0 as f64) / rx, (sy - origin.1 as f64) / ry)
}

#[derive(Clone, Serialize)]
pub struct WidgetState {
    pub edit_mode: bool,
    pub always_on_top: bool,
    /// R1-05：小组件层的**期望**可见性（显隐编排维护，见
    /// `windows::layer_want_visible`）。开机态查询用：隐藏态建出来的
    /// widget 窗从未 show 过，收不到 `layer:fade-out`（Win32 hide 不同步
    /// WebView2 的 visibilityState），前端 `occlusion.layerHidden` 初值又是
    /// false —— 该窗的 rAF / 节拍 / 命中采集会一直跑。前端在启动时读本字段，
    /// `false` 即调用 `setLayerHidden(true)`，与 Rust 建窗后补发的 fade-out
    /// 互为兜底（事件可能早于前端 listen 注册）。
    pub layer_want_visible: bool,
}

/// 命中矩形条数上限（P3-14）。
///
/// 前端每轮**全量**上报可交互元素（`.widget-card` / 按钮 / 输入框等，一个
/// 桌面层常态在数百量级）。4096 留足多屏 + 密集组件的余量，同时给钩子热
/// 路径的表扫描设硬顶：此前无上限，被注入的 `web-preview` 远程页（或失控
/// 上报）可反复提交超大数组，把进程顶到 OOM，或让每条鼠标事件都要扫一张
/// 几十万条的表，逼近 `LowLevelHooksTimeout` 被系统静默摘钩。
const MAX_INTERACTIVE_REGIONS: usize = 4096;
/// 单矩形坐标 / 尺寸上限（视觉 px）。真实屏幕连 8K 也只有 7680，32768 已是
/// 余量；越界只可能来自伪造或布局塌陷后的失控值（NaN / ∞ 不在本闸门范围：
/// 它们由 [`replace_regions`] 逐条滤掉，属前端布局抖动的合法产物）。
const MAX_REGION_COORD: f64 = 32_768.0;

/// P3-14：条数 / 尺寸闸门（纯函数，单测覆盖）。
fn check_region_limits(regions: &[InteractiveRect]) -> Result<(), String> {
    if regions.len() > MAX_INTERACTIVE_REGIONS {
        return Err(format!(
            "命中矩形过多（{} 条，上限 {MAX_INTERACTIVE_REGIONS}）",
            regions.len()
        ));
    }
    let finite_over = |v: f64| v.is_finite() && v.abs() > MAX_REGION_COORD;
    if let Some(bad) = regions
        .iter()
        .find(|r| finite_over(r.x) || finite_over(r.y) || finite_over(r.w) || finite_over(r.h))
    {
        return Err(format!(
            "命中矩形尺寸越界（x={} y={} w={} h={}）",
            bad.x, bad.y, bad.w, bad.h
        ));
    }
    Ok(())
}

#[tauri::command]
pub fn set_interactive_regions(
    window: tauri::Window,
    state: tauri::State<AppState>,
    regions: Vec<InteractiveRect>,
    viewport: Option<ViewportCss>,
) -> Result<(), String> {
    // P3-14：此前「按调用方自身 label 键控写入」被当作免挂闸门的理由——对
    // 机密性成立，对**资源面**不成立（任意 webview 都能把本进程的命中表
    // 撑爆）。与其它窗口命令同档（`Cap::Ui` = settings + widget-* + launcher），
    // `web-preview` 远程页 / `snip` / `taskbar-net` / 未知 label 一律拒。
    // 拒绝后旧矩形表保持不变（穿透行为停在上一轮，不会因一条坏包失效）。
    crate::require_cap(&window, crate::Cap::Ui)?;
    check_region_limits(&regions)?;
    // Keyed by the calling window's label so each screen's widget layer keeps
    // its own hit-test regions (multi-monitor).
    //
    // P1-8：整表替换改在写锁内构建新 HashMap 后**换新 Arc**——热路径（钩子
    // 回调，高刷下 1000Hz 的 move 事件）只 clone Arc 快照（O(1) 引用计数）
    // 后无锁扫描，不再在临界区里逐矩形比对。
    /* P1-B：过滤 + `Arc<[InteractiveRect]>` 构造在**锁外**完成；锁内只
    clone 外层小 map（屏数级别）并插入。旧实现在写锁内 clone 全部屏的矩形
    Vec（O(总矩形数)），组件密集时钩子线程每条鼠标事件的读会被写侧拖住。 */
    let sanitized = sanitize_regions(regions);
    let mut guard = state
        .hit_tables
        .regions
        .write()
        .unwrap_or_else(|p| p.into_inner());
    let mut next = (**guard).clone();
    replace_regions(&mut next, window.label(), sanitized);
    *guard = std::sync::Arc::new(next);
    drop(guard);

    // 视口与矩形同生命周期：每轮由同一窗口整表替换。缺失/非法视口时删掉
    // 旧值，避免窗口重建后沿用上一块屏的比例。
    //
    // R1-07：写入前过量级/一致性闸门。异常视口**纠正**为「无视口」（读取侧
    // 回退窗口 DPI scale），而不是照旧存进去只 warn——直接存错视口会让该窗
    // 的命中表静默全失效（所有点击穿透）。物理客户区用来核对双轴比例是否
    // 同一帧的测量；取不到就只做量级闸门。
    let physical = window
        .inner_size()
        .ok()
        .map(|s| (s.width, s.height))
        .filter(|(w, h)| *w > 0 && *h > 0);
    let mut rejected: Option<String> = None;
    let viewport = match viewport {
        Some(v) => match gate_viewport(v, physical) {
            Ok(v) => Some(v),
            Err(reason) => {
                rejected = Some(reason);
                None
            }
        },
        None => None,
    };
    if let Some(reason) = rejected {
        // 纠正本身是行为（回退 scale_factor 命中照常工作）；日志保留成因，
        // 混合 DPI 现场排查仍需要它。
        log::warn!(
            "widget '{}' viewport rejected, falling back to scale_factor: {reason}",
            window.label()
        );
    }
    let mut vguard = state
        .hit_tables
        .viewports
        .write()
        .unwrap_or_else(|p| p.into_inner());
    let mut vnext = (**vguard).clone();
    replace_viewport(&mut vnext, window.label(), viewport);
    *vguard = std::sync::Arc::new(vnext);
    Ok(())
}

/// E-1 抽出的纯函数接缝：按窗口标签**整表替换**命中矩形（不是合并/追加——
/// 前端每轮全量上报，旧矩形必须整体作废，否则消失的控件会留下吃点击的
/// 幽灵区）；空数组等价清空该窗口。抽出来供内联测试锚定语义。
/// P2：替换时顺带滤掉非法矩形（NaN/非有限/非正宽高）——前端 gBCR 在布局
/// 抖动瞬间可能产出 0 或 NaN 尺寸，0×N 矩形永不命中纯属热路径白扫，NaN
/// 参与比较结果恒 false 更是未定义行为的温床，一律不进命中表。
///
/// P1-B：结果直接落成 `Arc<[InteractiveRect]>`（每屏一份不可变快照）——
/// 整表替换只换外层 map，钩子热路径读屏时 O(1) 取 Arc，不再复制大数组。
fn sanitize_regions(regions: Vec<InteractiveRect>) -> Arc<[InteractiveRect]> {
    regions
        .into_iter()
        .filter(|r| r.w.is_finite() && r.h.is_finite() && r.w > 0.0 && r.h > 0.0)
        .collect::<Vec<_>>()
        .into()
}

/// 按窗口标签整表替换（见 [`sanitize_regions`]；传入的已是过滤后的快照）。
fn replace_regions(
    map: &mut std::collections::HashMap<String, Arc<[InteractiveRect]>>,
    label: &str,
    regions: Arc<[InteractiveRect]>,
) {
    map.insert(label.to_string(), regions);
}

/// 与 [`replace_regions`] 同语义：按窗口 label 整表替换视口；`None`/非法值
/// 等价删除该键（命中换算回退 scale_factor）。抽成纯函数供单测锚定。
fn replace_viewport(
    map: &mut std::collections::HashMap<String, ViewportCss>,
    label: &str,
    viewport: Option<ViewportCss>,
) {
    match viewport.and_then(ViewportCss::usable) {
        Some((w, h)) => {
            map.insert(label.to_string(), ViewportCss { w, h });
        }
        None => {
            map.remove(label);
        }
    }
}

/// R1-08：按「窗口是否仍然存在」统一裁剪两张表（命中矩形 + CSS 视口）。
///
/// 两张表同生命周期（同一命令整表替换、同一 `Destroyed` 收口），清理口径
/// 也必须一致：此前几何重采只 `retain` 了 regions，viewports 仅靠 `Destroyed`
/// 事件删除——事件漏收（窗口管理器异常、销毁与重建交错）就会留下旧比例，
/// 新建窗口在首采之前拿到的是上一块屏的换算比例。返回 true = 确实删过键
/// （调用方据此决定是否换新 Arc）。抽成纯函数供单测锚定「两表同口径」。
fn prune_missing<T>(
    map: &mut std::collections::HashMap<String, T>,
    live: &std::collections::HashSet<String>,
) -> bool {
    if map.keys().all(|k| live.contains(k)) {
        return false;
    }
    map.retain(|k, _| live.contains(k));
    true
}

/// 顶层置顶挂件窗口的 label 前缀（见 `monitor.rs::create_widget_layer_window`
/// 中 `always_on_top(true)` 的那一层）。
const TOP_LAYER_PREFIX: &str = "widget-top-";

/// P0-D：诊断环境变量开关的解析（纯函数，单测覆盖）。
///
/// 未设置 / 空串 / `0` / `false`（大小写不敏感）视为关闭；其余非空值视为
/// 开启（`1` / `true` / `yes` 都行）。只在进程启动/钩子启动时读一次。
fn env_flag_truthy(value: Option<&str>) -> bool {
    match value {
        None => false,
        Some(v) => {
            let v = v.trim();
            !(v.is_empty() || v == "0" || v.eq_ignore_ascii_case("false"))
        }
    }
}

#[cfg_attr(not(windows), allow(dead_code))] // 消费点只有 Windows 钩子线程
fn env_flag(name: &str) -> bool {
    env_flag_truthy(std::env::var(name).ok().as_deref())
}

/// P1 纯判定（单测覆盖）：给定 (label, 是否可见) 序列，统计**可见**的
/// `widget-top-*` 窗口个数。visible 值由调用方按 fail-safe 口径给出
/// （查询失败按可见处理，宁可视为可见）。
///
/// 为什么需要这个判定：`presence::input_fully_covered()` 只看「前台是否全屏/
/// 最大化 + 屏数」，看不到本进程自己的置顶窗。顶层置顶挂件（`widget-top-*`
/// 是 always_on_top 的整屏透明窗，承载 `TopWidgetCanvas` 的真实卡片且
/// `useClickThrough(true)`）在遮挡期**仍然可见、可交互**，它的命中表照样有人
/// 消费——把钩子整段卸掉会让它冻在上一拍的 `ignore_cursor_events` 状态。
fn count_visible_top<'a>(windows: impl Iterator<Item = (&'a str, bool)>) -> usize {
    windows
        .filter(|(label, visible)| *visible && label.starts_with(TOP_LAYER_PREFIX))
        .count()
}

/// P1：可见顶层窗计数缓存（主线程写、钩子线程只读）。
///
/// 此前钩子线程（WH_MOUSE_LL 消息循环的 500ms covered 复拍）直接对
/// `widget-top-*` 调 `WebviewWindow::is_visible()`——tauri-runtime-wry 里它是
/// `window_getter!`：把查询投给窗口线程后做**无超时的 recv**。主线程被备份/
/// 解析/建窗等重活卡住时，钩子线程就在这里无限等待：系统级鼠标回调整体停摆
/// （所有进程的鼠标输入都被拖住），超过 LowLevelHooksTimeout 后 Windows 还会
/// 静默摘钩，顶层挂件从此冻在旧的穿透态。「复拍间隔 500ms 所以排队可接受」
/// 的旧注释是错的：等待没有上界，与节拍无关，卡死的代价是全局输入而不只是
/// 本进程的一次判定。
///
/// 现在计数只在主线程重算（[`refresh_top_visible_count`]，唯一写点）：
/// `low_level_hook::refresh_geometry` 收口了全部主线程重采路径（显隐编排
/// show/hide/toggle 淡出线程、monitor.rs 建销窗、30s 兜底轮询），lib.rs 的
/// `Destroyed` 事件再补一条（顶层窗销毁未必伴随几何重采）。钩子线程只做
/// 一次原子 load，零跨线程等待。
///
/// 初值 1 = fail-safe 视为可见：任何重采发生之前钩子一律保留（宁可多跑一拍
/// 探测，也不能误卸钩让顶层挂件冻在穿透态）。
static TOP_VISIBLE_COUNT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(1);

/// 主线程重算可见顶层窗计数（P1 缓存的唯一写点，见 [`TOP_VISIBLE_COUNT`]）。
/// 必须在主线程调用：`is_visible` 是同步往返，正是要从钩子线程消掉的那次
/// 等待；在主线程上它就是一次本地查询。
pub fn refresh_top_visible_count(app: &AppHandle) {
    use tauri::Manager as _;
    let windows = app.webview_windows();
    let count = count_visible_top(
        windows
            .iter()
            .filter(|(label, _)| label.starts_with(TOP_LAYER_PREFIX))
            // 查询失败按可见处理（fail-safe，与 refresh_geometry 的 visible
            // 兜底同款：宁可保留钩子，不可让顶层挂件冻在穿透态）。
            .map(|(label, w)| (label.as_str(), w.is_visible().unwrap_or(true))),
    );
    TOP_VISIBLE_COUNT.store(count, std::sync::atomic::Ordering::Release);
}

/// 钩子线程用的探针：是否存在可见的顶层挂件窗。只读
/// [`TOP_VISIBLE_COUNT`] 原子缓存（主线程维护），绝不跨线程调窗口 getter。
#[cfg_attr(not(windows), allow(dead_code))] // 消费点只有 Windows 钩子线程
fn top_layer_visible() -> bool {
    TOP_VISIBLE_COUNT.load(std::sync::atomic::Ordering::Acquire) > 0
}

/// P0-B：从桌面层窗口 label 解析槽位号（`widget-3` → `Some(3)`）。
///
/// 只认纯数字后缀：`widget-top-3`（顶层置顶挂件）/ `widget-toolbar` /
/// 负数/溢出一律 `None`。顶层挂件在遮挡期仍可见可交互，绝不能因 covered
/// 被跳过——这正是「层隐藏就无条件卸钩」被否掉的原因。
fn slot_of_widget_label(label: &str) -> Option<usize> {
    label.strip_prefix("widget-")?.parse::<usize>().ok()
}

/// P0-B：该窗口是否是「被全屏应用盖住的 bottom 桌面层」。
///
/// 多屏时 `presence::covered_slot_mask_now()` 精确标出被盖住的屏（跨屏
/// 全屏盖住几块标几块）；单屏/身份未知时位图是全部槽位（fail-safe，与
/// 前端 `covered` 同口径）。`widget-top-*` 的槽位解析恒为 `None`，永远
/// 返回 false。
fn is_bottom_slot_covered(label: &str, mask: u64) -> bool {
    matches!(
        slot_of_widget_label(label),
        Some(slot) if slot < crate::presence::MAX_COVERED_SLOTS && mask & (1u64 << slot) != 0
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// E-1：set_interactive_regions 的核心语义守卫——整表替换（不是并集）。
    /// 前端 useClickThrough 按内容指纹全量上报，若这里误做成 append/merge，
    /// 消失的控件会在 Rust 侧留下永久幽灵命中区（点击穿透失效的最隐蔽
    /// 形态），而前端签名去重机制会掩盖这个错误。
    #[test]
    fn replace_regions_replaces_not_merges() {
        let mut map = std::collections::HashMap::new();
        replace_regions(
            &mut map,
            "widget-0",
            sanitize_regions(vec![rect(0.0, 0.0, 10.0, 10.0)]),
        );
        replace_regions(
            &mut map,
            "widget-0",
            sanitize_regions(vec![rect(20.0, 20.0, 5.0, 5.0)]),
        );
        let list = map.get("widget-0").expect("窗口键存在");
        assert_eq!(list.len(), 1, "整表替换：旧矩形必须作废");
        assert_eq!(list[0].x, 20.0);
    }

    /// 多显示器键隔离：widget-0/widget-1 各持自己的矩形集，互不覆盖。
    #[test]
    fn replace_regions_keys_by_window_label() {
        let mut map = std::collections::HashMap::new();
        replace_regions(
            &mut map,
            "widget-0",
            sanitize_regions(vec![rect(0.0, 0.0, 1.0, 1.0)]),
        );
        replace_regions(
            &mut map,
            "widget-1",
            sanitize_regions(vec![rect(9.0, 9.0, 1.0, 1.0)]),
        );
        assert_eq!(map.len(), 2);
        assert_eq!(map["widget-0"][0].x, 0.0);
        assert_eq!(map["widget-1"][0].x, 9.0);
    }

    /// 空数组 = 清空该窗口（画布清空/窗口重建路径），不是删除键也不是保留旧值。
    #[test]
    fn replace_regions_empty_vec_clears() {
        let mut map = std::collections::HashMap::new();
        replace_regions(
            &mut map,
            "widget-0",
            sanitize_regions(vec![rect(0.0, 0.0, 1.0, 1.0)]),
        );
        replace_regions(&mut map, "widget-0", sanitize_regions(vec![]));
        assert!(map["widget-0"].is_empty());
    }

    /// 视口按 label 整表替换；非法/缺失视口删除旧值（回退 scale_factor）。
    #[test]
    fn replace_viewport_replaces_and_clears() {
        let mut map = std::collections::HashMap::new();
        replace_viewport(
            &mut map,
            "widget-1",
            Some(ViewportCss {
                w: 1707.0,
                h: 960.0,
            }),
        );
        assert_eq!(map["widget-1"].w, 1707.0);
        replace_viewport(
            &mut map,
            "widget-1",
            Some(ViewportCss {
                w: 2560.0,
                h: 1440.0,
            }),
        );
        assert_eq!(map["widget-1"].w, 2560.0);
        replace_viewport(&mut map, "widget-1", Some(ViewportCss { w: 0.0, h: 960.0 }));
        assert!(!map.contains_key("widget-1"), "非法视口必须删除旧值");
        replace_viewport(&mut map, "widget-1", None);
        assert!(!map.contains_key("widget-1"));
    }

    /// R1-07：视口闸门——量级越界/双轴跨帧一律拒绝（纠正为回退 scale）；
    /// 混合 DPI 下的合法非整数比例必须放行（不能拿旧 scale 当金标准）。
    #[test]
    fn viewport_gate_rejects_absurd_and_accepts_mixed_dpi() {
        // 合法：150% DPI 副屏的实际视口（物理 2560×1440 / CSS 1707×960）。
        let ok = ViewportCss {
            w: 1707.0,
            h: 960.0,
        };
        assert!(gate_viewport(ok, Some((2560, 1440))).is_ok());
        // 无物理尺寸时只做量级闸门，合法视口照旧放行。
        assert!(gate_viewport(ok, None).is_ok());
        // 量级过小 / 过大。
        assert!(gate_viewport(ViewportCss { w: 1.0, h: 960.0 }, None).is_err());
        assert!(gate_viewport(ViewportCss { w: 1.0e6, h: 960.0 }, None).is_err());
        assert!(gate_viewport(
            ViewportCss {
                w: f64::NAN,
                h: 960.0
            },
            None
        )
        .is_err());
        // 比例越界：物理 2560 只对应 100 CSS px → 25.6 倍，超出合理 DPI。
        assert!(gate_viewport(ViewportCss { w: 100.0, h: 60.0 }, Some((2560, 1440))).is_err());
        // 双轴跨帧：宽是新视口（1.5 倍），高还是旧视口（2 倍）→ 自相矛盾。
        assert!(gate_viewport(
            ViewportCss {
                w: 1707.0,
                h: 720.0
            },
            Some((2560, 1440))
        )
        .is_err());
    }

    /// R1-07 读取侧兜底：表里万一存了荒谬比例，命中换算回退 scale，而不是
    /// 让整张命中表落到视口之外（点击穿透静默全失效）。
    #[test]
    fn physical_to_css_ignores_implausible_stored_ratio() {
        let (x, y) = physical_to_css_point(300.0, 150.0, (0, 0), (300, 300), Some((1.0, 1.0)), 2.0);
        // 比例 300× 荒谬 → 回退 scale=2.0。
        assert_eq!((x, y), (150.0, 75.0));
    }

    /// R1-08：两张表用**同一** `live` 集合裁剪（regions 与 viewports 同口径）。
    #[test]
    fn prune_missing_applies_to_both_tables() {
        use std::collections::{HashMap, HashSet};
        let live: HashSet<String> = ["widget-0".to_string()].into_iter().collect();

        let mut regions: HashMap<String, Arc<[InteractiveRect]>> = HashMap::new();
        regions.insert(
            "widget-0".to_string(),
            sanitize_regions(vec![rect(0.0, 0.0, 1.0, 1.0)]),
        );
        regions.insert(
            "widget-1".to_string(),
            sanitize_regions(vec![rect(0.0, 0.0, 1.0, 1.0)]),
        );
        let mut viewports: HashMap<String, ViewportCss> = HashMap::new();
        viewports.insert(
            "widget-0".to_string(),
            ViewportCss {
                w: 1707.0,
                h: 960.0,
            },
        );
        viewports.insert(
            "widget-1".to_string(),
            ViewportCss {
                w: 2560.0,
                h: 1440.0,
            },
        );

        assert!(prune_missing(&mut regions, &live));
        assert!(prune_missing(&mut viewports, &live));
        assert_eq!(regions.len(), 1);
        assert!(regions.contains_key("widget-0"));
        assert_eq!(viewports.len(), 1, "视口表与矩形表同口径清理");
        assert!(viewports.contains_key("widget-0"));
        // 幂等：已一致时不再换新 Arc。
        assert!(!prune_missing(&mut regions, &live));
        assert!(!prune_missing(&mut viewports, &live));
    }

    /// 混合 DPI：物理 2560×1440 / CSS 1707×960 时按实际比例换算，而不是按
    /// 窗口 state 的 scale（反馈 2 的右缘/左缘命中回归）。
    #[test]
    fn physical_to_css_uses_reported_viewport_ratio() {
        let (x, y) = physical_to_css_point(
            2500.0,
            700.0,
            (1920, 0),
            (2560, 1440),
            Some((1707.0, 960.0)),
            1.0, // 故意给错的 scale：实际比例必须优先
        );
        assert!((x - (2500.0 - 1920.0) / (2560.0 / 1707.0)).abs() < 1e-9);
        assert!((y - 700.0 / (1440.0 / 960.0)).abs() < 1e-9);
    }

    /// 负坐标副屏（主屏右侧/左侧）：origin 为负也能正确平移。
    #[test]
    fn physical_to_css_handles_negative_origin() {
        let (x, y) = physical_to_css_point(
            -2500.0,
            700.0,
            (-2560, 0),
            (2560, 1440),
            Some((1707.0, 960.0)),
            1.5,
        );
        assert!((x - (60.0) / (2560.0 / 1707.0)).abs() < 1e-9);
        assert!((y - 700.0 / 1.5).abs() < 1e-9);
    }

    /// 视口缺失/非法时回退窗口 scale，保持旧行为。
    #[test]
    fn physical_to_css_falls_back_to_scale() {
        let (x, y) = physical_to_css_point(300.0, 150.0, (0, 0), (300, 300), None, 1.5);
        assert_eq!((x, y), (200.0, 100.0));
        let (x2, y2) =
            physical_to_css_point(300.0, 150.0, (0, 0), (300, 300), Some((0.0, 0.0)), 2.0);
        assert_eq!((x2, y2), (150.0, 75.0));
    }

    /// P2：非法矩形（NaN/非有限/非正**宽高**）在整表替换时被过滤，不进命中
    /// 表。x/y 为 NaN 不在过滤面内——命中比较对 NaN 恒 false，这类矩形天然
    /// 永不命中（无害），过滤谓词保持最小。
    #[test]
    fn replace_regions_filters_degenerate_rects() {
        let mut map = std::collections::HashMap::new();
        replace_regions(
            &mut map,
            "widget-0",
            sanitize_regions(vec![
                rect(0.0, 0.0, f64::NAN, 10.0),
                rect(0.0, 0.0, 10.0, f64::NAN),
                rect(0.0, 0.0, 0.0, 10.0),
                rect(0.0, 0.0, 10.0, -1.0),
                rect(0.0, 0.0, f64::INFINITY, 10.0),
                rect(5.0, 5.0, 10.0, 10.0),
            ]),
        );
        let list = &map["widget-0"];
        assert_eq!(list.len(), 1, "只剩合法矩形");
        assert_eq!(list[0].x, 5.0);
    }

    fn rect(x: f64, y: f64, w: f64, h: f64) -> InteractiveRect {
        InteractiveRect {
            x,
            y,
            w,
            h,
            id: None,
            z: 0,
        }
    }

    /// P3-14：条数闸门——上限内放行、超一条即拒（避免无界增长撑爆进程与
    /// 钩子热路径）。上限本身取「远超常态数百条」的量级，不能反过来误伤
    /// 多屏 + 密集组件的正常上报。
    #[test]
    fn region_count_cap_rejects_overflow() {
        const { assert!(MAX_INTERACTIVE_REGIONS >= 1024, "上限不能低于正常使用规模") };
        let ok = vec![rect(0.0, 0.0, 10.0, 10.0); MAX_INTERACTIVE_REGIONS];
        assert!(check_region_limits(&ok).is_ok(), "恰好等于上限应放行");
        let over = vec![rect(0.0, 0.0, 10.0, 10.0); MAX_INTERACTIVE_REGIONS + 1];
        let err = check_region_limits(&over).expect_err("超上限必须拒绝");
        assert!(err.contains("过多"), "文案应说明原因：{err}");
    }

    /// P3-14：尺寸闸门——有限但荒谬的坐标/宽高拒绝；NaN/∞ 不在此列（由
    /// `replace_regions` 逐条滤掉，是前端布局抖动的合法产物，不能因它整包被拒）。
    #[test]
    fn region_bounds_reject_absurd_values_but_tolerate_nan() {
        assert!(check_region_limits(&[rect(0.0, 0.0, 10.0, 10.0)]).is_ok());
        assert!(check_region_limits(&[rect(-3000.0, 40.0, 3200.0, 1800.0)]).is_ok());
        for bad in [
            rect(1.0e9, 0.0, 10.0, 10.0),
            rect(0.0, -1.0e9, 10.0, 10.0),
            rect(0.0, 0.0, 1.0e9, 10.0),
            rect(0.0, 0.0, 10.0, 1.0e9),
        ] {
            let err = check_region_limits(std::slice::from_ref(&bad)).expect_err("越界必须拒绝");
            assert!(err.contains("越界"), "文案应说明原因：{err}");
        }
        // NaN / ∞：交给 replace_regions 逐条过滤，闸门放行。
        assert!(check_region_limits(&[
            rect(f64::NAN, 0.0, 10.0, 10.0),
            rect(0.0, 0.0, f64::INFINITY, 10.0),
        ])
        .is_ok());
    }

    /// P1-03：遮挡期「顶层可见」判定——只有**可见的 `widget-top-*`** 才计入
    /// 缓存（钩子据此保留）。普通桌面层可见、顶层被用户关掉、根本没有顶层窗，
    /// 都不算——否则单屏全屏游戏下的卸钩优化会被误伤（每个鼠标事件照样回调
    /// 本进程，正是该优化要省掉的常驻 CPU）。
    #[test]
    fn visible_top_decision() {
        assert_eq!(count_visible_top(std::iter::empty()), 0, "没有窗口：不算");
        assert_eq!(
            count_visible_top([("widget-0", true)].into_iter()),
            0,
            "只有普通桌面层可见：不算"
        );
        assert_eq!(
            count_visible_top([("widget-top-0", false)].into_iter()),
            0,
            "顶层存在但被隐藏：不算"
        );
        assert_eq!(
            count_visible_top([("widget-0", true), ("widget-top-0", false)].into_iter()),
            0,
            "普通层可见 + 顶层隐藏：不算"
        );
        assert_eq!(
            count_visible_top([("widget-top-0", true)].into_iter()),
            1,
            "顶层可见：必须保留钩子"
        );
        assert_eq!(
            count_visible_top([("widget-0", true), ("widget-top-1", true)].into_iter()),
            1,
            "任一屏的顶层可见即保留"
        );
        assert_eq!(
            count_visible_top([("widget-top-0", true), ("widget-top-1", true)].into_iter()),
            2,
            "多屏顶层都可见：按个数累计"
        );
        assert_eq!(
            count_visible_top([("widget-toolbar", true)].into_iter()),
            0,
            "前缀必须完整匹配（widget-top-）"
        );
    }

    /// P0-D：诊断环境变量解析——未设置 / 空串 / `0` / `false` 关闭，其余开启。
    #[test]
    fn env_flag_parsing() {
        assert!(!env_flag_truthy(None));
        assert!(!env_flag_truthy(Some("")));
        assert!(!env_flag_truthy(Some("0")));
        assert!(!env_flag_truthy(Some(" false ")));
        assert!(!env_flag_truthy(Some("FALSE")));
        assert!(env_flag_truthy(Some("1")));
        assert!(env_flag_truthy(Some("true")));
        assert!(env_flag_truthy(Some("yes")));
    }

    /// P0-B：label → 槽位解析只认纯数字后缀。`widget-top-*` 必须解析不出
    /// 槽位——顶层挂件在 covered 屏上仍可交互，不能跟着 bottom 层被跳过。
    #[test]
    fn slot_of_widget_label_only_accepts_bottom_layers() {
        assert_eq!(slot_of_widget_label("widget-0"), Some(0));
        assert_eq!(slot_of_widget_label("widget-3"), Some(3));
        assert_eq!(slot_of_widget_label("widget-top-3"), None);
        assert_eq!(slot_of_widget_label("widget-top-0"), None);
        assert_eq!(slot_of_widget_label("widget-toolbar"), None);
        assert_eq!(slot_of_widget_label("widget-"), None);
        assert_eq!(slot_of_widget_label("widget--1"), None);
        assert_eq!(slot_of_widget_label("settings"), None);
        assert_eq!(
            slot_of_widget_label("widget-999999999999999999999"),
            None,
            "溢出的数字必须当非法 label"
        );
    }

    /// P0-B：bit N 标记的 bottom 屏被 covered 后跳过；widget-top-* 恒不跳过；
    /// 超出位宽（64+）的槽位不退化成「全部被盖住」。
    #[test]
    fn bottom_slot_covered_mask_boundaries() {
        let mask = (1u64 << 0) | (1u64 << 2) | (1u64 << 63);
        assert!(is_bottom_slot_covered("widget-0", mask));
        assert!(!is_bottom_slot_covered("widget-1", mask));
        assert!(is_bottom_slot_covered("widget-2", mask));
        assert!(is_bottom_slot_covered("widget-63", mask));
        assert!(
            !is_bottom_slot_covered("widget-64", mask),
            "超出位宽的槽位不得命中"
        );
        assert!(!is_bottom_slot_covered("widget-0", 0), "未遮挡：不跳过");
        assert!(
            !is_bottom_slot_covered("widget-top-0", u64::MAX),
            "顶层挂件永不被 covered 跳过"
        );
        assert!(!is_bottom_slot_covered("widget-top-2", u64::MAX));
    }

    /// P1：计数缓存的读侧语义——初值 1（fail-safe 视为可见，任何重采发生前
    /// 钩子一律保留）；主线程写入后钩子线程的 `top_layer_visible()` 只反映
    /// 原子值，不做任何跨线程窗口查询。
    #[test]
    fn top_visible_count_cache_is_atomic_and_fail_safe() {
        use std::sync::atomic::Ordering;
        assert_eq!(
            TOP_VISIBLE_COUNT.load(Ordering::Acquire),
            1,
            "初值必须为 1：未重采前 fail-safe 视为可见"
        );
        assert!(top_layer_visible(), "初值下探针必须报可见（保留钩子）");
        TOP_VISIBLE_COUNT.store(0, Ordering::Release);
        assert!(!top_layer_visible(), "计数归零：允许卸钩");
        TOP_VISIBLE_COUNT.store(2, Ordering::Release);
        assert!(top_layer_visible(), "任一顶层可见即保留");
        // 收尾复位成初值：本用例与其它用例不共享状态假设。
        TOP_VISIBLE_COUNT.store(1, Ordering::Release);
    }
}

#[tauri::command]
pub fn set_edit_mode(
    window: tauri::Window,
    app: AppHandle,
    state: tauri::State<AppState>,
    enabled: bool,
) -> Result<(), String> {
    // 窗口闸门：编辑模式是全局运行时状态，不给 web-preview 远程页面翻转。
    if !crate::trusted_window(window.label()) {
        return Err("untrusted window".into());
    }
    // P1-8：Mutex<bool> → AtomicBool——钩子热路径每条鼠标事件都要读它，
    // 无锁 load。独立布尔标志无跨字段顺序约束，Relaxed 足够（与
    // DESKTOP_DCLICK_ENABLED 同款）。
    state
        .hit_tables
        .edit_mode
        .store(enabled, std::sync::atomic::Ordering::Relaxed);
    // The widget layer is always interactive (no click-through) — the webview
    // receives every mouse event, so we only flip the internal flag here.
    let _ = app.emit("widget:edit-mode", enabled);
    Ok(())
}

//
pub(crate) static DESKTOP_DCLICK_ENABLED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(true);

#[tauri::command]
pub fn set_desktop_double_click(window: tauri::Window, enabled: bool) -> Result<(), String> {
    if !crate::trusted_window(window.label()) {
        return Err("untrusted window".into());
    }
    DESKTOP_DCLICK_ENABLED.store(enabled, std::sync::atomic::Ordering::Relaxed);
    Ok(())
}

#[tauri::command]
pub fn set_always_on_top(
    window: tauri::Window,
    app: AppHandle,
    state: tauri::State<AppState>,
    enabled: bool,
) -> Result<(), String> {
    if !crate::trusted_window(window.label()) {
        return Err("untrusted window".into());
    }
    let _ = (app, state, enabled);
    Err("请在每个小组件或灵动岛设置中独立选择置顶".into())
}

#[tauri::command]
pub fn widget_cursor_position(
    window: tauri::Window,
    state: tauri::State<AppState>,
) -> Result<(f64, f64), String> {
    crate::require_trusted(&window)?;
    let cursor = window.cursor_position().map_err(|e| e.to_string())?;
    let origin = window.inner_position().map_err(|e| e.to_string())?;
    let size = window.inner_size().map_err(|e| e.to_string())?;
    let scale = window.scale_factor().map_err(|e| e.to_string())?;
    let viewport = state
        .hit_tables
        .viewports
        .read()
        .unwrap_or_else(|p| p.into_inner())
        .get(window.label())
        .and_then(|v| v.usable());
    Ok(physical_to_css_point(
        cursor.x,
        cursor.y,
        (origin.x, origin.y),
        (size.width, size.height),
        viewport,
        scale,
    ))
}

#[tauri::command]
pub fn get_widget_state(
    window: tauri::Window,
    state: tauri::State<AppState>,
) -> Result<WidgetState, String> {
    // E-6：编辑模式/置顶等层状态仅本应用窗口可读。
    crate::require_trusted(&window)?;
    Ok(WidgetState {
        // P1-8：AtomicBool 无锁读（见 set_edit_mode 注释）。
        edit_mode: state
            .hit_tables
            .edit_mode
            .load(std::sync::atomic::Ordering::Relaxed),
        always_on_top: *state
            .always_on_top
            .lock()
            .unwrap_or_else(|p| p.into_inner()),
        // R1-05：期望位是显隐编排维护的原子量（任意线程可读），带外反映
        // 「本层此刻应不应该可见」，与窗口瞬时 is_visible 无关。
        layer_want_visible: crate::windows::layer_want_visible(),
    })
}

// ---------------------------------------------------------------------------
// Click-through implementation
//
// The widget layer floats full-screen on the wallpaper but must only capture
// mouse input over interactive elements (widget cards, their controls, floating
// toolbars); everywhere else clicks fall through to the desktop so icons stay
// selectable and rubber-band selection works.
//
// The original implementation polled the cursor every 10ms. That left a race
// window: when the cursor moved onto a just-appeared interactive element (e.g.
// the quick-action bar), the layer could still be click-through for up to one
// poll interval, and the very first click was swallowed by the desktop.
//
// We now install a global low-level mouse hook (WH_MOUSE_LL). The hook fires
// on *every* mouse move/button event system-wide, event-driven, so the layer
// transitions click-through -> interactive in the same event that moves the
// cursor onto a control — eliminating the first-click-loss race entirely.
// Crucially the hook is independent of our window, so it keeps firing even
// while the layer is click-through (that is exactly when we need to detect the
// cursor entering a control).
//
// The hook also watches for WM_LBUTTONDOWN and emits `widget:bring-to-front`
// so the clicked widget is raised from the native side (race-proof).
// ---------------------------------------------------------------------------

#[cfg(windows)]
mod low_level_hook {
    use std::cell::{Cell, RefCell};
    use std::collections::HashMap;
    use std::panic::{catch_unwind, AssertUnwindSafe};
    use std::sync::{Arc, OnceLock, RwLock};
    use std::time::Duration;
    use tauri::{AppHandle, Emitter, Manager};
    use windows::Win32::Foundation::{LPARAM, LRESULT, POINT, WPARAM};
    use windows::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, DispatchMessageW, GetCursorPos, GetMessageW, KillTimer, SetTimer,
        SetWindowsHookExW, TranslateMessage, UnhookWindowsHookEx, HHOOK, MSG, MSLLHOOKSTRUCT,
        WH_MOUSE_LL, WM_LBUTTONDOWN, WM_TIMER,
    };

    use super::{is_bottom_slot_covered, physical_to_css_point, prune_missing, InteractiveRect};

    /// M5：钩子/安全轮询的生命周期闸门。安全模式只启动 50ms 轮询；
    /// 托盘恢复高级集成后再启动钩子，轮询看到 HOOK_ACTIVE 自动让路。
    static STARTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    static POLLER_STARTED: std::sync::atomic::AtomicBool =
        std::sync::atomic::AtomicBool::new(false);
    static HOOK_ACTIVE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

    /// P0-D：钩子回调耗时采样（`VELA_HOOK_STATS=1` 时才写入）。
    ///
    /// 只在钩子线程的内存里攒样本（无锁、无分配增长上限）：8000Hz 鼠标下
    /// 5s 是 4 万事件，全存住要 ~160KB；`MAX_SAMPLES` 封顶后只计数不再采样，
    /// p50/p99 仍取前 8192 个样本（首段足够代表稳态）。`last_regions` 记录
    /// 最近一次实际扫描的矩形条数（去冗余后的命中表规模，验收指标之一）。
    struct StatsBuf {
        events: u64,
        samples: Vec<u32>,
        last_regions: usize,
    }

    impl StatsBuf {
        const MAX_SAMPLES: usize = 8192;

        const fn new() -> Self {
            Self {
                events: 0,
                samples: Vec::new(),
                last_regions: 0,
            }
        }

        fn push(&mut self, micros: u32) {
            self.events += 1;
            if self.samples.len() < Self::MAX_SAMPLES {
                self.samples.push(micros);
            }
        }

        fn note_regions(&mut self, regions: usize) {
            self.last_regions = regions;
        }

        /// 取走一个统计窗口：返回（事件数，p50/p99 微秒，最近扫描的矩形数）。
        fn drain(&mut self) -> (u64, Option<(u32, u32)>, usize) {
            let events = std::mem::take(&mut self.events);
            let mut samples = std::mem::take(&mut self.samples);
            if samples.is_empty() {
                return (events, None, self.last_regions);
            }
            samples.sort_unstable();
            let pick = |p: f64| samples[((samples.len() - 1) as f64 * p).round() as usize];
            (events, Some((pick(0.50), pick(0.99))), self.last_regions)
        }
    }

    /// P0-D：`VELA_HOOK_STATS=1` 时钩子回调逐事件采样耗时。
    static STATS_ENABLED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

    // The hook proc is a plain `extern "system"` fn and cannot capture, so the
    // app handle + per-window previous-state tracking live in thread-local
    // storage on the thread that owns the message loop (the thread that
    // installed the hook).
    /// P1-8：LAST_MOVE 的值类型（见下方注释）。
    type LastMove = (usize, usize, i32, i32, bool);
    thread_local! {
        static HOOK_APP: RefCell<Option<AppHandle>> = const { RefCell::new(None) };
        static PREV_INTERACTIVE: RefCell<HashMap<String, bool>> = RefCell::new(HashMap::new());
        //
        static LAST_CLICK: RefCell<(u64, i32, i32)> = const { RefCell::new((0, i32::MIN, i32::MIN)) };
        /// P1-8：move 节流状态（label → (regions 快照 Arc 指针, geometry 快照
        /// Arc 指针, 上次物理坐标, 上次编辑模式)）。两个 Arc 指针同一 = 矩形
        /// 表与窗口几何（含可见性）都没被换过；配合 ≤1px 位移即可断定本次
        /// 命中结论与上次一致（穿透态翻转只取决于区域进出）。
        static LAST_MOVE: RefCell<HashMap<String, LastMove>> = RefCell::new(HashMap::new());
        /// P0-B：上次处理时的遮挡屏位图。mask 变化即复位命中记忆——旧记忆是
        /// 按旧 mask 算出的（游戏退出/进入全屏后窗口若停在上一次的 interactive
        /// 状态而用户不移动鼠标，第一击会被吞或整屏被吞）。
        static LAST_COVERED_MASK: Cell<Option<u64>> = const { Cell::new(None) };
        /// P0-D：诊断采样（钩子线程独占，见 [`StatsBuf`]）。
        static STATS: RefCell<StatsBuf> = const { RefCell::new(StatsBuf::new()) };
    }

    /// RW-03：待清理的命中态 label 队列（主线程写、钩子线程消费）。
    ///
    /// `PREV_INTERACTIVE` 以 label 为键，而窗口销毁/重建（热插拔、空屏对账、
    /// WebView 崩溃重建）后 label 复用：新窗默认 `set_ignore_cursor_events(true)`，
    /// 若光标正停在交互区，首拍 `hit == prev(true)` 就不会下发 `false`——该屏
    /// 组件点不动，必须把鼠标移出再移回才恢复。这里在「建窗 / 几何重采」时把
    /// label 丢进队列，钩子线程在下一拍清掉它的 PREV_INTERACTIVE 与 LAST_MOVE，
    /// 复位成「未知」→ 重新下发一次命中状态。
    static HIT_RESET_QUEUE: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());
    /// 队列非空标志：钩子热路径先读它（无锁），只有真有待清理项时才去拿锁
    /// ——高刷下 1000Hz 的 move 事件不能每条都进临界区。
    static HIT_RESET_PENDING: std::sync::atomic::AtomicBool =
        std::sync::atomic::AtomicBool::new(false);

    /// 把 label 排进命中态清理队列（任意线程可调）。
    pub(super) fn queue_hit_reset(labels: impl IntoIterator<Item = String>) {
        use std::sync::atomic::Ordering;
        let mut queued = false;
        {
            let mut q = HIT_RESET_QUEUE.lock().unwrap_or_else(|p| p.into_inner());
            for label in labels {
                q.push(label);
                queued = true;
            }
        }
        if queued {
            HIT_RESET_PENDING.store(true, Ordering::Release);
        }
    }

    /// 钩子线程侧：消费队列并清掉对应 label 的记忆（返回清掉的 label 数，
    /// 供单测断言）。只在 `HIT_RESET_PENDING` 为真时调用。
    fn drain_hit_reset() -> usize {
        use std::sync::atomic::Ordering;
        HIT_RESET_PENDING.store(false, Ordering::Release);
        let labels: Vec<String> = {
            let mut q = HIT_RESET_QUEUE.lock().unwrap_or_else(|p| p.into_inner());
            q.drain(..).collect()
        };
        if labels.is_empty() {
            return 0;
        }
        PREV_INTERACTIVE.with(|c| {
            let mut map = c.borrow_mut();
            for label in &labels {
                map.remove(label);
            }
        });
        LAST_MOVE.with(|c| {
            let mut map = c.borrow_mut();
            for label in &labels {
                map.remove(label);
            }
        });
        labels.len()
    }

    /// P1-3：双击空白桌面的候选通道。钩子回调只做廉价的双击间隔/位移判定
    /// （GetTickCount64 + thread-local），判定为第二次按下时把候选点发到
    /// 这里；跨进程确认（OpenProcess/WriteProcessMemory/
    /// SendMessageTimeoutW 最长 300ms/ReadProcessMemory——explorer 忙时吃满
    /// LowLevelHooksTimeout 量程，Windows 会静默摘钩）全部挪到 start() 创建的
    /// 专用工作线程，确认命中再经 run_on_main_thread 切换小组件层。判定与
    /// 触发语义不变，只有确认动作异步化。
    static DESKTOP_DCLICK_TX: OnceLock<std::sync::mpsc::Sender<(i32, i32)>> = OnceLock::new();

    /// Widget window geometry: (origin_x, origin_y, w, h, scale_factor, visible)。
    /// visible（P2）：层收起（toggle/托盘 hide/关闭转隐藏）后窗口虽在，命中
    /// 判定要跳过它——已收起的 regions 不能再吃点击、挡住双击空白桌面手势；
    /// 但 geometry 保留（双击唤回手势靠它定位所在屏，重显路径会重采翻回）。
    type WindowGeometry = (i32, i32, i32, i32, f64, bool);
    /// F-4：`RwLock<Arc<HashMap>>` 快照读。钩子热路径不再整表 clone（堆分配），
    /// 改为读锁 + Arc 引用计数 +1（O(1)）拿一致快照；写侧每次换新 Arc。
    type GeometryCache = RwLock<Arc<HashMap<String, WindowGeometry>>>;

    /// Widget window geometry cache: label -> (origin_x, origin_y, w, h, scale).
    ///
    /// `outer_position()` / `outer_size()` / `scale_factor()` called from a
    /// non-main thread are synchronous round-trips to the main thread. Doing
    /// that inside the hook proc puts a blocking IPC on the system-wide mouse
    /// input path: any main-thread stall (backup, excel parse, clipboard
    /// image decode...) would lag the whole cursor, and repeated stalls make
    /// Windows silently remove the hook (LowLevelHooksTimeout). The hook
    /// therefore only reads this cache; a dedicated refresher thread (and the
    /// initial main-thread fill) keeps it current.
    fn geometry_cache() -> &'static GeometryCache {
        static CACHE: OnceLock<GeometryCache> = OnceLock::new();
        CACHE.get_or_init(|| RwLock::new(Arc::new(HashMap::new())))
    }

    /// Rebuild the geometry cache from live windows. Also drops interactive
    /// regions of widget windows that no longer exist, so destroyed screens
    /// (monitor unplug) don't leave stale hit-test data behind.
    ///
    /// P2：采集时顺带 `is_visible()`——隐藏窗口的 geometry 带 visible=false，
    /// apply_event 跳过其命中/置顶（见 WindowGeometry 注释）。regions 的清理
    /// 键按「窗口是否存在」而不是「是否可见」：层收起再重显不伴随 DOM 变化，
    /// 前端不会重报矩形，按可见性清 regions 会让重显后的层永久失去点击命中。
    fn refresh_geometry(app: &AppHandle) {
        // RW-03：重采前先留一份旧快照——新增窗口（重建后 label 复用）与几何
        // 变化的窗口都要清掉命中态记忆，否则首拍命中结论会与陈旧记忆相同而
        // 永不下发（见 HIT_RESET_QUEUE 注释）。快照是 Arc clone，O(1)。
        let previous = geometry_cache()
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        let mut fresh: HashMap<String, WindowGeometry> = HashMap::new();
        let mut live: std::collections::HashSet<String> = std::collections::HashSet::new();
        for (label, w) in app.webview_windows() {
            if !label.starts_with("widget-") {
                continue;
            }
            live.insert(label.clone());
            // 命中矩形相对 WebView 客户区，优先用 inner_*；查询失败才退回
            // outer_*（外框可能多 1px 不可见边，属可接受的兜底）。
            let pos = w.inner_position().or_else(|_| w.outer_position()).ok();
            let size = w.inner_size().or_else(|_| w.outer_size()).ok();
            if let (Some(p), Some(s)) = (pos, size) {
                let scale = w.scale_factor().unwrap_or(1.0);
                // 查询失败按可见处理（保守：宁可多一次无效判定，不漏真实命中）。
                let visible = w.is_visible().unwrap_or(true);
                fresh.insert(
                    label,
                    (p.x, p.y, s.width as i32, s.height as i32, scale, visible),
                );
            }
        }
        // 新出现或几何/可见性变了的窗口 → 清记忆（重建后的窗口 label 与旧窗
        // 相同，只能靠「重建时旧条目先被销毁、这里重新出现」这条路径识别）。
        let reset_labels: Vec<String> = fresh
            .iter()
            .filter_map(|(label, geom)| {
                let changed = match previous.get(label.as_str()) {
                    Some(known) => known != geom,
                    None => true,
                };
                changed.then(|| (*label).clone())
            })
            .collect();
        if !reset_labels.is_empty() {
            queue_hit_reset(reset_labels);
        }
        /* P1-B：经静态命中表写（与命令侧同一个 Arc，见 [`super::HitTables`]）。 */
        let tables = super::hit_tables(app);
        {
            // P1-8：写侧（本函数 + set_interactive_regions）构建新 HashMap 换新
            // Arc，读侧持旧快照继续无锁扫描。
            let mut guard = tables.regions.write().unwrap_or_else(|p| p.into_inner());
            let mut next = (**guard).clone();
            if prune_missing(&mut next, &live) {
                *guard = Arc::new(next);
            }
        }
        {
            /* R1-08：视口表与矩形表同口径清理（同一 `live` 集合）。此前视口只
            靠 `Destroyed` 钩子删，事件漏收时窗口重建会沿用上一块屏的比例。 */
            let mut guard = tables.viewports.write().unwrap_or_else(|p| p.into_inner());
            let mut next = (**guard).clone();
            if prune_missing(&mut next, &live) {
                *guard = Arc::new(next);
            }
        }
        {
            let viewports = tables
                .viewports
                .read()
                .unwrap_or_else(|p| p.into_inner())
                .clone();
            for (label, &(_, _, w, h, scale, _)) in fresh.iter() {
                note_viewport_fit(
                    label,
                    (w as u32, h as u32),
                    scale,
                    viewports.get(label.as_str()).and_then(|v| v.usable()),
                );
            }
        }
        *geometry_cache().write().unwrap_or_else(|p| p.into_inner()) = Arc::new(fresh);
        /* P1：主线程重采顺带重算「可见顶层窗计数」缓存——本函数是全部主线程
        几何重采路径的收口（显隐编排 / monitor.rs 建销窗 / 30s 兜底轮询），
        钩子线程从此只读原子值，不再跨线程调 is_visible（见 TOP_VISIBLE_COUNT）。 */
        super::refresh_top_visible_count(app);
    }

    /// 诊断：WebView 实际视口比例与窗口 DPI 不一致时留一条 warn（每个 label
    /// 只在“坏 → 好 → 再坏”时各记一次，避免 Moved/Resized 刷屏）。
    /// 这是反馈 2 那类“边缘点不到”的最快判据；命中换算本身已改用实际比例，
    /// 不再依赖这个值。
    fn note_viewport_fit(label: &str, physical: (u32, u32), scale: f64, css: Option<(f64, f64)>) {
        use std::collections::HashSet;
        use std::sync::{Mutex, OnceLock};
        static BAD: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
        let Some((cw, ch)) = css else {
            if let Some(set) = BAD.get() {
                set.lock().unwrap_or_else(|p| p.into_inner()).remove(label);
            }
            return;
        };
        if physical.0 == 0 || physical.1 == 0 || !scale.is_finite() || scale <= 0.0 {
            return;
        }
        let rx = physical.0 as f64 / cw;
        let ry = physical.1 as f64 / ch;
        let mismatch = (rx - scale).abs() > scale * 0.02 || (ry - scale).abs() > scale * 0.02;
        let set = BAD.get_or_init(|| Mutex::new(HashSet::new()));
        let mut set = set.lock().unwrap_or_else(|p| p.into_inner());
        if mismatch {
            if set.insert(label.to_string()) {
                log::warn!(
                    "widget '{label}' viewport ratio mismatch: inner={}x{} css={cw:.1}x{ch:.1} scale={scale:.3} ratio={rx:.3}x{ry:.3}",
                    physical.0,
                    physical.1
                );
            }
        } else {
            set.remove(label);
        }
    }

    const HEARTBEAT_MS: u32 = 60_000;
    /// covered 期间钩子卸载后，按此节拍复核是否退出全屏（0.5s 内恢复点击穿透）。
    /// 钩子在 covered 下整段卸载：低层钩子会被系统为每个鼠标事件回调，高刷
    /// 鼠标/全屏游戏下是主进程的主要常驻 CPU；全屏时命中表本来也无人消费。
    const COVER_CHECK_MS: u32 = 500;
    /// P0-D：诊断统计窗口（`VELA_HOOK_STATS=1`）。
    const STATS_MS: u32 = 5_000;

    /// R5：事件驱动的几何刷新入口（monitor.rs 的窗口 Moved/Resized/Destroyed
    /// 回调在主线程上调用）。同线程采集没有跨线程 IPC 往返，代价即三个
    /// getter；30s 兜底轮询照旧覆盖未伴随窗口事件的漂移。
    pub fn refresh_geometry_now(win: &tauri::WebviewWindow) {
        refresh_geometry(win.app_handle());
    }

    /// P2：主线程重采全部 widget 窗口几何（含可见性标记）。显隐切换路径
    /// （toggle/show/托盘/关闭转隐藏/set_monitor）调用——隐藏窗口不参与
    /// 命中后，重显必须立即恢复命中，不能等 30s 兜底刷新。必须在主线程调
    ///（is_visible 等窗口 getter 的跨线程调用是同步等待）。
    pub fn refresh_geometry_all(app: &AppHandle) {
        refresh_geometry(app);
    }

    pub fn start(app: AppHandle) {
        if STARTED.swap(true, std::sync::atomic::Ordering::SeqCst) {
            log::info!("low_level_hook: 已启动，忽略重复 start");
            return;
        }
        // Prime the cache on the main thread (cheap, no cross-thread IPC) so
        // the hook has geometry from its very first event.
        refresh_geometry(&app);

        // P1-3：双击空白桌面确认工作线程（见 DESKTOP_DCLICK_TX 注释）。进程
        // 生命期常驻；带 panic 防护——确认逻辑炸了只丢这一次候选，线程继续
        // 服务（否则通道断开、手势从此静默失效）。
        let (tx, rx) = std::sync::mpsc::channel::<(i32, i32)>();
        let _ = DESKTOP_DCLICK_TX.set(tx);
        let confirm_app = app.clone();
        std::thread::spawn(move || {
            while let Ok((sx, sy)) = rx.recv() {
                let confirmed = catch_unwind(AssertUnwindSafe(|| click_on_blank_desktop(sx, sy)))
                    .unwrap_or(false);
                if confirmed {
                    let app2 = confirm_app.clone();
                    let _ = confirm_app
                        .run_on_main_thread(move || crate::windows::toggle_widget_layer(&app2));
                }
            }
        });

        // Low-frequency geometry refresher — R5 起降为 30s 兜底：几何变化的主
        // 通道是 widget 窗口的 Moved/Resized/Destroyed 事件（主线程直采），
        // 拓扑重排也必然伴随窗口 Moved。钩子热路径依旧只读缓存。
        let refresher_app = app.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_secs(30));
            // P2：refresh_geometry 直调 outer_position/outer_size/is_visible 是
            // 跨线程同步等待（tao 的 getter 要主线程回包）——主线程被备份/
            // 解析卡住时这里同步排队、节拍漂移。改投递到主线程执行（与
            // Moved/Resized 事件同通道）；投递失败只发生在 app 退出期，退出。
            let tick_app = refresher_app.clone();
            if refresher_app
                .run_on_main_thread(move || {
                    if catch_unwind(AssertUnwindSafe(|| refresh_geometry(&tick_app))).is_err() {
                        log::error!("widget geometry refresher panicked; retrying next tick");
                    }
                })
                .is_err()
            {
                break;
            }
        });

        /* P0-D：VELA_DISABLE_WIDGET_HOOK=1 —— 强制走 50ms fallback poller，
        用来在一台机器上区分「钩子」与「合成」两条延迟来源。只给测试/灰度
        用：首击精度会退化（指针停在刚出现的控件上时可能晚一拍才退出穿透）。 */
        if super::env_flag("VELA_DISABLE_WIDGET_HOOK") {
            log::warn!("WH_MOUSE_LL disabled via VELA_DISABLE_WIDGET_HOOK; using 50ms poller");
            start_poller_fallback(app);
            return;
        }
        /* P0-D：VELA_HOOK_STATS=1 —— 每 5s 记一条 events/s + p50/p99 回调耗时
        + 命中表条数 + covered mask（见 [`StatsBuf`]）。默认关闭，关闭时热路径
        只有一次 AtomicBool load。 */
        STATS_ENABLED.store(
            super::env_flag("VELA_HOOK_STATS"),
            std::sync::atomic::Ordering::Relaxed,
        );

        std::thread::spawn(move || {
            // The hook proc and the message loop run on *this* thread. `thread_local!`
            // is per-thread, so HOOK_APP must be set here (not on the caller's thread)
            // or hook_proc would read None forever and click-through would freeze.
            HOOK_APP.with(|c| *c.borrow_mut() = Some(app.clone()));
            unsafe {
                let mut hook: Option<HHOOK> =
                    match SetWindowsHookExW(WH_MOUSE_LL, Some(hook_proc), None, 0) {
                        Ok(h) => Some(h),
                        Err(_) => {
                            log::warn!(
                                "WH_MOUSE_LL install failed; falling back to 10ms cursor polling"
                            );
                            HOOK_ACTIVE.store(false, std::sync::atomic::Ordering::SeqCst);
                            start_poller_fallback(app);
                            return;
                        }
                    };
                HOOK_ACTIVE.store(hook.is_some(), std::sync::atomic::Ordering::SeqCst);
                // Periodic self-heal: Windows silently unhooks a low-level hook
                // whose proc exceeds LowLevelHooksTimeout, leaving click-through
                // stuck in its last state. A timer on this thread's message loop
                // lets us reinstall the hook before that becomes user-visible.
                //
                // P0：hWnd=NULL 时 Win32 忽略 nIDEvent 参数、返回**系统分配**
                // 的新 timer id——此前丢弃返回值、拿自拟常量比对 wParam 永不
                // 成立，自愈心跳从未真正触发（死代码）。保存返回值用于
                // WM_TIMER 判定与 KillTimer；0 = SetTimer 失败（极罕见），
                // 跳过心跳判定即可（钩子照常工作，只是失去自愈）。
                let heartbeat_timer: usize = SetTimer(None, 0, HEARTBEAT_MS, None);
                let cover_timer: usize = SetTimer(None, 0, COVER_CHECK_MS, None);
                let stats_timer: usize = if STATS_ENABLED.load(std::sync::atomic::Ordering::Relaxed)
                {
                    SetTimer(None, 0, STATS_MS, None)
                } else {
                    0
                };
                /* P0-B：复拍跟踪遮挡位图。mask 变化（进/出全屏、跨屏全屏换屏）
                后立刻按当前光标重算一次命中——用户不移动鼠标时没有任何事件
                来纠正旧状态，全屏退出后的首击会被吞。 */
                let mut timer_mask = crate::presence::covered_slot_mask_now();
                // Apply the initial interactive state from the current cursor
                // position so the layer isn't stuck interactive/click-through
                // before the first mouse event arrives.
                apply_cursor_now(&app);
                let mut msg: MSG = std::mem::zeroed();
                loop {
                    let ret = GetMessageW(&mut msg, None, 0, 0);
                    if ret.0 == 0 || ret.0 == -1 {
                        break; // WM_QUIT or error
                    }
                    if msg.message == WM_TIMER {
                        if stats_timer != 0 && msg.wParam.0 == stats_timer {
                            /* P0-D：输出一个 5s 窗口的钩子诊断（见 StatsBuf）。 */
                            let (events, pct, regions) = STATS.with(|s| s.borrow_mut().drain());
                            let mask = crate::presence::covered_slot_mask_now();
                            let per_sec = events / (STATS_MS as u64 / 1000);
                            match pct {
                                Some((p50, p99)) => log::info!(
                                    "hook stats: {per_sec} events/s, p50={p50}us p99={p99}us, regions={regions}, covered_mask=0x{mask:x}"
                                ),
                                None => log::info!(
                                    "hook stats: {per_sec} events/s, regions={regions}, covered_mask=0x{mask:x}"
                                ),
                            }
                            continue;
                        }
                        if cover_timer != 0 && msg.wParam.0 == cover_timer {
                            /* P0-B：mask 变化 → 复位命中记忆（apply_event 里也
                            有一处，这里兜底「没有事件到达」的静置态），并按
                            当前光标重算，保证全屏退出首击不被吞。 */
                            let mask_now = crate::presence::covered_slot_mask_now();
                            if mask_now != timer_mask {
                                timer_mask = mask_now;
                                reset_hit_state();
                                apply_cursor_now(&app);
                            }
                            /* P1-C：单屏全遮挡（旧口径）或多屏**全部** bottom
                            槽位都被盖住 → 命中表无人消费，钩子整段卸载（多屏
                            只盖住一块时另一块仍要工作，`hook_can_suspend` 会
                            返回 false）。 */
                            let suspend = crate::presence::input_fully_covered() || {
                                let geometry = geometry_cache()
                                    .read()
                                    .unwrap_or_else(|p| p.into_inner())
                                    .clone();
                                hook_can_suspend(&geometry, mask_now)
                            };
                            if suspend {
                                /* 全屏/最大化遮挡：命中表无人消费，钩子整段卸载。
                                与只在回调里早退不同，卸载后系统不再为每个鼠标
                                事件回调本进程——全屏游戏 + 高刷鼠标下这是主
                                进程的最大常驻 CPU。 */
                                /* P1-03：但「命中表无人消费」对**顶层置顶挂件不
                                成立**——顶层置顶挂件在遮挡期仍可见可交互：
                                `widget-top-*` 是 always_on_top 的整屏透明窗，
                                里面是 TopWidgetCanvas 的真实卡片且
                                useClickThrough(true)。此时若照旧卸钩，窗口会
                                冻在上一拍 apply_event 算出的 ignore_cursor_events
                                上：光标恰停在卡片上（Win+↑ 最大化时鼠标不动即
                                如此）→ 整屏点击被这张全屏透明 topmost 窗吞掉；
                                否则顶层组件完全点不动。而重装/重算路径只在
                                covered 分支里（apply_cursor_now 的三处调用点全
                                在本线程），冻结后没有任何自愈点——所以覆盖期内
                                先探测是否真有可见顶层窗：有则**不卸载**，若此前
                                已卸则立即补装并按当前光标重算命中；没有可见顶层
                                窗时维持原卸载优化（省掉每个鼠标事件的回调）。 */
                                if super::top_layer_visible() {
                                    if hook.is_none() {
                                        match SetWindowsHookExW(
                                            WH_MOUSE_LL,
                                            Some(hook_proc),
                                            None,
                                            0,
                                        ) {
                                            Ok(h) => {
                                                hook = Some(h);
                                                reset_hit_state();
                                                apply_cursor_now(&app);
                                                log::info!(
                                                    "WH_MOUSE_LL kept during covered: top layer visible"
                                                );
                                            }
                                            Err(_) => log::warn!(
                                                "WH_MOUSE_LL reinstall for visible top layer failed; retry next tick"
                                            ),
                                        }
                                    }
                                } else if let Some(h) = hook.take() {
                                    let _ = UnhookWindowsHookEx(h);
                                    reset_hit_state();
                                    log::info!("WH_MOUSE_LL suspended: all bottom slots covered");
                                }
                            } else if hook.is_none() {
                                match SetWindowsHookExW(WH_MOUSE_LL, Some(hook_proc), None, 0) {
                                    Ok(h) => {
                                        hook = Some(h);
                                        reset_hit_state();
                                        apply_cursor_now(&app);
                                        log::info!("WH_MOUSE_LL resumed after covered");
                                    }
                                    Err(_) => log::warn!(
                                        "WH_MOUSE_LL reinstall after covered failed; retry next tick"
                                    ),
                                }
                            }
                            continue;
                        }
                        if heartbeat_timer != 0 && msg.wParam.0 == heartbeat_timer {
                            /* covered 下钩子已卸载，心跳重装只会把它又装回去。 */
                            if hook.is_some() {
                                if let Some(h) = hook.take() {
                                    let _ = UnhookWindowsHookEx(h);
                                }
                                match SetWindowsHookExW(WH_MOUSE_LL, Some(hook_proc), None, 0) {
                                    Ok(h) => {
                                        hook = Some(h);
                                        reset_hit_state();
                                        apply_cursor_now(&app);
                                    }
                                    Err(_) => {
                                        log::warn!(
                                            "WH_MOUSE_LL reinstall failed; falling back to 10ms cursor polling"
                                        );
                                        let _ = KillTimer(None, heartbeat_timer);
                                        if cover_timer != 0 {
                                            let _ = KillTimer(None, cover_timer);
                                        }
                                        if stats_timer != 0 {
                                            let _ = KillTimer(None, stats_timer);
                                        }
                                        start_poller_fallback(app);
                                        break;
                                    }
                                }
                            }
                            continue; // timer handled; nothing to dispatch
                        }
                    }
                    let _ = TranslateMessage(&msg);
                    let _ = DispatchMessageW(&msg);
                }
                if heartbeat_timer != 0 {
                    let _ = KillTimer(None, heartbeat_timer);
                }
                if cover_timer != 0 {
                    let _ = KillTimer(None, cover_timer);
                }
                if stats_timer != 0 {
                    let _ = KillTimer(None, stats_timer);
                }
                if let Some(h) = hook.take() {
                    let _ = UnhookWindowsHookEx(h);
                }
                HOOK_ACTIVE.store(false, std::sync::atomic::Ordering::SeqCst);
            }
        });
    }

    /// 以当前光标位置立即刷新一次命中态（钩子首装 / 遮挡后重装的首拍）。
    unsafe fn apply_cursor_now(app: &AppHandle) {
        let mut pt: POINT = std::mem::zeroed();
        if GetCursorPos(&mut pt).is_ok() {
            apply_event(app, None, pt.x, pt.y);
        }
    }

    /// P0-B：记录遮挡位图并判断是否变化（首次也算）。变化调用方必须
    /// `reset_hit_state()`——旧记忆是按旧 mask 算出的。纯函数接缝，单测覆盖。
    fn note_covered_mask(cell: &Cell<Option<u64>>, mask: u64) -> bool {
        if cell.get() == Some(mask) {
            false
        } else {
            cell.set(Some(mask));
            true
        }
    }

    /// 钩子整段卸载/重装后清掉节流快照，首拍必按当前光标重新判定。
    fn reset_hit_state() {
        LAST_MOVE.with(|c| c.borrow_mut().clear());
        PREV_INTERACTIVE.with(|c| c.borrow_mut().clear());
    }

    /// P1-C：钩子可以整段卸载吗——**所有可见 bottom 槽位都在遮挡位图里**
    /// （多屏全屏窗盖住全部屏时成立），且至少有一块可见 bottom 屏。
    ///
    /// 单屏全遮挡仍由 `presence::input_fully_covered()` 判定（层隐藏时没有
    /// 可见 bottom 窗，这里返回 false，那条旧路径照旧兜住）。顶层挂件
    /// （`widget-top-*`）不参与本判定——调用方另用 `top_layer_visible()`
    /// 决定是否保留钩子。
    fn hook_can_suspend(geometry: &HashMap<String, WindowGeometry>, covered_mask: u64) -> bool {
        let mut any_bottom = false;
        for (label, &(_, _, _, _, _, visible)) in geometry.iter() {
            if !visible || super::slot_of_widget_label(label).is_none() {
                continue;
            }
            any_bottom = true;
            if !is_bottom_slot_covered(label, covered_mask) {
                return false;
            }
        }
        any_bottom
    }

    unsafe extern "system" fn hook_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        if code >= 0 {
            if let Some(app) = HOOK_APP.with(|c| c.borrow().clone()) {
                /* P0-D：统计口径是「整条回调」的耗时（geometry 快照 + 命中
                判定 + 状态下发投递），也就是系统输入链路上本进程占用的
                时间。Instant::now 是 QPC 读，纳秒级；关闭统计时整段不执行。 */
                let started = STATS_ENABLED
                    .load(std::sync::atomic::Ordering::Relaxed)
                    .then(std::time::Instant::now);
                // A panic unwinding through extern "system" is UB; keep the
                // input pipeline alive no matter what apply_event hits.
                let _ = catch_unwind(AssertUnwindSafe(|| unsafe {
                    let msll = &*(lparam.0 as *const MSLLHOOKSTRUCT);
                    apply_event(&app, Some(wparam.0 as u32), msll.pt.x, msll.pt.y);
                }));
                if let Some(started) = started {
                    let micros = started.elapsed().as_micros().min(u32::MAX as u128) as u32;
                    STATS.with(|s| s.borrow_mut().push(micros));
                }
            }
        }
        CallNextHookEx(None, code, wparam, lparam)
    }

    /// Recompute whether each screen's widget layer should accept mouse input at
    /// screen `(sx, sy)` and toggle `ignore_cursor_events` only when it changes.
    /// `msg` is `Some` for an actual WM_LBUTTONDOWN, used to raise the clicked
    /// widget. Windows tile the virtual desktop (one per monitor), so at most one
    /// widget window contains the cursor per event.
    ///
    /// Runs on the hook thread: reads only in-memory state (geometry cache,
    /// region lock) and dispatches window mutations to the main thread without
    /// waiting — never blocks the mouse input path.
    fn apply_event(app: &AppHandle, msg: Option<u32>, sx: i32, sy: i32) {
        // RW-03：先消费命中态清理队列（建窗 / 几何重采时排入）。清掉后
        // PREV_INTERACTIVE 对该 label 为 None，下面 `prev != Some(hit)` 必然
        // 成立 → 首拍就重新下发 set_ignore_cursor_events。无锁读标志，只有
        // 真有待清理项时才进临界区。
        if HIT_RESET_PENDING.load(std::sync::atomic::Ordering::Acquire) {
            drain_hit_reset();
        }
        let is_press = msg == Some(WM_LBUTTONDOWN);
        let geometry = geometry_cache()
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        let geometry_ptr = Arc::as_ptr(&geometry) as usize;
        /* P0-B：遮挡屏位图。多屏时 presence 只标被全屏应用盖住的槽位（单屏 /
        身份未知 = 全部槽位）。此前「层隐藏」的 visible 早退在 covered 屏上
        并不成立——窗口 visible=true，每条事件仍做全量命中扫描；这里跳过被
        盖住的 bottom 层，顶层挂件（widget-top-*）永远可操作。 */
        let covered_mask = crate::presence::covered_slot_mask_now();
        /* mask 变化 → 复位命中记忆（LAST_MOVE / PREV_INTERACTIVE）。旧结论是
        按旧 mask 算出的；全屏退出后窗口若停在上一次的 interactive 状态，首击
        会被吞（见 cover timer 里的 apply_cursor_now 补救）。 */
        let mask_changed = LAST_COVERED_MASK.with(|c| note_covered_mask(c, covered_mask));
        if mask_changed {
            reset_hit_state();
        }
        /* 层隐藏（用户主动收起层）时鼠标事件照旧每条都进来：此前 hidden
        分支仍会对每条 move 写 LAST_MOVE，等于把高刷鼠标的每个事件放大成
        两次 thread-local HashMap 操作。隐藏层不需要命中态，纯 move 直接
        返回；只有按下事件还要走双击桌面唤回。 */
        let mut over_visible = false;
        /* 光标下是否存在「仍要消费命中表」的可见窗口：未被 covered 的
        bottom 层，或任何 widget-top-*。全是被盖住的 bottom 层时整条事件
        无事可做。 */
        let mut over_actionable = false;
        for (label, &(ox, oy, w, h, _, visible)) in geometry.iter() {
            if !visible || sx < ox || sx >= ox + w || sy < oy || sy >= oy + h {
                continue;
            }
            over_visible = true;
            if !is_bottom_slot_covered(label, covered_mask) {
                over_actionable = true;
                break;
            }
        }
        if !over_visible && !is_press {
            return;
        }
        if over_visible && !over_actionable {
            /* 光标只落在被全屏应用盖住的 bottom 屏上：命中表无人消费，输入
            翻转也没有意义；这里的按下属于全屏应用，不是「点空白桌面」手势
            （不能触发双击切换小组件层）。退出全屏时 mask 变化会复位记忆并由
            500ms 复拍补一次 apply_cursor_now。 */
            return;
        }
        // P1-8：edit_mode 无锁读（AtomicBool）；geometry / regions 都是
        // RwLock<Arc<…>> 快照 clone（O(1) 引用计数），扫描全部在锁外——此前
        // 每条鼠标事件（高刷下 1000Hz 的 move）锁两把 Mutex 且在临界区内
        // 整表扫描。
        /* P1-B：命中表走静态入口（`Arc<HitTables>`），热路径不再调
        `app.state::<AppState>()` 的 TypeIdMap 全局锁；三项状态同源。 */
        let tables = super::hit_tables(app);
        let edit_mode = tables.edit_mode.load(std::sync::atomic::Ordering::Relaxed);
        let regions = tables
            .regions
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        let regions_ptr = Arc::as_ptr(&regions) as usize;
        let viewports = tables
            .viewports
            .read()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        for (label, &(ox, oy, w, h, scale, visible)) in geometry.iter() {
            // Skip screens the cursor isn't currently over; keep their state
            // as-is (they will be re-evaluated once the cursor enters).
            if sx < ox || sx >= ox + w || sy < oy || sy >= oy + h {
                continue;
            }

            // P0-B：被全屏应用盖住的 bottom 屏整窗跳过（不翻转穿透态、不
            // 置顶、不参与双击空白桌面手势）。widget-top-* 不受影响。
            if is_bottom_slot_covered(label, covered_mask) {
                continue;
            }

            // P2：隐藏窗口不参与命中——不翻转穿透态、不做矩形命中与置顶
            //（层已收起，它的 regions 此刻不能再吃点击、挡双击）。但双击空白
            // 桌面手势仍要识别：隐藏窗口不拦截任何输入，落在其屏幕区域的
            // 空白处同样直达桌面，这正是层收起后的唤回路径。
            if !visible {
                if is_press && !edit_mode && !label.starts_with("widget-top-") {
                    record_desktop_double_click(sx, sy);
                }
                continue;
            }

            // P1-8：纯 move 节流。穿透态翻转只取决于「点在不在矩形里」；矩形
            // 表（regions Arc 指针）与窗口几何/可见性（geometry Arc 指针）都
            // 没换、编辑模式没翻且位移 ≤1px 时，命中结论必然与上次一致（唯一
            // 分歧在恰好跨矩形边界的亚像素位移，下一次移动即纠正），直接短路
            // 整轮扫描。按下事件从不节流——置顶与双击判定都挂在它上。
            if !is_press
                && LAST_MOVE.with(|c| {
                    c.borrow()
                        .get(label.as_str())
                        .is_some_and(|&(r, g, x, y, edit)| {
                            r == regions_ptr
                                && g == geometry_ptr
                                && edit == edit_mode
                                && (sx - x).abs() <= 1
                                && (sy - y).abs() <= 1
                        })
                })
            {
                continue;
            }

            let (px, py) = physical_to_css_point(
                sx as f64,
                sy as f64,
                (ox, oy),
                (w as u32, h as u32),
                viewports.get(label.as_str()).and_then(|v| v.usable()),
                scale,
            );
            let rects: &[InteractiveRect] =
                regions.get(label.as_str()).map(|v| &v[..]).unwrap_or(&[]);
            /* P0-D：记录本屏实际扫描的矩形条数（去冗余后的命中表规模）。 */
            if STATS_ENABLED.load(std::sync::atomic::Ordering::Relaxed) {
                STATS.with(|s| s.borrow_mut().note_regions(rects.len()));
            }
            let hit = if edit_mode {
                !label.starts_with("widget-top-")
            } else {
                cursor_in_regions(rects, px, py)
            };
            let top = if is_press && !edit_mode && hit {
                widget_under_point(rects, px, py)
            } else {
                None
            };
            LAST_MOVE.with(|c| {
                c.borrow_mut().insert(
                    label.clone(),
                    (regions_ptr, geometry_ptr, sx, sy, edit_mode),
                );
            });

            let prev = PREV_INTERACTIVE.with(|c| c.borrow().get(label.as_str()).copied());
            if prev != Some(hit) {
                PREV_INTERACTIVE.with(|c| {
                    c.borrow_mut().insert(label.clone(), hit);
                });
                if let Some(window) = app.get_webview_window(label.as_str()) {
                    // Fire-and-forget: run_on_main_thread only posts the closure
                    // to the main event loop; calling set_ignore_cursor_events
                    // synchronously here would block the hook on a main-thread
                    // round-trip (the exact stall LowLevelHooksTimeout punishes).
                    let _ = app.run_on_main_thread(move || {
                        let _ = window.set_ignore_cursor_events(!hit);
                    });
                }
            }

            if let Some(id) = top {
                // P2：置顶事件定向到所在屏的 webview——循环里已有 label，广播
                // 会让每条屏都为别人的点击白解析一遍载荷。
                let _ = app.emit_to(label.as_str(), "widget:bring-to-front", id);
            }

            //
            if is_press && !edit_mode && !hit && !label.starts_with("widget-top-") {
                record_desktop_double_click(sx, sy);
            }
        }
    }

    /// 双击判定（廉价：GetTickCount64 + thread-local 位移比对，进程内零重活，
    /// 可安全留在钩子回调里）。判定为第二次按下时把候选点发给确认线程
    /// （DESKTOP_DCLICK_TX），确认结果驱动的 toggle 见 start() 里的工作线程。
    fn record_desktop_double_click(sx: i32, sy: i32) {
        if !super::DESKTOP_DCLICK_ENABLED.load(std::sync::atomic::Ordering::Relaxed) {
            return;
        }
        let now = unsafe { windows::Win32::System::SystemInformation::GetTickCount64() };
        let (t0, x0, y0) = LAST_CLICK.with(|c| *c.borrow());
        let is_double =
            now.saturating_sub(t0) <= 500 && (sx - x0).abs() <= 10 && (sy - y0).abs() <= 10;
        LAST_CLICK.with(|c| *c.borrow_mut() = (now, sx, sy));
        if is_double {
            if let Some(tx) = DESKTOP_DCLICK_TX.get() {
                let _ = tx.send((sx, sy));
            }
        }
    }

    //
    fn click_on_blank_desktop(sx: i32, sy: i32) -> bool {
        use windows::core::HSTRING;
        use windows::Win32::Foundation::POINT;
        use windows::Win32::UI::WindowsAndMessaging::{
            FindWindowExW, GetAncestor, GetClassNameW, WindowFromPoint, GA_ROOT,
        };
        let pt = POINT { x: sx, y: sy };
        let under = unsafe { WindowFromPoint(pt) };
        if under.0.is_null() {
            return false;
        }
        let root = unsafe { GetAncestor(under, GA_ROOT) };
        if root.0.is_null() {
            return false;
        }
        let mut buf = [0u16; 16];
        let n = unsafe { GetClassNameW(root, &mut buf) } as usize;
        let class = String::from_utf16_lossy(&buf[..n.min(buf.len())]);
        if class != crate::win_shell::PROGMAN && class != crate::win_shell::WORKERW {
            return false;
        }
        // 图标列表：Progman/WorkerW → SHELLDLL_DefView → SysListView32。
        // 找不到（用户隐藏了桌面图标）视为空白。
        let defview_class = HSTRING::from("SHELLDLL_DefView");
        let list_class = HSTRING::from("SysListView32");
        let defview =
            unsafe { FindWindowExW(Some(root), None, &defview_class, None) }.unwrap_or_default();
        if defview.0.is_null() {
            return true;
        }
        let list =
            unsafe { FindWindowExW(Some(defview), None, &list_class, None) }.unwrap_or_default();
        if list.0.is_null() {
            return true;
        }
        !desktop_icon_at(list, pt)
    }

    /// 跨进程 LVM_HITTEST：SysListView32 属 explorer.exe，POINT/结果结构必须
    /// 写进对方进程再 SendMessageTimeout（ABORTIFHUNG：explorer 挂起时不能
    /// 拖死系统级鼠标钩子）。返回 true = 点到了某个图标上。
    fn desktop_icon_at(
        list: windows::Win32::Foundation::HWND,
        pt: windows::Win32::Foundation::POINT,
    ) -> bool {
        use windows::Win32::Foundation::{CloseHandle, LPARAM, WPARAM};
        use windows::Win32::System::Diagnostics::Debug::{ReadProcessMemory, WriteProcessMemory};
        use windows::Win32::System::Memory::{
            VirtualAllocEx, VirtualFreeEx, MEM_COMMIT, MEM_RELEASE, PAGE_READWRITE,
        };
        use windows::Win32::System::Threading::{
            OpenProcess, PROCESS_VM_OPERATION, PROCESS_VM_READ, PROCESS_VM_WRITE,
        };
        use windows::Win32::UI::WindowsAndMessaging::{
            GetWindowThreadProcessId, SendMessageTimeoutW, SMTO_ABORTIFHUNG,
        };

        /// 与 Win32 LVHITTESTINFO 二进制布局一致（x64 共 32 字节：pt 8、
        /// flags 4、iItem 4、iSubItem 4、填充 4、lParam 8）。手写定义避免
        /// 再开 Win32_UI_Controls feature。
        #[repr(C)]
        #[derive(Clone, Copy)]
        struct LvHitTestInfo {
            x: i32,
            y: i32,
            flags: u32,
            i_item: i32,
            i_sub_item: i32,
            l_param: isize,
        }

        unsafe {
            let mut pid: u32 = 0;
            GetWindowThreadProcessId(list, Some(&mut pid));
            if pid == 0 {
                return false;
            }
            let Ok(proc) = OpenProcess(
                PROCESS_VM_OPERATION | PROCESS_VM_READ | PROCESS_VM_WRITE,
                false,
                pid,
            ) else {
                return false;
            };
            let remote = VirtualAllocEx(
                proc,
                None,
                std::mem::size_of::<LvHitTestInfo>(),
                MEM_COMMIT,
                PAGE_READWRITE,
            );
            if remote.is_null() {
                let _ = CloseHandle(proc);
                return false;
            }
            let info = LvHitTestInfo {
                x: pt.x,
                y: pt.y,
                flags: 0,
                i_item: -1,
                i_sub_item: 0,
                l_param: 0,
            };
            let mut written: usize = 0;
            let _ = WriteProcessMemory(
                proc,
                remote,
                &info as *const LvHitTestInfo as *const core::ffi::c_void,
                std::mem::size_of::<LvHitTestInfo>(),
                Some(&mut written),
            );
            // LVM_HITTEST = LVM_FIRST(0x1000) + 18。
            const LVM_HITTEST: u32 = 0x1000 + 18;
            let mut res: usize = 0;
            SendMessageTimeoutW(
                list,
                LVM_HITTEST,
                WPARAM(0),
                LPARAM(remote as isize),
                SMTO_ABORTIFHUNG,
                300,
                Some(&mut res),
            );
            let mut back = info;
            let mut read: usize = 0;
            let _ = ReadProcessMemory(
                proc,
                remote,
                &mut back as *mut LvHitTestInfo as *mut core::ffi::c_void,
                std::mem::size_of::<LvHitTestInfo>(),
                Some(&mut read),
            );
            let _ = VirtualFreeEx(proc, remote, 0, MEM_RELEASE);
            let _ = CloseHandle(proc);
            back.i_item >= 0
        }
    }

    fn cursor_in_regions(regions: &[InteractiveRect], px: f64, py: f64) -> bool {
        regions
            .iter()
            .any(|r| px >= r.x && px <= r.x + r.w && py >= r.y && py <= r.y + r.h)
    }

    /// Id of the topmost widget card under the point, if any.
    fn widget_under_point(regions: &[InteractiveRect], px: f64, py: f64) -> Option<String> {
        regions
            .iter()
            .filter(|r| r.id.is_some())
            .filter(|r| px >= r.x && px <= r.x + r.w && py >= r.y && py <= r.y + r.h)
            .max_by_key(|r| r.z)
            .and_then(|r| r.id.clone())
    }

    /// Fallback used only if the low-level hook cannot be installed: keep a
    /// cursor poller so click-through still works. R6（审计）：10ms 无限轮询
    /// 持续吃 CPU/电，放宽到 50ms（几何兜底本就有 1.5s 刷新，感知差异极小）。
    fn start_poller_fallback(app: AppHandle) {
        if POLLER_STARTED.swap(true, std::sync::atomic::Ordering::SeqCst) {
            return;
        }
        std::thread::spawn(move || loop {
            /* 高级钩子已在跑：轮询让路，避免同一指针事件被消费两次。 */
            if HOOK_ACTIVE.load(std::sync::atomic::Ordering::Relaxed) {
                std::thread::sleep(Duration::from_millis(500));
                continue;
            }
            /* covered：层完全被盖住，命中态无人消费，降到 2Hz 只等恢复。 */
            if crate::presence::input_fully_covered() {
                std::thread::sleep(Duration::from_millis(500));
                continue;
            }
            std::thread::sleep(Duration::from_millis(50));
            unsafe {
                let mut pt: POINT = std::mem::zeroed();
                if GetCursorPos(&mut pt).is_ok() {
                    apply_event(&app, None, pt.x, pt.y);
                }
            }
        });
    }

    /// M5 安全模式：只启 50ms 轮询，不装 WH_MOUSE_LL、不启桌面双击确认。
    /// 与 `start` 分开是为了托盘「重新启用高级集成」后还能再启动钩子。
    pub(super) fn start_safe_poller(app: AppHandle) {
        log::warn!("widget: 安全模式使用 50ms 轮询（未安装 WH_MOUSE_LL）");
        start_poller_fallback(app);
    }

    #[cfg(test)]
    mod hit_tests {
        use super::super::InteractiveRect;

        fn rect(x: f64, y: f64, w: f64, h: f64, id: Option<&str>, z: i32) -> InteractiveRect {
            InteractiveRect {
                x,
                y,
                w,
                h,
                id: id.map(|s| s.to_string()),
                z,
            }
        }

        /// E-1：命中测试边界语义——闭区间（含四条边），紧邻矩形外一点不命中。
        /// 钩子按物理坐标/缩放折算成视口 CSS 像素后与前端 gBCR 矩形比对，
        /// 边界必须同侧闭合，否则控件边缘 1px 悬空区点击穿透。
        #[test]
        fn cursor_in_regions_is_inclusive_on_edges() {
            let regions = vec![rect(10.0, 10.0, 20.0, 20.0, None, 0)];
            assert!(super::cursor_in_regions(&regions, 10.0, 10.0), "左上角含");
            assert!(super::cursor_in_regions(&regions, 30.0, 30.0), "右下角含");
            assert!(super::cursor_in_regions(&regions, 20.0, 15.0), "内部含");
            assert!(
                !super::cursor_in_regions(&regions, 9.999, 15.0),
                "左侧外不含"
            );
            assert!(
                !super::cursor_in_regions(&regions, 30.001, 15.0),
                "右侧外不含"
            );
            assert!(
                !super::cursor_in_regions(&regions, 20.0, 30.001),
                "下方外不含"
            );
            assert!(!super::cursor_in_regions(&[], 0.0, 0.0), "空集恒不命中");
        }

        /// 置顶语义：同点重叠多张卡时取 z 最大者（无 id 的普通控件矩形
        /// 不参与置顶竞争）；同 z 时任一即可（前端 z 单调，同 z 重叠属异常态）。
        #[test]
        fn widget_under_point_picks_topmost_z() {
            let regions = vec![
                rect(0.0, 0.0, 100.0, 100.0, Some("bottom"), 1),
                rect(0.0, 0.0, 100.0, 100.0, Some("top"), 42),
                rect(0.0, 0.0, 100.0, 100.0, None, 99),
            ];
            assert_eq!(
                super::widget_under_point(&regions, 50.0, 50.0).as_deref(),
                Some("top")
            );
            // 点在卡外：无置顶目标。
            assert_eq!(super::widget_under_point(&regions, 200.0, 50.0), None);
            // 只有无 id 控件命中：无置顶目标（穿透切换照常，只是不带卡）。
            let only_controls = vec![rect(0.0, 0.0, 10.0, 10.0, None, 5)];
            assert_eq!(super::widget_under_point(&only_controls, 5.0, 5.0), None);
        }

        /// RW-03：命中态记忆的清理队列——建窗/几何重采入队，钩子线程一次
        /// 性消费；消费后该 label 的 PREV_INTERACTIVE / LAST_MOVE 必须消失
        /// （否则重建后的窗口首拍 `hit == prev` 会跳过 set_ignore_cursor_events，
        /// 该屏组件永久点不动）。
        #[test]
        fn hit_reset_queue_clears_prev_state_once() {
            use std::sync::atomic::Ordering;
            let label = "widget-reset-test";
            super::PREV_INTERACTIVE.with(|c| {
                c.borrow_mut().insert(label.to_string(), true);
            });
            super::LAST_MOVE.with(|c| {
                c.borrow_mut()
                    .insert(label.to_string(), (1, 2, 3, 4, false));
            });
            // 另一扇窗的记忆不该被连坐。
            super::PREV_INTERACTIVE.with(|c| {
                c.borrow_mut().insert("widget-keep".to_string(), true);
            });

            super::queue_hit_reset([label.to_string()]);
            assert!(super::HIT_RESET_PENDING.load(Ordering::Acquire));
            assert_eq!(super::drain_hit_reset(), 1, "消费一条");
            assert!(
                !super::HIT_RESET_PENDING.load(Ordering::Acquire),
                "标志复位"
            );
            assert!(super::PREV_INTERACTIVE.with(|c| !c.borrow().contains_key(label)));
            assert!(super::LAST_MOVE.with(|c| !c.borrow().contains_key(label)));
            assert!(
                super::PREV_INTERACTIVE.with(|c| c.borrow().contains_key("widget-keep")),
                "只清入队的 label"
            );
            // 队列已空：再消费不应报「清过」。
            assert_eq!(super::drain_hit_reset(), 0);
            super::PREV_INTERACTIVE.with(|c| {
                c.borrow_mut().remove("widget-keep");
            });
        }

        /// P0-B：mask 变化检测——首次/翻转都算变化（要复位记忆），同一值
        /// 重复到达不算（高刷 mouse move 下绝大多数事件都走这条短路）。
        #[test]
        fn covered_mask_change_detection() {
            let cell: std::cell::Cell<Option<u64>> = std::cell::Cell::new(None);
            assert!(super::note_covered_mask(&cell, 0), "首次也必须复位一次");
            assert!(!super::note_covered_mask(&cell, 0));
            assert!(super::note_covered_mask(&cell, 1));
            assert!(!super::note_covered_mask(&cell, 1));
            assert!(super::note_covered_mask(&cell, 0), "退出全屏同样要复位");
        }

        /// P1-C：整段卸钩的门槛——所有可见 bottom 槽位都被 covered 才允许；
        /// 任一屏未盖住 / 没有可见 bottom 窗（层隐藏）都不行；顶层挂件不参与。
        #[test]
        fn suspend_requires_all_bottom_slots_covered() {
            type G = (i32, i32, i32, i32, f64, bool);
            let mut geometry: std::collections::HashMap<String, G> =
                std::collections::HashMap::new();
            geometry.insert("widget-0".into(), (0, 0, 1920, 1080, 1.0, true));
            geometry.insert("widget-1".into(), (1920, 0, 2560, 1440, 1.0, true));
            let mask0 = 1u64 << 0;
            let mask01 = (1u64 << 0) | (1u64 << 1);
            assert!(
                !super::hook_can_suspend(&geometry, mask0),
                "副屏未盖住：另一块屏仍要工作"
            );
            assert!(super::hook_can_suspend(&geometry, mask01));
            // 顶层挂件不参与（保留钩子由 top_layer_visible 另判）。
            geometry.insert("widget-top-0".into(), (0, 0, 1920, 1080, 1.0, true));
            assert!(super::hook_can_suspend(&geometry, mask01));
            // 隐藏的 bottom 窗不参与判定。
            geometry.insert("widget-1".into(), (1920, 0, 2560, 1440, 1.0, false));
            assert!(super::hook_can_suspend(&geometry, mask0));
            assert!(!super::hook_can_suspend(&geometry, 0), "没有遮挡：不卸");
            // 全部隐藏：没有可消费命中表的可见面，交回单屏旧路径。
            geometry.insert("widget-0".into(), (0, 0, 1920, 1080, 1.0, false));
            assert!(!super::hook_can_suspend(&geometry, mask01));
        }

        /// P0-D：统计窗口——p50/p99 取自排序后的样本；空窗口不产出分位；
        /// 样本封顶后仍继续计数（8000Hz 鼠标下不无界增长）。
        #[test]
        fn stats_buffer_summarizes_and_caps_samples() {
            let mut empty = super::StatsBuf::new();
            assert_eq!(empty.drain(), (0, None, 0), "空窗口没有分位");

            let mut buf = super::StatsBuf::new();
            for us in [10u32, 50, 30, 20, 40] {
                buf.push(us);
            }
            buf.note_regions(7);
            let (events, pct, regions) = buf.drain();
            assert_eq!(events, 5);
            assert_eq!(regions, 7);
            let (p50, p99) = pct.expect("有样本");
            assert_eq!(p50, 30, "中位数");
            assert_eq!(p99, 50, "最慢一档");
            /* 取走后再来一个新窗口：计数与样本都从零开始。 */
            assert_eq!(buf.drain(), (0, None, 7));

            let mut capped = super::StatsBuf::new();
            for _ in 0..(super::StatsBuf::MAX_SAMPLES + 100) {
                capped.push(2);
            }
            let (events, pct, _) = capped.drain();
            assert_eq!(
                events as usize,
                super::StatsBuf::MAX_SAMPLES + 100,
                "事件数不封顶"
            );
            assert_eq!(pct, Some((2, 2)));
        }
    }
}

#[cfg(not(windows))]
mod low_level_hook {
    use tauri::AppHandle;
    pub fn start(_app: AppHandle) {}
}

/// 事件驱动几何刷新（见 low_level_hook 内 R5 注释）；主线程窗口事件回调里调用。
#[cfg(windows)]
pub fn refresh_geometry_now(win: &tauri::WebviewWindow) {
    low_level_hook::refresh_geometry_now(win);
}

/// 事件驱动几何刷新的非 Windows 桩（见 windows 侧 R5 注释）。
#[cfg(not(windows))]
pub fn refresh_geometry_now(_win: &tauri::WebviewWindow) {}

/// P2：显隐切换路径的主线程全量重采（含可见性标记，见 low_level_hook 内
/// refresh_geometry 注释）——隐藏窗口不参与命中后，重显必须立即恢复命中。
#[cfg(windows)]
pub fn refresh_geometry_all(app: &AppHandle) {
    low_level_hook::refresh_geometry_all(app);
}

/// refresh_geometry_all 的非 Windows 桩（见 windows 侧注释）。
#[cfg(not(windows))]
pub fn refresh_geometry_all(_app: &AppHandle) {}

/// RW-03：清掉某窗口 label 的命中态记忆（PREV_INTERACTIVE / LAST_MOVE）。
///
/// 建窗路径（`monitor.rs::create_widget_layer_window`）与几何重采都会调用：
/// 窗口销毁/重建后 label 复用，旧窗留下的「上拍是交互态」记忆会让新窗
/// （默认 `set_ignore_cursor_events(true)`）在光标正停交互区时永远收不到
/// `false`——该屏组件点不动，必须把鼠标移出再移回。清理后下一拍必然重新
/// 下发一次命中状态。
#[cfg(windows)]
pub fn reset_interaction_memory(label: &str) {
    low_level_hook::queue_hit_reset([label.to_string()]);
}

/// reset_interaction_memory 的非 Windows 桩。
#[cfg(not(windows))]
pub fn reset_interaction_memory(_label: &str) {}

/// Install the click-through handler. On Windows this uses an event-driven
/// low-level mouse hook (no polling); elsewhere it is a no-op.
///
/// `advanced=false`（M5 安全模式）只启动 50ms 轮询：点击穿透仍可用，
/// 但不安装 WH_MOUSE_LL、不启用桌面双击确认。
pub fn start_click_through_poller(app: AppHandle, advanced: bool) {
    if advanced {
        low_level_hook::start(app);
    } else {
        low_level_hook::start_safe_poller(app);
    }
}

/// M5：托盘恢复高级集成后安装低级钩子；安全轮询看到 HOOK_ACTIVE 自动让路。
/// 重复调用由 `low_level_hook::STARTED` 幂等吸收。
pub fn enable_advanced_click_through(app: AppHandle) {
    low_level_hook::start(app);
}
