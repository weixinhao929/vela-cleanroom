//! 卫星窗创建配方：`harden → 建窗 → 物理落位 → 防捕获 → 首帧兜底` 的唯一装配点。
//!
//! 迁移前每扇卫星窗都在自己的 builder 链上把这五步重写一遍：
//! `launcher.rs::build_window`、`snip.rs::show_snip_window`、
//! `super_panel.rs::show_panel_window`、`taskbar_net.rs::ensure_window`、
//! `windows.rs::show_or_create_quick_note_now`。五处真正不同的只有四个维度，
//! 各自收成一个枚举/结构体（而不是一串布尔开关）：
//!
//! | 维度 | 载体 | 站点取值 |
//! | ---- | ---- | -------- |
//! | 外壳（装饰/置顶/任务栏/尺寸锁） | [`SatelliteShell`] | launcher/snip/super-panel = `Overlay`，quick-note = `OverlayKeepingMinMax`，taskbar-net = `Strip` |
//! | 背景与阴影 | [`SatellitePaint`] | launcher = `TransparentNoRedirection`，taskbar-net = `Transparent`，其余 `Opaque` |
//! | 尺寸来源 + 锚定 | [`SatelliteGeometry`] | launcher/snip 铺满显示器，其余固定逻辑尺寸 + 物理补位 |
//! | 焦点与显示时序 | [`SatelliteReveal`] | launcher/taskbar-net 建窗期不激活；snip/quick-note 3s 通用兜底 |
//!
//! 两条不变量由配方自己保证，调用点无法绕过：
//!
//! 1. **一律 `visible(false)` 建窗**：卫星窗的几何要等物理落位与首帧握手，任何
//!    一扇都不允许以「未落位」或「未绘制」的状态可见（否则就是 (0,0) 闪现 /
//!    空透明窗闪现）。
//! 2. **一律 `harden()`**：卫星窗 label 全在 `trusted_window` 名单里，导航守卫
//!    与新窗口拒绝必须挂上（`web-preview` 打开的是远程页，不在本配方内）。
//!
//! capability 不在 builder 上设置（Tauri 2 的 ACL 按 label 在
//! `capabilities/*.json` 里声明），因此这里只把「label → 权限包」的归属写进
//! 文档并用单测钉住（[`tests::every_satellite_label_has_one_capability_bundle`]）：
//! launcher / snip / super-panel / taskbar-net / fullscreen / quick-note /
//! web-preview 各自有且只有一个包，改动 label 等于改权限面。

use tauri::{WebviewUrl, WebviewWindowBuilder};

use crate::webview_builder::SecureWebview;

/// 屏幕物理像素矩形。
///
/// 卫星窗的落位计算一律在这个坐标系里做：混合 DPI（主屏 100% + 副屏 150%）
/// 下逻辑坐标的唯一正确基准是**目标屏自己的 scale**，而窗口当前所在屏的
/// scale 在 `set_position(Logical)` 时会被拿来当回乘基准（见 super_panel Q-8 /
/// snip P2 / monitor Q-7 的现场记录）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct PhysicalRect {
    pub x: i32,
    pub y: i32,
    pub w: u32,
    pub h: u32,
}

impl PhysicalRect {
    pub(crate) fn new(x: i32, y: i32, w: u32, h: u32) -> Self {
        Self { x, y, w, h }
    }

    /// 取显示器物理矩形（`Monitor::position()/size()` 本就是物理像素）。
    pub(crate) fn from_monitor(m: &tauri::Monitor) -> Self {
        let pos = m.position();
        let size = m.size();
        Self {
            x: pos.x,
            y: pos.y,
            w: size.width,
            h: size.height,
        }
    }
}

/// 建窗后（仍 `visible(false)` 期间）的物理落位。
///
/// 为什么不直接把坐标交给 builder：`WebviewWindowBuilder::position()` /
/// `inner_size()` 收的是逻辑单位，tao 在创建期按【主屏】scale 回乘物理坐标。
/// 混合 DPI 下按目标屏 scale 除出来的逻辑值会被主屏 scale 错误换算，窗口
/// 出生即错位错尺寸；因此 builder 只给中立值，建窗后用物理像素精确落位。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PhysicalPlacement {
    /// 位置与尺寸都按物理像素落定。
    Rect(PhysicalRect),
    /// 只落位置（尺寸交给 builder / 系统）：目标显示器解析失败时的退化路径。
    Position(i32, i32),
}

