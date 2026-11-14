//! presence：用户在场状态统一感知（§4.6，输入空闲感知统一收敛）。
//!
//! 单条 1s 轮询线程合并三类信号：
//!  - 前台全屏检测（原 game.rs 独立线程，全屏游戏/演示接管屏幕）；
//!  - 前台最大化检测（P-占用②：单屏最大化 = 桌面层被完全遮挡）；
//!  - 输入空闲检测（`GetLastInputInfo`，无键鼠输入的持续秒数）。
//!
//! 输出三态 `PresenceState`：`Fullscreen`（优先级最高，含手柄游戏这类
//! 键鼠无输入的场景）> `Idle`（空闲 ≥ [`IDLE_SECS_SAMPLING_PAUSE`]，供降载
//! ）> `Active`。
//!
//! 事件面：
//!  - `presence:state`：状态或 `covered` 翻转时发出 [`PresenceSnapshot`]；
//!    停留在 Idle 期间每 30s 补发一次（idle_secs 持续增长，前端可按自己的
//!    阈值决策且天然自愈——错过一次事件下一拍会重估）。Active/Fullscreen
//!    稳态不重发（covered 稳态同样不重发）。
//!  - `focus:game-paused-entered/exited`：原 game.rs 兼容事件原样保留
//!    （GlobalGamePause / CountdownWidget / WidgetCanvas 既有消费者）。
//!
//! 降载钩子（Rust 侧直接生效，不经前端）：空闲越过阈值时暂停 sys:stats
//! 采样线程与音频频谱采集，恢复输入后续采；与 §4.1 前端可见性门控互补
//! （可见性管"窗口隐藏"，presence 管"窗口可见但人不在"——锁屏/挂机）。
//!
//! P-占用② covered（被遮挡）：前台全屏，或单屏环境的前台最大化，都意味着
//! 桌面小组件层被 100% 盖住——WebView2 不感知窗口遮挡，玻璃模糊与装饰动画
//! 仍会全速合成（实测被最大化窗口盖住时 GPU 进程烧整核）。快照携带
//! `covered=true` 让前端走与空闲装饰降级同款的 fx-off / 降玻璃 / 时钟降频
//! 路径。进入 covered 需连续 [`COVERED_STABLE_TICKS`] 拍稳定（Alt-Tab /
//! Win+D 造成的秒级 Desktop↔Maximized 抖动不触发降级来回翻），退出即时。
//! 多屏只认全屏（另一块屏的桌面层仍可见）；最大化判定用 IsZoomed 管理
//! 态而非几何推断（自动隐藏任务栏的最大化窗 rect 可能够到整屏）。

use serde::Serialize;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

/// 触发 Idle 态与采样降载的无输入秒数。用户可感知的番茄钟打断阈值
/// 由前端设置（默认 5 分钟，且默认关闭）——本阈值只管"没人看也要停采"。
const IDLE_SECS_SAMPLING_PAUSE: u64 = 180;
/// Idle 稳态下补发 `presence:state` 的间隔（秒）。
const IDLE_REEMIT_SECS: u64 = 30;
/// 工作集修剪的首个触发点（秒）：确认人真离开了才动（比停采样更保守，
/// 修剪后回来交互要付一次软缺页换入）。
const IDLE_SECS_MEM_TRIM: u64 = 600;
/// 长挂机期间的重复修剪间隔（秒）。
const MEM_TRIM_INTERVAL_SECS: u64 = 600;
/// 进入 covered 需要的连续稳定拍数（1s/拍）：压过 Desktop↔Maximized 的
/// 秒级抖动，避免降级/恢复来回翻。
const COVERED_STABLE_TICKS: u32 = 3;

/// 三态在场状态。
#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PresenceState {
    Active,
    Idle,
    Fullscreen,
}

/// 最近一拍 presence 状态（0=Active 1=Idle 2=Fullscreen），供
/// `get_presence_state` 拉取（番茄钟 wait-activity 推进门在事件之外
/// 也需要「此刻是否在场」的一次性判定）。
static LAST_PRESENCE: std::sync::atomic::AtomicU8 = std::sync::atomic::AtomicU8::new(0);
/// 最近一拍 covered（P-占用②），供 `get_presence_state` 拉取。
static LAST_COVERED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// R1-02：最近一拍「**哪些屏**被遮挡」的槽位位图（bit N = widget 槽位 N）。
///
/// covered 此前是全局布尔：任一块屏全屏即置位，前端把它套在所有 widget 窗上
/// ——多屏时未被遮挡那块的挂件时钟/动画/命中采集跟着一起停。这里补上屏身份：
/// 位图由 `covered_slot_mask`（纯函数）按前台窗口 rect 与各屏的**相交**算出
/// （P3：跨屏全屏窗盖住几块屏就标几块），随 `presence:state` 以
/// `covered_slots` 下发；空位图 = 身份未知，消费侧沿用全局 `covered`（旧行为，
/// 宁停不错停）。
static LAST_COVERED_SLOTS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// 遮挡屏位图的槽位上限（u64 位宽；现实拓扑远小于此数）。
pub(crate) const MAX_COVERED_SLOTS: usize = 64;

