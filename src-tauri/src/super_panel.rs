//

use crate::satellite_window::{
    PhysicalPlacement, PhysicalRect, SatelliteActivation, SatelliteFallback, SatelliteGeometry,
    SatellitePaint, SatelliteReveal, SatelliteShell, SatelliteSpec,
};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use tauri::{AppHandle, WebviewUrl};
use windows::Win32::Foundation::{LPARAM, LRESULT, POINT, WPARAM};

/// 面板内容事件：载荷 SuperPanelPayload（emit_to 面板窗）。
pub const EVENT_CONTENT: &str = "super-panel:content";
/// 长按移动取消阈值（px）。
const MOVE_CANCEL_PX: i32 = 10;

static APP: OnceLock<AppHandle> = OnceLock::new();
/// P3-18：前端就绪握手已完成（`get_super_panel_payload` 被调用过）。
/// 首帧兜底据此「就绪即失效」——窗口复用后不再为每一轮新建跑兜底。
static PANEL_READY: AtomicBool = AtomicBool::new(false);
/// 总开关（设置镜像 general.superPanel.enabled，配置线程 2s 刷新）。
static ENABLED: AtomicBool = AtomicBool::new(false);
/// 长按时长毫秒（钳 300–1000，默认 500）。
static DURATION_MS: Mutex<u32> = Mutex::new(500);
/// 钩子线程句柄（Some = 已安装）。装卸都走这把锁，杜绝双钩竞态（D-8）。
static HOOK_THREAD: Mutex<Option<std::thread::JoinHandle<()>>> = Mutex::new(None);

/// 进程启动时预埋 AppHandle + 起配置刷新线程（lib.rs setup 调用）。
/// D-8：鼠标钩子随开关装卸——首次 enabled=true 才安装，持续关闭后卸载
/// （默认关的功能不该常驻系统鼠标钩子）。
pub fn init(app: AppHandle) {
    let _ = APP.set(app.clone());
    // RUST-7（第九轮审查，同文件同型收口）：配置刷新线程 spawn 失败此前被
    // .ok() 静默吞掉——开关/时长变更永不生效，超级面板停在初始默认态。
    if let Err(e) = std::thread::Builder::new()
        .name("super-panel-config".into())
        .spawn(move || {
            let mut disabled_ticks: u32 = 0;
            loop {
                // P1-2（missed-wakeup）：代数先于配置读取——变更若落在「读取
                // 之后、进入等待之前」，wait_for_change_since 立即返回。
                let seen = crate::settings_mirror::generation();
                let (enabled, ms) = read_config(&app);
                ENABLED.store(enabled, Ordering::SeqCst);
                *DURATION_MS.lock().unwrap_or_else(|p| p.into_inner()) = ms;
                if enabled {
                    install_hook_once();
                    disabled_ticks = 0;
                } else {
                    disabled_ticks = disabled_ticks.saturating_add(1);
                    if disabled_ticks >= 5 {
                        request_unhook();
                        disabled_ticks = 0;
                    }
                }
                // B-2：变更即醒；禁用态 2s 兜底（驱动卸钩计时）、启用态 30s 兜底。
                let fallback = if enabled { 30_000 } else { 2_000 };
                crate::settings_mirror::wait_for_change_since(
                    seen,
                    Duration::from_millis(fallback),
                );
            }
        })
    {
        log::error!("super_panel: spawn 配置刷新线程失败: {e}（超级面板配置变更将不生效）");
    }
}

/// 长按时长钳制（300–1000ms；设置层前端已钳，这里兜底）。纯函数，单测覆盖。
pub fn clamp_duration_ms(ms: i64) -> u32 {
    ms.clamp(300, 1000) as u32
}

/// 从设置镜像读 (enabled, duration_ms)（容错：任何失败回默认关）。
/// A-4：镜像读取收敛到 settings_mirror 单一助手。
fn read_config(app: &AppHandle) -> (bool, u32) {
    let sp = crate::settings_mirror::view(app).general.super_panel;
    (sp.enabled, clamp_duration_ms(sp.duration_ms.max(0)))
}

/* ------------------------------ 鼠标钩子 ------------------------------ */

/// 长按状态（钩子线程私有，thread_local 无锁）。
struct PressState {
    pt: POINT,
    start: Instant,
}