impl PhysicalPlacement {
    /// 应用到已建窗口。`set_position/set_size` 走物理坐标，不做任何按屏换算。
    pub(crate) fn apply(self, win: &tauri::WebviewWindow) {
        match self {
            PhysicalPlacement::Rect(r) => {
                let _ = win.set_position(tauri::PhysicalPosition::new(r.x, r.y));
                let _ = win.set_size(tauri::PhysicalSize::new(r.w, r.h));
            }
            PhysicalPlacement::Position(x, y) => {
                let _ = win.set_position(tauri::PhysicalPosition::new(x, y));
            }
        }
    }
}

/// 窗口外壳：无边框 / 置顶 / 任务栏 / 尺寸锁这一组开关的取值组合。
///
/// 只列真正出现过的组合，每个变体都对应一句「为什么是这样」；站点之间的
/// 历史差异因此集中在这一处可见，而不是散落在五条 builder 链上。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SatelliteShell {
    /// 覆盖层：无边框 + 置顶 + 不入任务栏 + 不可缩放/最大化/最小化。
    ///
    /// 去掉 `WS_MINIMIZEBOX` 是行为要求而非洁癖：Win+D 与任务栏「显示桌面」
    /// 按可最小化窗口筛选，覆盖层进图标态就再也收不回来（同 monitor.rs 的
    /// 小组件层注释）。launcher / snip / super-panel 现状。
    Overlay,
    /// 覆盖层但保留最小化/最大化位：quick-note 现状（关闭=隐藏，由
    /// `self_window_action` 驱动，迁移时逐位保留，不在收敛里「顺手修」）。
    OverlayKeepingMinMax,
    /// 无边框置顶薄条：不可缩放、不可最大化，但保留最小化位。
    /// taskbar-net 现状（常驻网速条，位置由贴靠线程持续管理）。
    Strip,
}

/// 外壳开关表（内部表示；`Option<bool>` = 该站点当年没有设置这个位）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct ShellFlags {
    decorations: bool,
    always_on_top: bool,
    skip_taskbar: bool,
    resizable: bool,
    maximizable: Option<bool>,
    minimizable: Option<bool>,
}

impl SatelliteShell {
    /// builder 开关表（纯函数，单测逐位钉住与迁移前各站点一致）。
    fn flags(self) -> ShellFlags {
        match self {
            SatelliteShell::Overlay => ShellFlags {
                decorations: false,
                always_on_top: true,
                skip_taskbar: true,
                resizable: false,
                maximizable: Some(false),
                minimizable: Some(false),
            },
            SatelliteShell::OverlayKeepingMinMax => ShellFlags {
                decorations: false,
                always_on_top: true,
                skip_taskbar: true,
                resizable: false,
                maximizable: None,
                minimizable: None,
            },
            SatelliteShell::Strip => ShellFlags {
                decorations: false,
                always_on_top: true,
                skip_taskbar: true,
                resizable: false,
                maximizable: Some(false),
                minimizable: None,
            },
        }
    }
}

/// 背景与阴影策略。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SatellitePaint {
    /// 不透明窗，只声明阴影：super-panel / quick-note 有影，snip 无影。
    Opaque { shadow: bool },
    /// 透明窗（桌面/壁纸透出）、无阴影：taskbar-net 现状。
    Transparent,
    /// 透明 + 去重定向位图 + 控制器透明底色：首帧不闪白（launcher 现状）。
    ///
    /// 透明窗首次 show 时 WebView2 合成器的首帧可能还没提交到窗口表面，DWM
    /// 会露出重定向位图的未初始化白色（上游 tauri#5170）；建窗期
    /// `background_color(0,0,0,0)` 与握手后再 show 都管不到这一层——只有让
    /// 那张位图根本不存在才能根治（tauri 2.12 `no_redirection_bitmap`）。
    /// 该 builder 方法还会顺带给**窗口层**设背景刷（Tao 的 WM_ERASEBKGND 用
    /// RGB 实心填充、忽略 alpha），所以建窗后再把 webview 底色补一次。
    TransparentNoRedirection,
}

