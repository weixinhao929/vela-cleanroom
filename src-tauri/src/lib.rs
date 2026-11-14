/// 「失败可接受，但必须留痕」的 IO 包装（P2-15）。
///
/// 为什么需要：全仓 470+ 处 `let _ = ...`，多数是正确的 best-effort
/// （清缓存、删临时文件），但当它落在**备份清理 / 缩略图写入 / 注册表更新 /
/// 槽位持久化**上时，就变成「坏了没人知道」。手写
/// `if let Err(e) = ... { log::warn!(...) }` 太长，于是节奏性地退回 `let _ =`。
///
/// 用法：`best_effort!("清缩略图缓存", std::fs::remove_file(&thumb));`
/// 只在失败时打 `warn`，返回值永远是 `()`（不影响控制流）。
///
/// 注意：macro_rules 是词法作用域，本定义必须出现在**所有 `mod` 声明之前**
/// ——子模块在 `mod foo;` 处即完成宏解析。
macro_rules! best_effort {
    ($ctx:expr, $expr:expr) => {{
        if let Err(e) = $expr {
            log::warn!("{}: {e}", $ctx);
        }
    }};
}

mod anticapture;
mod appdock;
mod audio;
mod audio_events;
mod auto_organize;
/// 指数退避的单一来源（纯函数 + 带游标状态机）：五处重试循环共用同一套算术。
mod backoff;
mod backup;
mod bluetooth;
mod brightness;
mod cli;
mod clipboard;
mod color;
mod command_exec;
/// 命令结果面（第四轮候选 09）：`spawn_blocking` 的 JoinError 与命令错误
/// 类型的唯一收口。域模块按需迁移，未迁移的 `DbResult` 命令行为不变。
mod command_result;
mod commands;

//
mod crash_dump;
mod db;
/// 小组件层的桌面锚定（替代 tao `always_on_bottom` 的绝对沉底）。
mod desktop_anchor;
//
mod double_tap;
/// DPAPI 凭据加解密公共模块（C-5 从 email.rs 提取：IMAP 密码 / Todoist token 共用）。
mod dpapi;
mod dragdrop_patch;
mod email;
mod excel;
mod file_history;
mod files;
/// Focus 上下文：tasks / deadlines / sessions / interruptions 的行级仓储。
mod focus;
mod game;
/// 全局左键监视（灵动岛展开面的岛外点击收起，二.9）：条件式 WH_MOUSE_LL。
mod global_input;
mod gpu;
mod hashfile;
mod image_util;
/// 按 key 键控的协作式取消作业登记（搬运 / 批量删除 / 哈希共用）。
mod job_registry;
/// 启动台（Dock 栏「开始」按钮唤起的大号应用面板）：独立全屏置顶窗，
/// 首次唤起建窗、之后复用；不参与 monitor.rs 的小组件层窗口对账。
mod launcher;
/// M3 layout 上下文：widgets / views / dock / shelf / appdock / widget-config
/// 的单一权威服务。
mod layout;
mod live_folder;
mod logging;
mod media;
mod mem_trim;
mod models;
mod monitor;
/// 桌面层对账的**规划半段**：吃事实快照（拓扑 / 内容 flags）出 `LayerPlan`，
/// 无 AppHandle、无 IO（IO 全在 `monitor.rs`）。拆出来是为了让 swap /
/// primary-bottom / dock-present 这些组合规则能被普通单测覆盖。
mod monitor_plan;
mod net_history;
/// Notify 上下文：通知历史的行级仓储。
mod notify;
/// M5 运维上下文：启动安全模式与卫星进程监督（ADR-0013）。
mod ops;
/// OS 通知点击回调基建（tauri-winrt-notification 直发 + 进程内激活回调）。
mod os_notify;
mod palette;
mod path_policy;
/// Prefs 上下文：settings 与 localStorage 镜像的行级仓储。
mod prefs;
mod presence;
mod preset_package;
//
mod process_watch;
//
mod push_server;
/// 共享基础设施：仓储门面 / 通用入库收敛。
mod shared;
pub use crate::shared::repositories;
/// 卫星窗创建配方（launcher / snip / super-panel / taskbar-net / quick-note）：
/// harden → 建窗 → 物理落位 → 防捕获 → 首帧兜底的唯一装配点。
mod satellite_window;
/// 外部日程摄取的接收端（默认关）：待确认计划保管 + `ingest:commit` 回执监听，
/// 落盘一律交前端（docs/specs/schedule-ingest.md §5）。
mod schedule_ingest;
/// 设置镜像单一读取/变更通知助手（A-4/B-2：六处样板收敛 + 轮询事件化）。
mod settings_keys;
mod settings_mirror;
mod shell_open;
mod shortcut_watch;
mod shortcuts;
mod snip;
mod storage_util;
//
mod super_panel;
mod sys_actions;
//
mod sysnotify;
mod system;
mod system_integration;
/// 任务栏自定义契约面（TB-CORE）：Wave 1 其余会话按 `taskbar::*` 路径消费，
/// 声明为 pub 使契约项在消费者落地前不被判为 dead_code。
pub mod taskbar;
mod taskbar_net;
/// 墙钟时间戳的单一来源（epoch 毫秒）：六份 `SystemTime` 样板收敛到此。
mod time_util;
/// 外部待办镜像（Todoist → Vela 单向轮询，docs/specs/todoist-mirror.md）：
/// 设置镜像驱动的轮询线程 + token DPAPI 存取 + 经 ingest 管道落盘。
mod todoist;
/// 写队列的持久化 outbox（P1-03）：队列跨进程存活，重启用同一 uuid 重发。
mod todoist_outbox;
/// Todoist 写回队列（Vela → Todoist，docs/specs/todoist-writeback.md）：
/// 前端只投 WriteOp，HTTP/幂等/退避/映射回填全在本模块，token 不出 Rust。
mod todoist_write;
mod tray;
mod update_admission;
mod update_sig;
mod wallpaper;
/// Wallpaper Engine 兼容：小组件层窗口标记为工具窗口，避免全屏检测误暂停壁纸。
mod wallpaper_compat;
/// 监视器注册表（架构评审「次选 · 监视器注册表 ×3」）：auto_organize /
/// live_folder / shortcut_watch 三处共用的「key/owner → 句柄 + 指纹 + 销毁 +
/// rebind」账本；notify 回调与事件语义仍留在各域。
mod watch_registry;
mod watcher_pool;
mod webview_builder;
mod widget;
mod win_com;
//
mod win_context;
mod win_probe;
mod win_shell;
//
mod window_ops;
mod windows;

pub use db::{DbError, MIGRATIONS};
pub use models::{AppData, Deadline, ImportResult, PomodoroSession, Task};

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use rusqlite::Connection;
use tauri::{Emitter, Manager};

use command_result::{blocking_msg, CommandResult};

/// Set only by the tray "退出" item. The run-loop exit guard blocks every other
/// exit request (so the desktop widget layer never disappears unexpectedly) but
/// must let an explicit user quit through.
pub(crate) static ALLOW_EXIT: AtomicBool = AtomicBool::new(false);

/// P3 心跳开关（默认开）：番茄钟运行时 primary 前端置 true，停止/暂停置
/// false。纯内存态，不持久化——重启后由前端挂载时按 isRunning 重新表态。
/// widget-0 销毁时不再关停（见 RunEvent::Destroyed 注释）：failover 广播
/// 让其余窗口继续驱动 tick。
static HEARTBEAT_ENABLED: AtomicBool = AtomicBool::new(true);
static HEARTBEAT_GATE: Mutex<()> = Mutex::new(());
static HEARTBEAT_CV: std::sync::Condvar = std::sync::Condvar::new();

/// A-tick failover 下沉 Rust（二期）：primary（widget-0）前端每收到一次
/// 心跳回一次 ack，Rust 据此判定 primary WebView 是否存活。持续失联超
/// 过该阈值即切换为全 widget 窗口 + 设置窗广播——此前副屏靠隐藏 WebView
/// 里被 Chromium 节流到 ~1 次/分的 JS interval 轮询 localStorage 竞选，
/// 失联检测本身就会晚到分钟级。
const HEARTBEAT_ACK_TIMEOUT_MS: u64 = 5_000;
/// 0 = 从未 ack（启用后 primary 一拍都没应答，视同失联）。启用瞬间在
/// set_heartbeat 里播种为当前时间，给 primary 一个完整的超时窗口。
static HEARTBEAT_LAST_ACK_MS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

use time_util::now_unix_ms;

/// failover 判定（纯函数，便于单测）：primary 距上次 ack 超过阈值即广播。
fn heartbeat_should_failover(now_ms: u64, last_ack_ms: u64) -> bool {
    now_ms.saturating_sub(last_ack_ms) > HEARTBEAT_ACK_TIMEOUT_MS
}

/// 设置心跳开关并唤醒挂起的心跳线程（见 setup 内 A-tick 注释）。启用时
/// 播种 ack 时间戳：新一轮计时从「开启」而非「上次 ack」起算。
fn set_heartbeat(enabled: bool) {
    HEARTBEAT_ENABLED.store(enabled, Ordering::SeqCst);
    if enabled {
        HEARTBEAT_LAST_ACK_MS.store(now_unix_ms(), Ordering::SeqCst);
    }
    HEARTBEAT_CV.notify_all();
}

/// P3：前端（primary widget-0）按番茄钟 isRunning 调用。F1/P3 补窗口闸门
/// （调用方 GlobalPomodoroTicker / StandbyPomodoroTicker 跑在 widget-* 与
/// settings）：低信任窗不该能驱动心跳线程的启停节律。
#[tauri::command]
fn set_heartbeat_enabled(window: tauri::Window, enabled: bool) -> Result<(), String> {
    require_trusted(&window)?;
    set_heartbeat(enabled);
    Ok(())
}

/// A-tick failover：primary 对每拍心跳的应答。只认当前主小组件窗的 ack——
/// failover 广播的接收窗（副屏/设置窗）若也回 ack，primary 真死后就再也
/// 回不到定向模式了。口径与 [`windows::primary_widget_label`] 同源，不写死
/// widget-0：槽位映射里没有 slot 0 的机器 primary 是 widget-N（见 windows.rs
/// 注释），写死会让 ack 永远被拒、定向投递永远打不到窗口，应用静默停在
/// 「5s 后广播」的退化态。
#[tauri::command]
fn heartbeat_ack(window: tauri::WebviewWindow) {
    if crate::windows::primary_widget_label(window.app_handle()).as_deref() == Some(window.label())
    {
        HEARTBEAT_LAST_ACK_MS.store(now_unix_ms(), Ordering::SeqCst);
    }
}

/// C9：窗口身份（label 的等价类）。
///
/// 为什么先分类再查表：此前「这个窗能调什么」被编码在两处——本模块的
/// [`Cap`]（8 档）与 `command_exec::Tier`（3 档），两者覆盖的窗口集合并不
/// 相同（`Tier::Trusted` 含 snip / taskbar-net，`Cap::Ui` 不含），拒绝还有
/// 两种线上形态。现在 label → kind 只在这里分类一次，[`Cap`] 的每一行都以
/// kind 为列，闸门只有一个入口 [`gate`]。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum WindowKind {
    /// 设置窗（`settings`）。
    Settings,
    /// 桌面小组件层（`widget-<slot>`）。
    Widget,
    /// 截图浮层（`snip`）。
    Snip,
    /// 任务栏网速条（`taskbar-net`）。
    TaskbarNet,
    /// 启动台（[`launcher::LABEL`]）。
    Launcher,
    /// 取词/粘贴面板（`super-panel`，本地承载）。
    SuperPanel,
    /// 全屏预览（`fullscreen`，本地承载）。
    Fullscreen,
    /// 速记窗（`quick-note`，capability 写权限已撤）。
    QuickNote,
    /// 远程页（`web-preview`）：任何档位都拒绝。
    WebPreview,
    /// 未登记 label（含空串）：任何档位都拒绝。
    Unknown,
}

impl WindowKind {
    /// label → kind（纯函数，唯一分类器）。
    pub(crate) fn of(label: &str) -> Self {
        if label == "settings" {
            Self::Settings
        } else if label.starts_with("widget-") {
            Self::Widget
        } else if label == "snip" {
            Self::Snip
        } else if label == "taskbar-net" {
            Self::TaskbarNet
        } else if label == launcher::LABEL {
            Self::Launcher
        } else if label == "super-panel" {
            Self::SuperPanel
        } else if label == "fullscreen" {
            Self::Fullscreen
        } else if label == "quick-note" {
            Self::QuickNote
        } else if label == "web-preview" {
            Self::WebPreview
        } else {
            Self::Unknown
        }
    }
}

