//

use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use tauri::AppHandle;
use windows::Win32::Foundation::{LPARAM, LRESULT, WPARAM};

/// 双击判定窗口（ms）。
const DOUBLE_TAP_WINDOW_MS: u64 = 350;
/// 持续关闭这么多个复查周期（2s/次）后真正卸钩（B-1/D-8：默认关的功能
/// 不该常驻系统键盘钩子；短暂抖动不反复装卸）。
const UNHOOK_AFTER_DISABLED_TICKS: u32 = 5;

static APP: OnceLock<AppHandle> = OnceLock::new();
static ENABLED: AtomicBool = AtomicBool::new(false);
/// 触发键族：0 = "ctrl"，1 = "alt"（钩子回调零锁读取，B-1）。
static KEY_KIND: AtomicU8 = AtomicU8::new(0);
/// 钩子线程句柄（Some = 已安装）。装卸都走这把锁，杜绝双钩竞态。
static HOOK_THREAD: Mutex<Option<std::thread::JoinHandle<()>>> = Mutex::new(None);

/// 键族编码。纯函数。
pub fn key_kind_code(kind: &str) -> u8 {
    if kind.eq_ignore_ascii_case("alt") {
        1
    } else {
        0
    }
}

/// 键族解码（0=ctrl 1=alt）。纯函数。
pub fn key_kind_of(code: u8) -> &'static str {
    if code == 1 {
        "alt"
    } else {
        "ctrl"
    }
}

/// 进程启动时预埋 AppHandle + 配置刷新线程（lib.rs setup 调用）。
/// B-1/D-8：钩子不再无条件安装——首次读到 enabled=true 才装；持续关闭
/// 一段时间后卸载（此前默认关也在启动时装上 WH_KEYBOARD_LL，全系统
/// 每次按键都路过本进程回调）。
pub fn init(app: AppHandle) {
    let _ = APP.set(app.clone());
    std::thread::Builder::new()
        .name("double-tap-config".into())
        .spawn(move || {
            let mut disabled_ticks: u32 = 0;
            loop {
                // P1-2（missed-wakeup）：代数先于配置读取——变更若落在「读取
                // 之后、进入等待之前」，wait_for_change_since 立即返回。
                let seen = crate::settings_mirror::generation();
                let (enabled, kind) = read_config(&app);
                ENABLED.store(enabled, Ordering::SeqCst);
                KEY_KIND.store(kind, Ordering::SeqCst);
                if enabled {
                    install_hook_once();
                    disabled_ticks = 0;
                } else {
                    disabled_ticks = disabled_ticks.saturating_add(1);
                    if disabled_ticks >= UNHOOK_AFTER_DISABLED_TICKS {
                        request_unhook();
                        disabled_ticks = 0;
                    }
                }
                // B-2：变更即醒（写路径广播），禁用态 2s 兜底（驱动卸钩计时）、
                // 启用态 30s 兜底——替代每 2s 的 SQLite 轮询。
                let fallback = if enabled { 30_000 } else { 2_000 };
                crate::settings_mirror::wait_for_change_since(
                    seen,
                    Duration::from_millis(fallback),
                );
            }
        })
        .ok();
}

/// 触发键归一（"ctrl" / "alt"；坏值回 ctrl）。纯函数，单测覆盖。
pub fn normalize_key(kind: &str) -> &'static str {
    if kind.eq_ignore_ascii_case("alt") {
        "alt"
    } else {
        "ctrl"
    }
}

/// 键值是否属于某键族的左右修饰键。纯函数，单测覆盖。
pub fn is_family_modifier(vk: u32, family: &str) -> bool {
    match family {
        "alt" => vk == 0xA4 || vk == 0xA5, // VK_LMENU / VK_RMENU
        _ => vk == 0xA2 || vk == 0xA3,     // VK_LCONTROL / VK_RCONTROL
    }
}

fn read_config(app: &AppHandle) -> (bool, u8) {
    let dt = crate::settings_mirror::view(app).general.double_tap_summon;
    let kind = if dt.key.is_empty() {
        0
    } else {
        key_kind_code(normalize_key(&dt.key))
    };
    (dt.enabled, kind)
}

/* ------------------------------ 键盘钩子 ------------------------------ */

/// 双击候选（钩子线程私有，thread_local）。
struct TapState {
    last_press: Instant,
    /// 上一次该族事件是抬起（防自动重复）。
    last_was_up: bool,
}

#[cfg(windows)]
mod win {
    use super::*;

