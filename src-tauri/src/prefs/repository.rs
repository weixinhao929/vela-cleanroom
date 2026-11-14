//! Prefs 域行级仓储：settings 与 localStorage 镜像。

use rusqlite::{params, Connection};

use crate::db::{DbError, DbResult};
use crate::models::SettingKV;
use crate::shared::repository_support::escape_like;

/// Generic key/value settings store (widget layouts, app prefs, etc.).
pub struct SettingsRepo;

/// 写入/更新一行 settings（UPSERT）。只由 [`SettingsRepo`] 的受检查入口调用
/// ——凭据键的守卫在那里，不在这里，避免「另一个裸 SQL 又绕过去」。
fn upsert_setting(conn: &Connection, key: &str, value: &str) -> DbResult<()> {
    conn.execute(
        "INSERT INTO settings (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, value],
    )?;
    Ok(())
}

/// 删除一行 settings。同 [`upsert_setting`]：守卫在 [`SettingsRepo`]。
pub(crate) fn delete_setting_row(conn: &Connection, key: &str) -> DbResult<()> {
    conn.execute("DELETE FROM settings WHERE key = ?1", params![key])?;
    Ok(())
}

impl SettingsRepo {
    pub fn get(conn: &Connection, key: &str) -> DbResult<Option<String>> {
        let mut stmt = conn.prepare("SELECT value FROM settings WHERE key = ?1")?;
        let mut rows = stmt.query_map(params![key], |r| r.get::<_, String>(0))?;
        Ok(rows.next().transpose()?)
    }

    /// 通用写入。**凭据键一律拒绝**（C10）：`email:*` / `todoist:token` 只能
    /// 经 [`SettingsRepo::put_credential`] 的加密管线落库，否则被攻破的低信任
    /// 渲染层能「改 host + 复用本机 DPAPI 密文」把凭据外发到攻击者域。
    pub fn set(conn: &Connection, key: &str, value: &str) -> DbResult<()> {
        if crate::settings_keys::KeyClass::of(key) == crate::settings_keys::KeyClass::Credential {
            return Err(DbError::Denied(key.to_string()));
        }
        upsert_setting(conn, key, value)
    }

    /// 通用删除。凭据键同样拒绝（对称收口）——清凭据走
    /// [`SettingsRepo::delete_credential`] 或领域命令（它们还要复位闭锁等状态）。
    pub fn delete(conn: &Connection, key: &str) -> DbResult<()> {
        if crate::settings_keys::KeyClass::of(key) == crate::settings_keys::KeyClass::Credential {
            return Err(DbError::Denied(key.to_string()));
        }
        delete_setting_row(conn, key)
    }

    /// **凭据写入的唯一入口**（C10）。
    ///
    /// `value` 必须是已加密的密文（DPAPI）；明文不经此函数。键必须是
    /// [`crate::settings_keys::KeyClass::Credential`]——类别不对直接拒绝，
    /// 防止它被当成「能写一切的通用写」。
    pub fn put_credential(conn: &Connection, key: &str, value: &str) -> DbResult<()> {
        if crate::settings_keys::KeyClass::of(key) != crate::settings_keys::KeyClass::Credential {
            log::warn!("put_credential: refusing non-credential key '{key}'");
            return Err(DbError::Denied(key.to_string()));
        }
        upsert_setting(conn, key, value)
    }

    /// 凭据删除的唯一入口（仍只接受凭据键）。
    pub fn delete_credential(conn: &Connection, key: &str) -> DbResult<()> {
        if crate::settings_keys::KeyClass::of(key) != crate::settings_keys::KeyClass::Credential {
            return Err(DbError::Denied(key.to_string()));
        }
        delete_setting_row(conn, key)
    }