#[cfg(windows)]
mod win {
    use super::*;

    use windows::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, DispatchMessageW, GetMessageW, KillTimer, SetTimer, SetWindowsHookExW,
        TranslateMessage, HHOOK, MSG, MSLLHOOKSTRUCT, WH_MOUSE_LL, WM_MOUSEMOVE, WM_RBUTTONDOWN,
        WM_RBUTTONUP, WM_TIMER,
    };

    /// 长按计时用的**线程定时器** id。`SetTimer(None, ..)` 无关联窗口，到期
    /// 以 WM_TIMER 直接投给本线程消息队列——长按判定不再依赖轮询步进
    /// （R5-06：旧实现的 20ms 步进睡眠会给系统鼠标输入加延迟）。
    const PRESS_TIMER_ID: usize = 0x5350; // 'S''P'

    thread_local! {
        static PRESS: std::cell::RefCell<Option<PressState>> = const { std::cell::RefCell::new(None) };
    }

    /// 武装（或按新时长重置）长按定时器。
    fn arm_press_timer(ms: u32) {
        // SAFETY: 纯线程定时器，无窗口、无回调函数（WM_TIMER 进本线程队列，
        // 由 hook_thread 的泵消费）；同 id 重设即重启计时。
        unsafe {
            let _ = SetTimer(None, PRESS_TIMER_ID, ms.max(10), None);
        }
    }

    /// 撤销长按定时器（定时器本就不存在时只是返回 FALSE）。
    fn disarm_press_timer() {
        // SAFETY: 同 arm_press_timer。
        unsafe {
            let _ = KillTimer(None, PRESS_TIMER_ID);
        }
    }

    /// 当前配置的长按时长（毫秒）。
    fn press_duration_ms() -> u32 {
        *super::DURATION_MS.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// 距长按到点还剩多少毫秒（None = 没有进行中的按压）。
    fn press_remaining_ms() -> Option<u32> {
        let duration = press_duration_ms();
        PRESS.with(|p| {
            p.borrow()
                .as_ref()
                .map(|s| duration.saturating_sub(s.start.elapsed().as_millis() as u32))
        })
    }

    /// 清掉按压态（取消 / 开关关闭路径）。
    fn clear_press() {
        PRESS.with(|p| *p.borrow_mut() = None);
    }

    unsafe extern "system" fn mouse_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        if !super::ENABLED.load(Ordering::Acquire) || code < 0 {
            return CallNextHookEx(None, code, wparam, lparam);
        }
        // N-8(P3)：panic 穿越 extern "system" 钩子回调是 UB——对齐 global_input
        // /widget 钩子已设防的基线，处理体包 catch_unwind。
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            match wparam.0 as u32 {
                WM_RBUTTONDOWN => {
                    let info = lparam.0 as *const MSLLHOOKSTRUCT;
                    if !info.is_null() {
                        PRESS.with(|p| {
                            *p.borrow_mut() = Some(PressState {
                                pt: (*info).pt,
                                start: Instant::now(),
                            })
                        });
                        // 到点由线程定时器唤醒消息泵（阻塞 GetMessageW 不轮询）。
                        arm_press_timer(press_duration_ms());
                    }
                }
                WM_MOUSEMOVE => {
                    let info = lparam.0 as *const MSLLHOOKSTRUCT;
                    if !info.is_null() {
                        let pt = (*info).pt;
                        let cancel = PRESS.with(|p| {
                            p.borrow().as_ref().is_some_and(|s| {
                                (pt.x - s.pt.x).abs() > MOVE_CANCEL_PX
                                    || (pt.y - s.pt.y).abs() > MOVE_CANCEL_PX
                            })
                        });
                        if cancel {
                            clear_press();
                            disarm_press_timer();
                        }
                    }
                }
                WM_RBUTTONUP => {
                    // 正常右键：长按未到期就松手 → 取消（不吞事件，恒透传）。
                    clear_press();
                    disarm_press_timer();
                }
                _ => {}
            }
        }));
        CallNextHookEx(None, code, wparam, lparam)
    }

    /// 定时器到点时调一次：按住时长已到 → 消费状态并返回锚点。
    pub(super) fn take_fired_press() -> Option<POINT> {
        let duration = press_duration_ms();
        PRESS.with(|p| {
            let mut guard = p.borrow_mut();
            match guard.as_ref() {
                Some(s) if s.start.elapsed().as_millis() as u32 >= duration => {
                    let pt = s.pt;
                    *guard = None;
                    Some(pt)
                }
                _ => None,
            }
        })
    }

    /// 到点后起取数线程（RUST-7：spawn 失败要留痕，不能静默吞掉本次触发）。
    fn spawn_fetch(pt: POINT) {
        let Some(app) = super::APP.get() else {
            return;
        };
        let app = app.clone();
        if let Err(e) = std::thread::Builder::new()
            .name("super-panel-fetch".into())
            .spawn(move || super::fetch_and_show(&app, pt.x, pt.y))
        {
            log::error!("super_panel: spawn 取数线程失败: {e}（本次触发的超级面板将不可用）");
        }
    }

    /// 钩子线程 id（0 = 未安装）：卸钩时向它投递 WM_QUIT 唤醒。
    pub(super) static HOOK_TID: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

    pub fn hook_thread() {
        unsafe {
            use windows::Win32::System::Threading::GetCurrentThreadId;
            HOOK_TID.store(GetCurrentThreadId(), Ordering::Release);
            let hook: HHOOK = match SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_proc), None, 0) {
                Ok(h) => h,
                Err(e) => {
                    log::warn!("super_panel: SetWindowsHookExW(WH_MOUSE_LL) failed: {e}");
                    // P3-17：线程即将结束，tid 必须先归零——否则 `request_unhook`
                    // 会把 WM_QUIT 投给可能已被复用的线程 id。
                    HOOK_TID.store(0, Ordering::Release);
                    return;
                }
            };
            log::info!("super_panel: WH_MOUSE_LL hook installed");
            let mut msg = MSG::default();
            'outer: loop {
                // R5-06：**阻塞**取消息（对齐 global_input.rs / widget.rs）。
                // 旧实现是 PeekMessageW + sleep(20ms) 步进：WH_MOUSE_LL 回调由
                // 系统投递到本线程，线程睡觉期间不泵消息 → 每一次系统鼠标
                // 事件最坏多等 20ms（等于给整台机器的输入加延迟）。长按判定
                // 改由线程定时器的 WM_TIMER 唤醒（见 mouse_proc 的 arm）。
                let r = GetMessageW(&mut msg, None, 0, 0);
                // GetMessageW 出错返回 -1：as_bool() 对 -1 为真，旧判定会拿旧
                // msg 无限派发。0（WM_QUIT）与 -1（错误）都跳出泵。
                if r.0 == 0 || r.0 == -1 {
                    break 'outer;
                }
                if msg.message == WM_TIMER {
                    // 长按到点（线程定时器，无窗口消息，不走 Translate/Dispatch）。
                    if !super::ENABLED.load(Ordering::Acquire) {
                        // 定时器武装期间开关被关：丢弃本次按压，不触发取词。
                        clear_press();
                        disarm_press_timer();
                    } else if let Some(pt) = take_fired_press() {
                        disarm_press_timer();
                        spawn_fetch(pt);
                    } else if let Some(rem) = press_remaining_ms() {
                        // 按压期内时长被调大（设置页改 durationMs）：按剩余时间重武装。
                        arm_press_timer(rem);
                    } else {
                        // 按压已取消（松手 / 移动超阈）：收掉定时器。
                        disarm_press_timer();
                    }
                    continue;
                }
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
            disarm_press_timer();
            let _ = windows::Win32::UI::WindowsAndMessaging::UnhookWindowsHookEx(hook);
            HOOK_TID.store(0, Ordering::Release);
            log::info!("super_panel: hook removed");
        }
    }
}

