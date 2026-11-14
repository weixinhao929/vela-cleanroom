//

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};
use std::sync::{Mutex, OnceLock};

use tauri::AppHandle;

/// 事件名：一次岛外左键按下（无载荷——前端只关心「点了外面」这一事实）。
pub const EVENT_LEFT_DOWN: &str = "global:left-down";

static APP: OnceLock<AppHandle> = OnceLock::new();

/// 某窗口对全局左键监视的最新意图：want = 想看，seq = 发出该意图的前端
/// 单调序号（P3：毫秒级收起→再展开时开/关两条 fire-and-forget IPC 可能乱序
/// 到达，晚发的 false 先落地、后到的旧 true 会把钩子错关——按窗口只采纳
/// 最新 seq 的意图，乱序旧值被丢弃）。
#[derive(Clone, Copy)]
struct WatchIntent {
    want: bool,
    seq: u64,
    /// 注册窗口的原生句柄（Windows 上为 HWND 值；其它平台恒 0）。P1：钩子
    /// 回调判定「本进程但非记账窗口」时按 HWND 集合比对——label → 窗口对象
    /// 的反查（webview_windows）在回调里是额外锁 + 分配，注册时一次解析存好。
    hwnd: isize,
}

/// 「想看岛外点击」的窗口记账（label → 最新意图）：多屏各有一条岛，A 屏
/// 展开时不能被 B 屏的「全部收起」关掉全局开关——ENABLED = 任一 want。
static WANTERS: Mutex<Option<HashMap<String, WatchIntent>>> = Mutex::new(None);

/// 钩子线程登记（P3-9）：Some = 钩子线程存活期内（含其内部的重试循环）。
/// 装卸都走这把锁，杜绝双钩竞态——参照 double_tap.rs 的 HOOK_THREAD 范式。
/// 此前用 `HOOK_TRIED` AtomicBool：钩子线程在「SetWindowsHookExW 失败 →
/// 复位 TRIED → 退避 sleep → 重试」的循环里，复位后 IPC 侧 install_hook_once
/// 会再 spawn 一只线程，醒来的旧线程继续重试 SetWindowsHookExW——两只
/// WH_MOUSE_LL 同时在链上（重复回调 / 重复卸载交错）。改为线程句柄登记：
/// 线程**整个生命周期**（含重试）占位，只有真正退出前才自摘除，install 期间
/// 恒见 Some，同一时刻至多一只钩子。无人 join 本句柄（常驻模块），线程退出
/// 时自摘除拿锁无死锁面。
static HOOK_THREAD: Mutex<Option<std::thread::JoinHandle<()>>> = Mutex::new(None);

fn wanters() -> &'static Mutex<Option<HashMap<String, WatchIntent>>> {
    &WANTERS
}

fn refresh_enabled() {
    // P2：poisoned lock 按「全仓惯例」取回内部数据继续——poison 只代表某次
    // 持锁中途 panic，记账 map 本身仍完整可用，不该让开关从此冻结。
    let guard = wanters().lock().unwrap_or_else(|p| p.into_inner());
    let any_want = guard
        .as_ref()
        .map(|m| m.values().any(|i| i.want))
        .unwrap_or(false);
    // RS-11：顺手把「要看岛外点击的窗口 HWND」发布成无锁快照，钩子回调只读
    // 快照、不再抢这把锁。hwnd=0（解析失败）不入快照：与旧行为一致——本进程
    // 的点击一律按岛外处理。
    let wanted: Vec<isize> = guard
        .as_ref()
        .map(|m| {
            let mut v: Vec<isize> = m
                .values()
                .filter(|i| i.want && i.hwnd != 0)
                .map(|i| i.hwnd)
                .collect();
            v.sort_unstable();
            v.dedup();
            v
        })
        .unwrap_or_default();
    drop(guard);
    publish_wanted_hwnds(&wanted);
    ENABLED.store(any_want, Ordering::SeqCst);
    wake_hook_thread();
}

