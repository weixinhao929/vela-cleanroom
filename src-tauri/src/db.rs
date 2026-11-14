//! SQLite 连接管理：打开/迁移（版本化 migration 表）、读写连接拆分、
//! Mutex 守卫与错误类型（DbError/DbResult）。
use rusqlite::Connection;
use serde::ser::{SerializeStruct, Serializer};
use serde::Serialize;
use std::path::Path;
use std::sync::{Mutex, MutexGuard};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum DbError {
    #[error("database error: {0}")]
    Sql(#[from] rusqlite::Error),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("database mutex poisoned: {0}")]
    Lock(String),
    #[error("background task failed: {0}")]
    Task(String),
    /// 闸门拒绝（窗口档位不足，或设置键类别不允许该调用方）。
    ///
    /// C9：payload 是**拒绝对象**（窗口 label 或设置键），只进日志与测试；
    /// 线上文案恒为 `untrusted window`（与 [`crate::DENIED_MSG`]、
    /// `GateError` 逐字节相同）——此前窗口闸门一条、DB 闸门 `untrusted
    /// window: {label}` 另一条，前端要 string-match 两种形态。
    #[error("untrusted window")]
    Denied(String),
    /// RD-10：库的 `user_version` 高于本二进制认识的最高迁移版本——用户回滚
    /// 到旧版本时的典型状态。fail-closed：绝不在此基础上继续读写（旧代码
    /// 不认识新列/新语义，会静默写坏数据），也不自动重建库（数据属于新版
    /// 本，重建等于清空用户数据）。独立变体让调用方能区分「库损坏」与
    /// 「版本过新」——后者重试与归档都无意义。
    #[error("数据库 schema 版本 v{found} 高于当前程序支持的 v{supported}，已拒绝打开以免旧版本改写新数据；请升级到较新的 Vela 版本")]
    SchemaTooNew { found: i64, supported: i64 },
}

/// Locks the app DB mutex, recovering from a poisoned lock (a prior panic
/// while the guard was held). `rusqlite::Connection` stays usable after a
/// panic between statements; refusing the lock would turn one unrelated bug
/// into "every DB command fails until restart". Any half-open transaction is
/// rolled back before the guard is handed out.
pub fn lock_db<'a>(lock: &'a Mutex<Connection>) -> DbResult<MutexGuard<'a, Connection>> {
    match lock.lock() {
        Ok(g) => Ok(g),
        Err(poisoned) => {
            let g = poisoned.into_inner();
            let _ = g.execute_batch("ROLLBACK");
            Ok(g)
        }
    }
}

/// 取 `DbError` 里的 SQLite 主错误码（非 SQL 错误一律 None）。
fn sqlite_code_of(err: &DbError) -> Option<rusqlite::ErrorCode> {
    match err {
        DbError::Sql(rusqlite::Error::SqliteFailure(f, _)) => Some(f.code),
        _ => None,
    }
}

/// R2-01：打开/迁移失败是否属于「库本身损坏」。
///
/// 只有两个主错误码代表字节层面的不可读：
///  - `SQLITE_CORRUPT`（`ErrorCode::DatabaseCorrupt`）：页/索引损坏；
///  - `SQLITE_NOTADB`（`ErrorCode::NotADatabase`）：文件根本不是 SQLite 库
///    （被别的程序覆盖 / 截断到只剩垃圾字节）。
///
/// 其余一切——`SQLITE_CANTOPEN`（杀软 / 云同步 / 索引器 / 第二实例独占文件）、
/// `SQLITE_BUSY` / `SQLITE_LOCKED`（句柄未释放）、IO 错误、磁盘满、OOM——都是
/// **环境性/瞬时**故障（见 [`is_transient`]）：库仍是好的，把它当损坏归档重建
/// 会让应用以空库启动、用户看到数据「全没了」，当日的自动备份还会把空快照
/// 按 30 份滚动配额挤掉真备份。
///
/// 调用方契约（`lib.rs` setup 的「重试 + 归档」分支）：**仅**当
/// `is_corruption(&err)` 为真才允许 `rename` 库文件并重建；`is_transient`
/// 与未知错误一律上抛为启动失败（让用户关掉占句柄的程序后重启），绝不静默
/// 建空库。`SchemaTooNew` 是终态（不重试、不归档，已有短路）。
pub fn is_corruption(err: &DbError) -> bool {
    matches!(
        sqlite_code_of(err),
        Some(rusqlite::ErrorCode::DatabaseCorrupt | rusqlite::ErrorCode::NotADatabase)
    )
}

/// R2-01：打开/迁移失败是否属于「瞬时/环境性」故障（重试或让用户重启即可，
/// 不得归档重建）。与 [`is_corruption`] 互斥。
pub fn is_transient(err: &DbError) -> bool {
    if is_corruption(err) {
        return false;
    }
    match err {
        // 文件系统层（父目录建不出来 / IO 失败 / 权限）。
        DbError::Io(_) => true,
        // 进程内互斥被 panic 污染——不是库的问题。
        DbError::Lock(_) => true,
        DbError::Sql(_) => matches!(
            sqlite_code_of(err),
            Some(
                rusqlite::ErrorCode::CannotOpen
                    | rusqlite::ErrorCode::DatabaseBusy
                    | rusqlite::ErrorCode::DatabaseLocked
                    | rusqlite::ErrorCode::SystemIoFailure
                    | rusqlite::ErrorCode::DiskFull
                    | rusqlite::ErrorCode::OutOfMemory
                    | rusqlite::ErrorCode::ReadOnly
                    | rusqlite::ErrorCode::OperationInterrupted
            )
        ),
        // Task / Denied / SchemaTooNew 都不来自打开路径。
        _ => false,
    }
}

impl Serialize for DbError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        let mut s = serializer.serialize_struct("DbError", 1)?;
        s.serialize_field("message", &self.to_string())?;
        s.end()
    }
}

pub type DbResult<T> = Result<T, DbError>;

const USER_VERSION_KEY: &str = "PRAGMA user_version";

/// A single forward-only migration. `apply` runs inside a transaction.
pub struct Migration {
    pub version: i64,
    pub name: &'static str,
    pub apply: fn(&Connection) -> rusqlite::Result<()>,
}