/// 建窗几何：builder 期的逻辑值 + 建窗后的物理补位。
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct SatelliteGeometry {
    /// builder 期逻辑尺寸（DIP）。
    dips: Option<(f64, f64)>,
    /// builder 期逻辑落点；`None` = 不调用 `position()`（交给系统默认）。
    origin: Option<(f64, f64)>,
    /// 建窗后的物理落位；`None` = 站点自行落位（如 taskbar-net 的贴靠线程）。
    physical: Option<PhysicalPlacement>,
}

impl SatelliteGeometry {
    /// 铺满目标显示器：builder 逻辑尺寸 = 物理 / scale（中立），落点给 (0,0)，
    /// 建窗后用物理矩形精确落位。launcher / snip。
    pub(crate) fn monitor_fill(rect: PhysicalRect, scale: f64) -> Self {
        let scale = if scale.is_finite() && scale >= 1.0 {
            scale
        } else {
            1.0
        };
        Self {
            dips: Some((rect.w as f64 / scale, rect.h as f64 / scale)),
            origin: Some((0.0, 0.0)),
            physical: Some(PhysicalPlacement::Rect(rect)),
        }
    }

    /// 固定逻辑尺寸的窗：`origin` 是 builder 期逻辑落点，`physical` 是建窗后的
    /// 物理修正（面板类站点全部走这条）。
    pub(crate) fn panel(
        dips: (f64, f64),
        origin: Option<(f64, f64)>,
        physical: Option<PhysicalPlacement>,
    ) -> Self {
        Self {
            dips: Some(dips),
            origin,
            physical,
        }
    }
}

/// 建窗期的焦点策略。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SatelliteActivation {
    /// 不额外干预（tao 默认 focused(true)；窗口 `visible(false)` 且随即由前端
    /// 握手 show，snip / super-panel / quick-note 现状）。
    OnBuild,
    /// 建窗期不激活：键盘焦点留给首帧就绪握手，避免隐藏窗先夺焦
    /// （launcher 由 `launcher_ready`、taskbar-net 由贴靠线程 show）。
    Deferred,
}

/// 首帧兜底：配方建完不显，前端就绪后自行 show。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SatelliteFallback {
    /// 通用兜底（[`crate::windows::spawn_show_fallback`]）：到点仍不可见就强显。
    /// snip / quick-note 现状。
    Generic(u64),
    /// 站点自带兜底（就绪即失效 / 贴靠线程驱动 / 代际闸门），配方不代劳。
    /// launcher / super-panel / taskbar-net 现状。
    SiteManaged,
}

/// 可见性与焦点时序。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct SatelliteReveal {
    pub activation: SatelliteActivation,
    pub fallback: SatelliteFallback,
}

/// 一扇卫星窗的创建配方。
pub(crate) struct SatelliteSpec<'a> {
    /// 窗口 label。capability 与命令闸门都按 label 定位，改动等于改权限面
    /// （见模块注释的归属表）。
    pub label: &'a str,
    pub title: &'a str,
    pub url: WebviewUrl,
    pub shell: SatelliteShell,
    pub paint: SatellitePaint,
    pub geometry: SatelliteGeometry,
    pub reveal: SatelliteReveal,
}