/// P1-A：唤醒钩子线程做一次状态对账（按 ENABLED 安装钩子 / 启动空闲卸钩
/// 计时）。线程未启动（id=0）或已退出时静默忽略：下一次
/// `install_hook_once` 会重新 spawn，线程启动时的首次对账自然读到最新意图。
fn wake_hook_thread() {
    #[cfg(windows)]
    win::wake_hook_thread();
}

/// 见模块注释；ENABLED 由 WANTERS 派生（这里保留静态以供钩子回调零锁读取）。
static ENABLED: AtomicBool = AtomicBool::new(false);

/* ------------------------------------------------------------------ RS-11 --
 * 低级鼠标钩子回调的纪律：**不得取锁、不得 emit、不得分配**。
 * `WH_MOUSE_LL` 回调超过 `LowLevelHooksTimeout`（Win10 默认 1s）没返回，系统
 * 会静默把钩子从链上摘掉，此后岛外点击收起整族失效且没有任何错误。
 * 旧实现在回调里抢全局 `WANTERS` 锁并同步 `emit_filter`（要遍历窗口表、
 * 序列化 payload、跨线程投递），主线程一忙就容易超时。
 *
 * 现在回调只做三件廉价事：
 *   1. 读原子开关 / HWND 快照（无锁）；
 *   2. `WindowFromPoint`（user32，本来就必需）；
 *   3. 置待发标志 + `PostThreadMessage` 唤醒钩子线程。
 * 真正的 emit 在钩子线程的消息泵里做（`drain_pending_emit`）。
 * ------------------------------------------------------------------------- */

/// 记账窗口 HWND 的无锁快照：槽位数 = 同时挂账的窗口上限（每显示器至多
/// 一条岛，16 已远超实际；0 = 空槽，HWND 0 恒非法不会误命中）。
/// 初值用 inline const 重复（`AtomicIsize` 不是 `Copy`，也不能用带内部可变
/// 性的具名 `const` 做重复元素——那会让每次使用都复制出一个新原子）。
const SNAPSHOT_SLOTS: usize = 16;

static WANTED_HWNDS: [AtomicIsize; SNAPSHOT_SLOTS] =
    [const { AtomicIsize::new(0) }; SNAPSHOT_SLOTS];

/// 发布记账窗口 HWND 快照（持锁侧调用；回调侧只读）。槽位不足时丢弃多余项
/// 并告警——宁可少保护一个窗口，也不能让回调再去拿锁。
fn publish_wanted_hwnds(hwnds: &[isize]) {
    if hwnds.len() > SNAPSHOT_SLOTS {
        log::warn!(
            "global_input: {} wanted windows exceed {} snapshot slots; extras ignored",
            hwnds.len(),
            SNAPSHOT_SLOTS
        );
    }
    for (i, slot) in WANTED_HWNDS.iter().enumerate() {
        slot.store(hwnds.get(i).copied().unwrap_or(0), Ordering::Release);
    }
}

/// 无锁判定：`hwnd` 是否是当前开启左键监视的记账窗口之一（钩子回调专用）。
#[cfg(any(windows, test))]
fn wanted_hwnd(hwnd: isize) -> bool {
    hwnd != 0
        && WANTED_HWNDS
            .iter()
            .any(|slot| slot.load(Ordering::Acquire) == hwnd)
}

/// 待发标志：回调置位、钩子线程清位并 emit。同一批多次点击合并成一次事件
/// （前端收到一次「点了外面」就够，重复事件只会放大 IPC）。
#[cfg_attr(not(windows), allow(dead_code))]
static PENDING_EMIT: AtomicBool = AtomicBool::new(false);

/// 置待发标志，返回**是否需要唤醒消息泵**（去重：已置位说明泵还没处理，
/// 不必再投一次唤醒消息；纯函数语义，单测覆盖）。
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
fn raise_pending(flag: &AtomicBool) -> bool {
    !flag.swap(true, Ordering::AcqRel)
}

/// 取走待发标志：true = 本次需要 emit。
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
fn take_pending(flag: &AtomicBool) -> bool {
    flag.swap(false, Ordering::AcqRel)
}

#[cfg(windows)]
mod win {
    use super::*;

    use std::panic::{catch_unwind, AssertUnwindSafe};

