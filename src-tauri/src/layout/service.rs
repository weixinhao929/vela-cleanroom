//! Layout 域服务（M3）：widgets / views / dock / shelf / appdock / widget-config
//! 的单一权威在 SQLite。前端只经命令写、经 `state:layout` 事件投影。
//!
//! 关键不变量：
//!  - 键仍是历史 `widget:*` / `lsmirror:focus-desk.widget-config.*` 族——Rust
//!    的 `monitor::read_layer_content` 与备份/恢复已经按这些键消费，迁权威
//!    不迁存储形状，避免再造第二套窗口对账口径；
//!  - 每次写都在同一个写锁临界区内完成，写后广播带全局单调 revision 的整值
//!    事件；窗口按 revision 拒绝乱序；
//!  - 实例/编组按 **id 合并**（upsert / remove），不是整表 LWW：两个窗口同时
//!    编辑同一视图的不同卡片时互不覆盖。

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;

use serde::Serialize;
use serde_json::{json, Map, Value};
use tauri::{AppHandle, Emitter};
use ts_rs::TS;

use crate::db::{DbError, DbResult};

pub const STATE_EVENT: &str = "state:layout";

/// 单键 JSON 上限：布局/编组正常在几百 KB 内，8 MB 足够覆盖极端多屏/多卡片，
/// 同时挡住把 settings 表当大对象存储的误用。
const MAX_JSON_BYTES: usize = 8 * 1024 * 1024;

static REVISION: AtomicU64 = AtomicU64::new(0);

/// P1-5：写命令闸（落库 → 取 revision → 广播同序）。理由见 focus 域同名项。
static WRITE_GATE: std::sync::OnceLock<tauri::async_runtime::Mutex<()>> =
    std::sync::OnceLock::new();

pub fn write_gate() -> &'static tauri::async_runtime::Mutex<()> {
    WRITE_GATE.get_or_init(|| tauri::async_runtime::Mutex::new(()))
}

/// 内容边沿（侧栏/dock 落库）后的窗口对账钩子。
///
/// layout 上下文不能直接依赖 shell 的 `monitor`（lint:contexts）；由根
/// setup 把 `monitor::request_widget_window_reconcile` 注册进来。钩子在
/// **落库并广播之后**同步调用，Rust 读到的 presence 已是最新。
static CONTENT_EDGE_HOOK: OnceLock<fn(&tauri::AppHandle)> = OnceLock::new();

pub fn set_content_edge_hook(hook: fn(&tauri::AppHandle)) {
    let _ = CONTENT_EDGE_HOOK.set(hook);
}

pub fn request_content_edge_reconcile(app: &tauri::AppHandle) {
    if let Some(hook) = CONTENT_EDGE_HOOK.get() {
        hook(app);
    }
}

#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/types/bindings/")]
pub struct LayoutSnapshot {
    #[ts(type = "number")]
    pub revision: u64,
    pub screen: String,
    /// 权威库是否已有该屏/全局的布局数据（前端据此决定是否把启动缓存迁移上来）。
    pub has_data: bool,
    /// 仅「该屏」的布局数据（views/active/layouts/groups/trash/templates/dock/shelves）。
    /// 全局 appdock / widget-config 存在时 has_data 也为真，但不能因此跳过整屏迁移。
    pub has_screen_data: bool,
    #[ts(type = "unknown")]
    pub views: Option<Value>,
    pub active_view: Option<String>,
    #[ts(type = "unknown")]
    pub trash: Option<Value>,
    #[ts(type = "unknown")]
    pub templates: Option<Value>,
    /// `{ [viewId]: WidgetInstance[] }`
    #[ts(type = "unknown")]
    pub layouts: Option<Value>,
    /// `{ [viewId]: WidgetGroup[] }`
    #[ts(type = "unknown")]
    pub groups: Option<Value>,
    #[ts(type = "unknown")]
    pub dock: Option<Value>,
    /// `{ [viewId]: ShelfConfig }`（含保留视图 `__global__`）
    #[ts(type = "unknown")]
    pub shelves: Option<Value>,
    #[ts(type = "unknown")]
    pub app_dock: Option<Value>,
    /// `{ [instanceId]: WidgetConfig }`
    #[ts(type = "unknown")]
    pub widget_configs: Option<Value>,
}

