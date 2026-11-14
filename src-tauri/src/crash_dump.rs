//

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

/// 崩溃转储目录名（`<app_data>/crashlog`，与日志目录平级）。
pub const CRASHLOG_DIR: &str = "crashlog";
/// clean-exit 标记文件名（`<app_data>/shutdown.clean`）。
pub const CLEAN_MARKER: &str = "shutdown.clean";
/// M5：运行期会话标记（`<app_data>/session.open`）。启动时写入、下次启动读取
/// 并删除——它让「任务管理器硬杀」这类不产生 crash-log / pending 的异常退出
/// 也能被下次启动识别。首次运行/升级后旧版本没有这个标记，不误报。
pub const SESSION_MARKER: &str = "session.open";
/// P3-14：原生 SEH 崩溃标记（`<app_data>/crash.pending`）。崩溃线程写、启动
/// 读取并删除——它让「上次异常退出」提示也能覆盖不经 panic hook 的原生崩溃。
/// 放在 `crashlog/` 之外，避免被转储保留策略（7 天/3 份）顺手删掉。
pub const CRASH_PENDING: &str = "crash.pending";
/// RS-07：转储开关配置文件（`<app_data>/crash-dump.cfg`，内容 `1` / `0`）。
pub const DUMP_FLAG_FILE: &str = "crash-dump.cfg";

/// RS-07：保留份数上限（vela-<slot>.dmp/.txt 成对算一份）。原 10 份 → 3 份。
const KEEP_MAX: usize = 3;
/// RS-07：超龄删除阈值（天）。原 30 天 → 7 天（含线程栈明文的文件不宜久留）。
const KEEP_DAYS: i64 = 7;
/// RS-07：目录总字节上限（按 mtime 新→旧累加，超出部分删旧的）。
const KEEP_TOTAL_BYTES: u64 = 32 * 1024 * 1024;

/// 是否产生崩溃转储（崩溃路径零锁读取的开关；启动期从配置文件载入）。
static DUMP_ENABLED: AtomicBool = AtomicBool::new(true);

/// 安装 SEH 未处理异常过滤器（run() 早期、logging::init 之后调用一次）。
pub fn install_exception_filter(data_dir: &Path) {
    #[cfg(windows)]
    {
        // RS-07：开关先于过滤器生效（关掉时过滤器内的第一行就返回，不产生文件）。
        DUMP_ENABLED.store(read_dump_enabled(data_dir), Ordering::SeqCst);
        if !DUMP_ENABLED.load(Ordering::SeqCst) {
            log::info!("crash_dump: 崩溃转储已在设置中关闭，本次运行不产生 .dmp/旁车");
        }
        // RS-06：目录创建与两条文件的宽字符路径全部在**启动期**完成，
        // 崩溃路径不再 create_dir_all、不再 format!。
        let _ = std::fs::create_dir_all(data_dir.join(CRASHLOG_DIR));
        match build_paths(data_dir) {
            Some(paths) => {
                let _ = PATHS.set(paths);
            }
            None => {
                log::warn!(
                    "crash_dump: 转储路径过长，无法预计算（{}）；本会话不产生 dmp",
                    data_dir.display()
                );
                return;
            }
        }
        // SAFETY: 过滤器为进程级一次性安装；回调内只做受限 IO。
        unsafe {
            windows::Win32::System::Diagnostics::Debug::SetUnhandledExceptionFilter(Some(
                unhandled_filter,
            ));
        }
    }
    #[cfg(not(windows))]
    {
        let _ = data_dir;
    }
}

/* ------------------------------------------------------------------ */
/* RS-07：转储开关 / 清理入口（后端 API，命令层由后续批次接线）。        */
/* ------------------------------------------------------------------ */

/// 测试专用：当前运行时原子量是否会产生崩溃转储（生产构建不外露）。
#[cfg(test)]
fn dump_enabled() -> bool {
    DUMP_ENABLED.load(Ordering::SeqCst)
}

/// 读开关配置（缺省 = 启用；老用户升级后行为不变）。
pub fn read_dump_enabled(data_dir: &Path) -> bool {
    match std::fs::read(data_dir.join(DUMP_FLAG_FILE)) {
        // 只有显式写入 "0" 才算关闭（文件损坏/空文件按启用处理）。
        Ok(bytes) => !matches!(bytes.first(), Some(b'0')),
        Err(_) => true,
    }
}

/// RS-07：设置页「崩溃转储」开关的后端入口。原子量即时生效（下一次崩溃起
/// 就不写文件），并持久化到 `<app_data>/crash-dump.cfg`。
pub fn set_crash_dump_enabled(data_dir: &Path, enabled: bool) -> Result<(), String> {
    // P3-47：先写盘成功再改原子量——此前先 store 再 write，写盘失败时返回 Err
    // 而运行时已按新值生效：前端因此回滚 UI（显示「关」），崩溃时却仍写 dmp，
    // UI 与运行时相反。
    let path = data_dir.join(DUMP_FLAG_FILE);
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    std::fs::write(&path, if enabled { b"1" } else { b"0" })
        .map_err(|e| format!("写入崩溃转储开关失败：{e}"))?;
    DUMP_ENABLED.store(enabled, Ordering::SeqCst);
    Ok(())
}

/// 是否本模块产出的转储文件（`vela-*` 且 `.dmp` / `.txt`；其它文件不动，
/// 用户可能手工往目录里放过东西）。
fn is_dump_file(p: &Path) -> bool {
    let Some(name) = p.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    name.starts_with("vela-") && (name.ends_with(".dmp") || name.ends_with(".txt"))
}

/// RS-07：列出崩溃转储文件（按路径排序）。
pub fn list_crash_dumps(data_dir: &Path) -> Vec<PathBuf> {
    let dir = data_dir.join(CRASHLOG_DIR);
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut out: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| is_dump_file(p))
        .collect();
    out.sort();
    out
}

/// RS-07：一键清除崩溃转储（设置页「清除转储」的后端入口）。
/// 返回删除的文件数；部分失败时返回错误（附已删数量），不中断其余删除。
pub fn clear_crash_dumps(data_dir: &Path) -> Result<usize, String> {
    let files = list_crash_dumps(data_dir);
    let mut removed = 0usize;
    let mut first_err: Option<String> = None;
    for p in &files {
        match std::fs::remove_file(p) {
            Ok(()) => removed += 1,
            Err(e) => {
                if first_err.is_none() {
                    first_err = Some(format!("{}：{e}", p.display()));
                }
            }
        }
    }
    if let Some(e) = first_err {
        return Err(format!("部分崩溃转储删除失败（已删 {removed} 份）：{e}"));
    }
    if removed > 0 {
        log::info!("crash_dump: cleared {removed} crash dump file(s)");
    }
    Ok(removed)
}