/// 屏幕物理矩形：(x, y, w, h)。
type ScreenRect = (i32, i32, u32, u32);

/// 当前桌面层是否被完全遮挡（最近一拍）。
pub(crate) fn covered_now() -> bool {
    LAST_COVERED.load(std::sync::atomic::Ordering::Relaxed)
}

/// 两个物理矩形是否**相交**（i64 防溢出；空矩形宽/高为 0 时恒不相交）。
///
/// P3：取代旧的 `rect_contains` 包含判定——遮挡来源此前是「前台窗口**所在**
/// 显示器」的 rcMonitor（`MonitorFromWindow` 只回一块），跨屏全屏窗（拼接
/// 模式游戏 / 横跨两屏的展示）只标记一块屏，另一块被盖住的屏上桌面层动画/
/// 命中采集照旧全速跑。改为拿前台**窗口** rect 与各屏相交：盖住几块标几块。
fn rect_intersects(a: ScreenRect, b: ScreenRect) -> bool {
    let (ax, ay, aw, ah) = a;
    let (bx, by, bw, bh) = b;
    // 空矩形（最小化/FFI 异常值给出 0 宽高）不覆盖任何区域，恒不相交；
    // 没有这条前置判定，半开区间不等式会把 [100,100) 这类空区间误判为相交。
    if aw == 0 || ah == 0 || bw == 0 || bh == 0 {
        return false;
    }
    let (ax, ay, aw, ah) = (ax as i64, ay as i64, aw as i64, ah as i64);
    let (bx, by, bw, bh) = (bx as i64, by as i64, bw as i64, bh as i64);
    ax < bx + bw && bx < ax + aw && ay < by + bh && by < ay + ah
}

/// R1-02 的纯判定（单测覆盖）：给定遮挡来源，算出**被遮挡的槽位位图**。
///
/// 口径：
///  - 没有任何遮挡来源 → 0（全局 covered 同样为 false）；
///  - 单屏（含单屏最大化 / 自身全屏展示窗）：唯一的屏被盖住 = 全部槽位；
///  - 多屏：只有前台全屏能构成遮挡，遮挡的是**与前台窗口 rect 相交的每一块
///    屏**（P3：跨屏全屏窗盖住几块标几块；`fg_window` 未命中任何槽位时退回
///    全部槽位 = 旧全局口径，宁停不错停）；
///  - `fg_window` 未知（FFI 失败）→ 全部槽位（保守，与旧行为一致）。
fn covered_slot_mask(
    fullscreen: bool,
    fg_maximized: bool,
    self_cover: bool,
    fg_window: Option<ScreenRect>,
    screens: &[(usize, ScreenRect)],
    monitor_count: i32,
) -> u64 {
    let all = screens
        .iter()
        .fold(0u64, |acc, (slot, _)| acc | slot_bit(*slot));
    let covered_any = fullscreen || self_cover || (fg_maximized && monitor_count <= 1);
    if !covered_any {
        return 0;
    }
    // 单屏：唯一的屏就是被遮挡的屏（最大化/自身全屏展示窗都只在单屏成立）。
    if monitor_count <= 1 {
        return all;
    }
    let Some(fg) = fg_window else {
        // 拿不到前台窗口 rect：退回全局口径。
        return all;
    };
    let hit = screens
        .iter()
        .filter(|(_, rect)| rect_intersects(fg, *rect))
        .fold(0u64, |acc, (slot, _)| acc | slot_bit(*slot));
    if hit == 0 {
        // 前台窗口不在槽位表的任何屏上（映射未落库 / 刚插拔）：同样退回全局。
        return all;
    }
    hit
}

/// 前台**窗口**的 rect（GetWindowRect，物理像素）。P3：此前取前台窗口所在
/// 显示器的 rcMonitor——跨屏全屏窗只有一块「所在」屏，被盖住的其余屏标不上
/// covered。改用窗口 rect 与屏表求相交（见 [`rect_intersects`]）。
#[cfg(windows)]
fn foreground_window_rect() -> Option<ScreenRect> {
    use windows::Win32::Foundation::RECT;
    use windows::Win32::UI::WindowsAndMessaging::GetWindowRect;
    // SAFETY: 前台句柄只读查询；RECT 为输出参数。
    unsafe {
        /* §3.12：前台 HWND 统一走 win_probe（含空句柄归一）。 */
        let hwnd = crate::win_probe::foreground_hwnd()?;
        let mut r = RECT::default();
        if GetWindowRect(hwnd, &mut r).is_err() {
            return None;
        }
        Some((
            r.left,
            r.top,
            (r.right - r.left).max(0) as u32,
            (r.bottom - r.top).max(0) as u32,
        ))
    }
}