/// 便签键族（M6 起权威在 SQLite）：`widget:notes:<instanceId>` 与
/// `widget:notes-trash:<instanceId>`。归属 layout（widget 实例数据）。
pub fn notes_key(instance_id: &str) -> String {
    format!("widget:notes:{instance_id}")
}

pub fn notes_trash_key(instance_id: &str) -> String {
    format!("widget:notes-trash:{instance_id}")
}

/// 实例 id 校验：非空、≤128、不含 `:`（键分隔符）。
pub fn valid_instance_id(instance_id: &str) -> bool {
    !instance_id.is_empty()
        && instance_id.len() <= 128
        && !instance_id.contains(':')
        && !instance_id.chars().any(char::is_control)
}

/// 视图 id 校验：与实例 id 同口径（键分隔符 / 控制字符不得进入键空间）。
pub fn valid_view_id(view: &str) -> bool {
    !view.is_empty()
        && view.len() <= 128
        && !view.contains(':')
        && !view.chars().any(char::is_control)
}

/// 全量便签映射：`{ [instanceId]: { notes | null, trash | null } }`。
/// 启动时各窗一次拉取（便签按实例分键、没有整屏快照可借）。
pub fn all_notes(conn: &rusqlite::Connection) -> DbResult<Value> {
    let mut map = Map::new();
    let mut collect = |prefix: &str, field: &str| -> DbResult<()> {
        // P1-A / P3-17：读错误必须上抛。降级成空 map 会让调用方把
        // 「读失败」误当成「没有便签」。
        let rows = crate::repositories::SettingsRepo::list_by_prefix(conn, prefix)?;
        for (key, raw) in rows {
            let Some(instance_id) = key.strip_prefix(prefix) else {
                continue;
            };
            if instance_id.is_empty() {
                continue;
            }
            let Ok(value) = serde_json::from_str::<Value>(&raw) else {
                continue;
            };
            let entry = map
                .entry(instance_id.to_string())
                .or_insert_with(|| Value::Object(Map::new()));
            if let Some(obj) = entry.as_object_mut() {
                obj.insert(field.to_string(), value);
            }
        }
        Ok(())
    };
    collect("widget:notes-trash:", "trash")?;
    collect("widget:notes:", "notes")?;
    Ok(Value::Object(map))
}

/// 写便签数组（数组校验 + 单键体积上限）。
pub fn set_notes_array(
    conn: &rusqlite::Connection,
    instance_id: &str,
    value: &Value,
    field: &str,
) -> DbResult<()> {
    if !value.is_array() {
        return Err(DbError::Task(format!("{field}: expected array")));
    }
    let encoded =
        serde_json::to_string(value).map_err(|err| DbError::Task(format!("{field}: {err}")))?;
    if encoded.len() > MAX_JSON_BYTES {
        return Err(DbError::Task(format!("{field}: payload too large")));
    }
    let key = if field == "trash" {
        notes_trash_key(instance_id)
    } else {
        notes_key(instance_id)
    };
    crate::repositories::SettingsRepo::set(conn, &key, &encoded)?;
    Ok(())
}

pub fn revision() -> u64 {
    REVISION.load(Ordering::SeqCst)
}

/// 全局单调 revision：先自增再带进事件载荷。快照读取方必须先取 revision 再读
/// 库（与 prefs 同口径），否则并发写可能被旧 revision 的返回值永久跳过。
fn next_revision() -> u64 {
    REVISION.fetch_add(1, Ordering::SeqCst) + 1
}

fn publish(app: &AppHandle, mut payload: Value) -> u64 {
    let rev = next_revision();
    if let Some(obj) = payload.as_object_mut() {
        obj.insert("revision".into(), json!(rev));
    }
    if let Err(err) = app.emit(STATE_EVENT, payload) {
        log::warn!("layout: emit {STATE_EVENT} failed: {err}");
    }
    rev
}

pub fn valid_screen(screen: &str) -> bool {
    !screen.is_empty() && screen.len() <= 6 && screen.bytes().all(|b| b.is_ascii_digit())
}

fn check_json(value: &Value, what: &str) -> DbResult<String> {
    let json = serde_json::to_string(value)
        .map_err(|err| DbError::Task(format!("serialize {what}: {err}")))?;
    if json.len() > MAX_JSON_BYTES {
        return Err(DbError::Task(format!(
            "{what} too large: {} bytes",
            json.len()
        )));
    }
    Ok(json)
}