/// Opens (or creates) the database and applies all pending migrations.
pub fn open_and_migrate(db_path: &Path, migrations: &[Migration]) -> DbResult<Connection> {
    if let Some(parent) = db_path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    // WAL improves crash safety and concurrent read/write.
    let conn = Connection::open(db_path)?;
    // P2-5：busy_timeout 必须先于 journal_mode=WAL——设置 WAL 本身也是一次
    // 写操作（改库文件头），Windows 上杀毒/索引器/云同步/第二实例短暂持有
    // 文件时，首次打开就会直接收到 SQLITE_BUSY。先给 5s 等待窗口再切 WAL。
    conn.busy_timeout(std::time::Duration::from_secs(5))?;
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.pragma_update(None, "foreign_keys", "ON")?;
    // E-7: cap WAL growth so a large import/reset can't leave a multi-hundred-MB
    // `-wal` file behind. SQLite auto-checkpoints once the WAL exceeds this.
    conn.pragma_update(None, "journal_size_limit", 8_000_000)?;
    // P2-5：WAL 下 synchronous=NORMAL 是官方推荐组合——断电最坏丢失最近
    // 事务（库文件不损坏；WAL 已保证提交原子性），却免去每次提交的强刷
    // fsync，显著降低高频写（专注记录 / 镜像同步）的磁盘载荷。
    conn.pragma_update(None, "synchronous", "NORMAL")?;

    migrate(&conn, migrations)?;
    Ok(conn)
}

/// Truncate the WAL back to disk after a heavy write so the `-wal`/`-shm`
/// files don't stay inflated until the next auto-checkpoint.
///
/// R2-04：`PRAGMA wal_checkpoint(TRUNCATE)` 返回一行 `(busy, log,
/// checkpointed)`，`busy=1` **不是错误**——有活跃读者时它先卡满
/// `busy_timeout` 再返回 `busy=1` 且一帧都不截断。此前走 `execute_batch`
/// 丢掉结果行，于是「没截成」完全静默（`-wal` 保持膨胀到下次自动
/// checkpoint，导入整库后尤其明显）。现在读回结果行并把未完成情形记进日志。
pub fn checkpoint(conn: &Connection) {
    match conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| {
        Ok((
            r.get::<_, i64>(0)?,
            r.get::<_, i64>(1)?,
            r.get::<_, i64>(2)?,
        ))
    }) {
        Ok((busy, log, checkpointed)) => {
            if busy != 0 || checkpointed != log {
                log::warn!(
                    "wal_checkpoint(TRUNCATE) incomplete: busy={busy} log={log} checkpointed={checkpointed} \
                     (readers still attached; -wal stays inflated until the next auto-checkpoint)"
                );
            }
        }
        Err(e) => log::warn!("wal_checkpoint failed: {e}"),
    }
}

/// C-1：为只读命令打开第二条独立连接。与写连接共享同一 WAL 库 —— WAL 模式下
/// 读者与写者互不阻塞（checkpoint 短暂互斥除外），因此 list_*/get_setting/export
/// 走此连接后，即便重备份/导入长时间持有写连接的 Mutex，也只冻结主线程的写路径，
/// 不再冻结所有窗口的事件泵。
pub fn open_read_connection(db_path: &Path) -> DbResult<Connection> {
    // ZR-4：按 SQLITE_OPEN_READ_ONLY 打开——「只读池」此前只是约定（默认
    // READWRITE|CREATE），未来任何代码误经 read_db 发写语句会在 WAL 下静默
    // 成功并绕过写连接的串行化闸门（lost-update 无报警）；只读旗标让误用
    // 变成硬错误。NO_MUTEX/URI 与 rusqlite::Connection::open 的默认一致。
    let conn = Connection::open_with_flags(
        db_path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY
            | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX
            | rusqlite::OpenFlags::SQLITE_OPEN_URI,
    )?;
    // 读连接面对 checkpoint 的短暂排他窗口时等待而非立即 SQLITE_BUSY。
    conn.busy_timeout(std::time::Duration::from_secs(5))?;
    Ok(conn)
}

/// 只读连接池容量：并发读者超过此数时超出连接用完即弃（不归还），避免
/// 罕见风暴路径留下永久连接堆积；常态并发（≤4 个只读命令同飞）全部命中池。
const READ_POOL_CAP: usize = 4;

/// R6：只读连接池（C-1 单连接的升级）。此前全部只读命令共享一条读连接 +
/// Mutex——备份导出整库期间持锁，其余 list_*/get_setting 全部排队。WAL 本就
/// 支持任意多读者，这里改成池化借还：借出即用即还（RAII），耗尽时新开一条，
/// 用后超出容量的直接关闭。写连接（AppState.db）语义不变。
pub struct ReadPool {
    path: std::path::PathBuf,
    idle: Mutex<Vec<Connection>>,
}

impl ReadPool {
    /// 打开首条读连接建池（顺带校验路径可打开）。
    pub fn new(db_path: &Path) -> DbResult<Self> {
        let first = open_read_connection(db_path)?;
        Ok(Self {
            path: db_path.to_path_buf(),
            idle: Mutex::new(vec![first]),
        })
    }

    /// 借出一条读连接；Drop 时自动归还（池满则关闭）。
    pub fn acquire(&self) -> DbResult<ReadGuard<'_>> {
        let conn = {
            let mut idle = self.idle.lock().unwrap_or_else(|p| p.into_inner());
            idle.pop()
        };
        let conn = match conn {
            Some(c) => c,
            None => open_read_connection(&self.path)?,
        };
        Ok(ReadGuard {
            pool: self,
            conn: Some(conn),
        })
    }

    fn return_conn(&self, conn: Connection) {
        let mut idle = self.idle.lock().unwrap_or_else(|p| p.into_inner());
        if idle.len() < READ_POOL_CAP {
            idle.push(conn);
        }
        // 超容量：Drop 自然关闭。
    }
}

/// 池借出的读连接守卫：Deref 到 Connection，Drop 归还。
pub struct ReadGuard<'a> {
    pool: &'a ReadPool,
    conn: Option<Connection>,
}

impl std::ops::Deref for ReadGuard<'_> {
    type Target = Connection;
    fn deref(&self) -> &Connection {
        self.conn.as_ref().expect("ReadGuard conn dropped early")
    }
}

