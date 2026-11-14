//! 让小组件层「属于桌面」——点「显示桌面」后整层留在原地。
//!
//! ## 真正的机制（2026-10-17 在真机上逐步实测确认）
//!
//! 点任务栏右下角 / Win+D 时，shell **不是**最小化窗口，而是把桌面 `Progman`
//! 在整个 Z 序里**提升到接近顶部**（实测：idx 416 → 36），于是桌面盖住了一切。
//! 小组件窗口自己**没有收到任何消息**（它没动，动的是桌面），所以：
//!
//! - 只拦 `WM_WINDOWPOSCHANGING` 没用——消息根本不来；
//! - 拦 `WM_SYSCOMMAND/SC_MINIMIZE` 也没用——实测 widget 从没进过图标态
//!   （`IsIconic` 全程 false）；
//! - 唯一可行的做法是**主动发现「桌面跑到我上面了」然后把自己拉回桌面正上方**。
//!
//! 好消息是不必轮询：`SetWinEventHook(EVENT_OBJECT_REORDER)` 会在顶层 Z 序重排
//! 时对桌面窗口（`#32769`）派发事件，实测 Win+D 的两次动作各触发一组。用它做
//! 触发源，零轮询、零 CPU 空转。
//!
//! ## `hWndInsertAfter` 的方向（别背文档，会记反）
//!
//! MSDN 写的是 "the window to **precede** the positioned window"，实测是：
//! `SetWindowPos(A, insertAfter = B)` 把 **A 放到 B 之下**。所以要让 widget 紧贴
//! 桌面**之上**，必须传 **Progman 上方那一格**（`GetWindow(progman, GW_HWNDPREV)`），
//! 传 Progman 本身会把小组件压到桌面下面。
//!
//! 调用线程：`install` / `detach` 必须在窗口所属线程（Tauri 主线程）调用，
//! `SetWindowSubclass` 与 `SetWinEventHook` 都要求该线程有消息循环。

use std::sync::Mutex;

/// 锚定方式。同时也作为 subclass 的 refData 存储（0 表示已解除）。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum AnchorMode {
    /// 贴桌面：Z 序锚在 `Progman` 正上方 + 拒绝最小化。
    Desktop = 1,
    /// 只拒绝最小化（topmost 层用，Z 序由 `always_on_top` 管）。
    TopmostOnly = 2,
}

/// 已注册的 widget 窗口（`HWND` 的 isize 形式）：Z 序被桌面顶掉时要靠它找回。
static TRACKED: Mutex<Vec<isize>> = Mutex::new(Vec::new());

#[cfg(windows)]
mod imp {
    use core::ffi::c_void;

    use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
    use windows::Win32::UI::Accessibility::{SetWinEventHook, HWINEVENTHOOK};
    use windows::Win32::UI::Shell::{DefSubclassProc, GetWindowSubclass, SetWindowSubclass};
    use windows::Win32::UI::WindowsAndMessaging::{
        GetDesktopWindow, GetWindow, IsWindow, SetWindowPos, GW_HWNDNEXT, GW_HWNDPREV, HWND_TOP,
        HWND_TOPMOST, SC_MINIMIZE, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOOWNERZORDER, SWP_NOSIZE,
        SWP_NOZORDER, WINDOWPOS, WINEVENT_OUTOFCONTEXT, WM_STYLECHANGED, WM_SYSCOMMAND,
        WM_WINDOWPOSCHANGING,
    };

    use super::{AnchorMode, TRACKED};

    /// subclass 标识：同 id 重复 `SetWindowSubclass` 会原位替换，天然幂等。
    const SUBCLASS_ID: usize = 0x5645_4C41; // "VELA"
    /// `EVENT_OBJECT_REORDER`
    const EVENT_OBJECT_REORDER: u32 = 0x8004;
    /// 距离桌面多少格以内算「位置正常」。桌面正上方常驻一组 owner 窗口
    /// （输入法 / 托盘宿主，实测本机 4~8 格），留一点余量；而窗口被顶到全屏
    /// 上层时 gap 会有几百，一判就出来。
    const NEAR_DESKTOP_GAP: usize = 20;

    /// `Progman` 句柄缓存。explorer 重启后旧句柄失效，取值时用 `IsWindow` 校验。
    static PROGMAN: std::sync::atomic::AtomicIsize = std::sync::atomic::AtomicIsize::new(0);

    fn refresh_progman() -> HWND {
        let found = crate::win_shell::find_desktop().unwrap_or_default();
        PROGMAN.store(found.0 as isize, std::sync::atomic::Ordering::Relaxed);
        found
    }

