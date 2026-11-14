//! System 域行级仓储：剪贴板历史。

use rusqlite::{params, Connection};
use uuid::Uuid;

use crate::db::{DbError, DbResult};
use crate::models::ClipboardEntry;
use crate::shared::repository_support::{escape_like, trunc_field as truncate};

/// CLIP（剪贴板历史）：剪贴板留档仓储。与通知历史同一治理模式——短命数据
/// （默认保留 30 天、最多 500 行），清理在写入路径顺手执行；不同点：
///  - **去重置顶**：新内容与**最新一条**（按 created_at）哈希相同时不新增，
///    只刷新其时间戳与过期锚点（复制同一内容 / 从历史回写都命中此路）；
///  - **置顶保护**：pinned 行既不过期也不被 LRU 裁掉；上限只对非置顶行计数；
///  - **图片文件外置**：删行只删 DB 记录，返回被删行引用的文件名，由调用方
///    删文件（仓储不碰文件系统，保持可用内存库单测）。
pub struct ClipboardRepo;

/// 非置顶行数上限：超出后按 created_at 保留最新的 N 条。
pub const CLIPBOARD_HISTORY_CAP: i64 = 500;
/// 保留天数：expires_at = created_at + N 天（置顶行忽略）。
pub const CLIPBOARD_RETENTION_DAYS: i64 = 30;

/// 待入库的剪贴板内容（监听线程组装；不经 IPC）。
#[derive(Debug, Clone)]
pub struct NewClipboardEntry {
    /// "text" | "image" | "files"。
    pub kind: String,
    /// 内容 SHA-256 十六进制（去重键）。
    pub hash: String,
    pub preview: String,
    pub text: Option<String>,
    pub image_file: Option<String>,
    pub image_w: Option<i64>,
    pub image_h: Option<i64>,
    pub image_bytes: i64,
    //
    pub files: Option<String>,
    pub source_app: Option<String>,
}

/// `record` 的结果：`inserted=false` 表示命中去重、只刷新了时间戳；
/// `orphaned_images` 是本次**应当由调用方删除**的图片文件名——既包括顺手
/// 清理裁掉的旧行所引用的文件，也包括去重命中时本次刚写、最终无人引用
/// 的那一份（P2-19；仓储不碰文件系统，保持可用内存库单测）。
#[derive(Debug, Clone)]
pub struct ClipboardRecordOutcome {
    pub entry: ClipboardEntry,
    pub inserted: bool,
    pub orphaned_images: Vec<String>,
}

/// 全列（`get` / restore / 删除回读用，含全文）。
const CLIP_COLUMNS: &str =
    "id, kind, preview, text, image_file, image_w, image_h, image_bytes, files, source_app, pinned, created_at";

/// 列表列（`list` / `list_recent` 用）：全文不下发（P2：此前 200+ 条 × 每行
/// 至多 512KB 的 text 随每次复制刷新全量过 IPC，而前端只拿它数行数），第 4
/// 列置 NULL，行数由 SQL 现算补齐（与前端旧 lineCountOf 同口径：\n 计数、
/// 结尾换行不补、空串为 0）。
const CLIP_SUMMARY_COLUMNS: &str = "id, kind, preview, NULL, image_file, image_w, image_h, image_bytes, files, source_app, pinned, created_at, \
    CASE WHEN text IS NULL OR text = '' THEN 0 \
     ELSE LENGTH(text) - LENGTH(REPLACE(text, CHAR(10), '')) \
          + (CASE WHEN SUBSTR(text, -1) = CHAR(10) THEN 0 ELSE 1 END) END";

/// 文本行数（与前端旧 lineCountOf 同口径）：\n 计数 +（结尾非换行时）1；
/// 空串 / None 为 0。`get` 全文路径在 Rust 侧现算（纯函数，单测覆盖）。
pub(crate) fn count_lines(text: Option<&str>) -> i64 {
    let Some(t) = text else { return 0 };
    if t.is_empty() {
        return 0;
    }
    let n = t.matches('\n').count() as i64;
    if t.ends_with('\n') {
        n
    } else {
        n + 1
    }
}

impl ClipboardRepo {
    fn now_pair() -> (String, String) {
        let now = chrono::Utc::now();
        (
            now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            (now + chrono::Duration::days(CLIPBOARD_RETENTION_DAYS))
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        )
    }

    fn row_to_entry(r: &rusqlite::Row<'_>) -> rusqlite::Result<ClipboardEntry> {
        let text: Option<String> = r.get(3)?;
        Ok(ClipboardEntry {
            id: r.get(0)?,
            kind: r.get(1)?,
            preview: r.get(2)?,
            text_lines: count_lines(text.as_deref()),
            text,
            image_file: r.get(4)?,
            image_w: r.get(5)?,
            image_h: r.get(6)?,
            image_bytes: r.get(7)?,
            files: r.get(8)?,
            source_app: r.get(9)?,
            pinned: r.get::<_, i64>(10)? != 0,
            created_at: r.get(11)?,
        })
    }

