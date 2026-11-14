//! 滚动备份：每日一份完整 SQLite 快照（JSON 线协议经 import_data 落库），
//! Rust 侧按天去重并清理过期文件；由托盘/启动路径调用。
use std::fs;
use std::path::{Path, PathBuf};

use chrono::Local;
use serde::Serialize;
use ts_rs::TS;

use crate::db::{DbError, DbResult};

/// Number of rolling backups to keep on disk.
const KEEP: usize = 30;

/// P2-10：写盘临时文件的进程内序号（配合 pid 保证同一秒内多次备份不撞名）。
static TMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Backup file names carry the app brand. Old installs wrote "focus-desk-…";
/// both prefixes are recognized so existing snapshots stay listable/restorable.
/// 必须以 .json 结尾：进程在写 tmp 与 rename 之间被杀会留下 "vela-….json.tmp"，
/// 若只按前缀判定，残件会混进恢复列表并被 prune 计入保留配额，挤掉真实备份。
fn is_backup_name(name: &str) -> bool {
    (name.starts_with("vela-") || name.starts_with("focus-desk-")) && name.ends_with(".json")
}

/// E-10 对齐：列表/去重路径的 created_at 从文件 mtime 推导（UTC+Z）。
/// mtime 不可得（文件被并发删除等极端情况）返回 epoch-0 而非空串——空串
/// 会被前端 `new Date("")` 解析成 Invalid Date。
fn backup_created_at(path: &Path) -> String {
    path.metadata()
        .ok()
        .and_then(|m| m.modified().ok())
        .map(|t| {
            chrono::DateTime::<chrono::Utc>::from(t)
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
        })
        .unwrap_or_else(|| {
            chrono::DateTime::<chrono::Utc>::from_timestamp(0, 0)
                .unwrap_or_default()
                .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
        })
}

#[derive(Debug, Clone, Serialize, TS)]
#[ts(export, export_to = "../../src/types/bindings/")]
pub struct BackupInfo {
    pub name: String,
    pub path: String,
    pub created_at: String,
}

pub fn backups_dir(app: &tauri::AppHandle) -> PathBuf {
    // 解析失败时不能静默落到当前工作目录（便携/服务方式拉起时可能是系统
    // 目录或网络盘，且多副本分散难排查）；退到用户临时目录并大声告警。
    match crate::vela_data_dir(app) {
        Ok(dir) => dir.join("backups"),
        Err(e) => {
            log::error!("app_data_dir resolve failed, falling back to temp dir: {e}");
            std::env::temp_dir()
                .join("com.cleanroom.focusdesk")
                .join("backups")
        }
    }
}