/// 安装（或重装）钩子线程。平台无关：线程体内按 cfg 分派真实钩子实现，
/// 因此非 Windows 上也能安全走「装一个空线程再自摘」的同一路径。
fn install_hook_once() {
    let mut guard = HOOK_THREAD.lock().unwrap_or_else(|p| p.into_inner());
    // RS-04：登记位只认「活着的线程」。旧实现只要 `Some` 就直接 return，
    // 而 SetWindowsHookExW(WH_MOUSE_LL) 失败会让线程立刻结束、JoinHandle
    // 永远留着——启动期一次失败就让长按右键在整进程生命周期内静默失效。
    if hook_slot_busy(&mut guard) {
        return;
    }
    match std::thread::Builder::new()
        .name("super-panel-mouse-hook".into())
        .spawn(hook_entry)
    {
        Ok(h) => *guard = Some(h),
        Err(e) => log::warn!("super_panel: spawn hook thread failed: {e}"),
    }
}

/// 钩子线程体：平台钩子 + **退出自摘除登记位**（RS-04，照
/// `global_input.rs` 范式）。安装失败即 return 也会走到自摘除。
fn hook_entry() {
    #[cfg(windows)]
    win::hook_thread();
    detach_slot_on_exit();
}

/// RS-04：登记位是否被「活线程」占着（true = 不必重装；false = 空位或
/// 占位线程已结束，顺手 take + join 回收并放行重装）。
fn hook_slot_busy(slot: &mut Option<std::thread::JoinHandle<()>>) -> bool {
    let finished = match slot.as_ref() {
        None => return false,
        Some(h) => h.is_finished(),
    };
    if !finished {
        return true;
    }
    if let Some(h) = slot.take() {
        let _ = h.join(); // 线程已结束：立即返回，仅回收资源。
    }
    false
}