    /// 列出键以 `prefix` 开头的全部条目（monitor.rs 的空屏对账按
    /// `widget:layout:<slot>:` 前缀直接扫布局镜像用）。prefix 由调用方拼接，
    /// 恒为应用自控的 `widget:layout:<N>:` 一类字面量；F1/P3 仍按字面转义
    /// （`escape_like` + `ESCAPE '\'`，与 ClipboardRepo::list :952 同款）——
    /// 未来新增调用方传入含 `%`/`_` 的前缀时不会悄悄退化成通配匹配。
    pub fn list_by_prefix(conn: &Connection, prefix: &str) -> DbResult<Vec<(String, String)>> {
        let pattern = format!("{}%", escape_like(prefix));
        let mut stmt =
            conn.prepare("SELECT key, value FROM settings WHERE key LIKE ?1 ESCAPE '\\'")?;
        let rows = stmt.query_map(params![pattern], |r| Ok((r.get(0)?, r.get(1)?)))?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    pub fn list_all(conn: &Connection) -> DbResult<Vec<SettingKV>> {
        let mut stmt = conn.prepare("SELECT key, value FROM settings ORDER BY key")?;
        let rows = stmt.query_map([], |r| {
            Ok(SettingKV {
                key: r.get(0)?,
                value: r.get(1)?,
            })
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }
}

/// Prefix used by the localStorage mirror rows (widget configs, notes, habits,
/// bookmarks and everything else the frontend keeps outside SQLite).
pub const LS_MIRROR_PREFIX: &str = "lsmirror:";

/// Replaces the whole localStorage mirror inside one transaction: the final
/// table content always equals "drop all `lsmirror:*` rows, insert the given
/// entries". The frontend calls this right before creating a backup so the
/// snapshot is fresh.
/// P2-6：实现改为增量 diff（此前整表 DELETE + 全量重插，写放大随镜像规模
/// 线性涨，而每次自动备份前都会跑一遍）——单事务内 SELECT 现存行，值有
/// 变化或新增的 UPSERT、载荷中消失的 DELETE，语义与整表替换等价。
pub fn replace_local_storage_mirror(conn: &mut Connection, entries: &[SettingKV]) -> DbResult<()> {
    // B-审计修复：localStorage 被清空/读取失败时前端会推来空集——若照单全收，
    // 镜像表里的唯一幸存副本会被抹掉（备份随之变空壳，恢复无门）。
    // 空集替换一律拒绝并告警；真实清库走显式的 delete 路径而非空集。
    if entries.is_empty() {
        let existing: i64 = conn.query_row(
            "SELECT COUNT(*) FROM settings WHERE key LIKE ?1",
            params![format!("{LS_MIRROR_PREFIX}%")],
            |r| r.get(0),
        )?;
        if existing > 0 {
            log::warn!(
                "replace_local_storage_mirror: empty entry set with {existing} surviving rows — rejected"
            );
            return Err(DbError::Task(
                "拒绝空集镜像替换：本地收集到 0 条但镜像仍有数据（localStorage 可能被清空/受限）"
                    .into(),
            ));
        }
    }
    let tx = conn.transaction()?;
    {
        // 事务内快照现存 (key, value)，作为 diff 基线。
        let mut existing: std::collections::HashMap<String, String> = {
            let mut stmt = tx.prepare("SELECT key, value FROM settings WHERE key LIKE ?1")?;
            let rows = stmt.query_map(params![format!("{LS_MIRROR_PREFIX}%")], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
            })?;
            rows.collect::<Result<std::collections::HashMap<_, _>, _>>()?
        };
        {
            let mut upsert = tx.prepare(
                "INSERT INTO settings (key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            )?;
            for e in entries {
                // Defensive: strip any smuggled prefix so a crafted key can't
                // clobber real settings rows (e.g. "widget:layout:home").
                // P2（审计修复）：此前用 replace() 会把 key 中间出现的子串也删掉
                // （如 "notes.lsmirror:x" → "notes.x"），镜像 key 被无声改写。
                // 防走私只需保证开头不是前缀，用 strip_prefix 只剥离开头一次。
                let stripped = e.key.strip_prefix(LS_MIRROR_PREFIX).unwrap_or(&e.key);
                let key = format!("{LS_MIRROR_PREFIX}{stripped}");
                // 值未变化的行零写入（remove 顺带把「载荷仍携带的键」从
                // 消失集中排除；重复键以最后一次为准，与整表替换一致）。
                if existing.remove(&key).as_deref() != Some(e.value.as_str()) {
                    upsert.execute(params![key, e.value])?;
                }
            }
        }
        // 剩余 = 载荷中消失的键 → 删除。
        if !existing.is_empty() {
            let mut del = tx.prepare("DELETE FROM settings WHERE key = ?1")?;
            for key in existing.keys() {
                del.execute(params![key])?;
            }
        }
    }
    tx.commit()?;
    Ok(())
}

/// Returns the localStorage mirror rows with the prefix stripped.
pub fn list_local_storage_mirror(conn: &Connection) -> DbResult<Vec<SettingKV>> {
    let pattern = format!("{LS_MIRROR_PREFIX}%");
    let mut stmt =
        conn.prepare("SELECT key, value FROM settings WHERE key LIKE ?1 ORDER BY key")?;
    let rows = stmt.query_map(params![pattern], |r| {
        let key: String = r.get(0)?;
        Ok(SettingKV {
            key: key[LS_MIRROR_PREFIX.len()..].to_string(),
            value: r.get(1)?,
        })
    })?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}
