//! Tauri 命令层（门面）：前端 invoke 的全部入口。每个命令仅做参数校验与
//! spawn_blocking + 锁库，业务逻辑下沉到 repositories / 各领域模块。
use tauri::Manager;

use crate::backup::{self, BackupInfo};
use crate::db::{lock_db, DbError, DbResult};
use crate::models::{
    AppData, Deadline, FocusAggregate, HourlyFocusStat, ImportResult, NotificationRecord,
    SettingKV, Task, TaskFocusStat,
};
use crate::repositories::{
    list_local_storage_mirror, replace_local_storage_mirror, BackupRepo, DeadlineRepo,
    InterruptionRepo, NotificationRepo, SessionRepo, SettingsRepo, TaskRepo,
};
use crate::AppState;

// R1（审计）：下列读写命令全部改为 async + spawn_blocking。同步命令跑在
// Tauri 主线程上——import/export 持锁期间，前端轮询这些命令会把所有窗口
// 冻结、并可能让低级鼠标钩子超时被系统摘除（点击穿透失灵）。签名从
// State<'_, AppState> 改为 AppHandle（Tauri 自动注入，前端 invoke 不变）。
//
// P1-3（C-7 同款窗口闸门）：下列核心数据 CRUD（tasks / deadlines /
// sessions / interruptions 的全部读写）补 `require_trusted`——自定义命令
// IPC 不受 capability 门控，web-preview 里的远程页面同样能 invoke：读路径
// 回传任务/专注史（与被闸门的 list_notifications 同敏感级），写路径可注入
// 伪造的专注记录/待办。合法调用方（sqliteRepo 的消费方 app-store /
// widget-store / settings-store / DataPanel / tray-events / migration）全部
// 跑在 widget-* / settings；quick-note（localStorage 便签）、super-panel /
// fullscreen（只读 settings-store + 事件驱动）与 web-preview（外部 URL）
// 都不触碰这些命令，闸门不破坏功能。

use crate::command_exec::{read as db_read, write as db_write, write_mut as db_write_mut};
// 第四轮候选 09：命令结果面（`blocking` 收敛 JoinError → `DbError::Task`）。
// 这些 handler 原返回 `DbResult<T>`，`gate(..)` 仍映射成 `DbError::Denied`
// ——线上 `{"message": ...}` 形状与迁移前逐字节一致。
use crate::command_result::{blocking, CommandResult};
// C9：窗口策略只有一处（lib.rs 的真值表）。这里直接用 `gate(label, Cap)`——
// 此前的 `Tier`（Trusted / Ui / Settings）与 `Cap` 是两套并行的档位口径。
use crate::settings_keys;
use crate::{gate, Cap};

#[tauri::command]
pub async fn list_tasks(window: tauri::Window, app: tauri::AppHandle) -> DbResult<Vec<Task>> {
    gate(window.label(), Cap::Trusted)?;
    db_read(app, TaskRepo::list).await
}

/// W-043：title 之外的属性（截止/优先级/标签）全部可选，旧调用零改动。
#[tauri::command]
pub async fn add_task(
    window: tauri::Window,
    app: tauri::AppHandle,
    title: String,
    due_at: Option<String>,
    priority: Option<i64>,
    tags: Option<String>,
) -> DbResult<Task> {
    // super-panel 的粘贴态「创建任务」也走本命令；Cap::Ui 含 settings /
    // widget-* / launcher / super-panel，仍排除 snip / taskbar-net。
    gate(window.label(), Cap::Ui)?;
    let source = window.label().to_string();
    let _write_guard = crate::focus::service::write_gate().lock().await;
    // M6：写成功后广播 state:focus（前端各窗只读投影，不再有 sync:app 三方合并）。
    let publish_app = app.clone();
    let result = db_write(app, move |conn| {
        TaskRepo::add(conn, &title, due_at.as_deref(), priority, tags.as_deref())
    })
    .await;
    if result.is_ok() {
        crate::focus::service::publish_tasks_from(&publish_app, Some(&source));
    }
    result
}

/// W-044 行内编辑 / W-045 手动排序：只更新传入的字段。
#[tauri::command]
#[allow(clippy::too_many_arguments)] // 逐字段可选 patch，参数面即业务面
pub async fn update_task(
    window: tauri::Window,
    app: tauri::AppHandle,
    id: String,
    title: Option<String>,
    due_at: Option<String>,
    priority: Option<i64>,
    tags: Option<String>,
    sort_order: Option<i64>,
) -> DbResult<Option<Task>> {
    gate(window.label(), Cap::Trusted)?;
    let source = window.label().to_string();
    let _write_guard = crate::focus::service::write_gate().lock().await;
    let publish_app = app.clone();
    let result = db_write(app, move |conn| {
        TaskRepo::update(
            conn,
            &id,
            title.as_deref(),
            due_at.as_deref(),
            priority,
            tags.as_deref(),
            sort_order,
        )
    })
    .await;
    if result.is_ok() {
        crate::focus::service::publish_tasks_from(&publish_app, Some(&source));
    }
    result
}

#[tauri::command]
pub async fn toggle_task(
    window: tauri::Window,
    app: tauri::AppHandle,
    id: String,
) -> DbResult<Option<Task>> {
    gate(window.label(), Cap::Trusted)?;
    let source = window.label().to_string();
    let _write_guard = crate::focus::service::write_gate().lock().await;
    let publish_app = app.clone();
    let result = db_write(app, move |conn| TaskRepo::toggle(conn, &id)).await;
    if result.is_ok() {
        crate::focus::service::publish_tasks_from(&publish_app, Some(&source));
    }
    result
}

#[tauri::command]
pub async fn delete_task(window: tauri::Window, app: tauri::AppHandle, id: String) -> DbResult<()> {
    gate(window.label(), Cap::Trusted)?;
    let source = window.label().to_string();
    let _write_guard = crate::focus::service::write_gate().lock().await;
    let publish_app = app.clone();
    let result = db_write(app, move |conn| TaskRepo::delete(conn, &id)).await;
    if result.is_ok() {
        crate::focus::service::publish_tasks_from(&publish_app, Some(&source));
    }
    result
}

/// P-perf 批量删除：一次 IPC + 单事务完成多行 DELETE（此前前端逐 id 排队
/// 调 delete_task，N 条待办 = N 次往返）。任一行失败整体回滚。
#[tauri::command]
pub async fn delete_tasks(
    window: tauri::Window,
    app: tauri::AppHandle,
    ids: Vec<String>,
) -> CommandResult<()> {
    gate(window.label(), Cap::Trusted).map_err(DbError::from)?;
    let source = window.label().to_string();
    let _write_guard = crate::focus::service::write_gate().lock().await;
    // 第四轮候选 09：阻塞段改走 [`blocking`]（闭包本身返回 `DbResult`）。
    let publish_app = app.clone();
    let result = blocking(move || -> DbResult<()> {
        let state = app.state::<AppState>();
        let conn = lock_db(&state.db)?;
        let tx = conn.unchecked_transaction()?;
        for id in &ids {
            TaskRepo::delete(&tx, id)?;
        }
        tx.commit()?;
        Ok(())
    })
    .await;
    if result.is_ok() {
        crate::focus::service::publish_tasks_from(&publish_app, Some(&source));
    }
    result
}

