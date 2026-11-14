//! 命令结果面：Tauri 命令的**统一错误类型**与**阻塞执行的单点**。
//!
//! 现状（第四轮候选 09）：全仓 160 处 `tauri::async_runtime::spawn_blocking(`
//! 调用点（`grep -ro "async_runtime::spawn_blocking("` 口径）里，绝大多数各自
//! 写一遍 `.await.map_err(|e| DbError::Task(e.to_string()))?`——同一段 JoinError
//! 转换抄了上百份，且命令返回类型在 `DbResult<T>` / `Result<T, String>` 两套之间
//! 任意挑选，错误构造点（`DbError::Task` / `String::from` / 裸 `"..."`）散落
//! 各处。一次性改 262 个命令既不可能也不必要，所以本模块只做两件事，域模块
//! 按需迁移：
//!
//! 1. [`blocking`] / [`blocking_msg`]：`spawn_blocking` 的唯一入口，
//!    JoinError → 错误只在这里发生；
//! 2. [`CommandError`]：命令错误的唯一类型，同时**保持两种既有线上形状**。
//!
//! ## 线上形状（wire shape）不变是硬约束
//!
//! 前端没有统一解析 `{code,message}` 的入口（`invoke` 包装直接转发 reject，
//! 调用方一律 `e instanceof Error ? e.message : String(e)` 或 `.catch(() => {})`），
//! 因此这里不发明新形状，而是逐字节复刻既有两种：
//!
//! | Rust 旧返回类型 | 旧线上形状 | `CommandError` 变体 |
//! | --- | --- | --- |
//! | `DbResult<T>` | `{"message": "..."}` | [`CommandError::Db`]（直接复用 [`DbError`] 的 Serialize） |
//! | `Result<T, String>` | `"..."`（裸串） | [`CommandError::Message`] |
//!
//! 也就是说：改了签名的命令，前端行为零变化；新命令挑一种即可，别在一条命令
//! 里混用（同一条命令的错误形状应当稳定）。

use serde::ser::Serializer;
use serde::Serialize;
use thiserror::Error;

use crate::db::DbError;

/// 命令错误：`Db` 走 `{"message": ...}`，`Message` 走裸串（见模块文档的表）。
#[derive(Debug, Error)]
pub enum CommandError {
    /// 数据库 / 后台任务 / 闸门错误（序列化与 [`DbError`] 完全一致）。
    #[error(transparent)]
    Db(#[from] DbError),
    /// 裸串错误面（历史 `Result<T, String>` 命令的等价形态）。
    #[error("{0}")]
    Message(String),
}

impl From<String> for CommandError {
    fn from(message: String) -> Self {
        Self::Message(message)
    }
}

impl From<&str> for CommandError {
    fn from(message: &str) -> Self {
        Self::Message(message.to_string())
    }
}

/// `rusqlite` 错误直接升格为 `Db`：让闭包里 `?` 一条 `conn.execute(..)`
/// 也能被 [`blocking`] 接住，不必手写 `.map_err(DbError::Sql)`。
impl From<rusqlite::Error> for CommandError {
    fn from(err: rusqlite::Error) -> Self {
        Self::Db(DbError::Sql(err))
    }
}

/// 窗口闸门拒绝：线上形态沿用 `Result<_, String>` 面的裸串
/// （文案恒为 `untrusted window`，与 [`crate::DENIED_MSG`] 同源）。
impl From<crate::GateError> for CommandError {
    fn from(err: crate::GateError) -> Self {
        Self::Message(err.into_string())
    }
}

impl Serialize for CommandError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        match self {
            // 复用 DbError 的 `{ "message": ... }`，避免第二份形状定义漂移。
            Self::Db(err) => err.serialize(serializer),
            Self::Message(message) => serializer.serialize_str(message),
        }
    }
}

pub type CommandResult<T> = Result<T, CommandError>;

/// `spawn_blocking` 的 JoinError → [`DbError::Task`]。**全仓唯一的转换点**：
/// [`blocking`] 与 [`crate::command_exec`] 都调用它，域模块不再各抄一遍。
///
/// 保留历史文案（`background task failed: {e}`），因为 tokio 的 JoinError
/// Display 已经带上 `panicked with message ...` / `cancelled` 的区分，前端与
/// 日志侧的既有匹配不变。
pub fn join_error(err: tauri::Error) -> DbError {
    DbError::Task(err.to_string())
}