/// 命令级权限档（P1-5）。
///
/// `trusted_window` 是单一布尔，等于「只要能跑 JS 就什么都能调」：
/// `taskbar-net`（常驻、零交互、只显示两个数字）与 `snip`（截图期间存在）
/// 都能调 `list_clipboard_history`（剪贴板明文）、`launch_app`、
/// `delete_with_undo`、`sys_power_action`、`download_update`。
/// 团队已为「系统枚举」做过一次收窄（[`enum_system_window`]），这里把
/// 定档推广成枚举，命令声明自己需要哪一档。
///
/// C9：档位不再各自捏一套 label 判据，全部是 [`WindowKind`] 的一行真值表
/// （见 [`Cap::allows_kind`]）。新增命令请声明已有档位；真的需要新集合时
/// 加一行并在 `capability_matrix_tests` 的 GOLDEN 表里写明。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Cap {
    /// 全功能受信窗口：settings + widget-* + launcher（启动台要读应用清单、
    /// 提取图标并启动应用，与桌面层同一信任面；它不持有 Settings 档），以及
    /// super-panel（本地承载的粘贴态动作面）。
    Ui,
    /// 历史 `trusted_window` 口径 = [`Cap::Ui`] + snip + taskbar-net。
    ///
    /// 只服务「只订阅/只读、无写面无执行」的既有命令（心跳、镜像读写、
    /// 崩溃上报等）。高危命令不要用它——`check-window-gates.mjs` 的
    /// REQUIRED_CAP 也不接受它。
    Trusted,
    /// 设置窗独有（备份恢复、日志、邮件账户、更新安装）。
    Settings,
    /// 剪贴板**历史与明文**面（列表 / 全文 / 缩略图 / 置顶 / 删除 / 回写 /
    /// 读系统剪贴板文本）：settings + widget-*。
    ///
    /// P1-06：此前本档含 `snip`，于是截图浮层也能读用户刚复制的口令；
    /// 现在 `snip` 只持有 [`Cap::ClipboardWrite`]（它唯一需要的能力是
    /// 「把截图写进剪贴板」），`taskbar-net` 两档都没有。
    Clipboard,
    /// 剪贴板**写入**（覆盖用户剪贴板内容）：settings + widget-* + snip +
    /// super-panel。截图导出走这条（`copy_image_to_clipboard`）；读历史 /
    /// 明文仍要 [`Cap::Clipboard`]，所以 snip / super-panel 都拿不到剪贴板
    /// 明文。
    ClipboardWrite,
    /// 截图画布（仅 snip）。
    Snip,
    /// 任务栏网速条（仅 taskbar-net）。
    TaskbarNet,
    /// 邮件面（账户元数据 / 拉信 / 已读回写 / 删除）：settings + widget-*。
    ///
    /// P1-11：此前这四条命令是 [`Cap::Ui`]，于是 launcher / super-panel 也能用
    /// 已存凭据读邮件、删信件——两者都不是邮件组件的宿主（EmailWidget 只挂在
    /// widget-*）。收窄后「被注入的非邮件窗」连凭据面都摸不到，攻击面从
    /// 「任意受信窗」缩到「设置窗 + 桌面层」。
    Email,
    /// P2-14：系统枚举面（磁盘 / 网卡 / 电池详情）：settings + widget-* +
    /// snip。比 [`Cap::Trusted`] 少一个 taskbar-net——该零交互小窗进 trusted
    /// 只为订阅 sys:stats 速率广播，不该顺带获得硬件/连接枚举能力。
    EnumSystem,
    /// E-6：非敏感只读外观状态（壁纸取色）：[`Cap::Trusted`] + fullscreen。
    /// super-panel / fullscreen 由本应用本地内容承载（非远程页）；
    /// web-preview / quick-note 仍被拒。
    LocalUi,
    /// M2：设置只读投影（`prefs_snapshot`）——权威在 SQLite，每个本地承载
    /// 窗口都要能拉起同一份投影（含 fullscreen / quick-note，它们只读外观
    /// 与语言）。写面另有 [`Cap::Ui`] / [`Cap::Settings`]。
    PrefsRead,
    /// P2-15：便签写面（`layout_set_notes` / `layout_set_notes_trash`）。
    /// 此前与读面共用 [`Cap::PrefsRead`]，于是 snip / taskbar-net 等只读窗
    /// 也能改任意实例的便签；写面只给真正承载便签的桌面层与速记窗。
    NotesWrite,
}

impl Cap {
    /// 窗口 label 是否持有该档能力（= 分类后查表）。
    pub(crate) fn allows(self, label: &str) -> bool {
        self.allows_kind(WindowKind::of(label))
    }

    /// 真值表：档位 × 窗口类。**本函数是全仓唯一的窗口权限表**。
    ///
    /// 每一行都写明完整集合（不用 `!matches!` 之类的补集写法，新增
    /// [`WindowKind`] 时能一眼看出该类的落点）。
    pub(crate) fn allows_kind(self, kind: WindowKind) -> bool {
        use WindowKind as K;
        match self {
            // P1-14：`super-panel` 是本地承载的 UI 窗（与 local_ui_window 同
            // 口径，非远程页），面板动作面要经 `open_path` /
            // `delete_to_recycle_bin` 等 Cap::Ui 命令才能落地；此前它不在任
            // 何档位里，点「打开」「移入回收站」全被闸门静默拒绝。它只需要
            // 剪贴板**写入**（复制图片），明文面仍限 settings + widget-*。
            // 不要顺手把 snip / taskbar-net 并进来：它们各自有专属档。
            Cap::Ui => matches!(kind, K::Settings | K::Widget | K::Launcher | K::SuperPanel),
            Cap::Trusted => matches!(
                kind,
                K::Settings | K::Widget | K::Launcher | K::SuperPanel | K::Snip | K::TaskbarNet
            ),
            Cap::Settings => matches!(kind, K::Settings),
            // P1-06：剪贴板明文只给设置窗与剪贴板组件（widget-*）。snip 不在
            // 其中——它只需要「写」剪贴板（见 ClipboardWrite）。
            Cap::Clipboard => matches!(kind, K::Settings | K::Widget),
            // 写入面：在明文面之上多一个 snip（截图导出）与 super-panel
            // （P1-14：粘贴图片 / 复制路径）。
            Cap::ClipboardWrite => {
                matches!(kind, K::Settings | K::Widget | K::Snip | K::SuperPanel)
            }
            Cap::Snip => matches!(kind, K::Snip),
            Cap::TaskbarNet => matches!(kind, K::TaskbarNet),
            // P1-11：邮件面只给「配置方（设置窗）」与「宿主（桌面层
            // EmailWidget）」。launcher / super-panel 从这里掉出去——它们没有
            // 邮件入口，此前只是因为整批邮件命令挂在 Cap::Ui 上而顺带拿到。
            Cap::Email => matches!(kind, K::Settings | K::Widget),
            Cap::EnumSystem => matches!(kind, K::Settings | K::Widget | K::Snip),
            Cap::LocalUi => matches!(
                kind,
                K::Settings
                    | K::Widget
                    | K::Launcher
                    | K::SuperPanel
                    | K::Snip
                    | K::TaskbarNet
                    | K::Fullscreen
            ),
            // M2：全部本地承载窗口都持有设置只读面；远程页与未知 label 拒绝。
            Cap::PrefsRead => matches!(
                kind,
                K::Settings
                    | K::Widget
                    | K::Launcher
                    | K::SuperPanel
                    | K::Snip
                    | K::TaskbarNet
                    | K::Fullscreen
                    | K::QuickNote
            ),
            // 便签写面：桌面层（NotesWidget）/ 速记窗 / super-panel（粘贴态
            // 动作「存为便签」）/ 设置窗（便签配置页的回收站恢复与清空）。
            // 读面仍保持 PrefsRead。
            Cap::NotesWrite => {
                matches!(kind, K::Settings | K::Widget | K::QuickNote | K::SuperPanel)
            }
        }
    }
}

/// 拒绝文案（**唯一**形态）：`GateError`、`DbError::Denied` 与所有
/// `Result<_, String>` 闸门都输出这一句，前端只 string-match 这一种。
pub(crate) const DENIED_MSG: &str = "untrusted window";

/// 闸门拒绝。`label` / `cap` 只供日志与测试定位，`Display` 恒为
/// [`DENIED_MSG`]。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct GateError {
    label: String,
    cap: Cap,
}

impl GateError {
    /// 拒绝某窗口的某档命令。
    pub(crate) fn denied(label: &str, cap: Cap) -> Self {
        Self {
            label: label.to_string(),
            cap,
        }
    }

    /// `Result<_, String>` 命令面的形态。
    pub(crate) fn into_string(self) -> String {
        DENIED_MSG.to_string()
    }
}

impl std::fmt::Display for GateError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(DENIED_MSG)
    }
}

impl From<GateError> for String {
    fn from(e: GateError) -> Self {
        e.into_string()
    }
}

impl From<GateError> for crate::db::DbError {
    /// C9：窗口拒绝与设置键拒绝共用 `Denied` 变体与同一句线上文案；label
    /// 只随 payload 进日志。
    fn from(e: GateError) -> Self {
        crate::db::DbError::Denied(e.label)
    }
}

/// 唯一的窗口策略缝（C9）：`label × Cap → 放行 / 拒绝`。
///
/// 所有 `require_*` 助手、`command_exec` 的命令闸门与 `Tier`（已删除）都归
/// 并到这里；测试直接对着这张表跑（见 `capability_matrix_tests`）。
pub(crate) fn gate(label: &str, cap: Cap) -> Result<(), GateError> {
    if cap.allows(label) {
        Ok(())
    } else {
        Err(GateError::denied(label, cap))
    }
}

/// 命令闸门（`Result<_, String>` 命令面的薄封装）。
pub(crate) fn require_cap(window: &tauri::Window, cap: Cap) -> Result<(), String> {
    gate(window.label(), cap).map_err(GateError::into_string)
}

/// C-7/C-8/C-19 命令级窗口闸门：自定义 Tauri 命令不受 capability 门控，任何
/// webview 都能调用。桌面小组件层（`widget-*`）合法地需要启动应用、浏览/删除
/// 文件、贴图、读课表，`settings` 拥有恢复备份/读日志/邮件账户管理流；`snip`
/// 截图覆盖窗需要写剪贴板/落盘/钉图；`taskbar-net` 任务栏网速条需要订阅系统
/// 监控广播（A-5 补闸时被误伤，恒显 "—"）。除此之外（`quick-note` 及任何未知
/// 窗口）一律拒绝，作为纵深防御的命令级防线。
///
/// C9：本谓词与其余 `*_window` 一样只是 [`Cap::Trusted`] 的一行**别名**（不再
/// 自带判据）。`check-window-gates.mjs` 的清单仍以它为准，新命令请直接用
/// [`gate`] / [`require_cap`] 声明具体档位。
pub(crate) fn trusted_window(label: &str) -> bool {
    Cap::Trusted.allows(label)
}

/// P2-14：系统枚举面的收窄闸门（[`Cap::EnumSystem`] 的别名）。
pub(crate) fn enum_system_window(label: &str) -> bool {
    Cap::EnumSystem.allows(label)
}

/// E-6：非敏感只读外观状态的放宽闸门（[`Cap::LocalUi`] 的别名）。
pub(crate) fn local_ui_window(label: &str) -> bool {
    Cap::LocalUi.allows(label)
}

/// P2-14：`self_window_action`（窗口「操作自己」）的额外放行名单。
///
/// 该命令只作用于调用者**本窗**（拿不到 label 参数），因此危害面只来自「调用
/// 方本身是不是本应用自己的内容」：远程页（web-preview）与未知 label 一律拒。
/// 主判据仍是 [`local_ui_window`]（受信窗 + super-panel / fullscreen）；这里只
/// 补 `quick-note`——它的 allow-show / allow-set-focus / allow-unminimize 已从
/// capability 撤掉（此前这个最低信任窗能按 label 弹 / 抢焦点于任意窗口，含设置
/// 窗与桌面层），首帧自显与关闭退场改由本命令承担。
///
/// C9：不再是自带的 label 比较，而是 [`WindowKind::QuickNote`] 的别名。
pub(crate) fn quick_note_self_window(label: &str) -> bool {
    WindowKind::of(label) == WindowKind::QuickNote
}

/// A-5：命令级窗口闸门（`Result<_, String>` 命令面）。C9 起只是
/// [`gate`]`(label, Cap::Trusted)` 的别名——六种助手不再各自持有判据。
pub(crate) fn require_trusted(window: &tauri::Window) -> Result<(), String> {
    require_cap(window, Cap::Trusted)
}

/// 同 [`require_trusted`]，档位为 [`Cap::Settings`]（敏感读命令）。
pub(crate) fn require_settings_window(window: &tauri::Window) -> Result<(), String> {
    require_cap(window, Cap::Settings)
}

/// 同 [`require_trusted`]，档位为 [`Cap::LocalUi`]（非敏感只读外观状态）。
pub(crate) fn require_local_ui(window: &tauri::Window) -> Result<(), String> {
    require_cap(window, Cap::LocalUi)
}