/// Creates a daily rolling backup. The DB lock is only held by the caller for
/// the read-only export; serialization + disk write happen here after the lock
/// is released (the JSON can still reach several MB once sessions accumulate,
/// even compact-serialized).
///
/// P2-02：去重策略由 [`BackupWriteOptions`] 决定——手动「立即备份」用
/// [`BackupWriteOptions::manual`]（强制新写，否则当天已有快照时会直接复用旧
/// 文件却提示「备份完成」，数据损坏后恢复会无声回退数小时），自动链路用
/// [`BackupWriteOptions::automatic`]（按日去重，保持「每日一份」语义）。
/// 返回值里的 `created_at` 一律取**落盘文件的真实 mtime**，与 `list_backups`
/// 同源，前端据此展示 / 提示不会与磁盘事实不符。
pub fn write_backup(
    app: &tauri::AppHandle,
    data: &crate::models::AppData,
    opts: BackupWriteOptions,
) -> DbResult<BackupInfo> {
    let dir = backups_dir(app);
    fs::create_dir_all(&dir)?;

    let now = Local::now();
    let date_prefix = now.format("%Y%m%d").to_string();
    let existing = today_backup(&dir, &date_prefix)?;
    if !should_write(existing.as_ref(), opts) {
        // 去重命中：复用当日最新一份（窗口内且非强制）。
        if let Some(existing) = existing {
            return Ok(existing);
        }
    }

    let name = format!("vela-{}.json", now.format("%Y%m%d-%H%M%S"));
    let path = dir.join(&name);
    // G1（备份体积治理）：紧凑序列化取代 to_string_pretty。sessions 累积后
    // 单份全量备份曾达数十 MB × KEEP=30，pretty 的缩进/换行占其中约 30-40%
    // 纯空白字节。无损性：仍以 '}' 结尾（looks_complete 的尾字节判定不受
    // 影响），恢复端 serde / JSON.parse 对空白格式无感；today_backup /
    // prune 只比较文件名，同样不受影响。压缩/分卷需产品决策，暂不做。
    let json = serde_json::to_string(&data)
        .map_err(|e| DbError::Io(std::io::Error::new(std::io::ErrorKind::InvalidData, e)))?;
    // R2（审计）：先写临时文件再原子改名。直接 fs::write 目标时进程中途被杀
    // 会留下截断 JSON，today_backup 按日期去重会把当天判为"已备份"，导致
    // 自动备份静默丢失；坏文件还会混进恢复列表。
    //
    // P2-10：tmp 名必须唯一。两个入口（设置页「立即备份」与自动任务）在同
    // 一秒触发时，旧实现共用 `<name>.tmp` ——先写者还没 rename，后写者就以
    // truncate 打开同一文件，两边交错写入得到坏 JSON；rename 后当天又被判为
    // 「已备份」，**当天不再重备**。加 pid + 进程内序号，并以 `create_new`
    // （O_EXCL）打开：撞名即报错而非静默覆盖。
    //
    // P2-3：tmp 落盘必须 fsync——write_all + rename 之间数据可能仍在 OS 缓冲
    // 里，掉电/崩溃会留下「已改名但内容截断」的正式备份。
    let tmp_path = dir.join(format!(
        "{name}.{}-{}.tmp",
        std::process::id(),
        TMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    ));
    {
        use std::io::Write;
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)?;
        f.write_all(json.as_bytes())?;
        f.sync_all()?;
    }
    // 清理历史版本/被杀进程留下的陈旧残件，避免它们永久滞留目录。
    // P3-7（第三轮审查修复）：清理条件与 is_backup_name 的双前缀口径对齐——
    // 旧版本写的 `focus-desk-*.json.tmp` 残件同样要清，否则升级后它们在
    // 备份目录里永久滞留（不匹配 vela- 前缀永不命中此分支）。
    // RD-06：清理带存活期闸门（见 clean_stale_tmp_files）——并发备份方正在
    // 写的 tmp 不允许被这一侧删掉。
    clean_stale_tmp_files(&dir, &tmp_path);
    // RD-07：发布正式备份走统一的覆盖式改名（Windows 上 MoveFileExW +
    // WRITE_THROUGH），与 storage_util::write_text_atomic 同一实现。
    crate::storage_util::replace_file(&tmp_path, &path)?;
    log::info!("created backup {}", name);

    prune(&dir)?;
    Ok(BackupInfo {
        name,
        path: path.to_string_lossy().to_string(),
        // E-10: metadata timestamp must be UTC+Z to match repositories.rs, so
        // frontend date parsing never mixes timezone bases. P2-02：直接读刚落盘
        // 文件的 mtime（而非 `Utc::now()`），与 `list_backups` / 去重分支同源。
        created_at: backup_created_at(&path),
    })
}

/// 写备份的策略（P2-02）：手动入口与自动链路共用同一实现，仅这两个参数不同。
#[derive(Debug, Clone, Copy)]
pub struct BackupWriteOptions {
    /// true = 忽略去重窗口，强制新写一份（手动「立即备份」）。
    pub force: bool,
    /// 去重窗口：窗口内已有完整备份即复用。自动链路按日（24h）。
    pub dedupe_window: std::time::Duration,
}

/// 自动链路的去重窗口 = 一天（与「每日滚动备份」语义一致）。
pub const DAILY_DEDUPE_WINDOW: std::time::Duration = std::time::Duration::from_secs(24 * 60 * 60);

impl BackupWriteOptions {
    /// 手动「立即备份」：必须产出**新**快照（当天已有备份也照写）。
    pub fn manual() -> Self {
        Self {
            force: true,
            dedupe_window: DAILY_DEDUPE_WINDOW,
        }
    }

    /// 自动链路（启动 / 托盘）：按日去重。
    pub fn automatic() -> Self {
        Self {
            force: false,
            dedupe_window: DAILY_DEDUPE_WINDOW,
        }
    }
}