/// 镜像 upsert 入参（docs/specs/todoist-mirror.md §4）。camelCase 线协议与前端
/// Task 形状对齐；刻意不含 sort_order——插入排队末、冲突保留本地排序（见
/// TaskRepo::upsert）。createdAt 缺省为空串（Rust 侧补当前时刻）。
#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskUpsert {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub completed: bool,
    #[serde(default)]
    pub due_at: String,
    #[serde(default)]
    pub priority: i64,
    #[serde(default)]
    pub tags: String,
}

/// 镜像 upsert（docs/specs/todoist-mirror.md §4）：外部待办源整表对盘的写入
/// 原语——id 由调用方给定（`todoist:<外部id>`），一次 IPC 完成插入或覆写。
/// 与 add_task（随机 id 追加）/ update_task（逐字段 patch）三者分工见
/// TaskRepo::upsert 注释。
#[tauri::command]
pub async fn upsert_task(
    window: tauri::Window,
    app: tauri::AppHandle,
    task: TaskUpsert,
) -> DbResult<()> {
    gate(window.label(), Cap::Trusted)?;
    let source = window.label().to_string();
    let _write_guard = crate::focus::service::write_gate().lock().await;
    let publish_app = app.clone();
    let result = db_write(app, move |conn| {
        TaskRepo::upsert(
            conn,
            &task.id,
            &task.title,
            task.completed,
            &task.due_at,
            task.priority,
            &task.tags,
        )
    })
    .await;
    if result.is_ok() {
        crate::focus::service::publish_tasks_from(&publish_app, Some(&source));
    }
    result
}

/// P-perf 批量排序项（camelCase 由显式 rename 保证，与前端线协议一致）。
#[derive(Debug, serde::Deserialize)]
pub struct TaskSortPair {
    pub id: String,
    #[serde(rename = "sortOrder")]
    pub sort_order: i64,
}

/// P-perf 批量排序：一次 IPC + 单事务覆写全部 sortOrder（手动排序拖拽
/// 结束时此前逐条 update_task，N 项 = N 次排队往返）。
#[tauri::command]
pub async fn reorder_tasks(
    window: tauri::Window,
    app: tauri::AppHandle,
    pairs: Vec<TaskSortPair>,
) -> CommandResult<()> {
    gate(window.label(), Cap::Trusted).map_err(DbError::from)?;
    let source = window.label().to_string();
    let _write_guard = crate::focus::service::write_gate().lock().await;
    // 第四轮候选 09：阻塞段改走 [`blocking`]。
    let publish_app = app.clone();
    let result = blocking(move || -> DbResult<()> {
        let state = app.state::<AppState>();
        let conn = lock_db(&state.db)?;
        let tx = conn.unchecked_transaction()?;
        for pair in &pairs {
            TaskRepo::update(&tx, &pair.id, None, None, None, None, Some(pair.sort_order))?;
        }
        tx.commit()?;
        Ok(())
    })
    .await;
    if result.is_ok() {
        crate::focus::service::publish_tasks_from(&publish_app, Some(&source));
    }
    result
}

#[tauri::command]
pub async fn list_deadlines(
    window: tauri::Window,
    app: tauri::AppHandle,
) -> DbResult<Vec<Deadline>> {
    gate(window.label(), Cap::Trusted)?;
    db_read(app, DeadlineRepo::list).await
}

/// W-049：repeat 可选（none/daily/weekly/monthly/yearly）。
#[tauri::command]
pub async fn add_deadline(
    window: tauri::Window,
    app: tauri::AppHandle,
    title: String,
    due_at: String,
    repeat: Option<String>,
) -> DbResult<Deadline> {
    gate(window.label(), Cap::Trusted)?;
    let source = window.label().to_string();
    let _write_guard = crate::focus::service::write_gate().lock().await;
    let publish_app = app.clone();
    let result = db_write(app, move |conn| {
        DeadlineRepo::add(conn, &title, &due_at, repeat.as_deref())
    })
    .await;
    if result.is_ok() {
        crate::focus::service::publish_deadlines_from(&publish_app, Some(&source));
    }
    result
}

/// W-044 行内编辑 / W-049 周期滚动：reset_tiers 同时清空已提醒档位。
#[tauri::command]
pub async fn update_deadline(
    window: tauri::Window,
    app: tauri::AppHandle,
    id: String,
    title: Option<String>,
    due_at: Option<String>,
    repeat: Option<String>,
    reset_tiers: Option<bool>,
) -> DbResult<Option<Deadline>> {
    gate(window.label(), Cap::Trusted)?;
    let source = window.label().to_string();
    let _write_guard = crate::focus::service::write_gate().lock().await;
    let publish_app = app.clone();
    let result = db_write(app, move |conn| {
        DeadlineRepo::update(
            conn,
            &id,
            title.as_deref(),
            due_at.as_deref(),
            repeat.as_deref(),
            reset_tiers.unwrap_or(false),
        )
    })
    .await;
    if result.is_ok() {
        crate::focus::service::publish_deadlines_from(&publish_app, Some(&source));
    }
    result
}

#[tauri::command]
pub async fn delete_deadline(
    window: tauri::Window,
    app: tauri::AppHandle,
    id: String,
) -> DbResult<()> {
    gate(window.label(), Cap::Trusted)?;
    let source = window.label().to_string();
    let _write_guard = crate::focus::service::write_gate().lock().await;
    let publish_app = app.clone();
    let result = db_write(app, move |conn| DeadlineRepo::delete(conn, &id)).await;
    if result.is_ok() {
        crate::focus::service::publish_deadlines_from(&publish_app, Some(&source));
    }
    result
}

#[tauri::command]
pub async fn mark_deadline_notified(
    window: tauri::Window,
    app: tauri::AppHandle,
    id: String,
) -> DbResult<()> {
    gate(window.label(), Cap::Trusted)?;
    let source = window.label().to_string();
    let _write_guard = crate::focus::service::write_gate().lock().await;
    let publish_app = app.clone();
    let result = db_write(app, move |conn| DeadlineRepo::mark_notified(conn, &id)).await;
    if result.is_ok() {
        crate::focus::service::publish_deadlines_from(&publish_app, Some(&source));
    }
    result
}