    use windows::Win32::Foundation::{LPARAM, LRESULT, POINT, WPARAM};
    use windows::Win32::System::Threading::{GetCurrentProcessId, GetCurrentThreadId};
    use windows::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, DispatchMessageW, GetAncestor, GetMessageW, GetWindowThreadProcessId,
        KillTimer, PeekMessageW, PostThreadMessageW, SetTimer, SetWindowsHookExW, TranslateMessage,
        UnhookWindowsHookEx, WindowFromPoint, GA_ROOT, HHOOK, MSG, MSLLHOOKSTRUCT,
        PEEK_MESSAGE_REMOVE_TYPE, WH_MOUSE_LL, WM_APP, WM_LBUTTONDOWN, WM_TIMER,
    };

    /// 钩子线程 id（回调据此 `PostThreadMessage` 唤醒自己的消息泵）。
    /// P1-A：线程**启动时**就写入（不再只在安装成功后），退出时清零——
    /// 外面靠它投递状态同步消息（线程可能此刻没有钩子、正阻塞在泵里）。
    static HOOK_THREAD_ID: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

    /// 唤醒消息：回调置了待发标志后投给自己线程，泵收到就 emit。
    const WM_LEFT_DOWN_PENDING: u32 = WM_APP + 2;
    /// P1-A：意图变化（开/关）→ 线程回到对账阶段（装钩 / 启动空闲卸钩计时）。
    const WM_WATCH_SYNC: u32 = WM_APP + 3;
    /// P1-A：关闭态下多久没有再次启用就卸钩。钩子线程常驻，只摘系统回调面。
    const IDLE_UNHOOK_MS: u32 = 30_000;

    /// P1-A：从记账侧唤醒钩子线程做一次对账（`refresh_enabled` 调用）。
    pub(super) fn wake_hook_thread() {
        let tid = HOOK_THREAD_ID.load(Ordering::Acquire);
        if tid == 0 {
            return;
        }
        // SAFETY: 只投一条线程消息；线程已退出时 PostThreadMessageW 失败，忽略。
        unsafe {
            let _ = PostThreadMessageW(tid, WM_WATCH_SYNC, WPARAM(0), LPARAM(0));
        }
    }

    unsafe extern "system" fn mouse_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        // 钩子回调里只做最廉价的事：开关关着直接透传。
        if !ENABLED.load(Ordering::Acquire) {
            return CallNextHookEx(None, code, wparam, lparam);
        }
        if code >= 0 && wparam.0 as u32 == WM_LBUTTONDOWN {
            // P1：panic 穿越 extern "system" 回调是 UB，对齐 widget.rs hook_proc
            // 的防护——整个处理逻辑包 catch_unwind，任何一处炸都不拖垮系统
            // 输入管线（摘钩 = 全应用的岛外收起一起失效）。
            let _ = catch_unwind(AssertUnwindSafe(|| unsafe {
                let info = lparam.0 as *const MSLLHOOKSTRUCT;
                if !info.is_null() && click_counts_outside((*info).pt) {
                    /* RS-11：回调里不再取锁 / emit。只置待发标志（原子）并在
                    「上一次的还没被泵取走」时跳过一次唤醒消息投递——多次
                    点击合并成一次 emit。 */
                    if raise_pending(&super::PENDING_EMIT) {
                        let tid = HOOK_THREAD_ID.load(Ordering::Acquire);
                        if tid != 0 {
                            let _ =
                                PostThreadMessageW(tid, WM_LEFT_DOWN_PENDING, WPARAM(0), LPARAM(0));
                        }
                    }
                }
            }));
        }
        CallNextHookEx(None, code, wparam, lparam)
    }

    /// 把待发标志转成一次 `global:left-down` 广播（钩子线程消息泵调用）。
    fn drain_pending_emit() {
        if !take_pending(&super::PENDING_EMIT) {
            return;
        }
        let Some(app) = APP.get() else {
            return;
        };
        use tauri::Emitter;
        let _ = app.emit_filter(super::EVENT_LEFT_DOWN, (), |win| match win {
            tauri::EventTarget::WebviewWindow { label }
            | tauri::EventTarget::Webview { label }
            | tauri::EventTarget::Window { label }
            | tauri::EventTarget::AnyLabel { label } => label.starts_with("widget-"),
            _ => false,
        });
    }

    /// 本次左键按下对「记账窗口」而言是否算**岛外**（见模块注释的判定表）：
    /// 命中点根窗口非本进程 → 岛外；属本进程但不在记账集合（P1：多屏另一条
    /// 岛 / 设置窗等）→ 同样岛外（对记账窗口而言那次点击也落在「别的窗口」
    /// 上，其 DOM 不会收到任何事件）；只有点在记账窗口本体上才算岛内。
    /// 点击落在 widget 窗口的穿透区时 WindowFromPoint 返回其下的窗口（桌面/
    /// 别的应用）→ 不算记账窗口，语义正好是「岛外」。
    unsafe fn click_counts_outside(pt: POINT) -> bool {
        let hwnd = WindowFromPoint(pt);
        if hwnd.is_invalid() {
            return true;
        }
        let root = GetAncestor(hwnd, GA_ROOT);
        let target = if root.is_invalid() { hwnd } else { root };
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(target, Some(&mut pid as *mut u32));
        if pid != 0 && pid == GetCurrentProcessId() {
            // RS-11：读无锁快照（原先在这里取 WANTERS 全局 Mutex）。
            !wanted_hwnd(target.0 as isize)
        } else {
            true
        }
    }

    /// N-10：记账集合里是否仍有窗口想要岛外点击监听（钩子线程退出/安装失败
    /// 时的「内部重建还是真正结束」判据）。只在泵的收尾路径调用，不在回调里。
    fn wanters_active() -> bool {
        wanters()
            .lock()
            .map(|g| {
                g.as_ref()
                    .map(|m| m.values().any(|i| i.want))
                    .unwrap_or(false)
            })
            .unwrap_or(false)
    }

    /// P1-A：消息泵的退出原因。
    enum PumpExit {
        /// WM_QUIT：进程退出。
        Quit,
        /// 收到 WM_WATCH_SYNC：意图变了，回到对账阶段。
        Synced,
        /// GetMessageW -1：泵故障，卸钩后带退避重建。
        Error,
    }

    /// P1-A：对账动作（纯函数，单测覆盖）。
    #[derive(Clone, Copy, PartialEq, Eq, Debug)]
    pub(super) enum ReconcileAction {
        /// 有人要看岛外点击：确保钩子在链上（已装则幂等），并撤销空闲计时。
        EnsureInstalled,
        /// 已关闭但钩子仍在：起 30s 空闲卸钩计时（已有计时则不重起）。
        StartIdleTimer,
        /// 已关闭且钩子已卸：线程常驻等下一次启用。
        Idle,
    }

    pub(super) fn reconcile_action(enabled: bool, hook_installed: bool) -> ReconcileAction {
        if enabled {
            ReconcileAction::EnsureInstalled
        } else if hook_installed {
            ReconcileAction::StartIdleTimer
        } else {
            ReconcileAction::Idle
        }
    }

    /// P1-A：空闲计时到期时是否真的要卸钩（纯函数，单测覆盖）——到期前可能
    /// 已被重新启用，此时必须保留钩子（WM_WATCH_SYNC 正常会先撤销计时器，
    /// 这里兜「消息与计时器同拍到达」的竞态）。
    pub(super) fn idle_expiry_unhooks(enabled: bool, hook_installed: bool) -> bool {
        !enabled && hook_installed
    }

    pub fn hook_thread() {
        unsafe {
            /* P1-A：**先建消息队列再公布线程 id**——PostThreadMessageW 对
            「队列尚未创建」的线程会失败，外部 WM_WATCH_SYNC 会被静默丢失，
            线程从此停在关闭态（钩子永远起不来）。PeekMessageW 是创建队列的
            标准姿势（PM_NOREMOVE 不取走任何消息）。 */
            let mut warm: MSG = std::mem::zeroed();
            let _ = PeekMessageW(&mut warm, None, 0, 0, PEEK_MESSAGE_REMOVE_TYPE(0));
            /* 线程 id 在启动时就公布（不再只在安装成功后）——钩子回调的唤醒
            消息与记账侧的 WM_WATCH_SYNC 都靠它投递。线程整个生命周期常驻
            （装/卸钩都不结束线程，GetMessageW 阻塞零 CPU）。 */
            HOOK_THREAD_ID.store(GetCurrentThreadId(), Ordering::Release);
            // N-10(P3)：泵意外退出（GetMessageW -1）后的内部重建——面板保持展开
            // 时前端不会再发新的 enabled=true，此前恢复依赖用户手动收起再展开。
            // 安装失败时若记账集合仍有需求（任一窗口 want=true），带退避重装；
            // WM_APP+1 卸载信号或无人需要时才真正结束线程。P3-9：重试全程线程
            // 自身占住 HOOK_THREAD 登记位（见该静态的注释），不再通过复位标志给
            // 外部 spawn 让路——那是双钩子的根源。
            // 退避算术走 [`crate::backoff`]（2s 起翻倍、60s 封顶）；「安装成功后
            // 复位、无人需要时结束线程」等触发条件留在本循环。
            let mut backoff = crate::backoff::Backoff::new(
                std::time::Duration::from_secs(2),
                2,
                std::time::Duration::from_secs(60),
            );
            let mut hook: Option<HHOOK> = None;
            /* P1-A：关闭态的空闲卸钩计时器（系统分配的 id；0 = 未起）。 */
            let mut idle_timer: usize = 0;
            'outer: loop {
                /* ── 状态对账：ENABLED 决定装/卸（幂等）── */
                match reconcile_action(ENABLED.load(Ordering::Acquire), hook.is_some()) {
                    ReconcileAction::EnsureInstalled => {
                        if idle_timer != 0 {
                            // 关闭后又启用：撤销空闲卸钩，保留现有钩子。
                            let _ = KillTimer(None, idle_timer);
                            idle_timer = 0;
                        }
                        if hook.is_none() {
                            match SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_proc), None, 0) {
                                Ok(h) => {
                                    hook = Some(h);
                                    backoff.reset();
                                    log::info!("global_input: WH_MOUSE_LL hook installed");
                                    /* 防御：上一代泵（重建/卸载）可能留下待发
                                    标志，而唤醒消息已随旧队列消失——这里清
                                    一次，避免新泵醒来就多发一次事件。 */
                                    let _ = super::PENDING_EMIT.swap(false, Ordering::AcqRel);
                                }
                                Err(e) => {
                                    log::warn!(
                                        "global_input: SetWindowsHookExW(WH_MOUSE_LL) failed: {e}"
                                    );
                                    if !wanters_active() {
                                        // 无人需要：结束线程（登记位由 spawn 闭包自摘）。
                                        break 'outer;
                                    }
                                    std::thread::sleep(backoff.next());
                                    continue 'outer;
                                }
                            }
                        }
                    }
                    ReconcileAction::StartIdleTimer => {
                        if idle_timer == 0 {
                            idle_timer = SetTimer(None, 0, IDLE_UNHOOK_MS, None);
                            if idle_timer == 0 {
                                /* SetTimer 失败（极罕见）：立即卸钩，宁可少一次
                                30s 缓冲，也不能让已关闭的监听永久驻留。 */
                                if let Some(h) = hook.take() {
                                    let _ = super::PENDING_EMIT.swap(false, Ordering::AcqRel);
                                    let _ = UnhookWindowsHookEx(h);
                                    log::info!(
                                        "global_input: hook removed (disabled, no idle timer)"
                                    );
                                }
                            }
                        }
                    }
                    ReconcileAction::Idle => {}
                }

                // 消息泵：低级钩子回调经由本线程的消息循环派发。
                // WM_APP+1 = 卸载信号（当前无常驻发送方，保留结构以备退出期清理）；
                // WM_APP+2 = 待发 emit 唤醒；WM_APP+3 = 意图变化（回外层对账）。
                let mut msg = MSG::default();
                let exit = loop {
                    let r = GetMessageW(&mut msg, None, 0, 0);
                    // P1：GetMessageW 出错返回 -1——`!as_bool()` 只拦 0（WM_QUIT），
                    // -1 时 as_bool() 为真，旧判定会拿旧 msg 无限重复派发。
                    if r.0 == 0 {
                        break PumpExit::Quit;
                    }
                    if r.0 == -1 {
                        log::warn!("global_input: GetMessageW returned -1; hook pump rebuilding");
                        break PumpExit::Error;
                    }
                    if msg.message == WM_APP + 1 {
                        break PumpExit::Quit;
                    }
                    if msg.message == WM_WATCH_SYNC {
                        break PumpExit::Synced;
                    }
                    if msg.message == WM_LEFT_DOWN_PENDING {
                        /* RS-11：钩子回调只置标志，真正的 emit 在钩子线程做。
                        线程消息不进窗口过程，不走 Translate/Dispatch。 */
                        drain_pending_emit();
                        continue;
                    }
                    if idle_timer != 0 && msg.message == WM_TIMER && msg.wParam.0 == idle_timer {
                        /* 空闲到期：仍是关闭态才卸钩（期间又被启用则保留，
                        正常路径下 WM_WATCH_SYNC 已先撤销计时器）。 */
                        let _ = KillTimer(None, idle_timer);
                        idle_timer = 0;
                        if idle_expiry_unhooks(ENABLED.load(Ordering::Acquire), hook.is_some()) {
                            if let Some(h) = hook.take() {
                                /* 卸钩前清待发标志：pending 只是一次「点了
                                外面」，丢了没有副作用；留着反而会在下次
                                启用时凭空多发一次收起事件。 */
                                let _ = super::PENDING_EMIT.swap(false, Ordering::AcqRel);
                                let _ = UnhookWindowsHookEx(h);
                                log::info!("global_input: hook removed after 30s idle");
                            }
                        }
                        continue;
                    }
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                    /* 兜底：唤醒消息可能因 PostThreadMessage 失败而丢失；任何
                    其它消息处理完顺带清一次待发标志，保证事件不会滞留。 */
                    if super::PENDING_EMIT.load(Ordering::Acquire) {
                        drain_pending_emit();
                    }
                };
                match exit {
                    PumpExit::Quit => break 'outer,
                    PumpExit::Synced => continue 'outer,
                    PumpExit::Error => {
                        if let Some(h) = hook.take() {
                            let _ = UnhookWindowsHookEx(h);
                            log::info!("global_input: hook removed");
                        }
                        if !wanters_active() {
                            break 'outer;
                        }
                        // 仍有窗口在等岛外点击：小睡后重建（-1 多为瞬时故障）。
                        std::thread::sleep(std::time::Duration::from_millis(500));
                    }
                }
            }
            /* 收尾：清计时器、卸钩、摘掉线程 id（spawn 闭包随后自摘登记位）。 */
            if idle_timer != 0 {
                let _ = KillTimer(None, idle_timer);
            }
            if let Some(h) = hook.take() {
                let _ = UnhookWindowsHookEx(h);
            }
            let _ = super::PENDING_EMIT.swap(false, Ordering::AcqRel);
            HOOK_THREAD_ID.store(0, Ordering::Release);
            log::info!("global_input: hook thread exit");
        }
    }
}