    fn progman() -> HWND {
        let cached = PROGMAN.load(std::sync::atomic::Ordering::Relaxed);
        if cached != 0 {
            let hwnd = HWND(cached as *mut c_void);
            if unsafe { IsWindow(Some(hwnd)).as_bool() } {
                return hwnd;
            }
        }
        refresh_progman()
    }

    /// 算出「插到谁下面」才能紧贴桌面之上。
    ///
    /// 返回 `None` 表示当前已经在正确位置（Progman 上方第一个就是自己），
    /// 此时**不能**改写插入点——否则会把自己顶到全屏最上、盖住所有普通窗口。
    pub(super) unsafe fn insert_after_desktop(hwnd: HWND) -> Option<HWND> {
        let desktop = progman();
        if desktop.0.is_null() {
            return None;
        }
        match GetWindow(desktop, GW_HWNDPREV) {
            Ok(above) if !above.0.is_null() => {
                if above == hwnd {
                    None
                } else {
                    Some(above)
                }
            }
            // 桌面已经是最顶（没有别的普通窗口），widget 就放最上面。
            _ => Some(HWND_TOP),
        }
    }

    fn mode_of(hwnd: HWND) -> u8 {
        let mut refdata: usize = 0;
        let found = unsafe {
            GetWindowSubclass(
                hwnd,
                Some(anchor_proc),
                SUBCLASS_ID,
                Some(&mut refdata as *mut usize),
            )
        };
        if found.as_bool() {
            refdata as u8
        } else {
            0
        }
    }

    pub(super) fn is_attached(hwnd: HWND) -> bool {
        mode_of(hwnd) != 0
    }

    /// `WM_SYSCOMMAND` 的命令号占高 12 位，低 4 位由系统保留。
    pub(super) fn is_minimize_command(id: usize) -> bool {
        (id & 0xFFF0) == SC_MINIMIZE as usize
    }

    /// `hwnd` 在 `target` 上方第几格；`None` 表示在 target 之下（被盖住）。
    ///
    /// 不能要求「紧贴」（gap == 0）：桌面正上方常常是一组 owner 窗口
    /// （输入法/托盘宿主等，实测机器上是 pid 3404 的 4 个窗口），
    /// `SetWindowPos` 没法插进 owner 组内部，系统会把窗口退到整组上方。
    /// 所以判据放宽成「gap 不超过一个阈值」。
    unsafe fn gap_to(hwnd: HWND, target: HWND) -> Option<usize> {
        let mut cur = hwnd;
        for i in 0..2000usize {
            match GetWindow(cur, GW_HWNDNEXT) {
                Ok(next) if !next.0.is_null() => {
                    if next == target {
                        return Some(i);
                    }
                    cur = next;
                }
                _ => return None,
            }
        }
        None
    }

    /// 把所有 widget 重新贴回桌面之上。
    ///
    /// 判据不是「是否在桌面之上」而是「距离桌面是否够近」——只判前者的话，
    /// 桌面被顶到最前时把 widget 拉到桌面上面，等用户再按一次 Win+D 桌面退回
    /// 底部，widget 会孤零零停在全屏最上层，反而盖住所有应用。
    ///
    /// **不加时间去重**：判据本身就是幂等的（修好后 gap 立刻满足，后续事件直接
    /// 跳过），而按时间去重会在「刚在别处点过窗口」之后把 Win+D 的第一批事件
    /// 吞掉，逼它等到第二批才纠正——那正是肉眼能看到的一帧闪烁。
    pub(super) unsafe fn refix_all() {
        let desktop = progman();
        if desktop.0.is_null() {
            return;
        }
        let tracked = TRACKED
            .lock()
            .map(|g| g.clone())
            .unwrap_or_else(|p| p.into_inner().clone());

        /* 顺带清理：窗口因拔屏/热插拔被销毁时只会失效、不会走 detach()，此前
        TRACKED 会永久累积死 HWND——句柄一旦被系统复用给别的窗口，理论上存在
        被误调 Z 序的可能。这里按「存活且仍附着」重建追踪表（detach 过的窗口
        mode 为 0，随之剔除，与 untrack 语义一致）。 */
        let mut kept: Vec<isize> = Vec::with_capacity(tracked.len());
        for raw in tracked {
            let hwnd = HWND(raw as *mut c_void);
            if !IsWindow(Some(hwnd)).as_bool() {
                continue;
            }
            let mode = mode_of(hwnd);
            if mode == 0 {
                continue; // 已 detach：不再追踪
            }
            kept.push(raw);
            if mode != AnchorMode::Desktop as u8 {
                continue; // topmost 层，别抢它的层级
            }
            if matches!(gap_to(hwnd, desktop), Some(g) if g <= NEAR_DESKTOP_GAP) {
                continue;
            }
            let after = match GetWindow(desktop, GW_HWNDPREV) {
                Ok(a) if !a.0.is_null() => a,
                _ => HWND_TOP,
            };
            log::debug!("desktop_anchor: 小组件脱离桌面层，重新贴回");
            let _ = SetWindowPos(
                hwnd,
                Some(after),
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER,
            );
        }
        let mut g = TRACKED.lock().unwrap_or_else(|p| p.into_inner());
        if g.len() != kept.len() || g.iter().zip(kept.iter()).any(|(a, b)| a != b) {
            *g = kept;
        }
    }

