//! 系统托盘：菜单构建、事件处理与勾选态同步。从 lib.rs 拆出。
//!
//! 左键单击只唤起设置窗（`show_menu_on_left_click(false)`——Tauri 默认左键也弹
//! 菜单，会先闪一次右键菜单再开设置）。右键菜单只保留高频动作：显示/隐藏小组件、
//! 显示器、任务栏外观、防屏幕捕获、设置、退出；倒计时剩余时间改由悬浮提示承载。
//!
//! [TB-TRAY]（F-11）「任务栏外观」子菜单：勾选项「自定义任务栏外观」+「重置动态
//! 状态」。开关的托盘视角真源是 [`TASKBAR_ENABLED`]（启动时按模式 C 从设置镜像
//! `general.taskbar.enabled` 读入）。翻转链路（托盘点击与全局快捷键
//! `taskbar:toggle` 共用 [`toggle_taskbar_enabled`]）：
//! 勾选态即时翻转 → emit [`TRAY_TASKBAR_ENABLED_EVENT`]（设置窗 tray-events.ts
//! `setTaskbar({ enabled })`：落盘 localStorage 权威源 + 走 prefs 写入链）→
//! 后台线程回写 SQLite 镜像 + 调 taskbar 引擎 apply（等就绪 ≤10s，故不能在
//! 主线程）。反向：设置页翻转 → `prefs_apply` → Rust 广播 `state:prefs`（载荷
//! `{ revision, settings }`，`general.taskbar` 在 `settings` 内）→ 这里
//! `listen_any` 回填勾选态，两侧 ≤1s 收敛。

use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};

use tauri::{
    image::Image,
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Emitter, Listener, Manager,
};

use crate::repositories::SettingsRepo;
use crate::windows;
use crate::{monitor, AppState, ALLOW_EXIT};

/// 设置镜像键（settings-store 写入的 SQLite 快照；clipboard.rs / injector.rs 各自
/// 私有声明同值常量，此处同样本地声明）。
const SETTINGS_MIRROR_KEY: &str = "app:settings:v1";
/// 托盘 / 快捷键翻转任务栏总开关后广播给设置窗（tray-events.ts 在设置窗
/// `setTaskbar({ enabled })` 落盘并触发既有跨窗口同步）。载荷：新开关值（bool）。
pub const TRAY_TASKBAR_ENABLED_EVENT: &str = "tray:taskbar-enabled";

/// 「自定义任务栏外观」勾选项句柄（翻转 / sync 回填时 set_checked）。
static TASKBAR_CHECK: Mutex<Option<CheckMenuItem<tauri::Wry>>> = Mutex::new(None);
/// 托盘视角的任务栏总开关（最近一次已知值）。翻转以它为基准而非再读镜像：镜像
/// 回写在后台线程，连续两次翻转之间可能尚未落盘。None = 尚未从镜像初始化。
static TASKBAR_ENABLED: Mutex<Option<bool>> = Mutex::new(None);
/// 串行化后台的「镜像回写 + 引擎 apply / reset」：连续操作按先后顺序生效，避免
/// 起注入与恢复两个 apply 交错。
static TASKBAR_APPLY_LOCK: Mutex<()> = Mutex::new(());

//
static ANTICAPTURE_CHECK: Mutex<Option<CheckMenuItem<tauri::Wry>>> = Mutex::new(None);
static ANTICAPTURE_ENABLED: Mutex<Option<bool>> = Mutex::new(None);
/// M5：安全模式下显示「重新启用高级集成」；点击后由 lib.rs 注入的回调编排。
static ENABLE_ADVANCED_ITEM: Mutex<Option<MenuItem<tauri::Wry>>> = Mutex::new(None);
pub type EnableAdvancedHandler = Arc<dyn Fn() + Send + Sync>;
static ENABLE_ADVANCED_HANDLER: Mutex<Option<EnableAdvancedHandler>> = Mutex::new(None);

/// lib.rs 在 setup 时登记；tray 不直接依赖 ops/widget/taskbar，避免上下文反向边。
pub fn set_enable_advanced_handler(handler: EnableAdvancedHandler) {
    *ENABLE_ADVANCED_HANDLER
        .lock()
        .unwrap_or_else(|p| p.into_inner()) = Some(handler);
}

fn fire_enable_advanced() {
    let handler = ENABLE_ADVANCED_HANDLER
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clone();
    if let Some(handler) = handler {
        handler();
    }
    // 本版 tauri 的 MenuItem 没有 set_visible；恢复后置灰避免重复点击。
    if let Some(item) = ENABLE_ADVANCED_ITEM
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .as_ref()
    {
        let _ = item.set_enabled(false);
    }
}
/// 托盘翻转防捕获后广播（tray-events.ts 在 widget-0 消费 → setExtra）。
pub const TRAY_ANTICAPTURE_EVENT: &str = "tray:anticapture";

/// 托盘专用图标（预渲染 16/20/24/32 四档，按主屏缩放选用）。应用自身图标是
/// 纯白透明位图，直接缩到 16px 放在浅色任务栏上几乎不可见；托盘改用橙色圆 +
/// 白色 V 的高对比标记。
const TRAY_ICON_16: Image<'static> = tauri::include_image!("./icons/tray-16.png");
const TRAY_ICON_20: Image<'static> = tauri::include_image!("./icons/tray-20.png");
const TRAY_ICON_24: Image<'static> = tauri::include_image!("./icons/tray-24.png");
const TRAY_ICON_32: Image<'static> = tauri::include_image!("./icons/tray-32.png");

