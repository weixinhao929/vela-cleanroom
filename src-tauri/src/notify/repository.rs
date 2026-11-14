//! Notify 域行级仓储：通知历史。

use rusqlite::{params, Connection};
use uuid::Uuid;

use crate::db::DbResult;
use crate::models::NotificationRecord;
use crate::shared::repository_support::trunc_field as truncate;

/// DOCK（通知中心）：通知历史仓储。短命数据（默认保留 14 天、最多 500 行），
/// 清理策略是「写入路径顺手打扫」——每次 add/restore 后删除过期行并裁到上限，
/// 避免为低频小表单开后台线程。通知到达频率是每小时个位数，均摊成本可忽略。
pub struct NotificationRepo;

/// 历史行数上限：超出后按 created_at 保留最新的 N 条。
pub const NOTIFICATION_HISTORY_CAP: i64 = 500;
/// 历史保留天数：expires_at = created_at + N 天。
pub const NOTIFICATION_RETENTION_DAYS: i64 = 14;

impl NotificationRepo {
    /// 留档一条新通知：截断超长字段后写入，顺手做过期/超量清理。
    pub fn add(
        conn: &Connection,
        source: &str,
        title: &str,
        body: &str,
        kind: Option<&str>,
    ) -> DbResult<NotificationRecord> {
        let now = chrono::Utc::now();
        let created_at = now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let expires_at = (now + chrono::Duration::days(NOTIFICATION_RETENTION_DAYS))
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let kind = normalize_kind(kind);
        let record = NotificationRecord {
            id: Uuid::new_v4().to_string(),
            source: truncate(source, 64),
            title: truncate(title, 256),
            body: truncate(body, 1024),
            kind: kind.to_string(),
            read: false,
            created_at,
        };
        /* R2-09：INSERT 与 cleanup 必须同一事务。此前两步各自 autocommit，
        cleanup 失败时函数返回 Err 而行**已经落库**：调用方按失败处理（前端
        广播的是本地兜底 id、与库中行不一致；剪贴板侧还会把刚写的图片删掉，
        留下指向已删文件的剪贴板行）。两表都小，包一层事务成本可忽略。
        `unchecked_transaction` 是因为签名只拿 `&Connection`（既有调用方全部
        在顶层临界区内，没有外层事务）。 */
        let tx = conn.unchecked_transaction()?;
        tx.execute(
            "INSERT INTO notification_history (id, source, title, body, kind, read, created_at, expires_at) VALUES (?1,?2,?3,?4,?5,0,?6,?7)",
            params![record.id, record.source, record.title, record.body, record.kind, record.created_at, expires_at],
        )?;
        Self::cleanup(&tx)?;
        tx.commit()?;
        Ok(record)
    }

    /// 撤销删除后的原样回插（保留原 id / created_at / read，重新计算过期）。
    pub fn restore(conn: &Connection, record: &NotificationRecord) -> DbResult<()> {
        // 回插的时间戳必须是合法 UTC Z（normalize_ts 对不可解析输入原样放行，
        // 与 DeadlineRepo 的宽松口径一致——前端只会回传自己刚拿到的行）。
        let created_at = crate::db::normalize_ts(&record.created_at);
        let parsed = chrono::DateTime::parse_from_rfc3339(&created_at)
            .unwrap_or_else(|_| chrono::Utc::now().into());
        let expires_at = (parsed + chrono::Duration::days(NOTIFICATION_RETENTION_DAYS))
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let record = NotificationRecord {
            created_at,
            ..record.clone()
        };
        // R2-09：回插与清理同一事务（见 `add` 的注释）。
        let tx = conn.unchecked_transaction()?;
        tx.execute(
            "INSERT OR REPLACE INTO notification_history (id, source, title, body, kind, read, created_at, expires_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8)",
            params![record.id, truncate(&record.source, 64), truncate(&record.title, 256), truncate(&record.body, 1024), normalize_kind(Some(&record.kind)), if record.read { 1 } else { 0 }, record.created_at, expires_at],
        )?;
        Self::cleanup(&tx)?;
        tx.commit()?;
        Ok(())
    }

