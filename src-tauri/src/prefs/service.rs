//! Prefs 域服务：设置镜像的权威读写面（M2）。
//!
//! 权威只在 SQLite（`app:settings:v1`）：前端各窗口通过 [`PrefsSnapshot`]
//! 拉取投影，之后由 `state:prefs` 事件驱动；写入只有叶子补丁一条路径。
//! 读路径仍走 [`crate::settings_mirror`]（Rust 消费者共用同一份 JSON）。

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tauri::{Emitter, Manager};
use ts_rs::TS;

use crate::db::{DbError, DbResult};
use crate::repositories::SettingsRepo;
use crate::settings_mirror::MIRROR_KEY;

/// 投影变更事件：每个成功写入（含导入 / 重置 / 托盘写回）广播一次。
pub const STATE_EVENT: &str = "state:prefs";

const MAX_PATCH_OPS: usize = 1024;
const MAX_PATH_DEPTH: usize = 16;
const MAX_SEGMENT_CHARS: usize = 128;
/// 整包快照上限（迁移 / 防异常载荷撑爆库）。
pub(crate) const MAX_SNAPSHOT_BYTES: usize = 4 * 1024 * 1024;

/// 单调修订号：只在进程内保证顺序；窗口重连后从 `prefs_snapshot` 取当前值。
static REVISION: AtomicU64 = AtomicU64::new(0);

/// P1-5：写命令闸（落库 → 取 revision → 广播同序）。理由见 focus 域同名项。
static WRITE_GATE: OnceLock<tauri::async_runtime::Mutex<()>> = OnceLock::new();

pub fn write_gate() -> &'static tauri::async_runtime::Mutex<()> {
    WRITE_GATE.get_or_init(|| tauri::async_runtime::Mutex::new(()))
}

#[derive(Debug, Clone, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/types/bindings/")]
pub struct PrefsSnapshot {
    #[ts(type = "number")]
    pub revision: u64,
    #[ts(type = "Record<string, unknown> | null")]
    pub settings: Option<Value>,
}

/// 叶子补丁。路径用数组而不是点分串：设置键本身可能含 `.`
/// （如 `general.taskbar.monitorOverrides` 的显示器名），点分会误拆。
#[derive(Debug, Clone, Deserialize, Default, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/types/bindings/")]
pub struct PrefsPatch {
    #[serde(default)]
    pub set: Vec<PrefsSet>,
    #[serde(default)]
    pub delete: Vec<Vec<String>>,
}

#[derive(Debug, Clone, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/types/bindings/")]
pub struct PrefsSet {
    pub path: Vec<String>,
    #[ts(type = "unknown")]
    pub value: Value,
}

pub fn revision() -> u64 {
    REVISION.load(Ordering::SeqCst)
}

/// 读镜像并解析为 JSON；缺失 / 空串 / 损坏一律 None（投影回退默认值）。
pub fn read_value(conn: &rusqlite::Connection) -> DbResult<Option<Value>> {
    let Some(raw) = SettingsRepo::get(conn, MIRROR_KEY)? else {
        return Ok(None);
    };
    if raw.is_empty() {
        return Ok(None);
    }
    Ok(serde_json::from_str(&raw).ok())
}

/// 空库 / 清空哨兵判定（迁移只在没有既有权威时写入）。
pub fn is_empty_snapshot(raw: &str) -> bool {
    if raw.trim().is_empty() || raw.trim() == "{}" {
        return true;
    }
    serde_json::from_str::<Value>(raw)
        .map(|v| v.as_object().is_some_and(|m| m.is_empty()))
        .unwrap_or(true)
}

fn invalid_path(detail: &str) -> DbError {
    DbError::Task(format!("invalid settings path: {detail}"))
}