    unsafe extern "system" fn reorder_proc(
        _hook: HWINEVENTHOOK,
        _event: u32,
        hwnd: HWND,
        _id_object: i32,
        _id_child: i32,
        _thread: u32,
        _time: u32,
    ) {
        // 只认桌面根窗口（类名 #32769）的重排；其他窗口的重排与我们无关。
        if hwnd != GetDesktopWindow() {
            return;
        }
        /* RW-10：`extern "system"` 回调里 panic 会 **abort 整个进程**（不是只让
        本次重排失败）。refix_all 里有 TRACKED 的锁、多次 FFI、日志格式化与
        HWND 校验，任何一处意外都得兜住——照 widget.rs 的 hook_proc 范式包
        catch_unwind，失败即「本次不纠正」，下一个重排事件会再试。 */
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| unsafe {
            refix_all();
        }));
    }

    /// 装一次全局 Z 序重排钩子。重复调用是安全的（成功安装后置位，后续直接返回）。
    ///
    /// 用 `AtomicBool` 而非 `OnceLock`：`OnceLock` 会把「首次失败」也固化，
    /// 之后整个进程生命周期都不再重试，自动复位静默失效——安装失败（极罕见）
    /// 时这里不置位，下一次 `install()` 仍会重试。
    pub(super) fn ensure_reorder_hook() {
        use std::sync::atomic::Ordering;
        static INSTALLED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
        if INSTALLED.load(Ordering::Relaxed) {
            return;
        }
        unsafe {
            let hook = SetWinEventHook(
                EVENT_OBJECT_REORDER,
                EVENT_OBJECT_REORDER,
                None,
                Some(reorder_proc),
                0,
                0,
                // OUTOFCONTEXT：回调派发到本线程消息循环，不需要注入 DLL。
                WINEVENT_OUTOFCONTEXT,
            );
            if hook.is_invalid() {
                log::warn!("desktop_anchor: SetWinEventHook 失败，桌面被顶起后无法自动复位");
            } else {
                INSTALLED.store(true, Ordering::Relaxed);
                log::info!("desktop_anchor: Z 序重排钩子已安装");
            }
        }
    }

    pub(super) unsafe extern "system" fn anchor_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        _id: usize,
        refdata: usize,
    ) -> LRESULT {
        /* P3-02：这是全仓调用频率最高的 `extern "system"` 回调——panic 会
        **abort 整个进程**（不是只让本次定位失败），与 RW-10 对
        `reorder_proc` 的处置同口径。`insert_after_desktop` 里有 TRACKED 锁、
        多次 FFI 与 HWND 校验，任何意外都要兜住：失败 = 本次不纠正（下一个
        WM_WINDOWPOSCHANGING 会再试），窗口处理照常交给默认过程。 */
        let swallow = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| match msg {
            WM_WINDOWPOSCHANGING => {
                if refdata == AnchorMode::Desktop as usize && lparam.0 != 0 {
                    // SAFETY: 该消息的 lparam 恒为可写的 WINDOWPOS 指针，窗口过程
                    // 修改其字段是文档规定的用法（拦截/改写本次定位请求）。
                    let pos = &mut *(lparam.0 as *mut WINDOWPOS);
                    if !pos.flags.contains(SWP_NOZORDER) {
                        if let Some(after) = insert_after_desktop(hwnd) {
                            pos.hwndInsertAfter = after;
                        }
                    }
                }
                false
            }
            // 吞掉最小化：Alt+Space 菜单等走这条（Win+D 不走，见模块注释）。
            WM_SYSCOMMAND if is_minimize_command(wparam.0) => true,
            /* tao 的 apply_diff 每次样式变化都整包重写 GWL_EXSTYLE（点击穿透
            开关 / always_on_top / 隐藏显示…），不跟踪 WS_EX_TOOLWINDOW——
            不在这里补回去，Wallpaper Engine 兼容位在鼠标第一次进出交互区
            时就被抹掉。ensure_tool_window 幂等：补写引发的嵌套
            WM_STYLECHANGED 读到位已存在，直接返回。 */
            WM_STYLECHANGED => {
                crate::wallpaper_compat::ensure_tool_window(hwnd);
                false
            }
            _ => false,
        }))
        .unwrap_or(false);
        if swallow {
            return LRESULT(0);
        }
        DefSubclassProc(hwnd, msg, wparam, lparam)
    }

    pub(super) unsafe fn apply(hwnd: HWND, mode: AnchorMode) {
        if !SetWindowSubclass(hwnd, Some(anchor_proc), SUBCLASS_ID, mode as usize).as_bool() {
            log::warn!("desktop_anchor: SetWindowSubclass 失败，跳过锚定");
            return;
        }
        snap(hwnd, mode);
    }

    pub(super) unsafe fn snap(hwnd: HWND, mode: AnchorMode) {
        let after = match mode {
            AnchorMode::Desktop => match insert_after_desktop(hwnd) {
                Some(after) => after,
                None => return, // 已在桌面正上方，别动
            },
            AnchorMode::TopmostOnly => HWND_TOPMOST,
        };
        let _ = SetWindowPos(
            hwnd,
            Some(after),
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER,
        );
    }

    pub(super) unsafe fn clear(hwnd: HWND) {
        // refData 置 0 = 不再改写 Z 序；subclass 留着继续拦最小化。
        let _ = SetWindowSubclass(hwnd, Some(anchor_proc), SUBCLASS_ID, 0);
    }
}