/* ------------------------------------------------------------------ */
/* 纯函数：时间戳 / 保留策略（可单测，崩溃路径复用同一实现）。           */
/* ------------------------------------------------------------------ */

/// 固定宽度十进制写出（高位补 0）。
fn write_digits(out: &mut [u8], mut v: u64) {
    let mut i = out.len();
    while i > 0 {
        i -= 1;
        out[i] = b'0' + (v % 10) as u8;
        v /= 10;
    }
}

/// 1970-01-01 起的「天数」→ (年, 月, 日)。Howard Hinnant 的 civil_from_days。
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64; // [0, 146096]
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365; // [0, 399]
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32; // [1, 31]
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32; // [1, 12]
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// UTC 时间戳的 14 个数字（YYYYMMDDHHMMSS）。**无堆分配**（栈数组），
/// 崩溃路径可直接用；单测锁定格式与闰日边界。
fn timestamp_digits(epoch_secs: u64) -> [u8; 14] {
    let secs = epoch_secs as i64;
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (y, m, d) = civil_from_days(days);
    let mut out = [b'0'; 14];
    write_digits(&mut out[0..4], y.max(0) as u64);
    write_digits(&mut out[4..6], m as u64);
    write_digits(&mut out[6..8], d as u64);
    write_digits(&mut out[8..10], (rem / 3_600) as u64);
    write_digits(&mut out[10..12], (rem % 3_600 / 60) as u64);
    write_digits(&mut out[12..14], (rem % 60) as u64);
    out
}

/// 保留策略（纯函数）：`sizes_newest_first` 是「新→旧」逐文件字节数，返回
/// 从头部起应保留的个数（份数上限 + 总字节上限；单份就超上限时仍保留最新
/// 一份，否则永远拿不到现场）。
fn retention_prefix_len(sizes_newest_first: &[u64], max_files: usize, max_bytes: u64) -> usize {
    let mut total = 0u64;
    let mut keep = 0usize;
    for (i, len) in sizes_newest_first.iter().enumerate() {
        if i >= max_files {
            break;
        }
        let next = total.saturating_add(*len);
        if next > max_bytes && keep > 0 {
            break;
        }
        total = next;
        keep += 1;
    }
    keep
}

/* ------------------------------------------------------------------ */
/* 崩溃自恢复：clean-exit 标记 + 启动检测。                             */
/* ------------------------------------------------------------------ */

/// 启动时调用：读并删除标记。返回 Some(dir) 表示「上次异常退出」。判定顺序：
/// 1. clean marker 存在 → 正常退出；
/// 2. 否则，session marker / crash-log / native pending 任一存在 → 异常退出；
/// 3. 三者都没有 → 首次运行（或从没有 session marker 的旧版本升级）→ 正常。
///
/// M5：`mark_session_open` 在当前启动时写入，任务管理器硬杀不会写 clean
/// marker，下次启动靠 session marker 识别——不再依赖「必须有崩溃记录」。
pub fn check_last_shutdown(data_dir: &Path) -> Option<PathBuf> {
    // P3-14：原生 SEH 崩溃不经过 panic hook，只在 crashlog/ 里留 dmp+旁车，
    // `crash-log.json` 永远为空——旧判据下这类崩溃的「上次异常退出」提示永不
    // 弹出。崩溃线程会额外落一个极小 pending 标记，这里无论走哪条分支都消费掉。
    let pending = data_dir.join(CRASH_PENDING);
    let had_native = pending.exists();
    if had_native {
        let _ = std::fs::remove_file(&pending);
    }
    // M5：消费上一次的 session marker。它在启动成功路径上都会存在，因此必须
    // 在 clean marker 判定之前取走，避免下一次启动把它当成新的异常证据。
    let session = data_dir.join(SESSION_MARKER);
    let had_session = session.exists();
    if had_session {
        let _ = std::fs::remove_file(&session);
    }
    let marker = data_dir.join(CLEAN_MARKER);
    if marker.exists() {
        // 上次正常退出：吃掉标记（本次运行内再崩 = 下次启动时标记缺失）。
        let _ = std::fs::remove_file(&marker);
        return None;
    }
    // 标记缺失：首次运行（无 session、无崩溃记录）或异常退出。
    let crash_file = data_dir.join(crate::logging::CRASH_FILE_NAME);
    let has_records = !crate::logging::load_crashes(&crash_file).is_empty();
    (had_session || has_records || had_native).then(|| data_dir.to_path_buf())
}

/// M5：setup 早期写入本次运行的 session marker。必须在 `check_last_shutdown`
/// **之后**调用（否则会把本次自己的标记当成上次异常）。
pub fn mark_session_open(data_dir: &Path) {
    if let Err(e) = std::fs::create_dir_all(data_dir) {
        log::warn!("crash_dump: 创建 session 目录失败: {e}");
        return;
    }
    let payload = format!(
        "pid={} ts={}\n",
        std::process::id(),
        crate::logging::now_ms()
    );
    if let Err(e) = std::fs::write(data_dir.join(SESSION_MARKER), payload) {
        log::warn!("crash_dump: 写 session marker 失败: {e}——硬杀将无法识别");
    }
}

/// 正常退出时调用（RunEvent::Exit）：写 clean 标记。
///
/// R2-03：`create_dir_all` 的实参此前写成 `data_dir.parent()`（笔误）——写的
/// 是上级目录，要保的 `data_dir` 本身反而没建；且两处失败都用 `let _ =`
/// 吞掉，标记写不出时下次启动只能靠 `crash-log.json` 猜，误报/漏报都无从
/// 诊断。现在按目标目录建 + 失败留痕（退出路径只 log，不 panic、不阻断）。
pub fn write_clean_marker(data_dir: &Path) {
    if let Err(e) = std::fs::create_dir_all(data_dir) {
        log::warn!(
            "crash_dump: 创建数据目录失败，clean 标记可能写不出（{}）: {e}",
            data_dir.display()
        );
    }
    // P2-17：关机瞬间写完标记就 process::exit；不 fsync 时缓存可能随断电
    // 丢失，下次启动误判异常。关机路径本就要求毫秒级，一次 sync_all 可接受。
    let path = data_dir.join(CLEAN_MARKER);
    let write = std::fs::File::create(&path).and_then(|mut file| {
        use std::io::Write;
        file.write_all(b"clean")?;
        file.sync_all()
    });
    if let Err(e) = write {
        log::warn!(
            "crash_dump: 写 clean 标记失败（{}）: {e}——下次启动可能误报「上次异常退出」",
            path.display()
        );
    }
}

/* ------------------------------------------------------------------ */
/* 崩溃转储保留策略（R-6 + RS-07）：份数 / 超龄 / 总字节三重裁剪。       */
/* ------------------------------------------------------------------ */