/// 构建托盘图标与菜单。倒计时剩余时间经 `commands::set_tray_countdown` 写入
/// 悬浮提示，不再占用菜单项（未运行时常驻一条「未运行」纯属噪音）。
pub fn build_tray(app: &tauri::App, safe_mode: bool) -> tauri::Result<()> {
    let english =
        language_is_english_str(&crate::settings_mirror::view(app.handle()).general.language);
    let labels = tray_menu_text(english);

    let show = MenuItem::with_id(app, "show", labels.show, true, None::<&str>)?;
    let hide = MenuItem::with_id(app, "hide", labels.hide, true, None::<&str>)?;
    let settings = MenuItem::with_id(app, "settings", labels.settings, true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", labels.quit, true, None::<&str>)?;
    let actions_sep = PredefinedMenuItem::separator(app)?;
    let exit_sep = PredefinedMenuItem::separator(app)?;

    // C-16：显示器子菜单单独构建并挂到 AppState；热插拔时 refresh_monitor_menu
    // 清空重填，避免菜单项指向已销毁的 widget-N。
    let monitor_menu = build_monitor_submenu(app.handle(), english)?;

    // [TB-TRAY] F-11：「任务栏外观」子菜单——总开关勾选项（勾选态按模式 C 从设置
    // 镜像 general.taskbar.enabled 读，与 injector::start_enabled 的自动起注入判定
    // 同源）+ 重置动态状态。句柄挂到模块静态供翻转 / sync 回填。F-17：文案随
    // 镜像 general.language（构建时定稿，语言切换后下次启动生效——托盘菜单无
    // 热重建机制，与既有菜单项口径一致）。
    let taskbar_labels = taskbar_menu_text(english);
    let taskbar_enabled = read_taskbar_enabled(app.handle());
    *TASKBAR_ENABLED.lock().unwrap_or_else(|p| p.into_inner()) = Some(taskbar_enabled);
    let taskbar_toggle = CheckMenuItem::with_id(
        app,
        "taskbar-enabled",
        taskbar_labels.toggle,
        true,
        taskbar_enabled,
        None::<&str>,
    )?;
    let taskbar_reset = MenuItem::with_id(
        app,
        "taskbar-reset-state",
        taskbar_labels.reset,
        true,
        None::<&str>,
    )?;
    let taskbar_menu = Submenu::with_items(
        app,
        taskbar_labels.submenu,
        true,
        &[&taskbar_toggle, &taskbar_reset],
    )?;

    // [ANTICAPTURE]：防屏幕捕获勾选项（初始态从设置镜像 extra.antiCapture 读，
    // 默认关）。文案随语言（F-17 同款：构建时定稿）。
    let anticapture_on = read_anticapture_enabled(app.handle());
    *ANTICAPTURE_ENABLED
        .lock()
        .unwrap_or_else(|p| p.into_inner()) = Some(anticapture_on);
    let anticapture_toggle = CheckMenuItem::with_id(
        app,
        "anticapture",
        labels.anticapture,
        true,
        anticapture_on,
        None::<&str>,
    )?;

    // M5：安全模式专用恢复项；正常启动不创建。点击后由 lib.rs 回调清除标记、
    // 重启任务栏注入/低级钩子/卫星监督器。
    let enable_advanced: Option<MenuItem<tauri::Wry>> = if safe_mode {
        let item = MenuItem::with_id(
            app,
            "enable-advanced",
            labels.enable_advanced,
            true,
            None::<&str>,
        )?;
        *ENABLE_ADVANCED_ITEM
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = Some(item.clone());
        Some(item)
    } else {
        None
    };

    let mut items: Vec<&dyn tauri::menu::IsMenuItem<tauri::Wry>> = vec![
        &show,
        &hide,
        &actions_sep,
        &monitor_menu,
        &taskbar_menu,
        &anticapture_toggle,
    ];
    if let Some(item) = &enable_advanced {
        items.push(item);
    }
    items.push(&exit_sep);
    items.push(&settings);
    items.push(&quit);
    let menu = Menu::with_items(app, &items)?;
    TrayIconBuilder::with_id("main")
        .menu(&menu)
        // 左键只负责唤起设置。默认 true 时系统会先弹出这份右键菜单，再执行
        // Click 处理——用户看到的就是「先闪菜单、再开设置」。
        .show_menu_on_left_click(false)
        .tooltip("Vela")
        .icon(tray_icon(app.handle()))
        .on_tray_icon_event(|tray, event| {
            // 左键单击托盘：呼出设置窗口（与任务栏按钮行为一致）。
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                windows::show_settings_window(tray.app_handle());
            }
        })
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => {
                // RW-02 + P2-01：托盘「显示」走 `show_widget_layer` 单一入口——
                // 此前只 mark_layer_show + show，漏发 `layer:fade-in`，隐藏前挂上的
                // `.layer-vanishing`（CSS opacity:0）永不摘除：层显示出来却全透明，
                // 命中表已生效，成了「看不见但吞点击」的全屏窗。
                windows::show_widget_layer(app);
                for w in windows::all_widget_windows(app) {
                    let _ = w.set_focus();
                }
            }
            "hide" => {
                // P2-15：托盘「隐藏」改走 windows 的隐藏统一入口——记期望位
                // （LAYER_WANT_VISIBLE=false）、撤销命令面板编排、逐窗 hide、
                // 重采几何。此前这条只逐窗 hide()，期望位仍为「可见」：热插拔
                // 新建的窗会直接出现在桌面，toggle 的 any_visible 也随之翻成
                // 「可见」，再按热键要按两次。
                windows::hide_widget_layer(app);
            }
            id if id.starts_with("monitor-") => {
                if let Ok(index) = id.trim_start_matches("monitor-").parse::<u32>() {
                    // P2：命令面加了 require_trusted 闸门后，托盘（原生侧、
                    // 天然受信）直调实现体。
                    let _ = monitor::set_monitor_impl(app, index);
                }
            }
            "settings" => {
                windows::show_settings_window(app);
            }
            // [TB-TRAY] 任务栏外观：与快捷键 taskbar:toggle / taskbar:reset-state 同入口。
            "taskbar-enabled" => toggle_taskbar_enabled(app),
            "taskbar-reset-state" => reset_taskbar_state(app),
            // [ANTICAPTURE]：翻转勾选态并广播，落盘链路由 widget-0 前端完成。
            "anticapture" => toggle_anticapture_enabled(app),
            // M5：安全模式恢复入口。
            "enable-advanced" => fire_enable_advanced(),
            "quit" => {
                ALLOW_EXIT.store(true, Ordering::SeqCst);
                app.exit(0);
            }
            _ => {}
        })
        .build(app)?;

    // C-16：显示器子菜单句柄挂到 AppState，供 refresh_monitor_menu 热插拔重建。
    // R7（审计）：锁中毒时静默跳过会让句柄永远挂不上，改为 into_inner 恢复
    //（与全库 lock_db 的 poison 策略一致）。
    if let Some(state) = app.try_state::<AppState>() {
        *state.monitor_menu.lock().unwrap_or_else(|p| p.into_inner()) = Some(monitor_menu);
    }

    // [TB-TRAY]：勾选项句柄挂到模块静态（AppState 字段属 lib.rs，本会话不改）。
    *TASKBAR_CHECK.lock().unwrap_or_else(|p| p.into_inner()) = Some(taskbar_toggle);
    // [ANTICAPTURE]：勾选项句柄同理挂模块静态。
    *ANTICAPTURE_CHECK.lock().unwrap_or_else(|p| p.into_inner()) = Some(anticapture_toggle);
    // 设置页翻转总开关 → prefs_apply 落库后 Rust 广播 state:prefs（载荷
    // `{ revision, settings }`）→ 回填勾选态。托盘自身翻转经设置窗 setTaskbar
    // 也会绕回一次同值投影，幂等；settings 为 null（工厂重置）或缺该字段时不动状态。
    app.listen_any(crate::prefs::service::STATE_EVENT, |event| {
        let Ok(payload) = serde_json::from_str::<serde_json::Value>(event.payload()) else {
            return;
        };
        let Some(settings) = payload.get("settings") else {
            return;
        };
        if let Some(enabled) = taskbar_enabled_in_settings_value(settings) {
            remember_taskbar_enabled(enabled);
        }
        if let Some(enabled) = crate::anticapture::anti_capture_in_settings_value(settings) {
            remember_anticapture_enabled(enabled);
        }
    });
    Ok(())
}