fn track(hwnd_raw: isize) {
    let mut g = TRACKED.lock().unwrap_or_else(|p| p.into_inner());
    if !g.contains(&hwnd_raw) {
        g.push(hwnd_raw);
    }
}

fn untrack(hwnd_raw: isize) {
    let mut g = TRACKED.lock().unwrap_or_else(|p| p.into_inner());
    g.retain(|&x| x != hwnd_raw);
}

/// 安装锚定。可重复调用（幂等）：重装会刷新模式并立即重新贴一次。
pub fn install(win: &tauri::WebviewWindow, mode: AnchorMode) {
    #[cfg(windows)]
    {
        if let Ok(hwnd) = win.hwnd() {
            // SAFETY: hwnd 来自 Tauri 持有的活窗口，且调用方保证在主线程
            // （SetWindowSubclass / SetWinEventHook 都要求窗口线程带消息循环）。
            unsafe {
                imp::apply(hwnd, mode);
                imp::ensure_reorder_hook();
            }
            track(hwnd.0 as isize);
            log::info!("desktop_anchor: {} 锚定完成 ({mode:?})", win.label());
        }
    }
    #[cfg(not(windows))]
    let _ = (win, mode);
}

/// 解除桌面锚定（临时置顶窗口前调用）：不再改写 Z 序，也不再参与自动复位。
pub fn detach(win: &tauri::WebviewWindow) {
    #[cfg(windows)]
    {
        if let Ok(hwnd) = win.hwnd() {
            // SAFETY: 同上，主线程 + 活跃窗口。
            unsafe { imp::clear(hwnd) };
            untrack(hwnd.0 as isize);
        }
    }
    #[cfg(not(windows))]
    let _ = win;
}

/// 重新贴回桌面正上方（explorer 重启、分辨率变化、显示层之后调用）。
///
/// 已 [`detach`] 的窗口跳过——命令面板呼出期间主窗口正临时驻留置顶带，
/// 这时把它抢回桌面会把面板重新塞回所有应用底下。
pub fn resnap(win: &tauri::WebviewWindow, mode: AnchorMode) {
    #[cfg(windows)]
    {
        if let Ok(hwnd) = win.hwnd() {
            // SAFETY: 同上。
            unsafe {
                if imp::is_attached(hwnd) {
                    imp::snap(hwnd, mode);
                }
            }
        }
    }
    #[cfg(not(windows))]
    let _ = (win, mode);
}

#[cfg(all(test, windows))]
mod tests {
    use super::imp::is_minimize_command;

    #[test]
    fn minimize_command_masks_reserved_bits() {
        // shell 可能把鼠标坐标之类的低位塞进 wParam，命令号只看高 12 位。
        assert!(is_minimize_command(0xF020));
        assert!(is_minimize_command(0xF020 | 0x0008));
        assert!(!is_minimize_command(0xF030)); // SC_MAXIMIZE
        assert!(!is_minimize_command(0xF060)); // SC_CLOSE
        assert!(!is_minimize_command(0xF120)); // SC_RESTORE
    }
}
