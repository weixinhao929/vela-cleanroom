//! 共享仓储门面：`crate::repositories` 的兼容入口 + 跨域备份/恢复。
//! 域实现已拆到各上下文模块；这里只做 re-export 与跨表备份。

use rusqlite::{params, Connection};

use crate::db::{DbError, DbResult};
use crate::models::{
    AppData, Deadline, ImportResult, PomodoroInterruption, PomodoroSession, SettingKV, Task,
    TaskExternalRef,
};
use crate::settings_keys;

pub use crate::focus::repository::{
    clamp_priority, clamp_sort_order, DeadlineRepo, InterruptionRepo, SessionRepo, TaskRepo,
    IMPORT_MAX_ROWS_PER_TABLE, PLANNED_SECONDS_MAX, PRIORITY_MAX, PRIORITY_MIN, SESSION_RETAIN_CAP,
    SORT_ORDER_MAX,
};
pub(crate) use crate::focus::repository::{list_external_refs, take_recent_deleted_ref};
#[cfg(test)]
pub(crate) use crate::focus::repository::{
    remember_deleted_ref_at, take_recent_deleted_ref_at, RECENT_DELETED_REFS,
    RECENT_DELETED_REF_CAP, RECENT_DELETED_REF_TTL,
};
pub use crate::notify::repository::{
    NotificationRepo, NOTIFICATION_HISTORY_CAP, NOTIFICATION_RETENTION_DAYS,
};
pub(crate) use crate::prefs::repository::delete_setting_row;
pub use crate::prefs::repository::{
    list_local_storage_mirror, replace_local_storage_mirror, SettingsRepo, LS_MIRROR_PREFIX,
};
#[cfg(test)]
pub(crate) use crate::shared::repository_support::escape_like;
pub(crate) use crate::shared::repository_support::{clamp_notified_tiers, clamp_tags, trunc_field};
pub use crate::shared::repository_support::{
    NOTIFIED_TIERS_MAX_CHARS, NOTIFIED_TIERS_MAX_ITEMS, REPEAT_MAX_CHARS, TAGS_MAX_CHARS,
    TITLE_MAX_CHARS,
};
#[cfg(test)]
pub(crate) use crate::system::repository::count_lines;
pub use crate::system::repository::{
    ClipboardRecordOutcome, ClipboardRepo, NewClipboardEntry, CLIPBOARD_HISTORY_CAP,
    CLIPBOARD_RETENTION_DAYS,
};

/// Full backup/import/export across the three domains.
pub struct BackupRepo;

impl BackupRepo {
    pub fn export_all(conn: &Connection) -> DbResult<AppData> {
        // 审计修复：四个查询此前各自持有独立 WAL 快照，导出期间并发写入会
        // 撕裂出混合态备份。包一层 deferred 读事务，让全部读走同一快照
        // （只读不阻塞写；unchecked_transaction 免 &mut，调用方签名不变）。
        let tx = conn.unchecked_transaction()?;
        // P1（审计修复）：导出与导入的敏感键过滤必须对称。导入侧有
        // `settings_keys` 的可备份类别表，导出侧此前不过滤——DPAPI 加密的
        // 邮箱凭据（email:accounts 等）会随备份落盘并随 30 份滚动备份扩散。
        // C10：两侧现在问的是同一张表（[`settings_keys::permits`]），不再各
        // 写一份前缀名单。
        let settings: Vec<SettingKV> = SettingsRepo::list_all(&tx)?
            .into_iter()
            .filter(|kv| {
                let keep = settings_keys::permits(
                    &kv.key,
                    settings_keys::KeyOp::Export,
                    settings_keys::Caller::Backend,
                );
                if !keep {
                    log::info!(
                        "export_all: excluding non-backupable settings key '{}'",
                        kv.key
                    );
                }
                keep
            })
            .collect();
        let data = AppData {
            // 导出即打上当前版本号，供恢复时的前置校验判断兼容性（S2）。
            schema_version: crate::models::BACKUP_SCHEMA_VERSION,
            tasks: TaskRepo::list(&tx)?,
            deadlines: DeadlineRepo::list(&tx)?,
            sessions: Some(SessionRepo::list(&tx)?),
            settings,
            interruptions: Some(InterruptionRepo::list(&tx)?),
            // v3：Todoist 映射随备份走——此前不导出，重置/新机恢复后映射丢失，
            // 写回落 WritePlan::NoRemote（本地改删不再回传，重推建重复项）。
            // 与 tasks 同一读事务，映射不会撕裂出「任务在、映射指向旧 id」的混合态。
            task_external_refs: Some(list_external_refs(&tx)?),
        };
        drop(tx); // 只读事务：提交与否都不产生写入
        Ok(data)
    }