/// Windows 通知区按 `16 × 缩放` 取图标：按主屏缩放选同尺寸预渲染图，
/// 避免系统缩放一张位图造成的糊边。
fn tray_icon(app: &tauri::AppHandle) -> Image<'static> {
    let scale = app
        .primary_monitor()
        .ok()
        .flatten()
        .map(|m| m.scale_factor())
        .unwrap_or(1.0);
    if scale >= 1.75 {
        TRAY_ICON_32
    } else if scale >= 1.4 {
        TRAY_ICON_24
    } else if scale >= 1.15 {
        TRAY_ICON_20
    } else {
        TRAY_ICON_16
    }
}

/* ------------------------------------------------------------------ *
 * [TB-TRAY] 任务栏外观：总开关翻转 / 重置动态状态（托盘与快捷键共用）。
 * ------------------------------------------------------------------ */

/// 翻转任务栏总开关。勾选态与 [`TASKBAR_ENABLED`] 即时更新；镜像回写与引擎
/// apply 交后台线程（apply 等注入就绪最多 10s）。
///
/// B2（审计修复）：原实现「先 `store_config` 存底、后 apply」违反命令层的
/// T-05 不变量（存底=已生效）——apply 失败时 `CURRENT_CONFIG` 已是新值，
/// 设置窗对账 `get == 本地` 恒相等，失败态永远不会重试。现改为：镜像只改
/// JSON（不碰存底），apply 的存底交给 `apply_config` 成功路径自己完成。
///
/// T-17：同步事件 [`TRAY_TASKBAR_ENABLED_EVENT`] 在镜像 JSON 回写之后 emit——
/// 先 emit 时设置窗 `TaskbarConfigSync` 可能抢在对账前读到旧镜像。消费者是
/// widget-0（B1：此前只有设置窗消费，而设置窗「关闭即销毁」，托盘翻转发生
/// 在设置窗不在时 localStorage 权威源不更新，重启后被 reconcile 用陈旧 LS
/// 反向覆盖镜像——用户操作被静默撤销）。apply 失败时设置窗对账 get(旧) vs
/// LS(新) 不等会自动补一次 apply，正是需要的重试路径。
pub(crate) fn toggle_taskbar_enabled(app: &tauri::AppHandle) {
    /* 平台不支持（Win10 经典任务栏 / 探测未知）：直接拒绝。托盘勾选项已按
    `set_taskbar_menu_supported` 禁用，但快捷键 taskbar:toggle 与外部调用
    共用本入口，仍需要在这里兜一层——否则会走一遍必然失败的 apply + 回滚，
    用户看到勾选闪一下又弹回，却没有任何解释。 */
    if matches!(
        crate::taskbar::injector::current_caps().path,
        crate::models::TaskbarPath::None
    ) {
        log::info!("taskbar tray: path=none (unsupported platform), toggle ignored");
        set_taskbar_checked(false);
        return;
    }
    let next = {
        let mut guard = TASKBAR_ENABLED.lock().unwrap_or_else(|p| p.into_inner());
        let next = !guard.unwrap_or_else(|| read_taskbar_enabled(app));
        *guard = Some(next);
        next
    };
    set_taskbar_checked(next);
    // N-16②：worker 用克隆，原始引用保留给 spawn 失败分支的回滚（此前直接
    // 遮蔽外层 `app`，spawn 失败时引用已被 move 进闭包而不可用）。
    let app_worker = app.clone();
    let spawned = std::thread::Builder::new()
        .name("vela-taskbar-toggle".to_string())
        .spawn(move || {
            let _serial = TASKBAR_APPLY_LOCK.lock().unwrap_or_else(|p| p.into_inner());
            // B5：翻转基底优先取镜像（自启与设置页同源）；镜像不可用（备份/
            // 导入持写锁、首启未落盘）时退回引擎当前生效配置——绝不再从出厂
            // 默认起建，否则一次镜像锁超时就会把七态/规则/忽略表全部顶掉。
            let mut cfg = toggle_base_config(&app_worker);
            cfg.enabled = next;
            // widget-0 setTaskbar：localStorage 权威源落盘（重启 hydrate 以它为准，
            // 见 settings-store P8 语义）+ 350ms 防抖镜像 + state:prefs 投影。
            // 存底未先行——见上 B2 说明。
            write_taskbar_enabled_to_mirror(&app_worker, next);
            if let Err(e) = app_worker.emit(TRAY_TASKBAR_ENABLED_EVENT, next) {
                log::warn!("taskbar tray: emit {TRAY_TASKBAR_ENABLED_EVENT} failed: {e}");
            }
            match crate::taskbar::injector::apply_config(&cfg) {
                Ok(notes) if notes.is_empty() => {
                    log::info!("taskbar tray: enabled={next} applied");
                }
                Ok(notes) => log::info!(
                    "taskbar tray: enabled={next} applied with notes: {}",
                    notes.join("；")
                ),
                Err(e) => {
                    log::warn!("taskbar tray: enabled={next} apply failed: {e}");
                    // R-11：apply 失败回滚乐观翻转（内存开关 / 托盘勾选 / 镜像 /
                    // 事件）——否则勾选态与真实状态错位到下一次翻转；设置窗对账
                    // 也以回滚后的镜像为准，不再依赖「不等即重试」的错位态。
                    let prev = !next;
                    {
                        let mut guard = TASKBAR_ENABLED.lock().unwrap_or_else(|p| p.into_inner());
                        *guard = Some(prev);
                    }
                    set_taskbar_checked(prev);
                    write_taskbar_enabled_to_mirror(&app_worker, prev);
                    if let Err(ee) = app_worker.emit(TRAY_TASKBAR_ENABLED_EVENT, prev) {
                        log::warn!(
                            "taskbar tray: emit rollback {TRAY_TASKBAR_ENABLED_EVENT} failed: {ee}"
                        );
                    }
                }
            }
        });
    if let Err(e) = spawned {
        // N-16②：spawn 失败同 R-11 口径回滚乐观翻转（内存开关/托盘勾选/镜像/
        // 事件）——上方三步在 spawn 前已执行，不回滚则勾选态与真实状态错位到
        // 下一次翻转且无任何 apply/重试发生。
        log::warn!("taskbar tray: spawn toggle worker failed: {e}; rolling back optimistic flip");
        let prev = !next;
        {
            let mut guard = TASKBAR_ENABLED.lock().unwrap_or_else(|p| p.into_inner());
            *guard = Some(prev);
        }
        set_taskbar_checked(prev);
        write_taskbar_enabled_to_mirror(app, prev);
        if let Err(ee) = app.emit(TRAY_TASKBAR_ENABLED_EVENT, prev) {
            log::warn!("taskbar tray: emit rollback {TRAY_TASKBAR_ENABLED_EVENT} failed: {ee}");
        }
    }
}

