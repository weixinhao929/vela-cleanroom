//! OS 拖放目标补注册（widget 层「桌面文件拖入恒显禁止光标」修复）。
//!
//! 根因：wry 创建 webview 的那一刻，用 EnumChildWindows 把自研 IDropTarget
//! 注册到**当时已存在**的 WebView2 子窗口（Chrome_WidgetWin_0），同时以
//! SetAllowExternalDrop(false) 禁掉 WebView2 自有的外部拖放处理。而 OLE
//! 拖拽实际命中的是 WebView2 树的**最深**窗口（Chrome_WidgetWin_1 /
//! Chrome_RenderWidgetHostHWND），它们由浏览器进程在首帧渲染阶段才创建，
//! 晚于 wry 的那次枚举。拖拽命中这些「没有 wry 注册」的窗口时：
//!   • 无任何 IDropTarget → DoDragDrop 判定无放置目标 → 禁止光标；
//!   • WebView2 自有注册（渲染进程重建后恢复）→ 已被 AllowExternalDrop=false
//!     禁用 → 同样禁止光标。
//! 表现即：点击穿透钩子已把窗口翻转为可交互（点击一切正常），但拖放恒
//! 被拒绝——两条路径完全独立，互不影响。
//!
//! 修复：给本窗口树的全部后代补拖放注册。**文件拖拽**（CF_HDROP）转交 wry
//! 注册在 Chrome_WidgetWin_0 上的同一 IDropTarget（走 Tauri drag-drop →
//! use-os-file-drop 链路）。同一 COM 对象注册到多个 HWND 合法（每个 HWND
//! 独立 AddRef/Release）；wry DragDropTarget 的坐标换算以 Chrome_WidgetWin_0
//! 为基准，而 WebView2 窗口树各层矩形一致、client 原点重合，坐标语义不变。
//!
//! **非文件数据**（页内 HTML5 拖拽：任务排序 / 便签排序 / 视图重排 / 面板
//! 载荷等）必须继续交给该窗口**原先注册**的目标——WebView2 自有 DropTarget
//! 会把拖拽数据喂回渲染进程、页面 dragover/drop 才能触发；wry 的 target 只认
//! CF_HDROP，若把原有注册整个顶掉，页内拖拽整族会「光标正常但放下去没反应」
//! （本模块早期版本的回归）。故每窗装一个 ComboTarget 做分发：数据带
//! CF_HDROP 走 wry 文件链路，否则转发原注册目标；窗口原本就没有注册的维持
//! 禁止光标，与修复前一致。
//!
//! 时机：页面 load 完成（此时深窗口树已就绪）+ 60s 周期兜底（覆盖渲染
//! 进程崩溃后窗口树重建、WebView2 重挂自有注册等漂移）。全部动作投递主
//! 线程——RegisterDragDrop 要求 STA，主线程已被 wry CoInitializeEx(STA)
//! 初始化，与 wry 自身的注册同线程同约束。
//!
//! 引用计数纪律（vela-20261010*.dmp 闪退教训）：从窗口属性表读出的
//! IDropTarget 指针是**借**的（所有权在 OLE 注册 / wry 的 drop_targets），
//! from_abi 包装不 AddRef、Drop 会 Release——结束必须 forget 或 clone 后
//! forget，否则稳态轮询每 60s 净减一个引用，耗尽后对象被释放而注册仍在，
//! 下一次触达即在 Release 的 lock xadd 上访问已释放内存。合法的引用只在
//! RegisterDragDrop 成功时增加（内部 AddRef），由 RevokeDragDrop / 窗口
//! 销毁释放。

/// OLE 拖放目标在窗口属性表里的固定键名（ole32 内部约定）。
#[cfg(windows)]
const DROP_TARGET_PROP: windows::core::PCWSTR = windows::core::w!("OleDropTargetInterface");

/// wry 注册 IDropTarget 的 WebView2 宿主窗口类名。
#[cfg(windows)]
const HOST_WINDOW_CLASS: &str = "Chrome_WidgetWin_0";