/// JoinError → 裸串面（历史 `Result<T, String>` 命令的 panic/取消路径）。
fn join_message(err: tauri::Error) -> CommandError {
    CommandError::Message(join_error(err).to_string())
}

/// 在阻塞线程池上执行 `f`，JoinError 只在这里被翻译成错误（`Db` 家族）。
///
/// 与直接写 `spawn_blocking(..).await.map_err(..)` 的差别只有两点，且都是
/// 收敛而非放宽：错误类型统一成 [`CommandError`]（`?` 在闭包里对
/// [`DbError`] / [`rusqlite::Error`] / `String` 都成立），以及 panic / 取消
/// （JoinError）不再由每个调用点自己决定文案。
///
/// 线上形状：闭包返回 `DbResult<_>` 时错误落 [`CommandError::Db`]
/// （`{"message": ...}`）——与历史 `DbResult` 命令完全一致；JoinError 同属
/// 这一家族，故同一条命令的错误形状始终只有一种。
///
/// # 用法
///
/// ```ignore
/// // 命令属性照旧写在 handler 上，只有阻塞段换成本函数：
/// pub async fn clear_clipboard_history(app: tauri::AppHandle) -> CommandResult<()> {
///     blocking(move || -> DbResult<()> {
///         let state = app.state::<AppState>();
///         let conn = lock_db(&state.db)?;
///         ClipboardRepo::clear(&conn)
///     })
///     .await
/// }
/// ```
pub async fn blocking<F, T, E>(f: F) -> CommandResult<T>
where
    F: FnOnce() -> Result<T, E> + Send + 'static,
    T: Send + 'static,
    E: Into<CommandError> + Send + 'static,
{
    run(f, |join| CommandError::Db(join_error(join))).await
}

/// [`blocking`] 的裸串家族版本：JoinError 也落 [`CommandError::Message`]，
/// 让历史 `Result<T, String>` 命令在**任何**失败路径上都保持裸串形状。
pub async fn blocking_msg<F, T>(f: F) -> CommandResult<T>
where
    F: FnOnce() -> Result<T, String> + Send + 'static,
    T: Send + 'static,
{
    run(f, join_message).await
}