/// 翻转的基底配置（B5）：镜像 JSON 可读且非空 → 与自启/设置页同源的解析；
/// 否则退回引擎当前生效配置（`current_config`，从未 apply 过时为默认值）。
/// 两条路径都拿不到完整配置时也只是「默认值 + 开关」，不再出现「镜像锁
/// 超时 → 近默认配置直接 apply 覆盖用户外观」的路径。
fn toggle_base_config(app: &tauri::AppHandle) -> crate::taskbar::TaskbarSettings {
    if let Some(state) = app.try_state::<AppState>() {
        if let Ok(conn) = crate::db::lock_db(&state.db) {
            if let Some(json) = SettingsRepo::get(&conn, SETTINGS_MIRROR_KEY).ok().flatten() {
                if !json.trim().is_empty() {
                    return crate::taskbar::parse_taskbar_config(&json);
                }
            }
        }
    }
    crate::taskbar::current_config()
}

/// 重置任务栏动态状态：立即重求值全部显示器并重下发（引擎 `reset_state`，含带
/// 超时的管道写，故后台线程；与翻转共用串行锁，避免与在飞 apply 交错）。
pub(crate) fn reset_taskbar_state(_app: &tauri::AppHandle) {
    let spawned = std::thread::Builder::new()
        .name("vela-taskbar-reset".to_string())
        .spawn(|| {
            let _serial = TASKBAR_APPLY_LOCK.lock().unwrap_or_else(|p| p.into_inner());
            match crate::taskbar::injector::reset_state() {
                Ok(()) => log::info!("taskbar tray: reset_state ok"),
                Err(e) => log::warn!("taskbar tray: reset_state failed: {e}"),
            }
        });
    if let Err(e) = spawned {
        log::warn!("taskbar tray: spawn reset worker failed: {e}");
    }
}