/// W-046 多档提醒：覆写某条 DDL 的已提醒档位集合。
#[tauri::command]
pub async fn set_deadline_notified_tiers(
    window: tauri::Window,
    app: tauri::AppHandle,
    id: String,
    tiers: Vec<String>,
) -> DbResult<()> {
    gate(window.label(), Cap::Trusted)?;
    let source = window.label().to_string();
    let _write_guard = crate::focus::service::write_gate().lock().await;
    let publish_app = app.clone();
    let result = db_write(app, move |conn| {
        // P3-01：`notified_tiers` 的长度 / 元素上限收口在仓储层
        // （`clamp_notified_tiers`），IPC 直传的超长数组入库前即回落 `[]`。
        let encoded = serde_json::to_string(&tiers).unwrap_or_else(|_| "[]".to_string());
        DeadlineRepo::set_notified_tiers(conn, &id, &encoded)
    })
    .await;
    if result.is_ok() {
        crate::focus::service::publish_deadlines_from(&publish_app, Some(&source));
    }
    result
}

#[tauri::command]
pub async fn toggle_deadline(
    window: tauri::Window,
    app: tauri::AppHandle,
    id: String,
) -> DbResult<Option<Deadline>> {
    gate(window.label(), Cap::Trusted)?;
    let source = window.label().to_string();
    let _write_guard = crate::focus::service::write_gate().lock().await;
    let publish_app = app.clone();
    let result = db_write(app, move |conn| DeadlineRepo::toggle(conn, &id)).await;
    if result.is_ok() {
        crate::focus::service::publish_deadlines_from(&publish_app, Some(&source));
    }
    result
}

/// W-030 托盘倒计时：前端倒计时运行时每 30s 刷新托盘悬浮提示；
/// text 为 None 时恢复基础提示（菜单不再常驻「未运行」项）。
/// F1/P3：加窗口闸门——调用方 CountdownWidget 跑在 widget-*，提示文本可被
/// 低信任窗任意改写（托盘属系统可见面）。
#[tauri::command]
pub fn set_tray_countdown(
    window: tauri::Window,
    app: tauri::AppHandle,
    text: Option<String>,
) -> Result<(), String> {
    gate(window.label(), Cap::Trusted).map_err(|e| e.to_string())?;
    let Some(tray) = app.tray_by_id("main") else {
        return Ok(());
    };
    let tooltip = match text.filter(|s| !s.is_empty()) {
        Some(text) => format!("Vela · {text}"),
        None => "Vela".to_string(),
    };
    tray.set_tooltip(Some(tooltip)).map_err(|e| e.to_string())
}

/// R5（审计）：可选上限（取最近 n 条）。省略 = 全量，现有调用方不变。
#[tauri::command]
pub async fn list_sessions(
    window: tauri::Window,
    app: tauri::AppHandle,
    limit: Option<i64>,
) -> DbResult<Vec<crate::models::PomodoroSession>> {
    gate(window.label(), Cap::Trusted)?;
    db_read(app, move |conn| SessionRepo::list_limited(conn, limit)).await
}

//
#[tauri::command]
pub async fn aggregate_sessions(
    window: tauri::Window,
    app: tauri::AppHandle,
    virtual_midnight_hour: Option<i64>,
) -> DbResult<FocusAggregate> {
    gate(window.label(), Cap::Trusted)?;
    let hour = virtual_midnight_hour.unwrap_or(0).clamp(0, 23);
    // C-1：纯读，走 read_db。
    db_read(app, move |conn| SessionRepo::aggregate(conn, hour)).await
}

//
#[tauri::command]
pub async fn hourly_focus_distribution(
    window: tauri::Window,
    app: tauri::AppHandle,
) -> DbResult<Vec<HourlyFocusStat>> {
    gate(window.label(), Cap::Trusted)?;
    db_read(app, SessionRepo::hourly_distribution).await
}

/// P1（打断统计 SQL 全量化）：某虚拟日历月各中断原因的计数（全量口径，
/// 突破前端 INTERRUPTIONS_CAP=300 内存截断）。`year` 为本地年、`month0`
/// 为 0 起月，与前端 Date 的 getFullYear/getMonth 对齐；越界的 month0 显式
/// 报错（此前会拼出 "2026-14" 前缀静默返回空结果，掩盖调用方 bug）。
#[tauri::command]
pub async fn monthly_interruption_breakdown(
    window: tauri::Window,
    app: tauri::AppHandle,
    virtual_midnight_hour: Option<i64>,
    year: i32,
    month0: i32,
) -> DbResult<Vec<crate::models::ReasonCount>> {
    gate(window.label(), Cap::Trusted)?;
    if !(0..=11).contains(&month0) || !(1970..=9999).contains(&year) {
        return Err(DbError::Task(format!(
            "monthly_interruption_breakdown: invalid year/month0: {year}/{month0}"
        )));
    }
    let hour = virtual_midnight_hour.unwrap_or(0).clamp(0, 23);
    db_read(app, move |conn| {
        InterruptionRepo::monthly_breakdown(conn, hour, year, month0)
    })
    .await
}

/// P1（任务用时归集 SQL 全量化）：按专注事件（待办 / 自定义事件）聚合的
/// 已完成专注段秒数与段数（全量口径，突破前端 SESSIONS_CAP=500 内存截断）。
/// task_id / event_label 均为 NULL 的行即「未关联」组，由前端映射。
#[tauri::command]
pub async fn task_focus_breakdown(
    window: tauri::Window,
    app: tauri::AppHandle,
) -> DbResult<Vec<TaskFocusStat>> {
    gate(window.label(), Cap::Trusted)?;
    db_read(app, SessionRepo::task_breakdown).await
}