/// 启动时清理崩溃转储目录：超 [`KEEP_DAYS`] 天即删；其余按 mtime 新→旧保留
/// 前 [`KEEP_MAX`] 份（`KEEP_MAX * 2` 个文件）且总量不超过
/// [`KEEP_TOTAL_BYTES`]。与日志/剪贴板/通知/snip 的清理同口径。
pub fn prune_crashlogs(data_dir: &Path) {
    let dir = data_dir.join(CRASHLOG_DIR);
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return;
    };
    let now = chrono::Utc::now();
    // (mtime, size, path)：非 vela-* 文件不动。
    let mut dumps: Vec<(chrono::DateTime<chrono::Utc>, u64, PathBuf)> = Vec::new();
    let mut stale: Vec<PathBuf> = Vec::new();
    for e in entries.flatten() {
        let p = e.path();
        if !is_dump_file(&p) {
            continue;
        }
        let Ok(meta) = e.metadata() else { continue };
        let Ok(modified) = meta.modified() else {
            continue;
        };
        let mtime: chrono::DateTime<chrono::Utc> = modified.into();
        if now.signed_duration_since(mtime).num_days() >= KEEP_DAYS {
            stale.push(p);
        } else {
            dumps.push((mtime, meta.len(), p));
        }
    }
    // 新→旧排序后按纯函数决定的保留前缀切分（份数 + 总字节双约束）。
    dumps.sort_by_key(|(mtime, _, _)| std::cmp::Reverse(*mtime));
    let sizes: Vec<u64> = dumps.iter().map(|(_, len, _)| *len).collect();
    let keep = retention_prefix_len(&sizes, KEEP_MAX * 2, KEEP_TOTAL_BYTES);
    for (_, _, p) in dumps.iter().skip(keep) {
        stale.push(p.clone());
    }
    if stale.is_empty() {
        return;
    }
    let n = stale.len();
    for p in &stale {
        let _ = std::fs::remove_file(p);
    }
    log::info!(
        "crash_dump: pruned {n} stale crash log files in {}",
        dir.display()
    );
}

/* ------------------------------------------------------------------ */
/* RS-06：Windows 崩溃路径（无锁 / 无堆分配 / 有界等待）。              */
/* ------------------------------------------------------------------ */

#[cfg(windows)]
use std::sync::atomic::{AtomicU32, AtomicUsize};

/// 预计算路径缓冲容量（UTF-16 码元，含结尾 NUL）。App Data 路径通常 <120。
#[cfg(windows)]
const PATH_CAP: usize = 512;
/// 槽位数 = 保留份数：崩溃轮转写槽，崩溃循环不会覆盖上一次现场、也不增长。
#[cfg(windows)]
const SLOTS: usize = KEEP_MAX;
/// 旁车缓冲容量（字节）。
#[cfg(windows)]
const SIDECAR_CAP: usize = 1024;
/// 转储线程的等待上限：超时即放弃（故障线程不挂死；正常 MiniDumpNormal
/// 在百毫秒级完成，8s 已是「卡在 DbgHelp/IO 锁上」的判据）。
#[cfg(windows)]
const DUMP_TIMEOUT_MS: u32 = 8_000;
/// 模块路径缓冲（UTF-16 码元）。
#[cfg(windows)]
const MODULE_CAP: usize = 512;

/// 启动期预计算的宽字符路径表（崩溃路径只读，不分配）。
#[cfg(windows)]
struct DumpPaths {
    dmp: [[u16; PATH_CAP]; SLOTS],
    txt: [[u16; PATH_CAP]; SLOTS],
    /// P3-14：原生崩溃 pending 标记（`<data>/crash.pending`）。
    pending: [u16; PATH_CAP],
}

#[cfg(windows)]
static PATHS: std::sync::OnceLock<DumpPaths> = std::sync::OnceLock::new();
/// 槽位轮转计数（崩溃路径原子自增，零锁）。
///
/// P3-10：从 0 起算——`fetch_add` 返回**自增前**的值，故首次崩溃取 0、
/// 第二次取 1、第三次取 2，槽位真正轮转。初值写 `usize::MAX` 时（旧实现）
/// 首次返回 `usize::MAX`、`usize::MAX % 3 == 0` → slot 0，第二次返回 0、
/// `0 % 3 == 0` → 仍是 slot 0：**前两次崩溃落在同一槽位**，第二次把第一次
/// 的现场覆盖掉（而这一对 dmp/旁车本该是仅有的 3 份保留之一）。
#[cfg(windows)]
static SLOT_SEQ: AtomicUsize = AtomicUsize::new(0);
/// R2-02：是否有转储正在进行。槽位此前是**进程级单值**（`SLOT_CUR`）——
/// 转储线程在写盘那一刻才去取「本轮槽位」，而故障线程会在此有界等待 8s：
/// 这期间第二次崩溃只要 `claim_slot()` 改写单值，第一次的转储线程就会按
/// **新**槽写 `vela-N.dmp/.txt`（`CREATE_ALWAYS` 覆盖掉第二次的），而
/// `vela-0.txt` 里 `dump=vela-0.dmp` 永远没有对应文件——首发现场整份丢失。
/// 现在「占用槽位」是一次 CAS 抢占：同一时刻只允许一个转储，第二次崩溃
/// 直接放弃写盘（首份现场优先），不再改写任何槽位。
#[cfg(windows)]
static DUMP_BUSY: AtomicBool = AtomicBool::new(false);
/// R2-02：按槽位登记本次崩溃的现场指针（只有持有该槽的那次崩溃会写它）。
/// 转储线程从自己那一格取，不再读「全局最新」——即使将来放开并发，两次
/// 崩溃的 `info` 也不会互相串。
#[cfg(windows)]
static SLOT_INFO: [AtomicUsize; SLOTS] = [const { AtomicUsize::new(0) }; SLOTS];
/// R2-02：按槽位登记故障线程 id（minidump 的 ExceptionStream 要指向它）。
#[cfg(windows)]
static SLOT_TID: [AtomicU32; SLOTS] = [const { AtomicU32::new(0) }; SLOTS];

/// 把路径写成 NUL 结尾的 UTF-16；容量不足返回 false。
#[cfg(windows)]
fn fill_wide(p: &Path, buf: &mut [u16; PATH_CAP]) -> bool {
    use std::os::windows::ffi::OsStrExt;
    let wide: Vec<u16> = p.as_os_str().encode_wide().collect();
    // 崩溃路径上要读 `buf[len] = 0`，故必须留 1 个码元余量。
    if wide.len() + 1 > PATH_CAP {
        return false;
    }
    buf[..wide.len()].copy_from_slice(&wide);
    buf[wide.len()] = 0;
    true
}