fn validate_path(path: &[String]) -> DbResult<()> {
    if path.is_empty() {
        return Err(invalid_path("empty"));
    }
    if path.len() > MAX_PATH_DEPTH {
        return Err(invalid_path("too deep"));
    }
    for seg in path {
        if seg.is_empty() {
            return Err(invalid_path("empty segment"));
        }
        if seg.chars().count() > MAX_SEGMENT_CHARS {
            return Err(invalid_path("segment too long"));
        }
        // 回传到 JS 的对象若被当作普通 record 展开，这三个键会污染原型链；
        // 设置 schema 里不存在这类键，直接拒绝而不做特殊语义。
        if matches!(seg.as_str(), "__proto__" | "constructor" | "prototype") {
            return Err(invalid_path("reserved key"));
        }
    }
    Ok(())
}

fn set_path(root: &mut Value, path: &[String], value: Value) -> DbResult<()> {
    validate_path(path)?;
    let (last, parents) = path.split_last().ok_or_else(|| invalid_path("empty"))?;
    let mut cursor = root;
    for seg in parents {
        if !cursor.is_object() {
            *cursor = Value::Object(Map::new());
        }
        let obj = cursor
            .as_object_mut()
            .ok_or_else(|| invalid_path("non-object parent"))?;
        cursor = obj
            .entry(seg.clone())
            .or_insert_with(|| Value::Object(Map::new()));
    }
    if !cursor.is_object() {
        *cursor = Value::Object(Map::new());
    }
    cursor
        .as_object_mut()
        .ok_or_else(|| invalid_path("non-object root"))?
        .insert(last.clone(), value);
    Ok(())
}

fn delete_path(root: &mut Value, path: &[String]) -> DbResult<()> {
    validate_path(path)?;
    let (last, parents) = path.split_last().ok_or_else(|| invalid_path("empty"))?;
    let mut cursor = root;
    for seg in parents {
        let Some(next) = cursor.as_object_mut().and_then(|m| m.get_mut(seg)) else {
            return Ok(());
        };
        cursor = next;
    }
    if let Some(obj) = cursor.as_object_mut() {
        obj.remove(last);
    }
    Ok(())
}

/// 应用叶子补丁：`set` 深度合并（数组与标量整体替换），`delete` 删键。
pub fn apply_patch(mut root: Value, patch: &PrefsPatch) -> DbResult<Value> {
    if patch.set.len() + patch.delete.len() > MAX_PATCH_OPS {
        return Err(DbError::Task(format!(
            "settings patch too large: {} ops",
            patch.set.len() + patch.delete.len()
        )));
    }
    if !root.is_object() {
        root = Value::Object(Map::new());
    }
    for op in &patch.set {
        set_path(&mut root, &op.path, op.value.clone())?;
    }
    for path in &patch.delete {
        delete_path(&mut root, path)?;
    }
    Ok(root)
}