/// 记住设置页广播来的开关值并回填勾选态（`state:prefs` 监听）。
fn remember_taskbar_enabled(enabled: bool) {
    *TASKBAR_ENABLED.lock().unwrap_or_else(|p| p.into_inner()) = Some(enabled);
    set_taskbar_checked(enabled);
}

/* ------------------------------------------------------------------ *
 * [ANTICAPTURE] 防屏幕捕获：托盘翻转（勾选态即时翻转 → widget-0 落盘链）。
 * ------------------------------------------------------------------ */

/// 翻转防捕获开关：勾选态即时更新并广播 [`TRAY_ANTICAPTURE_EVENT`]，由
/// widget-0 的 tray-events.ts `setExtra({ antiCapture })` 完成 localStorage
/// 权威源 + SQLite 镜像落盘；Rust 侧 anticapture watcher 随镜像变更对全部
/// 窗口重放 / 解除 display affinity（无需在此直接写镜像）。
fn toggle_anticapture_enabled(app: &tauri::AppHandle) {
    let next = {
        let mut guard = ANTICAPTURE_ENABLED
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let next = !guard.unwrap_or_else(|| read_anticapture_enabled(app));
        *guard = Some(next);
        next
    };
    set_anticapture_checked(next);
    if let Err(e) = app.emit(TRAY_ANTICAPTURE_EVENT, next) {
        log::warn!("anticapture tray: emit {TRAY_ANTICAPTURE_EVENT} failed: {e}");
    }
}

/// 设置页广播回填（`state:prefs` 的 settings 含 `extra.antiCapture` 时）。
fn remember_anticapture_enabled(enabled: bool) {
    *ANTICAPTURE_ENABLED
        .lock()
        .unwrap_or_else(|p| p.into_inner()) = Some(enabled);
    set_anticapture_checked(enabled);
}

/// 勾选项 set_checked（句柄先克隆出锁外，与 set_taskbar_checked 同款）。
fn set_anticapture_checked(enabled: bool) {
    let item = ANTICAPTURE_CHECK
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clone();
    if let Some(item) = item {
        if let Err(e) = item.set_checked(enabled) {
            log::warn!("anticapture tray: set_checked({enabled}) failed: {e}");
        }
    }
}

/// 从设置镜像读 `extra.antiCapture`（缺失 / 失败 → false，默认关）。
fn read_anticapture_enabled(app: &tauri::AppHandle) -> bool {
    crate::settings_mirror::view(app)
        .extra
        .anti_capture
        .unwrap_or(false)
}

/// 勾选项 set_checked（句柄先克隆出锁外：set_checked 可能派发到主线程等待）。
fn set_taskbar_checked(enabled: bool) {
    let item = TASKBAR_CHECK
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clone();
    if let Some(item) = item {
        if let Err(e) = item.set_checked(enabled) {
            log::warn!("taskbar tray: set_checked({enabled}) failed: {e}");
        }
    }
}

/// 按平台能力启用 / 禁用托盘「自定义任务栏外观」勾选项（2026-10-19）。
///
/// Win10 经典任务栏（capabilities.path = "none"）没有任何注入通道：此前托盘
/// 勾选项照常可点，点完勾选态闪一下（apply 失败回滚），用户看到的是「点了
/// 没反应」。设置页已按同一能力位整块禁用，托盘侧同步禁用，两处口径一致。
///
/// 能力探测是异步的（启动后台线程），构建托盘时还不知道结果，所以由
/// `taskbar::injector::set_caps` 在探测完成后回调本函数；句柄尚未挂上时是
/// no-op（下次 build_tray 会按 `set_caps` 之后的调用补上）。
pub fn set_taskbar_menu_supported(supported: bool) {
    let item = TASKBAR_CHECK
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clone();
    if let Some(item) = item {
        if let Err(e) = item.set_enabled(supported) {
            log::warn!("taskbar tray: set_enabled({supported}) failed: {e}");
        }
    }
}

/// 模式 C：从设置镜像读 `general.taskbar.enabled`（任何缺失 / 失败 → false，D1
/// 默认关；解析口径与 injector::start_enabled 同为 `parse_taskbar_config`）。
/// 走 read_db 独立连接：备份 / 导入持写锁期间不阻塞。
fn read_taskbar_enabled(app: &tauri::AppHandle) -> bool {
    crate::settings_mirror::view(app).general.taskbar.enabled
}

/// 托盘菜单文案（构建时按镜像 `general.language` 定稿，与任务栏子菜单同口径）。
struct TrayMenuText {
    show: &'static str,
    hide: &'static str,
    monitor: &'static str,
    anticapture: &'static str,
    enable_advanced: &'static str,
    settings: &'static str,
    quit: &'static str,
}

const TRAY_MENU_ZH: TrayMenuText = TrayMenuText {
    show: "显示小组件",
    hide: "隐藏小组件",
    monitor: "显示器",
    anticapture: "防屏幕捕获",
    enable_advanced: "重新启用高级集成",
    settings: "设置",
    quit: "退出",
};

const TRAY_MENU_EN: TrayMenuText = TrayMenuText {
    show: "Show widgets",
    hide: "Hide widgets",
    monitor: "Displays",
    anticapture: "Anti screen capture",
    enable_advanced: "Re-enable advanced integrations",
    settings: "Settings",
    quit: "Quit",
};