/// 启动期预计算槽位路径（这里允许分配：不在崩溃路径上）。
#[cfg(windows)]
fn build_paths(data_dir: &Path) -> Option<DumpPaths> {
    let dir = data_dir.join(CRASHLOG_DIR);
    let mut out = DumpPaths {
        dmp: [[0u16; PATH_CAP]; SLOTS],
        txt: [[0u16; PATH_CAP]; SLOTS],
        pending: [0u16; PATH_CAP],
    };
    if !fill_wide(&data_dir.join(CRASH_PENDING), &mut out.pending) {
        return None;
    }
    for slot in 0..SLOTS {
        let dmp = dir.join(format!("vela-{slot}.dmp"));
        let txt = dir.join(format!("vela-{slot}.txt"));
        if !fill_wide(&dmp, &mut out.dmp[slot]) || !fill_wide(&txt, &mut out.txt[slot]) {
            return None;
        }
    }
    Some(out)
}

/// 第 `seq` 次崩溃使用的槽位（纯函数，单测覆盖轮转起点；越界不可能发生，
/// `seq % SLOTS` 恒在 `0..SLOTS`）。
#[cfg(windows)]
fn slot_of_seq(seq: usize) -> usize {
    seq % SLOTS
}

/// R2-02：抢占「本轮转储」的唯一名额并返回**本次崩溃**的槽位。
///
/// 返回 `None` = 已有一份转储在写盘（第二次崩溃）：调用方必须放弃本次写盘，
/// 否则会覆盖首份现场（见 [`DUMP_BUSY`]）。抢占失败时**不**推进槽位计数
/// ——不占用槽位，也就不可能在轮转中挤掉首份。
///
/// 实现与进程级静态量解耦（`busy`/`seq` 由参数给），以便单测用局部原子量
/// 验证并发语义而不扰动 [`SLOT_SEQ`] 的「初值为 0」断言。
#[cfg(windows)]
fn claim_slot_in(busy: &AtomicBool, seq: &AtomicUsize) -> Option<usize> {
    if busy
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return None;
    }
    Some(slot_of_seq(seq.fetch_add(1, Ordering::Relaxed)))
}

/// 进程级名额抢占（见 [`claim_slot_in`]）。
#[cfg(windows)]
fn try_claim_slot() -> Option<usize> {
    claim_slot_in(&DUMP_BUSY, &SLOT_SEQ)
}

/// 释放转储名额（转储线程收尾 / 线程起不来时调用）。
#[cfg(windows)]
fn release_slot() {
    release_slot_in(&DUMP_BUSY);
}

#[cfg(windows)]
fn release_slot_in(busy: &AtomicBool) {
    busy.store(false, Ordering::Release);
}

/// 该槽位登记的故障线程 id（`MiniDumpWriteDump` 的 ExceptionStream 用）。
#[cfg(windows)]
fn slot_thread_id(slot: usize) -> u32 {
    SLOT_TID[slot.min(SLOTS - 1)].load(Ordering::Acquire)
}

/// 栈缓冲写 ASCII 片段（超长自动截断，绝不 panic、绝不分配）。
fn push_str(buf: &mut [u8], pos: &mut usize, s: &[u8]) {
    let room = buf.len().saturating_sub(*pos);
    let n = s.len().min(room);
    buf[*pos..*pos + n].copy_from_slice(&s[..n]);
    *pos += n;
}

/// 栈缓冲写十进制。
fn push_dec(buf: &mut [u8], pos: &mut usize, mut v: u64) {
    if v == 0 {
        push_str(buf, pos, b"0");
        return;
    }
    let mut tmp = [0u8; 20];
    let mut i = tmp.len();
    while v > 0 && i > 0 {
        i -= 1;
        tmp[i] = b'0' + (v % 10) as u8;
        v /= 10;
    }
    push_str(buf, pos, &tmp[i..]);
}

/// 栈缓冲写 `0x` 十六进制（`min_width` 位补零）。
fn push_hex(buf: &mut [u8], pos: &mut usize, v: u64, min_width: usize) {
    push_str(buf, pos, b"0x");
    let mut tmp = [b'0'; 16];
    let mut i = tmp.len();
    let mut v = v;
    loop {
        i -= 1;
        let d = (v & 0xF) as u8;
        tmp[i] = if d < 10 { b'0' + d } else { b'a' + d - 10 };
        v >>= 4;
        if v == 0 || i == 0 {
            break;
        }
    }
    for _ in (tmp.len() - i)..min_width {
        push_str(buf, pos, b"0");
    }
    push_str(buf, pos, &tmp[i..]);
}

/// 单个码点写 UTF-8（栈缓冲；非法码点写 U+FFFD）。
fn push_codepoint(buf: &mut [u8], pos: &mut usize, cp: u32) {
    let mut tmp = [0u8; 4];
    let len = if cp < 0x80 {
        tmp[0] = cp as u8;
        1
    } else if cp < 0x800 {
        tmp[0] = 0xC0 | (cp >> 6) as u8;
        tmp[1] = 0x80 | (cp & 0x3F) as u8;
        2
    } else if cp < 0x1_0000 {
        tmp[0] = 0xE0 | (cp >> 12) as u8;
        tmp[1] = 0x80 | ((cp >> 6) & 0x3F) as u8;
        tmp[2] = 0x80 | (cp & 0x3F) as u8;
        3
    } else {
        tmp[0] = 0xF0 | (cp >> 18) as u8;
        tmp[1] = 0x80 | ((cp >> 12) & 0x3F) as u8;
        tmp[2] = 0x80 | ((cp >> 6) & 0x3F) as u8;
        tmp[3] = 0x80 | (cp & 0x3F) as u8;
        4
    };
    push_str(buf, pos, &tmp[..len]);
}

/// UTF-16 → UTF-8 栈缓冲（含代理对；孤立代理写 U+FFFD）。
fn push_utf16(buf: &mut [u8], pos: &mut usize, src: &[u16]) {
    let mut i = 0;
    while i < src.len() {
        let u = src[i];
        i += 1;
        let cp = if (0xD800..0xDC00).contains(&u) {
            if i < src.len() {
                let lo = src[i];
                if (0xDC00..0xE000).contains(&lo) {
                    i += 1;
                    0x1_0000 + (((u as u32 - 0xD800) << 10) | (lo as u32 - 0xDC00))
                } else {
                    0xFFFD
                }
            } else {
                0xFFFD
            }
        } else if (0xDC00..0xE000).contains(&u) {
            0xFFFD
        } else {
            u as u32
        };
        push_codepoint(buf, pos, cp);
    }
}