#[cfg(not(windows))]
fn foreground_window_rect() -> Option<ScreenRect> {
    None
}

/// P3 纯判定（单测覆盖）：槽位表缓存与本轮枚举的屏矩形集合是否一致——
/// **顺序无关**的多重集比较（排序后逐位比对）。
///
/// 此前是槽位序 cache 与枚举序 rects 的逐位比较：`resolve_monitor_slots` 按
/// 槽位出表、`available_monitors` 按系统枚举序出表，两个顺序在插拔/重排后
/// 常常不同——集合明明没变，逐位比较却判「变了」，于是每秒重读一次槽位
/// 映射 SQLite 表（`refresh_slot_table` 的懒刷新彻底失效）。
fn same_topology(cache: &[(usize, ScreenRect)], rects: &[ScreenRect]) -> bool {
    if cache.len() != rects.len() {
        return false;
    }
    let mut cached: Vec<ScreenRect> = cache.iter().map(|(_, r)| *r).collect();
    let mut enumerated = rects.to_vec();
    cached.sort_unstable();
    enumerated.sort_unstable();
    cached == enumerated
}

/// 槽位 → 屏矩形表（懒刷新）：只有显示器矩形集合变化时才重新解析
/// `resolve_monitor_slots`（它要读一次槽位映射表）。变化判定走
/// [`same_topology`]（顺序无关，见其注释）。
fn refresh_slot_table(app: &tauri::AppHandle, cache: &mut Vec<(usize, ScreenRect)>) {
    // 只枚举一次：矩形快照与槽位解析必须是同一份拓扑。
    let monitors = app.available_monitors().unwrap_or_default();
    let rects: Vec<ScreenRect> = monitors
        .iter()
        .map(|m| {
            let p = m.position();
            let s = m.size();
            (p.x, p.y, s.width, s.height)
        })
        .collect();
    if same_topology(cache, &rects) {
        return;
    }
    *cache = crate::monitor::resolve_monitor_slots(app, &monitors)
        .into_iter()
        .map(|(slot, m)| {
            let p = m.position();
            let s = m.size();
            (slot, (p.x, p.y, s.width, s.height))
        })
        .collect();
}

/// R1-02：最近一拍被遮挡的槽位（升序）。
pub(crate) fn covered_slots_now() -> Vec<u32> {
    mask_to_slots(LAST_COVERED_SLOTS.load(std::sync::atomic::Ordering::Relaxed))
}

/// 最近一拍被遮挡的槽位**位图**（无分配）。
///
/// 钩子热路径（每条鼠标事件）用：`Vec` 版本每次分配；位图只做一次原子
/// load + 位测试，供 `widget.rs::apply_event` 跳过被全屏应用盖住的 screen。
pub(crate) fn covered_slot_mask_now() -> u64 {
    LAST_COVERED_SLOTS.load(std::sync::atomic::Ordering::Relaxed)
}

fn slot_bit(slot: usize) -> u64 {
    if slot < MAX_COVERED_SLOTS {
        1u64 << slot
    } else {
        0
    }
}

fn mask_to_slots(mask: u64) -> Vec<u32> {
    (0..MAX_COVERED_SLOTS)
        .filter(|s| mask & (1u64 << s) != 0)
        .map(|s| s as u32)
        .collect()
}

/// 钩子可整段卸载的严格遮挡：**单屏**且已被完全盖住。
///
/// 多屏全屏只盖住其中一块屏，另一块屏的小组件仍可见、仍需要点击穿透；
/// 钩子是全局的，停掉就会吞掉另一块屏的点击。多屏场景保守保留钩子，
/// 只靠 `apply_event` 的 hidden 早退降载。
///
/// R1-02：等价口径是「本拍被遮挡的槽位覆盖了全部槽位」（`covered_slots`
/// 位图 == 全部槽位）。这里仍用屏数判定——钩子是**全局**资源，只有单屏时
/// 「全屏」才等于「整个虚拟桌面被盖住」；`covered_slots` 是给逐屏消费侧
/// （前端动画/节拍/命中采集）用的屏身份。
pub(crate) fn input_fully_covered() -> bool {
    covered_now() && monitor_count() == 1
}

/// covered 的纯判定（去抖计数在轮询循环里做）：前台全屏恒遮挡；前台
/// 最大化仅在单屏时等价于全遮挡——多屏另一块屏的桌面层仍可见，不能降。
fn raw_covered(fullscreen: bool, fg_maximized: bool, monitor_count: i32) -> bool {
    fullscreen || (fg_maximized && monitor_count <= 1)
}