impl Drop for ReadGuard<'_> {
    fn drop(&mut self) {
        if let Some(conn) = self.conn.take() {
            self.pool.return_conn(conn);
        }
    }
}

fn current_version(conn: &Connection) -> DbResult<i64> {
    let v: i64 = conn.query_row(USER_VERSION_KEY, [], |row| row.get(0))?;
    Ok(v)
}

pub fn migrate(conn: &Connection, migrations: &[Migration]) -> DbResult<()> {
    let mut version = current_version(conn)?;
    // RD-10：只处理「需要向前迁移」时，`user_version` 高于本二进制最高迁移
    // 版本会被静默放行——旧代码随后在不认识的 schema 上读写（缺列按默认值
    // 读、新语义当旧语义写），造成无告警的数据变形。fail-closed：返回明确
    // 错误；**不**降级迁移、**不**重建库（库属于更新版本，删掉等于丢用户
    // 数据）。调用方据此给用户可读提示（lib.rs setup 对 SchemaTooNew 短路：
    // 不重试、不归档重建，直接上抛错误）。
    let latest = migrations.iter().map(|m| m.version).max().unwrap_or(0);
    if version > latest {
        log::error!(
            "database schema v{version} is newer than supported v{latest}; refusing to continue"
        );
        return Err(DbError::SchemaTooNew {
            found: version,
            supported: latest,
        });
    }
    for m in migrations {
        if m.version <= version {
            continue;
        }
        conn.execute_batch("BEGIN")?;
        // Apply the migration AND bump user_version inside one result so a
        // failure in either path always falls through to ROLLBACK (the old
        // `?` on pragma_update could leave a transaction open if it failed).
        let result: DbResult<()> = (m.apply)(conn).map_err(DbError::Sql).and_then(|_| {
            conn.pragma_update(None, "user_version", m.version)
                .map_err(DbError::Sql)
        });
        match result {
            Ok(_) => {
                // If COMMIT itself fails (disk full / I/O error) the transaction
                // would stay open on the shared connection and every later
                // command would silently run inside the ghost transaction.
                if let Err(e) = conn.execute_batch("COMMIT") {
                    let _ = conn.execute_batch("ROLLBACK");
                    return Err(DbError::Sql(e));
                }
                log::info!("applied migration {}: {}", m.version, m.name);
                version = m.version;
            }
            Err(e) => {
                let _ = conn.execute_batch("ROLLBACK");
                return Err(e);
            }
        }
    }
    Ok(())
}

/// Migration v1: initial schema for tasks, deadlines, sessions, settings, tags.
pub fn migration_v1(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS tasks (
            id         TEXT PRIMARY KEY,
            title      TEXT NOT NULL,
            completed  INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS deadlines (
            id       TEXT PRIMARY KEY,
            title    TEXT NOT NULL,
            due_at   TEXT NOT NULL,
            notified INTEGER NOT NULL DEFAULT 0
        );

        CREATE TABLE IF NOT EXISTS pomodoro_sessions (
            id             TEXT PRIMARY KEY,
            session_type   TEXT NOT NULL,
            mode           TEXT NOT NULL,
            started_at     TEXT NOT NULL,
            ended_at       TEXT NOT NULL,
            planned_seconds INTEGER NOT NULL,
            completed      INTEGER NOT NULL DEFAULT 0
        );

        CREATE TABLE IF NOT EXISTS settings (
            key   TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS tags (
            id   TEXT PRIMARY KEY,
            name TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_deadlines_due_at ON deadlines(due_at);
        CREATE INDEX IF NOT EXISTS idx_sessions_started_at ON pomodoro_sessions(started_at);
        "#,
    )?;
    Ok(())
}

/// Migration v2: interruption log for aborted pomodoro focus segments.
pub fn migration_v2(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS pomodoro_interruptions (
            id              TEXT PRIMARY KEY,
            started_at      TEXT NOT NULL,
            ended_at        TEXT NOT NULL,
            reason          TEXT NOT NULL,
            mode            TEXT NOT NULL,
            elapsed_seconds INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_interruptions_ended_at ON pomodoro_interruptions(ended_at);
        "#,
    )?;
    Ok(())
}

pub const MIGRATIONS: &[Migration] = &[
    Migration {
        version: 1,
        name: "initial_schema",
        apply: migration_v1,
    },
    Migration {
        version: 2,
        name: "interruption_log",
        apply: migration_v2,
    },
    Migration {
        version: 3,
        name: "deadline_completed",
        apply: migration_v3,
    },
    Migration {
        version: 4,
        name: "task_fields_and_deadline_repeat",
        apply: migration_v4,
    },
    Migration {
        version: 5,
        name: "session_event_attribution",
        apply: migration_v5,
    },
    Migration {
        version: 6,
        name: "normalize_timestamps_to_utc_z",
        apply: migration_v6,
    },
    Migration {
        version: 7,
        name: "notification_history",
        apply: migration_v7,
    },
    Migration {
        version: 8,
        name: "clipboard_history",
        apply: migration_v8,
    },
    Migration {
        version: 9,
        name: "net_traffic_daily",
        apply: migration_v9,
    },
    Migration {
        version: 10,
        name: "clipboard_files",
        apply: migration_v10,
    },
    Migration {
        version: 11,
        name: "interruption_started_at_index",
        apply: migration_v11,
    },
    Migration {
        version: 12,
        name: "task_external_refs",
        apply: migration_v12,
    },
    Migration {
        version: 13,
        name: "tasks_sort_order_index",
        apply: migration_v13,
    },
    Migration {
        version: 14,
        name: "todoist_outbox",
        apply: migration_v14,
    },
    Migration {
        version: 15,
        name: "drop_dead_tags_table",
        apply: migration_v15,
    },
];

/// Migration v3: add the `completed` flag to deadlines so a DDL can be marked
/// done and moved to the bottom of the list.
pub fn migration_v3(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        r#"
        ALTER TABLE deadlines ADD COLUMN completed INTEGER NOT NULL DEFAULT 0;
        "#,
    )?;
    Ok(())
}

/// Migration v4 (W-043/045/046/049): tasks gain due/priority/tags/sort_order
/// so the todo list can absorb DDL-style scenarios; deadlines gain the
/// multi-tier reminder ledger (`notified_tiers`, JSON array) and a `repeat`
/// rule for recurring deadlines.
pub fn migration_v4(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        r#"
        ALTER TABLE tasks ADD COLUMN due_at TEXT NOT NULL DEFAULT '';
        ALTER TABLE tasks ADD COLUMN priority INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE tasks ADD COLUMN tags TEXT NOT NULL DEFAULT '[]';
        ALTER TABLE tasks ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0;

        ALTER TABLE deadlines ADD COLUMN notified_tiers TEXT NOT NULL DEFAULT '[]';
        ALTER TABLE deadlines ADD COLUMN repeat TEXT NOT NULL DEFAULT 'none';
        "#,
    )?;
    Ok(())
}