//
#[tauri::command]
pub fn automation_toggle_layer(app: tauri::AppHandle, window: tauri::Window) -> Result<(), String> {
    // 拒绝走 Err（M2 统一语义）：调用方（automation-engine）能区分「被拒」
    // 与「动作成功」，不留静默假成功。
    if !crate::trusted_window(window.label()) {
        return Err("untrusted window".into());
    }
    // P3：与 shortcuts.rs dispatch("toggle-layer") 同理——toggle_widget_layer
    // 内部有阻塞窗口 getter（is_visible / show / hide 都是对主线程的同步往返），
    // 本命令的执行线程不保证是主线程，直调会在主线程繁忙时无限期排队。投递到
    // 主线程执行；投递失败只发生在 app 退出期，按错误返回给调用方。
    let tick = app.clone();
    app.run_on_main_thread(move || crate::windows::toggle_widget_layer(&tick))
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub async fn add_session(
    window: tauri::Window,
    app: tauri::AppHandle,
    session: crate::models::PomodoroSession,
) -> DbResult<()> {
    gate(window.label(), Cap::Trusted)?;
    let source = window.label().to_string();
    let _write_guard = crate::focus::service::write_gate().lock().await;
    let publish_app = app.clone();
    let record = session.clone();
    let result = db_write(app, move |conn| SessionRepo::add(conn, &session)).await;
    if result.is_ok() {
        crate::focus::service::publish_session_appended_from(&publish_app, &record, Some(&source));
    }
    result
}

/// F-5（备份导入批量合并 IPC）：备份里的专注记录按 id 并集补插（库中现存行
/// 胜、载荷独有行插入）——把此前前端「list_sessions 快照 + 逐条 add_session」
/// 的 N+1 次串行往返（500 条备份 = 500 次）收口为单次 IPC + Rust 单事务，
/// 快照与补插之间不再有跨窗口竞态窗口。只动 sessions 表；导入路径的
/// tasks/deadlines 走整表替换（import_core_data_keep_sessions），中断记录
/// 仍走各自路径，行为不变。闸门与 add_session 同源（require_trusted）：
/// 唯一调用方是设置窗的导入链路，此前逐条 add_session 也在该闸门下，
/// 权限面不放宽也不收窄。
#[tauri::command]
pub async fn merge_sessions(
    window: tauri::Window,
    app: tauri::AppHandle,
    sessions: Vec<crate::models::PomodoroSession>,
) -> DbResult<usize> {
    gate(window.label(), Cap::Trusted)?;
    let source = window.label().to_string();
    let _write_guard = crate::focus::service::write_gate().lock().await;
    let publish_app = app.clone();
    let result = db_write_mut(app, move |conn| SessionRepo::merge(conn, &sessions)).await;
    if result.is_ok() {
        crate::focus::service::publish_reset_from(&publish_app, Some(&source));
    }
    result
}

#[tauri::command]
pub async fn list_interruptions(
    window: tauri::Window,
    app: tauri::AppHandle,
    limit: Option<i64>,
) -> DbResult<Vec<crate::models::PomodoroInterruption>> {
    gate(window.label(), Cap::Trusted)?;
    // F-4：limit 下推（对位 list_sessions）——水合只拉最近 N 条而非整表。
    db_read(app, move |conn| InterruptionRepo::list_limited(conn, limit)).await
}

/// N-15(P3)（备份导入批量合并 IPC，merge_sessions 的 interruptions 对位）：
/// 按 (started_at, ended_at, reason) 复合键并集补插（库中现存行胜、载荷独有
/// 行插入），把前端「list_interruptions 快照 + 逐条 add_interruption」的 N+1
/// 次串行往返收口为单次 IPC + Rust 单事务。闸门与 add_interruption 同源
/// （require_trusted）：唯一调用方是设置窗的导入链路，权限面不变。
#[tauri::command]
pub async fn merge_interruptions(
    window: tauri::Window,
    app: tauri::AppHandle,
    interruptions: Vec<crate::models::PomodoroInterruption>,
) -> DbResult<usize> {
    gate(window.label(), Cap::Trusted)?;
    let source = window.label().to_string();
    let _write_guard = crate::focus::service::write_gate().lock().await;
    let publish_app = app.clone();
    let result = db_write_mut(app, move |conn| {
        InterruptionRepo::merge(conn, &interruptions)
    })
    .await;
    if result.is_ok() {
        crate::focus::service::publish_reset_from(&publish_app, Some(&source));
    }
    result
}

#[tauri::command]
pub async fn add_interruption(
    window: tauri::Window,
    app: tauri::AppHandle,
    interruption: crate::models::PomodoroInterruption,
) -> DbResult<()> {
    gate(window.label(), Cap::Trusted)?;
    let source = window.label().to_string();
    let _write_guard = crate::focus::service::write_gate().lock().await;
    let publish_app = app.clone();
    let record = interruption.clone();
    let result = db_write(app, move |conn| InterruptionRepo::add(conn, &interruption)).await;
    if result.is_ok() {
        crate::focus::service::publish_interruption_appended_from(
            &publish_app,
            &record,
            Some(&source),
        );
    }
    result
}

// ---------------------------------------------------------------------------
// DOCK：通知历史（通知中心小组件的数据面）。C-7 窗口闸门：自定义命令 IPC 不受
// capability 门控，web-preview 里的远程页面同样能 invoke——读路径回传用户通知
// 内容（与被闸门的 list_directory 同敏感级），写路径可注入伪造的 pomodoro
// 记录（灵动岛按 kind=pomodoro 提案**最高优先级**接管条）。合法调用方
// （widget-* / settings）全在白名单内，闸门不破坏功能。
// ---------------------------------------------------------------------------

/// 倒序取最近 n 条通知历史（`limit` 省略 = 全量，表本身有 500 行上限）。
#[tauri::command]
pub async fn list_notifications(
    window: tauri::Window,
    app: tauri::AppHandle,
    limit: Option<i64>,
) -> DbResult<Vec<NotificationRecord>> {
    gate(window.label(), Cap::Trusted)?;
    db_read(app, move |conn| NotificationRepo::list_limited(conn, limit)).await
}

/// 留档一条自发通知。`kind` 可选（pomodoro/todo/info，未知回落 info）；
/// source/title 为空视为无效调用直接拒绝，不入库。
#[tauri::command]
pub async fn add_notification(
    window: tauri::Window,
    app: tauri::AppHandle,
    source: String,
    title: String,
    body: String,
    kind: Option<String>,
) -> DbResult<NotificationRecord> {
    gate(window.label(), Cap::Trusted)?;
    if source.trim().is_empty() || title.trim().is_empty() {
        return Err(DbError::Task(
            "notification source/title must not be empty".into(),
        ));
    }
    db_write(app, move |conn| {
        NotificationRepo::add(
            conn,
            source.trim(),
            title.trim(),
            body.trim(),
            kind.as_deref(),
        )
    })
    .await
}

/// 撤销删除：把前端仍持有的整行原样回插。
#[tauri::command]
pub async fn restore_notification(
    window: tauri::Window,
    app: tauri::AppHandle,
    record: NotificationRecord,
) -> DbResult<()> {
    gate(window.label(), Cap::Trusted)?;
    if record.id.trim().is_empty() {
        return Err(DbError::Task("notification id must not be empty".into()));
    }
    db_write(app, move |conn| NotificationRepo::restore(conn, &record)).await
}

#[tauri::command]
pub async fn read_notification(
    window: tauri::Window,
    app: tauri::AppHandle,
    id: String,
) -> DbResult<Option<NotificationRecord>> {
    gate(window.label(), Cap::Trusted)?;
    db_write(app, move |conn| NotificationRepo::mark_read(conn, &id)).await
}

/// 全部标已读，返回受影响行数（0 = 本就没有未读，前端可据此跳过刷新）。
#[tauri::command]
pub async fn read_all_notifications(
    window: tauri::Window,
    app: tauri::AppHandle,
) -> DbResult<usize> {
    gate(window.label(), Cap::Trusted)?;
    db_write(app, NotificationRepo::mark_all_read).await
}

#[tauri::command]
pub async fn delete_notification(
    window: tauri::Window,
    app: tauri::AppHandle,
    id: String,
) -> DbResult<()> {
    gate(window.label(), Cap::Trusted)?;
    db_write(app, move |conn| NotificationRepo::delete(conn, &id)).await
}

#[tauri::command]
pub async fn clear_notifications(window: tauri::Window, app: tauri::AppHandle) -> DbResult<()> {
    gate(window.label(), Cap::Trusted)?;
    db_write(app, NotificationRepo::clear).await
}

// ---------------------------------------------------------------------------
// Heavy commands below run via spawn_blocking. Sync (non-async) commands
// execute on the Tauri main thread: a multi-second export/import/backup would
// freeze every webview and stall any main-thread IPC the low-level mouse hook
// depends on. Async + spawn_blocking keeps the UI pipeline alive.
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn export_data(window: tauri::Window, app: tauri::AppHandle) -> CommandResult<AppData> {
    // 闸门（P0-1）：导出回传整库（任务 / 截止 / 全部专注记录 / 设置镜像），
    // 敏感级与 get_local_storage_mirror 同档——自定义命令 IPC 不受 capability
    // 门控，web-preview 里的远程页面同样能 invoke。整库读出只允许设置窗。
    gate(window.label(), Cap::Settings).map_err(DbError::from)?;
    // 第四轮候选 09：阻塞段改走 [`blocking`]。
    blocking(move || {
        let state = app.state::<AppState>();
        // C-1：导出是纯读，走 read_db，不阻塞（也不被）写路径。
        let conn = state.read_db.acquire()?;
        BackupRepo::export_all(&conn)
    })
    .await
}

#[tauri::command]
pub async fn import_data(
    window: tauri::Window,
    app: tauri::AppHandle,
    data: AppData,
) -> CommandResult<ImportResult> {
    // 闸门（H1）：导入可写 `app:settings:v1`（含 extra.updateEndpoint——更新
    // 下载链的同域校验基点）。低信任窗（quick-note / taskbar-net）被注入时
    // 若能直接 invoke 导入，即可把更新指向攻击者域，配合后续「下载并安装」
    // 构成静默 RCE 链。整库替换只允许从设置窗发起（恢复入口的 read_text_file
    // 闸门只挡住了读文件，这里挡导入本身）。
    gate(window.label(), Cap::Settings).map_err(DbError::from)?;
    // 第四轮候选 09：阻塞段改走 [`blocking`]。
    let publish_app = app.clone();
    let result = blocking(move || {
        let state = app.state::<AppState>();
        let mut conn = lock_db(&state.db)?;
        BackupRepo::import_all(&mut conn, &data)
    })
    .await?;
    // M2：导入整表替换会写入 / 删除 `app:settings:v1`，前端投影必须跟上。
    crate::prefs::service::publish(&publish_app, None);
    // M6：任务 / 截止 / 专注记录 / 配置同样整表替换。
    crate::focus::service::publish_reset(&publish_app);
    Ok(result)
}

/// P1-3（跨窗口丢行修复）：tasks/deadlines（及载荷携带的 settings /
/// interruptions）按 import_all 既有语义整体替换，唯独 pomodoro_sessions
/// 以**同一事务内读到的库中现存行**为准。此前前端「先 list_sessions 快照、
/// 再 import_data 整表替换」分两步，JS 写链只在单 WebView 内有效——两步之间
/// 其他窗口新写的专注记录会被静默删除；收口进 Rust 单事务后间隙不存在。
/// 闸门与 import_data 同源：现有调用方（设置窗 DataPanel 的 JSON/CSV 导入）
/// 此前就经 settings 闸门的 import_data 落库，可达性不变。
#[tauri::command]
pub async fn import_core_data_keep_sessions(
    window: tauri::Window,
    app: tauri::AppHandle,
    data: AppData,
) -> CommandResult<ImportResult> {
    gate(window.label(), Cap::Settings).map_err(DbError::from)?;
    // 第四轮候选 09：阻塞段改走 [`blocking`]。
    let publish_app = app.clone();
    let result = blocking(move || {
        let state = app.state::<AppState>();
        let mut conn = lock_db(&state.db)?;
        BackupRepo::import_core_keep_sessions(&mut conn, &data)
    })
    .await?;
    crate::prefs::service::publish(&publish_app, None);
    crate::focus::service::publish_reset(&publish_app);
    Ok(result)
}

/// P1-07（导入非原子修复）：JSON 备份导入的**单事务**路径。
///
/// 前端 `importData` 此前串行调用三条命令（`import_core_data_keep_sessions`
/// → `merge_sessions` → `merge_interruptions`），每条各自一个事务：第 2/3 步
/// 失败时第 1 步已提交，库与内存分裂——用户看到「导入失败」，重启后却是
/// 「任务已换、历史没补」的半恢复态，且此时前端内存仍是导入前的旧值，下一次
/// 整表写回会把任务也一起回滚，变成两种半态的混合。
///
/// 三条合并为一条后：要么全提交、要么全回滚；前端拿到的 false 一定意味着
/// 「库没动」，可以安全地保留旧内存态。
///
/// 闸门与 `import_core_data_keep_sessions` 同源（settings 专用）——它写的是
/// 同一批表 + 同一批 settings 键，可达性不变。
#[tauri::command]
pub async fn import_core_data_merge_history(
    window: tauri::Window,
    app: tauri::AppHandle,
    data: AppData,
) -> CommandResult<ImportResult> {
    gate(window.label(), Cap::Settings).map_err(DbError::from)?;
    // 第四轮候选 09：阻塞段改走 [`blocking`]。
    let publish_app = app.clone();
    let result = blocking(move || {
        let state = app.state::<AppState>();
        let mut conn = lock_db(&state.db)?;
        BackupRepo::import_core_merge_history(&mut conn, &data)
    })
    .await?;
    crate::prefs::service::publish(&publish_app, None);
    crate::focus::service::publish_reset(&publish_app);
    Ok(result)
}

/// G1（迁移重设计）：一次性 localStorage→SQLite 迁移专用合并导入。快照与
/// 合并在**同一事务**内完成（库中现存 tasks/deadlines/sessions 按 id 做并
/// 集，冲突时库中行胜，legacy 独有行插入）——取代前端「行数启发式 +
/// list_sessions 快照 → import_data 整表替换」两步路径（启发式会永久放弃
/// legacy 独有行；快照与替换之间存在跨窗口竞态）。
/// 闸门选择：迁移的唯一执行窗是主小组件窗（app-store hydrateApp 的 primary
/// 分支），settings 闸门会直接砍断迁移，require_trusted 又宽于唯一合法
/// 调用方（widget-1..N / snip / taskbar-net 无需触达整表写路径）——故用
/// require_primary_widget 只认主小组件窗（口径同 windows::primary_widget_label，
/// 不写死 widget-0：没有 slot 0 的机器上 primary 是 widget-N，写死会让迁移
/// 永远被拒）。载荷的 settings /
/// interruptions 在合并模式下不生效（见 BackupRepo::import_core_merge），
/// import_data 那条「写 app:settings:v1 → 更新链 RCE」敏感面在本命令上
/// 不存在，主小组件窗一档已足够。
#[tauri::command]
pub async fn import_core_data_merge(
    window: tauri::Window,
    app: tauri::AppHandle,
    data: AppData,
) -> CommandResult<ImportResult> {
    crate::require_primary_widget(&window)
        .map_err(|_| DbError::Denied(window.label().to_string()))?;
    // 第四轮候选 09：阻塞段改走 [`blocking`]。
    let publish_app = app.clone();
    let result = blocking(move || {
        let state = app.state::<AppState>();
        let mut conn = lock_db(&state.db)?;
        BackupRepo::import_core_merge(&mut conn, &data)
    })
    .await?;
    crate::focus::service::publish_reset(&publish_app);
    Ok(result)
}

/// P2-02：`force` = true 为手动「立即备份」（忽略当日去重，强制新写）；
/// 缺省 / false = 自动链路（按日去重）。两个入口共用同一实现。
#[tauri::command]
pub async fn create_backup(
    window: tauri::Window,
    app: tauri::AppHandle,
    force: Option<bool>,
) -> CommandResult<BackupInfo> {
    // 闸门（P2-1）：备份落盘含全部数据快照，不给 web-preview 远程页面驱动。
    // 用 Ui 档而非 Settings 档：托盘「立即备份」链路（tray-events.ts）跑在
    // 主小组件窗 widget-*，settings 闸门会砍断自动备份。Ui 档与历史
    // trusted_window 的差别只有两处收窄——snip / taskbar-net（零交互窗与
    // 截图浮层，没有任何备份调用方）不再放行。
    // 能力档闸门（P1-5 收口）：require_cap 返回 String，这里归一为
    // DbError::Denied 并保留窗口 label 供前端/日志定位。
    gate(window.label(), Cap::Ui).map_err(DbError::from)?;
    let opts = if force.unwrap_or(false) {
        backup::BackupWriteOptions::manual()
    } else {
        backup::BackupWriteOptions::automatic()
    };
    // 第四轮候选 09：阻塞段改走 [`blocking`]。
    blocking(move || {
        // Phase 1 (read only, on the read connection): export only.
        let data = {
            let state = app.state::<AppState>();
            // C-1：备份阶段一只读导出，走 read_db 避免与写路径互锁。
            let conn = state.read_db.acquire()?;
            BackupRepo::export_all(&conn)?
        };
        // Phase 2 (lock released): serializing + writing the JSON (compact;
        // G1 备份体积治理——仍可达数 MB) must not extend the DB lock or block
        // the main thread.
        // P2-02：手动入口强制新写、自动链路按日去重（两者共用同一实现）。
        backup::write_backup(&app, &data, opts)
    })
    .await
}

#[tauri::command]
pub async fn list_backups(
    window: tauri::Window,
    app: tauri::AppHandle,
) -> CommandResult<Vec<BackupInfo>> {
    // 闸门（P2-1）：备份列表回传本机绝对路径（文件系统信息），与
    // get_backups_dir 同级敏感；合法调用方（设置窗 DataPanel、托盘链路的
    // 主小组件窗）都在 Ui 档内，snip / taskbar-net 不在。
    // 能力档闸门（P1-5 收口）：require_cap 返回 String，这里归一为
    // DbError::Denied 并保留窗口 label 供前端/日志定位。
    gate(window.label(), Cap::Ui).map_err(DbError::from)?;
    // 第四轮候选 09：阻塞段改走 [`blocking`]（闭包已返回 `DbResult`）。
    blocking(move || backup::list_backups(&app)).await
}

/// 自动备份目录（只读返回路径，供恢复文件对话框 defaultPath 定位——
/// 用户手动恢复时不需要知道备份文件藏在哪个目录）。路径属本机文件系统
/// 信息，不回传给低信任窗（与读路径闸门同源）。
#[tauri::command]
pub async fn get_backups_dir(
    window: tauri::Window,
    app: tauri::AppHandle,
) -> CommandResult<String> {
    // 能力档闸门（P1-5 收口）：require_cap 返回 String，这里归一为
    // DbError::Denied 并保留窗口 label 供前端/日志定位。
    gate(window.label(), Cap::Ui).map_err(DbError::from)?;
    // 第四轮候选 09：阻塞段改走 [`blocking`]（闭包回裸 `String`，故补
    // `Ok::<_, DbError>`）。
    blocking(move || {
        Ok::<_, DbError>(
            crate::backup::backups_dir(&app)
                .to_string_lossy()
                .to_string(),
        )
    })
    .await
}

/// settings 表读写的命令级窗口闸门（C-7/C-8 同款）：`quick-note` 及未知标签
/// 一律拒绝。写路径保护 `app:settings:v1` 里的 updateEndpoint（更新下载链的
/// 同域校验基点）与 `email:accounts`；读路径避免镜像笔记 / DPAPI 密文回传到
/// 最低信任级 webview。速记窗口的便签持久化走 `mirror_local_storage`，
/// 不经这里。
#[tauri::command]
pub async fn get_setting(
    window: tauri::Window,
    app: tauri::AppHandle,
    key: String,
) -> DbResult<Option<String>> {
    gate(window.label(), Cap::Trusted)?;
    db_read(app, move |conn| SettingsRepo::get(conn, &key)).await
}

/// D-5：从 settings 镜像 JSON 里取 `extra.updateEndpoint`（判定在
/// [`crate::settings_keys::mirror_change_needs_settings`]，这里只做转发以保留
/// 既有调用形态）。
#[cfg(test)]
fn endpoint_of(value: &str) -> Option<String> {
    crate::settings_keys::endpoint_of(value)
}

#[tauri::command]
pub async fn set_setting(
    window: tauri::Window,
    app: tauri::AppHandle,
    key: String,
    value: String,
) -> DbResult<()> {
    // 闸门收口：写设置属于全功能 UI 档（settings / widget-* / launcher /
    // super-panel）。snip / taskbar-net 此前被布尔 trusted_window 一并放行，
    // 但它们没有任何 set_setting 调用方。
    gate(window.label(), Cap::Ui)?;
    // C10：键级权限由 `settings_keys` 的类别表判定（凭据键一律拒绝——它们
    // 只能经 save_email_accounts / save_todoist_token 的加密管线写入）。
    let caller = settings_keys::Caller::of_label(window.label());
    settings_keys::check_set(&key, caller)?;
    // D-5（审查修复）：`extra.updateEndpoint` 是更新链同域校验的信任基点——
    // 被攻破的 widget 渲染层若能改它，就能把 D-1 加固后的下载域指向攻击者
    // 域。它的变更（含解析失败导致的疑似变更）只认设置窗，与 import_data
    // 的 settings-only 收口对齐；其余字段的合法跨窗持久化不受影响。
    let publish_mirror = key == crate::settings_mirror::MIRROR_KEY;
    db_write(app.clone(), move |conn| {
        // P2-2（TOCTOU）：读旧值 → endpoint 比较 → 设置窗闸门 → 写入必须在
        // 同一个写锁临界区内完成。此前旧值读自读连接、闸门判定在进锁之前
        // ——比较与写入之间标签可变，低信任窗理论上可借竞态把 updateEndpoint
        // 写进镜像。现在整段判定挪进 lock_db 临界区，比较与写入之间无窗口。
        let old = SettingsRepo::get(conn, &key)
            .unwrap_or(None)
            .unwrap_or_default();
        if settings_keys::mirror_change_needs_settings(&key, &old, &value) {
            gate(window.label(), Cap::Settings)?;
        }
        SettingsRepo::set(conn, &key, &value)?;
        // B-2：设置镜像写路径广播——double_tap/super_panel/push_server/
        // sysnotify 等镜像线程即时醒来，替代 2s 轮询。
        if key == crate::settings_mirror::MIRROR_KEY {
            crate::settings_mirror::notify_changed();
        }
        Ok::<(), DbError>(())
    })
    .await?;
    // M2：写锁已释放，再广播前端投影（读连接取整包，避免锁内读）。
    if publish_mirror {
        crate::prefs::service::publish(&app, None);
    }
    Ok(())
}

/// Replaces the durable localStorage mirror (one row per `focus-desk.*` key).
/// Called by the frontend right before `create_backup` / `export_data` so the
/// snapshot carries notes, habits, bookmarks, widget configs, etc.
#[tauri::command]
pub async fn mirror_local_storage(
    window: tauri::Window,
    app: tauri::AppHandle,
    entries: Vec<SettingKV>,
) -> DbResult<()> {
    // 闸门（M1）：镜像会在恢复 / 重置 / 新机补齐时整表写回所有受信窗口的
    // localStorage（书签、小组件配置、便签），低信任窗不应能整体覆写它。
    gate(window.label(), Cap::Trusted)?;
    db_write_mut(app, move |conn| {
        replace_local_storage_mirror(conn, &entries)
    })
    .await
}

/// Reads the localStorage mirror back (prefix stripped), used by restores.
#[tauri::command]
pub async fn get_local_storage_mirror(
    window: tauri::Window,
    app: tauri::AppHandle,
) -> DbResult<Vec<SettingKV>> {
    // 与写路径 mirror_local_storage 的 M1 闸门同源：镜像整表读出（便签、
    // 书签、小组件配置）不该回传给最低信任级 webview。恢复入口只有设置窗
    // （restore-backup.ts），故用 settings 级闸门。
    gate(window.label(), Cap::Settings)?;
    // C-1：纯读，走 read_db。
    db_read(app, list_local_storage_mirror).await
}

#[tauri::command]
pub async fn delete_setting(
    window: tauri::Window,
    app: tauri::AppHandle,
    key: String,
) -> DbResult<()> {
    // 闸门收口：删任意设置键属于写面（可抹掉 `todoist:token` 等持久态），
    // 与 set_setting 同档用 Cap::Ui——snip / taskbar-net 不再放行（它们没有
    // 任何 delete_setting 调用方）。
    gate(window.label(), Cap::Ui)?;
    // C10：键级权限走同一张类别表。凭据键一律拒绝（清凭据走
    // clear_todoist_token / save_email_accounts 这些还要复位闭锁的命令）；
    // 设置镜像键收缩到设置窗（P3-4：删除 `app:settings:v1` 等于抹掉整个镜像
    // 含 updateEndpoint 信任基点，且不触发镜像广播就能绕过 set 路径的闸门）。
    let caller = settings_keys::Caller::of_label(window.label());
    settings_keys::check_delete(&key, caller)?;
    let publish_mirror = key == crate::settings_mirror::MIRROR_KEY;
    db_write(app.clone(), move |conn| {
        SettingsRepo::delete(conn, &key)?;
        if key == crate::settings_mirror::MIRROR_KEY {
            crate::settings_mirror::notify_changed();
        }
        Ok::<(), DbError>(())
    })
    .await?;
    if publish_mirror {
        crate::prefs::service::publish(&app, None);
    }
    Ok(())
}

// 工厂重置的数据面清单**不在这里**：第四轮候选 10 起由
// `crate::db::reset_app_data` 从 `sqlite_master` 现取用户表并逐表 `DELETE`
// （保留表见 `crate::db::RESET_KEPT_TABLES`）。
//
// 此前这里是手抄的 8 条 `DELETE FROM ...` 常量，与 `MIGRATIONS` 各自维护：
// 迁移新增一张表时没人会想起同步它，新表的用户数据会活着穿过重置。现在
// 两处同源——`settings` 仍由 `wipe_settings_on_reset` 逐键处理（类别表在
// `settings_keys::wipes_on_reset`），`net_traffic_daily` 由保留表名单排除。

/// 工厂重置的 settings 面：按类别表逐键删除（`Mirror` / `Layout` /
/// `LocalStorage` / `Credential` + `todoist:` 整族）。抽成函数以便内存库
/// 单测直接验证「删什么 / 留什么」。
fn wipe_settings_on_reset(conn: &rusqlite::Connection) -> DbResult<()> {
    let keys: Vec<String> = SettingsRepo::list_all(conn)?
        .into_iter()
        .map(|kv| kv.key)
        .collect();
    for key in keys {
        // 与 set/delete 同一张类别表（reset 行见 `wipes_on_reset`）。调用方
        // 档位是后端线程——命令层的 Cap::Settings 闸门已在入口收口。
        if !settings_keys::permits(
            &key,
            settings_keys::KeyOp::Reset,
            settings_keys::Caller::Backend,
        ) {
            continue;
        }
        // 重置是「本应用自己的清理」，凭据行也在这里删——但它走的是
        // `delete_setting_row`（无凭据守卫）而不是 `SettingsRepo::delete`。
        crate::repositories::delete_setting_row(conn, &key)?;
    }
    Ok(())
}

/// Full factory reset: wipes tasks, deadlines, focus history and the durable
/// mirrors of settings + widget layouts (every `widget:*` key, all screens) in
/// one transaction. The frontend clears localStorage on top, so the app comes
/// back to its first-run state after reload. Without this, hydrate() would
/// re-adopt the old SQLite layout and silently undo the reset.
///
/// P2-03：凭据面必须与 `set_setting` / `delete_setting` 的口径对称——
/// `todoist:token`（DPAPI 密文）与 `todoist:sync_token`（增量游标）此前不匹配
/// 任一删除条件，重置后重开同步会把旧账号任务整批拉回来、token 仍显示「已保存」，
/// 等于没重置。C10 起这条口径不再写在 SQL 里：settings 面按
/// [`settings_keys::wipes_on_reset`] 的类别表逐键删除（`todoist:` 整族仍随
/// 重置清掉）。
///
/// `net_traffic_daily` **不在重置范围内**（明确口径）：它是本机网络采样的
/// 长期记录（366 天，widget 页回看用），与任务/专注/设置等用户业务数据不同源；
/// 且 `net_history::TrafficRecorder` 常驻线程把当日累计值放在内存里，删表行会
/// 被下一拍按增量重建（重置当下也不会生效，反而让「今日流量」出现半截数据）。
/// 用户要清流量史走流量页自身的清空入口，不走工厂重置。
#[tauri::command]
pub async fn reset_app_data(window: tauri::Window, app: tauri::AppHandle) -> CommandResult<()> {
    // 破坏力最大的命令只允许设置窗口（唯一的调用方 GeneralPage.resetVela）发起。
    gate(window.label(), Cap::Settings).map_err(DbError::from)?;
    // 第四轮候选 09：阻塞段改走 [`blocking`]。
    blocking(move || -> DbResult<()> {
        let state = app.state::<AppState>();
        /* P2-7：事务与提交在锁内，镜像通知与库外文件清理挪到锁外。此前
        `reset_clip_storage`（逐文件 remove_file，`%APPDATA%` 上可能被 AV
        拖到数百 ms）在 `lock_db` 临界区内执行，重置期间所有写命令排队。 */
        {
            let mut conn = lock_db(&state.db)?;
            let tx = conn.transaction()?;
            // 第四轮候选 10：清空面从 sqlite_master 现取（保留表见
            // db::RESET_KEPT_TABLES），与 MIGRATIONS 同源——两次手抄的清单不会再
            // 漂移。settings 仍由下面这条逐键删除（类别表口径在 settings_keys）。
            crate::db::reset_app_data(&tx)?;
            wipe_settings_on_reset(&tx)?;
            tx.commit()?;
        }
        // P1-1：上面 DELETE 掉了 `app:settings:v1`——镜像消费者（防截屏 /
        // 双击触发 / 超级面板等）必须立即醒来回退默认值，否则最长 60s 仍用
        // 旧配置（与 set_setting 的 B-2 广播同款；notify 只碰 GENERATION 锁，
        // 在 DB 临界区内调用无锁序问题）。
        crate::settings_mirror::notify_changed();
        // M2：设置权威清空后同样广播一次投影（settings = null → 各窗前端的
        // 默认值投影）。此时写锁已释放（事务块已结束），读连接可用。
        crate::prefs::service::publish(&app, None);
        // M6：任务 / 截止 / 专注记录 / 配置 / 习惯同为库内权威，重置后各窗
        // 投影必须整量重拉（否则内存里仍是重置前的列表）。
        crate::focus::service::publish_reset(&app);
        // 剪贴板历史的图片文件在库外（%APPDATA%/clip），随重置一并清掉。
        crate::clipboard::reset_clip_storage(&app);
        Ok(())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::{endpoint_of, wipe_settings_on_reset};

    /// P2-03 / C10：工厂重置必须清掉 Todoist 凭据与同步游标（否则重开同步会
    /// 把旧账号任务整批拉回来），同时明确 `net_traffic_daily` 不在重置范围。
    #[test]
    fn reset_clears_todoist_credentials_but_keeps_traffic_history() {
        let conn = crate::db::in_memory(crate::db::MIGRATIONS).expect("内存库");
        let keys = [
            ("app:settings:v1", "{}"),
            ("widget:layout:0", "{}"),
            ("lsmirror:notes", "{}"),
            ("email:accounts", "cipher"),
            ("email:account", "cipher"),
            ("todoist:token", "dpapi-blob"),
            ("todoist:sync_token", "cursor-1"),
            ("unrelated:key", "keep"),
        ];
        for (k, v) in keys {
            conn.execute(
                "INSERT OR REPLACE INTO settings (key, value) VALUES (?1, ?2)",
                rusqlite::params![k, v],
            )
            .unwrap();
        }
        conn.execute(
            "INSERT INTO net_traffic_daily (day, rx_bytes, tx_bytes) VALUES ('2026-10-25', 10, 20)",
            [],
        )
        .unwrap();
        // 业务行：重置必须清掉（旧常量手抄 8 条 DELETE，新实现从
        // sqlite_master 现取——这里挑两张不同来源的表做冒烟）。
        conn.execute(
            "INSERT INTO tasks (id, title, completed, created_at, due_at, priority, tags, sort_order)
             VALUES ('t1', '待办', 0, '2026-10-25T00:00:00.000Z', '', 0, '[]', 0)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO todoist_outbox (uuid, local_id, kind, payload, created_at)
             VALUES ('u1', 't1', 'update', '{}', '2026-10-25T00:00:00.000Z')",
            [],
        )
        .unwrap();

        // 与 `reset_app_data` 命令同序：先清用户表，再逐键清 settings。
        crate::db::reset_app_data(&conn).expect("重置用户表");
        wipe_settings_on_reset(&conn).unwrap();
        let remaining: Vec<String> = {
            let mut stmt = conn
                .prepare("SELECT key FROM settings ORDER BY key")
                .unwrap();
            let rows = stmt.query_map([], |r| r.get::<_, String>(0)).unwrap();
            rows.collect::<Result<Vec<_>, _>>().unwrap()
        };
        assert_eq!(
            remaining,
            vec!["unrelated:key".to_string()],
            "只留非本应用白名单键：todoist 凭据/游标与 email 凭据同属重置面"
        );
        let days: i64 = conn
            .query_row("SELECT COUNT(*) FROM net_traffic_daily", [], |r| r.get(0))
            .unwrap();
        assert_eq!(
            days, 1,
            "流量史不在重置范围（采样线程常驻内存，删行会被重建）"
        );
        // 业务表清零（动态清单覆盖到的两张代表表）。
        for table in ["tasks", "todoist_outbox"] {
            let rows: i64 = conn
                .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0))
                .unwrap();
            assert_eq!(rows, 0, "工厂重置后 {table} 必须为空");
        }
    }

    /// D-5：updateEndpoint 提取语义——字段变化/疑似变化（解析失败）都必须
    /// 能被 set_setting 的设置窗收口捕获。
    #[test]
    fn endpoint_extraction() {
        assert_eq!(
            endpoint_of(r#"{"extra":{"updateEndpoint":"https://a.example/x.json"}}"#).as_deref(),
            Some("https://a.example/x.json")
        );
        // 空串也是合法值（未配置更新源）
        assert_eq!(
            endpoint_of(r#"{"extra":{"updateEndpoint":""}}"#).as_deref(),
            Some("")
        );
        // 缺字段 / 缺 extra / 非 JSON → None（视为与任何旧值不同，fail-closed）
        assert_eq!(endpoint_of(r#"{"extra":{}}"#), None);
        assert_eq!(endpoint_of(r#"{"general":{"x":1}}"#), None);
        assert_eq!(endpoint_of("not json"), None);
        assert_eq!(endpoint_of(""), None);
    }
}