    use windows::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, DispatchMessageW, GetMessageW, SetWindowsHookExW, TranslateMessage, HHOOK,
        KBDLLHOOKSTRUCT, MSG, WH_KEYBOARD_LL, WM_KEYDOWN, WM_KEYUP, WM_SYSKEYDOWN, WM_SYSKEYUP,
    };

    thread_local! {
        static TAP: std::cell::RefCell<Option<TapState>> = const { std::cell::RefCell::new(None) };
    }

    unsafe extern "system" fn kbd_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        if !super::ENABLED.load(Ordering::Acquire) || code < 0 {
            return CallNextHookEx(None, code, wparam, lparam);
        }
        // N-8(P3)：panic 穿越 extern "system" 钩子回调是 UB——对齐 global_input
        // /widget 钩子已设防的基线，处理体包 catch_unwind（现实 panic 面近零，
        // 纯护栏统一）。
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let msg = wparam.0 as u32;
            if matches!(msg, WM_KEYDOWN | WM_KEYUP | WM_SYSKEYDOWN | WM_SYSKEYUP) {
                let info = lparam.0 as *const KBDLLHOOKSTRUCT;
                if !info.is_null() {
                    let vk = (*info).vkCode;
                    let down = matches!(msg, WM_KEYDOWN | WM_SYSKEYDOWN);
                    // B-1：钩子回调内零锁——键族经 AtomicU8 缓存读取。
                    let family = super::key_kind_of(super::KEY_KIND.load(Ordering::Relaxed));
                    if is_family_modifier(vk, family) {
                        handle_family_event(down);
                    } else {
                        // 任何其它键打断候选。
                        TAP.with(|t| *t.borrow_mut() = None);
                    }
                }
            }
        }));
        CallNextHookEx(None, code, wparam, lparam)
    }

    fn handle_family_event(down: bool) {
        let now = Instant::now();
        TAP.with(|t| {
            let mut guard = t.borrow_mut();
            match (&mut *guard, down) {
                (Some(state), true) => {
                    if state.last_was_up
                        && now.duration_since(state.last_press).as_millis() as u64
                            <= DOUBLE_TAP_WINDOW_MS
                    {
                        // 双击成立：清候选 + 分派（重活丢线程，钩子回调不阻塞）。
                        *guard = None;
                        if let Some(app) = super::APP.get() {
                            let app = app.clone();
                            std::thread::Builder::new()
                                .name("double-tap-dispatch".into())
                                .spawn(move || {
                                    crate::game::capture_foreground_snapshot();
                                    if crate::shortcuts::wake_blacklisted(&app) {
                                        return;
                                    }
                                    crate::shortcuts::dispatch(&app, "toggle-palette");
                                })
                                .ok();
                        }
                    } else {
                        state.last_press = now;
                        state.last_was_up = false;
                    }
                }
                (Some(state), false) => {
                    state.last_was_up = true;
                }
                (None, true) => {
                    *guard = Some(TapState {
                        last_press: now,
                        last_was_up: false,
                    });
                }
                (None, false) => {}
            }
        });
    }

    /// 钩子线程 id（0 = 未安装）：卸钩时向它投递 WM_QUIT。
    pub(super) static HOOK_TID: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

    pub fn hook_thread() {
        unsafe {
            use windows::Win32::System::Threading::GetCurrentThreadId;
            HOOK_TID.store(GetCurrentThreadId(), Ordering::Release);
            let hook: HHOOK = match SetWindowsHookExW(WH_KEYBOARD_LL, Some(kbd_proc), None, 0) {
                Ok(h) => h,
                Err(e) => {
                    log::warn!("double_tap: SetWindowsHookExW(WH_KEYBOARD_LL) failed: {e}");
                    // P3-17：线程即将结束，必须把 tid 归零——否则 `request_unhook`
                    // 会把 WM_QUIT 投给「已被系统回收、可能被其它线程复用」的 tid。
                    HOOK_TID.store(0, Ordering::Release);
                    return;
                }
            };
            log::info!("double_tap: WH_KEYBOARD_LL hook installed");
            let mut msg = MSG::default();
            loop {
                let r = GetMessageW(&mut msg, None, 0, 0);
                // GetMessageW 出错返回 -1：as_bool() 对 -1 为真，旧判定会拿旧
                // msg 无限重复派发。0（WM_QUIT）与 -1（错误）都跳出循环。
                if r.0 == 0 || r.0 == -1 {
                    break;
                }
                if msg.message == 0x0012 {
                    break;
                }
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
            let _ = windows::Win32::UI::WindowsAndMessaging::UnhookWindowsHookEx(hook);
            HOOK_TID.store(0, Ordering::Release);
            log::info!("double_tap: hook removed");
        }
    }
}

/// 安装（或重装）钩子线程。平台无关：线程体内按 cfg 分派真实钩子实现，
/// 因此非 Windows 上也能安全走「装一个空线程再自摘」的同一路径。
fn install_hook_once() {
    let mut guard = HOOK_THREAD.lock().unwrap_or_else(|p| p.into_inner());
    // RS-04：登记位只认「活着的线程」。旧实现只要 `Some` 就直接 return，
    // 而 SetWindowsHookExW 失败会让线程立刻结束、JoinHandle 永远留着——
    // 启动期一次失败就让双击修饰键在整进程生命周期内静默失效。
    if hook_slot_busy(&mut guard) {
        return;
    }
    match std::thread::Builder::new()
        .name("double-tap-kbd-hook".into())
        .spawn(hook_entry)
    {
        Ok(h) => *guard = Some(h),
        Err(e) => log::warn!("double_tap: spawn hook thread failed: {e}"),
    }
}

