//! Layout 上下文命令面（M3）。
//!
//! 读 `layout_snapshot`、写按实体拆分：实例/编组按 id 合并，其余键整值/顶层
//! 合并。所有写走 `Cap::Ui`（settings / widget-* / launcher / super-panel），
//! 写锁内校验并落库，锁外广播 `state:layout { revision, kind, screen, … }`。

use serde_json::{json, Value};

use crate::command_exec::{read as db_read, write as db_write};
use crate::db::{DbError, DbResult};

use super::service::{self, LayoutSnapshot};

fn check_screen(screen: &str) -> DbResult<()> {
    if service::valid_screen(screen) {
        Ok(())
    } else {
        Err(DbError::Task(format!("invalid layout screen: {screen}")))
    }
}

fn check_view(view: &str) -> DbResult<()> {
    if service::valid_view_id(view) {
        Ok(())
    } else {
        Err(DbError::Task(format!("invalid layout view: {view}")))
    }
}

fn payload(
    kind: &str,
    label: &str,
    screen: Option<&str>,
    view: Option<&str>,
    extra: Value,
) -> Value {
    let mut obj = match extra {
        Value::Object(map) => map,
        _ => serde_json::Map::new(),
    };
    obj.insert("kind".into(), json!(kind));
    obj.insert("source".into(), json!(label));
    if let Some(screen) = screen {
        obj.insert("screen".into(), json!(screen));
    }
    if let Some(view) = view {
        obj.insert("view".into(), json!(view));
    }
    Value::Object(obj)
}

#[tauri::command]
pub async fn layout_snapshot(
    window: tauri::Window,
    app: tauri::AppHandle,
    screen: String,
) -> DbResult<LayoutSnapshot> {
    crate::gate(window.label(), crate::Cap::Ui).map_err(DbError::from)?;
    check_screen(&screen)?;
    // 与 prefs 同口径：revision 先取、快照后读（并发写落在两者之间时返回
    // 「旧 revision + 新值」，随后的事件会再投一次；反过来会永久漏事件）。
    let revision = service::revision();
    db_read(app, move |conn| {
        service::read_snapshot(conn, &screen, revision)
    })
    .await
}

#[tauri::command]
pub async fn layout_set_views(
    window: tauri::Window,
    app: tauri::AppHandle,
    screen: String,
    views: Value,
    active_view: Option<String>,
) -> DbResult<Value> {
    crate::gate(window.label(), crate::Cap::Ui).map_err(DbError::from)?;
    check_screen(&screen)?;
    let _write_guard = service::write_gate().lock().await;
    let label = window.label().to_string();
    let screen_for_write = screen.clone();
    let active_for_write = active_view.clone();
    let views_for_write = views.clone();
    db_write(app.clone(), move |conn| {
        service::set_views(
            conn,
            &screen_for_write,
            &views_for_write,
            active_for_write.as_deref(),
        )
    })
    .await?;
    let mut extra = json!({ "views": views });
    if let Some(active) = active_view {
        extra["activeView"] = json!(active);
    }
    let revision =
        service::publish_payload(&app, payload("views", &label, Some(&screen), None, extra));
    Ok(json!({ "revision": revision }))
}

#[tauri::command]
pub async fn layout_set_active_view(
    window: tauri::Window,
    app: tauri::AppHandle,
    screen: String,
    active_view: String,
) -> DbResult<Value> {
    crate::gate(window.label(), crate::Cap::Ui).map_err(DbError::from)?;
    check_screen(&screen)?;
    let _write_guard = service::write_gate().lock().await;
    let label = window.label().to_string();
    let screen_for_write = screen.clone();
    let view_for_write = active_view.clone();
    db_write(app.clone(), move |conn| {
        service::set_active_view(conn, &screen_for_write, &view_for_write)
    })
    .await?;
    let revision = service::publish_payload(
        &app,
        payload(
            "active-view",
            &label,
            Some(&screen),
            None,
            json!({ "activeView": active_view }),
        ),
    );
    Ok(json!({ "revision": revision }))
}

#[tauri::command]
pub async fn layout_apply_instances(
    window: tauri::Window,
    app: tauri::AppHandle,
    screen: String,
    view: String,
    upserts: Vec<Value>,
    removes: Vec<String>,
    replace: Option<bool>,
) -> DbResult<Value> {
    crate::gate(window.label(), crate::Cap::Ui).map_err(DbError::from)?;
    check_screen(&screen)?;
    check_view(&view)?;
    let _write_guard = service::write_gate().lock().await;
    let label = window.label().to_string();
    let screen_for_write = screen.clone();
    let view_for_write = view.clone();
    let instances = db_write(app.clone(), move |conn| {
        service::apply_instances(
            conn,
            &screen_for_write,
            &view_for_write,
            &upserts,
            &removes,
            replace.unwrap_or(false),
        )
    })
    .await?;
    let revision = service::publish_payload(
        &app,
        payload(
            "instances",
            &label,
            Some(&screen),
            Some(&view),
            json!({ "instances": instances }),
        ),
    );
    Ok(json!({ "revision": revision, "instances": instances }))
}