fn parse_array(raw: Option<String>, what: &str) -> DbResult<Vec<Value>> {
    let Some(raw) = raw else {
        return Ok(Vec::new());
    };
    match serde_json::from_str::<Value>(&raw) {
        Ok(Value::Array(items)) => Ok(items),
        _ => Err(DbError::Task(format!("{what} is not an array"))),
    }
}

pub fn views_key(screen: &str) -> String {
    format!("widget:views:{screen}")
}
pub fn active_view_key(screen: &str) -> String {
    format!("widget:active-view:{screen}")
}
pub fn trash_key(screen: &str) -> String {
    format!("widget:trash:{screen}")
}
pub fn templates_key(screen: &str) -> String {
    format!("widget:templates:{screen}")
}
pub fn layout_key(screen: &str, view: &str) -> String {
    format!("widget:layout:{screen}:{view}")
}
pub fn legacy_layout_key(view: &str) -> String {
    format!("widget:layout:{view}")
}
pub fn groups_key(screen: &str, view: &str) -> String {
    format!("widget:groups:{screen}:{view}")
}
pub fn dock_key(screen: &str) -> String {
    format!("widget:dock:{screen}")
}
pub fn shelf_config_key(screen: &str, view: &str) -> String {
    format!("widget:shelf-config:{screen}:{view}")
}
pub fn shelf_presence_key(screen: &str) -> String {
    format!("widget:shelf:{screen}")
}
pub fn appdock_key() -> String {
    "widget:appdock".into()
}
pub fn widget_config_key(instance_id: &str) -> String {
    format!("lsmirror:focus-desk.widget-config.{instance_id}.v1")
}

fn get(conn: &rusqlite::Connection, key: &str) -> DbResult<Option<String>> {
    crate::repositories::SettingsRepo::get(conn, key)
}

fn parse_value(raw: Option<String>) -> Option<Value> {
    raw.and_then(|s| serde_json::from_str(&s).ok())
}

/// 从键族前缀收集视图 id（P1-A / N5 的自愈索引）：
/// `views` 键缺失或损坏时，layout/groups/shelf 里已有的视图仍要能被枚举，
/// `has_screen_data` 才不会误报为空。只补索引，不伪造视图定义。
fn collect_view_ids(
    conn: &rusqlite::Connection,
    prefix: &str,
    ids: &mut Vec<String>,
    seen: &mut std::collections::HashSet<String>,
) -> DbResult<()> {
    let rows = crate::repositories::SettingsRepo::list_by_prefix(conn, prefix)?;
    for (key, _) in rows {
        let Some(id) = key.strip_prefix(prefix) else {
            continue;
        };
        if id == "__global__" || !valid_view_id(id) {
            continue;
        }
        if seen.insert(id.to_string()) {
            ids.push(id.to_string());
        }
    }
    Ok(())
}