/// RS-04：线程体结束处自摘登记位。有界重试：「spawn 后写登记位」的父线程
/// 短暂持锁；长时间拿不到锁说明 `request_unhook` 正持锁 join 本线程，
/// 它已 take 掉登记位，无需再清。
fn detach_slot_on_exit() {
    for _ in 0..20 {
        if let Ok(mut slot) = HOOK_THREAD.try_lock() {
            *slot = None;
            return;
        }
        std::thread::sleep(Duration::from_millis(2));
    }
}

/// 请求卸钩（D-8）：投 WM_QUIT 唤醒 + join 等退出，杜绝双钩窗口。
fn request_unhook() {
    let mut guard = HOOK_THREAD.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(handle) = guard.take() {
        #[cfg(windows)]
        {
            let tid = win::HOOK_TID.load(Ordering::Acquire);
            // P3-17：线程已结束（安装失败/被系统摘钩）时不再投递——tid 可能
            // 已被复用，WM_QUIT 会落到无关线程的消息循环上。
            if tid != 0 && !handle.is_finished() {
                unsafe {
                    use windows::Win32::UI::WindowsAndMessaging::PostThreadMessageW;
                    let _ = PostThreadMessageW(tid, 0x0012, WPARAM(0), LPARAM(0));
                }
            }
        }
        // WM_QUIT 投递后泵立即醒来退出（阻塞 GetMessageW 不再有步进延迟）；
        // join 兜住再启用时的重装时序。
        let _ = handle.join();
        log::info!("super_panel: mouse hook uninstalled (feature disabled)");
    }
}

/* ------------------------------ 取词流程 ------------------------------ */

/// 取词结果载荷（EVENT_CONTENT；serde camelCase 与前端对齐）。
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SuperPanelPayload {
    /// "text" | "files"。
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub files: Option<Vec<String>>,
    /// 弹出锚点（屏幕物理像素；前端换算 DIP 由窗口定位已在 Rust 完成）。
    pub x: i32,
    pub y: i32,
}

/// 完整取词流程（工作线程）：前台自检 → 序号等待 + 模拟 Ctrl+C → 建面板窗。
pub(crate) fn fetch_and_show(app: &AppHandle, x: i32, y: i32) {
    #[cfg(windows)]
    {
        // 前台是本进程（自己窗口里长按）不触发。
        if foreground_is_self() {
            return;
        }
        let Some((kind, text, files)) = fetch_selection() else {
            return; // 1200ms 内无新内容：安静退出（应用未响应取词）。
        };
        let payload = SuperPanelPayload {
            kind,
            text,
            files,
            x,
            y,
        };
        show_panel_window(app, x, y, &payload);
    }
    #[cfg(not(windows))]
    {
        let _ = (app, x, y);
    }
}

/// 前台是否本进程。
#[cfg(windows)]
fn foreground_is_self() -> bool {
    let Some(fg) = crate::win_probe::foreground_hwnd() else {
        return true; // 拿不到前台：保守跳过
    };
    crate::win_probe::hwnd_pid(fg)
        .map(crate::win_probe::is_own_process)
        .unwrap_or(false)
}