#[tauri::command]
pub async fn layout_apply_groups(
    window: tauri::Window,
    app: tauri::AppHandle,
    screen: String,
    view: String,
    upserts: Vec<Value>,
    removes: Vec<String>,
    replace: Option<bool>,
) -> DbResult<Value> {
    crate::gate(window.label(), crate::Cap::Ui).map_err(DbError::from)?;
    check_screen(&screen)?;
    check_view(&view)?;
    let _write_guard = service::write_gate().lock().await;
    let label = window.label().to_string();
    let screen_for_write = screen.clone();
    let view_for_write = view.clone();
    let groups = db_write(app.clone(), move |conn| {
        service::apply_groups(
            conn,
            &screen_for_write,
            &view_for_write,
            &upserts,
            &removes,
            replace.unwrap_or(false),
        )
    })
    .await?;
    let revision = service::publish_payload(
        &app,
        payload(
            "groups",
            &label,
            Some(&screen),
            Some(&view),
            json!({ "groups": groups }),
        ),
    );
    Ok(json!({ "revision": revision, "groups": groups }))
}

#[tauri::command]
pub async fn layout_set_trash(
    window: tauri::Window,
    app: tauri::AppHandle,
    screen: String,
    trash: Value,
) -> DbResult<Value> {
    crate::gate(window.label(), crate::Cap::Ui).map_err(DbError::from)?;
    check_screen(&screen)?;
    let _write_guard = service::write_gate().lock().await;
    let label = window.label().to_string();
    let screen_for_write = screen.clone();
    let trash_for_write = trash.clone();
    db_write(app.clone(), move |conn| {
        service::set_array_key(
            conn,
            &service::trash_key(&screen_for_write),
            &trash_for_write,
            "trash",
        )
    })
    .await?;
    let revision = service::publish_payload(
        &app,
        payload(
            "trash",
            &label,
            Some(&screen),
            None,
            json!({ "trash": trash }),
        ),
    );
    Ok(json!({ "revision": revision }))
}

#[tauri::command]
pub async fn layout_set_templates(
    window: tauri::Window,
    app: tauri::AppHandle,
    screen: String,
    templates: Value,
) -> DbResult<Value> {
    crate::gate(window.label(), crate::Cap::Ui).map_err(DbError::from)?;
    check_screen(&screen)?;
    let _write_guard = service::write_gate().lock().await;
    let label = window.label().to_string();
    let screen_for_write = screen.clone();
    let templates_for_write = templates.clone();
    db_write(app.clone(), move |conn| {
        service::set_array_key(
            conn,
            &service::templates_key(&screen_for_write),
            &templates_for_write,
            "templates",
        )
    })
    .await?;
    let revision = service::publish_payload(
        &app,
        payload(
            "templates",
            &label,
            Some(&screen),
            None,
            json!({ "templates": templates }),
        ),
    );
    Ok(json!({ "revision": revision }))
}

#[tauri::command]
pub async fn layout_set_dock(
    window: tauri::Window,
    app: tauri::AppHandle,
    screen: String,
    patch: Value,
) -> DbResult<Value> {
    crate::gate(window.label(), crate::Cap::Ui).map_err(DbError::from)?;
    check_screen(&screen)?;
    let _write_guard = service::write_gate().lock().await;
    let label = window.label().to_string();
    let screen_for_write = screen.clone();
    let dock = db_write(app.clone(), move |conn| {
        service::apply_dock(conn, &screen_for_write, &patch)
    })
    .await?;
    let revision = service::publish_payload(
        &app,
        payload("dock", &label, Some(&screen), None, json!({ "dock": dock })),
    );
    // P2-5：内容边沿的窗口对账由服务端在落库后触发，不再依赖前端「写后
    // 立即 fire」的时序（异步写未完成时 Rust 会读到旧 presence）。
    service::request_content_edge_reconcile(&app);
    Ok(json!({ "revision": revision, "dock": dock }))
}

#[tauri::command]
pub async fn layout_set_shelf(
    window: tauri::Window,
    app: tauri::AppHandle,
    screen: String,
    view: String,
    config: Option<Value>,
) -> DbResult<Value> {
    crate::gate(window.label(), crate::Cap::Ui).map_err(DbError::from)?;
    check_screen(&screen)?;
    check_view(&view)?;
    let _write_guard = service::write_gate().lock().await;
    let label = window.label().to_string();
    let screen_for_write = screen.clone();
    let view_for_write = view.clone();
    let config_for_write = config.clone();
    let presence = db_write(app.clone(), move |conn| {
        service::set_shelf(
            conn,
            &screen_for_write,
            &view_for_write,
            config_for_write.as_ref(),
        )
    })
    .await?;
    let revision = service::publish_payload(
        &app,
        payload(
            "shelf",
            &label,
            Some(&screen),
            Some(&view),
            json!({ "shelf": config, "presence": presence }),
        ),
    );
    // 见 layout_set_dock：落库后由服务端对账，避免前端抢在写前触发。
    service::request_content_edge_reconcile(&app);
    Ok(json!({ "revision": revision, "presence": presence }))
}