/// 读该屏的完整布局快照。`revision` 由调用方在进读连接前取。
///
/// P1-A：任何单键读错误都上抛，不能降级成 `None`——前端会把「读失败」与
/// 「确实没有」都当成空库，用启动缓存整包迁移覆盖权威。
pub fn read_snapshot(
    conn: &rusqlite::Connection,
    screen: &str,
    revision: u64,
) -> DbResult<LayoutSnapshot> {
    let views_raw = get(conn, &views_key(screen))?;
    let views_present = views_raw.is_some();
    let views = parse_value(views_raw).filter(Value::is_array);
    let mut view_ids: Vec<String> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    if let Some(list) = views.as_ref().and_then(Value::as_array) {
        for v in list {
            let Some(id) = v.get("id").and_then(Value::as_str) else {
                continue;
            };
            if valid_view_id(id) && seen.insert(id.to_string()) {
                view_ids.push(id.to_string());
            }
        }
    }
    // P1-A / N5：views 缺失或损坏时，从 layout/groups/shelf 键族反推视图 id。
    collect_view_ids(
        conn,
        &format!("widget:layout:{screen}:"),
        &mut view_ids,
        &mut seen,
    )?;
    collect_view_ids(
        conn,
        &format!("widget:groups:{screen}:"),
        &mut view_ids,
        &mut seen,
    )?;
    collect_view_ids(
        conn,
        &format!("widget:shelf-config:{screen}:"),
        &mut view_ids,
        &mut seen,
    )?;
    if screen == "0" {
        // 多屏键族出现前的历史布局键是 `widget:layout:<view>`（没有屏段）；
        // views 键缺失时也要把它们枚举出来，否则快照会误报空库。
        for (key, _) in crate::repositories::SettingsRepo::list_by_prefix(conn, "widget:layout:")? {
            let Some(id) = key.strip_prefix("widget:layout:") else {
                continue;
            };
            if id.contains(':') || !valid_view_id(id) {
                continue;
            }
            if seen.insert(id.to_string()) {
                view_ids.push(id.to_string());
            }
        }
    }

    let mut layouts = Map::new();
    let mut groups = Map::new();
    let mut shelves = Map::new();
    for view in &view_ids {
        let raw = match get(conn, &layout_key(screen, view))? {
            Some(raw) => Some(raw),
            None if screen == "0" => get(conn, &legacy_layout_key(view))?,
            None => None,
        };
        if let Some(v) = parse_value(raw) {
            layouts.insert(view.clone(), v);
        }
        if let Some(v) = parse_value(get(conn, &groups_key(screen, view))?) {
            groups.insert(view.clone(), v);
        }
        if let Some(v) = parse_value(get(conn, &shelf_config_key(screen, view))?) {
            shelves.insert(view.clone(), v);
        }
    }
    if let Some(v) = parse_value(get(conn, &shelf_config_key(screen, "__global__"))?) {
        shelves.insert("__global__".into(), v);
    }

    let trash = parse_value(match get(conn, &trash_key(screen))? {
        Some(raw) => Some(raw),
        None if screen == "0" => get(conn, "widget:trash")?,
        None => None,
    });
    let templates = parse_value(get(conn, &templates_key(screen))?);
    let dock = parse_value(get(conn, &dock_key(screen))?);
    let active_view = get(conn, &active_view_key(screen))?.filter(|s| !s.is_empty());
    let app_dock = parse_value(get(conn, &appdock_key())?);

    let widget_configs = {
        let mut map = Map::new();
        let rows = crate::repositories::SettingsRepo::list_by_prefix(
            conn,
            "lsmirror:focus-desk.widget-config.",
        )?;
        for (key, raw) in rows {
            let Some(rest) = key.strip_prefix("lsmirror:focus-desk.widget-config.") else {
                continue;
            };
            let Some(id) = rest.strip_suffix(".v1") else {
                continue;
            };
            if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                map.insert(id.to_string(), v);
            }
        }
        (!map.is_empty()).then_some(Value::Object(map))
    };

    // views 键存在但 JSON 损坏时也视为「权威有数据」：宁可让前端显示空列表，
    // 也不能让它拿启动缓存覆盖。错误语义由返回值（Err）负责。
    let has_screen_data = views_present
        || active_view.is_some()
        || trash.is_some()
        || templates.is_some()
        || dock.is_some()
        || !layouts.is_empty()
        || !groups.is_empty()
        || !shelves.is_empty();
    let has_data = has_screen_data || app_dock.is_some() || widget_configs.is_some();

    Ok(LayoutSnapshot {
        revision,
        screen: screen.to_string(),
        has_data,
        has_screen_data,
        views,
        active_view,
        trash,
        templates,
        layouts: (!layouts.is_empty()).then_some(Value::Object(layouts)),
        groups: (!groups.is_empty()).then_some(Value::Object(groups)),
        dock,
        shelves: (!shelves.is_empty()).then_some(Value::Object(shelves)),
        app_dock,
        widget_configs,
    })
}

/// 按 id 合并实例/编组数组：保留旧顺序、原地替换命中项、追加新项、移除指定 id。
pub fn merge_by_id(
    current: Vec<Value>,
    upserts: &[Value],
    removes: &[String],
) -> DbResult<Vec<Value>> {
    let removed: std::collections::HashSet<&str> = removes.iter().map(String::as_str).collect();
    let mut by_id: std::collections::HashMap<String, Value> = std::collections::HashMap::new();
    for item in upserts {
        let Some(id) = item.get("id").and_then(Value::as_str) else {
            return Err(DbError::Task(
                "layout upsert entry missing string id".into(),
            ));
        };
        by_id.insert(id.to_string(), item.clone());
    }
    let mut merged = Vec::with_capacity(current.len() + upserts.len());
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    for mut item in current {
        let Some(id) = item.get("id").and_then(Value::as_str).map(str::to_string) else {
            continue;
        };
        if removed.contains(id.as_str()) {
            continue;
        }
        if let Some(replacement) = by_id.remove(&id) {
            item = replacement;
        }
        seen.insert(id);
        merged.push(item);
    }
    for item in upserts {
        let Some(id) = item.get("id").and_then(Value::as_str) else {
            continue;
        };
        if seen.contains(id) {
            continue;
        }
        merged.push(item.clone());
    }
    Ok(merged)
}