/// 钩子线程体：平台钩子 + **退出自摘除登记位**（RS-04，照
/// `global_input.rs` 范式）。安装失败即 return 也会走到自摘除，下一次
/// enabled=true 的配置刷新自然重装。
fn hook_entry() {
    #[cfg(windows)]
    win::hook_thread();
    detach_slot_on_exit();
}

/// RS-04：登记位是否被「活线程」占着。返回 true = 不必重装；
/// 返回 false = 空位，或占位线程已结束（安装失败 / 被系统摘钩）——
/// 后者顺手 take + join 回收，放行重装。
fn hook_slot_busy(slot: &mut Option<std::thread::JoinHandle<()>>) -> bool {
    let finished = match slot.as_ref() {
        None => return false,
        Some(h) => h.is_finished(),
    };
    if !finished {
        return true;
    }
    if let Some(h) = slot.take() {
        // 线程已结束：join 立即返回，仅回收资源。
        let _ = h.join();
    }
    false
}

/// RS-04：线程体结束处自摘登记位。有界重试的原因：父线程「spawn 后写登记
/// 位」期间持着这把锁，与线程体的自摘除会短暂撞车；长时间拿不到锁说明
/// `request_unhook` 正持锁 join 本线程——它已经 take 掉登记位，无需再清。
fn detach_slot_on_exit() {
    for _ in 0..20 {
        if let Ok(mut slot) = HOOK_THREAD.try_lock() {
            *slot = None;
            return;
        }
        std::thread::sleep(Duration::from_millis(2));
    }
}

/// 请求卸钩：向钩子线程投 WM_QUIT 并等它退出（持锁期间完成，杜绝
/// 「旧钩未拆新钩已装」的双回调窗口）。
fn request_unhook() {
    let mut guard = HOOK_THREAD.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(handle) = guard.take() {
        #[cfg(windows)]
        {
            // P3-17：线程已结束（安装失败 / 被系统摘钩）时不再投 WM_QUIT——
            // 那个 tid 可能已被其它线程复用，投递会误杀无关线程的消息循环。
            let tid = win::HOOK_TID.load(Ordering::Acquire);
            if tid != 0 && !handle.is_finished() {
                unsafe {
                    use windows::Win32::UI::WindowsAndMessaging::PostThreadMessageW;
                    let _ = PostThreadMessageW(tid, 0x0012, WPARAM(0), LPARAM(0));
                }
            }
        }
        let _ = handle.join();
        log::info!("double_tap: keyboard hook uninstalled (feature disabled)");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn key_families() {
        assert!(is_family_modifier(0xA2, "ctrl"));
        assert!(is_family_modifier(0xA3, "ctrl"));
        assert!(!is_family_modifier(0xA4, "ctrl"));
        assert!(is_family_modifier(0xA4, "alt"));
        assert!(is_family_modifier(0xA5, "alt"));
        assert!(!is_family_modifier(0xA2, "alt"));
        assert!(!is_family_modifier(0x41, "ctrl"));
    }

    #[test]
    fn normalize() {
        assert_eq!(normalize_key("alt"), "alt");
        assert_eq!(normalize_key("ALT"), "alt");
        assert_eq!(normalize_key("ctrl"), "ctrl");
        assert_eq!(normalize_key("junk"), "ctrl");
    }

    /// RS-04：安装失败（线程立刻结束）后登记位必须让位，下一次刷新能重新
    /// 尝试安装——旧实现只要登记位非空就 return，功能永久失效。
    #[test]
    fn dead_hook_slot_allows_reinstall() {
        let mut slot: Option<std::thread::JoinHandle<()>> = None;
        // 空位：可以安装。
        assert!(!hook_slot_busy(&mut slot));

        // 活线程占位：不重复安装（避免双钩）。
        let (tx, rx) = std::sync::mpsc::channel::<()>();
        let live = std::thread::spawn(move || {
            let _ = rx.recv();
        });
        slot = Some(live);
        assert!(hook_slot_busy(&mut slot));

        // 线程已结束（= SetWindowsHookExW 失败后 return / 被系统摘钩）：
        // 判定为可重装，并顺手摘除死句柄。
        let dead = std::thread::spawn(|| {});
        while !dead.is_finished() {
            std::thread::yield_now();
        }
        slot = Some(dead);
        assert!(!hook_slot_busy(&mut slot));
        assert!(slot.is_none(), "死句柄应被 take 掉");
        // 摘除后再次判定仍是「可安装」，即重装路径畅通。
        assert!(!hook_slot_busy(&mut slot));
        // 放行上面那个活线程退出（rx 随槽位一起被 drop 时它也会自行结束）。
        let _ = tx.send(());
    }
}