/// 广播一份投影：先推进修订号，再把给定快照（None 时现读库）发给所有窗口。
pub fn publish(app: &tauri::AppHandle, settings: Option<Value>) -> u64 {
    // N3：`settings: null` 在前端是「权威被清空（工厂重置）」的强语义。
    // 读库失败不能被投影成 null，否则各窗会把 syncedSnapshot 置空，下一次
    // setter 走 migrate + 整包 diff 把启动缓存写回权威。读失败时不发事件、
    // 不推进 revision，让前端保留旧基线。
    let settings = match settings {
        Some(value) => Some(value),
        None => {
            let state = match app.try_state::<crate::AppState>() {
                Some(state) => state,
                None => return REVISION.load(Ordering::SeqCst),
            };
            let Ok(conn) = state.read_db.acquire() else {
                log::warn!("prefs: publish skipped (read connection unavailable)");
                return REVISION.load(Ordering::SeqCst);
            };
            match read_value(&conn) {
                Ok(value) => value,
                Err(err) => {
                    log::warn!("prefs: publish skipped (read failed: {err})");
                    return REVISION.load(Ordering::SeqCst);
                }
            }
        }
    };
    let revision = REVISION.fetch_add(1, Ordering::SeqCst) + 1;
    if let Err(err) = app.emit(
        STATE_EVENT,
        serde_json::json!({ "revision": revision, "settings": settings }),
    ) {
        log::warn!("prefs: emit {STATE_EVENT} failed: {err}");
    }
    revision
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn patch(set: Vec<(&str, Value)>, delete: Vec<&str>) -> PrefsPatch {
        PrefsPatch {
            set: set
                .into_iter()
                .map(|(path, value)| PrefsSet {
                    path: path.split('.').map(str::to_string).collect(),
                    value,
                })
                .collect(),
            delete: delete
                .into_iter()
                .map(|path| path.split('.').map(str::to_string).collect())
                .collect(),
        }
    }

    #[test]
    fn set_merges_nested_objects_and_replaces_arrays() {
        let root = json!({
            "general": { "language": "简体中文", "taskbar": { "enabled": false } },
            "recentWallpapers": ["a"]
        });
        let out = apply_patch(
            root,
            &patch(
                vec![
                    ("general.taskbar.enabled", json!(true)),
                    ("recentWallpapers", json!(["b", "c"])),
                    ("extra", json!({ "animationSpeed": "fast" })),
                ],
                vec![],
            ),
        )
        .expect("apply");
        assert_eq!(out["general"]["taskbar"]["enabled"], json!(true));
        assert_eq!(out["general"]["language"], json!("简体中文"));
        assert_eq!(out["recentWallpapers"], json!(["b", "c"]));
        assert_eq!(out["extra"]["animationSpeed"], json!("fast"));
    }

    #[test]
    fn atomic_leaf_can_delete_keys() {
        // fxToggles = {} 本身是合法值（缺键 = 开启），整表替换必须可表达。
        let root = json!({ "extra": { "fxToggles": { "particles": false } } });
        let out =
            apply_patch(root, &patch(vec![("extra.fxToggles", json!({}))], vec![])).expect("apply");
        assert_eq!(out["extra"]["fxToggles"], json!({}));
    }

    #[test]
    fn delete_removes_nested_key_and_ignores_missing() {
        let root = json!({ "general": { "taskbar": { "monitorOverrides": { "A": 1, "B": 2 } } } });
        let out = apply_patch(
            root,
            &patch(
                vec![],
                vec![
                    "general.taskbar.monitorOverrides.A",
                    "general.taskbar.monitorOverrides.missing",
                ],
            ),
        )
        .expect("apply");
        assert_eq!(
            out["general"]["taskbar"]["monitorOverrides"],
            json!({ "B": 2 })
        );
    }

    #[test]
    fn dotted_key_is_one_segment() {
        let mut root = json!({});
        let path = vec![
            "general".to_string(),
            "taskbar.monitorOverrides".to_string(),
        ];
        set_path(&mut root, &path, json!({ "x": 1 })).expect("set");
        assert_eq!(
            root["general"]["taskbar.monitorOverrides"],
            json!({ "x": 1 })
        );
    }

    #[test]
    fn rejects_reserved_and_malformed_paths() {
        for bad in [
            vec![],
            vec!["".to_string()],
            vec!["__proto__".to_string()],
            vec!["general".to_string(), "constructor".to_string()],
            vec!["a".to_string(); MAX_PATH_DEPTH + 1],
        ] {
            let err = set_path(&mut json!({}), &bad, json!(1));
            assert!(err.is_err(), "path {bad:?} 应被拒绝");
        }
    }

    #[test]
    fn rejects_oversized_patch() {
        let ops: Vec<PrefsSet> = (0..MAX_PATCH_OPS + 1)
            .map(|i| PrefsSet {
                path: vec![format!("k{i}")],
                value: json!(i),
            })
            .collect();
        let err = apply_patch(
            Value::Object(Map::new()),
            &PrefsPatch {
                set: ops,
                delete: vec![],
            },
        );
        assert!(err.is_err());
    }

    #[test]
    fn empty_snapshot_detection() {
        assert!(is_empty_snapshot(""));
        assert!(is_empty_snapshot("{}"));
        assert!(is_empty_snapshot("not json"));
        assert!(!is_empty_snapshot(r#"{"zoom":100}"#));
    }
}