/// 环绕球存在性：扫描该屏全部 shelf 配置，任一启用即命中对应层。
pub fn recompute_shelf_presence(conn: &rusqlite::Connection, screen: &str) -> DbResult<Value> {
    let rows = crate::repositories::SettingsRepo::list_by_prefix(
        conn,
        &format!("widget:shelf-config:{screen}:"),
    )?;
    let mut bottom = false;
    let mut top = false;
    for (_, raw) in rows {
        let Ok(v) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        if v.get("enabled").and_then(Value::as_bool) != Some(true) {
            continue;
        }
        if v.get("float").and_then(Value::as_bool) == Some(true) {
            top = true;
        } else {
            bottom = true;
        }
    }
    Ok(json!({ "bottom": bottom, "top": top }))
}

/* ------------------------------------------------------------------ */
/* 命令实现（在写锁内执行；事件在锁外发射）                              */
/* ------------------------------------------------------------------ */

pub fn set_views(
    conn: &rusqlite::Connection,
    screen: &str,
    views: &Value,
    active_view: Option<&str>,
) -> DbResult<()> {
    if !views.is_array() {
        return Err(DbError::Task("views must be an array".into()));
    }
    let view_ids: Vec<&str> = views
        .as_array()
        .map(|list| {
            list.iter()
                .filter_map(|v| v.get("id").and_then(Value::as_str))
                .filter(|id| valid_view_id(id))
                .collect()
        })
        .unwrap_or_default();
    if let Some(view) = active_view.filter(|v| !v.is_empty()) {
        if !view_ids.contains(&view) {
            return Err(DbError::Task(format!(
                "active view {view} is not present in views"
            )));
        }
    }
    let json = check_json(views, "views")?;
    crate::repositories::SettingsRepo::set(conn, &views_key(screen), &json)?;
    if let Some(view) = active_view.filter(|v| !v.is_empty()) {
        crate::repositories::SettingsRepo::set(conn, &active_view_key(screen), view)?;
    } else if let Some(stored) = get(conn, &active_view_key(screen))? {
        // P3-15：未传 active_view 时不清旧值，但旧值若指向已删除视图，
        // 修到第一个视图（视图全删则删键），避免快照把 UI 指向不存在的视图。
        if !stored.is_empty() && !view_ids.contains(&stored.as_str()) {
            match view_ids.first() {
                Some(first) => {
                    crate::repositories::SettingsRepo::set(conn, &active_view_key(screen), first)?
                }
                None => crate::repositories::SettingsRepo::delete(conn, &active_view_key(screen))?,
            }
        }
    }
    Ok(())
}

pub fn set_active_view(conn: &rusqlite::Connection, screen: &str, view: &str) -> DbResult<()> {
    if view.is_empty() {
        return Err(DbError::Task("active view must not be empty".into()));
    }
    crate::repositories::SettingsRepo::set(conn, &active_view_key(screen), view)
}

pub fn apply_instances(
    conn: &rusqlite::Connection,
    screen: &str,
    view: &str,
    upserts: &[Value],
    removes: &[String],
    replace: bool,
) -> DbResult<Vec<Value>> {
    let raw = match get(conn, &layout_key(screen, view))? {
        Some(raw) => Some(raw),
        None if screen == "0" => get(conn, &legacy_layout_key(view))?,
        None => None,
    };
    let current = parse_array(raw, "layout")?;
    // 整表导入（replace）与增量编辑（merge）分开：导入的语义是「这份就是全部」，
    // 未出现在 upserts 的旧条目必须消失；增量编辑只动指定 id。
    let merged = if replace {
        let mut ids = std::collections::HashSet::new();
        for item in upserts {
            let Some(id) = item.get("id").and_then(Value::as_str) else {
                return Err(DbError::Task(
                    "layout upsert entry missing string id".into(),
                ));
            };
            if !ids.insert(id.to_string()) {
                return Err(DbError::Task(format!("duplicate layout id: {id}")));
            }
        }
        upserts.to_vec()
    } else {
        merge_by_id(current, upserts, removes)?
    };
    let json = check_json(&Value::Array(merged.clone()), "layout")?;
    crate::repositories::SettingsRepo::set(conn, &layout_key(screen, view), &json)?;
    Ok(merged)
}