fn install_hook_once() {
    // P3-9：持锁判位 + spawn 登记（对齐 double_tap::install_hook_once）。
    // 线程在整个生命周期（含失败重试循环）内占位；真正退出前由 spawn 闭包
    // 自摘除，下一次 enabled=true 的 IPC 自然重装——原先「HOOK_TRIED 标志 +
    // 线程中途复位」的组合在复位与重试的窗口里能 spawn 出第二只线程。
    let mut guard = HOOK_THREAD.lock().unwrap_or_else(|p| p.into_inner());
    if guard.is_some() {
        return;
    }
    match std::thread::Builder::new()
        .name("global-mouse-hook".into())
        .spawn(|| {
            #[cfg(windows)]
            win::hook_thread();
            // 线程体结束 = 钩子生命周期结束：从登记表摘除自己，放行下一次
            // 安装。install_hook_once 不做 join（常驻模块、无人请求卸载），
            // 此处拿锁只与瞬时的 install 判位互斥，无死锁面。
            *HOOK_THREAD.lock().unwrap_or_else(|p| p.into_inner()) = None;
            /* P1-A：线程退出与「重新启用」交错时（enable IPC 恰好落在旧线程
            登记位未清空之前），唤醒消息会投给正在退出的线程。收尾补一次：
            仍有窗口要看岛外点击就重新拉起（幂等，锁内判位）。 */
            if ENABLED.load(Ordering::Acquire) {
                install_hook_once();
            }
        }) {
        Ok(h) => *guard = Some(h),
        Err(e) => log::error!("global_input: failed to spawn hook thread: {e}"),
    }
}