/// 两个入口的共同实现：spawn + JoinError 翻译（翻译策略由调用方给定）。
async fn run<F, T, E>(f: F, on_join: fn(tauri::Error) -> CommandError) -> CommandResult<T>
where
    F: FnOnce() -> Result<T, E> + Send + 'static,
    T: Send + 'static,
    E: Into<CommandError> + Send + 'static,
{
    match tauri::async_runtime::spawn_blocking(f).await {
        Ok(result) => result.map_err(Into::into),
        Err(join) => Err(on_join(join)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::DbResult;

    fn json(err: &CommandError) -> String {
        serde_json::to_string(err).expect("CommandError 必须可序列化")
    }

    /// 成功与闭包内的业务错误原样穿透（不吞、不改文案）。
    #[test]
    fn command_result_blocking_passes_through_ok_and_db_error() {
        let ok = tauri::async_runtime::block_on(blocking(|| Ok::<i32, DbError>(7)));
        assert_eq!(ok.expect("成功分支不得被改写"), 7);

        let err = tauri::async_runtime::block_on(blocking(|| -> DbResult<()> {
            Err(DbError::Task("boom".into()))
        }))
        .expect_err("闭包里的 Err 必须上抛");
        assert!(matches!(err, CommandError::Db(DbError::Task(_))));
        assert!(err.to_string().contains("boom"), "文案: {err}");
        // Db 变体的线上形状 = DbError 自己的形状：`{"message": ...}`。
        assert_eq!(
            json(&err),
            serde_json::to_string(&DbError::Task("boom".into())).unwrap()
        );
    }

    /// 闭包返回 `Result<T, String>`（历史命令面）时，错误落 `Message` 变体，
    /// 线上仍是**裸串**——与改签名前 `Result<_, String>` 的命令逐字节一致。
    #[test]
    fn command_result_blocking_maps_string_error_to_bare_wire_shape() {
        let err = tauri::async_runtime::block_on(blocking(|| -> Result<(), String> {
            Err("untrusted window".to_string())
        }))
        .expect_err("字符串错误必须上抛");
        assert!(matches!(err, CommandError::Message(_)), "应落 Message 变体");
        assert_eq!(json(&err), r#""untrusted window""#);
    }

    /// panic → JoinError → `DbError::Task`：只在 [`blocking`] 里发生，不再
    /// 变成「命令永不 settle」或进程内静默。
    #[test]
    fn command_result_blocking_maps_panic_join_error() {
        let err = tauri::async_runtime::block_on(blocking(|| -> DbResult<()> {
            panic!("synthetic worker panic");
        }))
        .expect_err("阻塞线程 panic 必须变成错误而不是静默成功");
        assert!(matches!(err, CommandError::Db(DbError::Task(_))));
        // 线上仍是 `{"message": ...}`，且带上 tokio 的 panic 说明。
        let wire = json(&err);
        assert!(wire.starts_with(r#"{"message":"#), "线上形状: {wire}");
        assert!(wire.contains("panicked"), "应保留 panic 线索: {wire}");
        assert!(
            wire.contains("background task failed"),
            "沿用旧文案: {wire}"
        );
    }

    /// 裸串面（[`blocking_msg`]）：业务错误与 JoinError **都**落裸串，
    /// 同一条命令的错误形状不因失败来源而变。
    #[test]
    fn command_result_blocking_msg_keeps_bare_wire_shape_on_every_path() {
        let business = tauri::async_runtime::block_on(blocking_msg(|| -> Result<(), String> {
            Err("清除失败: 锁冲突".to_string())
        }))
        .expect_err("业务错误必须上抛");
        assert!(matches!(business, CommandError::Message(_)));
        assert_eq!(json(&business), r#""清除失败: 锁冲突""#);

        let panicked = tauri::async_runtime::block_on(blocking_msg(|| -> Result<(), String> {
            panic!("synthetic worker panic");
        }))
        .expect_err("panic 必须变成错误");
        assert!(
            matches!(panicked, CommandError::Message(_)),
            "裸串面的 JoinError 也应落 Message，实际 {panicked:?}"
        );
        let wire = json(&panicked);
        assert!(wire.starts_with('"'), "线上形状应为裸串: {wire}");
        assert!(wire.contains("panicked"), "应保留 panic 线索: {wire}");

        // 成功路径照常穿透。
        let ok = tauri::async_runtime::block_on(blocking_msg(|| Ok::<_, String>(3)));
        assert_eq!(ok.expect("成功分支"), 3);
    }

    /// `DbError` / `String` / `rusqlite::Error` / `GateError` 都能 `?` 进
    /// `CommandResult`，且各自落到约定变体。
    #[test]
    fn command_result_from_conversions() {
        let from_db: CommandError = DbError::Task("db".into()).into();
        assert!(matches!(from_db, CommandError::Db(_)));

        let from_sql: CommandError = rusqlite::Error::InvalidQuery.into();
        assert!(matches!(
            from_sql,
            CommandError::Db(DbError::Sql(rusqlite::Error::InvalidQuery))
        ));

        let from_string: CommandError = "bare".to_string().into();
        assert_eq!(json(&from_string), r#""bare""#);

        let from_str: CommandError = "bare".into();
        assert_eq!(json(&from_str), r#""bare""#);

        // 闸门拒绝的两种命令面收敛到同一句文案（Db 面 → {message}，String 面 → 裸串）。
        let gate_err = crate::gate("web-preview", crate::Cap::Settings)
            .expect_err("web-preview 不得进 settings 档");
        let denied: CommandError = gate_err.into();
        assert_eq!(json(&denied), format!("\"{}\"", crate::DENIED_MSG));
    }

    /// 拒绝文案在两条命令面上必须逐字节相同（前端只 string-match 这一种）。
    #[test]
    fn command_result_denied_text_is_single_sourced() {
        let gate_err = crate::gate("quick-note", crate::Cap::Trusted).expect_err("必须拒绝");
        let via_db = CommandError::Db(DbError::from(gate_err.clone()));
        let via_string: CommandError = gate_err.into();
        assert_eq!(via_db.to_string(), crate::DENIED_MSG);
        assert_eq!(via_string.to_string(), crate::DENIED_MSG);
        assert_eq!(
            json(&via_db),
            format!(r#"{{"message":"{}"}}"#, crate::DENIED_MSG)
        );
    }
}