    /// 列表路径的行映射：text 恒为 None，行数读第 13 列（SQL 现算）。
    fn row_to_entry_summary(r: &rusqlite::Row<'_>) -> rusqlite::Result<ClipboardEntry> {
        Ok(ClipboardEntry {
            id: r.get(0)?,
            kind: r.get(1)?,
            preview: r.get(2)?,
            text: None,
            text_lines: r.get(12)?,
            image_file: r.get(4)?,
            image_w: r.get(5)?,
            image_h: r.get(6)?,
            image_bytes: r.get(7)?,
            files: r.get(8)?,
            source_app: r.get(9)?,
            pinned: r.get::<_, i64>(10)? != 0,
            created_at: r.get(11)?,
        })
    }

    /// 单行读取（不存在为 None）。
    pub fn get(conn: &Connection, id: &str) -> DbResult<Option<ClipboardEntry>> {
        let mut stmt = conn.prepare(&format!(
            "SELECT {CLIP_COLUMNS} FROM clipboard_history WHERE id = ?1"
        ))?;
        let mut rows = stmt.query_map(params![id], Self::row_to_entry)?;
        Ok(rows.next().transpose()?)
    }

    /// 最近 N 条（按 created_at 倒序；无关置顶）的 id 与哈希——去重不只比对
    /// 最新一条：A→B→A 序列里第三个 A 哈希 ≠ 最新 B，此前再次 INSERT 入史
    /// （P3，A-B-A 重复）。
    fn recent(conn: &Connection, n: i64) -> DbResult<Vec<(String, String)>> {
        let mut stmt = conn.prepare(
            "SELECT id, hash FROM clipboard_history ORDER BY created_at DESC, rowid DESC LIMIT ?1",
        )?;
        let rows = stmt.query_map(params![n], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    /// 入库一条新捕获：与最近若干条哈希相同 → 只刷新时间戳（置顶到最前）；否则
    /// 插入并顺手做过期/超量清理。
    pub fn record(
        conn: &Connection,
        input: &NewClipboardEntry,
    ) -> DbResult<ClipboardRecordOutcome> {
        let kind = normalize_clip_kind(&input.kind);
        for (recent_id, recent_hash) in Self::recent(conn, 50)? {
            if recent_hash == input.hash {
                let entry = Self::touch(conn, &recent_id)?
                    .ok_or_else(|| DbError::Task("clipboard recent row vanished".into()))?;
                return Ok(ClipboardRecordOutcome {
                    entry,
                    inserted: false,
                    // P2-19：去重命中 → 本拍**刚写**的图片文件没有任何行引用
                    // （行仍指向旧文件名），必须交调用方回收，否则 `clip` 目录
                    // 随「重复复制同一张图」线性膨胀（cleanup 只按行引用删，
                    // 永远收不回这份）。
                    orphaned_images: input.image_file.iter().cloned().collect(),
                });
            }
        }
        let (created_at, expires_at) = Self::now_pair();
        let entry = ClipboardEntry {
            id: Uuid::new_v4().to_string(),
            kind: kind.to_string(),
            preview: truncate(&input.preview, 256),
            text_lines: count_lines(input.text.as_deref()),
            text: input.text.clone(),
            image_file: input.image_file.clone(),
            image_w: input.image_w,
            image_h: input.image_h,
            image_bytes: input.image_bytes,
            files: input.files.clone(),
            source_app: input.source_app.as_deref().map(|s| truncate(s, 128)),
            pinned: false,
            created_at,
        };
        /* R2-09：INSERT 与 cleanup 同一事务。此前 cleanup 失败会返回 Err，但
        行已经落库——调用方（clipboard.rs）把 Err 当失败处理，删掉刚写的图片
        文件并丢弃 `orphaned_images`，于是留下一条指向已删文件的剪贴板行，
        且本轮该回收的旧图一张也没回收。回滚后「写入失败」就是真的没写。 */
        let tx = conn.unchecked_transaction()?;
        tx.execute(
            "INSERT INTO clipboard_history (id, kind, hash, preview, text, image_file, image_w, image_h, image_bytes, files, source_app, pinned, created_at, expires_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,0,?12,?13)",
            params![
                entry.id,
                entry.kind,
                input.hash,
                entry.preview,
                entry.text,
                entry.image_file,
                entry.image_w,
                entry.image_h,
                entry.image_bytes,
                entry.files,
                entry.source_app,
                entry.created_at,
                expires_at
            ],
        )?;
        let orphaned_images = Self::cleanup(&tx)?;
        tx.commit()?;
        Ok(ClipboardRecordOutcome {
            entry,
            inserted: true,
            orphaned_images,
        })
    }

    /// 刷新时间戳与过期锚点（去重命中 / 从历史回写剪贴板时把该条顶到最前）。
    pub fn touch(conn: &Connection, id: &str) -> DbResult<Option<ClipboardEntry>> {
        let (created_at, expires_at) = Self::now_pair();
        conn.execute(
            "UPDATE clipboard_history SET created_at = ?1, expires_at = ?2 WHERE id = ?3",
            params![created_at, expires_at, id],
        )?;
        Self::get(conn, id)
    }

    /// 置顶 / 取消置顶。
    pub fn set_pinned(
        conn: &Connection,
        id: &str,
        pinned: bool,
    ) -> DbResult<Option<ClipboardEntry>> {
        conn.execute(
            "UPDATE clipboard_history SET pinned = ?1 WHERE id = ?2",
            params![if pinned { 1 } else { 0 }, id],
        )?;
        Self::get(conn, id)
    }

    /// 列表：置顶在前，其余按时间倒序；`query` 非空时对 preview / 全文做
    /// 大小写不敏感（ASCII）子串匹配，`%`/`_` 按字面转义。查询词本身是类型
    /// 词（「图片 / image / 文件 / files …」）时对应 kind 的行也算命中——
    /// 图片行 preview 为空串，不过滤就整类被搜索隐掉。全文只参与 LIKE 匹配，
    /// 不随行列下发（见 CLIP_SUMMARY_COLUMNS）。
    pub fn list(
        conn: &Connection,
        query: Option<&str>,
        limit: i64,
    ) -> DbResult<Vec<ClipboardEntry>> {
        let limit = if limit <= 0 {
            CLIPBOARD_HISTORY_CAP * 2
        } else {
            limit
        };
        let q = query.map(str::trim).filter(|q| !q.is_empty());
        match q {
            None => {
                let mut stmt = conn.prepare(&format!(
                    "SELECT {CLIP_SUMMARY_COLUMNS} FROM clipboard_history ORDER BY pinned DESC, created_at DESC, rowid DESC LIMIT ?1"
                ))?;
                let rows = stmt.query_map(params![limit], Self::row_to_entry_summary)?;
                Ok(rows.collect::<Result<Vec<_>, _>>()?)
            }
            Some(q) => {
                let pattern = format!("%{}%", escape_like(q));
                let sql = match search_kind_filter(q) {
                    None => format!(
                        "SELECT {CLIP_SUMMARY_COLUMNS} FROM clipboard_history \
                         WHERE preview LIKE ?1 ESCAPE '\\' OR (text IS NOT NULL AND text LIKE ?1 ESCAPE '\\') \
                         ORDER BY pinned DESC, created_at DESC, rowid DESC LIMIT ?2"
                    ),
                    Some(_) => format!(
                        "SELECT {CLIP_SUMMARY_COLUMNS} FROM clipboard_history \
                         WHERE preview LIKE ?1 ESCAPE '\\' OR (text IS NOT NULL AND text LIKE ?1 ESCAPE '\\') OR kind = ?3 \
                         ORDER BY pinned DESC, created_at DESC, rowid DESC LIMIT ?2"
                    ),
                };
                let mut stmt = conn.prepare(&sql)?;
                let rows = match search_kind_filter(q) {
                    Some(kind) => {
                        stmt.query_map(params![pattern, limit, kind], Self::row_to_entry_summary)?
                    }
                    None => stmt.query_map(params![pattern, limit], Self::row_to_entry_summary)?,
                };
                Ok(rows.collect::<Result<Vec<_>, _>>()?)
            }
        }
    }

    /// 最近 N 条（纯 created_at 倒序，置顶不前置）：迷你磁贴的「最近一条」
    /// 视角——置顶是列表浏览语义，不该霸占迷你位。
    pub fn list_recent(conn: &Connection, limit: i64) -> DbResult<Vec<ClipboardEntry>> {
        let mut stmt = conn.prepare(&format!(
            "SELECT {CLIP_SUMMARY_COLUMNS} FROM clipboard_history ORDER BY created_at DESC, rowid DESC LIMIT ?1"
        ))?;
        let rows = stmt.query_map(params![limit], Self::row_to_entry_summary)?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    /// 删单条，返回被删行（调用方据 image_file 删文件）；不存在为 None。
    pub fn delete(conn: &Connection, id: &str) -> DbResult<Option<ClipboardEntry>> {
        let existing = Self::get(conn, id)?;
        if existing.is_some() {
            conn.execute("DELETE FROM clipboard_history WHERE id = ?1", params![id])?;
        }
        Ok(existing)
    }

    /// 清空全部，返回所有被删行引用的图片文件名。
    pub fn clear(conn: &Connection) -> DbResult<Vec<String>> {
        let files = Self::image_files_where(conn, "image_file IS NOT NULL", &[])?;
        conn.execute("DELETE FROM clipboard_history", [])?;
        Ok(files)
    }

    /// 全表行数（单测断言用）。
    #[cfg(test)]
    pub fn count(conn: &Connection) -> DbResult<i64> {
        Ok(conn.query_row("SELECT COUNT(*) FROM clipboard_history", [], |r| r.get(0))?)
    }

    /// 按条件取图片文件（画廊用）。
    ///
    /// # SAFETY / 注入边界（第十一轮审查 Q-22）
    ///
    /// `where_clause` 会被**原样拼进 SQL 文本**，不是参数绑定。因此调用方
    /// **必须**只传模块内的字面量常量或由字面量 `concat!` 得到的片段，
    /// 绝不可把任何用户输入、路径、文件名放进它——那将直接构成 SQL 注入。
    ///
    /// 现状：三处调用方传入的都是模块内常量（见下方各 `where_clause:` 实参），
    /// 故当前**无注入**。本注释把这条隐式契约显式化——此前签名
    /// （`where_clause: &str` + 独立 `args`）使 SQL 结构与参数分离，未来若有人
    /// 传入含用户输入的片段即成注入点，而编译器不会报任何错。
    ///
    /// 若日后条件需要参数化，改用闭包（`impl FnOnce() -> (&'static str, Vec<Box<dyn ToSql>>)`）
    /// 或枚举，不要放宽这条约定。
    fn image_files_where(
        conn: &Connection,
        where_clause: &str,
        args: &[&dyn rusqlite::ToSql],
    ) -> DbResult<Vec<String>> {
        let mut stmt = conn.prepare(&format!(
            "SELECT image_file FROM clipboard_history WHERE {where_clause}"
        ))?;
        let rows = stmt.query_map(args, |r| r.get::<_, Option<String>>(0))?;
        Ok(rows
            .collect::<Result<Vec<_>, _>>()?
            .into_iter()
            .flatten()
            .collect())
    }

    /// 过期 + 超量清理（均跳过置顶行），返回被清理行引用的图片文件名。
    /// 超量：非置顶行按 created_at 倒序保留前 N 条，其余删除；行数 ≤ N 时子
    /// 查询覆盖全部非置顶行，NOT IN 为空集等价 no-op。
    /// G-8：跨日翻转也会调（写路径顺手清理之外的兜底），pub(crate)。
    pub(crate) fn cleanup(conn: &Connection) -> DbResult<Vec<String>> {
        let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let mut orphaned = Self::image_files_where(
            conn,
            "pinned = 0 AND expires_at < ?1 AND image_file IS NOT NULL",
            &[&now],
        )?;
        conn.execute(
            "DELETE FROM clipboard_history WHERE pinned = 0 AND expires_at < ?1",
            params![now],
        )?;
        let overflow_clause = "pinned = 0 AND id NOT IN (SELECT id FROM clipboard_history WHERE pinned = 0 ORDER BY created_at DESC, rowid DESC LIMIT ?1)";
        orphaned.extend(Self::image_files_where(
            conn,
            &format!("{overflow_clause} AND image_file IS NOT NULL"),
            &[&CLIPBOARD_HISTORY_CAP],
        )?);
        conn.execute(
            &format!("DELETE FROM clipboard_history WHERE {overflow_clause}"),
            params![CLIPBOARD_HISTORY_CAP],
        )?;
        Ok(orphaned)
    }
}

/// kind 白名单：未知值回落 text（列表按文本渲染，最保守）。
fn normalize_clip_kind(kind: &str) -> &'static str {
    match kind {
        "image" => "image",
        //
        "files" => "files",
        _ => "text",
    }
}

/// 搜索词 → 类型过滤（大小写不敏感，中文 / 英文别名）：图片行 preview 为空、
/// 文件行 preview 只有文件名——纯内容匹配搜不到「所有截图」这类意图，查询词
/// 本身是类型词时把整类 kind 拉回来。
fn search_kind_filter(q: &str) -> Option<&'static str> {
    match q.trim().to_lowercase().as_str() {
        "图片" | "image" | "img" | "photo" | "照片" | "截图" | "screenshot" => Some("image"),
        "文件" | "files" | "file" | "文件夹" | "folder" => Some("files"),
        _ => None,
    }
}