/// 当前 UTC epoch 秒（SystemTime 不分配）。
fn epoch_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// 取异常码与异常地址（两个裸指针都可能为 null）。
#[cfg(windows)]
unsafe fn exception_fields(
    info: *const windows::Win32::System::Diagnostics::Debug::EXCEPTION_POINTERS,
) -> (u32, usize) {
    if info.is_null() {
        return (0, 0);
    }
    let rec = (*info).ExceptionRecord;
    if rec.is_null() {
        return (0, 0);
    }
    (
        (*rec).ExceptionCode.0 as u32,
        (*rec).ExceptionAddress as usize,
    )
}

/// 解析崩溃地址所在模块：(模块基址, 模块路径码元数)。路径写进栈缓冲。
#[cfg(windows)]
unsafe fn resolve_module(addr: usize, out: &mut [u16; MODULE_CAP]) -> (usize, usize) {
    use windows::Win32::System::LibraryLoader::{
        GetModuleFileNameW, GetModuleHandleExW, GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS,
        GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
    };
    if addr == 0 {
        return (0, 0);
    }
    let mut hmod = windows::Win32::Foundation::HMODULE::default();
    // FROM_ADDRESS + UNCHANGED_REFCOUNT：不加引用、不动模块表。
    let flags =
        GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT;
    if GetModuleHandleExW(flags, windows::core::PCWSTR(addr as *const u16), &mut hmod).is_err()
        || hmod.is_invalid()
    {
        return (0, 0);
    }
    let n = GetModuleFileNameW(Some(hmod), &mut out[..]);
    (hmod.0 as usize, n as usize)
}

/// 用宽字符路径建/截断文件并写一次（崩溃路径唯一的写盘原语）。
#[cfg(windows)]
unsafe fn write_wide_file(path: &[u16], bytes: &[u8]) {
    use std::os::windows::io::FromRawHandle;
    use windows::Win32::Storage::FileSystem::{
        CreateFileW, CREATE_ALWAYS, FILE_FLAGS_AND_ATTRIBUTES, FILE_SHARE_READ,
    };
    // SAFETY: 路径由启动期预计算（NUL 结尾、容量已校验），仅在 App Data 下。
    let handle = match CreateFileW(
        windows::core::PCWSTR(path.as_ptr()),
        0x4000_0000, // GENERIC_WRITE
        FILE_SHARE_READ,
        None,
        CREATE_ALWAYS,
        FILE_FLAGS_AND_ATTRIBUTES(0),
        None,
    ) {
        Ok(h) => h,
        Err(_) => return,
    };
    // 句柄交给 std::fs::File：`write_all` 直接走 WriteFile（std 自带绑定），
    // 不需要为本仓未启用的 `Win32_System_IO` feature 加依赖；File 的 Drop
    // 负责 CloseHandle，作用域结束即关闭。
    let mut file = std::fs::File::from_raw_handle(handle.0);
    let _ = std::io::Write::write_all(&mut file, bytes);
}

/// 写旁车：**全部内容在栈缓冲里拼**（无 `format!`/`String`）。
/// 旁车不含栈内存——只有异常码/地址/模块/RVA，可外发做符号化。
#[cfg(windows)]
unsafe fn write_sidecar(
    info: *const windows::Win32::System::Diagnostics::Debug::EXCEPTION_POINTERS,
    resolve_name: bool,
    slot: usize,
) {
    let Some(paths) = PATHS.get() else {
        return;
    };
    let slot = slot.min(SLOTS - 1);
    let (code, addr) = exception_fields(info);
    let mut module_buf = [0u16; MODULE_CAP];
    /* P2-07：`resolve_module` 要拿 loader lock。故障线程在 spawn 之前先写一份
    **最小旁车**（`resolve_name=false`），崩溃点正持 loader/heap 锁时也能留下
    异常码/地址/时间；转储线程成功后再用完整版覆盖（CREATE_ALWAYS）。 */
    let (module_base, module_len) = if resolve_name {
        resolve_module(addr, &mut module_buf)
    } else {
        (0usize, 0usize)
    };
    let ts = timestamp_digits(epoch_secs());

    let mut buf = [0u8; SIDECAR_CAP];
    let mut n = 0usize;
    push_str(&mut buf, &mut n, b"Vela native crash\ntime=");
    push_str(&mut buf, &mut n, &ts);
    push_str(&mut buf, &mut n, b"Z\nversion=");
    push_str(&mut buf, &mut n, env!("CARGO_PKG_VERSION").as_bytes());
    push_str(&mut buf, &mut n, b"\nexception_code=");
    push_hex(&mut buf, &mut n, code as u64, 8);
    push_str(&mut buf, &mut n, b"\nexception_addr=");
    push_hex(&mut buf, &mut n, addr as u64, 0);
    push_str(&mut buf, &mut n, b"\nmodule=");
    if module_len > 0 {
        push_utf16(&mut buf, &mut n, &module_buf[..module_len.min(MODULE_CAP)]);
    } else {
        push_str(&mut buf, &mut n, b"?");
    }
    push_str(&mut buf, &mut n, b"\nmodule_base=");
    push_hex(&mut buf, &mut n, module_base as u64, 0);
    push_str(&mut buf, &mut n, b"\nrva=");
    push_hex(&mut buf, &mut n, addr.saturating_sub(module_base) as u64, 0);
    push_str(&mut buf, &mut n, b"\ndump=vela-");
    push_dec(&mut buf, &mut n, slot as u64);
    push_str(&mut buf, &mut n, b".dmp\n");
    // RS-07：隐私口径写进旁车本身。
    push_str(
        &mut buf,
        &mut n,
        b"privacy=sidecar:no-stack-memory; dump:MiniDumpNormal(thread-stacks)\n",
    );
    write_wide_file(&paths.txt[slot], &buf[..n]);
}

/// 写 minidump（在**独立线程**上调用；`info` 指向故障线程栈上的现场，
/// 故障线程此时正阻塞在过滤器里，指针有效）。
#[cfg(windows)]
unsafe fn write_minidump(
    info: *const windows::Win32::System::Diagnostics::Debug::EXCEPTION_POINTERS,
    slot: usize,
) {
    use windows::Win32::Storage::FileSystem::{
        CreateFileW, CREATE_ALWAYS, FILE_FLAGS_AND_ATTRIBUTES, FILE_SHARE_READ,
    };
    use windows::Win32::System::Diagnostics::Debug::{
        MiniDumpNormal, MiniDumpWriteDump, MINIDUMP_EXCEPTION_INFORMATION,
    };
    let Some(paths) = PATHS.get() else {
        return;
    };
    let slot = slot.min(SLOTS - 1);
    let handle = match CreateFileW(
        windows::core::PCWSTR(paths.dmp[slot].as_ptr()),
        0x4000_0000, // GENERIC_WRITE
        FILE_SHARE_READ,
        None,
        CREATE_ALWAYS,
        FILE_FLAGS_AND_ATTRIBUTES(0),
        None,
    ) {
        Ok(h) => h,
        Err(_) => return,
    };
    let mei = MINIDUMP_EXCEPTION_INFORMATION {
        // 必须是故障线程 id（本线程是写盘线程，不是异常线程）。按槽取，
        // 避免第二次崩溃改写全局 TID 后串到首份 dmp 的 ExceptionStream。
        ThreadId: slot_thread_id(slot),
        ExceptionPointers: info as *mut _,
        ClientPointers: windows::core::BOOL::from(false),
    };
    // SAFETY: 进程伪句柄（-1 = 自身）+ 自身崩溃上下文（ClientPointers=FALSE）。
    let _ = MiniDumpWriteDump(
        windows::Win32::Foundation::HANDLE(-1isize as *mut core::ffi::c_void),
        std::process::id(),
        handle,
        MiniDumpNormal,
        Some(&mei as *const _),
        None,
        None,
    );
    let _ = windows::Win32::Foundation::CloseHandle(handle);
}