/// 主小组件窗专属闸门：只放行承担主屏职责的那个 widget 窗口（口径同
/// [`windows::primary_widget_label`]）。用于「整表写 / 单例执行」路径（如
/// 一次性迁移合并导入）——这类路径必须只有一个执行窗，多窗并发会重复写。
/// 不写死 widget-0：没有 slot 0 的机器上 primary 是 widget-N，写死会让迁移
/// 永远被拒（静默失效）。
///
/// 这是唯一不是「label 查表」的闸门：主屏职责取决于运行时槽位映射。判定
/// 前置仍走 [`gate`]（必须是 [`Cap::Ui`] 窗）——`primary_widget_label` 只会
/// 返回 `widget-*`，故这层前置不放宽任何窗口。
pub(crate) fn require_primary_widget(window: &tauri::Window) -> Result<(), String> {
    gate(window.label(), Cap::Ui)?;
    if crate::windows::primary_widget_label(window.app_handle()).as_deref() == Some(window.label())
    {
        Ok(())
    } else {
        Err(DENIED_MSG.into())
    }
}

/// 最小化判定：Win32 WM_SIZE 的 SIZE_MINIMIZED 携带 0x0 客户区，tao 原样
/// 转发为 `Resized(0,0)`（tao 至今没有 Minimized 事件，见其 event_loop 注释）。
/// 正常拖拽调尺寸不会出现 0x0。
#[cfg(windows)]
fn is_minimize_resize(width: u32, height: u32) -> bool {
    width == 0 && height == 0
}

/// P-占用①：窗口最小化时挂起 WebView 渲染。tao/wry 都不把 Win32 最小化
/// 同步给 WebView2 控制器（wry 的 parent_subclass_proc 对 SIZE_MINIMIZED 只
/// 跳过 SetBounds，不做 SetIsVisible），Chromium 因此认为页面依然可见：
/// rAF 不节流、合成失去 present 阻塞后自由空转——实测最小化中的设置窗烧
/// 50%+ 渲染 CPU 并把 GPU 进程顶到整核（present 无限速）。这里经全局窗口
/// 事件兜底：识别 `Resized(0,0)` 后调 `Webview::hide()/show()`，只翻转
/// 控制器可见性（`document.hidden` 随之翻转，前端 installAppVisibilityGate
/// 的 CSS 暂停与 Chromium 自身的 rAF/定时器节流同时生效），不动窗口本身，
/// 任务栏按钮与还原路径不受影响。普通 `hide()` 藏起的窗口（super-panel
/// 等）由祖先可见性链被 Chromium 判隐，无需也不应在此 show()——故恢复
/// 分支先查 `window.is_visible()`（最小化时 IsWindowVisible 仍为真，不受
/// 该守卫影响）。重复调用幂等，无状态可失步。
pub(crate) fn suspend_webview_when_minimized(window: &tauri::Window, event: &tauri::WindowEvent) {
    #[cfg(windows)]
    {
        if let tauri::WindowEvent::Resized(size) = event {
            if is_minimize_resize(size.width, size.height) {
                for w in window.webviews() {
                    if let Err(e) = w.hide() {
                        log::warn!("minimize-suspend: hide webview '{}' failed: {e}", w.label());
                    }
                }
            } else if window.is_visible().unwrap_or(false) {
                for w in window.webviews() {
                    if let Err(e) = w.show() {
                        log::warn!("minimize-suspend: show webview '{}' failed: {e}", w.label());
                    }
                }
            }
        }
    }
    #[cfg(not(windows))]
    {
        let _ = (window, event);
    }
}

/// Managed application state holding the SQLite connection plus the widget
/// layer's interactive-region cache (keyed by window label) and edit-mode flag.
pub struct AppState {
    db: Mutex<Connection>,
    /// C-1：只读命令（list_*/get_setting/export/create_backup 阶段一）用的第二
    /// 条连接。与写连接 = 独立 Mutex，重备份/导入持 `db` 锁期间读路径不阻塞。
    /// R6：只读连接池（原单连接 + Mutex，备份导出期间全部只读命令串行）。
    read_db: crate::db::ReadPool,
    /// P1-B：命中矩形 / 视口 / 编辑模式的单一事实源。钩子热路径经
    /// `widget` 模块的静态入口直接读同一个 `Arc`（不再每条鼠标事件抢
    /// Tauri state 锁）；命令与几何重采经本字段访问，见 widget::HitTables。
    hit_tables: Arc<widget::HitTables>,
    always_on_top: Mutex<bool>,
    /// C-16 托盘"显示器"子菜单句柄：显示器热插拔后重建其子项（原菜单只在
    /// 启动时按当时 monitors 构建一次，拔线后菜单项仍指向已销毁的 widget-N）。
    monitor_menu: Mutex<Option<tauri::menu::Submenu<tauri::Wry>>>,
}

/// 路径后缀拼接（OsString，F1/P3）：`format!("{}-wal", path.display())` 一类
/// lossy 派生在路径含非 UTF-8 字节时产出的是「替换字符变体」，与真身路径
/// 失配——rename 悄悄指向不存在的文件。OsString 原样追加则始终派生自真身。
fn path_with_suffix(p: &std::path::Path, suffix: &str) -> PathBuf {
    let mut s = p.as_os_str().to_os_string();
    s.push(suffix);
    PathBuf::from(s)
}

//
pub fn vela_data_dir(app: &tauri::AppHandle) -> Result<PathBuf, tauri::Error> {
    let dir = app.path().app_data_dir()?;
    if cfg!(debug_assertions) {
        Ok(path_with_suffix(&dir, "-dev"))
    } else {
        Ok(dir)
    }
}

fn default_db_path(app: &tauri::AppHandle) -> PathBuf {
    // 审计修复：解析失败时不能静默落到当前工作目录（便携/服务方式拉起时
    // 可能是系统目录或网络盘，且数据多副本分散难排查）；退到用户临时目录
    // 并大声告警，与 backup.rs 的 backups_dir 策略一致。
    match vela_data_dir(app) {
        Ok(dir) => dir.join("focus-desk.db"),
        Err(e) => {
            log::error!("app_data_dir resolve failed, falling back to temp dir: {e}");
            std::env::temp_dir()
                .join("com.cleanroom.focusdesk")
                .join("focus-desk.db")
        }
    }
}

/// 日志目录（S1）：`<app_data>/logs`。
///
/// 在 `run()` 早期 AppHandle 还不存在，因此按平台约定直接推导；
/// identifier 必须与 `tauri.conf.json` 的 `identifier` 保持一致，否则
/// 日志会写到与数据库不同的目录里。
fn early_log_dir() -> Option<PathBuf> {
    // 必须与 tauri.conf.json 的 identifier 完全一致。
    const IDENTIFIER: &str = "com.cleanroom.focusdesk";
    #[cfg(target_os = "windows")]
    let base = std::env::var_os("APPDATA").map(PathBuf::from);
    #[cfg(target_os = "macos")]
    let base =
        std::env::var_os("HOME").map(|h| PathBuf::from(h).join("Library/Application Support"));
    #[cfg(all(unix, not(target_os = "macos")))]
    let base = std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/share")));
    base.map(|b| {
        let root = b.join(IDENTIFIER);
        // 与 vela_data_dir 同款：debug 构建落 `-dev` 目录，日志不混流。
        // 后缀拼接同用 OsString 版（F1/P3）：与 vela_data_dir 的派生保持
        // 逐字节一致，非 UTF-8 路径下日志目录才不会与数据目录分叉。
        let dir = if cfg!(debug_assertions) {
            path_with_suffix(&root, "-dev")
        } else {
            root
        };
        dir.join("logs")
    })
}

/// §4.9 崩溃记录文件：`<app_data>/crash-log.json`（logs 目录旁）。
fn early_crash_file() -> Option<PathBuf> {
    early_log_dir().and_then(|d| d.parent().map(|p| p.join(logging::CRASH_FILE_NAME)))
}

/// §4.9 前端崩溃汇聚：crash-log.ts 每记录一条（小组件错误边界 / 全局
/// 未捕获异常）就上报一次，与 Rust panic 落同一个计数文件。桌面层与
/// 设置窗都可能崩，故走 trusted_window 而非 settings_only。
#[tauri::command]
async fn report_frontend_crash(
    window: tauri::Window,
    source: String,
    detail: Option<String>,
    message: String,
) -> CommandResult<()> {
    require_trusted(&window)?;
    let label = window.label().to_string();
    // 广播句柄随闭包进阻塞线程：落库成功后广播 crash:logged，设置窗诊断区
    //（崩溃统计 / 崩溃日志）据此即时刷新——此前要等设置窗重新获得焦点。
    let app = window.app_handle().clone();
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]（闭包已返回 `Result<_, String>`）。
    blocking_msg(move || {
        let path = early_crash_file().ok_or_else(|| "无法定位崩溃记录文件".to_string())?;
        let summary = match detail.as_deref() {
            Some(d) if !d.trim().is_empty() => format!("{message} ({d})"),
            _ => message,
        };
        let rec = logging::CrashRecord {
            ts: logging::now_ms(),
            kind: "frontend".to_string(),
            source: logging::truncate_chars(&format!("{label}:{source}"), 120),
            summary: logging::truncate_chars(&summary, 600),
        };
        let res = logging::record_crash(&path, rec, logging::now_ms());
        if res.is_ok() {
            let _ = app.emit("crash:logged", ());
        }
        res
    })
    .await
}

/// §4.9 诊断区读取：近 7 天崩溃次数 + 最近 panic 摘要。仅设置窗口。
#[tauri::command]
async fn get_crash_stats(window: tauri::Window) -> CommandResult<logging::CrashStats> {
    require_settings_window(&window)?;
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]（闭包已返回 `Result<_, String>`）。
    blocking_msg(|| {
        let path = early_crash_file().ok_or_else(|| "无法定位崩溃记录文件".to_string())?;
        let records = logging::load_crashes(&path);
        Ok(logging::crash_stats(&records, logging::now_ms()))
    })
    .await
}

/// §4.9 诊断区清空崩溃记录文件（统计面板的「清空」）。仅设置窗口。
/// 成功后广播 crash:logged——统计与日志两个面板据此即时回到空态（与
/// report_frontend_crash 落库后的广播同协议）。
#[tauri::command]
async fn clear_crash_stats(window: tauri::Window, app: tauri::AppHandle) -> CommandResult<()> {
    require_settings_window(&window)?;
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]（闭包已返回 `Result<_, String>`）。
    blocking_msg(move || {
        let path = early_crash_file().ok_or_else(|| "无法定位崩溃记录文件".to_string())?;
        logging::clear_crashes(&path)?;
        use tauri::Emitter;
        let _ = app.emit("crash:logged", ());
        Ok(())
    })
    .await
}

/// RS-07：崩溃转储开关读取（诊断区「崩溃转储」块挂载时取初值）。仅设置窗口。
/// 缺省 = 启用（`crash_dump::read_dump_enabled`：文件缺失/损坏都按启用处理，
/// 老用户升级后行为不变）。
#[tauri::command]
async fn get_crash_dump_enabled(
    window: tauri::Window,
    app: tauri::AppHandle,
) -> CommandResult<bool> {
    require_settings_window(&window)?;
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]（闭包已返回 `Result<_, String>`）。
    blocking_msg(move || {
        let dir = vela_data_dir(&app).map_err(|e| format!("无法定位数据目录: {e}"))?;
        Ok(crash_dump::read_dump_enabled(&dir))
    })
    .await
}

/// RS-07：崩溃转储开关写入（原子量即时生效 + 持久化到 `<app_data>/crash-dump.cfg`）。
/// 仅设置窗口。
#[tauri::command]
async fn set_crash_dump_enabled(
    window: tauri::Window,
    app: tauri::AppHandle,
    enabled: bool,
) -> CommandResult<()> {
    require_settings_window(&window)?;
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]（闭包已返回 `Result<_, String>`）。
    blocking_msg(move || {
        let dir = vela_data_dir(&app).map_err(|e| format!("无法定位数据目录: {e}"))?;
        crash_dump::set_crash_dump_enabled(&dir, enabled)
    })
    .await
}

/// RS-07：一键清除崩溃转储（只删本模块产出的 `vela-*.dmp/.txt`）。返回删除
/// 的文件数（0 = 本来就没有）。仅设置窗口。
#[tauri::command]
async fn clear_crash_dumps(window: tauri::Window, app: tauri::AppHandle) -> CommandResult<usize> {
    require_settings_window(&window)?;
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]（闭包已返回 `Result<_, String>`）。
    blocking_msg(move || {
        let dir = vela_data_dir(&app).map_err(|e| format!("无法定位数据目录: {e}"))?;
        crash_dump::clear_crash_dumps(&dir)
    })
    .await
}