/// 取词期间「合成复制不入剪贴板历史」抑制窗的阶段（R5-11）。
///
/// 旧实现一次性 `suppress_history_for(4s)`：`clipboard.rs` 的抑制判据是**纯
/// 时间窗、不绑剪贴板序号**，`process_capture` 在窗内无条件早退——用户在取词
/// 前后 4 秒内的正常复制全部不入历史。而合成复制真正需要被遮住的只有
/// 「Ctrl+C 还没出现在剪贴板上」的那一段，于是按阶段给窗：
///  - [`Arm`](SuppressPhase::Arm)：发起前，覆盖最长等待（1200ms）；
///  - [`Tail`](SuppressPhase::Tail)：已观察到序号变化 = 合成复制已落板，只需
///    遮住采集线程消化这一拍的极短尾窗（事件驱动，毫秒级）；
///  - [`Late`](SuppressPhase::Late)：等待超时说明目标应用没响应，留一段迟到
///    余量给可能晚到的合成复制。
///
/// 稳态（应用正常响应）下总抑制从 4s 收窄到 ≈ 600ms，最坏路径仍不超 1.6s。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(not(windows), allow(dead_code))]
enum SuppressPhase {
    Arm,
    Tail,
    Late,
}

#[cfg_attr(not(windows), allow(dead_code))]
impl SuppressPhase {
    fn window(self) -> Duration {
        Duration::from_millis(match self {
            SuppressPhase::Arm => 1_300,
            SuppressPhase::Tail => 600,
            SuppressPhase::Late => 1_000,
        })
    }
}

/// 序号等待 + 模拟 Ctrl+C + 读回内容。返回 (kind, text, files)。
/// 文件优先于文本（与采集线程同优先序）。
/// D-7：合成复制期间抑制剪贴板历史入库——取词选中的常是敏感明文，
/// 不应随监听器留存 30 天；抑制窗按 [`SuppressPhase`] 分阶段收窄（R5-11）。
#[cfg(windows)]
fn fetch_selection() -> Option<(String, Option<String>, Option<Vec<String>>)> {
    use windows::Win32::System::DataExchange::GetClipboardSequenceNumber;

    let seq0 = unsafe { GetClipboardSequenceNumber() };
    // Ctrl+C（VK_CONTROL=0x11, 'C'=0x43；四事件序列给应用留响应窗口）。
    crate::clipboard::suppress_history_for(SuppressPhase::Arm.window());
    crate::sys_actions::send_chord_pub(0x11, 0x43);
    let deadline = Instant::now() + Duration::from_millis(1200);
    loop {
        std::thread::sleep(Duration::from_millis(30));
        if unsafe { GetClipboardSequenceNumber() } != seq0 {
            // 合成复制已经落板：收窄成短尾窗，让用户随后的复制照常入历史。
            crate::clipboard::suppress_history_for(SuppressPhase::Tail.window());
            break;
        }
        if Instant::now() >= deadline {
            // 目标应用没响应：留一段迟到余量，防合成复制晚到后被入库。
            crate::clipboard::suppress_history_for(SuppressPhase::Late.window());
            return None;
        }
    }
    unsafe {
        // P2-20：`read_hdrop_list` 只在剪贴板已打开时有效——取词线程此前裸调
        // 它，`GetClipboardData` 必然报 ERROR_CLIPBOARD_NOT_OPEN（「文件取词」
        // 恒失败，只剩文本兜底）。改调用内部自持 `ClipGuard` 的版本。
        if let Some(files) = crate::clipboard::read_hdrop_now() {
            if !files.is_empty() {
                return Some(("files".into(), None, Some(files)));
            }
        }
        if let Some(text) = crate::clipboard::read_text_now() {
            return Some(("text".into(), Some(text), None));
        }
    }
    None
}