/// 前端在「本窗口出现灵动岛展开面」时调 true、「全部收起」时调 false。
/// 按窗口记账（label → 最新意图，附前端单调 seq 抗 IPC 乱序）：任一窗口
/// 还想看，钩子就保持启用。窗口销毁由 drop_window 兜底清理（热拔显示器
/// 直接 destroy 时前端 cleanup 不会执行）。
#[tauri::command]
pub fn set_global_left_click_watch(
    window: tauri::Window,
    enabled: bool,
    seq: u64,
) -> Result<(), String> {
    if !crate::trusted_window(window.label()) {
        return Err("untrusted window".into());
    }
    // P3：上次尝试失败（线程已退出并自摘登记）→ install_hook_once 直接
    // 重新 spawn 重试；成功存活的线程幂等跳过。原先在此处复位 HOOK_TRIED
    // 的补偿逻辑随该标志一并退役（见 HOOK_THREAD 注释）。
    let label = window.label().to_string();
    // P1：记账附窗口原生句柄，钩子回调按 HWND 集合判定「本进程但非记账
    // 窗口」（见 WatchIntent.hwnd 注释）。解析失败存 0——恒不匹配任何真实
    // 句柄，退化为「本进程一律算岛内」的旧行为，不会误收起。
    #[cfg(windows)]
    let hwnd = window.hwnd().map(|h| h.0 as isize).unwrap_or(0);
    #[cfg(not(windows))]
    let hwnd = 0;
    let mut guard = wanters().lock().unwrap_or_else(|p| p.into_inner());
    let map = guard.get_or_insert_with(HashMap::new);
    let stale = map.get(&label).is_some_and(|i| seq < i.seq);
    if !stale {
        map.insert(
            label,
            WatchIntent {
                want: enabled,
                seq,
                hwnd,
            },
        );
    }
    drop(guard);
    refresh_enabled();
    if enabled {
        /* P1-A：**先记账、后拉起线程**——线程启动时的首次对账直接看到
        ENABLED=true，不会出现「线程先起、意图后到」窗口里安装失败即退出、
        而记账侧又以为线程还活着（登记位未清）的失联态。 */
        install_hook_once();
    }
    Ok(())
}

