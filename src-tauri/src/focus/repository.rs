//! Focus 域行级仓储：tasks / deadlines / sessions / interruptions。
//! 写操作在 commands 层包事务；本模块只负责 SQL 与聚合。

use std::collections::BTreeMap;

use chrono::{DateTime, Datelike, Duration, Local, TimeZone, Timelike};
use rusqlite::{params, Connection};
use uuid::Uuid;

use crate::db::DbResult;
use crate::models::{
    DailyFocusStat, Deadline, FocusAggregate, HourlyFocusStat, PomodoroInterruption,
    PomodoroSession, ReasonCount, Task, TaskExternalRef, TaskFocusStat,
};
use crate::shared::repository_support::{
    clamp_notified_tiers, clamp_tags, trunc_field, REPEAT_MAX_CHARS, TITLE_MAX_CHARS,
};

pub struct TaskRepo;

/// `sort_order` 的取值上界（第十一轮审查 P0-2）。
///
/// 取 1e9 而非 `i64::MAX`：SQLite 的 `MAX(sort_order) + 1` 遇 `i64::MAX`
/// 会抛 `integer overflow`，且该错误此后**每一次** add/upsert 都会重演，而坏行
/// 不会被自动清理 —— 等于一行数据永久瘫痪整个待办模块。留足余量的同时彻底
/// 排除溢出。
pub const SORT_ORDER_MAX: i64 = 1_000_000_000;

/// `sort_order` 入库前的收敛（第十一轮审查 P0-2）。
///
/// 背景同 [`SORT_ORDER_MAX`]：此前 `sort_order` 是 tasks 表唯一全链路零校验的
/// 数值列——IPC（`commands::update_task` 的 `Option<i64>`）直穿、备份导入
/// （`import_inner`）原样入库。而 `planned_seconds` / `elapsed_seconds` 早已按
/// 「备份导入是威胁向量」做过 clamp，唯独此列漏网，触发面正是备份恢复路径。
pub fn clamp_sort_order(v: i64) -> i64 {
    v.clamp(0, SORT_ORDER_MAX)
}

/// `priority` 的合法区间（前端 schema 要求 0..3：0 无 / 1 低 / 2 中 / 3 高）。
pub const PRIORITY_MIN: i64 = 0;
pub const PRIORITY_MAX: i64 = 3;

/// P3：`priority` 入库前的收敛——add/update/备份导入三个写入口径统一。
///
/// 此前 priority 是唯一全链路零校验的 tasks 数值列（sort_order/tags/title
/// 都已钳制）：IPC 的 `Option<i64>` 与外部可编辑的备份 JSON 都能把
/// `i64::MAX` / 负数原样入库，前端 0..3 的档位渲染与 Todoist 优先级映射
/// （p1-p4 ↔ 0-3）对越界值行为未定义。越界即夹到边界，界内无损。
pub fn clamp_priority(v: i64) -> i64 {
    v.clamp(PRIORITY_MIN, PRIORITY_MAX)
}

/// 取「下一个手动排序序号」。
///
/// 收敛存量坏数据：`MAX(sort_order)` 可能来自历史坏行（`i64::MAX`），Rust 侧
/// `saturating_add` + [`clamp_sort_order`] 让结果永不溢出、也永不超过
/// [`SORT_ORDER_MAX`]——一次 clamp 只防新数据，存量坏行仍会卡死待办模块。
///
/// P3-03：触顶（表内已有 `SORT_ORDER_MAX` 行）后本函数恒返回 `SORT_ORDER_MAX`，
/// 即新行与已触顶行**并列**——不是「再加一」的递增语义，也不会溢出。并列的
/// 先后由 `TaskRepo::list` 的 `ORDER BY created_at` 决定（同 created_at 再按
/// 行序），因此触顶后手动排序退化为「按创建时间」；这是有意的降级：宁可排序
/// 不再精细，也不能让一行坏数据瘫痪整个待办模块（见 [`SORT_ORDER_MAX`]）。
fn next_sort_order(conn: &Connection) -> DbResult<i64> {
    //
    let max: Option<i64> = conn.query_row("SELECT MAX(sort_order) FROM tasks", [], |r| r.get(0))?;
    Ok(clamp_sort_order(max.unwrap_or(-1).saturating_add(1)))
}

/* ---------------- RD-09：刚被删掉的映射备忘 ---------------- */

/// 备忘存活期：覆盖「落库删除 → 投 delete op → Rust 反查」这一拍（正常几毫秒）+
/// 偶发卡顿；过期即视同不存在，避免进程内长期留存用户的任务 id。
pub(crate) const RECENT_DELETED_REF_TTL: std::time::Duration = std::time::Duration::from_secs(300);
/// 备忘条数上限：异常场景（连删上千条）也不能让静态表无界增长。
pub(crate) const RECENT_DELETED_REF_CAP: usize = 64;

/// 任务删除后短期保留的 `(local_id, external_id)` 备忘。
///
/// 为什么需要它：RD-09 要求任务删除时清掉 `task_external_refs`（否则孤儿永久
/// 占用 `UNIQUE(source, external_id)`，新映射会被 `put_ref` 静默丢弃）。但
/// 「删除回传」的外部 id 正是从这张表反查的，而前端 `removeTaskRow` 是
/// **先 await 落库删除、再投 delete op**——清理若直接丢数据，远端删除就会在
/// 反查处静默跳过（正是本项要消灭的「本地删了、远端还在」发散）。备忘只服务
/// 这一次反查：取出即消费，TTL/条数双上限。
pub(crate) static RECENT_DELETED_REFS: std::sync::Mutex<Vec<(String, String, std::time::Instant)>> =
    std::sync::Mutex::new(Vec::new());

/// 读某任务的映射（删除前抄一份）。
fn external_refs_of(conn: &Connection, local_id: &str) -> DbResult<Vec<String>> {
    let mut stmt =
        conn.prepare("SELECT external_id FROM task_external_refs WHERE local_id = ?1")?;
    let rows = stmt.query_map(params![local_id], |r| r.get::<_, String>(0))?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

/// v3 备份导出：整表读出云端映射（`BackupRepo::export_all` 在与 tasks 同一
/// 读事务内调用，保证映射与任务集合出自同一快照）。
pub(crate) fn list_external_refs(conn: &Connection) -> DbResult<Vec<TaskExternalRef>> {
    let mut stmt = conn.prepare(
        "SELECT local_id, source, external_id, created_at FROM task_external_refs ORDER BY local_id",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok(TaskExternalRef {
            local_id: r.get(0)?,
            source: r.get(1)?,
            external_id: r.get(2)?,
            created_at: r.get(3)?,
        })
    })?;
    Ok(rows.collect::<Result<Vec<_>, _>>()?)
}