    /// Replaces all data inside one transaction. On failure nothing is written.
    /// Settings rows are UPSERTed (keys absent from the backup are kept) so a
    /// restore never wipes newer mirror rows the backup didn't carry.
    pub fn import_all(conn: &mut Connection, data: &AppData) -> DbResult<ImportResult> {
        Self::import_inner(conn, data, ImportMode::ReplaceAll)
    }

    /// P1-3（跨窗口丢行修复）：除 sessions 外与 [`import_all`] 语义一致；
    /// sessions 一律以**同一事务内 SELECT 到的库中现存行**充当载荷（前端
    /// 载荷里的 sessions 字段被忽略）。快照与整表替换收口在同一事务里，
    /// 「先 list_sessions 再 import_data」两步之间其他窗口新写的行不再被
    /// 被静默删除。
    pub fn import_core_keep_sessions(
        conn: &mut Connection,
        data: &AppData,
    ) -> DbResult<ImportResult> {
        Self::import_inner(conn, data, ImportMode::KeepExistingSessions)
    }

    /// G1（迁移重设计）：legacy 浏览器快照与库中现存数据在**同一事务内**按
    /// id 做并集合并——冲突时**库中现存行胜**（库行代表迁移后新建/更新的
    /// 数据，legacy 快照更旧），legacy 独有的行插入。取代前端的
    /// 「list_sessions 快照 → 按 id 合并 → import_data 整表替换」两步路径
    /// （快照与替换之间存在跨窗口竞态，F1 轮在 CSV 导入路径修过的同一模式）
    /// 与行数启发式（legacy 行数不多于库则整体放弃，legacy 独有行被永久
    /// 丢弃）。载荷的 settings / interruptions 一律不生效：迁移只搬
    /// tasks/deadlines/sessions，设置与中断记录保持库中现状（也堵住了
    /// import_data 那条「写 app:settings:v1 → 更新链 RCE」的敏感面，见
    /// commands.rs 的 H1 闸门注释）。
    pub fn import_core_merge(conn: &mut Connection, data: &AppData) -> DbResult<ImportResult> {
        Self::import_inner(conn, data, ImportMode::MergeById)
    }

    /// P1-07：JSON 备份导入（`importData`）的**单事务**路径。
    ///
    /// 语义 = 「核心数据整表替换 + 专注/中断记录并集补插」，与前端此前串起来
    /// 的三步命令完全等价，但收在一个事务里：
    ///   1. `replace_core_data_keep_sessions`（tasks/deadlines 替换）
    ///   2. `merge_sessions`（sessions 按 id 并集，库中行胜）
    ///   3. `merge_interruptions`（interruptions 按复合键并集，库中行胜）
    ///
    /// 此前是三次独立事务：第 2/3 步失败会返回 false，而第 1 步已提交——库与
    /// 内存分裂，用户看到「导入失败」，重启后却是「任务已换、历史没补」的
    /// 半恢复态。整事务回滚后前端可以安全地保留旧内存态。
    ///
    /// settings / task_external_refs 沿用 [`import_all`] 的既有口径（缺省即
    /// 不触碰／携带则落库），只是本命令的两个调用方都不携带它们。
    pub fn import_core_merge_history(
        conn: &mut Connection,
        data: &AppData,
    ) -> DbResult<ImportResult> {
        Self::import_inner(conn, data, ImportMode::ReplaceCoreMergeHistory)
    }