/// 补注册账本（hwnd → 本模块装的 IDropTarget 裸指针）的清理（纯函数，单测
/// 覆盖；RS-13）。
///
/// 账本此前只在「同一 hwnd 重新注册」时 `retain`，窗口销毁 / WebView2 渲染
/// 进程重建后条目永久残留：HWND 被系统复用给新窗口后，`patched` 里那一对
/// (hwnd, ptr) 会把它误判成「上一轮我们已经装过」，于是该窗口永远跳过补注册
/// ——真机表现「某个 widget 窗口拖入文件恒显禁止光标」。同时账本随运行时长
/// 单调增长。
///
/// 每次补注册前按 `alive`（真实存活判据，调用方传 `IsWindow`）清掉失效条目
/// 即可；返回被清理的条目数（诊断用）。
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
fn prune_ledger(entries: &mut Vec<(isize, isize)>, mut alive: impl FnMut(isize) -> bool) -> usize {
    let before = entries.len();
    entries.retain(|(hwnd, _)| alive(*hwnd));
    before - entries.len()
}

/// 从账本里摘掉一个窗口（窗口销毁通知到达时用；R5-12）。返回是否命中。
///
/// 摘除是**撤销注册的前置条件**：只有账本里记着「这个 hwnd 是我们注册的」，
/// 才允许对它调 `RevokeDragDrop`——否则会把 wry / WebView2 自己的注册撤掉。
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
fn take_patched(entries: &mut Vec<(isize, isize)>, hwnd: isize) -> bool {
    match entries.iter().position(|(h, _)| *h == hwnd) {
        Some(i) => {
            entries.swap_remove(i);
            true
        }
        None => false,
    }
}

/// 对全部 widget 层窗口执行一次拖放目标补注册。任意线程可调，实际动作
/// 投递主线程执行（STA 要求见模块注释）。返回 false = 投递失败（仅发生
/// 在 app 退出期）。
pub fn ensure_widget_drop_targets(app: &tauri::AppHandle) -> bool {
    #[cfg(windows)]
    {
        use tauri::Manager;
        let outer = app.clone();
        let inner = outer.clone();
        outer
            .run_on_main_thread(move || {
                for (label, w) in inner.webview_windows() {
                    if !label.starts_with("widget-") {
                        continue;
                    }
                    let Ok(hwnd) = w.hwnd() else {
                        continue;
                    };
                    // SAFETY: hwnd 来自 Tauri 持有的活窗口；枚举/属性读写/COM
                    // 注册均在主线程（STA）执行，符合 RegisterDragDrop 的线程
                    // 要求，与 wry 自身注册同线程。
                    unsafe { patch_drop_tree(hwnd) };
                }
            })
            .is_ok()
    }
    #[cfg(not(windows))]
    {
        let _ = app;
        true
    }
}

/// 启动 60s 周期兜底：渲染进程崩溃后 WebView2 会重建窗口树并恢复自有
/// （被禁用的）拖放注册，需要周期性补回 wry 的 target。进程生命期常驻。
pub fn spawn_drop_target_refresher(app: tauri::AppHandle) {
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_secs(60));
        // 投递失败只发生在 app 退出期，退出循环。
        if !ensure_widget_drop_targets(&app) {
            break;
        }
    });
}

#[cfg(windows)]
mod imp {
    use std::cell::Cell;
    use std::ptr;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Mutex;

    use windows::core::{implement, Interface, Ref, Type, BOOL};
    use windows::Win32::Foundation::{HANDLE, HWND, LPARAM, POINTL};
    use windows::Win32::System::Com::{IDataObject, DVASPECT_CONTENT, FORMATETC, TYMED_HGLOBAL};
    use windows::Win32::System::Ole::{
        IDropTarget, IDropTarget_Impl, OleInitialize, OleUninitialize, RegisterDragDrop,
        RevokeDragDrop, CF_HDROP, DROPEFFECT, DROPEFFECT_NONE,
    };
    use windows::Win32::System::SystemServices::MODIFIERKEYS_FLAGS;
    use windows::Win32::UI::Accessibility::{SetWinEventHook, UnhookWinEvent, HWINEVENTHOOK};
    use windows::Win32::UI::WindowsAndMessaging::{
        DispatchMessageW, EnumChildWindows, GetClassNameW, GetMessageW, GetPropW, IsWindow,
        TranslateMessage, CHILDID_SELF, EVENT_OBJECT_DESTROY, MSG, OBJID_WINDOW,
        WINEVENT_OUTOFCONTEXT,
    };