/// 窗口销毁时移除其记账（lib.rs RunEvent::Destroyed 调用）。
pub fn drop_window(label: &str) {
    let mut guard = wanters().lock().unwrap_or_else(|p| p.into_inner());
    if let Some(map) = guard.as_mut() {
        map.remove(label);
    }
    drop(guard);
    refresh_enabled();
}

/// 进程启动时预埋 AppHandle（钩子回调 emit 用）。
pub fn init(app: AppHandle) {
    let _ = APP.set(app);
}

#[cfg(test)]
mod tests {
    use super::{publish_wanted_hwnds, raise_pending, take_pending, wanted_hwnd};
    use std::sync::atomic::{AtomicBool, Ordering};

    /* RS-11：钩子回调只置待发标志，emit 交给消息泵。去重语义是这里的核心：
    回调连续触发时（同一批点击）只能投一次唤醒消息、只能 emit 一次。 */
    #[test]
    fn pending_flag_dedupes_burst_clicks() {
        let flag = AtomicBool::new(false);
        // 第一次：需要唤醒泵。
        assert!(raise_pending(&flag));
        // 后续几下：标志已置位，不再投唤醒消息（事件早已排在泵里）。
        assert!(!raise_pending(&flag));
        assert!(!raise_pending(&flag));
        // 泵取走一次 → 只 emit 一次。
        assert!(take_pending(&flag));
        assert!(!take_pending(&flag));
        // 取走之后再来点击：重新需要唤醒。
        assert!(raise_pending(&flag));
        assert!(take_pending(&flag));
    }