    /// 导入语义分派（四种命令共用一份替换路径，避免四份复制）：
    /// - [`ImportMode::ReplaceAll`]：全部表按载荷（import_data 既有语义）。
    /// - [`ImportMode::KeepExistingSessions`]：sessions 以事务内库中现存行为准。
    /// - [`ImportMode::MergeById`]：tasks/deadlines/sessions 按id并集，库中行胜。
    /// - [`ImportMode::ReplaceCoreMergeHistory`]：tasks/deadlines 替换 + 历史并集。
    fn import_inner(
        conn: &mut Connection,
        data: &AppData,
        mode: ImportMode,
    ) -> DbResult<ImportResult> {
        // P2（审计修复）：S2 版本号此前只在导出侧打标、导入端不检查。来自
        // 更新版本结构的备份会被旧二进制"部分理解地"导入（未知字段被 serde
        // 丢弃、语义漂移），造成静默数据变形。后端必须自守，不能依赖前端校验。
        if data.schema_version > crate::models::BACKUP_SCHEMA_VERSION {
            return Err(DbError::Task(format!(
                "备份 schema 版本过新：文件 v{} > 当前支持 v{}，请先升级应用",
                data.schema_version,
                crate::models::BACKUP_SCHEMA_VERSION
            )));
        }
        /* R2-10：删表前先看载荷规模——与 `replace_local_storage_mirror` 的
        空集拒绝同口径（那条路径拒绝「收集到 0 条但镜像仍有数据」，本路径此前
        二话不说 `DELETE FROM tasks; DELETE FROM deadlines;`）。前端
        `backup-validate.ts` 只拦「全空文件」（totalRecords === 0），
        「settings 非空而 tasks/DDL 为空」的部分空载荷会一路走到这里把待办
        清空；后端必须自守，不能依赖前端校验。 */
        if mode != ImportMode::MergeById && data.tasks.is_empty() && data.deadlines.is_empty() {
            let existing: i64 = conn.query_row(
                "SELECT (SELECT COUNT(*) FROM tasks) + (SELECT COUNT(*) FROM deadlines)",
                [],
                |r| r.get(0),
            )?;
            if existing > 0 {
                log::warn!(
                    "import: 载荷不含任何 tasks/deadlines，但库中仍有 {existing} 行——拒绝清空"
                );
                return Err(DbError::Task(
                    "备份不包含任何任务或 DDL，恢复会清空现有待办；已拒绝（如确需清空，请在应用中手动删除）"
                        .into(),
                ));
            }
        }
        // 规模守卫：单表载荷超过该上限几乎只能是坏文件（本应用导出不会产生），
        // 原样插入会在单事务里长时间占写锁并撑爆 WAL。
        for (table, len) in [
            ("tasks", data.tasks.len()),
            ("deadlines", data.deadlines.len()),
            (
                "sessions",
                data.sessions.as_ref().map(|s| s.len()).unwrap_or(0),
            ),
            (
                "interruptions",
                data.interruptions.as_ref().map(|s| s.len()).unwrap_or(0),
            ),
            (
                "task_external_refs",
                data.task_external_refs
                    .as_ref()
                    .map(|s| s.len())
                    .unwrap_or(0),
            ),
        ] {
            if len > IMPORT_MAX_ROWS_PER_TABLE {
                return Err(DbError::Task(format!(
                    "备份的 {table} 有 {len} 行，超过单表上限 {IMPORT_MAX_ROWS_PER_TABLE} 行；疑似损坏文件，已拒绝导入"
                )));
            }
        }
        let tx = conn.transaction()?;
        // 按模式求出本次实际落库的三张核心表内容（见 ImportMode 注释）：
        // keep 模式在事务内快照现存 sessions 当载荷；merge 模式对三张表都
        // 做按 id 并集（现存行胜）。随后的 DELETE + INSERT 共享同一段代码。
        //
        // RD-05：载荷驱动的两个模式此前直接逐条 INSERT，不带任何 id 去重——
        // 手工编辑 / 工具拼接的备份只要含两个同 id 行，插入阶段就撞
        // `PRIMARY KEY`（tasks/deadlines 均为 TEXT PRIMARY KEY），整次事务回滚，
        // 用户连其余完好的行都恢复不了。前端 `backup-validate.ts` 只校验
        // 「是对象数组」，后端必须自守。口径与 merge 路径一致：首条胜、后到跳过。
        let dedupe_payload = || -> (Vec<Task>, Vec<Deadline>) {
            let (tasks, dup_tasks) = dedupe_rows_by_id(&data.tasks, |t| &t.id);
            let (deadlines, dup_deadlines) = dedupe_rows_by_id(&data.deadlines, |d| &d.id);
            if dup_tasks + dup_deadlines > 0 {
                log::warn!(
                    "import: 载荷含重复 id（tasks {dup_tasks} 条 / deadlines {dup_deadlines} 条），已跳过重复行"
                );
            }
            (tasks, deadlines)
        };
        let (tasks, deadlines, sessions): (Vec<Task>, Vec<Deadline>, Option<Vec<PomodoroSession>>) =
            match mode {
                ImportMode::ReplaceAll => {
                    let (tasks, deadlines) = dedupe_payload();
                    (tasks, deadlines, data.sessions.clone())
                }
                ImportMode::KeepExistingSessions => {
                    let (tasks, deadlines) = dedupe_payload();
                    /* R2-05：sessions 传 `None`（= 完全不触碰该表），不再
                    `SessionRepo::list(&tx)` 全量读一遍再整段丢弃。旧实现为了
                    「保持库中现状」把最多 `SESSION_RETAIN_CAP=20000` 行读进
                    内存，随后 `is_noop_rewrite` 又让这段载荷一次都没用上——
                    纯读放大 + 事务内持有大 Vec。`None` 的语义本来就是「不
                    DELETE、不插入」，与 keep 模式完全一致。 */
                    (tasks, deadlines, None)
                }
                ImportMode::MergeById => {
                    let payload_sessions = data.sessions.clone().unwrap_or_default();
                    (
                        merge_rows_by_id(TaskRepo::list(&tx)?, &data.tasks, |t| &t.id),
                        merge_rows_by_id(DeadlineRepo::list(&tx)?, &data.deadlines, |d| &d.id),
                        Some(merge_rows_by_id(
                            SessionRepo::list(&tx)?,
                            &payload_sessions,
                            |s| &s.id,
                        )),
                    )
                }
                ImportMode::ReplaceCoreMergeHistory => {
                    /* P1-07：tasks/deadlines 替换、sessions 并集——各自沿用
                    ReplaceAll / MergeById 的既有实现，只是并到同一事务里。
                    sessions 的并集偏保守（库中行胜）：JSON 导入的语义是「恢复
                    一个备份」，不是「让备份覆盖当前历史」，导出后新产生的段
                    必须留下。 */
                    let (tasks, deadlines) = dedupe_payload();
                    let payload_sessions = data.sessions.clone().unwrap_or_default();
                    (
                        tasks,
                        deadlines,
                        Some(merge_rows_by_id(
                            SessionRepo::list(&tx)?,
                            &payload_sessions,
                            |s| &s.id,
                        )),
                    )
                }
            };
        tx.execute_batch("DELETE FROM tasks; DELETE FROM deadlines;")?;
        // P2：导入时间戳归一到 UTC-Z 毫秒（与 DeadlineRepo::add/update、迁移
        // v6 同口径）——旧格式备份（+08:00 / 秒精度）原样入库会让
        // `ORDER BY due_at` 字符串排序错乱、前端 zod .datetime 校验拒收、
        // 导出→导入往返校验失败。normalize_ts 对不可解析输入原样放行；
        // merge 模式下来自库中的行入库时已归一，再过一次幂等无副作用。
        for t in &tasks {
            tx.execute(
                "INSERT INTO tasks (id, title, completed, created_at, due_at, priority, tags, sort_order) VALUES (?1,?2,?3,?4,?5,?6,?7,?8)",
                params![
                    t.id,
                    trunc_field(&t.title, TITLE_MAX_CHARS),
                    if t.completed { 1 } else { 0 },
                    crate::db::normalize_ts(&t.created_at),
                    crate::db::normalize_ts(&t.due_at),
                    // P3：备份 JSON 外部可编辑，priority 与 sort_order 同款钳制
                    // （前端 schema 要求 0..3，越界值会让档位渲染/镜像映射未定义）。
                    clamp_priority(t.priority),
                    clamp_tags(&t.tags),
                    // 备份导入是 sort_order 越界的最大来源（外部可编辑的 JSON）：
                    // 恢复一个 sort_order = i64::MAX 的文件会让此后每一次
                    // add/upsert 都撞 SQLite integer overflow，且不自愈。
                    clamp_sort_order(t.sort_order)
                ],
            )?;
        }
        for d in &deadlines {
            tx.execute(
                "INSERT INTO deadlines (id, title, due_at, notified, completed, notified_tiers, repeat) VALUES (?1,?2,?3,?4,?5,?6,?7)",
                params![
                    d.id,
                    trunc_field(&d.title, TITLE_MAX_CHARS),
                    crate::db::normalize_ts(&d.due_at),
                    if d.notified { 1 } else { 0 },
                    if d.completed { 1 } else { 0 },
                    clamp_notified_tiers(&d.notified_tiers),
                    trunc_field(&d.repeat, REPEAT_MAX_CHARS)
                ],
            )?;
        }
        // v3：备份携带的 Todoist 映射（task_external_refs）按模式落库，随后交给
        // 下面的 RD-09 孤儿清理统一收口——载荷里指向不存在任务的映射在那里被清。
        // `None`（v2 及更早备份）= 完全保留库中现有映射，只走孤儿清理（既有语义）。
        if let Some(refs) = &data.task_external_refs {
            // 载荷内去重：local_id 是 PRIMARY KEY，(source, external_id) 有 UNIQUE
            // ——手工拼接/损坏文件同键双行会撞约束让整次恢复回滚。与
            // dedupe_rows_by_id 同口径：首条胜、后到跳过并计数。
            let mut seen_local: std::collections::HashSet<&str> =
                std::collections::HashSet::with_capacity(refs.len());
            let mut seen_ext: std::collections::HashSet<(&str, &str)> =
                std::collections::HashSet::with_capacity(refs.len());
            let mut deduped: Vec<&TaskExternalRef> = Vec::with_capacity(refs.len());
            let mut dup = 0usize;
            for r in refs {
                if seen_local.insert(&r.local_id) && seen_ext.insert((&r.source, &r.external_id)) {
                    deduped.push(r);
                } else {
                    dup += 1;
                }
            }
            if dup > 0 {
                log::warn!("import: 载荷含重复映射（task_external_refs {dup} 条），已跳过重复行");
            }
            // C-05 同款截断：source 是短枚举（现网恒为 todoist），id 列正产值
            // 是 UUID / 远端数字 id，界内无损；created_at 走导入统一的时间归一。
            let norm = |r: &TaskExternalRef| {
                (
                    trunc_field(&r.local_id, 256),
                    trunc_field(&r.source, 64),
                    trunc_field(&r.external_id, 256),
                    crate::db::normalize_ts(&r.created_at),
                )
            };
            if mode == ImportMode::MergeById {
                // 并集（库中行胜）：local_id 或 (source, external_id) 任一键已被
                // 库中行占用即跳过——库行代表迁移后新建/更新的映射，比 legacy
                // 载荷新。INSERT OR IGNORE 兜住「查重与插入之间」的键冲突。
                for r in &deduped {
                    let (local_id, source, external_id, created_at) = norm(r);
                    let occupied: i64 = tx.query_row(
                        "SELECT COUNT(*) FROM task_external_refs
                          WHERE local_id = ?1 OR (source = ?2 AND external_id = ?3)",
                        params![local_id, source, external_id],
                        |row| row.get(0),
                    )?;
                    if occupied > 0 {
                        continue;
                    }
                    tx.execute(
                        "INSERT OR IGNORE INTO task_external_refs (local_id, source, external_id, created_at) VALUES (?1,?2,?3,?4)",
                        params![local_id, source, external_id, created_at],
                    )?;
                }
            } else {
                // ReplaceAll / KeepExistingSessions：按 local_id upsert。表上还有
                // `UNIQUE(source, external_id)`——同一外部 id 挂在别的 local_id 的
                // 旧行会让 INSERT 撞约束，先清掉它再写（备份是显式用户意图，
                // 载荷映射即终态；等价于 put_ref 的「一个远端任务只属一个本地行」）。
                for r in &deduped {
                    let (local_id, source, external_id, created_at) = norm(r);
                    tx.execute(
                        "DELETE FROM task_external_refs
                          WHERE source = ?1 AND external_id = ?2 AND local_id <> ?3",
                        params![source, external_id, local_id],
                    )?;
                    tx.execute(
                        "INSERT INTO task_external_refs (local_id, source, external_id, created_at)
                         VALUES (?1,?2,?3,?4)
                         ON CONFLICT(local_id) DO UPDATE SET
                            source = excluded.source,
                            external_id = excluded.external_id,
                            created_at = excluded.created_at",
                        params![local_id, source, external_id, created_at],
                    )?;
                }
            }
        }
        // RD-09：整表替换（以及任何让任务 id 集合变小的导入）会把旧映射变成
        // 孤儿——`local_id` 指向已不存在的任务，却仍占着
        // `UNIQUE(source, external_id)`，让后续合法映射在 `put_ref` 处被静默
        // 丢弃。映射表没有外键级联（v12 只有 PRIMARY KEY / UNIQUE），必须
        // 在同一事务内按差集自清。`NOT IN` 在空表（id 全为 NOT NULL）语义安全。
        tx.execute(
            "DELETE FROM task_external_refs WHERE local_id NOT IN (SELECT id FROM tasks)",
            [],
        )?;
        // 专注记录与中断记录同款语义：只在备份携带该字段时整体替换；旧备份
        // （None）不触碰现有数据。merge 模式恒为 Some（并集结果）。
        // ZR-1：备份恢复恰是 C-05 点名的威胁向量——本路径此前零截断零钳制，
        // 被动过手脚的备份文件可整表写入 MB 级 reason / i64::MAX；现与
        // SessionRepo::add 同口径（枚举 64 / 自由文本 256 / planned 钳制）。
        if let Some(list) = &sessions {
            /* R2-05：`KeepExistingSessions` 已改为 `None`（不读、不写该表），
            因此走到这里只剩 ReplaceAll（载荷）与 MergeById（并集）两种真实
            语义，不再需要「keep 模式跳过重写」的无用分支。 */
            /* P2-03（RD-05 修复不完整）：载荷内同 id 双行会撞 PRIMARY KEY，
            让整次恢复回滚（错误信息还指向「备份损坏」，实际只是重复）。
            tasks/deadlines 早已走去重，而专注记录量最大、秒级时间戳最
            易重复，恰恰没走——这里与 dedupe_payload 同口径补上。 */
            let (rows, dup) = dedupe_rows_by_id(list, |s| &s.id);
            if dup > 0 {
                log::warn!("import: 载荷含重复 id（sessions {dup} 条），已跳过重复行");
            }
            tx.execute_batch("DELETE FROM pomodoro_sessions;")?;
            for s in &rows {
                tx.execute(
                    "INSERT INTO pomodoro_sessions (id, session_type, mode, started_at, ended_at, planned_seconds, completed, task_id, event_label) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
                    params![s.id, trunc_field(&s.session_type, 64), trunc_field(&s.mode, 64), crate::db::normalize_ts(&s.started_at), crate::db::normalize_ts(&s.ended_at), s.planned_seconds.clamp(0, PLANNED_SECONDS_MAX), if s.completed { 1 } else { 0 }, s.task_id.as_deref().map(|t| trunc_field(t, 256)), s.event_label.as_deref().map(|t| trunc_field(t, 256))],
                )?;
            }
            // P3：导入侧按保留上限裁剪——规模守卫 IMPORT_MAX_ROWS_PER_TABLE
            // （20 万）远大于 SESSION_RETAIN_CAP（2 万），此前超量载荷原样入库
            // 后 G12 保留不变式即失效：此后每次 SessionRepo::add 都在 20 万行上
            // 跑 NOT IN 反连接，导出/聚合被同步放大。与 add/merge 同口径
            // （started_at 新→旧保留最新 N 条；C-01 计数门同款）。
            let count: i64 =
                tx.query_row("SELECT COUNT(*) FROM pomodoro_sessions", [], |r| r.get(0))?;
            if count > SESSION_RETAIN_CAP {
                log::warn!(
                    "import: sessions {count} 行超过保留上限，裁剪到 {SESSION_RETAIN_CAP} 行"
                );
                tx.execute(
                    "DELETE FROM pomodoro_sessions WHERE id NOT IN (SELECT id FROM pomodoro_sessions ORDER BY started_at DESC LIMIT ?1)",
                    params![SESSION_RETAIN_CAP],
                )?;
            }
        }
        // 中断记录只在备份携带该字段时落库；旧备份（None）不触碰现有数据
        // —— 与 settings 的"缺省即保留"语义保持一致。ZR-1：同款截断/钳制。
        match mode {
            // 迁移不搬中断记录，库中现状即终态。
            ImportMode::MergeById => {}
            /* P1-07：JSON 导入是**并集**语义（库中行胜、载荷独有行补插）。
            不能沿用下面的整表替换——那会删掉「导出之后」新产生的打断
            记录，而用户点的是「导入备份」，不是「用备份覆盖历史」。 */
            ImportMode::ReplaceCoreMergeHistory => {
                if let Some(list) = &data.interruptions {
                    let inserted = merge_interruptions_in_tx(&tx, list)?;
                    if inserted > 0 {
                        log::info!(
                            "import: 中断记录并集补插 {inserted} 行（载荷 {} 行）",
                            list.len()
                        );
                    }
                    trim_interruptions_to_cap(&tx)?;
                }
            }
            _ => {
                if let Some(list) = &data.interruptions {
                    // P2-03：同 sessions——载荷内同 id 双行撞 PRIMARY KEY 会让整次
                    // 恢复回滚，先去重再插。
                    let (rows, dup) = dedupe_rows_by_id(list, |i| &i.id);
                    if dup > 0 {
                        log::warn!("import: 载荷含重复 id（interruptions {dup} 条），已跳过重复行");
                    }
                    tx.execute_batch("DELETE FROM pomodoro_interruptions;")?;
                    for i in &rows {
                        tx.execute(
                            "INSERT INTO pomodoro_interruptions (id, started_at, ended_at, reason, mode, elapsed_seconds) VALUES (?1,?2,?3,?4,?5,?6)",
                            params![i.id, crate::db::normalize_ts(&i.started_at), crate::db::normalize_ts(&i.ended_at), trunc_field(&i.reason, 64), trunc_field(&i.mode, 64), i.elapsed_seconds.clamp(0, PLANNED_SECONDS_MAX)],
                        )?;
                    }
                    trim_interruptions_to_cap(&tx)?;
                }
            }
        }
        // settings 只在 ReplaceAll / KeepExistingSessions 模式经 UPSERT 落库
        // （缺键保留）。merge 模式（迁移专用）不写任何设置行——载荷也不该
        // 携带；万一携带（伪造 / 误用）只留痕丢弃，绝不给「绕过 settings 闸门
        // 写 app:settings:v1」留缝。
        if mode == ImportMode::MergeById {
            if !data.settings.is_empty() {
                log::warn!(
                    "import_core_merge: dropping {} payload setting rows (merge mode never writes settings)",
                    data.settings.len()
                );
            }
        } else {
            let mut stmt = tx.prepare(
                "INSERT INTO settings (key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            )?;
            for kv in &data.settings {
                // E-3: only restore keys the app legitimately owns. A crafted
                // backup must not be able to write `email:accounts` (which would
                // retarget the mail widget at an attacker's IMAP server) or any
                // other arbitrary key. C10：判定来自 `settings_keys` 的
                // 类别表（可备份 = 镜像 / 布局 / localStorage），调用方档位
                // 已在命令层收口（Cap::Settings），故这里按后端线程记。
                if settings_keys::check_backup(
                    &kv.key,
                    settings_keys::KeyOp::Import,
                    settings_keys::Caller::Backend,
                )
                .is_err()
                {
                    log::warn!(
                        "import_all: dropping non-restorable settings key '{}'",
                        kv.key
                    );
                    continue;
                }
                stmt.execute(params![kv.key, kv.value])?;
            }
        }
        tx.commit()?;
        // P2-01：导入是整表替换，备份点之后新增的 `todoist:<id>` 镜像行被删掉，
        // 但 Todoist 侧的 diff 基线（内存 snapshot/remote）仍停留在导入前的状态
        // ——下一轮 diff 两侧相同 → 为空 → 那些行永不回填（唯一会清基线的地方
        // 是「关→开同步」的启用沿）。提交成功后让基线失效，下一轮全量重投。
        // 失败路径（事务回滚）不调用：库里数据没有变化，基线仍然正确。
        crate::todoist::reset_sync_state();

        // P1-1：导入若改写了设置镜像（`app:settings:v1`），落库后必须广播
        // ——否则防截屏 / 双击触发 / 超级面板 / 推送服务等镜像消费者最长
        // 60s 仍用旧配置（与 set_setting 写路径的 B-2 广播同款；notify 只碰
        // GENERATION 锁，在 DB 临界区内调用无锁序问题）。merge 模式不写
        // 设置，天然无需广播。
        if mode != ImportMode::MergeById
            && data
                .settings
                .iter()
                .any(|kv| kv.key == crate::settings_mirror::MIRROR_KEY)
        {
            crate::settings_mirror::notify_changed();
        }
        // E-7: a full-table replace is exactly the "heavy write" that inflates
        // the WAL; truncate it back so the -wal file can't grow unbounded.
        crate::db::checkpoint(conn);
        Ok(ImportResult {
            tasks: tasks.len(),
            deadlines: deadlines.len(),
        })
    }
}

/// [`BackupRepo::import_inner`] 的语义分派（见其注释）。
#[derive(Clone, Copy, PartialEq, Eq)]
enum ImportMode {
    /// import_data：全部表按载荷整体替换。
    ReplaceAll,
    /// import_core_data_keep_sessions：sessions 以事务内库中现存行为准。
    KeepExistingSessions,
    /// import_core_data_merge：tasks/deadlines/sessions 按 id 并集，库中行胜。
    MergeById,
    /// import_core_data_merge_history：tasks/deadlines 整表替换，sessions /
    /// interruptions 按并集补插（库中行胜）——JSON 备份导入的单事务版本。
    ReplaceCoreMergeHistory,
}

/// 载荷内同 id 去重（**保留首条**，后到跳过并计数），供「整表替换」类导入
/// 使用（RD-05）。`merge_rows_by_id` 的 seen 集合里已有库中现存 id，能顺带
/// 收敛载荷自身的重复项；ReplaceAll / KeepExistingSessions 没有那层集合，
/// 同 id 双行会直接撞 `PRIMARY KEY` 让整次恢复回滚。
fn dedupe_rows_by_id<T>(rows: &[T], id_of: impl Fn(&T) -> &str) -> (Vec<T>, usize)
where
    T: Clone,
{
    let mut seen: std::collections::HashSet<&str> =
        std::collections::HashSet::with_capacity(rows.len());
    let mut out: Vec<T> = Vec::with_capacity(rows.len());
    let mut skipped = 0usize;
    for r in rows {
        if seen.insert(id_of(r)) {
            out.push(r.clone());
        } else {
            skipped += 1;
        }
    }
    (out, skipped)
}

/// G1（迁移合并）：按 id 做并集——`existing`（库中现存行，较新）在 id 冲突时
/// 胜出，`incoming`（legacy 载荷）独有的行追加。重复运行幂等：上一轮并入的
/// legacy 行已在库中，下一轮以「现存行胜」原样保留。
fn merge_rows_by_id<T: Clone>(
    existing: Vec<T>,
    incoming: &[T],
    id_of: impl Fn(&T) -> &str,
) -> Vec<T> {
    // 第十一轮审查 Q-11：seen 改为可变并在**收入每一行后回填**——载荷内部也
    // 可能同 id 双行（损坏的备份文件），此前 `extend` 会把它们全收进来，
    // 直到插入阶段才撞 PRIMARY KEY 导致整次事务回滚，用户无法从该备份恢复。
    let mut seen: std::collections::HashSet<String> =
        existing.iter().map(|x| id_of(x).to_string()).collect();
    let mut out = existing;
    for x in incoming {
        if seen.insert(id_of(x).to_string()) {
            out.push(x.clone());
        }
    }
    out
}

/// 中断记录按 `(started_at, ended_at, reason)` 复合键在**调用方事务内**并集
/// 补插（P1-07）。
///
/// 与 [`InterruptionRepo::merge`] 同一口径（键用 normalize_ts 归一、reason 与
/// 入库值一样截到 64 字符、id 主键冲突也跳过），区别只是不自己开事务——导入
/// 路径必须让「任务替换 + 会话并集 + 中断并集」共用同一个提交点，中途失败整体
/// 回滚。返回实际插入行数。
fn merge_interruptions_in_tx(
    tx: &rusqlite::Transaction<'_>,
    incoming: &[PomodoroInterruption],
) -> DbResult<usize> {
    let mut existing_keys: std::collections::HashSet<(String, String, String)> = {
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
    // RUST-2 同款：id 是主键，载荷里「同 id、复合键不同」的损坏行会撞
    // PRIMARY KEY 让整次导入回滚。库中已有该 id 即跳过（库中行胜）。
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
            let key = (
                crate::db::normalize_ts(&i.started_at),
                crate::db::normalize_ts(&i.ended_at),
                trunc_field(&i.reason, 64),
            );
            if existing_keys.contains(&key) || existing_ids.contains(&i.id) {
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
            // R2-08：两套判重集都回填（既防主键冲突，也防载荷内同键双行）。
            existing_ids.insert(i.id.clone());
            existing_keys.insert(key);
            inserted += 1;
        }
    }
    Ok(inserted)
}

/// 中断记录按 `InterruptionRepo::RETENTION_CAP` 裁剪（P1-07 从 replace 分支
/// 抽出，替换 / 并集两条路径共用）。保留口径与 add/merge 一致：started_at
/// 新→旧，rowid 破平局。
fn trim_interruptions_to_cap(tx: &rusqlite::Transaction<'_>) -> DbResult<()> {
    // C-01 计数门：低于上限时跳过 O(cap) 的子查询物化 + NOT IN 反连接。
    let count: i64 = tx.query_row("SELECT COUNT(*) FROM pomodoro_interruptions", [], |r| {
        r.get(0)
    })?;
    if count > InterruptionRepo::RETENTION_CAP {
        log::warn!(
            "import: interruptions {count} 行超过保留上限，裁剪到 {} 行",
            InterruptionRepo::RETENTION_CAP
        );
        tx.execute(
            "DELETE FROM pomodoro_interruptions WHERE id NOT IN (
                SELECT id FROM pomodoro_interruptions ORDER BY started_at DESC, rowid DESC LIMIT ?1
            )",
            params![InterruptionRepo::RETENTION_CAP],
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests;
