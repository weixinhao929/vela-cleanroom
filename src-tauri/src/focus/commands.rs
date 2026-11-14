//! Focus 上下文命令面（M6）：只读投影 + 配置/习惯的权威写入。
//!
//! 任务 / 截止 / 会话 / 打断的行级写命令仍在 `commands.rs`（它们与备份导入
//! 共用事务路径），写成功后调用 [`super::service`] 的 publish 函数广播；
//! 这里补上 M6 新增的三条：快照读取与两个 JSON 整值写入。

use serde_json::Value;

use crate::command_exec::{read as db_read, write as db_write};
use crate::db::DbResult;
use crate::{gate, Cap};

use super::service::{self, FocusSnapshot};

/// 只读投影：任务 / 截止 / 最近 500 会话 / 最近 300 打断 / 番茄配置 / 习惯。
#[tauri::command]
pub async fn focus_snapshot(
    window: tauri::Window,
    app: tauri::AppHandle,
) -> DbResult<FocusSnapshot> {
    gate(window.label(), Cap::Trusted)?;
    db_read(app, service::snapshot).await
}

/// 番茄配置写入（整对象；字段级兜底在前端 `normalizeConfig`）。
#[tauri::command]
pub async fn focus_set_pomodoro_config(
    window: tauri::Window,
    app: tauri::AppHandle,
    config: Value,
) -> DbResult<()> {
    gate(window.label(), Cap::Ui)?;
    let source = window.label().to_string();
    let _write_guard = service::write_gate().lock().await;
    let publish_app = app.clone();
    let value = db_write(app, move |conn| {
        service::write_json(conn, service::POMODORO_CONFIG_KEY, &config, false)
    })
    .await?;
    service::publish_pomodoro_config_from(&publish_app, value, Some(&source));
    Ok(())
}

/// 习惯整表写入（JSON 数组；归一/去重仍由前端 `normalizeHabit` 负责）。
#[tauri::command]
pub async fn focus_set_habits(
    window: tauri::Window,
    app: tauri::AppHandle,
    habits: Value,
) -> DbResult<()> {
    gate(window.label(), Cap::Ui)?;
    let source = window.label().to_string();
    let _write_guard = service::write_gate().lock().await;
    let publish_app = app.clone();
    let value = db_write(app, move |conn| {
        service::write_json(conn, service::HABITS_KEY, &habits, true)
    })
    .await?;
    service::publish_habits_from(&publish_app, value, Some(&source));
    Ok(())
}

/// 番茄钟控制态写入（整对象；滴答不写，运行中剩余秒由各窗本地派生）。
#[tauri::command]
pub async fn focus_set_pomodoro_control(
    window: tauri::Window,
    app: tauri::AppHandle,
    control: Value,
) -> DbResult<()> {
    gate(window.label(), Cap::Ui)?;
    let source = window.label().to_string();
    let _write_guard = service::write_gate().lock().await;
    let publish_app = app.clone();
    let value = db_write(app, move |conn| {
        service::write_json(conn, service::POMODORO_CONTROL_KEY, &control, false)
    })
    .await?;
    service::publish_pomodoro_control_from(&publish_app, value, Some(&source));
    Ok(())
}