/// 自身全屏展示窗：打开态由 windows.rs 独立记账（不依赖前台焦点——系统
/// 模态对话框会把前台锁走，但展示窗仍盖住桌面）；只盖住单屏时才算遮挡。
fn self_fullscreen_covered(display_open: bool, monitor_count: i32) -> bool {
    display_open && monitor_count == 1
}

/// 显示器数量（SM_CMONITORS）。1s 一拍的廉价查询，不必缓存。
#[cfg(windows)]
fn monitor_count() -> i32 {
    use windows::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CMONITORS};
    // SAFETY: 简单查询。
    unsafe { GetSystemMetrics(SM_CMONITORS) }
}

#[cfg(not(windows))]
fn monitor_count() -> i32 {
    1
}

fn presence_rank(state: PresenceState) -> u8 {
    match state {
        PresenceState::Active => 0,
        PresenceState::Idle => 1,
        PresenceState::Fullscreen => 2,
    }
}

/// Tauri command: 拉取当前在场状态快照（与 `presence:state` 事件载荷同构；
/// process_name/window_title 恒空——该命令只回答「人在不在」，不做隐私枚举）。
/// F1/P3 补窗口闸门：调用方 app-store 的番茄钟逻辑跑在 widget-* / settings
/// （失败有 catch，闸门不破坏功能）；idle 秒数/遮挡态对低信任窗（web-preview
/// 远程页）属可被滥用的在场探针。
#[tauri::command]
pub fn get_presence_state(window: tauri::Window) -> Result<PresenceSnapshot, String> {
    crate::require_trusted(&window)?;
    let state = match LAST_PRESENCE.load(std::sync::atomic::Ordering::Relaxed) {
        1 => PresenceState::Idle,
        2 => PresenceState::Fullscreen,
        _ => PresenceState::Active,
    };
    let idle = idle_secs();
    let fullscreen = state == PresenceState::Fullscreen;
    Ok(PresenceSnapshot {
        state,
        idle_secs: idle,
        fullscreen,
        covered: LAST_COVERED.load(std::sync::atomic::Ordering::Relaxed),
        covered_slots: covered_slots_now(),
        process_name: String::new(),
        window_title: String::new(),
    })
}

/// `presence:state` 载荷。
#[derive(Clone, Debug, Serialize)]
pub struct PresenceSnapshot {
    pub state: PresenceState,
    /// 距最近一次键鼠输入的秒数（全屏手柄游戏下会持续增长，属预期）。
    pub idle_secs: u64,
    /// 前台窗口是否全屏（即接管屏幕）。
    pub fullscreen: bool,
    /// 桌面层是否被完全遮挡（P-占用②）：前台全屏，或单屏下的前台最大化
    /// （连续 3 拍稳定后置位，退出即时）。前端据此走空闲装饰降级同款路径。
    pub covered: bool,
    /// R1-02：被遮挡的 widget 槽位（升序；空 = 身份未知）。
    ///
    /// 多屏时 `covered` 只看「有没有全屏」，并不回答「哪块屏被盖住」。消费侧
    /// 应按本字段判定：窗口 label 为 `widget-<slot>` 时，只有 `covered` 且
    /// `covered_slots` 含本槽位才停拍/停采集；`covered_slots` 为空表示身份
    /// 未知（无槽位映射 / FFI 失败），此时沿用全局 `covered`（旧行为）。
    pub covered_slots: Vec<u32>,
    /// 前台进程名（如 game.exe）；取不到为空串。
    pub process_name: String,
    /// 前台窗口标题；取不到为空串。
    pub window_title: String,
}

/// 距最近一次键鼠/其它输入事件的秒数（`GetLastInputInfo`）。
/// 两个计数都是开机毫秒（u32，约 49 天回绕一次），用 wrapping_sub 天然回绕安全。
#[cfg(windows)]
fn idle_secs() -> u64 {
    use windows::Win32::System::SystemInformation::GetTickCount;
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
    let mut info = LASTINPUTINFO {
        cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32,
        dwTime: 0,
    };
    // SAFETY: 传入合法输出缓冲。
    if !unsafe { GetLastInputInfo(&mut info) }.as_bool() {
        return 0;
    }
    // SAFETY: 简单查询。
    let now = unsafe { GetTickCount() };
    now.wrapping_sub(info.dwTime) as u64 / 1000
}

#[cfg(not(windows))]
fn idle_secs() -> u64 {
    0
}