/// 建/显面板窗并投递内容（窗口存在则复用：先 hide 复位再定位显示）。
fn show_panel_window(app: &AppHandle, x: i32, y: i32, payload: &SuperPanelPayload) {
    use tauri::Manager;
    if let Some(w) = app.get_webview_window("super-panel") {
        let _ = w.hide();
        position_window(app, &w, x, y);
        let _ = w.show();
    } else {
        // R5-05：重建 = 新窗，必须复位就绪标记。`PANEL_READY` 只在
        // `get_super_panel_payload`（前端就绪握手）里置 true，全文件此前没有
        // 任何 `store(false)`：面板窗被外部销毁（WebView2 渲染进程崩溃）后
        // 重建，残留的 true 会让新窗的 3s 首帧兜底直接失效——如果新窗前端也
        // 加载失败，就再也没有任何路径把它显出来。对齐 launcher.rs 的
        // `WindowEvent::Destroyed` 复位口径。
        PANEL_READY.store(false, Ordering::SeqCst);
        let spec = SatelliteSpec {
            label: "super-panel",
            title: "Vela 超级面板",
            // C-10：super-panel.html 精简入口（vite 多页），不再共用 index.html
            // 全量主包；旧 hash 由 main.tsx 重定向兜底。
            url: WebviewUrl::App("super-panel.html".into()),
            shell: SatelliteShell::Overlay,
            paint: SatellitePaint::Opaque { shadow: true },
            // 落位与其他四扇卫星窗同源：物理像素（混合 DPI 正解），builder 不
            // 给位置——系统默认落点只在「取不到光标屏」时才被看见。
            geometry: SatelliteGeometry::panel(
                (SUPER_PANEL_W, SUPER_PANEL_H),
                None,
                Some(panel_placement(
                    app.monitor_from_point(x as f64, y as f64)
                        .ok()
                        .flatten()
                        .map(|m| (PhysicalRect::from_monitor(&m), m.scale_factor())),
                    (x, y),
                )),
            ),
            // H1 就绪握手同款：首帧前不显示，前端就绪后自行 show；兜底由本模块
            // 的「就绪即失效」版负责（通用版会把用户已收起的面板重新弹出来）。
            reveal: SatelliteReveal {
                activation: SatelliteActivation::OnBuild,
                fallback: SatelliteFallback::SiteManaged,
            },
        };
        match crate::satellite_window::build_satellite_window(app, &spec) {
            Ok(_) => spawn_ready_fallback(app),
            Err(e) => {
                log::warn!("super_panel: build window failed: {e}");
                return;
            }
        }
    }
    // 内容事件发到面板窗（前端挂载后监听；晚于窗口创建的 emit 可能早于监听，
    // 前端就绪握手后由 get_super_panel_payload 命令补拉——见命令面）。
    let _ = tauri::Emitter::emit_to(app, "super-panel", EVENT_CONTENT, payload.clone());
    *LAST_PAYLOAD.lock().unwrap_or_else(|p| p.into_inner()) = Some(payload.clone());
}

/// 最近一次取词载荷（前端面板窗就绪握手后补拉，防 emit 早于监听丢事件）。
static LAST_PAYLOAD: Mutex<Option<SuperPanelPayload>> = Mutex::new(None);

/// [SUPER-PANEL] 面板窗就绪后补拉最近载荷（一次性；取走即清，防旧内容闪现）。
#[tauri::command]
pub fn get_super_panel_payload(window: tauri::Window) -> Option<SuperPanelPayload> {
    if window.label() != "super-panel" {
        return None;
    }
    // P3-18：这就是前端的就绪握手（拉到载荷后自行 show）；标记后首帧兜底失效。
    PANEL_READY.store(true, Ordering::SeqCst);
    LAST_PAYLOAD
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .take()
}

/// 首帧兜底是否该强制显窗（纯函数，单测覆盖）：
///  - 前端已就绪（含「就已绪后自行 show → 用户又收起」）：一律不显；
///  - 未就绪且当前不可见：显（WebView 崩溃 / chunk 加载失败的最后一根稻草）。
fn fallback_should_show(ready: bool, visible: bool) -> bool {
    !ready && !visible
}

/// P3-18：专用首帧兜底——**就绪即失效**。
///
/// 通用 `windows::spawn_show_fallback` 只判 `is_visible()`：面板 3s 内被正常
/// 弹出、用户按 Esc 收起后，到点仍会把已收起的面板重新 show + 抢焦点（真机
/// 表现「关了又自己弹出来」）。这里对齐启动台 `spawn_ready_fallback` 的口径。
fn spawn_ready_fallback(app: &AppHandle) {
    use tauri::Manager;
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(3000));
        let ready = PANEL_READY.load(Ordering::SeqCst);
        let Some(w) = app.get_webview_window("super-panel") else {
            return;
        };
        if !fallback_should_show(ready, w.is_visible().unwrap_or(true)) {
            if ready {
                log::info!("super_panel: ready handshake received; skip show fallback");
            }
            return;
        }
        log::warn!("window super-panel not ready in 3000ms; forcing show");
        let _ = w.show();
        let _ = w.set_focus();
    });
}

