//! Todoist 写队列的持久化 outbox（P1-03）。
//!
//! 规格 `docs/specs/todoist-writeback.md` 承诺「429/5xx 不丢」，但队列此前只是
//! 进程内的 `VecDeque`：离线积压 → 退出 / 崩溃 / 自更新 → 队列归零 → 下一轮
//! poll-wins 拿远端旧态把本地改动覆盖回去（用户看到「勾选自己弹回来」）。
//! 本模块把队列本身落库，使「不丢」跨进程成立。
//!
//! 设计要点：
//! - **DB 是权威副本**，内存 `VecDeque` 只是热缓存（写穿：每次结构变更先落库
//!   再改内存；启动时从库重建）。
//! - `replace_all` 用「整表重写 + 单事务」而不是逐行增量：队列规模有硬上限
//!   （500），用户动作触发，一次事务内 500 行以内的写入代价可忽略；换来的是
//!   「顺序 / blocked / uuid / attempts 一定与内存一致」这种一眼可验的语义。
//! - `inflight` 标记「已取出、结果未知」：启动恢复按 pending 重发**同一个
//!   uuid**（Todoist sync 幂等），不会重复建任务。
//! - 备份/导出不含本表（`AppData` 没有该字段），重置由 `reset_app_data` 显式清。
use rusqlite::{params, Connection};

use crate::db::DbResult;

/// outbox 里的一行（与内存 `WriteOp` 的一一映射，见 `todoist_write.rs`）。
#[derive(Clone, Debug, PartialEq)]
pub struct OutboxRow {
    pub uuid: String,
    pub local_id: String,
    /// `WriteKind` 的线协议名（camelCase 字符串，与前端契约同源）。
    pub kind: String,
    pub external_id: Option<String>,
    /// `TaskPayload` 的 JSON。
    pub payload: String,
    pub attempts: u32,
    pub blocked: bool,
    /// 已取出但结果未知（崩溃点）。恢复时按 pending 重发。
    pub inflight: bool,
}

/// 整表重写（单事务）：清空后按传入顺序插入，`seq` 自增即队列顺序。
///
/// 空切片 = 清空（队列已空）。失败整体回滚，库中仍是上一份快照——调用方
/// 只需记一条 warn：内存队列不受影响，下一次变更会再试。
pub fn replace_all(conn: &mut Connection, rows: &[OutboxRow]) -> DbResult<()> {
    let tx = conn.transaction()?;
    tx.execute("DELETE FROM todoist_outbox", [])?;
    {
        let mut stmt = tx.prepare(
            "INSERT INTO todoist_outbox
                (uuid, local_id, kind, external_id, payload, attempts, blocked, inflight, created_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
        )?;
        let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        for r in rows {
            stmt.execute(params![
                r.uuid,
                r.local_id,
                r.kind,
                r.external_id,
                r.payload,
                r.attempts as i64,
                if r.blocked { 1 } else { 0 },
                if r.inflight { 1 } else { 0 },
                now,
            ])?;
        }
    }
    tx.commit()?;
    Ok(())
}

/// 按队列顺序读回全部行。表不存在（旧库未迁移）时返回空——迁移总会在启动时
/// 跑过，这里只是防御。
pub fn load(conn: &Connection) -> DbResult<Vec<OutboxRow>> {
    let mut stmt = conn.prepare(
        "SELECT uuid, local_id, kind, external_id, payload, attempts, blocked, inflight
           FROM todoist_outbox ORDER BY seq",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok(OutboxRow {
            uuid: r.get(0)?,
            local_id: r.get(1)?,
            kind: r.get(2)?,
            external_id: r.get(3)?,
            payload: r.get(4)?,
            attempts: r.get::<_, i64>(5)? as u32,
            blocked: r.get::<_, i64>(6)? != 0,
            inflight: r.get::<_, i64>(7)? != 0,
        })
    })?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