/// 启动 presence 感知线程（替代 game.rs 的独立全屏 watcher）。
pub fn start_presence_watcher(handle: AppHandle) {
    std::thread::spawn(move || {
        let mut last_state = PresenceState::Active;
        let mut last_fullscreen = false;
        let mut sampling_paused = false;
        let mut idle_reemit_left = IDLE_REEMIT_SECS;
        // 上次修剪时的 idle 秒数（None = 本轮空闲还没修过）。
        let mut last_trim_at: Option<u64> = None;
        // covered 去抖（P-占用②）：连续遮挡拍数与上次发事件的 covered 值。
        let mut covered_stable: u32 = 0;
        let mut last_covered = false;
        // R1-02：上次发事件的遮挡屏位图 + 槽位→屏矩形表（懒刷新）。
        let mut last_covered_mask: u64 = 0;
        let mut slot_table: Vec<(usize, ScreenRect)> = Vec::new();
        loop {
            std::thread::sleep(Duration::from_secs(1));
            // foreground_app / idle_secs 内部是 unsafe FFI；一次 panic 不应杀死
            // 整个感知线程（与原 game watcher 同策略：逐拍兜住，按缺数据处理）。
            let fg =
                std::panic::catch_unwind(std::panic::AssertUnwindSafe(crate::game::foreground_app))
                    .unwrap_or_else(|p| {
                        log::error!("presence watcher foreground panic: {}", panic_msg(&p));
                        None
                    });
            let idle = std::panic::catch_unwind(idle_secs).unwrap_or_else(|p| {
                log::error!("presence watcher idle probe panic: {}", panic_msg(&p));
                0
            });
            // RW-01：全屏口径与 diagnostics 命令同源（game::foreground_app）——
            // 几何比较用窗口**所在**显示器的 rcMonitor（多屏不同分辨率不再双向
            // 误判），presence 只消费结论，不再自己推主屏尺寸。
            let fullscreen = fg.as_ref().map(|f| f.is_fullscreen).unwrap_or(false);
            let fg_maximized = fg.as_ref().map(|f| f.is_maximized).unwrap_or(false);
            let state = if fullscreen {
                PresenceState::Fullscreen
            } else if idle >= IDLE_SECS_SAMPLING_PAUSE {
                PresenceState::Idle
            } else {
                PresenceState::Active
            };
            // 每拍记录最新状态：get_presence_state 拉取时无需跨线程通道。
            LAST_PRESENCE.store(presence_rank(state), std::sync::atomic::Ordering::Relaxed);

            // covered（P-占用②）：进入需连续稳定，退出即时；翻转时发事件。
            // 自身全屏展示窗（大字钟/番茄钟）虽然被 game 判定豁免，但从资源
            // 角度同样盖住桌面层——并入 covered，单屏才降载。
            let monitors = monitor_count();
            let self_cover =
                self_fullscreen_covered(crate::windows::fullscreen_display_open(), monitors);
            let want_covered = raw_covered(fullscreen, fg_maximized, monitors) || self_cover;
            if want_covered {
                covered_stable = covered_stable.saturating_add(1);
            } else {
                covered_stable = 0;
            }
            let covered = covered_stable >= COVERED_STABLE_TICKS;
            LAST_COVERED.store(covered, std::sync::atomic::Ordering::Relaxed);

            /* R1-02：补上「哪块屏被盖住」。只在真有可能遮挡时才算（每拍至多
            一次前台窗口 rect 查询 + 拓扑没变就不读库）：多屏下前台全屏只盖住
            与窗口 rect 相交的那些屏（P3：跨屏全屏窗盖住几块标几块），未被遮挡
            的屏必须继续走动画/命中采集。去抖与 covered 同拍——`covered` 未置位
            时位图恒 0，消费侧两者都看。 */
            let covered_mask = if covered {
                refresh_slot_table(&handle, &mut slot_table);
                let fg_window = if fullscreen {
                    foreground_window_rect()
                } else {
                    None
                };
                covered_slot_mask(
                    fullscreen,
                    fg_maximized,
                    self_cover,
                    fg_window,
                    &slot_table,
                    monitors,
                )
            } else {
                0
            };
            LAST_COVERED_SLOTS.store(covered_mask, std::sync::atomic::Ordering::Relaxed);

            // 兼容事件：全屏进入/退出（原 game.rs 消费者不动）。
            // 判定口径见 game::classify_fullscreen：桌面壳 / 自身窗口 / 最大化
            // 都已排除，走到这里的才是真的全屏应用。
            if fullscreen != last_fullscreen {
                last_fullscreen = fullscreen;
                if fullscreen {
                    // 记一笔前台身份：现场排查「明明没在游戏」时全靠这条对照。
                    log::info!(
                        "presence: fullscreen enter ({} / {})",
                        fg.as_ref()
                            .map(|f| f.process_name.as_str())
                            .unwrap_or_default(),
                        fg.as_ref()
                            .map(|f| f.window_title.as_str())
                            .unwrap_or_default()
                    );
                    let _ = handle.emit("focus:game-paused-entered", fg.clone());
                } else {
                    let _ = handle.emit("focus:game-paused-exited", ());
                }
            }

            // 降载钩子：空闲越线暂停 sys:stats / 音频采样；恢复输入立即续采。
            // 全屏不降载（人在用，只是被接管）。
            let want_pause = idle >= IDLE_SECS_SAMPLING_PAUSE && !fullscreen;
            if want_pause != sampling_paused {
                sampling_paused = want_pause;
                if let Some(bc) = handle.try_state::<crate::system::StatsBroadcaster>() {
                    bc.set_paused(want_pause);
                }
                crate::audio::set_spectrum_paused(want_pause);
                log::info!(
                    "presence: {} sampling (idle={idle}s)",
                    if want_pause { "pause" } else { "resume" }
                );
            }

            // 内存钩子（mem_trim.rs）：空闲 ≥10 分钟修剪本进程树 WebView2 的
            // 工作集（任务管理器数字的主要来源），长挂机期间周期性再修。
            // 恢复输入后 `last_trim_at` 复位；换回页由软缺页按需完成，无恢复
            // 动作。修剪枚举/FFI 出错只影响这一拍（函数内部已兜日志）。
            if want_pause {
                let due = match last_trim_at {
                    None => idle >= IDLE_SECS_MEM_TRIM,
                    Some(t) => idle >= t.saturating_add(MEM_TRIM_INTERVAL_SECS),
                };
                if due {
                    last_trim_at = Some(idle);
                    let freed = crate::mem_trim::trim_webview2_working_sets();
                    log::info!("presence: idle working-set trim (~{freed} MB, idle={idle}s)");
                }
            } else {
                last_trim_at = None;
            }

            // 状态或 covered 翻转必发；Idle 稳态每 30s 补发一次（idle_secs 更新）。
            // R1-02：遮挡屏位图变化同样必发（多屏下前台全屏从 A 屏挪到 B 屏时
            // `covered` 一直是 true，只有位图变——漏发会让 A 屏一直停着）。
            let mut should_emit =
                state != last_state || covered != last_covered || covered_mask != last_covered_mask;
            if state == PresenceState::Idle && state == last_state && covered == last_covered {
                idle_reemit_left = idle_reemit_left.saturating_sub(1);
                if idle_reemit_left == 0 {
                    idle_reemit_left = IDLE_REEMIT_SECS;
                    should_emit = true;
                }
            } else {
                idle_reemit_left = IDLE_REEMIT_SECS;
            }
            if should_emit {
                last_state = state;
                last_covered = covered;
                last_covered_mask = covered_mask;
                let _ = handle.emit(
                    "presence:state",
                    PresenceSnapshot {
                        state,
                        idle_secs: idle,
                        fullscreen,
                        covered,
                        covered_slots: mask_to_slots(covered_mask),
                        process_name: fg
                            .as_ref()
                            .map(|f| f.process_name.clone())
                            .unwrap_or_default(),
                        window_title: fg
                            .as_ref()
                            .map(|f| f.window_title.clone())
                            .unwrap_or_default(),
                    },
                );
            }
        }
    });
}