/// 是否需要新写一份（纯判定，单测覆盖）：强制写恒 true；否则当日已有备份
/// 且其真实 mtime 仍在去重窗口内 → 复用（false）。
fn should_write(existing: Option<&BackupInfo>, opts: BackupWriteOptions) -> bool {
    if opts.force {
        return true;
    }
    match existing {
        None => true,
        Some(info) => !within_dedupe_window(Path::new(&info.path), opts.dedupe_window),
    }
}

/// 备份文件的 mtime 是否落在去重窗口内。mtime 不可得 / 晚于当前时刻（时钟
/// 回拨）一律视为「不在窗口内」——宁可多写一份，也不拿一份无法证明新鲜的
/// 快照去冒充「刚刚完成的备份」。
fn within_dedupe_window(path: &Path, window: std::time::Duration) -> bool {
    path.metadata()
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|mtime| std::time::SystemTime::now().duration_since(mtime).ok())
        .is_some_and(|age| age <= window)
}

/// P3-7（第三轮审查修复）：清掉目录里**陈旧**的写盘残件（双前缀 `.json.tmp`，
/// 与 is_backup_name 的品牌前缀口径一致——legacy `focus-desk-*` 残件在只认
/// `vela-` 前缀的旧实现里永久滞留）。`keep` 是本轮正在写的 tmp 文件名，
/// 不在清理之列（rename 紧随其后）。
///
/// RD-06：只按文件名判 stale 会删掉**并发写入方正在用的 tmp**（「立即备份」
/// 与自动备份同秒触发时，后者 rename 撞 ENOENT 被误报为「备份失败」）。
/// 判据与 storage_util 的写前清理同一口径（[`tmp_is_in_flight`] / 60s）：
/// 年轻 = 在途，不删；越过窗口 = 无主残件，清掉。
fn clean_stale_tmp_files(dir: &Path, keep: &Path) {
    clean_stale_tmp_files_older_than(dir, keep, crate::storage_util::STALE_TMP_AGE);
}

/// [`clean_stale_tmp_files`] 的可注入阈值版本（单测用零阈值验前缀/keep 语义）。
fn clean_stale_tmp_files_older_than(dir: &Path, keep: &Path, min_age: std::time::Duration) {
    let now = std::time::SystemTime::now();
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.filter_map(|e| e.ok()) {
            let n = entry.file_name().to_string_lossy().to_string();
            // P2-10：tmp 名现在是 `vela-….json.<pid>-<seq>.tmp`，后缀不再是
            // `.json.tmp`——按「以 .tmp 结尾」判定，避开本轮正在写的那个。
            let is_stale_tmp = (n.starts_with("vela-") || n.starts_with("focus-desk-"))
                && n.ends_with(".tmp")
                && entry.path() != keep;
            if !is_stale_tmp {
                continue;
            }
            // RD-06 存活期闸门：mtime 太新 = 可能是并发写入方的在途 tmp。
            let modified = entry.metadata().and_then(|m| m.modified()).ok();
            if crate::storage_util::tmp_is_in_flight(modified, now, min_age) {
                continue;
            }
            best_effort!("清理陈旧备份残件", fs::remove_file(entry.path()));
        }
    }
}

/// R2（审计）：廉价完整性探测——JSON 备份以 '}' 结尾。只读末尾 1 字节，
/// 用于把历史版本留下的截断文件排除出"当日已备份"判定。
fn looks_complete(path: &Path) -> bool {
    use std::io::{Read, Seek, SeekFrom};
    let Ok(mut f) = fs::File::open(path) else {
        return false;
    };
    if f.seek(SeekFrom::End(-1)).is_err() {
        return false;
    }
    let mut buf = [0u8; 1];
    f.read_exact(&mut buf).is_ok() && buf[0] == b'}'
}

/// 同日已存在完整备份时返回其中文件名时间戳最新的一份（去重依据）。
fn today_backup(dir: &Path, date_prefix: &str) -> DbResult<Option<BackupInfo>> {
    // 同日多份时必须取文件名时间戳最大者；read_dir 顺序不定，"最后读到"
    // 不保证是最新，会把旧备份当作"今天已备份"而跳过写入。
    let mut latest: Option<BackupInfo> = None;
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().to_string();
        if is_backup_name(&name)
            && name.contains(date_prefix)
            // R2（审计）：截断的旧备份（历史版本非原子写入遗留）不能当作
            // "今天已备份"的证据，否则当天自动备份会被静默跳过。
            && looks_complete(&entry.path())
            && latest
                .as_ref()
                .is_none_or(|l| cmp_backup_names(&name, &l.name) == std::cmp::Ordering::Greater)
        {
            latest = Some(BackupInfo {
                name,
                path: entry.path().to_string_lossy().to_string(),
                created_at: backup_created_at(&entry.path()),
            });
        }
    }
    Ok(latest)
}

