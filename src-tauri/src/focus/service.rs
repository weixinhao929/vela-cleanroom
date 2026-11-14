//! Focus 域服务（M6）：任务 / 截止 / 专注记录 / 番茄配置 / 习惯的唯一权威投影。
//!
//! 权威本来就在 SQLite（tasks / deadlines / pomodoro_sessions / interruptions
//! 四张表的行级仓储）；M6 之前跨窗「看见彼此」靠 `sync:app` 整表广播 +
//! 行级三方合并，等于在既有权威之上又叠了一层前端合并。这里把广播收归
//! 服务端：每次成功写入后广播一条 `state:focus`，各窗口退化为只读投影
//! （快照 + 按 revision 拒绝乱序），三方合并、删除凭证、墓碑、回播退避整体
//! 失去存在理由（ADR-0011）。
//!
//! 载荷按「实体族」切片而不是每次整包：任务编辑只带 tasks，会话完成只带
//! 一条追加记录。前端按 revision 连续性判断是否丢包，缺号即整量重拉
//! [`FocusSnapshot`]。

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;

use serde::Serialize;
use serde_json::Value;
use tauri::{Emitter, Manager};
use ts_rs::TS;

use crate::db::DbResult;
use crate::models::{Deadline, PomodoroInterruption, PomodoroSession, Task};
use crate::repositories::{DeadlineRepo, InterruptionRepo, SessionRepo, SettingsRepo, TaskRepo};

/// 投影变更事件：任务 / 截止 / 专注记录 / 配置 / 习惯任一成功写入广播一次。
pub const STATE_EVENT: &str = "state:focus";

/// 番茄配置键。此前权威在 localStorage（`savePomodoroConfig`），M6 起与
/// 任务/截止同级落 SQLite；localStorage 只保留启动首帧缓存。
pub const POMODORO_CONFIG_KEY: &str = "app:pomodoro-config:v1";
/// 习惯整表键（JSON 数组；与 `HABITS_KEY` 的前端旧 localStorage 键对齐）。
pub const HABITS_KEY: &str = "app:habits:v1";
/// 番茄钟**运行态**键（控制态：是否运行 / 阶段 / 计时方式 / 段锚点 / 控制纪元）。
/// 滴答（remainingSeconds 的推进）仍由各窗口按 `startedAt` + 单调时钟本地派生，
/// 不落库、不广播（ADR-0011 第 7 条）。
pub const POMODORO_CONTROL_KEY: &str = "app:pomodoro-control:v1";

/// 水合窗口与会话事件的截尾上限，与前端 `focus-ledger` 的
/// `SESSIONS_CAP` / `INTERRUPTIONS_CAP` 同口径（超出的历史留在库里，聚合
/// 走 SQL 全量命令）。
pub const SESSIONS_CAP: i64 = 500;
pub const INTERRUPTIONS_CAP: i64 = 300;

/// 整包快照上限（防异常载荷撑爆库；与 prefs 的 4 MiB 同量级）。
pub(crate) const MAX_PAYLOAD_BYTES: usize = 2 * 1024 * 1024;

/// 单调修订号：只在进程内保证顺序；窗口重连后从 [`snapshot`] 取当前值。
static REVISION: AtomicU64 = AtomicU64::new(0);

/// 写命令闸：把「落库 → 读投影 → 取 revision → 广播」串成一条顺序。
///
/// 只靠 `lock_db` 不够：它在 `db_write` 返回时就释放了，两个命令的 publish
/// 仍可能倒序拿号，让旧内容带上更大的 revision（前端按 revision 采纳后
/// 停在旧值）。所有 focus 写命令在进入写路径前取这把异步锁。
static WRITE_GATE: OnceLock<tauri::async_runtime::Mutex<()>> = OnceLock::new();

pub fn write_gate() -> &'static tauri::async_runtime::Mutex<()> {
    WRITE_GATE.get_or_init(|| tauri::async_runtime::Mutex::new(()))
}