/// Migration v5 (W-051): sessions gain the focus-event attribution columns so
/// analytics can aggregate focus time per task / custom event.
pub fn migration_v5(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        r#"
        ALTER TABLE pomodoro_sessions ADD COLUMN task_id TEXT;
        ALTER TABLE pomodoro_sessions ADD COLUMN event_label TEXT;
        "#,
    )?;
    Ok(())
}

/// Migration v6 (E-1): normalize every stored timestamp to UTC `Z` at
/// millisecond precision. Older rows were produced by `DateTime::to_rfc3339()`
/// which emitted `+00:00` with nanoseconds — a form the frontend's Zod
/// `.datetime()` rejected by default, breaking the export→import round-trip.
///
/// Also applied on every deadline write (`DeadlineRepo::add/update`): the
/// `ORDER BY due_at` string sort only equals time order while the column is
/// single-format, so new rows must not reintroduce `+08:00`/second-precision
/// variants. Unparseable input is stored verbatim (never rejected here).
pub(crate) fn normalize_ts(raw: &str) -> String {
    match chrono::DateTime::parse_from_rfc3339(raw) {
        Ok(dt) => dt
            .with_timezone(&chrono::Utc)
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        Err(_) => raw.to_string(),
    }
}

pub fn migration_v6(conn: &Connection) -> rusqlite::Result<()> {
    let rewrite = |table: &str, col: &str| -> rusqlite::Result<()> {
        let mut stmt = conn.prepare(&format!("SELECT rowid, {col} FROM {table}"))?;
        let rows: Vec<(i64, String)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<Result<Vec<_>, _>>()?;
        drop(stmt);
        for (rowid, value) in rows {
            conn.execute(
                &format!("UPDATE {table} SET {col} = ?1 WHERE rowid = ?2"),
                rusqlite::params![normalize_ts(&value), rowid],
            )?;
        }
        Ok(())
    };

    rewrite("tasks", "created_at")?;
    rewrite("tasks", "due_at")?;
    rewrite("deadlines", "due_at")?;
    rewrite("pomodoro_sessions", "started_at")?;
    rewrite("pomodoro_sessions", "ended_at")?;
    rewrite("pomodoro_interruptions", "started_at")?;
    rewrite("pomodoro_interruptions", "ended_at")?;
    Ok(())
}

/// Migration v7 (DOCK)：通知历史表——Vela 自发通知的留档，供通知中心小组件
/// 回看。`expires_at` 为行级过期锚点（写入时 = created_at + 保留期），与行数
/// 上限一起由 NotificationRepo 在写入路径上顺手清理（见 repositories.rs）。
/// 不进 AppData 备份：14 天保留期的短命数据，恢复旧备份不应复活已过期历史。
pub fn migration_v7(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS notification_history (
            id         TEXT PRIMARY KEY,
            source     TEXT NOT NULL,
            title      TEXT NOT NULL,
            body       TEXT NOT NULL,
            kind       TEXT NOT NULL DEFAULT 'info',
            read       INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            expires_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_notification_history_created_at ON notification_history(created_at);
        CREATE INDEX IF NOT EXISTS idx_notification_history_source ON notification_history(source);
        "#,
    )?;
    Ok(())
}

/// Migration v8 (CLIP)：剪贴板历史表——`AddClipboardFormatListener` 监听入库
/// 的文本/图片条目。`hash` 是内容 SHA-256（仅用于与最新一条比对去重，不做
/// 唯一约束：复制 A→B→A 产生三行是预期行为）；`expires_at` 行级过期锚点
/// （写入时 = created_at + 30 天，刷新时间戳时重算），与 500 行上限一起由
/// ClipboardRepo 在写入路径顺手清理（沿用通知历史 v7 的模式）；置顶行
/// （pinned=1）不参与两种清理。图片内容不入库，落 `%APPDATA%/clip/<id>.png`，
/// 行内只存文件名——清表/删行时由调用方同步删文件。与通知历史同理不进
/// AppData 备份：30 天保留期的短命数据，恢复旧备份不应复活已删历史。
pub fn migration_v8(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS clipboard_history (
            id          TEXT PRIMARY KEY,
            kind        TEXT NOT NULL DEFAULT 'text',
            hash        TEXT NOT NULL,
            preview     TEXT NOT NULL DEFAULT '',
            text        TEXT,
            image_file  TEXT,
            image_w     INTEGER,
            image_h     INTEGER,
            image_bytes INTEGER NOT NULL DEFAULT 0,
            source_app  TEXT,
            pinned      INTEGER NOT NULL DEFAULT 0,
            created_at  TEXT NOT NULL,
            expires_at  TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_clipboard_history_created_at ON clipboard_history(created_at);
        "#,
    )?;
    Ok(())
}

/// Migration v9 (W-153 网络流量历史持久化)：按天累计的本机收发流量表。
/// `day` 为本地日期 `YYYY-MM-DD`（主键，一天一行）；`rx/tx_bytes` 为该日
/// 累计字节数。写入方是 `net_history::TrafficRecorder`（独立线程增量 UPSERT，
/// 与任务/番茄钟等业务数据不同源）。流量统计是用户主动回看的长期数据，
/// 随库备份/导出（保留 366 天，见 TrafficRecorder 清理逻辑）。
pub fn migration_v9(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS net_traffic_daily (
            day       TEXT PRIMARY KEY,
            rx_bytes  INTEGER NOT NULL DEFAULT 0,
            tx_bytes  INTEGER NOT NULL DEFAULT 0
        );
        "#,
    )?;
    Ok(())
}