pub fn apply_groups(
    conn: &rusqlite::Connection,
    screen: &str,
    view: &str,
    upserts: &[Value],
    removes: &[String],
    replace: bool,
) -> DbResult<Vec<Value>> {
    let current = parse_array(get(conn, &groups_key(screen, view))?, "groups")?;
    let merged = if replace {
        upserts.to_vec()
    } else {
        merge_by_id(current, upserts, removes)?
    };
    let json = check_json(&Value::Array(merged.clone()), "groups")?;
    crate::repositories::SettingsRepo::set(conn, &groups_key(screen, view), &json)?;
    Ok(merged)
}

pub fn set_array_key(
    conn: &rusqlite::Connection,
    key: &str,
    value: &Value,
    what: &str,
) -> DbResult<()> {
    if !value.is_array() {
        return Err(DbError::Task(format!("{what} must be an array")));
    }
    let json = check_json(value, what)?;
    crate::repositories::SettingsRepo::set(conn, key, &json)
}

pub fn set_truthy_object(
    conn: &rusqlite::Connection,
    key: &str,
    value: &Value,
    what: &str,
) -> DbResult<()> {
    if !value.is_object() {
        return Err(DbError::Task(format!("{what} must be an object")));
    }
    let json = check_json(value, what)?;
    crate::repositories::SettingsRepo::set(conn, key, &json)
}

/// dock 只做顶层字段合并：并发窗口改不同开关时不互相覆盖；`tiles` 等数组
/// 字段由发送方整值替换（前端已在本地 sanitize）。
pub fn apply_dock(conn: &rusqlite::Connection, screen: &str, patch: &Value) -> DbResult<Value> {
    if !patch.is_object() {
        return Err(DbError::Task("dock patch must be an object".into()));
    }
    let mut current = parse_value(get(conn, &dock_key(screen))?)
        .filter(Value::is_object)
        .unwrap_or_else(|| Value::Object(Map::new()));
    if let (Some(dst), Some(src)) = (current.as_object_mut(), patch.as_object()) {
        for (k, v) in src {
            dst.insert(k.clone(), v.clone());
        }
    }
    let json = check_json(&current, "dock")?;
    crate::repositories::SettingsRepo::set(conn, &dock_key(screen), &json)?;
    Ok(current)
}

pub fn set_shelf(
    conn: &rusqlite::Connection,
    screen: &str,
    view: &str,
    config: Option<&Value>,
) -> DbResult<Value> {
    match config {
        Some(cfg) => set_truthy_object(conn, &shelf_config_key(screen, view), cfg, "shelf")?,
        None => crate::repositories::SettingsRepo::delete(conn, &shelf_config_key(screen, view))?,
    }
    let presence = recompute_shelf_presence(conn, screen)?;
    let json = serde_json::to_string(&presence)
        .map_err(|err| DbError::Task(format!("serialize shelf presence: {err}")))?;
    crate::repositories::SettingsRepo::set(conn, &shelf_presence_key(screen), &json)?;
    Ok(presence)
}

pub fn set_widget_config(
    conn: &rusqlite::Connection,
    instance_id: &str,
    config: Option<&Value>,
) -> DbResult<()> {
    let key = widget_config_key(instance_id);
    match config {
        Some(v) => {
            if !v.is_object() {
                return Err(DbError::Task("widget config must be an object".into()));
            }
            let json = check_json(v, "widget config")?;
            crate::repositories::SettingsRepo::set(conn, &key, &json)
        }
        None => crate::repositories::SettingsRepo::delete(conn, &key),
    }
}