/// 清空 outbox（工厂重置用：不清会让重置后旧写回队列复活）。
///
/// 生产路径走 [`crate::db::reset_app_data`] 的同一批 `DELETE`（表清单从
/// `sqlite_master` 现取，与 `MIGRATIONS` 同源，与其余表同一事务）；本函数是
/// 程序化入口，供诊断工具与后续「关闭同步时清队列」之类的场景复用。
#[allow(dead_code)]
pub fn clear(conn: &Connection) -> DbResult<()> {
    conn.execute("DELETE FROM todoist_outbox", [])?;
    Ok(())
}

/// 当前积压行数（诊断/状态页兜底口径）。
#[allow(dead_code)]
pub fn count(conn: &Connection) -> DbResult<i64> {
    Ok(conn.query_row("SELECT COUNT(*) FROM todoist_outbox", [], |r| r.get(0))?)
}

/// 启动恢复的结果。
#[derive(Debug, Default, PartialEq)]
pub struct RestorePlan {
    /// 需要放回内存队列的行（顺序不变）。
    pub rows: Vec<OutboxRow>,
    /// 「Create 已确认成功」的 `(local_id, external_id)`：其挂起项就地放行。
    pub released: Vec<(String, String)>,
    /// 因 Create 永久消失而丢弃的挂起项条数。
    pub dropped_blocked: usize,
    /// 因 uuid 重复被丢弃的行数（崩溃点可能同时存在 inflight 与队列副本）。
    pub dropped_duplicate: usize,
}