pub fn revision() -> u64 {
    REVISION.load(Ordering::SeqCst)
}

/// 只读投影（启动/重连/丢包重拉一次拿全）。
#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/types/bindings/")]
pub struct FocusSnapshot {
    #[ts(type = "number")]
    pub revision: u64,
    pub tasks: Vec<Task>,
    pub deadlines: Vec<Deadline>,
    pub sessions: Vec<PomodoroSession>,
    pub interruptions: Vec<PomodoroInterruption>,
    /// 番茄配置（前端 `normalizeConfig` 负责字段级兜底）。
    #[ts(type = "unknown")]
    pub pomodoro_config: Option<Value>,
    /// 习惯整表（前端按 id 归一）。
    #[ts(type = "unknown")]
    pub habits: Option<Value>,
    /// 番茄钟控制态（前端 `PomodoroSyncSnapshot`；运行中 remaining 由各窗本地派生）。
    #[ts(type = "unknown")]
    pub pomodoro_control: Option<Value>,
}

/// 增量投影：只带本拍真正变化的实体族；`reset` 表示整包替换（导入 / 重置），
/// 接收方应改用 [`snapshot`] 全量重拉。
#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/types/bindings/")]
pub struct FocusState {
    #[ts(type = "number")]
    pub revision: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tasks: Option<Vec<Task>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub deadlines: Option<Vec<Deadline>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sessions_appended: Option<Vec<PomodoroSession>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub interruptions_appended: Option<Vec<PomodoroInterruption>>,
    #[ts(type = "unknown")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pomodoro_config: Option<Value>,
    #[ts(type = "unknown")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub habits: Option<Value>,
    #[ts(type = "unknown")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pomodoro_control: Option<Value>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub reset: bool,
    /// 写入方窗口 label：前端据此过滤自回声（尤其是 habits / 控制态这类
    /// 本窗已是权威副本的整表写）。None = 非窗口写（导入/系统）。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
}

impl FocusState {
    fn bare(revision: u64) -> Self {
        Self {
            revision,
            tasks: None,
            deadlines: None,
            sessions_appended: None,
            interruptions_appended: None,
            pomodoro_config: None,
            habits: None,
            pomodoro_control: None,
            reset: false,
            source: None,
        }
    }
}

fn sourced(mut state: FocusState, source: Option<&str>) -> FocusState {
    state.source = source.map(str::to_string);
    state
}

/// 读 JSON 键：缺失 / 损坏一律 None（投影回退默认值）。
pub fn read_json(conn: &rusqlite::Connection, key: &str) -> DbResult<Option<Value>> {
    let Some(raw) = SettingsRepo::get(conn, key)? else {
        return Ok(None);
    };
    if raw.trim().is_empty() {
        return Ok(None);
    }
    Ok(serde_json::from_str(&raw).ok())
}

/// 整包快照（纯读；调用方负责连接与闸门）。
pub fn snapshot(conn: &rusqlite::Connection) -> DbResult<FocusSnapshot> {
    Ok(FocusSnapshot {
        revision: revision(),
        tasks: TaskRepo::list(conn)?,
        deadlines: DeadlineRepo::list(conn)?,
        sessions: SessionRepo::list_limited(conn, Some(SESSIONS_CAP))?,
        interruptions: InterruptionRepo::list_limited(conn, Some(INTERRUPTIONS_CAP))?,
        pomodoro_config: read_json(conn, POMODORO_CONFIG_KEY)?,
        habits: read_json(conn, HABITS_KEY)?,
        pomodoro_control: read_json(conn, POMODORO_CONTROL_KEY)?,
    })
}

fn with_read<R>(
    app: &tauri::AppHandle,
    f: impl FnOnce(&rusqlite::Connection) -> DbResult<R>,
) -> Option<R> {
    let state = app.try_state::<crate::AppState>()?;
    let conn = state.read_db.acquire().ok()?;
    f(&conn).ok()
}