/// P2-4：从备份文件名解析内嵌时间戳段（`%Y%m%d-%H%M%S`，如
/// "vela-20260813-120000.json" → "20260813-120000"）。品牌前缀（vela- /
/// focus-desk-）不同时字符串序会误判新旧，排序与同日比较必须用时间戳本身；
/// 段形如 8 位数字 + '-' + 6 位数字才算解析成功。
fn backup_timestamp(name: &str) -> Option<String> {
    let stem = name.strip_suffix(".json")?;
    // 先剥品牌前缀再取时间戳段（"focus-desk-" 自身含 '-'，不能取首个 '-'）。
    let rest = stem
        .strip_prefix("vela-")
        .or_else(|| stem.strip_prefix("focus-desk-"))?;
    let (date, time) = rest.split_once('-')?;
    let ok = date.len() == 8
        && time.len() == 6
        && date.bytes().all(|b| b.is_ascii_digit())
        && time.bytes().all(|b| b.is_ascii_digit());
    ok.then(|| rest.to_string())
}

/// P2-4：备份文件名比较——两侧都能解析出时间戳时按时间戳比，否则回退
/// 文件名字符串序（与旧行为一致，保证全序确定）。
fn cmp_backup_names(a: &str, b: &str) -> std::cmp::Ordering {
    match (backup_timestamp(a), backup_timestamp(b)) {
        (Some(ta), Some(tb)) => ta.cmp(&tb),
        _ => a.cmp(b),
    }
}

fn file_name_of(p: &Path) -> String {
    p.file_name()
        .and_then(|n| n.to_str())
        .unwrap_or_default()
        .to_string()
}

fn prune(dir: &Path) -> DbResult<()> {
    // 只清理本应用自己写的备份：目录里用户误放或其它工具产生的 .json
    // 不属于滚动备份，静默删除等于破坏用户数据。
    let mut files: Vec<PathBuf> = fs::read_dir(dir)?
        .filter_map(|e| e.ok())
        .map(|e| e.path())
        .filter(|p| is_backup_name(&file_name_of(p)))
        .collect();
    // F1/P2-4：截断/不完整的残件（历史版本非原子写遗留）既不能恢复，也不该
    // 占用滚动保留配额（挤掉真实备份）——但 looks_complete 只是「末字节是
    // '}'」的廉价探测，用户手工编辑过的合法备份（截尾空白/无收尾换行等）
    // 可能被误判「不完整」，直接删除等于误删用户数据。改为追加 `.incomplete`
    // 后缀隔离：隔离件不以 .json 结尾、不再匹配 is_backup_name，既不进恢复
    // 列表也不占配额，用户可手工去后缀找回。list_backups 的 looks_complete
    // 过滤维持不变（两边列举语义保持一致）。rename 失败仅留痕（文件可能被
    // 独占），此时它仍以原名残留、下轮 prune 重试。
    files.retain(|p| {
        if looks_complete(p) {
            true
        } else {
            let mut quarantined = p.clone().into_os_string();
            quarantined.push(".incomplete");
            // RD-07：覆盖式改名（隔离名已存在时以本次为准），走统一实现。
            if let Err(e) = crate::storage_util::replace_file(p, Path::new(&quarantined)) {
                log::warn!(
                    "prune: failed to quarantine incomplete {}: {e}",
                    p.display()
                );
            }
            false
        }
    });
    // P2-4：按文件名内嵌时间戳排序（跨品牌前缀时字符串序会误删新备份）。
    files.sort_by(|a, b| cmp_backup_names(&file_name_of(a), &file_name_of(b)));
    while files.len() > KEEP {
        let oldest = files.remove(0);
        if let Err(e) = fs::remove_file(&oldest) {
            // 文件被占用等场景：静默吞掉会导致每天重试永不收敛，必须留痕。
            log::warn!("prune: failed to remove {}: {e}", oldest.display());
        }
    }
    Ok(())
}