fn tray_menu_text(english: bool) -> TrayMenuText {
    if english {
        TRAY_MENU_EN
    } else {
        TRAY_MENU_ZH
    }
}

fn monitor_fallback_label(english: bool, slot: usize) -> String {
    if english {
        format!("Display {}", slot + 1)
    } else {
        format!("显示器 {}", slot + 1)
    }
}

/// 任务栏子菜单文案（F-17）。
struct TaskbarMenuText {
    submenu: &'static str,
    toggle: &'static str,
    reset: &'static str,
}

const TASKBAR_MENU_ZH: TaskbarMenuText = TaskbarMenuText {
    submenu: "任务栏外观",
    toggle: "自定义任务栏外观",
    reset: "重置动态状态",
};

const TASKBAR_MENU_EN: TaskbarMenuText = TaskbarMenuText {
    submenu: "Taskbar appearance",
    toggle: "Customize taskbar appearance",
    reset: "Reset dynamic state",
};

/// 镜像快照 JSON 里的 `general.language` 是否为 English（纯函数；
/// 缺失 / 非 JSON / 其他值 → false，默认简体中文）。
#[cfg(test)]
pub(crate) fn language_is_english_value(value: Option<&serde_json::Value>) -> bool {
    let null = serde_json::Value::Null;
    value
        .unwrap_or(&null)
        .get("general")
        .and_then(|g| g.get("language"))
        .and_then(serde_json::Value::as_str)
        .is_some_and(language_is_english_str)
}

/// 语言字段直接判定（类型化视图消费；口径与 JSON 形态一致）。
pub(crate) fn language_is_english_str(language: &str) -> bool {
    language == "English"
}

/// 字符串形态包装（单测用：测试构造 JSON 文本比构造 Value 简洁）。
#[cfg(test)]
fn language_is_english(mirror_json: Option<&str>) -> bool {
    let value = mirror_json
        .and_then(|j| serde_json::from_str::<serde_json::Value>(j).ok())
        .unwrap_or(serde_json::Value::Null);
    language_is_english_value(Some(&value))
}

fn taskbar_menu_text(english: bool) -> TaskbarMenuText {
    if english {
        TASKBAR_MENU_EN
    } else {
        TASKBAR_MENU_ZH
    }
}

/// 镜像 JSON 回写（模式 C 的反向）：读快照 → 改 `general.taskbar.enabled` →
/// 写回。B2：**只改 JSON**——配置存底（`get_taskbar_config` 对账读的那份）由
/// `injector::apply_config` 的成功路径完成（T-05「存底=已生效」）；此处提前
/// store_config 会让 apply 失败也留下「对账恒等」的假成功。走写连接 `db`
/// （备份 / 导入期间可能等锁，故只在后台线程调用）。
fn write_taskbar_enabled_to_mirror(app: &tauri::AppHandle, enabled: bool) {
    let written = if let Some(state) = app.try_state::<AppState>() {
        if let Ok(conn) = crate::db::lock_db(&state.db) {
            let current = SettingsRepo::get(&conn, SETTINGS_MIRROR_KEY).ok().flatten();
            let next = with_taskbar_enabled(current.as_deref(), enabled);
            match SettingsRepo::set(&conn, SETTINGS_MIRROR_KEY, &next) {
                Ok(()) => true,
                Err(e) => {
                    log::warn!("taskbar tray: mirror write failed: {e}");
                    false
                }
            }
        } else {
            log::warn!("taskbar tray: mirror lock failed");
            false
        }
    } else {
        false
    };
    if written {
        // M2：托盘也是设置写者之一——写锁释放后唤醒 Rust 镜像消费者并广播
        // 前端投影，避免「托盘勾选生效、设置页仍显示旧值」的双权威残留。
        crate::settings_mirror::notify_changed();
        crate::prefs::service::publish(app, None);
    }
}

/// 从设置快照 (`state:prefs` 的 settings 子对象 / 镜像 `app:settings:v1`) 提取
/// `general.taskbar.enabled`；缺失 / 非布尔 → None（调用方不动状态，与
/// `parse_taskbar_config` 的「缺失回默认 false」口径不同：这里是增量回填，
/// 不能把局部快照当成「关」）。
pub(crate) fn taskbar_enabled_in_settings_value(v: &serde_json::Value) -> Option<bool> {
    v.get("general")?.get("taskbar")?.get("enabled")?.as_bool()
}

/// 字符串入口（仅单测使用）。
#[cfg(test)]
pub(crate) fn taskbar_enabled_in_settings_json(json: &str) -> Option<bool> {
    let v: serde_json::Value = serde_json::from_str(json).ok()?;
    taskbar_enabled_in_settings_value(&v)
}

/// 在设置快照 JSON 上改写 `general.taskbar.enabled`，其余字段原样保留；快照缺失 /
/// 非 JSON / 非对象时从空对象起建（前端 sanitize 会把残缺的 taskbar 补齐为默认 +
/// 该开关，hydrate 时 localStorage 仍是权威源）。
pub(crate) fn with_taskbar_enabled(json: Option<&str>, enabled: bool) -> String {
    let mut root = json
        .and_then(|j| serde_json::from_str::<serde_json::Value>(j).ok())
        .and_then(|v| match v {
            serde_json::Value::Object(m) => Some(m),
            _ => None,
        })
        .unwrap_or_default();
    ensure_object(ensure_object(&mut root, "general"), "taskbar")
        .insert("enabled".to_string(), serde_json::Value::Bool(enabled));
    serde_json::Value::Object(root).to_string()
}