//
pub fn migration_v10(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        r#"
        ALTER TABLE clipboard_history ADD COLUMN files TEXT;
        "#,
    )?;
    Ok(())
}

/// Migration v11 (C-1)：interruptions 的 started_at 索引。v2 只建了
/// ended_at 索引，而 retention 裁剪 / list_limited / monthly_breakdown 的
/// 排序与过滤都走 started_at——retention 上限扩到 10000 后每次写都做一次
/// 无索引的全表 top-N 排序。
pub fn migration_v11(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        r#"
        CREATE INDEX IF NOT EXISTS idx_interruptions_started_at ON pomodoro_interruptions(started_at);
        "#,
    )?;
    Ok(())
}

/// Migration v12: external task-id mapping (docs/specs/todoist-writeback.md §2.1).
///
/// The one-way mirror only needs the *reverse* direction — a mirrored row
/// carries its remote id inline as `todoist:<id>`. Write-back needs the
/// *forward* direction: rows we pushed up were created locally with a random
/// `uid()`, so the only thing tying them to their Todoist counterpart is this
/// table.
///
/// `UNIQUE(source, external_id)` is the anti-duplication guard, not decoration:
/// a retried push that slipped past the sync-uuid idempotency would otherwise
/// attach one local row to two remote tasks and the mirror would then show the
/// row twice (once per mapping).
pub fn migration_v12(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS task_external_refs (
            local_id    TEXT PRIMARY KEY,
            source      TEXT NOT NULL,
            external_id TEXT NOT NULL,
            created_at  TEXT NOT NULL,
            UNIQUE (source, external_id)
        );
        CREATE INDEX IF NOT EXISTS idx_task_external_refs_local
            ON task_external_refs(local_id);
        "#,
    )?;
    Ok(())
}

//
pub fn migration_v13(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        r#"
        CREATE INDEX IF NOT EXISTS idx_tasks_sort_order ON tasks(sort_order);
        "#,
    )?;
    Ok(())
}

/// Migration v14（P1-03）：Todoist 写队列的持久化 outbox。
///
/// 此前队列只是进程内的 `VecDeque`——离线积压到 500 条后退出/崩溃/自更新，
/// 队列归零，下一轮 poll-wins 用远端旧态把本地改动覆盖回去（用户「勾选自己
/// 弹回来」）。规格承诺的「429/5xx 不丢」只做到了进程内。
///
/// 只建一张表，不改任何既有表：迁移失败可安全回滚，旧库不受影响。
/// `seq` 自增即队列顺序；`uuid` 是 sync 幂等凭据（重发必须复用同一个）；
/// `blocked` 表达「等同键 Create 回填映射」。`inflight` 标记「已取出、结果
/// 未知」——启动恢复时按 pending 重发（网络超时后重发同一 uuid 幂等）。
pub fn migration_v14(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS todoist_outbox (
            seq         INTEGER PRIMARY KEY AUTOINCREMENT,
            uuid        TEXT    NOT NULL,
            local_id    TEXT    NOT NULL,
            kind        TEXT    NOT NULL,
            external_id TEXT,
            payload     TEXT    NOT NULL,
            attempts    INTEGER NOT NULL DEFAULT 0,
            blocked     INTEGER NOT NULL DEFAULT 0,
            inflight    INTEGER NOT NULL DEFAULT 0,
            created_at  TEXT    NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_todoist_outbox_local ON todoist_outbox(local_id);
        "#,
    )?;
    Ok(())
}

/// Migration v15（第四轮候选 10）：删掉 v1 建下、全仓从未读写的 `tags` 表。
///
/// v1 的 `CREATE TABLE tags (id, name)` 是初版数据模型的遗留：任务标签后来
/// 走 `tasks.tags`（TEXT，JSON 数组，见 v4），`tags` 表既没有 `INSERT` 也没有
/// `SELECT`（全仓 `FROM tags` / `INTO tags` 零命中），它唯一的实际作用是让
/// 「用户表」清单里多一张永远为空的表。`DROP TABLE` 只对空表生效时有意义——
/// 该表自建库起无任何写入路径，不存在用户数据丢失面。
///
/// 与 [`reset_app_data`] 的关系：重置清单改为**从 `sqlite_master` 现取**，
/// 这张表删掉后自动从重置面消失，不需要同步改第二处。
pub fn migration_v15(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch("DROP TABLE IF EXISTS tags;")?;
    Ok(())
}

/// 工厂重置**刻意保留**的用户表（其余用户表一律清空，见 [`reset_app_data`]）。
///
/// - `settings`：删哪些键由 `settings_keys::wipes_on_reset` 的类别表逐键决定
///   （C10），整表 `DELETE` 会连「非本应用白名单键」一起抹掉；
/// - `net_traffic_daily`：本机网络采样的长期记录（366 天、与业务数据不同源），
///   且 `net_history::TrafficRecorder` 常驻线程把当日累计值放在内存里，删行会
///   被下一拍按增量重建。用户要清流量史走流量页自身的清空入口。
pub const RESET_KEPT_TABLES: &[&str] = &["settings", "net_traffic_daily"];

/// 是否为重置时保留的表。
fn is_reset_kept(table: &str) -> bool {
    RESET_KEPT_TABLES.contains(&table)
}

/// 用户表清单：`sqlite_master` 里 `type='table'` 且排除 SQLite 内部表
/// （`sqlite_*`，如 `sqlite_sequence`、`sqlite_stat1`）。
///
/// 第四轮候选 10：重置清单与迁移同源的唯一取样点——迁移新增一张表，重置面
/// 自动跟着长；两处手抄清单不再可能对不上。
pub fn user_tables(conn: &Connection) -> DbResult<Vec<String>> {
    let mut stmt = conn.prepare(
        "SELECT name FROM sqlite_master
         WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
         ORDER BY name",
    )?;
    let names = stmt
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(names)
}

/// 工厂重置要清空的表：全部用户表减去 [`RESET_KEPT_TABLES`]。
pub fn reset_target_tables(conn: &Connection) -> DbResult<Vec<String>> {
    Ok(user_tables(conn)?
        .into_iter()
        .filter(|table| !is_reset_kept(table))
        .collect())
}