/// 推进修订号并广播一条增量。读库失败时只发 `reset`（接收方整量重拉）。
fn publish(app: &tauri::AppHandle, mut state: FocusState) {
    state.revision = REVISION.fetch_add(1, Ordering::SeqCst) + 1;
    if let Err(err) = app.emit(STATE_EVENT, state) {
        log::warn!("focus: emit {STATE_EVENT} failed: {err}");
    }
}

/// 任务表成功写入后广播整表（任务规模在几十条量级，整表比增量凭证简单）。
///
/// P2-A：写成功但投影读失败时，必须发 `reset` 让各窗整量重拉，而不是只
/// 留一行 warn——否则其它窗口会一直停在旧列表，且 revision 缺口不可见。
pub fn publish_tasks_from(app: &tauri::AppHandle, source: Option<&str>) {
    match with_read(app, TaskRepo::list) {
        Some(tasks) => {
            let mut state = FocusState::bare(0);
            state.tasks = Some(tasks);
            publish(app, sourced(state, source));
        }
        None => {
            log::warn!("focus: read tasks for projection failed; broadcasting reset");
            publish_reset_from(app, source);
        }
    }
}

/// 截止表成功写入后广播整表（读失败同样发 reset，见 [`publish_tasks_from`]）。
pub fn publish_deadlines_from(app: &tauri::AppHandle, source: Option<&str>) {
    match with_read(app, DeadlineRepo::list) {
        Some(deadlines) => {
            let mut state = FocusState::bare(0);
            state.deadlines = Some(deadlines);
            publish(app, sourced(state, source));
        }
        None => {
            log::warn!("focus: read deadlines for projection failed; broadcasting reset");
            publish_reset_from(app, source);
        }
    }
}

/// 单条会话追加（完成段 / 导入补插）后广播。
pub fn publish_session_appended_from(
    app: &tauri::AppHandle,
    record: &PomodoroSession,
    source: Option<&str>,
) {
    let mut state = FocusState::bare(0);
    state.sessions_appended = Some(vec![record.clone()]);
    publish(app, sourced(state, source));
}

/// 单条打断记录追加后广播。
pub fn publish_interruption_appended_from(
    app: &tauri::AppHandle,
    record: &PomodoroInterruption,
    source: Option<&str>,
) {
    let mut state = FocusState::bare(0);
    state.interruptions_appended = Some(vec![record.clone()]);
    publish(app, sourced(state, source));
}

/// 番茄配置写入后广播（`value` 已是落库原值，避免再读一次）。
pub fn publish_pomodoro_config_from(app: &tauri::AppHandle, value: Value, source: Option<&str>) {
    let mut state = FocusState::bare(0);
    state.pomodoro_config = Some(value);
    publish(app, sourced(state, source));
}

/// 习惯整表写入后广播。
pub fn publish_habits_from(app: &tauri::AppHandle, value: Value, source: Option<&str>) {
    let mut state = FocusState::bare(0);
    state.habits = Some(value);
    publish(app, sourced(state, source));
}

/// 番茄钟控制态写入后广播（`value` 为前端 `PomodoroSyncSnapshot` 原值）。
pub fn publish_pomodoro_control_from(app: &tauri::AppHandle, value: Value, source: Option<&str>) {
    let mut state = FocusState::bare(0);
    state.pomodoro_control = Some(value);
    publish(app, sourced(state, source));
}

/// 整表替换（备份导入 / 工厂重置）：发 `reset`，接收方重拉快照。
pub fn publish_reset_from(app: &tauri::AppHandle, source: Option<&str>) {
    let mut state = FocusState::bare(0);
    state.reset = true;
    publish(app, sourced(state, source));
}

pub fn publish_reset(app: &tauri::AppHandle) {
    publish_reset_from(app, None);
}