    #[test]
    fn hwnd_snapshot_is_lock_free_and_bounded() {
        // 记账集合 → 无锁快照：命中集合内句柄为「岛内」，其余一律岛外。
        publish_wanted_hwnds(&[0x1111, 0x2222]);
        assert!(wanted_hwnd(0x1111));
        assert!(wanted_hwnd(0x2222));
        assert!(!wanted_hwnd(0x3333));
        // 0 是空槽语义，任何情况下都不得命中（否则所有点击都成「岛内」）。
        assert!(!wanted_hwnd(0));
        // 集合缩短时尾部槽位必须被清掉，不能残留上一轮的句柄。
        publish_wanted_hwnds(&[0x1111]);
        assert!(wanted_hwnd(0x1111));
        assert!(!wanted_hwnd(0x2222));
        // 全部收起：空快照。
        publish_wanted_hwnds(&[]);
        assert!(!wanted_hwnd(0x1111));
        // 超过槽位上限时只保留前 N 个，不 panic。
        let many: Vec<isize> = (1..=(super::SNAPSHOT_SLOTS as isize + 4)).collect();
        publish_wanted_hwnds(&many);
        assert!(wanted_hwnd(1));
        assert!(!wanted_hwnd(super::SNAPSHOT_SLOTS as isize + 4));
        publish_wanted_hwnds(&[]);
    }