/// 取 `parent[key]` 为对象（缺失 / 非对象则置为空对象）并返回其可变引用。
fn ensure_object<'a>(
    parent: &'a mut serde_json::Map<String, serde_json::Value>,
    key: &str,
) -> &'a mut serde_json::Map<String, serde_json::Value> {
    let slot = parent
        .entry(key)
        .or_insert_with(|| serde_json::Value::Object(Default::default()));
    if !slot.is_object() {
        *slot = serde_json::Value::Object(Default::default());
    }
    slot.as_object_mut()
        .expect("slot was just ensured to be an object")
}

/// 按当前连接的显示器构建"显示器"子菜单（每个显示器一个 monitor-* 项）。
/// `build_tray` 启动时调用一次；热插拔时 `refresh_monitor_menu` 在既有子菜单上
/// 原地清空重填，保证父菜单持有的是同一个 Submenu 句柄。
///
/// P1（审计修复）：菜单 id 必须用 resolve_monitor_slots 的稳定槽位而非枚举
/// 下标——widget 窗口按持久化的稳定槽位创建（widget-<slot>），显示器枚举
/// 顺序与槽位不一致时（重启换序/热插拔后极常见），点击"显示器 2"会聚焦
/// 另一块屏的 widget 层或直接报"不存在"。
fn build_monitor_submenu(
    app: &tauri::AppHandle,
    english: bool,
) -> tauri::Result<Submenu<tauri::Wry>> {
    let slots = monitor::resolve_monitor_slots(app, &app.available_monitors().unwrap_or_default());
    let mut items: Vec<MenuItem<tauri::Wry>> = Vec::with_capacity(slots.len());
    for (slot, m) in &slots {
        let name = m
            .name()
            .cloned()
            .unwrap_or_else(|| monitor_fallback_label(english, *slot));
        let item = MenuItem::with_id(app, format!("monitor-{slot}"), name, true, None::<&str>)?;
        items.push(item);
    }
    let refs: Vec<&dyn tauri::menu::IsMenuItem<tauri::Wry>> = items
        .iter()
        .map(|i| i as &dyn tauri::menu::IsMenuItem<tauri::Wry>)
        .collect();
    Submenu::with_items(app, tray_menu_text(english).monitor, true, &refs)
}