/// B7：常规页「导入设置」的文件选择 + 读取（对话框与读取都在 Rust 侧完成，
/// 路径不进 WebView——与 import_preset_package 同模式）。返回文件文本；
/// None = 用户取消。仅设置窗口；5MB 上限防误选大文件全量读入。
#[tauri::command]
async fn import_settings_file(window: tauri::Window) -> CommandResult<Option<String>> {
    require_settings_window(&window)?;
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]（闭包已返回 `Result<_, String>`；
    // 用户取消仍是 `Ok(None)`，不变成错误）。
    blocking_msg(move || {
        let Some(path) = files::parented_file_dialog(&window)
            .set_title("导入设置")
            .add_filter("Vela 设置", &["json"])
            .pick_file()
        else {
            return Ok(None);
        };
        // R-9：先按 metadata 预检大小再整读——此前先 read 后判 5MB，超大文件
        // 会整块进内存后才被拒绝。
        let meta = std::fs::metadata(&path).map_err(|e| format!("读取文件失败: {e}"))?;
        if meta.len() > 5 * 1024 * 1024 {
            return Err("文件过大".into());
        }
        let bytes = std::fs::read(&path).map_err(|e| format!("读取文件失败: {e}"))?;
        if bytes.len() as u64 > 5 * 1024 * 1024 {
            return Err("文件过大".into());
        }
        String::from_utf8(bytes)
            .map(Some)
            .map_err(|_| "不是有效的文本文件".to_string())
    })
    .await
}

/// 打开日志目录（供设置页"查看运行日志"按钮使用）。
#[tauri::command]
fn open_log_dir(window: tauri::Window) -> Result<(), String> {
    // E-6：运行日志目录仅设置窗可打开（C-19 敏感面）。
    crate::require_settings_window(&window)?;
    let dir = early_log_dir().ok_or_else(|| "无法定位日志目录".to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("无法创建日志目录: {e}"))?;
    shell_open::open_explorer(dir.as_os_str()).map_err(|e| format!("无法打开日志目录: {e}"))
}

/// 目录里文件名最新的 `vela-YYYYMMDD.log`（日志按天滚动，日期字典序即时间序）。
fn latest_log_file(dir: &std::path::Path) -> Option<std::path::PathBuf> {
    let mut best: Option<(String, std::path::PathBuf)> = None;
    for entry in std::fs::read_dir(dir).ok()?.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.starts_with("vela-") || !name.ends_with(".log") {
            continue;
        }
        let stem = &name["vela-".len()..name.len() - ".log".len()];
        if stem.len() != 8 || !stem.bytes().all(|b| b.is_ascii_digit()) {
            continue;
        }
        if best.as_ref().is_none_or(|(d, _)| stem > d.as_str()) {
            best = Some((stem.to_string(), entry.path()));
        }
    }
    best.map(|(_, p)| p)
}

/// 读取最近的日志文本（尾部 N 行），供设置页内联查看。
/// C-19：运行日志属敏感信息，仅设置窗口可读。
#[tauri::command]
async fn read_recent_log(window: tauri::Window, lines: Option<usize>) -> CommandResult<String> {
    require_settings_window(&window)?;
    let want = lines.unwrap_or(200).min(2000);
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]（闭包已返回 `Result<_, String>`）。
    blocking_msg(move || {
        let dir = early_log_dir().ok_or_else(|| "无法定位日志目录".to_string())?;
        // 跨天边界（应用从昨天一直跑到今天凌晨、今天还没写过日志）优先读
        // 今天，缺失时退到目录里最近的一份——昨天的崩溃不至于查无此日志。
        let today = chrono::Local::now().format("%Y%m%d").to_string();
        let today_path = dir.join(format!("vela-{today}.log"));
        let path = if today_path.is_file() {
            today_path
        } else {
            match latest_log_file(&dir) {
                Some(p) => p,
                // 目录里一份日志都没有：与「文件为空」同口径，前端显示暂无记录。
                None => return Ok(String::new()),
            }
        };
        let meta = std::fs::metadata(&path).map_err(|e| format!("读取日志失败: {e}"))?;
        if !meta.is_file() {
            return Ok(String::new());
        }
        use std::io::{BufReader, Read, Seek, SeekFrom};
        let mut file = std::fs::File::open(&path).map_err(|e| format!("读取日志失败: {e}"))?;
        // 只从尾部读：日志可增长到数 MB，read_to_string 会全量读盘+分配，
        // 而 99% 的内容马上被丢弃。按"行数上限 × 平均行长"倒推起点，不足
        // 再从头读。
        let avg_line = 160usize;
        let tail_bytes = want.saturating_mul(avg_line).saturating_add(4096) as u64;
        let size = meta.len();
        let start = size.saturating_sub(tail_bytes);
        file.seek(SeekFrom::Start(start))
            .map_err(|e| format!("读取日志失败: {e}"))?;
        let mut reader = BufReader::new(file);
        // 按字节读 + lossy 解码：中文日志下倒推起点极易落在多字节 UTF-8 序列
        // 中间，read_to_string 会直接 InvalidData 让整条命令报错（R-1）。
        let mut bytes = Vec::new();
        reader
            .read_to_end(&mut bytes)
            .map_err(|e| format!("读取日志失败: {e}"))?;
        let raw = String::from_utf8_lossy(&bytes);
        // 起点若落在行中间，首行是半截（且可能带 lossy 替换符），丢弃。
        let body = if start > 0 && raw.contains('\n') {
            raw.split_once('\n').map(|(_, rest)| rest).unwrap_or("")
        } else {
            raw.as_ref()
        };
        let all: Vec<&str> = body.lines().collect();
        let begin = all.len().saturating_sub(want);
        Ok(all[begin..].join("\n"))
    })
    .await
}