    use super::{take_patched, DROP_TARGET_PROP, HOST_WINDOW_CLASS};

    /// 枚举回调上下文：收集后代 HWND（EnumChildWindows 递归所有层）。
    struct EnumCtx {
        out: Vec<HWND>,
    }

    unsafe extern "system" fn collect_children(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let ctx = &mut *(lparam.0 as *mut EnumCtx);
        ctx.out.push(hwnd);
        true.into()
    }

    /// 一次拖拽会话内 ComboTarget 的分发路由（DragEnter 定下，Drop 复用）。
    #[derive(Clone, Copy, PartialEq, Eq)]
    enum Route {
        /// 非文件且无可转发目标：维持禁止光标。
        None,
        /// CF_HDROP 文件拖拽 → wry target（Tauri drag-drop 链路）。
        File,
        /// 页内 HTML5 / 其他数据 → 该窗口原有注册（WebView2 → 渲染进程）。
        Other,
    }

    /// 每窗分发器：文件走 wry，其余转发原注册目标（见模块注释）。
    #[implement(IDropTarget)]
    struct ComboTarget {
        file: IDropTarget,
        other: Option<IDropTarget>,
        route: Cell<Route>,
    }

    /// 数据对象是否提供 CF_HDROP（文件拖拽判据）。
    fn has_cf_hdrop(data: &Ref<'_, IDataObject>) -> bool {
        let Some(obj) = data.as_ref() else {
            return false;
        };
        let fmt = FORMATETC {
            cfFormat: CF_HDROP.0,
            ptd: ptr::null_mut(),
            dwAspect: DVASPECT_CONTENT.0,
            lindex: -1,
            tymed: TYMED_HGLOBAL.0 as u32,
        };
        // QueryGetData 只探格式，不取数据（GetData 会消费 medium）。
        unsafe { obj.QueryGetData(&fmt) }.is_ok()
    }

    impl IDropTarget_Impl for ComboTarget_Impl {
        fn DragEnter(
            &self,
            pdataobj: Ref<'_, IDataObject>,
            grfkeystate: MODIFIERKEYS_FLAGS,
            pt: &POINTL,
            pdweffect: *mut DROPEFFECT,
        ) -> windows::core::Result<()> {
            let route = if has_cf_hdrop(&pdataobj) {
                Route::File
            } else if self.other.is_some() {
                Route::Other
            } else {
                Route::None
            };
            self.route.set(route);
            unsafe {
                match route {
                    Route::File => {
                        self.file
                            .DragEnter(pdataobj.as_ref(), grfkeystate, *pt, pdweffect)
                    }
                    Route::Other => self
                        .other
                        .as_ref()
                        .expect("route=Other 仅在 other 存在时选中")
                        .DragEnter(pdataobj.as_ref(), grfkeystate, *pt, pdweffect),
                    Route::None => {
                        *pdweffect = DROPEFFECT_NONE;
                        Ok(())
                    }
                }
            }
        }

        fn DragOver(
            &self,
            grfkeystate: MODIFIERKEYS_FLAGS,
            pt: &POINTL,
            pdweffect: *mut DROPEFFECT,
        ) -> windows::core::Result<()> {
            unsafe {
                match self.route.get() {
                    Route::File => self.file.DragOver(grfkeystate, *pt, pdweffect),
                    Route::Other => self
                        .other
                        .as_ref()
                        .expect("route=Other 仅在 other 存在时选中")
                        .DragOver(grfkeystate, *pt, pdweffect),
                    Route::None => {
                        *pdweffect = DROPEFFECT_NONE;
                        Ok(())
                    }
                }
            }
        }

        fn DragLeave(&self) -> windows::core::Result<()> {
            unsafe {
                match self.route.replace(Route::None) {
                    Route::File => self.file.DragLeave(),
                    Route::Other => self
                        .other
                        .as_ref()
                        .expect("route=Other 仅在 other 存在时选中")
                        .DragLeave(),
                    Route::None => Ok(()),
                }
            }
        }