    /// 倒序取最近 n 条（`None` = 全量）。上限 500 行使全量也无伤，但列表
    /// 面板通常只消费最近一两屏。
    pub fn list_limited(
        conn: &Connection,
        limit: Option<i64>,
    ) -> DbResult<Vec<NotificationRecord>> {
        let sql = "SELECT id, source, title, body, kind, read, created_at FROM (SELECT id, source, title, body, kind, read, created_at FROM notification_history ORDER BY created_at DESC LIMIT ?1) ORDER BY created_at DESC";
        let mut stmt = conn.prepare(sql)?;
        let rows = stmt.query_map(params![limit.unwrap_or(-1)], Self::row_to_record)?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    fn row_to_record(r: &rusqlite::Row<'_>) -> rusqlite::Result<NotificationRecord> {
        Ok(NotificationRecord {
            id: r.get(0)?,
            source: r.get(1)?,
            title: r.get(2)?,
            body: r.get(3)?,
            kind: r.get(4)?,
            read: r.get::<_, i64>(5)? != 0,
            created_at: r.get(6)?,
        })
    }

    /// 标记单条已读，返回更新后的行（不存在时 None）。
    pub fn mark_read(conn: &Connection, id: &str) -> DbResult<Option<NotificationRecord>> {
        conn.execute(
            "UPDATE notification_history SET read = 1 WHERE id = ?1",
            params![id],
        )?;
        let mut stmt = conn.prepare(
            "SELECT id, source, title, body, kind, read, created_at FROM notification_history WHERE id = ?1",
        )?;
        let mut rows = stmt.query_map(params![id], Self::row_to_record)?;
        Ok(rows.next().transpose()?)
    }

    /// 全部标记已读，返回受影响行数。
    pub fn mark_all_read(conn: &Connection) -> DbResult<usize> {
        Ok(conn.execute(
            "UPDATE notification_history SET read = 1 WHERE read = 0",
            [],
        )?)
    }

    pub fn delete(conn: &Connection, id: &str) -> DbResult<()> {
        conn.execute(
            "DELETE FROM notification_history WHERE id = ?1",
            params![id],
        )?;
        Ok(())
    }

    pub fn clear(conn: &Connection) -> DbResult<()> {
        conn.execute("DELETE FROM notification_history", [])?;
        Ok(())
    }

    /// 过期 + 超量清理。上限裁剪保留最新 N 条（子查询倒序取前 N，删除不在
    /// 其中的行）；cap >= 全表行数时 NOT IN 子查询为空集，等价于 no-op。
    /// P3（per-source 配额）：单一高频来源（天气循环/告警风暴）可把其它来源
    /// 整段挤出 500 条全局上限——先按来源各留最新 N/5，再裁全局总量。
    /// G-8：跨日翻转也会调（写路径顺手清理之外的兜底），pub(crate)。
    pub(crate) fn cleanup(conn: &Connection) -> DbResult<()> {
        let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        conn.execute(
            "DELETE FROM notification_history WHERE expires_at < ?1",
            params![now],
        )?;
        conn.execute(
            "DELETE FROM notification_history WHERE id IN (
                SELECT id FROM (
                    SELECT id, source,
                        ROW_NUMBER() OVER (PARTITION BY source ORDER BY created_at DESC, rowid DESC) AS rn
                    FROM notification_history
                ) WHERE rn > ?1
            )",
            params![NOTIFICATION_HISTORY_CAP / 5],
        )?;
        conn.execute(
            "DELETE FROM notification_history WHERE id NOT IN (SELECT id FROM notification_history ORDER BY created_at DESC LIMIT ?1)",
            params![NOTIFICATION_HISTORY_CAP],
        )?;
        Ok(())
    }
}

/// kind 白名单：未知值一律回落 info（色条兜底），防前端传任意字符串入库。
fn normalize_kind(kind: Option<&str>) -> &'static str {
    match kind {
        Some("pomodoro") => "pomodoro",
        Some("todo") => "todo",
        _ => "info",
    }
}