    /* P1-A：空闲卸钩状态机（纯函数）。关闭后不能立刻卸（30s 内再展开要保持
    幂等），也不能永远不卸；到期前被重新启用必须保留钩子。 */
    #[cfg(windows)]
    #[test]
    fn idle_unhook_state_machine() {
        use super::win::{idle_expiry_unhooks, reconcile_action, ReconcileAction};
        // 启用：确保安装（已装时同一分支内部跳过，幂等）。
        assert_eq!(
            reconcile_action(true, false),
            ReconcileAction::EnsureInstalled
        );
        assert_eq!(
            reconcile_action(true, true),
            ReconcileAction::EnsureInstalled
        );
        // 关闭：钩子还在 → 起空闲计时；已卸 → 线程常驻空等。
        assert_eq!(
            reconcile_action(false, true),
            ReconcileAction::StartIdleTimer
        );
        assert_eq!(reconcile_action(false, false), ReconcileAction::Idle);
        // 到期：仍关闭才真卸；期间重新启用则保留。
        assert!(idle_expiry_unhooks(false, true));
        assert!(!idle_expiry_unhooks(true, true), "重新启用必须保留钩子");
        assert!(!idle_expiry_unhooks(false, false), "已卸则无事可做");
        assert!(!idle_expiry_unhooks(true, false));
    }

    #[test]
    fn pending_flag_is_atomic_across_threads() {
        use std::sync::atomic::AtomicUsize;
        use std::sync::Arc;
        // 多线程同时置位：只有**一个**线程拿到「需要唤醒」，其余合并到同一
        // 待发标志（否则并发点击会投出多条唤醒消息 / 多次 emit）。
        let flag = Arc::new(AtomicBool::new(false));
        let wakeups = Arc::new(AtomicUsize::new(0));
        let mut handles = Vec::new();
        for _ in 0..8 {
            let f = Arc::clone(&flag);
            let w = Arc::clone(&wakeups);
            handles.push(std::thread::spawn(move || {
                if raise_pending(&f) {
                    w.fetch_add(1, Ordering::SeqCst);
                }
            }));
        }
        for h in handles {
            h.join().unwrap();
        }
        assert_eq!(wakeups.load(Ordering::SeqCst), 1, "只允许一次唤醒消息");
        assert!(flag.load(Ordering::SeqCst));
        assert!(take_pending(&flag));
        assert!(!take_pending(&flag));
    }
}