        fn Drop(
            &self,
            pdataobj: Ref<'_, IDataObject>,
            grfkeystate: MODIFIERKEYS_FLAGS,
            pt: &POINTL,
            pdweffect: *mut DROPEFFECT,
        ) -> windows::core::Result<()> {
            unsafe {
                match self.route.replace(Route::None) {
                    Route::File => self
                        .file
                        .Drop(pdataobj.as_ref(), grfkeystate, *pt, pdweffect),
                    Route::Other => self
                        .other
                        .as_ref()
                        .expect("route=Other 仅在 other 存在时选中")
                        .Drop(pdataobj.as_ref(), grfkeystate, *pt, pdweffect),
                    Route::None => Ok(()),
                }
            }
        }
    }

    /// 本模块注册到各后代窗口的目标（hwnd → IDropTarget 裸指针）：60s 轮询
    /// 时跳过「已是我们的注册」的窗口，避免把上一轮的 ComboTarget 当成
    /// 「原注册」再包一层。指针仅作比对值，不持引用；引用由 OLE 注册持有。
    static PATCHED: Mutex<Vec<(isize, isize)>> = Mutex::new(Vec::new());

    /// 从属性表借出的指针 → 持有引用（clone AddRef）+ forget 借用包装：
    /// 净 +1，可在原注册被 RevokeDragDrop 后安全持有（见模块注释）。
    unsafe fn own_target(ptr: isize) -> Option<IDropTarget> {
        let Ok(borrowed) = IDropTarget::from_abi(ptr as *mut _) else {
            return None;
        };
        let owned = borrowed.clone();
        std::mem::forget(borrowed);
        Some(owned)
    }

    /// 把 wry 注册在宿主窗口上的 IDropTarget 补注册到 `top` 的全部后代。
    /// 必须在主线程（STA）调用。
    pub(super) unsafe fn patch_drop_tree(top: HWND) {
        // R5-12：先保证「窗口销毁 → 撤销注册」的监视线程已起（幂等）。
        ensure_destroy_watch();
        let mut ctx = EnumCtx { out: Vec::new() };
        let _ = EnumChildWindows(
            Some(top),
            Some(collect_children),
            LPARAM(&mut ctx as *mut EnumCtx as isize),
        );
        if ctx.out.is_empty() {
            return;
        }

        // 定位 wry 注册在 Chrome_WidgetWin_0 上的 IDropTarget（裸指针，
        // 不增引用——属性表本就持有该引用）。
        let mut wry_target: isize = 0;
        for &h in &ctx.out {
            if window_class_is(h, HOST_WINDOW_CLASS) {
                let prop = GetPropW(h, DROP_TARGET_PROP);
                if !prop.0.is_null() {
                    wry_target = prop.0 as isize;
                    break;
                }
            }
        }
        if wry_target == 0 {
            // wry 内置拖放未启用（无可复用的注册）：保持现状。
            return;
        }
        // from_abi 不 AddRef：属性表借出的引用，所有权仍归 wry 在
        // Chrome_WidgetWin_0 上的注册。循环里 Clone/RegisterDragDrop 的内部
        // AddRef 归各 ComboTarget / 后代注册所有；结束必须 forget，理由见
        // 模块注释的引用计数纪律。
        let Ok(file_target) = IDropTarget::from_abi(wry_target as *mut _) else {
            return;
        };
        let mut patched = PATCHED.lock().unwrap_or_else(|p| p.into_inner());
        /* RS-13：先按 `IsWindow` 清掉失效条目——窗口销毁 / 渲染进程重建后
        HWND 会被系统复用，旧条目会让新窗口被误判成「已补注册」而永久跳过，
        账本也会随运行时长单调增长（60s 轮询每轮都会走到这里）。 */
        let pruned = super::prune_ledger(&mut patched, |h| {
            // SAFETY: 只查询句柄是否仍是有效窗口；对已销毁句柄安全返回 false。
            unsafe { IsWindow(Some(HWND(h as *mut _))).as_bool() }
        });
        if pruned > 0 {
            log::debug!("dragdrop: pruned {pruned} stale ledger entries");
        }
        for &h in &ctx.out {
            let key = h.0 as isize;
            let cur: HANDLE = GetPropW(h, DROP_TARGET_PROP);
            let cur = cur.0 as isize;
            if cur == wry_target {
                continue; // 已是 wry 的注册
            }
            if cur != 0 && patched.iter().any(|(hh, tt)| *hh == key && *tt == cur) {
                continue; // 上一轮我们装的 ComboTarget
            }

            // 原注册（多为 WebView2 自有的 DropTarget）：留住它给非文件拖拽
            // 用。属性表指针是借的，先 clone 出真实引用再 revoke，避免
            // RevokeDragDrop 的 Release 把它收掉。
            let other = if cur == 0 {
                None
            } else {
                match own_target(cur) {
                    Some(t) => Some(t),
                    None => continue,
                }
            };
            let new_target: IDropTarget = match &other {
                // 无原注册：文件链路直接挂 wry target（与修复前一致，非
                // 文件拖拽维持禁止光标）。
                None => file_target.clone(),
                Some(_) => ComboTarget {
                    file: file_target.clone(),
                    other,
                    route: Cell::new(Route::None),
                }
                .into(),
            };
            if cur != 0 {
                let _ = RevokeDragDrop(h);
            }
            if RegisterDragDrop(h, &new_target).is_ok() {
                patched.retain(|(hh, _)| *hh != key);
                patched.push((key, Interface::as_raw(&new_target) as isize));
                log::debug!(
                    "dragdrop: patched wry drop target onto descendant {:?}",
                    window_class(h)
                );
            } else if let Some(t) = own_target(cur) {
                // 注册失败但原有注册被撤掉：尽力还原，别把窗口留在无目标态。
                let _ = RegisterDragDrop(h, &t);
            }
        }
        std::mem::forget(file_target);
    }