#[tauri::command]
pub async fn layout_set_appdock(
    window: tauri::Window,
    app: tauri::AppHandle,
    config: Value,
) -> DbResult<Value> {
    crate::gate(window.label(), crate::Cap::Ui).map_err(DbError::from)?;
    let _write_guard = service::write_gate().lock().await;
    let label = window.label().to_string();
    let config_for_write = config.clone();
    db_write(app.clone(), move |conn| {
        service::set_truthy_object(conn, &service::appdock_key(), &config_for_write, "appdock")
    })
    .await?;
    let revision = service::publish_payload(
        &app,
        payload("appdock", &label, None, None, json!({ "appdock": config })),
    );
    Ok(json!({ "revision": revision }))
}

/// 全部便签（按实例分键）：启动时各窗一次拉取，返回 `{ revision, notes }`
/// （revision 先取、数据后读，用于与监听事件对齐，避免旧快照盖掉新事件）。
/// `Cap::PrefsRead`——速记窗（quick-note）只持有这一档，却必须能读写便签。
#[tauri::command]
pub async fn layout_notes_all(window: tauri::Window, app: tauri::AppHandle) -> DbResult<Value> {
    crate::gate(window.label(), crate::Cap::PrefsRead).map_err(DbError::from)?;
    let revision = service::revision();
    let notes = db_read(app, service::all_notes).await?;
    Ok(json!({ "revision": revision, "notes": notes }))
}

/// 便签表写入（整表数组）；广播 `state:layout { kind: "notes", instanceId, notes }`。
#[tauri::command]
pub async fn layout_set_notes(
    window: tauri::Window,
    app: tauri::AppHandle,
    instance_id: String,
    notes: Value,
) -> DbResult<()> {
    crate::gate(window.label(), crate::Cap::NotesWrite).map_err(DbError::from)?;
    if !service::valid_instance_id(&instance_id) {
        return Err(DbError::Task("invalid notes instance id".into()));
    }
    let _write_guard = service::write_gate().lock().await;
    let label = window.label().to_string();
    let id_for_write = instance_id.clone();
    let notes_for_write = notes.clone();
    db_write(app.clone(), move |conn| {
        service::set_notes_array(conn, &id_for_write, &notes_for_write, "notes")
    })
    .await?;
    service::publish_payload(
        &app,
        payload(
            "notes",
            &label,
            None,
            None,
            json!({ "instanceId": instance_id, "notes": notes }),
        ),
    );
    Ok(())
}

/// 便签回收站写入；广播 `kind: "notes-trash"`。
#[tauri::command]
pub async fn layout_set_notes_trash(
    window: tauri::Window,
    app: tauri::AppHandle,
    instance_id: String,
    trash: Value,
) -> DbResult<()> {
    crate::gate(window.label(), crate::Cap::NotesWrite).map_err(DbError::from)?;
    if !service::valid_instance_id(&instance_id) {
        return Err(DbError::Task("invalid notes instance id".into()));
    }
    let _write_guard = service::write_gate().lock().await;
    let label = window.label().to_string();
    let id_for_write = instance_id.clone();
    let trash_for_write = trash.clone();
    db_write(app.clone(), move |conn| {
        service::set_notes_array(conn, &id_for_write, &trash_for_write, "trash")
    })
    .await?;
    service::publish_payload(
        &app,
        payload(
            "notes-trash",
            &label,
            None,
            None,
            json!({ "instanceId": instance_id, "trash": trash }),
        ),
    );
    Ok(())
}

#[tauri::command]
pub async fn layout_set_widget_config(
    window: tauri::Window,
    app: tauri::AppHandle,
    instance_id: String,
    config: Option<Value>,
) -> DbResult<Value> {
    crate::gate(window.label(), crate::Cap::Ui).map_err(DbError::from)?;
    if !service::valid_instance_id(&instance_id) {
        return Err(DbError::Task("invalid widget instance id".into()));
    }
    let _write_guard = service::write_gate().lock().await;
    let label = window.label().to_string();
    let id_for_write = instance_id.clone();
    let config_for_write = config.clone();
    db_write(app.clone(), move |conn| {
        service::set_widget_config(conn, &id_for_write, config_for_write.as_ref())
    })
    .await?;
    let revision = service::publish_payload(
        &app,
        payload(
            "widget-config",
            &label,
            None,
            None,
            json!({ "instanceId": instance_id, "config": config }),
        ),
    );
    Ok(json!({ "revision": revision }))
}