/// P3-14：写 `<data>/crash.pending`（栈缓冲、零分配、零锁）——下次启动据此
/// 弹「上次异常退出」。内容只有时间/异常码/地址，不含任何栈内存。
#[cfg(windows)]
unsafe fn write_pending_marker(
    info: *const windows::Win32::System::Diagnostics::Debug::EXCEPTION_POINTERS,
) {
    let Some(paths) = PATHS.get() else {
        return;
    };
    let (code, addr) = exception_fields(info);
    let mut buf = [0u8; 96];
    let mut n = 0usize;
    push_str(&mut buf, &mut n, b"native-crash ts=");
    push_dec(&mut buf, &mut n, epoch_secs());
    push_str(&mut buf, &mut n, b" code=");
    push_hex(&mut buf, &mut n, code as u64, 0);
    push_str(&mut buf, &mut n, b" addr=");
    push_hex(&mut buf, &mut n, addr as u64, 0);
    push_str(&mut buf, &mut n, b"\n");
    write_wide_file(&paths.pending, &buf[..n]);
}

/// 转储线程体：先写旁车（便宜），再写 dmp。返回码无意义。
///
/// R2-02：线程参数是**本次崩溃抢占到的槽位**（不是「全局最新槽位」），
/// 现场指针从该槽的登记格取——两次崩溃同时在飞时不会串槽。
#[cfg(windows)]
unsafe extern "system" fn dump_thread_proc(param: *mut core::ffi::c_void) -> u32 {
    let slot = (param as usize).min(SLOTS - 1);
    let info = SLOT_INFO[slot].load(Ordering::Acquire)
        as *const windows::Win32::System::Diagnostics::Debug::EXCEPTION_POINTERS;
    // P2-07：故障线程已写过最小旁车，这里用完整版（含模块名/RVA）覆盖。
    write_sidecar(info, true, slot);
    write_minidump(info, slot);
    // 名额只在写盘结束后释放：下一份崩溃才允许占用新槽位。
    release_slot();
    0
}

/// 起转储线程并**有界等待**。返回 false = 线程都没起来（调用方降级）。
///
/// `slot` 作为线程参数传下去（R2-02：槽位属于本次崩溃，不读全局单值）。
#[cfg(windows)]
unsafe fn spawn_dump_thread(slot: usize) -> bool {
    use windows::Win32::System::Threading::{
        CreateThread, WaitForSingleObject, THREAD_CREATION_FLAGS,
    };
    let handle = match CreateThread(
        None,
        0,
        Some(dump_thread_proc),
        Some(slot as *const core::ffi::c_void),
        THREAD_CREATION_FLAGS(0),
        None,
    ) {
        Ok(h) => h,
        Err(_) => {
            // 线程起不来：名额必须立刻释放，否则后续崩溃全被拒之门外。
            release_slot();
            return false;
        }
    };
    // 有界等待：正常 MiniDumpNormal 百毫秒级；超时说明卡在 DbgHelp/IO 上，
    // 直接放弃返回（进程本来就要终止，故障线程不能陪葬）。超时这条路径上
    // 名额仍由转储线程自己 release（它还在跑），不在这里放。
    let _ = WaitForSingleObject(handle, DUMP_TIMEOUT_MS);
    let _ = windows::Win32::Foundation::CloseHandle(handle);
    true
}

#[cfg(windows)]
fn current_thread_id() -> u32 {
    // SAFETY: 纯查询当前线程 id。
    unsafe { windows::Win32::System::Threading::GetCurrentThreadId() }
}