pub(crate) fn remember_deleted_ref_at(local_id: &str, external_id: &str, now: std::time::Instant) {
    let mut memo = RECENT_DELETED_REFS
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    memo.retain(|(_, _, at)| now.duration_since(*at) < RECENT_DELETED_REF_TTL);
    if memo.len() >= RECENT_DELETED_REF_CAP {
        memo.remove(0); // 丢最旧的：删除回传只在刚删完的几毫秒内需要
    }
    memo.push((local_id.to_string(), external_id.to_string(), now));
}

/// 记下「刚被删掉的映射」（[`TaskRepo::delete`] 调用）。
fn remember_deleted_ref(local_id: &str, external_id: &str) {
    remember_deleted_ref_at(local_id, external_id, std::time::Instant::now());
}

/// 反查兜底：取出并消费一条刚被删掉的映射（`todoist_write::resolve_external_id`
/// 在映射表未命中时调用）。未命中 / 已过期返回 None。
pub(crate) fn take_recent_deleted_ref(local_id: &str) -> Option<String> {
    take_recent_deleted_ref_at(local_id, std::time::Instant::now())
}

pub(crate) fn take_recent_deleted_ref_at(
    local_id: &str,
    now: std::time::Instant,
) -> Option<String> {
    let mut memo = RECENT_DELETED_REFS
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    memo.retain(|(_, _, at)| now.duration_since(*at) < RECENT_DELETED_REF_TTL);
    let pos = memo.iter().position(|(id, _, _)| id == local_id)?;
    Some(memo.remove(pos).1)
}

