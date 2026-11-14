//! Prefs 上下文命令面（M2）：快照 / 叶子补丁 / 一次性迁移。
//!
//! 窗口闸门：读面 [`crate::Cap::PrefsRead`]（全部本地承载窗口），写面
//! [`crate::Cap::Ui`]；`extra.updateEndpoint` 的变更仍按设置键类别表收缩到
//! 设置窗（与 `set_setting` 的 D-5 口径同源）。

use serde_json::Value;

use crate::command_exec::{read as db_read, write as db_write};
use crate::db::{DbError, DbResult};
use crate::repositories::SettingsRepo;
use crate::settings_mirror::{self, MIRROR_KEY};

use super::service::{
    apply_patch, is_empty_snapshot, publish, revision, write_gate, PrefsPatch, PrefsSnapshot,
    MAX_SNAPSHOT_BYTES,
};

fn check_size(json: &str) -> DbResult<()> {
    if json.len() > MAX_SNAPSHOT_BYTES {
        return Err(DbError::Task(format!(
            "settings snapshot too large: {} bytes",
            json.len()
        )));
    }
    Ok(())
}

fn parse(json: &str) -> Option<Value> {
    serde_json::from_str(json).ok()
}

#[tauri::command]
pub async fn prefs_snapshot(
    window: tauri::Window,
    app: tauri::AppHandle,
) -> DbResult<PrefsSnapshot> {
    crate::gate(window.label(), crate::Cap::PrefsRead).map_err(DbError::from)?;
    // 修订号先取、快照后读：并发写入落在两者之间时，返回值只会「旧 revision +
    // 新值」，随后的事件会带新 revision 再投一次；反过来则会永久漏掉事件。
    let revision = revision();
    let settings = db_read(app, super::service::read_value).await?;
    Ok(PrefsSnapshot { revision, settings })
}

#[tauri::command]
pub async fn prefs_apply(
    window: tauri::Window,
    app: tauri::AppHandle,
    patch: PrefsPatch,
) -> DbResult<PrefsSnapshot> {
    crate::gate(window.label(), crate::Cap::Ui).map_err(DbError::from)?;
    let _write_guard = write_gate().lock().await;
    let label = window.label().to_string();
    let json = db_write(app.clone(), move |conn| {
        let old_raw = SettingsRepo::get(conn, MIRROR_KEY)?.unwrap_or_default();
        let root = serde_json::from_str::<Value>(&old_raw)
            .ok()
            .filter(Value::is_object)
            .unwrap_or_else(|| Value::Object(serde_json::Map::new()));
        let next = apply_patch(root, &patch)?;
        let json = serde_json::to_string(&next)
            .map_err(|err| DbError::Task(format!("serialize settings: {err}")))?;
        check_size(&json)?;
        if crate::settings_keys::mirror_change_needs_settings(MIRROR_KEY, &old_raw, &json)
            && !crate::Cap::Settings.allows(&label)
        {
            return Err(DbError::Denied(label));
        }
        SettingsRepo::set(conn, MIRROR_KEY, &json)?;
        Ok(json)
    })
    .await?;
    settings_mirror::notify_changed();
    let settings = parse(&json);
    let revision = publish(&app, settings.clone());
    Ok(PrefsSnapshot { revision, settings })
}

/// 一次性迁移：数据库没有设置权威时才采纳窗口带来的整包快照（旧版
/// localStorage 内容）。并发窗口同时迁移时写锁内只有第一个生效，其余读到
/// 已存在的权威并原样返回，不覆盖。
///
/// 授权：读到的权威已存在 → 任何 UI 窗都能拿回整包（纯读）；空库要写 →
/// **仅设置窗 / primary widget**。P2-2：此前只拦「带非空 updateEndpoint」的
/// 整包，非受信窗可先迁移一份不含 endpoint 的缓存，随后设置窗带 endpoint
/// 的迁移因库已非空被忽略，更新源永久丢失。其余窗口已有
/// `prefsAwaitingAuthority` 等待权威的机制，不会因此丢编辑。
#[tauri::command]
pub async fn prefs_migrate(
    window: tauri::Window,
    app: tauri::AppHandle,
    settings: Value,
) -> DbResult<PrefsSnapshot> {
    crate::gate(window.label(), crate::Cap::Ui).map_err(DbError::from)?;
    if !settings.is_object() {
        return Err(DbError::Task("migrated settings must be an object".into()));
    }
    let _write_guard = write_gate().lock().await;
    let label = window.label().to_string();
    let trusted =
        crate::Cap::Settings.allows(&label) || crate::require_primary_widget(&window).is_ok();
    let incoming = serde_json::to_string(&settings)
        .map_err(|err| DbError::Task(format!("serialize settings: {err}")))?;
    check_size(&incoming)?;
    let (json, written, observed_revision) = db_write(app.clone(), move |conn| {
        let existing = SettingsRepo::get(conn, MIRROR_KEY)?.unwrap_or_default();
        if !is_empty_snapshot(&existing) {
            // N3：revision 必须在写锁内、读完 existing 之后取。此前在锁外
            // 现取，会把「旧设置 + 新 revision」发给前端，随后同 revision 的
            // 事件被 `lastAppliedRevision` 拒绝，窗口永久停在旧值。
            return Ok((existing, false, revision()));
        }
        if !trusted {
            return Err(DbError::Denied(label));
        }
        SettingsRepo::set(conn, MIRROR_KEY, &incoming)?;
        Ok((incoming, true, 0))
    })
    .await?;
    if written {
        settings_mirror::notify_changed();
    }
    let settings = parse(&json);
    let revision = if written {
        publish(&app, settings.clone())
    } else {
        observed_revision
    };
    Ok(PrefsSnapshot { revision, settings })
}