/// Lists existing backups, newest first.
pub fn list_backups(app: &tauri::AppHandle) -> DbResult<Vec<BackupInfo>> {
    let dir = backups_dir(app);
    if !dir.exists() {
        return Ok(vec![]);
    }
    let mut infos = Vec::new();
    for entry in fs::read_dir(&dir)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().to_string();
        if !is_backup_name(&name) {
            continue;
        }
        // P2-3：截断/不完整的文件不进恢复列表（looks_complete 与 prune /
        // today_backup 同口径），避免用户选中坏文件恢复失败。
        if !looks_complete(&entry.path()) {
            continue;
        }
        infos.push(BackupInfo {
            name,
            path: entry.path().to_string_lossy().to_string(),
            created_at: backup_created_at(&entry.path()),
        });
    }
    // P2-4：新→旧按文件名内嵌时间戳排（跨品牌前缀时字符串序会误排）。
    infos.sort_by(|a, b| cmp_backup_names(&b.name, &a.name));
    Ok(infos)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// P2-02：手动「立即备份」必须强制新写（当天已有备份也照写），自动链路
    /// 仍按日去重；去重窗口按**真实 mtime** 判定，过期快照不再冒充「刚备份」。
    #[test]
    fn manual_backup_forces_new_write_automatic_dedupes_by_day() {
        let dir = std::env::temp_dir().join(format!("fd-backup-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let name = "vela-20260813-120000.json";
        let path = dir.join(name);
        fs::write(&path, "{}").unwrap();
        let existing = BackupInfo {
            name: name.to_string(),
            path: path.to_string_lossy().to_string(),
            created_at: backup_created_at(&path),
        };

        // 无当日备份：任何策略都写。
        assert!(should_write(None, BackupWriteOptions::automatic()));
        assert!(should_write(None, BackupWriteOptions::manual()));

        // 刚写的同日备份：自动链路复用（不重复落盘）。
        assert!(
            !should_write(Some(&existing), BackupWriteOptions::automatic()),
            "自动链路按日去重"
        );
        // 手动入口：强制新写（否则「立即备份」复用旧快照却提示「备份完成」）。
        assert!(
            should_write(Some(&existing), BackupWriteOptions::manual()),
            "手动入口必须强制新写"
        );
        assert!(BackupWriteOptions::manual().force);

        // 同一份文件但 mtime 已过窗口（模拟「今天早上的备份」在 24h 窗口外
        // —— 时钟回拨/跨日边界）：自动链路也要新写。
        let two_days_ago = std::time::SystemTime::now() - std::time::Duration::from_secs(2 * 86400);
        fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(two_days_ago)
            .unwrap();
        assert!(
            should_write(Some(&existing), BackupWriteOptions::automatic()),
            "去重窗口按真实 mtime 判定，过期快照不得复用"
        );
        // mtime 已过窗口 ⟹ 复用分支返回的 created_at 也不是「刚刚」。
        assert_ne!(
            backup_created_at(&path),
            existing.created_at.clone(),
            "mtime 变了"
        );
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn prune_keeps_newest_files() {
        let dir = std::env::temp_dir().join(format!("fd-backup-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        for i in 0..40 {
            fs::write(
                dir.join(format!("focus-desk-20260101-{:02}0000.json", i)),
                "{}",
            )
            .unwrap();
        }
        prune(&dir).unwrap();
        let remaining = fs::read_dir(&dir).unwrap().count();
        assert_eq!(remaining, KEEP);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn today_backup_matches_date_prefix() {
        let dir = std::env::temp_dir().join(format!("fd-backup-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("vela-20260813-120000.json"), "{}").unwrap();
        let found = today_backup(&dir, "20260813").unwrap();
        assert!(found.is_some());
        let missing = today_backup(&dir, "20260812").unwrap();
        assert!(missing.is_none());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn legacy_prefix_backups_still_recognized() {
        let dir = std::env::temp_dir().join(format!("fd-backup-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("focus-desk-20260813-090000.json"), "{}").unwrap();
        let found = today_backup(&dir, "20260813").unwrap();
        assert!(found.is_some());
        fs::remove_dir_all(&dir).unwrap();
    }

    /// P2-4：文件名比较用内嵌时间戳，跨品牌前缀不再被字符串序误导。
    #[test]
    fn cmp_uses_embedded_timestamp_across_prefixes() {
        // 字符串序 "focus-desk-…" < "vela-…"，但时间戳 150000 > 120000。
        assert_eq!(
            cmp_backup_names(
                "focus-desk-20260813-150000.json",
                "vela-20260813-120000.json"
            ),
            std::cmp::Ordering::Greater
        );
        assert_eq!(
            cmp_backup_names("vela-20260813-120000.json", "vela-20260813-120001.json"),
            std::cmp::Ordering::Less
        );
        // 解析失败（段形不合法）回退字符串序，保证全序确定。
        assert_eq!(
            cmp_backup_names("vela-weird.json", "vela-20260813-120000.json"),
            "vela-weird.json".cmp("vela-20260813-120000.json")
        );
    }

    /// P2-4：同日去重取时间戳最新者，而非字符串序最大者。
    #[test]
    fn today_backup_prefers_newest_timestamp_across_prefixes() {
        let dir = std::env::temp_dir().join(format!("fd-backup-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("vela-20260813-120000.json"), "{}").unwrap();
        fs::write(dir.join("focus-desk-20260813-150000.json"), "{}").unwrap();
        let found = today_backup(&dir, "20260813")
            .unwrap()
            .expect("应命中当日备份");
        // 字符串序会误选 vela-120000；时间戳序应选 focus-desk-150000。
        assert_eq!(found.name, "focus-desk-20260813-150000.json");
        fs::remove_dir_all(&dir).unwrap();
    }

    /// F1/P2-4：截断残件不占滚动保留配额，但也不再直接删除——looks_complete
    /// 是廉价探测（末字节 '}'），用户手工编辑过的备份可能被误判，误删不可
    /// 逆；改为改名隔离（`.incomplete` 后缀），可手工找回。
    #[test]
    fn prune_quarantines_incomplete_files_instead_of_deleting() {
        let dir = std::env::temp_dir().join(format!("fd-backup-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        // KEEP 份完整 + 1 份最旧的截断残件。
        for i in 0..KEEP {
            fs::write(
                dir.join(format!(
                    "vela-202609{:02}-{:02}0000.json",
                    1 + i / 24,
                    i % 24
                )),
                "{}",
            )
            .unwrap();
        }
        let truncated = dir.join("focus-desk-20260101-000000.json");
        fs::write(&truncated, "{\"tasks\":[1,2,").unwrap(); // 不以 '}' 结尾
        prune(&dir).unwrap();
        // 原名消失（不占配额、不进恢复列表）……
        assert!(!truncated.exists(), "残件应离开滚动备份命名空间");
        // ……但内容被隔离保留（追加 .incomplete 后缀，可手工找回），而非删除。
        let quarantined = dir.join("focus-desk-20260101-000000.json.incomplete");
        assert!(quarantined.exists(), "残件应被改名隔离而非删除");
        assert_eq!(
            fs::read_to_string(&quarantined).unwrap(),
            "{\"tasks\":[1,2,"
        );
        // 目录 = KEEP 份完整 + 1 份隔离件；隔离件不匹配 is_backup_name，
        // 下轮 prune / list_backups 都不再触碰它。
        let remaining = fs::read_dir(&dir).unwrap().count();
        assert_eq!(remaining, KEEP + 1);
        fs::remove_dir_all(&dir).unwrap();
    }

    /// F1/P2-4：隔离件（.incomplete 后缀）不再匹配 is_backup_name——
    /// today_backup / list_backups / prune 三条列举路径都天然排除。
    #[test]
    fn quarantined_files_leave_the_backup_namespace() {
        let dir = std::env::temp_dir().join(format!("fd-backup-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let name = "focus-desk-20260101-000000.json";
        fs::write(dir.join(name), "truncated").unwrap();
        prune(&dir).unwrap();
        let quarantined = format!("{name}.incomplete");
        // 隔离后：今日去重不命中、再跑 prune 不会二次处理。
        assert!(today_backup(&dir, "20260101").unwrap().is_none());
        assert!(!is_backup_name(&quarantined));
        assert!(is_backup_name(name));
        prune(&dir).unwrap();
        assert!(dir.join(&quarantined).exists(), "隔离件稳定保留");
        fs::remove_dir_all(&dir).unwrap();
    }

    /// P3-7（第三轮审查修复）：写盘残件清理认双品牌前缀——legacy
    /// `focus-desk-*.json.tmp` 与 `vela-*.json.tmp` 都要清；本轮正在写的
    /// tmp（keep）与非 tmp 文件不动。RD-06 之后清理带存活期闸门，本用例用
    /// 零阈值（= 全部视为越过窗口）只验前缀/keep 语义。
    #[test]
    fn stale_tmp_cleanup_covers_both_brand_prefixes() {
        let dir = std::env::temp_dir().join(format!("fd-backup-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let keep = "vela-20260813-120000.json.tmp";
        let legacy_tmp = "focus-desk-20260101-000000.json.tmp";
        let current_tmp = "vela-20260812-000000.json.tmp";
        let real_backup = "vela-20260811-000000.json";
        let foreign = "user-notes.json.tmp"; // 非本应用前缀：不属于清理面
        for f in [keep, legacy_tmp, current_tmp, real_backup, foreign] {
            fs::write(dir.join(f), "{}").unwrap();
        }
        clean_stale_tmp_files_older_than(&dir, &dir.join(keep), std::time::Duration::ZERO);
        assert!(dir.join(keep).exists(), "本轮 tmp 不清（rename 在后）");
        assert!(
            !dir.join(legacy_tmp).exists(),
            "legacy focus-desk- 残件必须被清（P3-7）"
        );
        assert!(!dir.join(current_tmp).exists(), "vela- 残件照旧被清");
        assert!(dir.join(real_backup).exists(), "正式备份不动");
        assert!(
            dir.join(foreign).exists(),
            "非本应用文件不碰（防误删用户数据）"
        );
        fs::remove_dir_all(&dir).unwrap();
    }

    /// RD-06：清理必须有存活期闸门——刚写下的 tmp 可能是并发备份方（「立即
    /// 备份」vs 自动备份）正在写的文件，删掉它就让对方的发布改名撞 ENOENT，
    /// 误报「备份失败」；只有越过 60s 窗口的残件（进程被杀留下）才该清。
    #[test]
    fn stale_tmp_cleanup_keeps_in_flight_tmp_and_drops_old() {
        let dir = std::env::temp_dir().join(format!("fd-backup-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let keep = dir.join(format!(
            "vela-20260813-120000.json.{}-0.tmp",
            std::process::id()
        ));
        let concurrent = dir.join(format!(
            "vela-20260813-120000.json.{}-1.tmp",
            std::process::id()
        ));
        let abandoned = dir.join(format!(
            "focus-desk-20260813-120000.json.{}-2.tmp",
            std::process::id()
        ));
        for f in [&keep, &concurrent, &abandoned] {
            fs::write(f, "{}").unwrap();
        }
        // 把残件的 mtime 拨到 10 分钟前，模拟「进程被杀留下的无主 tmp」。
        let ten_min_ago = std::time::SystemTime::now() - std::time::Duration::from_secs(600);
        fs::OpenOptions::new()
            .write(true)
            .open(&abandoned)
            .unwrap()
            .set_modified(ten_min_ago)
            .unwrap();
        clean_stale_tmp_files(&dir, &keep);
        assert!(keep.exists(), "本轮 tmp 不清");
        assert!(
            concurrent.exists(),
            "新 tmp 不得被并发方清理（RD-06 存活期闸门）"
        );
        assert!(!abandoned.exists(), "越过存活期的残件必须清掉");
        fs::remove_dir_all(&dir).unwrap();
    }

    /// P2-10：同一秒内两次备份的 tmp 名必须不同（pid + 序号），且
    /// `create_new` 不会静默截断已存在的 tmp。
    #[test]
    fn concurrent_backup_tmp_names_are_unique_and_exclusive() {
        let dir = std::env::temp_dir().join(format!("fd-backup-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let name = "vela-20260813-120000.json";
        let a = dir.join(format!("{name}.{}-{}.tmp", std::process::id(), 1));
        let b = dir.join(format!("{name}.{}-{}.tmp", std::process::id(), 2));
        assert_ne!(a, b, "同秒不同序号必须落不同文件名");
        fs::write(&a, "first").unwrap();
        // create_new 撞名必须失败（旧实现是 truncate 覆盖 → 两边交错写坏）。
        let reopened = fs::OpenOptions::new().write(true).create_new(true).open(&a);
        assert!(reopened.is_err(), "已存在的 tmp 不得被静默覆盖");
        assert_eq!(fs::read_to_string(&a).unwrap(), "first", "原内容保持不变");
        fs::remove_dir_all(&dir).unwrap();
    }
}