/// 面板窗逻辑尺寸（position_window 钳制用同款常量）。
const SUPER_PANEL_W: f64 = 320.0;
const SUPER_PANEL_H: f64 = 380.0;

/// 面板落位：锚点右下方 12px，工作区内钳制；物理像素 → DIP 按所在显示器。
fn position_window(app: &AppHandle, w: &tauri::WebviewWindow, x: i32, y: i32) {
    panel_placement(
        app.monitor_from_point(x as f64, y as f64)
            .ok()
            .flatten()
            .map(|m| (PhysicalRect::from_monitor(&m), m.scale_factor())),
        (x, y),
    )
    .apply(w);
}

/// 面板落位（纯函数，单测覆盖）：光标右下方 12 DIP 起，钳进目标屏留 8 DIP 边距。
///
/// 输入/输出都是**物理**像素：`set_position(Physical)` 不做 per-屏换算，基准
/// 唯一（Q-8——`set_position(Logical)` 的回乘基准是窗口**当前所在屏**的
/// scale，与光标屏不同时面板落错屏/错偏移）。尺寸同样按【光标屏】scale 现乘
/// 补齐（X-6：系统关闭「拖拽时显示窗口内容」时 WM_DPICHANGED 被跳过，builder
/// 的逻辑尺寸会留在主屏 scale 上，320×380 物理窗在 150% 屏只剩 213×253 的
/// 逻辑视口）。
///
/// 取不到光标屏时退化为「光标 + 12 物理像素」只落位置（尺寸交给 builder）。
fn panel_placement(monitor: Option<(PhysicalRect, f64)>, cursor: (i32, i32)) -> PhysicalPlacement {
    let (x, y) = cursor;
    let Some((m, scale)) = monitor else {
        return PhysicalPlacement::Position(x + 12, y + 12);
    };
    let scale = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    let mx = x as f64 / scale;
    let my = y as f64 / scale;
    let px = m.x as f64 / scale;
    let py = m.y as f64 / scale;
    let vw = m.w as f64 / scale;
    let vh = m.h as f64 / scale;
    let fx = (mx + 12.0).min(px + vw - SUPER_PANEL_W - 8.0).max(px + 8.0);
    let fy = (my + 12.0).min(py + vh - SUPER_PANEL_H - 8.0).max(py + 8.0);
    PhysicalPlacement::Rect(PhysicalRect::new(
        (fx * scale).round() as i32,
        (fy * scale).round() as i32,
        (SUPER_PANEL_W * scale).round() as u32,
        (SUPER_PANEL_H * scale).round() as u32,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn duration_clamped() {
        assert_eq!(clamp_duration_ms(100), 300);
        assert_eq!(clamp_duration_ms(500), 500);
        assert_eq!(clamp_duration_ms(5_000), 1_000);
        assert_eq!(clamp_duration_ms(-1), 300);
    }

    /// 面板落位（Q-8 / X-6）：位置与尺寸都按【光标屏】scale 现乘成物理像素，
    /// 且钳进该屏留 8 DIP 边距——混合 DPI 下不能拿窗口所在屏的 scale 回乘。
    #[test]
    fn panel_placement_uses_cursor_monitor_scale() {
        // 100% 主屏：光标 (100, 50) → 12 DIP 偏移，尺寸 1:1。
        assert_eq!(
            panel_placement(Some((PhysicalRect::new(0, 0, 1920, 1080), 1.0)), (100, 50)),
            PhysicalPlacement::Rect(PhysicalRect::new(112, 62, 320, 380))
        );
        // 150% 副屏（原点 1920）：逻辑空间算钳制，物理空间落位。
        let placed = panel_placement(
            Some((PhysicalRect::new(1920, 0, 2560, 1440), 1.5)),
            (2000, 100),
        );
        let PhysicalPlacement::Rect(r) = placed else {
            panic!("有光标屏时必须落 Rect");
        };
        assert_eq!((r.w, r.h), (480, 570), "尺寸按 1.5 现乘");
        assert!(r.x >= 1920, "必须落在光标所在屏内：{}", r.x);
        assert!(r.x + r.w as i32 <= 1920 + 2560);
        assert!(r.y + r.h as i32 <= 1440);
    }

    /// 贴边钳制：右下角光标不得把面板推出屏幕（下/右边距 8 DIP）。
    #[test]
    fn panel_placement_clamps_into_monitor() {
        let placed = panel_placement(
            Some((PhysicalRect::new(0, 0, 1920, 1080), 1.0)),
            (1910, 1070),
        );
        assert_eq!(
            placed,
            PhysicalPlacement::Rect(PhysicalRect::new(1920 - 320 - 8, 1080 - 380 - 8, 320, 380))
        );
        // 负坐标屏（副屏在主屏左侧）同样成立。
        let placed = panel_placement(
            Some((PhysicalRect::new(-1920, -200, 1920, 1080), 1.0)),
            (-1900, -180),
        );
        let PhysicalPlacement::Rect(r) = placed else {
            panic!("有光标屏时必须落 Rect");
        };
        assert!(r.x >= -1920 && r.y >= -200);
    }

    /// 取不到光标屏：退化为「光标 + 12 物理像素」只落位置，尺寸不动。
    #[test]
    fn panel_placement_falls_back_to_cursor_offset() {
        assert_eq!(
            panel_placement(None, (300, 400)),
            PhysicalPlacement::Position(312, 412)
        );
    }

    /// P3-18：兜底只在「前端未就绪且窗口不可见」时显窗；就绪后（含用户已
    /// 收起）绝不重弹，避免 3s 到点把已关掉的面板重新 show + 抢焦点。
    #[test]
    fn fallback_never_reopens_after_ready() {
        assert!(fallback_should_show(false, false), "未就绪 + 不可见 → 显");
        assert!(!fallback_should_show(false, true), "已可见不重复显");
        assert!(!fallback_should_show(true, false), "已就绪收起后不得重弹");
        assert!(!fallback_should_show(true, true));
    }

    /// RS-04：SetWindowsHookExW(WH_MOUSE_LL) 失败 → 线程立刻结束，登记位
    /// 必须让位，下一次 enabled=true 刷新能重新尝试安装（旧实现只判
    /// `Some` 即 return，长按右键在整进程生命周期内永久失效）。
    #[test]
    fn dead_hook_slot_allows_reinstall() {
        let mut slot: Option<std::thread::JoinHandle<()>> = None;
        assert!(!hook_slot_busy(&mut slot), "空位应放行安装");

        // 活线程占位：不重复安装（避免双钩）。
        let (tx, rx) = std::sync::mpsc::channel::<()>();
        let live = std::thread::spawn(move || {
            let _ = rx.recv();
        });
        slot = Some(live);
        assert!(hook_slot_busy(&mut slot), "活线程在跑时不应重装");

        // 线程已结束（安装失败即 return 的等价形态）：摘除死句柄后可重装。
        let dead = std::thread::spawn(|| {});
        while !dead.is_finished() {
            std::thread::yield_now();
        }
        slot = Some(dead);
        assert!(!hook_slot_busy(&mut slot));
        assert!(slot.is_none(), "死句柄应被 take 掉");
        let _ = tx.send(());
    }

    /// R5-11：抑制窗分阶段后必须仍然**有界且够用**——Arm 要覆盖 1200ms 的
    /// 序号等待，其余阶段是短尾窗；任何一档都远小于旧的 4s 全局窗（那个窗
    /// 会把用户自己的复制一并吞掉）。
    #[test]
    fn suppress_windows_are_bounded() {
        let arm = SuppressPhase::Arm.window();
        assert!(arm >= Duration::from_millis(1_200), "Arm 必须覆盖序号等待");
        assert!(arm <= Duration::from_millis(1_500));
        assert!(SuppressPhase::Tail.window() < Duration::from_millis(1_000));
        assert!(SuppressPhase::Late.window() <= Duration::from_secs(1));
        for p in [SuppressPhase::Arm, SuppressPhase::Tail, SuppressPhase::Late] {
            assert!(
                p.window() < Duration::from_secs(2),
                "{p:?} 不得回到旧的 4s 全局窗"
            );
        }
    }
}