/// 按配方建窗：harden → 外壳/背景/几何 → `visible(false)` → 物理落位 →
/// 防捕获 → 首帧兜底。返回的窗口仍不可见，显示时机由 `reveal` 与前端握手决定。
pub(crate) fn build_satellite_window(
    app: &tauri::AppHandle,
    spec: &SatelliteSpec<'_>,
) -> Result<tauri::WebviewWindow, tauri::Error> {
    let flags = spec.shell.flags();
    let mut builder = WebviewWindowBuilder::new(app, spec.label, spec.url.clone())
        .title(spec.title)
        // 卫星窗 label 全在 trusted_window 名单里：导航守卫必须在这里就挂上。
        .harden()
        .decorations(flags.decorations)
        .always_on_top(flags.always_on_top)
        .skip_taskbar(flags.skip_taskbar)
        .resizable(flags.resizable);
    if let Some(maximizable) = flags.maximizable {
        builder = builder.maximizable(maximizable);
    }
    if let Some(minimizable) = flags.minimizable {
        builder = builder.minimizable(minimizable);
    }
    builder = match spec.paint {
        SatellitePaint::Opaque { shadow } => builder.shadow(shadow),
        SatellitePaint::Transparent => builder.transparent(true).shadow(false),
        SatellitePaint::TransparentNoRedirection => builder
            .transparent(true)
            .no_redirection_bitmap(true)
            .background_color(tauri::window::Color(0, 0, 0, 0))
            .shadow(false),
    };
    if let Some((w, h)) = spec.geometry.dips {
        builder = builder.inner_size(w, h);
    }
    if let Some((x, y)) = spec.geometry.origin {
        builder = builder.position(x, y);
    }
    if spec.reveal.activation == SatelliteActivation::Deferred {
        builder = builder.focused(false);
    }
    // 不变量：卫星窗一律隐藏建窗，绝不以未落位 / 未绘制的几何可见。
    let win = builder.visible(false).build()?;
    if matches!(spec.paint, SatellitePaint::TransparentNoRedirection) {
        // 建窗期的 background_color 顺带给窗口层设了背景刷；窗口层清理由
        // 各站点在自己 show 之前做（`Window::set_background_color(None)`），
        // 这里只补一次 webview 层的不透明底（幂等保险）。
        if let Err(e) = win
            .as_ref()
            .set_background_color(Some(tauri::window::Color(0, 0, 0, 0)))
        {
            log::warn!("{}: set webview background failed: {e}", spec.label);
        }
    }
    if let Some(placement) = spec.geometry.physical {
        placement.apply(&win);
    }
    // [ANTICAPTURE]：开关开启时出生即带防截屏属性（affinity 随 HWND 存续，
    // 几何重放 / show 不影响，无需在复用路径重复应用）。
    crate::anticapture::apply_if_enabled(&win);
    if let SatelliteFallback::Generic(ms) = spec.reveal.fallback {
        crate::windows::spawn_show_fallback(app, spec.label, ms);
    }
    Ok(win)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 外壳开关表逐位对齐迁移前的五条 builder 链：
    /// - `Overlay` = launcher / snip / super-panel（`resizable/maximizable/
    ///   minimizable` 三位全关）；
    /// - `OverlayKeepingMinMax` = quick-note（只关 resizable）；
    /// - `Strip` = taskbar-net（只关 resizable + maximizable）。
    #[test]
    fn shell_flags_match_pre_refactor_builders() {
        assert_eq!(
            SatelliteShell::Overlay.flags(),
            ShellFlags {
                decorations: false,
                always_on_top: true,
                skip_taskbar: true,
                resizable: false,
                maximizable: Some(false),
                minimizable: Some(false),
            }
        );
        assert_eq!(
            SatelliteShell::OverlayKeepingMinMax.flags(),
            ShellFlags {
                decorations: false,
                always_on_top: true,
                skip_taskbar: true,
                resizable: false,
                maximizable: None,
                minimizable: None,
            }
        );
        assert_eq!(
            SatelliteShell::Strip.flags(),
            ShellFlags {
                decorations: false,
                always_on_top: true,
                skip_taskbar: true,
                resizable: false,
                maximizable: Some(false),
                minimizable: None,
            }
        );
        // 三种外壳都属于「覆盖层」：无边框 + 置顶 + 不入任务栏，无一例外。
        for shell in [
            SatelliteShell::Overlay,
            SatelliteShell::OverlayKeepingMinMax,
            SatelliteShell::Strip,
        ] {
            let f = shell.flags();
            assert!(!f.decorations, "卫星窗必须无边框");
            assert!(f.always_on_top, "卫星窗必须置顶");
            assert!(f.skip_taskbar, "卫星窗不进任务栏");
            assert!(!f.resizable, "卫星窗不可缩放");
        }
    }

    /// 铺满显示器：builder 逻辑尺寸 = 物理 / 目标屏 scale，物理落位原样保留。
    /// 混合 DPI 下副屏（150%）与 100% 主屏必须各自算对（Q-7 的错乘根因）。
    #[test]
    fn monitor_fill_divides_by_target_scale_and_keeps_physical() {
        let primary = PhysicalRect::new(0, 0, 1920, 1080);
        let g = SatelliteGeometry::monitor_fill(primary, 1.0);
        assert_eq!(g.dips, Some((1920.0, 1080.0)));
        assert_eq!(g.origin, Some((0.0, 0.0)));
        assert_eq!(g.physical, Some(PhysicalPlacement::Rect(primary)));

        let secondary = PhysicalRect::new(1920, 0, 2560, 1440);
        let g = SatelliteGeometry::monitor_fill(secondary, 1.5);
        assert_eq!(g.dips, Some((2560.0 / 1.5, 1440.0 / 1.5)));
        // 物理落位不受 scale 影响：它就是要落回原矩形。
        assert_eq!(g.physical, Some(PhysicalPlacement::Rect(secondary)));
    }

    /// 退化 scale（0 / NaN / <1）不能被拿来当除数；钳到 1.0 后窗口尺寸仍为正。
    #[test]
    fn monitor_fill_clamps_bad_scale() {
        let rect = PhysicalRect::new(-1920, -200, 1920, 1080);
        for bad in [0.0, f64::NAN, f64::INFINITY, 0.5] {
            let g = SatelliteGeometry::monitor_fill(rect, bad);
            let (w, h) = g.dips.expect("monitor_fill 必给逻辑尺寸");
            assert!(w.is_finite() && w > 0.0, "scale={bad} 逻辑宽 {w}");
            assert!(h.is_finite() && h > 0.0, "scale={bad} 逻辑高 {h}");
            assert_eq!(g.physical, Some(PhysicalPlacement::Rect(rect)));
        }
    }

    /// 固定尺寸面板：逻辑尺寸/落点原样交给 builder，物理补位可为 None
    /// （taskbar-net 由贴靠线程落位）或只落位置（super-panel 无显示器退化路径）。
    #[test]
    fn panel_geometry_passes_builder_args_through() {
        let g = SatelliteGeometry::panel((320.0, 380.0), None, None);
        assert_eq!(g.dips, Some((320.0, 380.0)));
        assert_eq!(g.origin, None);
        assert_eq!(g.physical, None);

        let g = SatelliteGeometry::panel(
            (380.0, 230.0),
            Some((240.0, 240.0)),
            Some(PhysicalPlacement::Position(12, 34)),
        );
        assert_eq!(g.dips, Some((380.0, 230.0)));
        assert_eq!(g.origin, Some((240.0, 240.0)));
        assert_eq!(g.physical, Some(PhysicalPlacement::Position(12, 34)));
    }

    /// capability 归属：每扇卫星窗有且只有一个权限包。
    ///
    /// Tauri 2 的 ACL 按 label 匹配 `capabilities/*.json` 的 `windows` 数组，
    /// 配方本身设不了它；label 打错字或搬家会静默降级成「无权限」（窗口起不来）
    /// 或「多包叠加」（权限面变宽），这里把归属钉死在测试里。
    #[test]
    fn every_satellite_label_has_one_capability_bundle() {
        use std::collections::BTreeMap;

        const BUNDLES: [(&str, &str); 5] = [
            ("default", include_str!("../capabilities/default.json")),
            (
                "satellite-min",
                include_str!("../capabilities/satellite-min.json"),
            ),
            (
                "quick-note",
                include_str!("../capabilities/quick-note.json"),
            ),
            ("snip", include_str!("../capabilities/snip.json")),
            (
                "web-preview",
                include_str!("../capabilities/web-preview.json"),
            ),
        ];
        let mut owner: BTreeMap<String, String> = BTreeMap::new();
        for (name, raw) in BUNDLES {
            let v: serde_json::Value =
                serde_json::from_str(raw).expect("capability JSON 必须能被解析");
            assert_eq!(
                v["identifier"].as_str(),
                Some(name),
                "{name} 的 identifier 不匹配"
            );
            for w in v["windows"].as_array().expect("windows 必须是数组") {
                let label = w.as_str().expect("windows 元素必须是字符串");
                assert!(
                    owner.insert(label.to_string(), name.to_string()).is_none(),
                    "label {label} 被多个 capability 包覆盖"
                );
            }
        }
        // 配方负责 / 明确保留的卫星窗 label → 权限包（无包 = 窗口建出来没有
        // core:event / core:window 面，前端首帧起不来）。
        for (label, bundle) in [
            ("launcher", "satellite-min"),
            ("snip", "snip"),
            ("super-panel", "satellite-min"),
            ("taskbar-net", "satellite-min"),
            ("quick-note", "quick-note"),
            ("fullscreen", "satellite-min"),
            ("web-preview", "web-preview"),
        ] {
            assert_eq!(
                owner.get(label).map(String::as_str),
                Some(bundle),
                "{label} 的 capability 归属漂移"
            );
        }
    }
}