    /* ------------------------- 窗口销毁撤销（R5-12） ------------------------- */

    /// 销毁监视线程是否已起（幂等；失败允许下次重试）。
    static DESTROY_WATCH: AtomicBool = AtomicBool::new(false);

    /// 起「窗口销毁 → RevokeDragDrop」监视线程（幂等）。
    ///
    /// R5-12：`RegisterDragDrop` 加的引用只有 `RevokeDragDrop` 会放。此前模块
    /// 内没有任何撤销收尾——`monitor.rs` 拔屏 `destroy()` / WebView2 渲染进程
    /// 崩溃后重建会让窗口先消失，OLE 仍持有我们的 ComboTarget（连同 file /
    /// other 两个 COM 引用），每销毁一次泄漏一组对象。60s 轮询的 `prune_ledger`
    /// 只能清账本（对已失效 HWND 再 Revoke 没有意义），所以销毁通知一到就要撤。
    /// 这里自建线程挂 out-of-context `EVENT_OBJECT_DESTROY`（与
    /// taskbar/win_event.rs 同范式），只处理账本里登记的窗口。
    fn ensure_destroy_watch() {
        if DESTROY_WATCH.swap(true, Ordering::SeqCst) {
            return;
        }
        if let Err(e) = std::thread::Builder::new()
            .name("dragdrop-destroy-watch".into())
            .spawn(destroy_watch_thread)
        {
            DESTROY_WATCH.store(false, Ordering::SeqCst);
            log::warn!("dragdrop: spawn 窗口销毁监视线程失败: {e}（销毁时不再撤销拖放注册）");
        }
    }