/// SQL 标识符引用：双引号包裹，内部 `"` 翻倍（SQLite 的标识符转义规则）。
fn quote_ident(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

/// 工厂重置的数据面：清空**全部用户表**，保留 [`RESET_KEPT_TABLES`]。
///
/// 第四轮候选 10：此前这是一段手抄在 `commands.rs` 的 `DELETE FROM ...` 常量
/// （8 条），与 `MIGRATIONS` 各自维护——迁移加表时谁也不会想起同步它，新表的
/// 用户数据会**活着穿过工厂重置**（用户看到的「已重置」是假的）。现在清单从
/// [`user_tables`] 现取，新增表默认落入重置面（默认安全：漏掉「保留」最多多
/// 清一张表，漏掉「清空」则会让重置承诺失效）。
///
/// 表名来自 `sqlite_master`（不是外部输入）且经 [`quote_ident`] 引用，不存在
/// 拼接注入面；仍保留引用是因为表名可能含空格/引号（第三方扩展建的表）。
///
/// 事务由调用方持有（`commands::reset_app_data` 在同一个 `Transaction` 里接着
/// 做 settings 逐键删除，两者必须同生共死）。`execute_batch` 一次提交全部
/// `DELETE`，失败即整批失败。
pub fn reset_app_data(conn: &Connection) -> DbResult<()> {
    let tables = reset_target_tables(conn)?;
    if tables.is_empty() {
        return Ok(());
    }
    let mut sql = String::new();
    for table in &tables {
        sql.push_str("DELETE FROM ");
        sql.push_str(&quote_ident(table));
        sql.push_str(";\n");
    }
    conn.execute_batch(&sql)?;
    // 重置是低频且不可逆的动作，留一行现场便于事后核对「到底清了哪些表」。
    log::info!(
        "factory reset: cleared {} user tables ({})",
        tables.len(),
        tables.join(", ")
    );
    Ok(())
}

/// Convenience helper for tests.
#[cfg(test)]
pub fn in_memory(migrations: &[Migration]) -> DbResult<Connection> {
    let conn = Connection::open_in_memory()?;
    conn.pragma_update(None, "journal_mode", "WAL").ok();
    conn.pragma_update(None, "foreign_keys", "ON")?;
    migrate(&conn, migrations)?;
    Ok(conn)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;

    /// 本二进制认识的最高迁移版本（从表里取，加迁移时不必改断言）。
    fn latest_version() -> i64 {
        MIGRATIONS.iter().map(|m| m.version).max().unwrap_or(0)
    }

    #[test]
    fn applies_migrations_and_records_version() {
        let conn = in_memory(MIGRATIONS).unwrap();
        // 最新一条 = drop_dead_tags_table(v15)。
        assert_eq!(current_version(&conn).unwrap(), latest_version());
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='table'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(count >= 5, "expected at least 5 tables, got {count}");
    }

    #[test]
    fn migration_is_idempotent() {
        let conn = in_memory(MIGRATIONS).unwrap();
        // Re-running should be a no-op.
        migrate(&conn, MIGRATIONS).unwrap();
        assert_eq!(current_version(&conn).unwrap(), latest_version());
    }

    /// R2-06：`sort_order` 必须有索引——`TaskRepo::add/upsert` 每次都取
    /// `MAX(sort_order)`，无索引即整表扫。这里锁死索引存在性与查询计划
    /// （SQLite 的 MIN/MAX 优化在命中索引时不会出现 `SCAN tasks`）。
    #[test]
    fn sort_order_index_exists_and_used() {
        let conn = in_memory(MIGRATIONS).unwrap();
        let idx: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name='idx_tasks_sort_order'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(idx, 1, "tasks(sort_order) 索引必须存在");
        // 预置几行让优化器有选择余地。
        for (i, id) in ["a", "b", "c"].iter().enumerate() {
            conn.execute(
                "INSERT INTO tasks (id, title, completed, created_at, due_at, priority, tags, sort_order)
                 VALUES (?1, 't', 0, '2026-10-26T00:00:00.000Z', '', 0, '[]', ?2)",
                params![id, i as i64],
            )
            .unwrap();
        }
        let plan: String = conn
            .query_row(
                "EXPLAIN QUERY PLAN SELECT MAX(sort_order) FROM tasks",
                [],
                |r| r.get(3),
            )
            .unwrap();
        assert!(
            !plan.to_uppercase().contains("SCAN TASKS"),
            "MAX(sort_order) 不应整表扫，实际计划: {plan}"
        );
    }

    /// RD-10：`user_version` 高于本二进制认识的最新迁移（用户回滚到旧版本）
    /// 必须 fail-closed，而不是静默在陌生 schema 上继续读写。
    #[test]
    fn refuses_database_from_newer_schema() {
        let conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "user_version", 999).unwrap();
        let err = migrate(&conn, MIGRATIONS).expect_err("版本过新必须报错");
        let latest = latest_version();
        match &err {
            DbError::SchemaTooNew { found, supported } => {
                assert_eq!(*found, 999);
                assert_eq!(*supported, latest);
            }
            other => panic!("应返回 SchemaTooNew，实际 {other:?}"),
        }
        // 错误信息必须可直接呈现给用户（带两个版本号 + 处置建议）。
        let msg = err.to_string();
        assert!(
            msg.contains("999") && msg.contains(&latest.to_string()),
            "错误信息: {msg}"
        );
        assert!(msg.contains("升级"), "错误信息应给出处置建议: {msg}");
        // 拒绝发生在任何迁移之前：库不因失败被写脏。
        assert_eq!(current_version(&conn).unwrap(), 999);
        let tables: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='table'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(tables, 0, "不得在拒绝路径上建任何表");
    }

    #[test]
    fn task_external_refs_roundtrip_and_uniqueness() {
        let conn = in_memory(MIGRATIONS).unwrap();
        let insert = |local: &str, ext: &str| {
            conn.execute(
                "INSERT INTO task_external_refs (local_id, source, external_id, created_at)
                 VALUES (?1, 'todoist', ?2, '2026-10-15T00:00:00.000Z')",
                params![local, ext],
            )
        };
        insert("local-a", "ext-1").unwrap();
        // 同一外部 id 不得被两个本地行映射（防重复推送）。
        assert!(insert("local-b", "ext-1").is_err());
        // 不同外部 id 正常。
        insert("local-c", "ext-2").unwrap();

        let found: String = conn
            .query_row(
                "SELECT external_id FROM task_external_refs WHERE local_id = 'local-a'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(found, "ext-1");

        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM task_external_refs", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 2);
    }

    #[test]
    fn settings_roundtrip() {
        let conn = in_memory(MIGRATIONS).unwrap();
        conn.execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2)",
            params!["theme", "dark"],
        )
        .unwrap();
        let v: String = conn
            .query_row(
                "SELECT value FROM settings WHERE key=?1",
                params!["theme"],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(v, "dark");
    }

    /* ---------------- 第四轮候选 10：重置清单与迁移同源 ---------------- */

    /// 某表的行数（`reset_app_data` 的合同断言用）。
    fn count_rows(conn: &Connection, table: &str) -> i64 {
        conn.query_row(
            &format!("SELECT COUNT(*) FROM {}", quote_ident(table)),
            [],
            |r| r.get(0),
        )
        .unwrap()
    }

    /// 给任意用户表插一行探针：列清单取自 `PRAGMA table_info`，只给「NOT NULL
    /// 且无默认值」的列按类型亲和性填值，其余交给 NULL / 默认值。
    ///
    /// 这样做是为了让「重置后清零」能在**全部**用户表上真验证，而不是挑几张
    /// 手写了 INSERT 的表；将来迁移加表，本测试不必跟着改。
    fn insert_probe_row(conn: &Connection, table: &str) {
        let mut stmt = conn
            .prepare(&format!("PRAGMA table_info({})", quote_ident(table)))
            .unwrap();
        let cols: Vec<(String, String, bool, bool)> = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, i64>(3)? != 0,                 // notnull
                    r.get::<_, Option<String>>(4)?.is_some(), // 有默认值
                ))
            })
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        drop(stmt);
        let required: Vec<(String, String)> = cols
            .into_iter()
            .filter(|(_, _, notnull, has_default)| *notnull && !*has_default)
            .map(|(name, decl, _, _)| {
                let upper = decl.to_uppercase();
                let value =
                    if upper.contains("INT") || upper.contains("REAL") || upper.contains("NUM") {
                        "1"
                    } else if upper.contains("BLOB") {
                        "x'00'"
                    } else {
                        "'probe'"
                    };
                (name, value.to_string())
            })
            .collect();
        if required.is_empty() {
            conn.execute(
                &format!("INSERT INTO {} DEFAULT VALUES", quote_ident(table)),
                [],
            )
            .unwrap();
            return;
        }
        let names: Vec<String> = required.iter().map(|(name, _)| quote_ident(name)).collect();
        let values: Vec<&str> = required.iter().map(|(_, v)| v.as_str()).collect();
        conn.execute(
            &format!(
                "INSERT INTO {} ({}) VALUES ({})",
                quote_ident(table),
                names.join(", "),
                values.join(", ")
            ),
            [],
        )
        .unwrap();
    }

    /// 候选 10 的核心合同：重置面 = 全部用户表 − 保留表。
    ///
    /// 此前 `RESET_APP_DATA_SQL` 手抄 8 条 DELETE、`MIGRATIONS` 另有 11 张表
    /// ——两张清单各自维护，新迁移的表会**活着穿过工厂重置**。这里逐表验证：
    /// 每条用户表都先插一行探针，重置后除保留表外必须全为 0 行（探针保证
    /// 「0 行」不是空表的空转断言）。
    #[test]
    fn reset_clears_every_user_table_except_the_kept_ones() {
        let conn = in_memory(MIGRATIONS).unwrap();
        let tables = user_tables(&conn).unwrap();
        // 迁移建的业务表都在清单里（v1 五表 + v7/v8/v9/v12/v14）。
        for expected in [
            "tasks",
            "deadlines",
            "pomodoro_sessions",
            "pomodoro_interruptions",
            "notification_history",
            "clipboard_history",
            "task_external_refs",
            "todoist_outbox",
        ] {
            assert!(
                tables.iter().any(|t| t == expected),
                "用户表清单缺 {expected}: {tables:?}"
            );
        }
        // 保留表名单必须是真实表：拼错的表名等于「静默保留整张表」。
        for kept in RESET_KEPT_TABLES {
            assert!(
                tables.iter().any(|t| t == kept),
                "保留表 {kept} 不存在于用户表清单: {tables:?}"
            );
        }
        // sqlite_master 的内部表不进重置面。
        assert!(
            tables.iter().all(|t| !t.starts_with("sqlite_")),
            "内部表不得进重置面: {tables:?}"
        );
        for table in &tables {
            insert_probe_row(&conn, table);
            assert!(count_rows(&conn, table) >= 1, "{table} 探针行没插进去");
        }

        reset_app_data(&conn).unwrap();

        for table in &tables {
            let rows = count_rows(&conn, table);
            if RESET_KEPT_TABLES.contains(&table.as_str()) {
                assert_eq!(rows, 1, "保留表 {table} 重置后必须仍有行");
            } else {
                assert_eq!(rows, 0, "用户业务表 {table} 重置后必须清空");
            }
        }
        // 清单本身也对得上：重置面不含保留表。
        let targets = reset_target_tables(&conn).unwrap();
        for kept in RESET_KEPT_TABLES {
            assert!(!targets.iter().any(|t| t == kept), "{kept} 不得进重置面");
        }
        assert_eq!(
            targets.len() + RESET_KEPT_TABLES.len(),
            tables.len(),
            "重置面 + 保留表 = 全部用户表"
        );
    }

    /// 迁移新增一张用户表而**没人更新重置清单**时，重置仍必须清掉它——这正是
    /// 旧常量的失效场景。顺带验证表名里的双引号被正确转义（否则 `DELETE`
    /// 语法错误会让整次重置炸掉）。
    #[test]
    fn reset_clears_new_user_table_without_any_list_edit() {
        let conn = in_memory(MIGRATIONS).unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE fresh_feature (id TEXT PRIMARY KEY, blob TEXT NOT NULL);
            INSERT INTO fresh_feature (id, blob) VALUES ('a', 'x');
            CREATE TABLE "odd ""name" (x INTEGER);
            INSERT INTO "odd ""name" (x) VALUES (1);
            INSERT INTO net_traffic_daily (day, rx_bytes, tx_bytes) VALUES ('2026-10-25', 1, 2);
            "#,
        )
        .unwrap();

        let targets = reset_target_tables(&conn).unwrap();
        assert!(
            targets.contains(&"fresh_feature".to_string()),
            "未分类的新用户表应自动进重置面: {targets:?}"
        );

        reset_app_data(&conn).unwrap();

        assert_eq!(count_rows(&conn, "fresh_feature"), 0, "新表必须被自动清空");
        assert_eq!(
            count_rows(&conn, "odd \"name"),
            0,
            "含引号的表名必须被正确引用"
        );
        assert_eq!(
            count_rows(&conn, "net_traffic_daily"),
            1,
            "保留表不受动态清单影响"
        );
    }

    /// v15：v1 建下的 `tags` 表全仓无读写，已在迁移里删除；重置面因此也自动
    /// 少了这一张（同源的好处：不必在两个地方各删一次）。
    #[test]
    fn dead_tags_table_is_dropped_by_v15() {
        let conn = in_memory(MIGRATIONS).unwrap();
        let tables = user_tables(&conn).unwrap();
        assert!(
            !tables.contains(&"tags".to_string()),
            "v15 应删除从未读写的 tags 表: {tables:?}"
        );
        // 旧库（user_version=14）升级路径同样生效。
        let legacy = Connection::open_in_memory().unwrap();
        migrate(&legacy, &MIGRATIONS[..14]).unwrap();
        assert!(user_tables(&legacy).unwrap().contains(&"tags".to_string()));
        migrate(&legacy, MIGRATIONS).unwrap();
        assert!(!user_tables(&legacy).unwrap().contains(&"tags".to_string()));
    }

    /* ---------------- R2-01：打开失败的分类 ---------------- */

    fn sqlite_err(code: i32) -> DbError {
        DbError::Sql(rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(code),
            Some("synthetic".into()),
        ))
    }

    /// 只有 SQLITE_CORRUPT / SQLITE_NOTADB 算「库损坏」，允许归档重建。
    #[test]
    fn corruption_classification_narrows_to_corrupt_and_notadb() {
        // SQLITE_CORRUPT = 11、SQLITE_NOTADB = 26。
        assert!(is_corruption(&sqlite_err(11)));
        assert!(is_corruption(&sqlite_err(26)));
        // 瞬时/环境性错误一律不算损坏——归档重建会让用户看到空库。
        for code in [
            5,  /*BUSY*/
            6,  /*LOCKED*/
            14, /*CANTOPEN*/
            10, /*IOERR*/
            13, /*FULL*/
        ] {
            let e = sqlite_err(code);
            assert!(!is_corruption(&e), "code {code} 不得判为损坏");
            assert!(is_transient(&e), "code {code} 应判为瞬时错误");
        }
        // 损坏与瞬时互斥。
        assert!(!is_transient(&sqlite_err(11)));
        // 版本过新 / 进程内错误：既非损坏也不归档。
        assert!(!is_corruption(&DbError::SchemaTooNew {
            found: 99,
            supported: 13
        }));
        assert!(!is_transient(&DbError::SchemaTooNew {
            found: 99,
            supported: 13
        }));
    }

    /// 真文件：垃圾字节不是 SQLite 库 → 损坏（唯一允许归档重建的情形）。
    #[test]
    fn garbage_database_file_is_classified_as_corruption() {
        let dir = std::env::temp_dir().join(format!("vela-db-corrupt-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("vela.db");
        std::fs::write(&path, b"this is definitely not a sqlite database file").unwrap();
        let err = open_and_migrate(&path, MIGRATIONS).expect_err("垃圾文件必须打开失败");
        assert!(
            is_corruption(&err),
            "应为损坏类错误（SQLITE_NOTADB/CORRUPT），实际 {err:?}"
        );
        assert!(!is_transient(&err));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 真文件：父路径不可建（被普通文件占位）→ 瞬时 IO 错误，绝不是损坏——
    /// 这类失败必须让启动失败/重试，不能把库改名后建空库。
    #[test]
    fn unusable_path_is_classified_as_transient() {
        let dir = std::env::temp_dir().join(format!("vela-db-busy-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let blocker = dir.join("blocker");
        std::fs::write(&blocker, b"x").unwrap();
        // 把普通文件当目录用：create_dir_all 必然失败（NotADirectory / 已存在）。
        let err = open_and_migrate(&blocker.join("vela.db"), MIGRATIONS)
            .expect_err("不可用路径必须打开失败");
        assert!(!is_corruption(&err), "瞬时错误不得判为损坏，实际 {err:?}");
        assert!(is_transient(&err), "应判为瞬时错误，实际 {err:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// R2-04：`checkpoint()` 读回 `(busy, log, checkpointed)` 结果行并截断 WAL。
    /// 此前走 `execute_batch` 丢掉结果行，`busy=1`（有活跃读者）完全静默。
    #[test]
    fn checkpoint_truncates_wal_on_a_real_database() {
        let dir = std::env::temp_dir().join(format!("vela-db-ckpt-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("vela.db");
        let conn = open_and_migrate(&path, MIGRATIONS).unwrap();
        conn.execute_batch(
            "CREATE TABLE t (x INTEGER);
             INSERT INTO t
             WITH RECURSIVE c(value) AS (
                SELECT 1 UNION ALL SELECT value + 1 FROM c WHERE value < 500
             )
             SELECT value FROM c;",
        )
        .unwrap();
        checkpoint(&conn);
        // 无读者在场：TRUNCATE 应把 -wal 截回 0 字节（或干脆不存在）。
        let mut wal = path.clone().into_os_string();
        wal.push("-wal");
        if let Ok(md) = std::fs::metadata(std::path::PathBuf::from(wal)) {
            assert_eq!(md.len(), 0, "-wal 应被截断为 0 字节");
        }
        // 幂等可重入（重复调用不 panic）。
        checkpoint(&conn);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