/// 从 catch_unwind 的 payload 里提取可读消息（与 system.rs/game.rs 同款）。
fn panic_msg(p: &Box<dyn std::any::Any + Send>) -> String {
    p.downcast_ref::<&str>()
        .map(|s| s.to_string())
        .or_else(|| p.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "unknown".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 状态优先级是纯函数逻辑的核心：全屏 > 空闲 > 活跃。
    #[test]
    fn state_priority_fullscreen_over_idle() {
        let classify = |fullscreen: bool, idle: u64| {
            if fullscreen {
                PresenceState::Fullscreen
            } else if idle >= IDLE_SECS_SAMPLING_PAUSE {
                PresenceState::Idle
            } else {
                PresenceState::Active
            }
        };
        assert_eq!(classify(false, 0), PresenceState::Active);
        assert_eq!(
            classify(false, IDLE_SECS_SAMPLING_PAUSE - 1),
            PresenceState::Active
        );
        assert_eq!(
            classify(false, IDLE_SECS_SAMPLING_PAUSE),
            PresenceState::Idle
        );
        // 手柄游戏：全屏且键鼠无输入 → Fullscreen（不能被误判为 Idle 而停采/打断）。
        assert_eq!(classify(true, 3600), PresenceState::Fullscreen);
    }

    /// 序列化名（前端按字符串判断）：lowercase 枚举名锁定协议。
    #[test]
    fn snapshot_serializes_lowercase_state() {
        let snap = PresenceSnapshot {
            state: PresenceState::Idle,
            idle_secs: 200,
            fullscreen: false,
            covered: false,
            covered_slots: Vec::new(),
            process_name: String::new(),
            window_title: String::new(),
        };
        let json = serde_json::to_string(&snap).expect("serialize");
        assert!(json.contains("\"state\":\"idle\""), "{json}");
        assert!(json.contains("\"idle_secs\":200"), "{json}");
        assert!(json.contains("\"covered\":false"), "{json}");
        assert!(json.contains("\"covered_slots\":[]"), "{json}");
    }

    /// R1-02 / P3：多屏全屏遮挡**与前台窗口 rect 相交的每一块屏**，验证
    /// 「未被遮挡屏的动画/命中采集不再跟着停」的核心判定；跨屏全屏窗两块都
    /// 标；单屏/身份未知时退回全局口径。
    #[test]
    fn covered_slots_mark_screens_intersecting_foreground_window() {
        let screens = vec![
            (0usize, (0i32, 0i32, 1920u32, 1080u32)),
            (1usize, (1920, 0, 2560, 1440)),
        ];
        // 全屏游戏跑在副屏（窗口 rect 恰为副屏）：只遮挡槽位 1。
        let mask = covered_slot_mask(true, false, false, Some((1920, 0, 2560, 1440)), &screens, 2);
        assert_eq!(mask_to_slots(mask), vec![1]);
        // 换到主屏全屏：只遮挡槽位 0。
        let mask = covered_slot_mask(true, false, false, Some((0, 0, 1920, 1080)), &screens, 2);
        assert_eq!(mask_to_slots(mask), vec![0]);
        // 跨屏全屏（窗口盖住整个虚拟桌面）：两块都算遮挡。
        let mask = covered_slot_mask(true, false, false, Some((0, 0, 4480, 1440)), &screens, 2);
        assert_eq!(mask_to_slots(mask), vec![0, 1]);
        // P3 核心回归：窗口 rect 横跨两屏但不是「整虚拟桌面」（左侧压过主屏
        // 右缘 120px）——旧的「所在显示器」口径只标一块，相交口径两块都标。
        let mask = covered_slot_mask(true, false, false, Some((1800, 0, 2560, 1440)), &screens, 2);
        assert_eq!(mask_to_slots(mask), vec![0, 1]);
        // 只搭边 1px 也算相交（宁停不错停，与 fail-safe 方向一致）。
        let mask = covered_slot_mask(true, false, false, Some((1919, 0, 2560, 1440)), &screens, 2);
        assert_eq!(mask_to_slots(mask), vec![0, 1]);
        // 完全落在副屏内、不触主屏：只标槽位 1。
        let mask = covered_slot_mask(true, false, false, Some((2000, 100, 800, 600)), &screens, 2);
        assert_eq!(mask_to_slots(mask), vec![1]);
        // 多屏 + 前台只是最大化：不构成遮挡。
        assert_eq!(covered_slot_mask(false, true, false, None, &screens, 2), 0);
        // 多屏 + 前台窗口 rect 取不到：退回全部槽位（旧全局口径，宁停不错停）。
        let mask = covered_slot_mask(true, false, false, None, &screens, 2);
        assert_eq!(mask_to_slots(mask), vec![0, 1]);
        // 前台窗口不与任何槽位屏相交（映射未落库 / 刚插拔）：同样退回全部槽位。
        let mask = covered_slot_mask(
            true,
            false,
            false,
            Some((9000, 9000, 800, 600)),
            &screens,
            2,
        );
        assert_eq!(mask_to_slots(mask), vec![0, 1]);
        // 单屏：最大化 / 自身全屏展示窗都等于整层被盖住（保留原兜底，
        // 不依赖窗口 rect）。
        let single = vec![(0usize, (0i32, 0i32, 1920u32, 1080u32))];
        assert_eq!(
            mask_to_slots(covered_slot_mask(false, true, false, None, &single, 1)),
            vec![0]
        );
        assert_eq!(
            mask_to_slots(covered_slot_mask(false, false, true, None, &single, 1)),
            vec![0]
        );
        // 无遮挡来源：位图为空。
        assert_eq!(covered_slot_mask(false, false, false, None, &screens, 2), 0);
    }

    /// P3：相交判定的边界语义——零尺寸矩形不相交；负坐标屏（主屏左侧/上方）
    /// 同样按 i64 区间比较，不溢出、不误判。
    #[test]
    fn rect_intersection_boundaries() {
        let a = (0, 0, 1920, 1080);
        // 完全分离 / 恰好贴边（右缘 == 左缘，区间半开）不算相交。
        assert!(!rect_intersects(a, (1920, 0, 800, 600)));
        assert!(!rect_intersects(a, (-800, 0, 800, 600)));
        assert!(!rect_intersects(a, (0, 1080, 800, 600)));
        // 1px 搭边即相交。
        assert!(rect_intersects(a, (1919, 0, 800, 600)));
        // 包含（任意方向）与部分重叠。
        assert!(rect_intersects(a, (10, 10, 100, 100)));
        assert!(rect_intersects((10, 10, 100, 100), a));
        assert!(rect_intersects(a, (-500, -500, 1000, 1000)));
        // 零尺寸（最小化/FFI 异常值）恒不相交。
        assert!(!rect_intersects(a, (100, 100, 0, 0)));
        assert!(!rect_intersects((0, 0, 0, 0), a));
        // 负坐标副屏：相交照常成立。
        assert!(rect_intersects(
            (-1920, 0, 1920, 1080),
            (-100, 100, 4000, 900)
        ));
    }

    /// P3：槽位表懒刷新的拓扑比较必须**顺序无关**——槽位序（cache）与系统
    /// 枚举序（rects）不同但集合相同时判「没变」，不再每秒重读槽位映射
    /// SQLite 表；真有增删/改尺寸才重解析。
    #[test]
    fn slot_table_refresh_is_order_insensitive() {
        let a = (0i32, 0i32, 1920u32, 1080u32);
        let b = (1920i32, 0i32, 2560u32, 1440u32);
        // cache 按槽位序（slot1 在前），枚举按系统序（a 在前）：集合相同。
        let cache = vec![(1usize, b), (0usize, a)];
        assert!(same_topology(&cache, &[a, b]), "槽位序≠枚举序：不得重读");
        assert!(same_topology(&cache, &[b, a]), "枚举序翻转同样不得重读");
        // 真变化：拔屏 / 加屏 / 分辨率改动 → 必须重解析。
        assert!(!same_topology(&cache, &[a]));
        assert!(!same_topology(&cache, &[a, (1920, 0, 1920, 1080)]));
        assert!(!same_topology(&[], &[a]));
        assert!(same_topology(&[], &[]), "空表与空枚举一致");
        // 重复 rect 按多重集比较（克隆模式下两个监视器同 rect 的防御口径）。
        assert!(same_topology(&[(0, a), (1, a)], &[a, a]));
        assert!(!same_topology(&[(0, a), (1, b)], &[a, a]));
    }

    /// P0-B：钩子热路径的无分配读取——位图直接反映 LAST_COVERED_SLOTS，
    /// 且与 `covered_slots` 的 Vec 口径同源。
    #[test]
    fn covered_slot_mask_now_reads_bitmap() {
        use std::sync::atomic::Ordering;
        let previous = LAST_COVERED_SLOTS.load(Ordering::Relaxed);
        LAST_COVERED_SLOTS.store(0, Ordering::Relaxed);
        assert_eq!(covered_slot_mask_now(), 0);
        let mask = slot_bit(0) | slot_bit(2);
        LAST_COVERED_SLOTS.store(mask, Ordering::Relaxed);
        assert_eq!(covered_slot_mask_now(), mask);
        assert_eq!(covered_slots_now(), vec![0, 2]);
        LAST_COVERED_SLOTS.store(previous, Ordering::Relaxed);
    }

    /// R1-02：槽位位图与 Vec 的往返（>63 的槽位不进位图，避免未定义移位）。
    #[test]
    fn covered_mask_roundtrip_and_slot_overflow() {
        assert_eq!(mask_to_slots(0), Vec::<u32>::new());
        assert_eq!(mask_to_slots(slot_bit(0) | slot_bit(3)), vec![0, 3]);
        assert_eq!(slot_bit(MAX_COVERED_SLOTS), 0, "超界槽位不进位图");
    }

    /// 自身全屏展示窗：打开且单屏才算遮挡，多屏/关闭都不算。
    #[test]
    fn self_fullscreen_only_counts_when_open_on_single_display() {
        assert!(self_fullscreen_covered(true, 1));
        assert!(!self_fullscreen_covered(true, 2));
        assert!(!self_fullscreen_covered(false, 1));
        assert!(!self_fullscreen_covered(false, 2));
    }

    /// covered 纯判定（P-占用②）：全屏恒遮挡；最大化仅单屏算遮挡。
    #[test]
    fn covered_single_screen_maximized_or_fullscreen() {
        // 全屏在任何屏数下都遮挡（多屏全屏沿用既有 game-pause 全局语义）。
        assert!(raw_covered(true, false, 1));
        assert!(raw_covered(true, false, 3));
        assert!(raw_covered(true, true, 1));
        // 单屏最大化 = 工作区 + 任务栏把桌面层盖满。
        assert!(raw_covered(false, true, 1));
        assert!(raw_covered(false, true, 0)); // 探测失败的保守值同样按单屏
                                              // 多屏最大化：另一块屏的桌面层仍可见，不能降。
        assert!(!raw_covered(false, true, 2));
        assert!(!raw_covered(false, true, 3));
        // 普通前台不遮挡。
        assert!(!raw_covered(false, false, 1));
        assert!(!raw_covered(false, false, 2));
    }
}