impl TaskRepo {
    pub fn list(conn: &Connection) -> DbResult<Vec<Task>> {
        let mut stmt = conn.prepare(
            "SELECT id, title, completed, created_at, due_at, priority, tags, sort_order FROM tasks ORDER BY created_at",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(Task {
                id: r.get(0)?,
                title: r.get(1)?,
                completed: r.get::<_, i64>(2)? != 0,
                created_at: r.get(3)?,
                due_at: r.get(4)?,
                priority: r.get(5)?,
                tags: r.get(6)?,
                sort_order: r.get(7)?,
            })
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    pub fn add(
        conn: &Connection,
        title: &str,
        due_at: Option<&str>,
        priority: Option<i64>,
        tags: Option<&str>,
    ) -> DbResult<Task> {
        let id = Uuid::new_v4().to_string();
        let created_at = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        // P3-05：文本字段统一截断（与 trunc_field 的 C-05 口径一致）。
        let title = trunc_field(title, TITLE_MAX_CHARS);
        let tags = clamp_tags(tags.unwrap_or("[]"));
        // R2-07：`due_at` 与 deadlines 同口径归一（UTC-Z 毫秒）。v6 迁移把
        // 全表时间戳收敛到单一格式并明文声明「新行不得再引入 `+08:00`/秒精度
        // 变体」，但 add/update 一直原样落库——写路径放开的不变式等于没有。
        // 不可解析的输入仍原样放行（与 normalize_ts/deadlines 同口径）。
        let due_at = due_at.map(crate::db::normalize_ts);
        // P1：新任务排到手动排序末尾——此前硬编码 0，用户做过一次 reorder 后
        // 每次新增都插队首。取当前最大序号 +1；从未排序时得到 0，语义不变。
        let sort_order = next_sort_order(conn)?;
        // P3：priority 与 sort_order 同口径收敛（IPC 直穿任意 i64）。
        let priority = clamp_priority(priority.unwrap_or(0));
        conn.execute(
            "INSERT INTO tasks (id, title, completed, created_at, due_at, priority, tags, sort_order) VALUES (?1, ?2, 0, ?3, ?4, ?5, ?6, ?7)",
            params![
                id,
                title,
                created_at,
                due_at.as_deref().unwrap_or(""),
                priority,
                tags,
                sort_order
            ],
        )?;
        Ok(Task {
            id,
            title,
            completed: false,
            created_at,
            due_at: due_at.unwrap_or_default(),
            priority,
            tags,
            sort_order,
        })
    }

    pub fn toggle(conn: &Connection, id: &str) -> DbResult<Option<Task>> {
        conn.execute(
            "UPDATE tasks SET completed = 1 - completed WHERE id = ?1",
            params![id],
        )?;
        Self::get(conn, id)
    }

    pub fn get(conn: &Connection, id: &str) -> DbResult<Option<Task>> {
        let mut stmt = conn.prepare(
            "SELECT id, title, completed, created_at, due_at, priority, tags, sort_order FROM tasks WHERE id = ?1",
        )?;
        let mut rows = stmt.query_map(params![id], |r| {
            Ok(Task {
                id: r.get(0)?,
                title: r.get(1)?,
                completed: r.get::<_, i64>(2)? != 0,
                created_at: r.get(3)?,
                due_at: r.get(4)?,
                priority: r.get(5)?,
                tags: r.get(6)?,
                sort_order: r.get(7)?,
            })
        })?;
        Ok(rows.next().transpose()?)
    }

    /// W-044 行内编辑 / W-045 拖拽排序：按 id 更新可编辑字段。
    pub fn update(
        conn: &Connection,
        id: &str,
        title: Option<&str>,
        due_at: Option<&str>,
        priority: Option<i64>,
        tags: Option<&str>,
        sort_order: Option<i64>,
    ) -> DbResult<Option<Task>> {
        // 收敛 `sort_order`（P0-2）：外部（IPC / 拖拽排序）可给任意 i64。
        let sort_order = sort_order.map(clamp_sort_order);
        // P3：priority 同款收敛，堵住 update 这条绕过 0..3 区间的入口。
        let priority = priority.map(clamp_priority);
        // P3-05：与 add 同口径截断，避免 update 成为绕过上限的入口。
        let title = title.map(|t| trunc_field(t, TITLE_MAX_CHARS));
        let tags = tags.map(clamp_tags);
        // R2-07：与 add / DeadlineRepo::update 同口径归一 due_at（v6 不变式）。
        let due_at = due_at.map(crate::db::normalize_ts);
        conn.execute(
            "UPDATE tasks SET
                title = COALESCE(?2, title),
                due_at = COALESCE(?3, due_at),
                priority = COALESCE(?4, priority),
                tags = COALESCE(?5, tags),
                sort_order = COALESCE(?6, sort_order)
             WHERE id = ?1",
            params![id, title, due_at.as_deref(), priority, tags, sort_order],
        )?;
        Self::get(conn, id)
    }

    pub fn delete(conn: &Connection, id: &str) -> DbResult<()> {
        // RD-09：`task_external_refs` 没有任何外键级联，任务删除必须顺手清掉
        // 它的正向映射。少了这一步，旧映射永久占着
        // `UNIQUE(source, external_id)`，同一 external_id 的合法新映射会被
        // `todoist_write::put_ref` 判为「已被别的本地行占用」而**静默丢弃**
        // （只计一次 dropped_total，用户看不到任何提示）。
        //
        // 但删除回传（item_delete）恰恰要靠这张表反查外部 id，而前端是
        // 「先落库删除、再投 delete op」（app-store.ts `removeTaskRow`：
        // `await sqliteRepo.deleteTask(id)` 之后才 `maybeQueueDelete`）。
        // 映射在反查之前消失 = 远端删除被静默跳过，正是本项要消灭的发散。
        // 故先把外部 id 抄进短期备忘（[`take_recent_deleted_ref`] 兜底反查），
        // 再清表。
        let remembered = external_refs_of(conn, id)?;
        // P2-7：两条 DELETE 必须同一事务。此前各自 autocommit，第二步失败时
        // 映射已丢、任务还在（重试也不会恢复映射）；注释却声称两步都回滚。
        let tx = conn.unchecked_transaction()?;
        tx.execute(
            "DELETE FROM task_external_refs WHERE local_id = ?1",
            params![id],
        )?;
        for ext in &remembered {
            remember_deleted_ref(id, ext);
        }
        tx.execute("DELETE FROM tasks WHERE id = ?1", params![id])?;
        tx.commit()?;
        Ok(())
    }

    /// 镜像 upsert（docs/specs/todoist-mirror.md §4）：INSERT … ON CONFLICT(id)
    /// DO UPDATE。与 add/update 的分工——add 生成随机 id，update 按 patch 逐字段
    /// COALESCE；upsert 面向「外部源整表对账」：id 由调用方给定（镜像稳定键），
    /// 一次 IPC 完成插入或覆写。
    ///
    /// 两个冲突侧刻意不动的列：
    ///  - `created_at`：保留首次入镜时刻（覆写会让镜像行的创建时间每轮跳变）；
    ///  - `sort_order`：保留本地手动排序——用户在 Vela 里拖过镜像行后，下一轮
    ///    poll 不应把它拍回队列末尾。
    ///
    /// 插入侧 sort_order 取当前最大 +1（与 add 同语义：新任务不插队）。
    pub fn upsert(
        conn: &Connection,
        id: &str,
        title: &str,
        completed: bool,
        due_at: &str,
        priority: i64,
        tags: &str,
    ) -> DbResult<()> {
        let sort_order = next_sort_order(conn)?;
        let created_at = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        // P3-05：远端镜像行同样截断（Todoist 标题最长 1024，仍以本地口径为准）。
        let title = trunc_field(title, TITLE_MAX_CHARS);
        let tags = clamp_tags(tags);
        conn.execute(
            "INSERT INTO tasks (id, title, completed, created_at, due_at, priority, tags, sort_order)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(id) DO UPDATE SET
                title = excluded.title,
                completed = excluded.completed,
                due_at = excluded.due_at,
                priority = excluded.priority,
                tags = excluded.tags",
            params![
                id,
                title,
                completed as i64,
                created_at,
                due_at,
                priority,
                tags,
                sort_order
            ],
        )?;
        Ok(())
    }
}

/// Deadline repository.
pub struct DeadlineRepo;

impl DeadlineRepo {
    pub fn list(conn: &Connection) -> DbResult<Vec<Deadline>> {
        let mut stmt = conn.prepare(
            "SELECT id, title, due_at, notified, completed, notified_tiers, repeat FROM deadlines ORDER BY due_at",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(Deadline {
                id: r.get(0)?,
                title: r.get(1)?,
                due_at: r.get(2)?,
                notified: r.get::<_, i64>(3)? != 0,
                completed: r.get::<_, i64>(4)? != 0,
                notified_tiers: r.get(5)?,
                repeat: r.get(6)?,
            })
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    pub fn add(
        conn: &Connection,
        title: &str,
        due_at: &str,
        repeat: Option<&str>,
    ) -> DbResult<Deadline> {
        let id = Uuid::new_v4().to_string();
        // P3-05：title/repeat 入库截断（repeat 是短枚举，界内无损）。
        let title = trunc_field(title, TITLE_MAX_CHARS);
        let repeat = trunc_field(repeat.unwrap_or("none"), REPEAT_MAX_CHARS);
        let due_at = crate::db::normalize_ts(due_at);
        conn.execute(
            "INSERT INTO deadlines (id, title, due_at, notified, completed, notified_tiers, repeat) VALUES (?1, ?2, ?3, 0, 0, '[]', ?4)",
            params![id, title, due_at, repeat],
        )?;
        Ok(Deadline {
            id,
            title,
            due_at,
            notified: false,
            completed: false,
            notified_tiers: "[]".to_string(),
            repeat,
        })
    }

    pub fn mark_notified(conn: &Connection, id: &str) -> DbResult<()> {
        conn.execute(
            "UPDATE deadlines SET notified = 1 WHERE id = ?1",
            params![id],
        )?;
        Ok(())
    }

    /// W-046 多档提醒：整体覆写已发送档位集合（JSON 数组字符串）。
    pub fn set_notified_tiers(conn: &Connection, id: &str, tiers: &str) -> DbResult<()> {
        // P3-01：这里是唯一的写入收口——IPC（`set_deadline_notified_tiers` 直穿
        // 任意长度数组）与导入（`normalize_json_array_column` 只验语法）都经过
        // 它，超界必须回落 `[]`。
        let tiers = clamp_notified_tiers(tiers);
        conn.execute(
            "UPDATE deadlines SET notified_tiers = ?2 WHERE id = ?1",
            params![id, tiers],
        )?;
        Ok(())
    }

    /// Toggle the completed flag and return the updated row (None if missing).
    pub fn toggle(conn: &Connection, id: &str) -> DbResult<Option<Deadline>> {
        conn.execute(
            "UPDATE deadlines SET completed = 1 - completed WHERE id = ?1",
            params![id],
        )?;
        Self::get(conn, id)
    }

    pub fn get(conn: &Connection, id: &str) -> DbResult<Option<Deadline>> {
        let mut stmt = conn.prepare(
            "SELECT id, title, due_at, notified, completed, notified_tiers, repeat FROM deadlines WHERE id = ?1",
        )?;
        let mut rows = stmt.query_map(params![id], |r| {
            Ok(Deadline {
                id: r.get(0)?,
                title: r.get(1)?,
                due_at: r.get(2)?,
                notified: r.get::<_, i64>(3)? != 0,
                completed: r.get::<_, i64>(4)? != 0,
                notified_tiers: r.get(5)?,
                repeat: r.get(6)?,
            })
        })?;
        Ok(rows.next().transpose()?)
    }

    /// W-044 行内编辑 / W-049 周期滚动：更新标题/截止/重复规则；reset_tiers
    /// 为 true 时同时清空已提醒档位（周期滚动后重新提醒）。
    pub fn update(
        conn: &Connection,
        id: &str,
        title: Option<&str>,
        due_at: Option<&str>,
        repeat: Option<&str>,
        reset_tiers: bool,
    ) -> DbResult<Option<Deadline>> {
        // 两步 UPDATE 必须原子：第二条失败（磁盘满/约束）时若不回滚，会留下
        // "提醒档位已清空但字段未更新"的中间态，用户丢失提醒且无感知。
        let tx = conn.unchecked_transaction()?;
        if reset_tiers {
            tx.execute(
                "UPDATE deadlines SET notified_tiers = '[]' WHERE id = ?1",
                params![id],
            )?;
        }
        let due_at = due_at.map(crate::db::normalize_ts);
        // P3-05：与 add 同口径。
        let title = title.map(|t| trunc_field(t, TITLE_MAX_CHARS));
        let repeat = repeat.map(|r| trunc_field(r, REPEAT_MAX_CHARS));
        tx.execute(
            "UPDATE deadlines SET
                title = COALESCE(?2, title),
                due_at = COALESCE(?3, due_at),
                repeat = COALESCE(?4, repeat)
             WHERE id = ?1",
            params![id, title, due_at, repeat],
        )?;
        tx.commit()?;
        Self::get(conn, id)
    }

    pub fn delete(conn: &Connection, id: &str) -> DbResult<()> {
        conn.execute("DELETE FROM deadlines WHERE id = ?1", params![id])?;
        Ok(())
    }
}

/// Session repository.
pub struct SessionRepo;

/// G12：会话保留上限（条数）。add 后按 started_at 保留最新 N 条，更旧的删除。
/// 统计面板以「累计/全量」为承诺（累计时长、年度热图、连胜均出自本表聚合），
/// 上限必须大到实际使用年限内不可见：20000 条 ≈ 日均 8 轮用 7 年。此前
/// 2000 条在两三年高强度使用后就会让最早的日期从「累计」里静默消失。
/// 与 NotificationRepo 的 cap 裁剪同款语义（见其 cleanup）。
pub const SESSION_RETAIN_CAP: i64 = 20000;

/// R2-10：整表替换式导入的单表行数上限。
///
/// 本应用自身导出的备份远达不到该量级（sessions 保留上限 20000），超出几乎
/// 只能是坏文件/被工具拼接的载荷。原样插入会在单事务里长时间占写锁并撑爆
/// WAL，因此在**删表之前**就拒绝。
pub const IMPORT_MAX_ROWS_PER_TABLE: usize = 200_000;

/// N-2(P3)：planned_seconds 入库上界（366 天的秒数）——备份导入无范围校验，
/// 极端值（i64::MAX）进库会让统计聚合的乘法（× 时长毫秒）逼近 i64 上限；
/// 三处写入口径统一钳制，正产数据（≤ 数小时）远低于界。
pub const PLANNED_SECONDS_MAX: i64 = 366 * 24 * 3600;

impl SessionRepo {
    pub fn add(conn: &Connection, session: &PomodoroSession) -> DbResult<()> {
        // P3-2（第三轮审查修复）：同 InterruptionRepo::add——add 侧也统一
        // normalize_ts（merge/import 已是此口径）。保留策略 ORDER BY started_at
        // 依赖字符串序 == 时间序，这只在单格式列上成立；旧格式行混入会让 cap
        // 裁剪误删新行 / 误留旧行。
        // ZR-3：INSERT OR IGNORE——崩溃窗口补写（hydrate 对账）是所有窗口并发
        // 执行的，同 id 竞态插入时落败方此前吃 UNIQUE 约束错误并弹用户可见
        // toast；主键冲突即「同一记录已在库」，静默幂等胜者已达成语义。正产
        // 路径的重复防护在前端 tryMarkOnce，不受影响。
        conn.execute(
            "INSERT OR IGNORE INTO pomodoro_sessions (id, session_type, mode, started_at, ended_at, planned_seconds, completed, task_id, event_label) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
            params![
                session.id,
                trunc_field(&session.session_type, 64),
                trunc_field(&session.mode, 64),
                crate::db::normalize_ts(&session.started_at),
                crate::db::normalize_ts(&session.ended_at),
                session.planned_seconds.clamp(0, PLANNED_SECONDS_MAX),
                if session.completed { 1 } else { 0 },
                session.task_id.as_deref().map(|t| trunc_field(t, 256)),
                session.event_label.as_deref().map(|t| trunc_field(t, 256)),
            ],
        )?;
        // G12 保留策略：子查询倒序取最新 N 条，删除不在其中的行。C-01：先走
        // 索引计数，低于 cap 直接跳过——此前每次写都付 O(cap) 的子查询物化
        // + NOT IN 反连接，cap 扩到 20000 后写放大随上限线性放大（表远小于
        // cap 时该 DELETE 纯属空转）。
        let count: i64 =
            conn.query_row("SELECT COUNT(*) FROM pomodoro_sessions", [], |r| r.get(0))?;
        if count > SESSION_RETAIN_CAP {
            conn.execute(
                "DELETE FROM pomodoro_sessions WHERE id NOT IN (SELECT id FROM pomodoro_sessions ORDER BY started_at DESC LIMIT ?1)",
                params![SESSION_RETAIN_CAP],
            )?;
        }
        Ok(())
    }

    /// F-5（备份导入批量合并）：incoming 与库中现存行按 id 做并集——id 冲突时
    /// **库中现存行胜**（与前端逐条导入路径「已存在即跳过」的语义一致），incoming
    /// 独有的行插入。单事务完成「快照 + 补插 + cap 裁剪」三步：
    ///  - 此前前端「先 list_sessions 快照、再逐条 add_session」是 N+1 次串行 IPC
    ///    往返（500 条备份 = 500 次），且快照与插入之间存在跨窗口竞态——两步之间
    ///    其他窗口新写的同 id 行会让 INSERT 撞 UNIQUE 约束炸掉整次导入；
    ///  - 与 BackupRepo::import_core_merge 的 sessions 分支同语义，但只动
    ///    sessions 一张表：导入路径对 tasks/deadlines 走整表替换语义
    ///    （import_core_data_keep_sessions），不能整体套用 merge 命令。
    ///
    /// 时间戳经 normalize_ts 归一（与导入路径其余表同口径）；G12 cap 裁剪整批
    /// 只做一次（逐条 add 的最终态等价：最后一趟裁剪覆盖全部新行）。
    /// 返回实际插入的行数（幂等重放 = 0）。
    pub fn merge(conn: &mut Connection, incoming: &[PomodoroSession]) -> DbResult<usize> {
        let tx = conn.transaction()?;
        let mut existing: std::collections::HashSet<String> = {
            let mut stmt = tx.prepare("SELECT id FROM pomodoro_sessions")?;
            let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
            rows.collect::<Result<std::collections::HashSet<_>, _>>()?
        };
        let mut inserted = 0usize;
        {
            let mut stmt = tx.prepare(
                "INSERT INTO pomodoro_sessions (id, session_type, mode, started_at, ended_at, planned_seconds, completed, task_id, event_label) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
            )?;
            for s in incoming {
                if existing.contains(&s.id) {
                    continue;
                }
                stmt.execute(params![
                    s.id,
                    trunc_field(&s.session_type, 64),
                    trunc_field(&s.mode, 64),
                    crate::db::normalize_ts(&s.started_at),
                    crate::db::normalize_ts(&s.ended_at),
                    s.planned_seconds.clamp(0, PLANNED_SECONDS_MAX),
                    if s.completed { 1 } else { 0 },
                    s.task_id.as_deref().map(|t| trunc_field(t, 256)),
                    s.event_label.as_deref().map(|t| trunc_field(t, 256)),
                ])?;
                // 第十一轮审查 Q-11：插入后回填判重集——载荷内部也可能同 id
                // 双行（损坏文件），此前第二条会撞 PRIMARY KEY 让**整次事务
                // 回滚**，用户无法从该备份恢复。InterruptionRepo::merge 早已
                // 就同一问题加固（见其 `existing_ids.insert`），本路径漏修。
                existing.insert(s.id.clone());
                inserted += 1;
            }
        }
        // G12 保留策略：与 add 同款裁剪（导入是显式用户意图，只在批量合并的
        // 收尾裁一次，不在逐行间丢数据）；C-01 计数门同 add。
        let count: i64 =
            tx.query_row("SELECT COUNT(*) FROM pomodoro_sessions", [], |r| r.get(0))?;
        if count > SESSION_RETAIN_CAP {
            tx.execute(
                "DELETE FROM pomodoro_sessions WHERE id NOT IN (SELECT id FROM pomodoro_sessions ORDER BY started_at DESC LIMIT ?1)",
                params![SESSION_RETAIN_CAP],
            )?;
        }
        tx.commit()?;
        Ok(inserted)
    }

    pub fn list(conn: &Connection) -> DbResult<Vec<PomodoroSession>> {
        Self::list_limited(conn, None)
    }

    /// R5（审计）+ 修复：带上限的会话读取。`limit = Some(n)` 时把 LIMIT
    /// 下推进 SQL（子查询倒序取最近 n 条再正序输出），防止多年积累后每次
    /// 统计页轮询仍做 O(全表) 物化；`None` 保持旧行为（现有调用方全部依赖
    /// 全量口径）。
    pub fn list_limited(conn: &Connection, limit: Option<i64>) -> DbResult<Vec<PomodoroSession>> {
        // SQLite 中 LIMIT 为负数时表示无限制，因此统一走子查询路径。
        let sql = "SELECT id, session_type, mode, started_at, ended_at, planned_seconds, completed, task_id, event_label FROM (SELECT id, session_type, mode, started_at, ended_at, planned_seconds, completed, task_id, event_label FROM pomodoro_sessions ORDER BY started_at DESC LIMIT ?1) ORDER BY started_at";
        let mut stmt = conn.prepare(sql)?;
        let rows = stmt.query_map(params![limit.unwrap_or(-1)], Self::row_to_session)?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    fn row_to_session(r: &rusqlite::Row<'_>) -> rusqlite::Result<PomodoroSession> {
        Ok(PomodoroSession {
            id: r.get(0)?,
            session_type: r.get(1)?,
            mode: r.get(2)?,
            started_at: r.get(3)?,
            ended_at: r.get(4)?,
            planned_seconds: r.get(5)?,
            completed: r.get::<_, i64>(6)? != 0,
            task_id: r.get(7)?,
            event_label: r.get(8)?,
        })
    }

    //
    pub fn aggregate(conn: &Connection, virtual_midnight_hour: i64) -> DbResult<FocusAggregate> {
        let rows = Self::load_focus_rows(conn)?;
        let mut daily: BTreeMap<String, (i64, i64)> = BTreeMap::new();
        for (start, end, planned, completed) in rows {
            let boundaries = midnight_boundaries(&start, &end, virtual_midnight_hour);
            let pieces = split_proportional(&start, &end, planned, &boundaries);
            if pieces.is_empty() {
                // 旧版本兼容：零时长行（started_at == ended_at）在旧 SQL 口径下
                // 秒数/轮数整天计入 ended_at 所在日——原样保留其计数。
                let entry = daily
                    .entry(virtual_day_key(end, virtual_midnight_hour))
                    .or_insert((0, 0));
                entry.0 += planned.max(0);
                if completed {
                    entry.1 += 1;
                }
                continue;
            }
            for (i, piece) in pieces.iter().enumerate() {
                let (piece_start, _piece_end, seconds, _last) = piece;
                let entry = daily
                    .entry(virtual_day_key(*piece_start, virtual_midnight_hour))
                    .or_insert((0, 0));
                entry.0 += *seconds;
                // 轮数只记一次：落在首片（段起始时刻所属虚拟日）——与前端
                // countFocusToday/goalStreakDays 等「按起始虚拟日归组轮数」的
                // 口径一致；此前记在末片会让跨午夜完成段在两个面板分属两天。
                if i == 0 && completed {
                    entry.1 += 1;
                }
            }
        }
        let daily = daily
            .into_iter()
            .map(|(date, (seconds, count))| DailyFocusStat {
                date,
                focus_seconds: seconds,
                focus_count: count,
            })
            .collect();
        Ok(FocusAggregate { daily })
    }

    //
    pub fn hourly_distribution(conn: &Connection) -> DbResult<Vec<HourlyFocusStat>> {
        let rows = Self::load_focus_rows(conn)?;
        let mut buckets: Vec<(i64, i64)> = vec![(0, 0); 24];
        for (start, end, planned, _completed) in rows {
            let boundaries = hour_boundaries(&start, &end);
            let pieces = split_proportional(&start, &end, planned, &boundaries);
            if pieces.is_empty() {
                // 旧版本兼容：零时长行整段记入 ended_at 的小时（计次口径与
                // 正常行一致——计数=在该小时结束过的段数，不分 completed）。
                buckets[end.hour() as usize].0 += planned.max(0);
                buckets[end.hour() as usize].1 += 1;
                continue;
            }
            for (piece_start, _piece_end, seconds, _last) in pieces {
                buckets[piece_start.hour() as usize].0 += seconds;
            }
            buckets[end.hour() as usize].1 += 1;
        }
        Ok(buckets
            .into_iter()
            .enumerate()
            .map(|(hour, (focus_seconds, focus_count))| HourlyFocusStat {
                hour: hour as i64,
                focus_seconds,
                focus_count,
            })
            .collect())
    }

    /// P1（任务用时归集 SQL 全量化）：按专注事件（待办 / 自定义事件）聚合
    /// **已完成**专注段的秒数与段数，供统计面板的「专注时长分布」饼图突破
    /// 前端 SESSIONS_CAP=500 的内存截断。C-03：分组键与前端口径一致——
    /// taskId 优先（同一 task 的不同 label 归并为一组），否则 `label:事件名`，
    /// 都没有则「未关联」一组；C-04/ZR-5：`LIKE '____-__-__T%'` 形态过滤——
    /// 此前的 `<> ''` 只堵空串，normalize_ts 对不可解析输入原样放行，任意
    /// 非空垃圾串仍会计入饼图却被 load_focus_rows 的 RFC3339 解析跳过（两
    /// 面板对不上）；LIKE 与两侧解析可行的形态对齐并顺带覆盖空串。
    /// ZR-6（备案）：`'label:'` 前缀编码对 task_id 值域有隐式假设——task_id
    /// 以 `label:` 开头的构造行会被解码为 event_label 归并。现网 task_id 恒
    /// 为 UUID（前端 crypto.randomUUID）不以 `label:` 开头，前端内存路径
    /// （analytics.ts 同款前缀键）两侧口径一致，不可触发；双列分组留待
    /// 写入口重构时顺手。
    /// 跨午夜不需要切分：任务归属与日界无关，整段计入。
    pub fn task_breakdown(conn: &Connection) -> DbResult<Vec<TaskFocusStat>> {
        let mut stmt = conn.prepare(
            "SELECT
               CASE
                 WHEN task_id IS NOT NULL AND task_id <> '' THEN task_id
                 WHEN event_label IS NOT NULL AND event_label <> '' THEN 'label:' || event_label
                 ELSE ''
               END AS grp,
               SUM(planned_seconds), COUNT(*)
             FROM pomodoro_sessions
             WHERE session_type = 'focus' AND completed = 1 AND ended_at LIKE '____-__-__T%'
             GROUP BY grp",
        )?;
        let rows = stmt.query_map([], |r| {
            let grp: String = r.get(0)?;
            let (task_id, event_label) = if grp.is_empty() {
                (None, None)
            } else if let Some(label) = grp.strip_prefix("label:") {
                (None, Some(label.to_string()))
            } else {
                (Some(grp), None)
            };
            Ok(TaskFocusStat {
                task_id,
                event_label,
                focus_seconds: r.get(1)?,
                sessions: r.get(2)?,
            })
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    /// 聚合共用的行加载：专注段 + 有效起止时间（时间解析与切分在内存做，
    /// SQL 侧保持纯扫描——strftime 只能整天归属，无法做边界切分）。
    fn load_focus_rows(conn: &Connection) -> DbResult<Vec<FocusRow>> {
        let mut stmt = conn.prepare(
            "SELECT started_at, ended_at, planned_seconds, completed
             FROM pomodoro_sessions
             WHERE session_type = 'focus'
               AND ended_at IS NOT NULL",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, i64>(3)? != 0,
            ))
        })?;
        let mut out = Vec::new();
        for row in rows {
            let (started_at, ended_at, planned, completed) = row?;
            let Ok(start) = DateTime::parse_from_rfc3339(&started_at) else {
                continue;
            };
            let Ok(end) = DateTime::parse_from_rfc3339(&ended_at) else {
                continue;
            };
            let (start, end) = (start.with_timezone(&Local), end.with_timezone(&Local));
            // 只丢弃时间倒行的脏数据；零时长 / 零秒数是旧版本写入的历史形态，
            // 由调用方的兼容分支按旧 SQL 口径计入（保留轮数、零秒数）。
            if end < start || planned < 0 {
                continue;
            }
            out.push((start, end, planned, completed));
        }
        Ok(out)
    }
}

/**/
type FocusRow = (DateTime<Local>, DateTime<Local>, i64, bool);

/// 「虚拟日」的 YYYY-MM-DD 键：时刻减去 H 小时后取本地日期
/// （H=2 时，凌晨 01:30 属于「昨天」——虚拟日从 02:00 起算）。
fn virtual_day_key<Tz: TimeZone>(t: DateTime<Tz>, hour: i64) -> String {
    let shifted = t - Duration::hours(hour);
    format!(
        "{:04}-{:02}-{:02}",
        shifted.year(),
        shifted.month(),
        shifted.day()
    )
}

/// 收集 (start, end) 开区间内的全部「虚拟午夜」边界（本地 H:00，逐日推进）。
/// DST 歧义时刻（from_local_datetime 返回两解/无解）跳过该日边界。
fn midnight_boundaries<Tz: TimeZone + Clone>(
    start: &DateTime<Tz>,
    end: &DateTime<Tz>,
    hour: i64,
) -> Vec<DateTime<Tz>> {
    let tz = start.timezone();
    let mut out = Vec::new();
    let mut day = start.date_naive();
    let last_day = end.date_naive();
    loop {
        if let Some(b) = tz
            .with_ymd_and_hms(
                day.year(),
                day.month(),
                day.day(),
                hour.clamp(0, 23) as u32,
                0,
                0,
            )
            .single()
        {
            if b > *start && b < *end {
                out.push(b);
            }
        }
        if day >= last_day {
            break;
        }
        day += Duration::days(1);
        if out.len() > 400 {
            break; // 异常超长会话的防御上限（≈13 个月）
        }
    }
    out
}

/// 收集 (start, end) 开区间内的全部整点边界。
fn hour_boundaries<Tz: TimeZone>(start: &DateTime<Tz>, end: &DateTime<Tz>) -> Vec<DateTime<Tz>> {
    let mut out = Vec::new();
    let mut cursor = start
        .with_minute(0)
        .unwrap_or_else(|| start.clone())
        .with_second(0)
        .unwrap_or_else(|| start.clone())
        .with_nanosecond(0)
        .unwrap_or_else(|| start.clone());
    cursor += Duration::hours(1);
    while cursor < *end {
        out.push(cursor.clone());
        cursor += Duration::hours(1);
        // 第十一轮审查 Q-12：与 midnight_boundaries 同款防御上限。load_focus_rows
        // 只丢弃 `end < start`，不校验跨度；一个 `2020-01-01 → 2026-01-01` 的畸形行
        // 会生成 ~5.2 万个 DateTime 克隆，split_proportional 再等量产出分片，
        // 统计面板每次轮询重复付出（数十 MB 量级的内存/CPU 尖峰）。
        if out.len() > 400 {
            break; // ≈16 天跨度，远超任何真实番茄钟会话
        }
    }
    out
}

/// 按有序边界把 [start, end) 切成若干片，秒数按墙钟时长占比分摊
/// （末片吸收取整余量，保证 Σseconds == total）。返回 (片起, 片止, 秒, 是否末片)。
fn split_proportional<Tz: TimeZone>(
    start: &DateTime<Tz>,
    end: &DateTime<Tz>,
    total: i64,
    boundaries: &[DateTime<Tz>],
) -> Vec<(DateTime<Tz>, DateTime<Tz>, i64, bool)> {
    let total_ms = (end.clone() - start.clone()).num_milliseconds();
    if total_ms <= 0 || total <= 0 {
        return Vec::new();
    }
    let mut out = Vec::with_capacity(boundaries.len() + 1);
    let mut prev = start.clone();
    let mut allocated: i64 = 0;
    for b in boundaries.iter() {
        if *b <= prev || *b >= *end {
            continue;
        }
        /* N-2(P3)：中间积走 i128——total（planned_seconds）随备份导入入库、
        无上界校验，i64 乘法在极端值下 debug 直接 panic / release 回绕出
        垃圾统计；除回后的商有界，i64 as 收回安全。 */
        let secs = ((total as i128) * ((b.clone() - prev.clone()).num_milliseconds() as i128)
            / (total_ms as i128)) as i64;
        allocated = allocated.saturating_add(secs);
        out.push((prev.clone(), b.clone(), secs, false));
        prev = b.clone();
    }
    out.push((
        prev,
        end.clone(),
        total.saturating_sub(allocated).max(0),
        true,
    ));
    out
}

/// Interruption repository (aborted pomodoro focus segments).
pub struct InterruptionRepo;

impl InterruptionRepo {
    /// 中断记录保留上限：低频但无限增长（每次中断/暂停都会落一行），且随
    /// 备份导出/导入整表搬运会放大膨胀——与 sessions 的 G12 保留同款裁剪。
    /// 月度打断统计以此为「全量」数据源，上限与 sessions 同步放大。
    pub const RETENTION_CAP: i64 = 10000;

    pub fn add(conn: &Connection, i: &PomodoroInterruption) -> DbResult<()> {
        // P3-2（第三轮审查修复）：落库前统一过 normalize_ts——与 merge/import 的
        // (started_at, ended_at, reason) 归一复合键同口径。此前 add 原样落库，
        // 异构格式（旧版 +08:00 偏移 / 秒级精度）的历史行在备份合并时与归一后
        // 的 incoming 键不相等，同一段中断被当作「独有行」重复插行。
        // C-05：elapsed_seconds 钳制与 reason/mode 截断——对位 N-2 只修了
        // sessions.planned_seconds，此处载荷此前零校验（i64::MAX / MB 级 reason
        // 可直接入库，拖累 monthly_breakdown 的全表扫）。
        // ZR-3：INSERT OR IGNORE——会话侧 add 同款（多窗并发崩溃补写的 UNIQUE
        // 竞态幂等化）。
        conn.execute(
            "INSERT OR IGNORE INTO pomodoro_interruptions (id, started_at, ended_at, reason, mode, elapsed_seconds) VALUES (?1,?2,?3,?4,?5,?6)",
            params![
                i.id,
                crate::db::normalize_ts(&i.started_at),
                crate::db::normalize_ts(&i.ended_at),
                trunc_field(&i.reason, 64),
                trunc_field(&i.mode, 64),
                i.elapsed_seconds.clamp(0, PLANNED_SECONDS_MAX),
            ],
        )?;
        // 写入路径顺手打扫（与 NotificationRepo 同策略）：保留最新 N 条。
        // C-01：索引计数门——低于 cap 跳过 O(cap) 的子查询物化 + NOT IN 反连接
        // （ORDER BY started_at 依赖 v11 索引，见 db.rs）。
        let count: i64 =
            conn.query_row("SELECT COUNT(*) FROM pomodoro_interruptions", [], |r| {
                r.get(0)
            })?;
        if count > Self::RETENTION_CAP {
            conn.execute(
                "DELETE FROM pomodoro_interruptions WHERE id NOT IN (
                    SELECT id FROM pomodoro_interruptions ORDER BY started_at DESC, rowid DESC LIMIT ?1
                )",
                params![Self::RETENTION_CAP],
            )?;
        }
        Ok(())
    }

    pub fn list(conn: &Connection) -> DbResult<Vec<PomodoroInterruption>> {
        Self::list_limited(conn, None)
    }

    /// F-4（limit 下推，对位 SessionRepo::list_limited）：`limit = Some(n)` 时
    /// LIMIT 下推进 SQL（子查询倒序取最近 n 条再正序输出），供水合只拉
    /// INTERRUPTIONS_CAP 条而非整表（retention 扩到 10000 后，整表拉回再
    /// 丢弃 97% 的 IPC 成本随上限线性放大）；`None` 保持全量旧行为。
    pub fn list_limited(
        conn: &Connection,
        limit: Option<i64>,
    ) -> DbResult<Vec<PomodoroInterruption>> {
        // SQLite 中 LIMIT 为负数时表示无限制，因此统一走子查询路径。
        let sql = "SELECT id, started_at, ended_at, reason, mode, elapsed_seconds FROM (
                     SELECT id, started_at, ended_at, reason, mode, elapsed_seconds
                     FROM pomodoro_interruptions ORDER BY started_at DESC, rowid DESC LIMIT ?1
                   ) ORDER BY started_at";
        let mut stmt = conn.prepare(sql)?;
        let rows = stmt.query_map(params![limit.unwrap_or(-1)], |r| {
            Ok(PomodoroInterruption {
                id: r.get(0)?,
                started_at: r.get(1)?,
                ended_at: r.get(2)?,
                reason: r.get(3)?,
                mode: r.get(4)?,
                elapsed_seconds: r.get(5)?,
            })
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    /// N-15(P3)（备份导入批量合并，F-5 的 interruptions 对位）：incoming 与库中
    /// 现存行按 (started_at, ended_at, reason) 复合键做并集——键冲突时库中现存
    /// 行胜，incoming 独有行插入。中断的 id 是各窗口独立生成的随机 UUID（同一段
    /// 中断经备份导入会重新生成 id），id 不具合并语义；复合键沿用 M6 前前端
    /// 中断增量包的去重键口径（该通道已随 `state:focus` 删除）。单事务完成「快照 + 补插 +
    /// cap 裁剪」，把此前前端「list_interruptions 快照 + 逐条 add_interruption」
    /// 的 N+1 次串行 IPC 与两步间的跨窗口竞态一并收口。返回实际插入行数。
    pub fn merge(conn: &mut Connection, incoming: &[PomodoroInterruption]) -> DbResult<usize> {
        let tx = conn.transaction()?;
        let mut existing: std::collections::HashSet<(String, String, String)> = {
            let mut stmt =
                tx.prepare("SELECT started_at, ended_at, reason FROM pomodoro_interruptions")?;
            let rows = stmt.query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })?;
            rows.collect::<Result<std::collections::HashSet<_>, _>>()?
        };
        // RUST-2：id 是主键——「同 id、复合键不同」的手工拼接/损坏载荷会让
        // INSERT 撞 PRIMARY KEY、整批导入失败（fail-closed 无损坏，但整事务
        // 回滚打断导入链）。库中已有该 id 即跳过（库中行胜，与 G1 并集语义
        // 一致），与复合键判重双闸并行。
        let mut existing_ids: std::collections::HashSet<String> = {
            let mut stmt = tx.prepare("SELECT id FROM pomodoro_interruptions")?;
            let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
            rows.collect::<Result<std::collections::HashSet<_>, _>>()?
        };
        let mut inserted = 0usize;
        {
            let mut stmt = tx.prepare(
                "INSERT INTO pomodoro_interruptions (id, started_at, ended_at, reason, mode, elapsed_seconds) VALUES (?1,?2,?3,?4,?5,?6)",
            )?;
            for i in incoming {
                // ZR-1：reason 截断必须进**判重键**——add 落库的行已被截到 64
                // 字符，>64 的 reason 经 merge 用原文比对会与库中截断行不相等
                // 而重复插行（键与入库值必须同口径）。
                let key = (
                    crate::db::normalize_ts(&i.started_at),
                    crate::db::normalize_ts(&i.ended_at),
                    trunc_field(&i.reason, 64),
                );
                if existing.contains(&key) || existing_ids.contains(&i.id) {
                    continue;
                }
                stmt.execute(params![
                    i.id,
                    key.0,
                    key.1,
                    key.2,
                    trunc_field(&i.mode, 64),
                    i.elapsed_seconds.clamp(0, PLANNED_SECONDS_MAX)
                ])?;
                /* R2-08：**两套**判重集都要回填。此前只 `existing_ids.insert`，
                复合键集合不回填——载荷内「同 (started_at, ended_at, reason)、
                不同 id」的第二条既不撞 id 也不撞（未回填的）键，于是双行入库，
                让 `monthly_breakdown` 的打断统计计数虚高。id 集回填防主键冲突，
                键集回填防语义重复，二者缺一不可。 */
                existing_ids.insert(i.id.clone());
                existing.insert(key);
                inserted += 1;
            }
        }
        // RETENTION_CAP：与 add 同款裁剪（导入是显式用户意图，只在批量合并
        // 的收尾裁一次）；C-01 计数门同 add。
        let count: i64 = tx.query_row("SELECT COUNT(*) FROM pomodoro_interruptions", [], |r| {
            r.get(0)
        })?;
        if count > Self::RETENTION_CAP {
            tx.execute(
                "DELETE FROM pomodoro_interruptions WHERE id NOT IN (
                    SELECT id FROM pomodoro_interruptions ORDER BY started_at DESC, rowid DESC LIMIT ?1
                )",
                params![Self::RETENTION_CAP],
            )?;
        }
        tx.commit()?;
        Ok(inserted)
    }

    /// P1（打断统计 SQL 全量化）：某虚拟日历月内各中断原因的计数。打断是
    /// 瞬时事件（不跨日切分），按**开始时刻**所属虚拟日归月——与会话侧
    /// 「按起始虚拟日归组」的统一规则一致（跨午夜打断不再记入次日）；
    /// 突破前端 300 条内存截断。结果按次数降序、原因升序稳定排序。
    pub fn monthly_breakdown(
        conn: &Connection,
        virtual_midnight_hour: i64,
        year: i32,
        month0: i32,
    ) -> DbResult<Vec<ReasonCount>> {
        let mut stmt = conn.prepare("SELECT started_at, reason FROM pomodoro_interruptions")?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
        let prefix = format!("{:04}-{:02}", year, month0 + 1);
        let mut map: BTreeMap<String, i64> = BTreeMap::new();
        for row in rows {
            let (started_raw, reason) = row?;
            let Ok(started) = DateTime::parse_from_rfc3339(&started_raw) else {
                continue;
            };
            let key = virtual_day_key(started.with_timezone(&Local), virtual_midnight_hour);
            if !key.starts_with(&prefix) {
                continue;
            }
            *map.entry(reason).or_insert(0) += 1;
        }
        let mut out: Vec<ReasonCount> = map
            .into_iter()
            .map(|(reason, count)| ReasonCount { reason, count })
            .collect();
        out.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.reason.cmp(&b.reason)));
        Ok(out)
    }
}