/// 纯函数形式的启动恢复判定（便于单测；DB 读取由调用方完成）。
///
/// 规则（对应方案 §2「load_pending」）：
///  1. 同 uuid 只保留**第一条**——崩溃点可能同时留下「已取出（inflight）」与
///     「被重新入队」的两份副本，重发两次会各建一条远端任务；
///  2. Create 行：查映射表，**已有映射**说明上次其实成功了（响应丢失/进程在
///     写映射后立刻退出）→ 该行丢弃，并记入 `released` 让同键挂起项放行；
///     无映射 → 保留（重发同 uuid 幂等）；
///  3. 挂起行：同键 Create 仍在 `rows` 里 → 保留挂起；否则若在 `released` 里
///     → 补 `external_id` 并解除挂起；两者都没有 → 孤儿，丢弃并计数
///     （否则队首永久 blocked，整条写队列停摆）。
///
/// `inflight` 在这里被清掉：恢复后它们重新成为普通 pending。
pub fn restore_plan(
    rows: Vec<OutboxRow>,
    lookup_mapping: impl Fn(&str) -> Option<String>,
) -> RestorePlan {
    let mut plan = RestorePlan::default();
    let mut seen_uuid: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut kept: Vec<OutboxRow> = Vec::with_capacity(rows.len());

    for mut row in rows {
        if !seen_uuid.insert(row.uuid.clone()) {
            plan.dropped_duplicate += 1;
            continue;
        }
        row.inflight = false;
        if row.kind == "create" {
            if let Some(ext) = lookup_mapping(&row.local_id) {
                plan.released.push((row.local_id.clone(), ext));
                continue;
            }
        }
        kept.push(row);
    }

    // 剩下仍挂起的行：同键 Create 还在队列 → 继续等它；否则按 released 放行
    // 或判定孤儿。
    let pending_creates: std::collections::HashSet<String> = kept
        .iter()
        .filter(|r| r.kind == "create")
        .map(|r| r.local_id.clone())
        .collect();
    let released: std::collections::HashMap<String, String> =
        plan.released.iter().cloned().collect();

    for mut row in kept {
        if !row.blocked {
            plan.rows.push(row);
            continue;
        }
        if pending_creates.contains(&row.local_id) {
            plan.rows.push(row);
            continue;
        }
        if let Some(ext) = released.get(&row.local_id) {
            row.external_id = Some(ext.clone());
            row.blocked = false;
            plan.rows.push(row);
            continue;
        }
        plan.dropped_blocked += 1;
    }
    plan
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{in_memory, MIGRATIONS};

    fn row(uuid: &str, local: &str, kind: &str, blocked: bool) -> OutboxRow {
        OutboxRow {
            uuid: uuid.into(),
            local_id: local.into(),
            kind: kind.into(),
            external_id: None,
            payload: r#"{"title":"x"}"#.into(),
            attempts: 0,
            blocked,
            inflight: false,
        }
    }

    /// 顺序 / uuid / blocked / attempts 必须与写入时逐一相等——它们的任何漂移
    /// 都会让「重启后按原顺序重发」这条承诺失效。
    #[test]
    fn replace_all_roundtrips_order_and_fields() {
        let mut conn = in_memory(MIGRATIONS).unwrap();
        let mut a = row("u1", "t1", "create", false);
        a.attempts = 2;
        let b = row("u2", "t1", "close", true);
        let c = row("u3", "t2", "delete", false);
        replace_all(&mut conn, &[a.clone(), b.clone(), c.clone()]).unwrap();

        let loaded = load(&conn).unwrap();
        assert_eq!(loaded, vec![a, b, c.clone()], "顺序与字段必须原样");
        assert_eq!(count(&conn).unwrap(), 3);

        // 整表重写：新快照整体替换旧快照。
        replace_all(&mut conn, std::slice::from_ref(&c)).unwrap();
        assert_eq!(load(&conn).unwrap(), vec![c]);
        clear(&conn).unwrap();
        assert!(load(&conn).unwrap().is_empty());
    }

    /// Create 已映射 = 上次其实成功了：丢掉该行并放行同键挂起项（带上远端 id）。
    #[test]
    fn restore_releases_blocked_rows_when_create_already_mapped() {
        let rows = vec![
            row("u1", "t1", "create", false),
            row("u2", "t1", "close", true),
        ];
        let plan = restore_plan(rows, |local| (local == "t1").then(|| "ext-9".to_string()));
        assert_eq!(plan.released, vec![("t1".into(), "ext-9".into())]);
        assert_eq!(plan.rows.len(), 1, "Create 行被丢弃，只剩放行后的 close");
        assert_eq!(plan.rows[0].kind, "close");
        assert!(!plan.rows[0].blocked);
        assert_eq!(plan.rows[0].external_id.as_deref(), Some("ext-9"));
        assert_eq!(plan.dropped_blocked, 0);
    }

    /// 无映射的 Create 必须保留（重发同一 uuid 幂等），其挂起项继续等它。
    #[test]
    fn restore_keeps_unmapped_create_and_its_blocked_dependents() {
        let rows = vec![
            row("u1", "t1", "create", false),
            row("u2", "t1", "close", true),
        ];
        let plan = restore_plan(rows.clone(), |_| None);
        assert!(plan.released.is_empty());
        assert_eq!(plan.rows, rows);
        assert!(plan.rows[1].blocked, "Create 还在，挂起项必须继续等");
        assert_eq!(plan.dropped_blocked, 0);
    }

    /// Create 彻底消失（既不在队列、也没有映射）时，挂起项是孤儿——必须丢，
    /// 否则队首永久 blocked，整条写队列停摆。
    #[test]
    fn restore_drops_orphan_blocked_rows() {
        let plan = restore_plan(vec![row("u2", "t1", "close", true)], |_| None);
        assert!(plan.rows.is_empty());
        assert_eq!(plan.dropped_blocked, 1);
    }

    /// 崩溃点可能同时留下 inflight 副本与重新入队的副本：同 uuid 只保留一条，
    /// 且恢复后不再是 inflight（重新参与发送）。
    #[test]
    fn restore_dedupes_by_uuid_and_clears_inflight() {
        let mut inflight = row("u1", "t1", "create", false);
        inflight.inflight = true;
        let plan = restore_plan(vec![inflight, row("u1", "t1", "create", false)], |_| None);
        assert_eq!(plan.rows.len(), 1);
        assert_eq!(plan.dropped_duplicate, 1);
        assert!(!plan.rows[0].inflight);
    }
}