#[cfg(windows)]
unsafe extern "system" fn unhandled_filter(
    info: *const windows::Win32::System::Diagnostics::Debug::EXCEPTION_POINTERS,
) -> i32 {
    // 崩溃路径纪律（RS-06）：不取 Mutex、不 format!/String、不 create_dir_all、
    // 不写日志（logger sink 的锁可能就在崩溃点上）。任何失败静默，
    // EXCEPTION_CONTINUE_SEARCH 交回系统默认处理链（WER 照常弹出）。
    if info.is_null() || !DUMP_ENABLED.load(Ordering::Relaxed) {
        return 0;
    }
    // R2-02：先抢「本轮转储」名额——同一时刻只允许一份转储占槽。
    // 抢不到（第二次崩溃且首份还在写盘，最长 8s）就只补 pending 标记让下次
    // 启动提示，**不写**旁车/dmp：写下去就会用同一槽位覆盖首份现场，那正是
    // 本项要消灭的丢失。
    let Some(slot) = try_claim_slot() else {
        write_pending_marker(info);
        return 0;
    };
    // 故障线程 id 与现场指针登记到**本次崩溃的槽位**（dmp 的 ExceptionStream
    // 要指向故障线程；转储线程只读自己那一格，不读全局最新）。
    SLOT_TID[slot].store(current_thread_id(), Ordering::Release);
    SLOT_INFO[slot].store(info as usize, Ordering::Release);
    // 现场落到独立线程 + 有界等待：MiniDumpWriteDump 会挂起全进程并大量
    // 分配，若崩溃点正持 heap/loader/DbgHelp 锁，直接在故障线程上跑会把
    // 处理器挂死到连旁车都写不出（旁车也在同一线程里先写，仍可能被拖住）。
    // 降级边界：进程内线程仍共享 DbgHelp/堆，锁本身被持有时只能靠超时守卫
    // 兜底；完整隔离需外部 helper 进程或 WER LocalDumps（留作后续）。
    /* P2-07（RS-06 修复引入的可靠度回退）：转储线程要写 dmp + 完整旁车，
    而完整旁车里的 `resolve_module` 需要 loader lock、MiniDumpWriteDump 需要
    DbgHelp + 堆——崩溃点恰好持有这些锁时整条线程会挂住，故障线程等满
    DUMP_TIMEOUT_MS 后返回 EXCEPTION_CONTINUE_SEARCH，**dmp 与旁车一起丢**。
    所以先在故障线程上用栈缓冲写一份最小旁车（异常码/地址/时间，不解析模块、
    不分配、不取锁）——这是 RS-06 点名场景（loader-lock 崩溃）唯一还能拿到的
    现场。转储线程成功后再覆盖成完整版。 */
    write_sidecar(info, false, slot);
    // P3-14：原生崩溃不进 `crash-log.json`，补一个 pending 标记让下次启动能提示。
    write_pending_marker(info);
    // 线程起不来时没有更便宜的补救手段：最小旁车已经落盘，这里不再重复解析模块。
    let _ = spawn_dump_thread(slot);
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 标记状态机：正常退出 → 下次启动吃掉标记不打扰；异常退出（无标记 +
    /// 有崩溃记录）→ 报告；首次运行（无标记 + 无记录）→ 不打扰。
    #[test]
    fn marker_semantics() {
        let tmp = std::env::temp_dir().join(format!("vela-crash-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();

        // 首次运行：无标记、无崩溃记录 → None。
        assert!(check_last_shutdown(&tmp).is_none());

        // 正常退出写标记 → 下次启动：吃掉标记，None。
        write_clean_marker(&tmp);
        assert!(check_last_shutdown(&tmp).is_none());
        // 标记已被吃掉：此刻起「异常退出」（模拟：直接查，无标记）。
        // 再造一份崩溃记录 → 报告 Some(dir)。
        let rec = crate::logging::CrashRecord {
            ts: crate::logging::now_ms(),
            kind: "panic".to_string(),
            source: "test".to_string(),
            summary: "boom".to_string(),
        };
        crate::logging::record_crash(
            &tmp.join(crate::logging::CRASH_FILE_NAME),
            rec,
            crate::logging::now_ms(),
        )
        .unwrap();
        assert!(check_last_shutdown(&tmp).is_some());
        // 正常退出再次写标记后又不打扰。
        write_clean_marker(&tmp);
        assert!(check_last_shutdown(&tmp).is_none());

        let _ = std::fs::remove_dir_all(&tmp);
    }

    /// M5：任务管理器硬杀不会留下 crash-log / pending，只有启动时写的
    /// session marker——下次启动必须识别为异常，且只消费一次。
    #[test]
    fn session_marker_detects_hard_kill_once() {
        let tmp = std::env::temp_dir().join(format!("vela-crash-session-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();

        mark_session_open(&tmp);
        assert!(tmp.join(SESSION_MARKER).exists());
        assert!(check_last_shutdown(&tmp).is_some(), "硬杀也要识别");
        assert!(!tmp.join(SESSION_MARKER).exists(), "session 标记必须被消费");
        assert!(check_last_shutdown(&tmp).is_none(), "不应重复报异常");

        let _ = std::fs::remove_dir_all(&tmp);
    }

    /// P3-14：原生 SEH 崩溃不产生 panic 记录，只落 pending 标记——启动仍应
    /// 提示，且标记只消费一次（不重复打扰）。
    #[test]
    fn native_crash_pending_marker_notices_once() {
        let tmp = std::env::temp_dir().join(format!("vela-crash-pending-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();
        std::fs::write(
            tmp.join(CRASH_PENDING),
            b"native-crash ts=1 code=0xc0000005 addr=0x7ff\n",
        )
        .unwrap();

        assert!(check_last_shutdown(&tmp).is_some(), "原生崩溃也要提示");
        assert!(!tmp.join(CRASH_PENDING).exists(), "pending 标记必须被消费");
        assert!(check_last_shutdown(&tmp).is_none(), "不应重复提示");

        let _ = std::fs::remove_dir_all(&tmp);
    }

    /// RS-06：时间戳是纯栈运算（崩溃路径不做 format!），格式固定 14 位。
    #[test]
    fn timestamp_digits_are_fixed_width_utc() {
        assert_eq!(&timestamp_digits(0), b"19700101000000");
        // 2000-02-29T00:00:00Z（闰日边界）。
        assert_eq!(&timestamp_digits(951_782_400), b"20000229000000");
        // 2023-11-14T22:13:20Z。
        assert_eq!(&timestamp_digits(1_700_000_000), b"20231114221320");
        // 2026-10-24T00:00:00Z（本审查批次日期）。
        assert_eq!(&timestamp_digits(1_792_800_000), b"20261024000000");
    }

    /// RS-06：栈缓冲写入器不 panic、不越界，且十六进制补零正确。
    #[test]
    fn stack_buffer_writers() {
        let mut buf = [0u8; 64];
        let mut n = 0usize;
        push_hex(&mut buf, &mut n, 0xC000_0005, 8);
        assert_eq!(&buf[..n], b"0xc0000005");
        let mut n2 = 0usize;
        push_hex(&mut buf, &mut n2, 0x1F, 0);
        assert_eq!(&buf[..n2], b"0x1f");
        let mut n3 = 0usize;
        push_dec(&mut buf, &mut n3, 0);
        assert_eq!(&buf[..n3], b"0");
        let mut n4 = 0usize;
        push_dec(&mut buf, &mut n4, 1_234_567);
        assert_eq!(&buf[..n4], b"1234567");
        // 超长内容截断而不是 panic。
        let mut small = [0u8; 8];
        let mut n5 = 0usize;
        push_str(&mut small, &mut n5, b"0123456789abcdef");
        assert_eq!(n5, 8);
        // UTF-16 → UTF-8：ASCII / 汉字 / 孤立代理降级。
        let mut n6 = 0usize;
        push_utf16(&mut buf, &mut n6, &[b'C' as u16, b'\\' as u16, 0x8DEF]);
        assert_eq!(std::str::from_utf8(&buf[..n6]).unwrap(), "C\\路");
        let mut n7 = 0usize;
        push_utf16(&mut buf, &mut n7, &[0xD800, 0x41]);
        assert!(std::str::from_utf8(&buf[..n7]).is_ok(), "应降级为 U+FFFD");
    }

    /// P3-10：槽位轮转起点必须保证**前两次崩溃不落同一槽位**（旧实现初值
    /// `usize::MAX`，`fetch_add` 返回自增前值：首次 `MAX % 3 == 0` → slot 0，
    /// 第二次 `0 % 3 == 0` → 又是 slot 0，第一次现场被覆盖）。
    #[cfg(windows)]
    #[test]
    fn crash_slots_rotate_from_the_first_crash() {
        // 起点：计数器从 0 起算（不是 usize::MAX）。
        assert_eq!(
            SLOT_SEQ.load(Ordering::Relaxed),
            0,
            "轮转计数器初值必须是 0"
        );
        assert_ne!(slot_of_seq(0), slot_of_seq(1), "前两次崩溃不得共用槽位");
        // 连续 SLOTS 次恰好覆盖全部槽位，第 SLOTS+1 次回到起点。
        let slots: Vec<usize> = (0..SLOTS).map(slot_of_seq).collect();
        assert_eq!(slots, (0..SLOTS).collect::<Vec<_>>());
        assert_eq!(slot_of_seq(SLOTS), slot_of_seq(0), "越过一轮后回到起点");
        // 断言旧初值确实会撞车（锁死本项修复的因果关系）。
        assert_eq!(usize::MAX % SLOTS, 0);
    }

    /// R2-02：同一时刻只允许一份转储占槽。
    ///
    /// 转储线程在飞时（最长 8s 的有界等待）第二次崩溃必须放弃写盘——否则
    /// 旧实现会改写「本轮槽位」全局单值，让首份的转储线程按新槽覆盖第二份，
    /// 而 `vela-N.txt` 的 `dump=vela-N.dmp` 永远没有对应文件，首发现场整份
    /// 丢失。抢占失败还**不得**推进轮转计数（否则首份的槽位会被挤走）。
    ///
    /// 用局部原子量跑真实实现（[`claim_slot_in`]），不扰动进程级
    /// [`SLOT_SEQ`]——上一个用例断言它初值为 0。
    #[cfg(windows)]
    #[test]
    fn dump_slot_is_exclusive_per_crash() {
        let busy = AtomicBool::new(false);
        let seq = AtomicUsize::new(0);
        let first = claim_slot_in(&busy, &seq).expect("首个转储必须抢到名额");
        assert_eq!(first, slot_of_seq(0));
        // 第二次/第三次崩溃：全部被拒，且计数不前进。
        assert!(claim_slot_in(&busy, &seq).is_none(), "转储在飞时不得占槽");
        assert!(claim_slot_in(&busy, &seq).is_none());
        assert_eq!(
            seq.load(Ordering::Relaxed),
            1,
            "抢占失败不得推进槽位轮转（否则首份槽位被挤走）"
        );
        // 释放后下一份崩溃拿到**不同**槽位：前两份现场互不覆盖。
        release_slot_in(&busy);
        let second = claim_slot_in(&busy, &seq).expect("释放后应能再抢");
        assert_ne!(first, second, "第二次崩溃不得复用首份槽位");
        release_slot_in(&busy);
        assert!(claim_slot_in(&busy, &seq).is_some());
        release_slot_in(&busy);
    }

    /// R2-03：clean 标记必须写在 `data_dir` 本身（此前是 `data_dir.parent()`），
    /// 且写成功后 `check_last_shutdown` 读到标记即吃掉、不打扰用户。
    #[test]
    fn clean_marker_is_written_into_data_dir() {
        let tmp = std::env::temp_dir().join(format!("vela-clean-marker-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        // 故意不预建目录：write_clean_marker 自己负责建 data_dir。
        write_clean_marker(&tmp);
        assert!(
            tmp.join(CLEAN_MARKER).exists(),
            "标记必须落在 data_dir 下，而不是 data_dir 的父目录"
        );
        assert!(
            check_last_shutdown(&tmp).is_none(),
            "正常退出不应提示异常退出"
        );
        assert!(!tmp.join(CLEAN_MARKER).exists(), "标记读后即删");
        let _ = std::fs::remove_dir_all(&tmp);
    }

    /// RS-07：保留策略（份数 + 总字节 + 至少留最新一份）。
    #[test]
    fn retention_prefix_respects_count_and_size() {
        // 份数上限：原 10 份已下调（KEEP_MAX*2 个文件 ≤ 旧值）。
        const { assert!(KEEP_MAX * 2 <= 10, "保留上限应低于旧实现") };
        let sizes = [1_000u64; 10];
        assert_eq!(retention_prefix_len(&sizes, 6, u64::MAX), 6);
        // 总字节上限：3k ≤ 3.5k，第 4 个超限。
        assert_eq!(retention_prefix_len(&sizes, 100, 3_500), 3);
        assert_eq!(retention_prefix_len(&[], 6, 100), 0);
        // 单份就超上限：仍保留最新一份（否则永远没有现场）。
        assert_eq!(retention_prefix_len(&[10_000, 1, 1], 6, 100), 1);
    }

    /// RS-07：开关持久化 + 清除只删本模块产出的文件。
    #[test]
    fn dump_switch_and_clear() {
        let tmp = std::env::temp_dir().join(format!("vela-crash-switch-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(tmp.join(CRASHLOG_DIR)).unwrap();

        // 缺省启用（老用户升级后行为不变）。
        assert!(read_dump_enabled(&tmp));
        set_crash_dump_enabled(&tmp, false).unwrap();
        assert!(!dump_enabled());
        assert!(!read_dump_enabled(&tmp));
        set_crash_dump_enabled(&tmp, true).unwrap();
        assert!(dump_enabled());
        assert!(read_dump_enabled(&tmp));

        // 清除：只删 vela-* 的 .dmp/.txt，用户自己放的文件不动。
        let dir = tmp.join(CRASHLOG_DIR);
        for name in ["vela-0.dmp", "vela-0.txt", "vela-1.dmp", "note.md"] {
            std::fs::write(dir.join(name), b"x").unwrap();
        }
        assert_eq!(list_crash_dumps(&tmp).len(), 3);
        assert_eq!(clear_crash_dumps(&tmp).unwrap(), 3);
        assert!(dir.join("note.md").exists(), "非本模块文件不应被删");
        assert_eq!(clear_crash_dumps(&tmp).unwrap(), 0);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    /// RS-06：转储路径在启动期预计算（NUL 结尾、带槽位名、落在 crashlog 下），
    /// 崩溃路径只读取；路径过长时优雅降级为「本次会话不产 dmp」。
    #[cfg(windows)]
    #[test]
    fn dump_paths_are_precomputed() {
        let tmp = std::env::temp_dir().join(format!("vela-crash-paths-{}", std::process::id()));
        let paths = build_paths(&tmp).expect("常规路径应能预计算");
        for slot in 0..SLOTS {
            for (wide, ext) in [(&paths.dmp[slot], ".dmp"), (&paths.txt[slot], ".txt")] {
                let end = wide
                    .iter()
                    .position(|&c| c == 0)
                    .expect("宽字符路径必须以 NUL 结尾");
                assert!(end > 0 && end < wide.len() - 1, "应留出 1 个码元余量");
                let s = String::from_utf16_lossy(&wide[..end]);
                assert!(s.contains(CRASHLOG_DIR), "s={s}");
                assert!(s.ends_with(&format!("vela-{slot}{ext}")), "s={s}");
            }
        }
        // 超长 App Data 路径：预计算失败（调用方据此关闭 dmp 并记 warn）。
        let too_long = tmp.join("x".repeat(PATH_CAP));
        assert!(build_paths(&too_long).is_none());
    }
}