/// RunEvent::Exit 的清理动作（显式退出路径在 ExitRequested 内提前调用后
/// process::exit，不会再到 Exit 分支，两处共用本函数保持口径一致）：
/// F-9 恢复线 1 任务栏还原 → 快捷键注销 → clean-exit 标记。
fn run_exit_cleanup(app_handle: &tauri::AppHandle) {
    taskbar::restore_all();
    // 卫星进程必须晚于 taskbar restore（host 可能持有注入会话）。
    shared::host_supervisor::shutdown_all();
    shortcuts::unregister_all(app_handle);
    // P3-13：给在飞的哈希任务置取消位——退出路径随后 process::exit，不置位的话
    // worker 会一直读盘到进程被终结（大文件场景下磁盘与 CPU 被无谓占满）。
    let cancelled = hashfile::cancel_all();
    if cancelled > 0 {
        log::info!("退出：已取消 {cancelled} 个在飞哈希任务");
    }
    // R-3：显式退出随后 process::exit 直接终结采样线程，先把当日未落库
    // 增量（≤60s）冲账落库，兑现「只要进程活着账不丢」。
    net_history::flush_for_exit(app_handle);
    // [CRASH-DUMP] clean-exit 标记（下次启动据此区分正常/异常退出）。
    if let Some(data_dir) = early_log_dir().and_then(|d| d.parent().map(PathBuf::from)) {
        crash_dump::write_clean_marker(&data_dir);
    }
    // 文件日志走缓冲写：显式退出路径随后 process::exit，不 flush 会丢最后
    // 几行（含退出原因本身）。
    log::logger().flush();
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // 日志目录需要 AppHandle 才能解析，而 `run()` 早于 `setup()`。
    // 这里先用平台标准路径直接推导（与 Tauri 的 app_data_dir 一致），
    // 从而让启动最早期的日志也能落盘 —— 启动失败恰恰是最需要日志的场景。
    logging::init(early_log_dir());
    log::info!("Vela starting");
    // M5 真机矩阵：tao 在 WM_ENDSESSION 里直接 process::exit，不会发
    // RunEvent::Exit/ExitRequested——关机/注销的 clean marker 只能靠自建隐藏
    // 窗口处理 WM_QUERYENDSESSION / WM_ENDSESSION 补上（见 shared/session_end.rs）。
    if let Some(data_dir) = early_log_dir().and_then(|d| d.parent().map(PathBuf::from)) {
        shared::session_end::install(data_dir);
    }
    // §4.9 崩溃计数第一步：panic 先记日志 + 崩溃文件，再交默认 hook 打印。
    // 自重启（第二步）待诊断区数据支撑后再决定，此处只计数。
    logging::install_panic_hook(early_crash_file());
    // A-8：主线程 panic 的任务栏还原动作注入（logging 保持零业务依赖）。
    logging::set_panic_restore(taskbar::restore_all);
    //
    if let Some(data_dir) = early_log_dir().and_then(|d| d.parent().map(PathBuf::from)) {
        crash_dump::install_exception_filter(&data_dir);
        // R-6：崩溃转储目录按「最近 10 份 / 超 30 天」清理——此前全仓唯一
        // 只增不减的目录，崩溃循环 + 常驻数月会持续累积 .dmp。
        crash_dump::prune_crashlogs(&data_dir);
        // P2-18：「上次异常退出」提示不再在 run() 里发——此处早于
        // `tauri::Builder`，WinRT toast 最可能尚未就绪，且失败被
        // notify_internal 内部吞掉。提示改到 setup 内（窗口/托盘就绪后）
        // 执行并留日志，见 setup 末尾。
    }

    tauri::Builder::default()
        // 单实例必须是第一个插件：其 setup 在其余插件与本 app setup（建窗/托盘/
        // 数据库）之前运行，第二实例在此处把 argv 转发给首实例后立即
        // process::exit——不进 run 循环，故不与 ALLOW_EXIT 退出门控交互。
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            log::info!("second instance forwarded argv: {argv:?}");
            cli::handle_second_instance(app, &argv, &cwd);
        }))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(shortcuts::plugin())
        // P-占用①：所有窗口的 Resized 事件都过一遍最小化挂起钩子（含设置
        // 窗/速记窗等用户可最小化的窗），详见函数注释。
        .on_window_event(|window, event| {
            suspend_webview_when_minimized(window, event);
        })
        .setup(|app| {
            // P0-3：把应用数据目录登记进删除围栏——`backups/`（30 份滚动备份）
            // 与 `operations/`（撤销栈）是用户唯一的恢复路径，不能被文件面板
            // 的删除命令删掉。release 与 debug（`-dev`）两个变体一并保护。
            if let Ok(base) = app.path().app_data_dir() {
                let dev = PathBuf::from(format!("{}-dev", base.display()));
                crate::files::set_protected_data_dirs(vec![base, dev]);
            }
            // M5 / ADR-0013：启动熔断必须早于建窗、任务栏注入与卫星拉起。
            // 顺序：读上次标记 → 写本次 session marker → 由 ops 决定安全模式。
            let startup_data_dir =
                early_log_dir().and_then(|d| d.parent().map(PathBuf::from));
            let last_shutdown =
                startup_data_dir.as_deref().and_then(crash_dump::check_last_shutdown);
            if let Some(dir) = startup_data_dir.as_deref() {
                crash_dump::mark_session_open(dir);
            }
            let safe_mode =
                ops::startup_guard::init(startup_data_dir.as_deref(), last_shutdown.is_some());
            let db_path = default_db_path(app.handle());
            // E-9: a migration failure must not silently crash the app before any
            // window exists. Preserve the offending DB (plus WAL sidecars) aside,
            // then rebuild a fresh one; the preserved file stays available for
            // manual recovery. Only if a fresh DB *also* fails do we surface the
            // error (the `.expect` below) — by then the log carries full context.
            //
            // 审计修复：归档重建是"库损坏"的最后手段，不应把瞬时性错误
            // （SQLITE_BUSY / IO 占用）也误判为损坏——那会让应用以空库静默
            // 启动、用户看到全部数据"消失"，且当日自动备份会把空快照固化。
            // 因此先做短重试；仅当重试后仍失败才走归档路径。归档 rename
            // 失败也必须留痕，不能 `let _` 吞掉。
            let conn = {
                let mut last_err: Option<crate::db::DbError> = None;
                let mut opened: Option<rusqlite::Connection> = None;
                for attempt in 0..3u32 {
                    match db::open_and_migrate(&db_path, MIGRATIONS) {
                        Ok(c) => {
                            opened = Some(c);
                            break;
                        }
                        Err(e) => {
                            // RD-10：库版本高于本二进制是**终态**错误——重试
                            // 无意义，更不可走下面的「归档 + 重建」：那份库
                            // 属于更新版本，归档重建只会让回滚用户看到空库。
                            // 直接上抛可读错误（启动失败优于静默写坏数据）。
                            if matches!(e, crate::db::DbError::SchemaTooNew { .. }) {
                                log::error!("database schema too new: {e}");
                                return Err(e.to_string().into());
                            }
                            log::warn!("database open/migrate failed (attempt {}): {e}", attempt + 1);
                            last_err = Some(e);
                            if attempt + 1 < 3 {
                                std::thread::sleep(std::time::Duration::from_millis(
                                    250 * (attempt as u64 + 1),
                                ));
                            }
                        }
                    }
                }
                match opened {
                    Some(c) => c,
                    None => {
                        let e = last_err.unwrap_or_else(|| {
                            crate::db::DbError::Task("database open failed".into())
                        });
                        /* R2-01：只有字节层面的损坏（CORRUPT/NOTADB）才允许归档
                           重建；CANTOPEN/BUSY/IO 等瞬时故障保留原库并让启动失败，
                           由用户释放句柄后重启，绝不静默建空库。 */
                        if !crate::db::is_corruption(&e) {
                            let kind = if crate::db::is_transient(&e) {
                                "transient"
                            } else {
                                "unknown"
                            };
                            log::error!(
                                "database open/migrate failed after retries ({kind}): {e}; preserving DB and failing startup"
                            );
                            return Err(e.to_string().into());
                        }
                        log::error!("database corrupted after retries ({e}); archiving and rebuilding");
                        let ts = chrono::Utc::now().format("%Y%m%d%H%M%S");
                        let archive = PathBuf::from(format!("{}.corrupt-{}", db_path.display(), ts));
                        if let Err(re) = std::fs::rename(&db_path, &archive) {
                            log::error!("archiving corrupt DB failed: {re}");
                        }
                        // F1/P3：sidecar 后缀用 OsString 拼接（path_with_suffix）
                        // 而非 `format!("{}-wal", …display())`——display() 的
                        // lossy 输出在非 UTF-8 路径下与真身失配，rename 会
                        // 静默指向不存在的文件，WAL/SHM 残件留在原地污染
                        // 重建后的新库。
                        for sidecar in ["-wal", "-shm"] {
                            if let Err(re) = std::fs::rename(
                                path_with_suffix(&db_path, sidecar),
                                path_with_suffix(&archive, sidecar),
                            ) {
                                log::warn!("archiving {sidecar} sidecar failed: {re}");
                            }
                        }
                        db::open_and_migrate(&db_path, MIGRATIONS).map_err(|e2| {
                            log::error!("fresh database rebuild also failed: {e2}");
                            format!("database unrecoverable: {e2}")
                        })?
                    }
                }
            };
            // RD-09：启动时一次性清扫历史遗留的孤儿映射（旧版本删除任务时从不
            // 清理 `task_external_refs`）。启动期是最安全的清理点：写回队列尚未
            // 开始（内存队列为空），不会抢在「删除任务 → delete op 反查」之间把
            // 还要用的映射清掉；失败只留痕，不影响启动。
            match conn.execute(
                "DELETE FROM task_external_refs WHERE local_id NOT IN (SELECT id FROM tasks)",
                [],
            ) {
                Ok(n) if n > 0 => log::info!("purged {n} orphan task_external_refs rows"),
                Ok(_) => {}
                Err(e) => log::warn!("orphan task_external_refs purge failed: {e}"),
            }
            let read_pool = db::ReadPool::new(&db_path)
                .map_err(|e| format!("open read pool failed: {e}"))?;
            app.manage(AppState {
                db: Mutex::new(conn),
                read_db: read_pool,
                hit_tables: Arc::new(widget::HitTables::new()),
                always_on_top: Mutex::new(false),
                monitor_menu: Mutex::new(None),
            });
            /* P1-B：把同一份命中表登记给 widget 模块的静态入口（钩子热路径
            零 state 锁）。必须在 start_click_through_poller 之前。 */
            widget::init_hit_tables(app.state::<AppState>().hit_tables.clone());
            app.manage(system::SystemSampler::new());
            app.manage(system::StatsBroadcaster::new());
            log::info!("opened database at {:?}", db_path);

            // W-153 网络流量记录器：按持久化开关恢复（默认关——常驻采样
            // 线程属后台行为，opt-in；开启后 10s 采样 / 60s 增量落库并承载
            // W-170 网速/日流量阈值系统通知）。
            net_history::init_traffic_recorder(app.handle());
            // P2-8 任务栏网速条：按持久化开关恢复（贴靠 Shell_TrayWnd）。
            taskbar_net::restore(app.handle());

            //
            anticapture::prime_from_mirror(app.handle());
            log::info!("reconciling initial widget windows");
            monitor::reconcile_widget_windows_blocking(app.handle());
            // Hot-plug: keep the widget-window set in sync when displays are
            // connected / disconnected or change resolution.
            monitor::start_monitor_watcher(app.handle().clone());
            widget::start_click_through_poller(app.handle().clone(), !safe_mode);
            // 拖放目标补注册：页面 load 挂点在 monitor.rs 建窗处；本周期
            // 线程兜底渲染进程崩溃后窗口树重建的漂移（见 dragdrop_patch）。
            dragdrop_patch::spawn_drop_target_refresher(app.handle().clone());
            // §4.6 presence：前台全屏 + 输入空闲统一感知线程（原 game.rs 全屏
            // watcher 并入），空闲时暂停 sys:stats / 音频采样。
            presence::start_presence_watcher(app.handle().clone());
            // §4.4 壁纸跟随主题：WM_SETTINGCHANGE 监听 + 30s 轮询兜底，壁纸换了
            // 才 emit wallpaper:changed（path+mtime 缓存，同图不重算）。
            wallpaper::start_wallpaper_watcher(app.handle().clone());
            // §4.8 SMTC 事件化：WinRT 事件 → media:snapshot，变化才发。
            media::start_media_event_watcher(app.handle().clone());
            // §4.10 剪贴板历史：AddClipboardFormatListener 消息线程 → 单工作
            // 线程捕获入库（采集开关从设置镜像实时读取）。
            clipboard::start_clipboard_watcher(app.handle().clone());
            // 一.1 系统 Toast 监听（水位线 + 回退护栏 + 自愈 + 看门狗）。
            sysnotify::start_system_notification_watcher(app.handle().clone());
            //
            audio_events::start_audio_endpoint_watcher(app.handle().clone());
            // 一.3 本地 HTTP 推送入口（默认关，设置镜像控制端口与开关）。
            push_server::start_push_server(app.handle().clone());
            // 外部日程摄取：计划登记由 push_server 的 /api/ingest/plan 路由
            // 触发，回执走 commit_ingest_plan 命令面（R10-P2-13：事件面无来源
            // 校验，listen_any 曾向 web-preview 远程页开放伪造入口）。
            // 外部待办镜像（Todoist → Vela 单向轮询，默认关，设置镜像驱动；
            // webhook 需公网端点不可行，规格 docs/specs/todoist-mirror.md §0）。
            todoist::start_todoist_poller(app.handle().clone());
            // 写回队列线程（Vela → Todoist，默认空队列；与轮询线程各自退避、
            // 共享配额闸门。规格 docs/specs/todoist-writeback.md §3）。
            todoist_write::start_todoist_writer(app.handle().clone());
            // P2-02：命令面板编排 TTL 心跳（30s）——前端漏发关闭事件时兜底撤销。
            windows::start_palette_sentinel(app.handle().clone());
            // 二.9 全局左键监视：预埋 AppHandle（钩子在首次启用时惰性安装）。
            // P2-18：安全模式的承诺包含「不加载低级钩子」，WH_MOUSE_LL 也
            // 不能例外；托盘「重新启用高级集成」会再调 init。
            if ops::startup_guard::is_safe() {
                log::info!("global_input: 安全模式已禁用低级鼠标钩子");
            } else {
                global_input::init(app.handle().clone());
            }
            //
            super_panel::init(app.handle().clone());
            //
            double_tap::init(app.handle().clone());
            // [ANTICAPTURE] 镜像变更监视线程（翻转时全量重放 / 解除）。
            anticapture::start_anticapture_watcher(app.handle().clone());
            //
            process_watch::start_process_watcher(app.handle().clone());

            // A-tick failover：番茄钟主时钟下沉 Rust。隐藏 WebView 的 1s 定时器
            // 会被 Chromium 节流到 ~1次/分（副屏倒计时分钟级跳动），widget-0
            // 建窗失败则整体停摆。原生线程每秒广播 app:heartbeat，事件派发
            // 不受 webview 节流；primary 前端据此驱动 tickPomodoro（幂等）。
            //
            // failover 下沉（二期）：定向投递 widget-0，primary 每拍回
            // heartbeat_ack；失联超过 5s（WebView 崩溃/被杀/僵死）或 widget-0
            // 不存在（拔主屏）时切换为全 widget 窗口 + 设置窗广播——副屏不再
            // 依赖自身被节流的 JS interval 轮询 localStorage 竞选，接管检测在
            // 原生线程内 5s 必达。primary 恢复应答的下一拍自动回到定向模式。
            // 副屏/设置窗的候补消费是事件驱动的：收不到心跳就天然不 tick，
            // 无需让位协议。tickPomodoro 幂等（墙钟锚点），短暂双主无副作用。
            //
            // P3：番茄钟没在跑时心跳是纯空转（tick 幂等 no-op）。前端 primary
            // 在 isRunning 翻转时调 set_heartbeat_enabled；停用时线程在 Condvar
            // 上真挂起（零唤醒）。默认开启：前端尚未表态（旧包/挂载失败）时
            // 保持旧行为。
            {
                let heartbeat_handle = app.handle().clone();
                std::thread::spawn(move || loop {
                    if HEARTBEAT_ENABLED.load(Ordering::SeqCst) {
                        std::thread::sleep(std::time::Duration::from_secs(1));
                        let now_ms = now_unix_ms();
                        let payload = now_ms;
                        // 定向目标 = 当前主小组件窗（口径同 primary_widget_label），
                        // 不写死 widget-0——没有 slot 0 的机器上 primary 是 widget-N。
                        // primary 不存在时直接走广播：否则 ack 播种窗口期（set_heartbeat
                        // 启用瞬间）会一直往不存在的 widget-0 投递，直到 5s 超时才广播。
                        let primary = crate::windows::primary_widget_label(&heartbeat_handle);
                        if primary.is_none()
                            || heartbeat_should_failover(
                                now_ms,
                                HEARTBEAT_LAST_ACK_MS.load(Ordering::SeqCst),
                            )
                        {
                            for (label, _win) in heartbeat_handle.webview_windows() {
                                // quick-note / taskbar-net 不参与：速记窗无番茄钟
                                // UI，任务栏网速条必须保持零交互低占用。
                                if !(label == "settings" || label.starts_with("widget-")) {
                                    continue;
                                }
                                let _ = tauri::Emitter::emit_to(
                                    &heartbeat_handle,
                                    label,
                                    "app:heartbeat",
                                    payload,
                                );
                            }
                        } else if let Some(label) = primary {
                            let _ = tauri::Emitter::emit_to(
                                &heartbeat_handle,
                                label.as_str(),
                                "app:heartbeat",
                                payload,
                            );
                        }
                    } else {
                        // 挂起直到重新启用；谓词循环防虚假唤醒，store 先于
                        // notify 完成无丢失唤醒窗口。
                        let mut guard = HEARTBEAT_GATE
                            .lock()
                            .unwrap_or_else(|p| p.into_inner());
                        while !HEARTBEAT_ENABLED.load(Ordering::SeqCst) {
                            guard = HEARTBEAT_CV
                                .wait(guard)
                                .unwrap_or_else(|p| p.into_inner());
                        }
                    }
                });
            }

            // P0-b：仅首次运行弹设置窗（新用户需要落地页）；之后开机直接进
            // 托盘 + 桌面挂件层——设置窗 renderer 不再开机常驻（约 110–185MB），
            // 需要时托盘左键 / Ctrl+Alt+S 唤起（销毁→重建语义，见 windows.rs）。
            windows::show_settings_on_first_boot(app.handle());

            // Q-36（第四轮审查修复）：全屏窗前端 ready ack 监听挂接——
            // windows.rs 的就绪看门狗据此判定 WebView 是否可用（假死时关窗
            // 解困，正常路径无感）。
            windows::listen_fullscreen_ready(app.handle());

            // Global shortcuts: registration failures are logged but non-fatal
            // (e.g. another app already owns the combo).
            shortcuts::register_all(app);

            // System tray (menu + click handlers + countdown item handle).
            tray::build_tray(app, safe_mode)?;
            {
                let enable_app = app.handle().clone();
                let enable_dir = startup_data_dir.clone();
                tray::set_enable_advanced_handler(Arc::new(move || {
                    if let Err(e) = ops::startup_guard::clear(enable_dir.as_deref()) {
                        log::warn!("enable advanced: 清除安全模式失败: {e}");
                        return;
                    }
                    widget::enable_advanced_click_through(enable_app.clone());
                    taskbar::enable_advanced(&enable_app);
                    global_input::init(enable_app.clone());
                    shared::host_supervisor::set_enabled(true);
                    let _ = os_notify::notify_internal("Vela", "高级集成已重新启用");
                    log::info!("enable advanced: 任务栏注入 / 低级钩子 / 卫星监督器已重新启用");
                }));
            }

            // P0：设置窗关闭即销毁（renderer 随之释放）；关闭策略与重建都
            // 在 windows::create_settings_window / show_settings_window 里，
            // 不再在此挂最小化拦截。应用仍常驻托盘。
            // 任务栏自定义（TB-CORE 契约地基）：start 只缓存 AppHandle 供
            // taskbar:* 事件 emit；探测/注入/监听在用户开启后由
            // apply_taskbar_config 链路（TB-INJECT / TB-STATE）驱动。
            // M5：安全模式下只登记 taskbar 模块（命令可回读配置），不探测/注入；
            // 卫星监督器同样不启用。
            // 顺序要紧：`taskbar::start` 会在设置镜像开关为开时立刻拉起注入，
            // 而那条路径要经监督器调 taskbar-host——监督器没 init 就会被
            // 「未启用」挡回去，状态条直接停在 Failed。
            // layout 上下文不直接依赖 shell 的 monitor：把窗口对账钩子注入。
            layout::service::set_content_edge_hook(crate::monitor::request_widget_window_reconcile);
            shared::host_supervisor::init(app.handle(), !safe_mode);
            taskbar::start(app.handle().clone(), !safe_mode);
            #[cfg(debug_assertions)]
            if std::env::var("VELA_HOST_SMOKE").as_deref() == Ok("1") {
                // M5.1 手工联调钩子：装包版本不编译（debug_assertions 关闭）。
                // 启动三个 stub host，便于任务管理器杀进程验证监督器/父进程自退。
                for kind in [
                    host_protocol::HostKind::Taskbar,
                    host_protocol::HostKind::Display,
                    host_protocol::HostKind::Capture,
                ] {
                    match shared::host_supervisor::ensure_started(kind) {
                        Ok(()) => log::info!(
                            "host smoke: {} started, status={:?}, supervisor_enabled={}",
                            kind.label(),
                            shared::host_supervisor::status(kind),
                            shared::host_supervisor::enabled()
                        ),
                        Err(e) => log::warn!("host smoke: {} 启动失败: {e}", kind.label()),
                    }
                }
            }

            // P2-18：崩溃自恢复提示（P3-14 的交付物）改在 setup 内发——窗口与
            // 托盘已就绪，WinRT toast 的运行环境比 `run()`（Builder 之前）可靠。
            // 失败必须留痕：此前 notify_internal 内部 `let _ = ...show()` 把
            // toast 失败吞得干干净净，用户没收到提示、日志里也无从排查。
            if let Some(dir) = &last_shutdown {
                let logs = dir.join("logs");
                if let Err(e) = os_notify::notify_internal(
                    "Vela",
                    &format!(
                        "检测到上次异常退出，已进入安全模式；可查看日志与崩溃转储：{}",
                        logs.display()
                    ),
                ) {
                    log::warn!("last-shutdown toast failed: {e}");
                }
            }
            if safe_mode {
                log::warn!(
                    "启动于安全模式：{}",
                    ops::startup_guard::reason().unwrap_or_else(|| "未知原因".to_string())
                );
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::list_tasks,
            commands::add_task,
            commands::update_task,
            commands::toggle_task,
            commands::delete_task,
            commands::delete_tasks,
            commands::reorder_tasks,
            commands::upsert_task,
            commands::list_deadlines,
            commands::add_deadline,
            commands::update_deadline,
            commands::delete_deadline,
            commands::mark_deadline_notified,
            commands::set_deadline_notified_tiers,
            commands::toggle_deadline,
            commands::set_tray_countdown,
            commands::list_sessions,
            commands::add_session,
            commands::aggregate_sessions,
            commands::hourly_focus_distribution,
            commands::monthly_interruption_breakdown,
            commands::task_focus_breakdown,
            commands::automation_toggle_layer,
            commands::list_interruptions,
            commands::add_interruption,
            commands::list_notifications,
            commands::add_notification,
            commands::restore_notification,
            commands::read_notification,
            commands::read_all_notifications,
            commands::delete_notification,
            commands::clear_notifications,
            commands::export_data,
            commands::import_data,
            commands::import_core_data_keep_sessions,
            commands::import_core_data_merge_history,
            commands::import_core_data_merge,
            commands::merge_sessions,
            commands::merge_interruptions,
            commands::create_backup,
            commands::list_backups,
            commands::get_backups_dir,
            commands::get_setting,
            commands::set_setting,
            commands::mirror_local_storage,
            commands::get_local_storage_mirror,
            commands::delete_setting,
            // M2：prefs 上下文——SQLite 权威的设置投影 / 叶子补丁 / 迁移。
            prefs::commands::prefs_snapshot,
            prefs::commands::prefs_apply,
            prefs::commands::prefs_migrate,
            // M3：layout 上下文——布局快照 / 按实体写入。
            layout::commands::layout_snapshot,
            layout::commands::layout_set_views,
            layout::commands::layout_set_active_view,
            layout::commands::layout_apply_instances,
            layout::commands::layout_apply_groups,
            layout::commands::layout_set_trash,
            layout::commands::layout_set_templates,
            layout::commands::layout_set_dock,
            layout::commands::layout_set_shelf,
            layout::commands::layout_set_appdock,
            layout::commands::layout_set_widget_config,
            // M6：便签（widget 实例数据）权威进 SQLite——读全量 + 两张表写入。
            layout::commands::layout_notes_all,
            layout::commands::layout_set_notes,
            layout::commands::layout_set_notes_trash,
            // M6：focus 上下文——任务/截止/专注记录的只读投影（写入仍在
            // commands.rs，成功后广播 state:focus）+ 配置/习惯整值写入。
            focus::commands::focus_snapshot,
            focus::commands::focus_set_pomodoro_config,
            focus::commands::focus_set_habits,
            focus::commands::focus_set_pomodoro_control,
            commands::reset_app_data,
            hashfile::hash_file,
            snip::start_snip,
            sys_actions::sys_show_desktop,
            sys_actions::sys_task_view,
            sys_actions::sys_close_foreground,
            sys_actions::sys_close_all_stage1,
            sys_actions::sys_close_all_execute,
            //
            sys_actions::sys_power_action,
            //
            sys_actions::sys_move_window_virtual_desktop,
            sys_actions::sys_toggle_system_proxy,
            sys_actions::sys_toggle_high_contrast,
            //
            window_ops::win_toggle_topmost,
            window_ops::win_adjust_opacity,
            window_ops::win_reset_opacity,
            window_ops::win_center_foreground,
            window_ops::win_snap_foreground,
            //
            process_watch::set_process_watch,
            //
            win_context::read_explorer_path,
            win_context::read_browser_url,
            win_context::open_terminal_at,
            win_context::copy_text_to_clipboard,
            //
            super_panel::get_super_panel_payload,
            // 任务栏折叠（系统自动隐藏）：Dock 贴底时让出底边。
            taskbar::autohide::taskbar_get_autohide,
            taskbar::autohide::taskbar_set_autohide,
            // 启动台：唤起 / 主动收起 / 首帧就绪握手。
            launcher::show_launcher_window,
            launcher::hide_launcher,
            launcher::launcher_ready,
            windows::show_fullscreen,
            windows::open_web_preview,
            windows::set_layer_fade_ms,
            windows::is_primary_widget_window,
            // 外部日程摄取（通知中心可编辑清单）：拉待确认计划 + 确认后转交落盘 + 回执。
            schedule_ingest::list_pending_ingest_plans,
            schedule_ingest::apply_ingest_plan,
            schedule_ingest::commit_ingest_plan,
            windows::reopen_settings_window,
            // P3-60：卫星窗「显示/隐藏自己」——替代可按 label 作用于任意窗口的
            // capability 写权限。
            windows::self_window_action,
            snip::get_snip_frame,
            snip::write_snip_png,
            snip::snip_choose_save_path,
            snip::pin_snip_image,
            files::list_directory,
            files::search_files,
            files::open_path,
            files::open_paths,
            files::classify_path,
            files::read_text_file,
            files::read_text_preview,
            files::pick_folder,
            files::pick_file,
            files::list_apps,
            files::get_app_icon,
            appdock::appdock_capabilities,
            appdock::icon::appdock_icon,
            appdock::launch::appdock_resolve,
            appdock::launch::appdock_launch,
            appdock::launch::appdock_reveal,
            appdock::launch::appdock_running,
            files::paths_mtimes,
            files::open_system_location,
            files::known_dirs,
            files::reveal_in_explorer,
            files::delete_to_recycle_bin,
            file_history::delete_with_undo,
            file_history::undo_delete,
            file_history::delete_batch_with_undo,
            file_history::cancel_delete_batch,
            files::transfer_into_dir,
            files::cancel_transfer,
            files::rename_path,
            files::create_entry,
            auto_organize::apply_auto_organize,
            auto_organize::scan_auto_organize,
            auto_organize::check_paths_exist,
            shortcut_watch::apply_shortcut_watch,
            live_folder::apply_live_folders,
            preset_package::export_preset_package,
            preset_package::import_preset_package,
            preset_package::import_preset_package_from_path,
            system_integration::download_gallery_file,
            files::launch_app,
            files::list_uwp_apps,
            files::recycle_bin_count,
            files::gallery_import_file,
            files::gallery_import_bytes,
            files::gallery_delete_file,
            files::gallery_clean_thumbs,
            files::save_sketch_image,
            files::read_sketch_image,
            files::delete_sketch_image,
            files::read_image_data_url,
            open_log_dir,
            read_recent_log,
            report_frontend_crash,
            get_crash_stats,
            clear_crash_stats,
            get_crash_dump_enabled,
            set_crash_dump_enabled,
            clear_crash_dumps,
            import_settings_file,
            excel::read_excel_sheet,
            monitor::list_monitors,
            os_notify::send_os_notification,
            monitor::set_monitor,
            monitor::calibrate_monitor,
            windows::get_layer_visible,
            monitor::reconcile_widget_windows,
            set_heartbeat_enabled,
            heartbeat_ack,
            brightness::list_brightness_monitors,
            brightness::set_brightness,
            system::get_network_details,
            system::get_tcp_connections,
            system::subscribe_system_stats,
            system::unsubscribe_system_stats,
            net_history::get_traffic_summary,
            net_history::get_traffic_daily,
            net_history::set_net_alerts,
            net_history::get_traffic_stats_enabled,
            net_history::set_traffic_stats_enabled,
            taskbar_net::set_taskbar_net_enabled,
            taskbar_net::get_taskbar_net_enabled,
            taskbar_net::taskbar_net_heartbeat,
            taskbar_net::set_taskbar_net_width,
            bluetooth::get_bluetooth_devices,
            bluetooth::open_bluetooth_settings,
            bluetooth::bluetooth_toggle_connection,
            clipboard::read_clipboard_text,
            clipboard::copy_image_to_clipboard,
            clipboard::list_clipboard_history,
            clipboard::get_clipboard_entry,
            clipboard::restore_clipboard_entry,
            clipboard::undo_delete_clipboard_entry,
            clipboard::toggle_clipboard_pin,
            clipboard::delete_clipboard_entry,
            clipboard::clear_clipboard_history,
            clipboard::get_clipboard_thumbnail,
            clipboard::open_clipboard_dir,
            sysnotify::set_sysnotify_enabled,
            global_input::set_global_left_click_watch,
            color::pick_screen_color,
            wallpaper::get_wallpaper_palette,
            wallpaper::set_desktop_wallpaper,
            wallpaper::read_image_thumbnails,
            audio::start_audio_spectrum,
            audio::stop_audio_spectrum,
            audio::toggle_system_mute,
            audio::get_system_mute,
            audio::get_audio_status,
            widget::set_interactive_regions,
            widget::set_edit_mode,
            widget::set_desktop_double_click,
            widget::set_always_on_top,
            widget::get_widget_state,
            widget::widget_cursor_position,
            system_integration::set_autostart,
            system_integration::get_autostart,
            system_integration::get_update_info,
            system_integration::get_velatap_digest,
            system_integration::resolve_latest_tag,
            system_integration::download_update,
            system_integration::install_update,
            system_integration::set_desktop_icons,
            system_integration::get_desktop_icons,
            system_integration::fetch_url_text,
            system_integration::fetch_lyric_page,
            system_integration::net_speed_probe,
            system_integration::net_upload_probe,
            game::get_summon_foreground,
            presence::get_presence_state,
            shortcuts::apply_shortcut_config,
            shortcuts::get_shortcut_config,
            shortcuts::get_shortcut_register_failures,
            taskbar::get_taskbar_config,
            taskbar::apply_taskbar_config,
            taskbar::get_taskbar_status,
            taskbar::get_taskbar_capabilities,
            taskbar::reset_taskbar_state,
            taskbar::preview_taskbar_state,
            taskbar::restart_explorer,
            media::get_system_media_info,
            media::control_system_media,
            media::pomodoro_media_pause_all,
            media::pomodoro_media_resume,
            media::list_media_sessions,
            media::select_media_session,
            media::get_media_sessions_page,
            media::set_media_behavior,
            media::get_media_behavior,
            media::open_media_player,
            media::adjust_media_app_volume,
            email::fetch_emails,
            email::mark_email_seen,
            email::delete_email,
            email::save_email_accounts,
            email::load_email_accounts,
            email::test_email_account,
            todoist::save_todoist_token,
            todoist::load_todoist_token,
            todoist::test_todoist_token,
            todoist::clear_todoist_token,
            todoist::todoist_sync_status,
            todoist_write::todoist_queue_write,
            todoist_write::todoist_write_status,
            update_sig::verify_update_manifest,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Vela")
        // Keep the app resident: log and block any exit request that didn't
        // come from the tray "退出" item, so the widget layer never disappears.
        .run(|app_handle, event| {
            match &event {
                tauri::RunEvent::ExitRequested { api, code, .. } => {
                    if ALLOW_EXIT.load(Ordering::SeqCst) {
                        log::info!("RunEvent::ExitRequested (code={code:?}) — explicit quit, allowing exit");
                        // P0（2026-10-03 案例）：显式退出不能只交回 tao 事件循环等它
                        // 自行 break——RequestExit 是用户事件，tao 的 runner 在派发后
                        // 停在 HandlingMainEvents，只有后续某窗口的 WM_PAINT 触发
                        // redraw_events_cleared 才会回到 Idle、循环才检查 Exit 位。
                        // 全部窗口隐藏/空闲（设置窗已隐藏、widget 层无绘制）时这一拍
                        // 永远不来：循环继续泵消息（托盘仍响应、再次退出只重复本日志）
                        // 但永不终止，用户只能任务管理器杀进程。这里主动做完
                        // RunEvent::Exit 的清理后直接终止进程，退出变成确定性动作。
                        run_exit_cleanup(app_handle);
                        std::process::exit(0);
                    }
                    // code == None：不是 app.exit() 发起的退出。本应用的常驻
                    // 窗口（settings 拦截关闭、widget 层常驻）在运行期不会
                    // 全部销毁，所以这条路径实际只会来自 Windows 注销/关机
                    // 的会话结束——prevent_exit 会把本应用列入"阻止关机"。
                    if code.is_none() {
                        log::info!("RunEvent::ExitRequested without code (session end) — allowing exit");
                        return;
                    }
                    log::warn!("RunEvent::ExitRequested (code={code:?}) — preventing exit");
                    api.prevent_exit();
                    let _ = app_handle.emit("app:exit-blocked", code);
                }
                tauri::RunEvent::Exit => {
                    log::warn!("RunEvent::Exit — app exiting");
                    run_exit_cleanup(app_handle);
                }
                tauri::RunEvent::WindowEvent { label, event: tauri::WindowEvent::Destroyed, .. } => {
                    // 集中清理窗口级资源：被销毁的 webview 不会再执行
                    // 前端 cleanup（monitor.rs 热拔显示器直接 destroy），
                    // 残留订阅会让广播/采集线程永久空转、regions 留下
                    // 过期的点击命中数据。
                    log::info!("window '{label}' destroyed; releasing per-window resources");
                    // A-tick failover（二期）：主小组件窗销毁（拔主屏/空屏对账/
                    // WebView 崩溃）不再关停心跳——番茄钟若还在跑，其余窗口要
                    // 靠广播接管 tick。把 ack 时间戳清零让下一拍立即进入 failover
                    // 广播（不必等 5s 超时）；重建后新 primary 挂载并恢复应答，
                    // 自动回到定向模式。判定不写死 widget-0：销毁后该窗已从窗口
                    // 枚举移除，「是否曾是 primary」不可靠，故任何 widget 窗销毁
                    // 都清一次——多播一拍是幂等 no-op，代价远小于主窗真死却等满 5s。
                    if label.starts_with("widget-") {
                        HEARTBEAT_LAST_ACK_MS.store(0, Ordering::SeqCst);
                        // RW-05：命令面板全局呼出时给主小组件窗做过「临时置顶 +
                        // 解除桌面锚定」的编排，正常由前端 command-palette:closed
                        // 撤销。面板打开期间这扇窗被销毁（拔主屏 / 空屏对账 /
                        // WebView 崩溃）后事件永远不会来——必须就地撤销，否则
                        // 「后续呼出不再置顶」且幸存的窗永久停在 topmost 且脱离
                        // 桌面层。只有编排所有者才触发（见 release_..._if_owner）。
                        crate::windows::release_palette_window_if_owner(app_handle, label);
                        // R10-P3：销毁确凿后才发 primary-changed——monitor.rs 的
                        // apply_widget_layer_plan 在 destroy() 只是投递时（窗口仍
                        // 在枚举内）就发过一次，载荷可能是已死窗口的 label；此处
                        // 死窗已从 manager 摘除，拿到的 primary 必然新鲜（幸存的
                        // 单例宿主窗不会再看不到事件）。
                        crate::windows::emit_primary_widget_changed(app_handle);
                        // P1：顶层挂件窗（widget-top-*）销毁未必伴随一次几何
                        // 重采（monitor.rs 的销毁路径有，Destroy 事件兜住其余），
                        // 就地重算「可见顶层窗计数」——死窗已从 manager 摘除，
                        // 主线程上这次枚举是本地查询，钩子线程继续只读原子值。
                        crate::widget::refresh_top_visible_count(app_handle);
                    }
                    if let Some(bc) = app_handle.try_state::<system::StatsBroadcaster>() {
                        bc.drop_window(label);
                    }
                    audio::drop_window(label);
                    global_input::drop_window(label);
                    // 实时文件夹 watcher 按实例 id 登记，但注册来源是窗口——
                    // 窗口崩溃/强销时前端 cleanup 不会跑，集中回收防句柄与
                    // 接收线程残留。
                    live_folder::drop_window(label);
                    // 自动整理的窗口级登记同款兜底：窗口销毁时回收其名下状态，
                    // 防止广播/整理线程对着已死窗口空转。
                    auto_organize::drop_window(label);
                    if let Some(state) = app_handle.try_state::<AppState>() {
                        // P1-8：快照式写侧——clone 出新 HashMap 删键后换新 Arc
                        //（读侧钩子线程持旧快照自然走完）；无该窗口的键时零分配。
                        let mut guard = state
                            .hit_tables
                            .regions
                            .write()
                            .unwrap_or_else(|p| p.into_inner());
                        if guard.contains_key(label) {
                            let mut next = (**guard).clone();
                            next.remove(label);
                            *guard = Arc::new(next);
                        }
                        drop(guard);
                        let mut vguard = state
                            .hit_tables
                            .viewports
                            .write()
                            .unwrap_or_else(|p| p.into_inner());
                        if vguard.contains_key(label) {
                            let mut next = (**vguard).clone();
                            next.remove(label);
                            *vguard = Arc::new(next);
                        }
                    }
                }
                _ => {}
            }
        });
}

#[cfg(test)]
mod heartbeat_tests {
    use super::{heartbeat_should_failover, HEARTBEAT_ACK_TIMEOUT_MS};

    #[test]
    fn fresh_ack_stays_targeted() {
        // 刚 ack 过（含启用瞬间播种）绝不能误判失联——否则每轮启动都闪一拍广播。
        assert!(!heartbeat_should_failover(1_000_000, 1_000_000));
        assert!(!heartbeat_should_failover(
            1_000_000 + HEARTBEAT_ACK_TIMEOUT_MS,
            1_000_000
        ));
    }

    #[test]
    fn stale_ack_triggers_failover() {
        assert!(heartbeat_should_failover(
            1_000_000 + HEARTBEAT_ACK_TIMEOUT_MS + 1,
            1_000_000
        ));
    }

    #[test]
    fn never_acked_is_failover() {
        // 0 = 从未应答（widget-0 建窗失败 / 销毁时清零）：超时窗口按启用时刻起算
        // 已由 set_heartbeat 播种覆盖，此处兜底任意迟到读数直接广播。
        assert!(heartbeat_should_failover(HEARTBEAT_ACK_TIMEOUT_MS * 10, 0));
    }

    #[test]
    fn clock_skew_is_clamped() {
        // ack 时间戳来自 SystemTime，NTP 回拨不应产生巨大差值导致误广播；
        // saturating_sub 保证最坏差 0（不 failover）。
        assert!(!heartbeat_should_failover(500, 100_000));
    }
}

#[cfg(all(test, windows))]
mod minimize_suspend_tests {
    use super::is_minimize_resize;

    #[test]
    fn zero_client_area_is_minimize() {
        // WM_SIZE SIZE_MINIMIZED 的 lparam 两段均为 0（tao 原样转发）。
        assert!(is_minimize_resize(0, 0));
    }

    #[test]
    fn any_real_size_is_not_minimize() {
        // 拖拽调尺寸/DPI 变化/建窗首拍都不会出现 0x0；即使极端窄窗，宽或高
        // 之一非 0 就不是最小化。
        assert!(!is_minimize_resize(1, 0));
        assert!(!is_minimize_resize(0, 1));
        assert!(!is_minimize_resize(320, 240));
    }
}

#[cfg(test)]
mod latest_log_tests {
    use super::latest_log_file;

    #[test]
    fn picks_newest_dated_log_and_ignores_odd_names() {
        let dir = std::env::temp_dir().join(format!("vela-log-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let touch = |name: &str| std::fs::write(dir.join(name), b"x").unwrap();
        // 创建顺序故意打乱：新旧与干扰项混排（velatap.dll.log 等非日期名）。
        touch("vela-20260929.log");
        touch("vela-20261001.log");
        touch("vela-20260930.log");
        touch("velatap-helper.log");
        touch("vela-notadate.log");
        touch("notes.txt");
        let got = latest_log_file(&dir).expect("应命中最新一份");
        assert!(got.ends_with("vela-20261001.log"), "got {:?}", got);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn empty_dir_yields_none() {
        let dir = std::env::temp_dir().join(format!("vela-log-test-empty-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert!(latest_log_file(&dir).is_none());
        std::fs::remove_dir_all(&dir).ok();
    }
}

/// C9 契约测试：窗口 × 能力档的真值表。
///
/// 为什么要有：`trusted_window` 是单一布尔，历史上「加了一条命令、忘了
/// 想清楚哪个窗能调」只能靠人审；更糟的是这套判定曾被编码在两处
/// （`Cap` 与 `command_exec::Tier`），`Tier::Trusted` 与 `Cap::Ui` 覆盖的
/// 窗口集合并不相同。现在生产实现只有 `WindowKind::of` + `Cap::allows_kind`
/// 两张表，本模块用 `GOLDEN` 把**期望值**独立写一遍：改档位必须同时改这里。
#[cfg(test)]
mod capability_matrix_tests {
    use super::{
        enum_system_window, gate, local_ui_window, quick_note_self_window, trusted_window, Cap,
        WindowKind, DENIED_MSG,
    };

    /// 遍历用的全部 label（含边界形态）。
    const ALL_LABELS: &[&str] = &[
        "settings",
        "widget-0",
        "widget-1",
        "launcher",
        "snip",
        "taskbar-net",
        "quick-note",
        "web-preview",
        "fullscreen",
        "super-panel",
        "some-random-window",
        "",
        "WIDGET-0",
    ];

    const ALL_CAPS: &[Cap] = &[
        Cap::Ui,
        Cap::Trusted,
        Cap::Settings,
        Cap::Clipboard,
        Cap::ClipboardWrite,
        Cap::Snip,
        Cap::TaskbarNet,
        Cap::Email,
        Cap::EnumSystem,
        Cap::LocalUi,
        Cap::PrefsRead,
        Cap::NotesWrite,
    ];

    /// 期望矩阵（标签 × 档位），**唯一**的期望值副本。
    ///
    /// 每一行都是完整集合；空行 = 该窗口任何档位都不持有（远程页 / 未知）。
    const GOLDEN: &[(&str, &[Cap])] = &[
        (
            "settings",
            &[
                Cap::Ui,
                Cap::Trusted,
                Cap::Settings,
                Cap::Clipboard,
                Cap::ClipboardWrite,
                Cap::Email,
                Cap::EnumSystem,
                Cap::LocalUi,
                Cap::PrefsRead,
                Cap::NotesWrite,
            ],
        ),
        (
            "widget-0",
            &[
                Cap::Ui,
                Cap::Trusted,
                Cap::Clipboard,
                Cap::ClipboardWrite,
                Cap::Email,
                Cap::EnumSystem,
                Cap::LocalUi,
                Cap::PrefsRead,
                Cap::NotesWrite,
            ],
        ),
        (
            "launcher",
            &[Cap::Ui, Cap::Trusted, Cap::LocalUi, Cap::PrefsRead],
        ),
        (
            "snip",
            &[
                Cap::Trusted,
                Cap::ClipboardWrite,
                Cap::Snip,
                Cap::EnumSystem,
                Cap::LocalUi,
                Cap::PrefsRead,
            ],
        ),
        (
            "taskbar-net",
            &[Cap::Trusted, Cap::TaskbarNet, Cap::LocalUi, Cap::PrefsRead],
        ),
        (
            "super-panel",
            &[
                Cap::Ui,
                Cap::Trusted,
                Cap::ClipboardWrite,
                Cap::LocalUi,
                Cap::PrefsRead,
                Cap::NotesWrite,
            ],
        ),
        ("fullscreen", &[Cap::LocalUi, Cap::PrefsRead]),
        ("quick-note", &[Cap::PrefsRead, Cap::NotesWrite]),
        ("web-preview", &[]),
        ("some-random-window", &[]),
        // 大小写不敏感的前缀不算 widget 窗（label 由本进程创建，恒为小写）。
        ("WIDGET-0", &[]),
        ("", &[]),
    ];

    /// 取期望行：按**窗口类**匹配（同类的不同 label 共享同一行，如
    /// `widget-0` / `widget-1`）。
    fn golden(label: &str) -> &'static [Cap] {
        let kind = WindowKind::of(label);
        GOLDEN
            .iter()
            .find(|(l, _)| WindowKind::of(l) == kind)
            .map(|(_, caps)| *caps)
            .expect("GOLDEN 缺少该窗口类的期望行")
    }

    /// 全表逐格比对：生产真值表必须与 GOLDEN 完全一致（多一格少一格都红）。
    #[test]
    fn capability_table_matches_golden_matrix() {
        for label in ALL_LABELS {
            let want = golden(label);
            for cap in ALL_CAPS {
                assert_eq!(
                    cap.allows(label),
                    want.contains(cap),
                    "{label} × {cap:?} 越权/失效：期望 {}，实得 {}",
                    want.contains(cap),
                    cap.allows(label)
                );
            }
        }
    }

    /// 每一类窗口都必须被 GOLDEN 覆盖到（新增 WindowKind 时忘记写期望行会红）。
    #[test]
    fn every_window_kind_has_a_golden_row() {
        for label in ALL_LABELS {
            let kind = WindowKind::of(label);
            assert!(
                GOLDEN.iter().any(|(l, _)| WindowKind::of(l) == kind),
                "{kind:?} 没有期望行"
            );
        }
        // 分类器只认精确 label / 前缀，大小写与空后缀的边界形态都落到 Unknown。
        assert_eq!(WindowKind::of(""), WindowKind::Unknown);
        assert_eq!(WindowKind::of("WIDGET-0"), WindowKind::Unknown);
        assert_eq!(WindowKind::of("widget-"), WindowKind::Widget);
        assert_eq!(WindowKind::of("settings "), WindowKind::Unknown);
    }

    /// 零交互窄窗不得持有高危能力。
    #[test]
    fn narrow_windows_hold_only_their_own_capability() {
        for label in ["taskbar-net", "snip", "quick-note", "web-preview"] {
            assert!(!Cap::Ui.allows(label), "{label} 不得持有全功能 UI 档");
            assert!(!Cap::Settings.allows(label), "{label} 不得持有设置档");
        }
        // taskbar-net 连剪贴板都不能碰（它只显示两个数字）。
        assert!(!Cap::Clipboard.allows("taskbar-net"));
        assert!(!Cap::ClipboardWrite.allows("taskbar-net"));
        // 启动台：需要应用清单 / 图标 / 启动（Ui 档），但不得碰设置档。
        assert!(Cap::Ui.allows("launcher"));
        assert!(!Cap::Settings.allows("launcher"));
        // 启动台不需要剪贴板能力（它只发启动/图标命令）。
        assert!(!Cap::Clipboard.allows("launcher"));
        assert!(!Cap::ClipboardWrite.allows("launcher"));
        // P1-06：snip 只能**写**剪贴板（复制截图），不得读历史 / 明文。
        assert!(Cap::ClipboardWrite.allows("snip"));
        assert!(
            !Cap::Clipboard.allows("snip"),
            "截图浮层不得读剪贴板明文（P1-06）"
        );
        assert!(Cap::Snip.allows("snip"));
        assert!(!Cap::Snip.allows("widget-0"));
        assert!(Cap::TaskbarNet.allows("taskbar-net"));
        assert!(!Cap::TaskbarNet.allows("widget-0"));
        // 剪贴板组件与设置窗持有明文面（且写入面是它的超集）。
        for label in ["settings", "widget-0", "widget-3"] {
            assert!(Cap::Clipboard.allows(label), "{label} 应有剪贴板明文档");
            assert!(
                Cap::ClipboardWrite.allows(label),
                "{label} 应有剪贴板写入档"
            );
        }
    }

    /// P1-06：剪贴板明文档 ⊂ 写入档，差集恰好是 snip + super-panel。
    #[test]
    fn clipboard_cap_is_a_strict_subset_of_clipboard_write() {
        for label in ALL_LABELS {
            if Cap::Clipboard.allows(label) {
                assert!(
                    Cap::ClipboardWrite.allows(label),
                    "{label} 有剪贴板明文档却没有写入档"
                );
            }
        }
        assert!(Cap::ClipboardWrite.allows("snip"));
        assert!(!Cap::Clipboard.allows("snip"));
        assert!(Cap::ClipboardWrite.allows("super-panel"));
        assert!(!Cap::Clipboard.allows("super-panel"));
    }

    /// 远程页与未知窗口在任何档位下都必须被拒。
    #[test]
    fn remote_and_unknown_windows_are_denied_everywhere() {
        for label in ["web-preview", "some-random-window", "", "WIDGET-0"] {
            for cap in ALL_CAPS {
                assert!(!cap.allows(label), "{label} 不应持有 {cap:?}");
                let err = gate(label, *cap).expect_err("必须拒绝");
                assert_eq!(err.to_string(), DENIED_MSG);
            }
        }
    }

    /// 设置档是 Ui 档的真子集（否则「敏感读只给设置窗」的收口就没有意义）。
    #[test]
    fn settings_cap_is_a_strict_subset_of_ui() {
        for label in ALL_LABELS {
            if Cap::Settings.allows(label) {
                assert!(Cap::Ui.allows(label), "{label} 有设置档却没有 UI 档");
            }
        }
        // 反向不成立：widget-* 有 UI 档但没有设置档。
        assert!(Cap::Ui.allows("widget-0"));
        assert!(!Cap::Settings.allows("widget-0"));
    }

    /// C9：三个「宽档」之间的**精确**窗口集差异（这正是此前 `Tier::Trusted`
    /// 与 `Cap::Ui` 打架的地方，现在钉成断言）。
    ///
    /// - `Trusted` = `Ui` + snip + taskbar-net；
    /// - `LocalUi` = `Trusted` + fullscreen；
    /// - `EnumSystem` = settings + widget-* + snip（**不含** launcher /
    ///   super-panel / taskbar-net）。
    #[test]
    fn wide_caps_differ_only_where_documented() {
        for label in ALL_LABELS {
            let ui = Cap::Ui.allows(label);
            let trusted = Cap::Trusted.allows(label);
            let local_ui = Cap::LocalUi.allows(label);
            let enum_sys = Cap::EnumSystem.allows(label);
            let kind = WindowKind::of(label);

            // Trusted 是 Ui 的超集，差集恰好是 snip / taskbar-net。
            assert!(trusted || !ui, "{label}: Ui 必须是 Trusted 的子集");
            if trusted && !ui {
                assert!(
                    matches!(kind, WindowKind::Snip | WindowKind::TaskbarNet),
                    "{label}: Ui 与 Trusted 的差集只允许 snip / taskbar-net"
                );
            }
            // LocalUi 是 Trusted 的超集，差集恰好是 fullscreen。
            assert!(
                local_ui || !trusted,
                "{label}: Trusted 必须是 LocalUi 的子集"
            );
            if local_ui && !trusted {
                assert_eq!(
                    kind,
                    WindowKind::Fullscreen,
                    "{label}: 多出的只能是 fullscreen"
                );
            }
            // EnumSystem 必须是 Trusted 的子集，且不越出 settings / widget / snip。
            assert!(
                trusted || !enum_sys,
                "{label}: EnumSystem 必须是 Trusted 的子集"
            );
            assert!(
                !enum_sys
                    || matches!(
                        kind,
                        WindowKind::Settings | WindowKind::Widget | WindowKind::Snip
                    ),
                "{label}: EnumSystem 只服务 settings / widget-* / snip"
            );
            // 远程页 / 速记窗 / 未知窗口在三个宽档里一律没有位置。
            if matches!(
                kind,
                WindowKind::WebPreview | WindowKind::QuickNote | WindowKind::Unknown
            ) {
                assert!(!ui && !trusted && !local_ui && !enum_sys, "{label}");
            }
        }
        // 反向断言（防止上面全部退化成「都一样」）。
        assert!(!Cap::Ui.allows("snip") && Cap::Trusted.allows("snip"));
        assert!(!Cap::Ui.allows("taskbar-net") && Cap::Trusted.allows("taskbar-net"));
        assert!(!Cap::Trusted.allows("fullscreen") && Cap::LocalUi.allows("fullscreen"));
        assert!(Cap::EnumSystem.allows("snip") && !Cap::EnumSystem.allows("taskbar-net"));
        assert!(!Cap::EnumSystem.allows("launcher"));
    }

    /// P1-14 钉住 super-panel 的能力面。
    ///
    /// super-panel 是取词/粘贴态的**本地文本渲染窗**：内容全部由本应用自己
    /// 渲染（选区文本 + 动作按钮），不承载任何远程 HTML，没有注入面——这是
    /// 它能持有 Cap::Ui 动作面（open_path / delete_to_recycle_bin 等「打开 /
    /// 移入回收站」命令）与 Cap::ClipboardWrite（粘贴图片 / 复制路径）的前提。
    /// 但剪贴板**明文**面（历史 / 全文，P1-06 起限 settings + widget-*）、
    /// 设置档、截图画布与任务栏网速专属档都不给它：粘贴态面板没有对应业务，
    /// 一旦该窗出问题，能碰的面越小越好。不要为此新增 Cap 变体。
    #[test]
    fn super_panel_holds_ui_and_clipboard_write_only() {
        assert!(
            Cap::Ui.allows("super-panel"),
            "本地文本渲染窗：动作面（打开路径/回收站）需要 UI 档"
        );
        assert!(
            Cap::ClipboardWrite.allows("super-panel"),
            "粘贴图片 / 复制路径需要剪贴板写入档"
        );
        assert!(!Cap::Settings.allows("super-panel"), "不得持有设置档");
        assert!(
            !Cap::Clipboard.allows("super-panel"),
            "不得读剪贴板明文/历史（P1-06 口径：限 settings + widget-*）"
        );
        assert!(!Cap::Snip.allows("super-panel"), "截图画布仅 snip");
        assert!(
            !Cap::TaskbarNet.allows("super-panel"),
            "任务栏网速档仅 taskbar-net"
        );
        assert!(
            !Cap::Email.allows("super-panel"),
            "邮件面仅 settings + widget-*（P1-11）"
        );
    }

    /// 布尔谓门与能力档之间**没有独立判据**：`trusted_window` /
    /// `enum_system_window` / `local_ui_window` 都是对应档位的别名，
    /// `quick_note_self_window` 是窗口身份判定。
    #[test]
    fn label_predicates_are_cap_aliases() {
        for label in ALL_LABELS {
            assert_eq!(trusted_window(label), Cap::Trusted.allows(label), "{label}");
            assert_eq!(
                enum_system_window(label),
                Cap::EnumSystem.allows(label),
                "{label}"
            );
            assert_eq!(
                local_ui_window(label),
                Cap::LocalUi.allows(label),
                "{label}"
            );
        }
        // 生产判据：`self_window_action` 的闸门 = local_ui || quick_note_self。
        let self_action = |label: &str| local_ui_window(label) || quick_note_self_window(label);
        for label in [
            "quick-note",
            "snip",
            "settings",
            "widget-0",
            "super-panel",
            "fullscreen",
        ] {
            assert!(self_action(label), "{label} 应能操作自己");
        }
        for label in ["web-preview", "some-random-window", ""] {
            assert!(!self_action(label), "{label} 不得自我显示");
        }
    }

    /// C9：拒绝只有一个线上形态——`gate` / `GateError` / `DbError::Denied`
    /// 输出同一条文案（前端只 string-match 一种）。
    #[test]
    fn denial_wire_shape_is_single() {
        let err = gate("web-preview", Cap::Ui).expect_err("必须拒绝");
        assert_eq!(err.to_string(), DENIED_MSG);
        assert_eq!(String::from(err.clone()), DENIED_MSG);
        let db_err = crate::db::DbError::from(err);
        assert_eq!(
            db_err.to_string(),
            DENIED_MSG,
            "DbError 与 GateError 必须同形"
        );
        // 设置键拒绝走同一个变体，文案相同（payload 只进日志）。
        assert_eq!(
            crate::db::DbError::Denied("email:accounts".into()).to_string(),
            DENIED_MSG
        );
        // 放行路径没有错误。
        assert!(gate("settings", Cap::Ui).is_ok());
    }
}