/// 写入 JSON 键（对象 / 数组校验 + 体积上限）；返回落库原值。
pub fn write_json(
    conn: &rusqlite::Connection,
    key: &str,
    value: &Value,
    expect_array: bool,
) -> DbResult<Value> {
    if expect_array && !value.is_array() {
        return Err(crate::db::DbError::Task(format!("{key}: expected array")));
    }
    if !expect_array && !value.is_object() {
        return Err(crate::db::DbError::Task(format!("{key}: expected object")));
    }
    let encoded = serde_json::to_string(value)
        .map_err(|err| crate::db::DbError::Task(format!("{key}: {err}")))?;
    if encoded.len() > MAX_PAYLOAD_BYTES {
        return Err(crate::db::DbError::Task(format!(
            "{key}: payload too large"
        )));
    }
    SettingsRepo::set(conn, key, &encoded)?;
    Ok(value.clone())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{in_memory, MIGRATIONS};
    use serde_json::json;

    fn mem_db() -> rusqlite::Connection {
        in_memory(MIGRATIONS).expect("memory db")
    }

    #[test]
    fn snapshot_defaults_to_empty_projection() {
        let conn = mem_db();
        let snap = snapshot(&conn).expect("snapshot");
        assert!(snap.tasks.is_empty());
        assert!(snap.deadlines.is_empty());
        assert!(snap.sessions.is_empty());
        assert!(snap.interruptions.is_empty());
        assert!(snap.pomodoro_config.is_none());
        assert!(snap.habits.is_none());
    }

    #[test]
    fn json_write_round_trips_through_snapshot() {
        let conn = mem_db();
        write_json(
            &conn,
            POMODORO_CONFIG_KEY,
            &json!({ "focusMinutes": 30 }),
            false,
        )
        .expect("config");
        write_json(
            &conn,
            HABITS_KEY,
            &json!([{ "id": "h1", "name": "读书", "done": {} }]),
            true,
        )
        .expect("habits");
        write_json(
            &conn,
            POMODORO_CONTROL_KEY,
            &json!({ "pomodoro": { "isRunning": false }, "segmentBaseSeconds": 0 }),
            false,
        )
        .expect("control");
        let snap = snapshot(&conn).expect("snapshot");
        assert_eq!(
            snap.pomodoro_config.as_ref().map(|v| &v["focusMinutes"]),
            Some(&json!(30))
        );
        assert_eq!(
            snap.habits.as_ref().and_then(Value::as_array).map(Vec::len),
            Some(1)
        );
        assert_eq!(
            snap.pomodoro_control
                .as_ref()
                .map(|v| &v["segmentBaseSeconds"]),
            Some(&json!(0))
        );
    }

    #[test]
    fn json_write_rejects_wrong_shape_and_oversize() {
        let conn = mem_db();
        assert!(write_json(&conn, HABITS_KEY, &json!({}), true).is_err());
        assert!(write_json(&conn, POMODORO_CONFIG_KEY, &json!([]), false).is_err());
        let huge = json!({ "blob": "x".repeat(MAX_PAYLOAD_BYTES) });
        assert!(write_json(&conn, POMODORO_CONFIG_KEY, &huge, false).is_err());
    }

    #[test]
    fn incremental_state_omits_unchanged_slices() {
        let state = FocusState {
            sessions_appended: Some(vec![PomodoroSession {
                id: "s1".into(),
                session_type: "focus".into(),
                mode: "focus".into(),
                started_at: "2026-11-06T00:00:00Z".into(),
                ended_at: "2026-11-06T00:25:00Z".into(),
                planned_seconds: 1500,
                completed: true,
                task_id: None,
                event_label: None,
            }]),
            ..FocusState::bare(7)
        };
        let value = serde_json::to_value(&state).expect("serialize");
        assert_eq!(value["revision"], json!(7));
        assert!(value.get("tasks").is_none());
        assert!(value.get("reset").is_none());
        assert_eq!(value["sessionsAppended"][0]["id"], json!("s1"));
    }
}