    fn destroy_watch_thread() {
        // SAFETY: 本线程自建消息循环（out-of-context WinEvent 钩子由本线程
        // 派发）；钩子与本线程同生命周期。OLE 初始化是因为撤销注册会 Release
        // 我们注册的 COM 对象。
        unsafe {
            let ole = OleInitialize(None).is_ok();
            let hook = SetWinEventHook(
                EVENT_OBJECT_DESTROY,
                EVENT_OBJECT_DESTROY,
                None,
                Some(destroy_proc),
                0,
                0,
                WINEVENT_OUTOFCONTEXT,
            );
            if hook.is_invalid() {
                log::warn!(
                    "dragdrop: SetWinEventHook(EVENT_OBJECT_DESTROY) 失败（销毁时不再撤销拖放注册）"
                );
                if ole {
                    OleUninitialize();
                }
                return;
            }
            let mut msg = MSG::default();
            loop {
                let r = GetMessageW(&mut msg, None, 0, 0);
                // 0（WM_QUIT）/ -1（错误）都退出泵（对齐全局消息泵口径）。
                if r.0 == 0 || r.0 == -1 {
                    break;
                }
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
            let _ = UnhookWinEvent(hook);
            if ole {
                OleUninitialize();
            }
        }
    }

    /// 销毁事件回调（out-of-context，在本线程消息循环内派发）。
    unsafe extern "system" fn destroy_proc(
        _hook: HWINEVENTHOOK,
        event: u32,
        hwnd: HWND,
        id_object: i32,
        id_child: i32,
        _thread: u32,
        _time: u32,
    ) {
        if event != EVENT_OBJECT_DESTROY
            || id_object != OBJID_WINDOW.0
            || id_child != CHILDID_SELF as i32
            || hwnd.0.is_null()
        {
            return;
        }
        // N-8 同族：panic 穿越 extern "system" 回调是 UB，整体包 catch_unwind。
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            // 只撤自己注册的：账本命中才 Revoke（否则会撤掉 wry / WebView2 的注册）。
            let mut patched = PATCHED.lock().unwrap_or_else(|p| p.into_inner());
            if take_patched(&mut patched, hwnd.0 as isize) {
                // 通知早于 HWND 失效时撤销成功（引用归零）；晚到则 Revoke 返回
                // 错误，能做的只有出账（此时 OLE 内部条目已随 HWND 失效）。
                let ok = RevokeDragDrop(hwnd).is_ok();
                log::debug!("dragdrop: revoke drop target on window destroy (ok={ok})");
            }
        }));
    }

    unsafe fn window_class_is(hwnd: HWND, expect: &str) -> bool {
        let mut buf = [0u16; 64];
        let n = GetClassNameW(hwnd, &mut buf) as usize;
        n > 0 && String::from_utf16_lossy(&buf[..n.min(buf.len())]) == expect
    }

    unsafe fn window_class(hwnd: HWND) -> String {
        let mut buf = [0u16; 64];
        let n = GetClassNameW(hwnd, &mut buf) as usize;
        String::from_utf16_lossy(&buf[..n.min(buf.len())])
    }
}

#[cfg(windows)]
use imp::patch_drop_tree;

#[cfg(test)]
mod tests {
    use super::{prune_ledger, take_patched};

    /* RS-13：账本必须能清理失效条目，否则窗口销毁 / HWND 复用后会被误判成
    「已补注册」而永久跳过（某窗口拖入文件恒显禁止光标），且账本只增不减。 */
    #[test]
    fn stale_entries_are_pruned() {
        let mut ledger = vec![(0x1001, 0x9001), (0x1002, 0x9002), (0x1003, 0x9003)];
        let alive = |h: isize| h != 0x1002;
        assert_eq!(prune_ledger(&mut ledger, alive), 1);
        assert_eq!(ledger, vec![(0x1001, 0x9001), (0x1003, 0x9003)]);
    }

    #[test]
    fn all_dead_entries_leave_empty_ledger() {
        // 全部窗口已销毁（WebView 崩溃后重建）：账本清空，下一轮全部重新补注册。
        let mut ledger = vec![(1, 2), (3, 4)];
        assert_eq!(prune_ledger(&mut ledger, |_| false), 2);
        assert!(ledger.is_empty());
    }

    #[test]
    fn live_entries_are_kept_and_count_is_zero() {
        // 全存活：一条不动（幂等，60s 轮询每轮都跑）。
        let mut ledger = vec![(11, 21), (12, 22)];
        assert_eq!(prune_ledger(&mut ledger, |_| true), 0);
        assert_eq!(ledger.len(), 2);
        // 空账本不 panic。
        let mut empty: Vec<(isize, isize)> = Vec::new();
        assert_eq!(prune_ledger(&mut empty, |_| true), 0);
    }

    /* R5-12：窗口销毁通知只能撤**自己注册**的窗口——账本命中才摘除（摘除是
    RevokeDragDrop 的前置条件，否则会撤掉 wry / WebView2 的注册）。 */
    #[test]
    fn take_patched_only_removes_own_registrations() {
        let mut ledger = vec![(0x1001, 0x9001), (0x1002, 0x9002)];
        assert!(take_patched(&mut ledger, 0x1001));
        assert_eq!(ledger, vec![(0x1002, 0x9002)]);
        // 未登记（wry / WebView2 自己的注册）：不动账本，也不得撤销。
        assert!(!take_patched(&mut ledger, 0x2000));
        assert_eq!(ledger, vec![(0x1002, 0x9002)]);
        // 重复通知幂等。
        assert!(take_patched(&mut ledger, 0x1002));
        assert!(!take_patched(&mut ledger, 0x1002));
    }
}
