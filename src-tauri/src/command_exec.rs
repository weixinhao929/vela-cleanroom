//! IPC 执行契约：handler 只声明「读 / 写 / 写事务」，由本模块完成
//! spawn_blocking、连接获取与错误映射。
//!
//! 此前这套样板散在 commands.rs 与各领域模块：222 处 spawn_blocking、两种
//! 错误类型、119 处重复的 `Denied` 映射。本模块先把门面层（commands.rs）的
//! 执行语义收成一处；领域模块的 handler 可逐步改用同一组入口。
//!
//! C9：窗口门禁**不再在这里**。此前的 `Tier`（Trusted / Ui / Settings）是
//! `Cap` 之外的第二套策略，`Tier::Trusted` 与 `Cap::Ui` 覆盖的窗口集合并不
//! 相同，拒绝还有两种线上形态。现在唯一的策略缝是 `crate::gate(label, Cap)`
//! （见 lib.rs 的真值表），本模块只管连接与执行。
//!
//! 第四轮候选 09：JoinError 的翻译也搬到了
//! [`crate::command_result::join_error`]——本模块三个入口与新的
//! [`crate::command_result::blocking`] 共用同一份映射。返回类型仍是
//! `DbResult<T>`（`{"message": ...}` 线上形状不变），迁移到
//! `CommandResult<T>` 由各命令按需进行。

use tauri::Manager;

use crate::command_result::join_error;
use crate::db::{lock_db, DbResult};
use crate::AppState;

/// 读连接（只读池），不排队写。
pub async fn read<T, F>(app: tauri::AppHandle, f: F) -> DbResult<T>
where
    T: Send + 'static,
    F: FnOnce(&rusqlite::Connection) -> DbResult<T> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let guard = state.read_db.acquire()?;
        f(&guard)
    })
    .await
    // JoinError 的唯一转换点在 command_result（本模块只负责连接与执行）。
    .map_err(join_error)?
}

/// 写连接（串行锁）。
pub async fn write<T, F>(app: tauri::AppHandle, f: F) -> DbResult<T>
where
    T: Send + 'static,
    F: FnOnce(&rusqlite::Connection) -> DbResult<T> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let conn = lock_db(&state.db)?;
        f(&conn)
    })
    .await
    .map_err(join_error)?
}

/// 需要 `&mut Connection` 的写命令（仓储层自开事务）。
pub async fn write_mut<T, F>(app: tauri::AppHandle, f: F) -> DbResult<T>
where
    T: Send + 'static,
    F: FnOnce(&mut rusqlite::Connection) -> DbResult<T> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let mut conn = lock_db(&state.db)?;
        f(&mut conn)
    })
    .await
    .map_err(join_error)?
}