/// C-16：显示器热插拔后，在既有"显示器"子菜单上清空并按当前 monitors 重填。
/// 必须跑在主线程（monitor 监听线程经 `run_on_main_thread` 调用）。菜单项 id
/// 仍是 `monitor-{i}`，`build_tray` 里注册的 `on_menu_event` 按 id 前缀匹配，
/// 因此新项无需重新绑定即可正常路由。
pub fn refresh_monitor_menu(app: &tauri::AppHandle) {
    let sub = match app.try_state::<AppState>() {
        // RUST-3：中毒锁恢复（C-15 全仓范式：set_tray_countdown / db.rs lock_db
        // 同款）——此前的 `Err(_) => return` 会让显示器热插拔后的托盘子菜单
        // 从此不再刷新且无痕（静默放弃与全仓恢复范式单点不一致）。
        Some(state) => {
            let slot = state
                .monitor_menu
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            match slot.as_ref() {
                Some(s) => s.clone(),
                None => return,
            }
        }
        None => return,
    };
    // 清空现有子项。remove_at(0) 逐个弹出，直到空。
    while let Ok(Some(_)) = sub.remove_at(0) {}
    // P1（审计修复）：与 build_monitor_submenu 一致，按稳定槽位生成菜单 id。
    let english = language_is_english_str(&crate::settings_mirror::view(app).general.language);
    let slots = monitor::resolve_monitor_slots(app, &app.available_monitors().unwrap_or_default());
    for (slot, m) in &slots {
        let name = m
            .name()
            .cloned()
            .unwrap_or_else(|| monitor_fallback_label(english, *slot));
        let item = match MenuItem::with_id(app, format!("monitor-{slot}"), name, true, None::<&str>)
        {
            Ok(item) => item,
            Err(e) => {
                log::warn!("build monitor menu item failed: {e}");
                continue;
            }
        };
        if let Err(e) = sub.append(&item) {
            log::warn!("append monitor menu item failed: {e}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn language_is_english_only_for_explicit_english() {
        assert!(language_is_english(Some(
            r#"{"general":{"language":"English","taskbar":{"enabled":true}}}"#
        )));
        assert!(!language_is_english(Some(
            r#"{"general":{"language":"简体中文"}}"#
        )));
        // 缺字段 / 类型错 / 非 JSON / None → 默认中文。
        assert!(!language_is_english(Some(r#"{"general":{}}"#)));
        assert!(!language_is_english(Some(
            r#"{"general":{"language":"en"}}"#
        )));
        assert!(!language_is_english(Some(r#"{"general":{"language":1}}"#)));
        assert!(!language_is_english(Some("{oops")));
        assert!(!language_is_english(None));
    }

    #[test]
    fn taskbar_enabled_extracts_only_explicit_bool() {
        // 镜像快照与旧跨窗载荷（多一个 instanceId）同形，都能读到开关。
        let mirror = r#"{"preset":"glass","general":{"language":"简体中文","taskbar":{"enabled":true,"perMonitor":false}}}"#;
        assert_eq!(taskbar_enabled_in_settings_json(mirror), Some(true));
        let sync =
            r#"{"instanceId":"win-1","general":{"taskbar":{"enabled":false}},"shortcuts":{}}"#;
        assert_eq!(taskbar_enabled_in_settings_json(sync), Some(false));
        // 缺字段 / 类型错 / 非 JSON → None（增量回填不得把局部快照当「关」）。
        assert_eq!(taskbar_enabled_in_settings_json(r#"{"general":{}}"#), None);
        assert_eq!(
            taskbar_enabled_in_settings_json(r#"{"general":{"taskbar":{}}}"#),
            None
        );
        assert_eq!(
            taskbar_enabled_in_settings_json(r#"{"general":{"taskbar":{"enabled":"yes"}}}"#),
            None
        );
        assert_eq!(
            taskbar_enabled_in_settings_json(r#"{"preset":"glass"}"#),
            None
        );
        assert_eq!(taskbar_enabled_in_settings_json("{oops"), None);
        assert_eq!(taskbar_enabled_in_settings_json(""), None);
        assert_eq!(taskbar_enabled_in_settings_json("[]"), None);
    }

    #[test]
    fn state_prefs_payload_is_unwrapped_before_reading_taskbar() {
        // state:prefs 载荷是 { revision, settings }；settings 内才是 general.taskbar。
        let payload = serde_json::json!({
            "revision": 1,
            "settings": { "general": { "taskbar": { "enabled": true } } }
        });
        let settings = payload.get("settings").unwrap();
        assert_eq!(taskbar_enabled_in_settings_value(settings), Some(true));
        // 根上直接放 general 的旧形状在包装载荷里读不到——监听必须先解包。
        assert_eq!(taskbar_enabled_in_settings_value(&payload), None);
        // 工厂重置：settings: null 不动状态。
        assert_eq!(
            taskbar_enabled_in_settings_value(
                &serde_json::json!({ "revision": 2, "settings": null })
            ),
            None
        );
    }

    #[test]
    fn with_taskbar_enabled_flips_flag_and_keeps_everything_else() {
        let mirror = r##"{"preset":"glass","zoom":1.2,"general":{"language":"English","clipboard":{"enabled":true},
            "taskbar":{"enabled":false,"perMonitor":true,"states":{"desktop":{"accent":"acrylic","color":"#08c"}},
            "ignoredWindows":{"classes":["X"],"titles":[],"processes":["a.exe"]}}},"shortcuts":{"new-task":"Ctrl+Alt+N"}}"##;
        let out = with_taskbar_enabled(Some(mirror), true);
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        // 目标字段翻转。
        assert_eq!(v["general"]["taskbar"]["enabled"], serde_json::json!(true));
        assert_eq!(taskbar_enabled_in_settings_json(&out), Some(true));
        // 兄弟字段 / 上层字段 / 任务栏其余字段全部保留。
        assert_eq!(v["preset"], "glass");
        assert_eq!(v["zoom"], 1.2);
        assert_eq!(v["general"]["language"], "English");
        assert_eq!(v["general"]["clipboard"]["enabled"], true);
        assert_eq!(v["general"]["taskbar"]["perMonitor"], true);
        assert_eq!(
            v["general"]["taskbar"]["states"]["desktop"]["accent"],
            "acrylic"
        );
        assert_eq!(
            v["general"]["taskbar"]["ignoredWindows"]["processes"][0],
            "a.exe"
        );
        assert_eq!(v["shortcuts"]["new-task"], "Ctrl+Alt+N");
        // 改写后的快照可被引擎侧同一条容错解析读回：开关生效，其余沿用镜像。
        let cfg = crate::taskbar::parse_taskbar_config(&out);
        assert!(cfg.enabled);
        assert!(cfg.per_monitor);
        assert_eq!(
            cfg.states.desktop.appearance.accent,
            crate::taskbar::TaskbarAccent::Acrylic
        );
        assert_eq!(cfg.ignored_windows.classes, ["X"]);
        // 再翻回去幂等。
        let back = with_taskbar_enabled(Some(&out), false);
        assert_eq!(taskbar_enabled_in_settings_json(&back), Some(false));
        assert!(!crate::taskbar::parse_taskbar_config(&back).enabled);
    }

    #[test]
    fn with_taskbar_enabled_builds_missing_path_and_repairs_bad_types() {
        // 镜像尚不存在（首次运行未保存过设置）→ 最小快照。
        let out = with_taskbar_enabled(None, true);
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&out).unwrap(),
            serde_json::json!({"general":{"taskbar":{"enabled":true}}})
        );
        assert!(crate::taskbar::parse_taskbar_config(&out).enabled);
        // 非 JSON / 非对象根 → 同样从空对象起建，不 panic。
        for bad in ["", "{oops", "[]", "42", "\"str\""] {
            assert_eq!(
                taskbar_enabled_in_settings_json(&with_taskbar_enabled(Some(bad), true)),
                Some(true),
                "{bad:?}"
            );
        }
        // 缺 general / 缺 taskbar / general 或 taskbar 类型错 → 补建为对象，兄弟字段保留。
        let out = with_taskbar_enabled(Some(r#"{"preset":"glass"}"#), false);
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["preset"], "glass");
        assert_eq!(v["general"]["taskbar"]["enabled"], false);
        let out = with_taskbar_enabled(Some(r#"{"general":{"language":"English"}}"#), true);
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert_eq!(v["general"]["language"], "English");
        assert_eq!(v["general"]["taskbar"]["enabled"], true);
        let out = with_taskbar_enabled(Some(r#"{"general":7}"#), true);
        assert_eq!(taskbar_enabled_in_settings_json(&out), Some(true));
        let out = with_taskbar_enabled(Some(r#"{"general":{"taskbar":"nope"}}"#), true);
        assert_eq!(taskbar_enabled_in_settings_json(&out), Some(true));
    }
}