/// 写后广播：锁外调用。
pub fn publish_payload(app: &AppHandle, payload: Value) -> u64 {
    publish(app, payload)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(id: &str, z: i64) -> Value {
        json!({ "id": id, "type": "clock", "x": 0, "y": 0, "w": 100, "h": 100, "z": z })
    }

    /// 按 id 合并：命中项原地替换、未命中项追加、remove 删除；其它卡片保留。
    #[test]
    fn merge_by_id_preserves_unrelated_entries() {
        let current = vec![item("a", 1), item("b", 2), item("c", 3)];
        let upserts = vec![item("b", 20), item("d", 4)];
        let merged = merge_by_id(current, &upserts, &["c".into()]).expect("merge");
        let ids: Vec<&str> = merged.iter().map(|v| v["id"].as_str().unwrap()).collect();
        assert_eq!(ids, vec!["a", "b", "d"]);
        assert_eq!(merged[1]["z"], 20);
    }

    /// 空库首写：upsert 直接成为全部内容。
    #[test]
    fn merge_by_id_seeds_empty_store() {
        let merged = merge_by_id(vec![], &[item("a", 1)], &[]).expect("merge");
        assert_eq!(merged.len(), 1);
    }

    /// 非法 upsert（没有 string id）显式拒绝，不静默丢条目。
    #[test]
    fn merge_by_id_rejects_entries_without_id() {
        let err = merge_by_id(vec![], &[json!({ "type": "clock" })], &[]);
        assert!(err.is_err());
    }

    #[test]
    fn screen_validation() {
        assert!(valid_screen("0"));
        assert!(valid_screen("12"));
        assert!(!valid_screen(""));
        assert!(!valid_screen("../x"));
        assert!(!valid_screen("1234567"));
    }

    fn conn() -> rusqlite::Connection {
        crate::db::in_memory(crate::db::MIGRATIONS).expect("内存库")
    }

    /// 写视图/实例/活动视图后，快照能完整读回；实例按 id 合并而非整表覆盖。
    #[test]
    fn snapshot_round_trips_views_and_instances() {
        let conn = conn();
        set_views(
            &conn,
            "0",
            &json!([{ "id": "home", "name": "主页" }, { "id": "work", "name": "工作" }]),
            Some("home"),
        )
        .expect("views");
        apply_instances(&conn, "0", "home", &[item("a", 1)], &[], false).expect("seed a");
        let merged =
            apply_instances(&conn, "0", "home", &[item("b", 2)], &[], false).expect("seed b");
        assert_eq!(merged.len(), 2);
        let updated = apply_instances(&conn, "0", "home", &[item("a", 10)], &["b".into()], false)
            .expect("update");
        assert_eq!(updated.len(), 1);
        assert_eq!(updated[0]["z"], 10);

        let snap = read_snapshot(&conn, "0", 7).expect("snapshot");
        assert_eq!(snap.revision, 7);
        assert!(snap.has_data);
        assert_eq!(snap.active_view.as_deref(), Some("home"));
        assert_eq!(
            snap.layouts.as_ref().unwrap()["home"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert!(snap.groups.is_none());
    }

    #[test]
    fn notes_are_stored_per_instance_and_aggregated() {
        let conn = conn();
        set_notes_array(
            &conn,
            "n1",
            &json!([{ "id": "a", "text": "第一条" }]),
            "notes",
        )
        .expect("notes");
        set_notes_array(
            &conn,
            "n1",
            &json!([{ "id": "b", "text": "已删", "deletedAt": "2026-11-06T00:00:00Z" }]),
            "trash",
        )
        .expect("trash");
        set_notes_array(
            &conn,
            "n2",
            &json!([{ "id": "c", "text": "另一实例" }]),
            "notes",
        )
        .expect("notes2");
        let all = all_notes(&conn).expect("all");
        assert_eq!(all["n1"]["notes"].as_array().map(Vec::len), Some(1));
        assert_eq!(all["n1"]["trash"].as_array().map(Vec::len), Some(1));
        assert_eq!(all["n2"]["notes"][0]["text"], json!("另一实例"));
        // 非数组 / 非法实例 id 拒绝。
        assert!(set_notes_array(&conn, "n1", &json!({}), "notes").is_err());
        assert!(!valid_instance_id(""));
        assert!(!valid_instance_id("a:b"));
        assert!(valid_instance_id("n1"));
    }

    /// 新键缺失时，屏 0 回退历史全局布局/回收站键（多屏键族出现前的存量数据）。
    #[test]
    fn snapshot_falls_back_to_legacy_keys_for_screen_zero() {
        let conn = conn();
        set_views(&conn, "0", &json!([{ "id": "home", "name": "主页" }]), None).expect("views");
        crate::repositories::SettingsRepo::set(
            &conn,
            "widget:layout:home",
            &serde_json::to_string(&json!([item("legacy", 1)])).unwrap(),
        )
        .expect("legacy layout");
        crate::repositories::SettingsRepo::set(&conn, "widget:trash", "[]").expect("legacy trash");
        let snap = read_snapshot(&conn, "0", 1).expect("snapshot");
        assert_eq!(
            snap.layouts.as_ref().unwrap()["home"].as_array().unwrap()[0]["id"],
            "legacy"
        );
        assert_eq!(snap.trash.as_ref().unwrap().as_array().unwrap().len(), 0);

        // 非 0 屏不得回退全局键（否则多屏互相覆盖）。
        let other = read_snapshot(&conn, "1", 1).expect("snapshot");
        assert!(other.layouts.is_none());
        assert!(!other.has_data);
    }

    /// P1-A / N5：views 键缺失时，仍要从 layout/groups/shelf 键族反推视图 id，
    /// 不能让快照误报「空库」而触发前端迁移。
    #[test]
    fn snapshot_recovers_view_ids_when_views_missing() {
        let conn = conn();
        apply_instances(&conn, "0", "home", &[item("a", 1)], &[], false).expect("layout");
        set_shelf(&conn, "0", "home", Some(&json!({ "enabled": true }))).expect("shelf");
        let snap = read_snapshot(&conn, "0", 1).expect("snapshot");
        assert!(snap.has_screen_data, "缺失 views 但已有布局时不得报空");
        assert!(snap.views.is_none());
        assert_eq!(snap.layouts.as_ref().unwrap()["home"][0]["id"], "a");
        assert!(snap.shelves.as_ref().unwrap()["home"].is_object());
    }

    /// views 缺失时，屏 0 的历史布局键（无屏段）同样要能枚举出来。
    #[test]
    fn snapshot_recovers_legacy_layout_without_views() {
        let conn = conn();
        crate::repositories::SettingsRepo::set(
            &conn,
            "widget:layout:home",
            &serde_json::to_string(&json!([item("legacy", 1)])).expect("json"),
        )
        .expect("legacy layout");
        let snap = read_snapshot(&conn, "0", 1).expect("snapshot");
        assert!(snap.has_screen_data);
        assert_eq!(snap.layouts.as_ref().unwrap()["home"][0]["id"], "legacy");
    }

    /// views 键存在但 JSON 损坏：仍视为「权威有数据」，阻止启动缓存迁移。
    #[test]
    fn snapshot_treats_corrupt_views_as_existing_data() {
        let conn = conn();
        crate::repositories::SettingsRepo::set(&conn, "widget:views:0", "{not json")
            .expect("corrupt views");
        let snap = read_snapshot(&conn, "0", 1).expect("snapshot");
        assert!(snap.has_screen_data);
        assert!(snap.views.is_none());
    }

    /// P3-15：未传 active_view 时不清旧值；旧值指向已删除视图则修到第一个视图。
    #[test]
    fn set_views_repairs_stale_active_view() {
        let conn = conn();
        set_views(
            &conn,
            "0",
            &json!([{ "id": "home" }, { "id": "work" }]),
            Some("work"),
        )
        .expect("views");
        set_views(&conn, "0", &json!([{ "id": "home" }]), None).expect("views without active");
        assert_eq!(
            get(&conn, "widget:active-view:0").expect("get"),
            Some("home".to_string())
        );
        // 显式 active 不在新视图集合中：拒绝写入，不产生悬空引用。
        assert!(set_views(&conn, "0", &json!([{ "id": "home" }]), Some("gone")).is_err());
    }

    /// 侧栏配置落库后，presence 按「任一视图启用 / 是否置顶」汇总。
    #[test]
    fn shelf_presence_is_recomputed_from_configs() {
        let conn = conn();
        set_shelf(
            &conn,
            "2",
            "home",
            Some(&json!({ "enabled": true, "float": false })),
        )
        .expect("shelf");
        assert_eq!(
            get(&conn, "widget:shelf:2").expect("get").as_deref(),
            Some(r#"{"bottom":true,"top":false}"#)
        );
        set_shelf(
            &conn,
            "2",
            "work",
            Some(&json!({ "enabled": true, "float": true })),
        )
        .expect("shelf");
        assert_eq!(
            get(&conn, "widget:shelf:2").expect("get").as_deref(),
            Some(r#"{"bottom":true,"top":true}"#)
        );
        set_shelf(&conn, "2", "home", Some(&json!({ "enabled": false }))).expect("disable");
        assert_eq!(
            get(&conn, "widget:shelf:2").expect("get").as_deref(),
            Some(r#"{"bottom":false,"top":true}"#)
        );
    }
}
