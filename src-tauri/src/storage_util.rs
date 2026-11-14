//

use std::io;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime};

/// 同进程内并发写的 tmp 唯一序号（仅靠 pid 无法区分两个线程）。
static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// 残件判定阈值：修改时间在此时长之内的 `.tmp-*` 视为**正在被某个写入方
/// 使用**，不得清理。
///
/// 判据为什么不能用 pid：`cleanup_tmp_siblings` 在每次写入前按 `.stem.tmp-*`
/// 前缀扫目录，而并发写入（两窗口同时落同一 JSON）的对端 tmp 同样带该前缀——
/// 删掉它就是让对方的 `rename` 撞 ENOENT，本次写入静默丢失。存活期闸门把
/// 「正在写」与「进程被杀留下的残件」分开：前者年轻，后者早过窗口。
///
/// RD-06：backup.rs 的 tmp 命名不同（`vela-*.json.<pid>-<seq>.tmp`），但判据
/// 必须同一口径，故 [`tmp_is_in_flight`] 与它一起对本模块外可见（pub(crate)）。
pub(crate) const STALE_TMP_AGE: Duration = Duration::from_secs(60);

/// 原子写文本文件（UTF-8）：tmp → sync → rename（存在则替换）。
pub fn write_text_atomic(path: &Path, contents: &str) -> io::Result<()> {
    let dir = path.parent().unwrap_or_else(|| Path::new("."));
    let stem = path.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    // P2：tmp 名追加进程内自增序号——只用 pid 时，同进程两个线程写同一路径
    // 会拿到同一个 tmp 名（交错写入 → 交替丢内容）。
    let tmp = dir.join(format!(
        ".{stem}.tmp-{}-{}",
        std::process::id(),
        TMP_SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    // 顺手清掉上次被杀进程留下的同前缀残件（best-effort）。
    cleanup_tmp_siblings(path);
    {
        use std::io::Write;
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(contents.as_bytes())?;
        f.sync_all()?;
    }
    // RD-07：改名只有一条实现（见 [`replace_file`] 的注释），不再「先 std
    // rename，失败再 Win32」——那一步在 Windows 上永远成功，WIN32 分支是死码。
    let result = replace_file(&tmp, path);
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result
}

/// 原子替换改名：本仓库**唯一**的「目标已存在也要覆盖」改名实现（RD-07）。
///
/// - Windows：`MoveFileExW(REPLACE_EXISTING | WRITE_THROUGH)`——覆盖目标，
///   且要等目录项真正落盘才返回（普通 rename 不保证，断电可能丢改名）。
/// - POSIX：`rename(2)` 本身就是原子覆盖。
///
/// 调用面约定：目标**必须**被替换（JSON 状态、备份发布、涂鸦重存、崩溃记录
/// 重写）才用它；用户可见的「移动到不冲突的新名字」（files.rs 的
/// unique_destination / 撤销恢复 / 数据库归档）仍用裸 `fs::rename`——那些
/// 场景下目标意外存在应当是错误，而不是静默覆盖。
pub(crate) fn replace_file(src: &Path, dest: &Path) -> io::Result<()> {
    #[cfg(windows)]
    {
        win_move_replace(src, dest)
    }
    #[cfg(not(windows))]
    {
        std::fs::rename(src, dest)
    }
}

/// 存活期闸门判据（RD-06 共用）：mtime 距今**不足** `min_age` = 该 tmp 可能
/// 仍在某个写入方手里，不得清理。读不到 mtime 时保守按「陈旧」处理（与旧
/// 行为一致：无主残件该清，否则永久滞留）。
pub(crate) fn tmp_is_in_flight(
    modified: Option<SystemTime>,
    now: SystemTime,
    min_age: Duration,
) -> bool {
    modified
        .and_then(|t| now.duration_since(t).ok())
        .is_some_and(|age| age < min_age)
}

/// 写前清理同目录下陈旧进程留下的同前缀 tmp 残件（best-effort）。
///
/// 只清「修改时间早于 [`STALE_TMP_AGE`]」的条目：并发写入方的在途 tmp 不可删
/// （删了对方 rename 必失败），进程被杀留下的残件则早已越过阈值。
pub fn cleanup_tmp_siblings(path: &Path) {
    cleanup_tmp_siblings_older_than(path, STALE_TMP_AGE);
}

/// [`cleanup_tmp_siblings`] 的可注入阈值版本（单测用零阈值验「真会删」）。
fn cleanup_tmp_siblings_older_than(path: &Path, min_age: Duration) {
    let Some(dir) = path.parent() else { return };
    let Some(stem) = path.file_name().and_then(|n| n.to_str()) else {
        return;
    };
    let prefix = format!(".{stem}.tmp-");
    let now = SystemTime::now();
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.filter_map(|e| e.ok()) {
            let n = entry.file_name().to_string_lossy().to_string();
            if !n.starts_with(&prefix) {
                continue;
            }
            let modified = entry.metadata().and_then(|m| m.modified()).ok();
            if tmp_is_in_flight(modified, now, min_age) {
                continue;
            }
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// Windows 的覆盖式改名实现（RD-07：由 [`replace_file`] 直接调用，不再是
/// `std::fs::rename` 失败后的降级分支——后者在 Windows 上目标存在也成功，
/// 降级分支永远不可达，WRITE_THROUGH 从未生效）。
#[cfg(windows)]
fn win_move_replace(src: &Path, dest: &Path) -> io::Result<()> {
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::MoveFileExW;
    use windows::Win32::Storage::FileSystem::MOVEFILE_REPLACE_EXISTING;
    use windows::Win32::Storage::FileSystem::MOVEFILE_WRITE_THROUGH;

    fn wide(p: &Path) -> Vec<u16> {
        use std::os::windows::ffi::OsStrExt;
        p.as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }
    let ok = unsafe {
        MoveFileExW(
            PCWSTR(wide(src).as_ptr()),
            PCWSTR(wide(dest).as_ptr()),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if ok.is_ok() {
        Ok(())
    } else {
        let err = io::Error::last_os_error();
        Err(io::Error::new(
            err.kind(),
            format!("MoveFileExW 失败：{err}"),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_file(name: &str) -> std::path::PathBuf {
        let p = std::env::temp_dir().join(format!("vela-atomic-{}-{name}", std::process::id()));
        let _ = std::fs::remove_file(&p);
        p
    }

    #[test]
    fn writes_new_and_replaces_existing() {
        let p = tmp_file("a.json");
        write_text_atomic(&p, "{\"v\":1}").unwrap();
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "{\"v\":1}");
        // 覆盖已有目标（Windows 上走 MoveFileExW 分支）。
        write_text_atomic(&p, "{\"v\":2}").unwrap();
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "{\"v\":2}");
        let _ = std::fs::remove_file(&p);
    }

    /// RD-07：改名的唯一实现必须能覆盖已存在的目标，且不留 tmp 残件——
    /// 旧实现「先 std::fs::rename，失败再 Win32」在 Windows 上第一步就成功，
    /// WRITE_THROUGH 的降级分支是死码。这里直接对 replace_file 做契约测试，
    /// 无论平台都验证「目标存在 → 成功且内容为新值」。
    #[test]
    fn replace_file_overwrites_existing_target() {
        let dir = std::env::temp_dir().join(format!(
            "vela-replace-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("payload.tmp");
        let dest = dir.join("state.json");
        std::fs::write(&src, b"new").unwrap();
        std::fs::write(&dest, b"old").unwrap();
        replace_file(&src, &dest).unwrap();
        assert!(!src.exists(), "改名后源不得残留");
        assert_eq!(std::fs::read_to_string(&dest).unwrap(), "new");
        // 目标不存在同样可用（首次落盘路径）。
        let dest2 = dir.join("fresh.json");
        std::fs::write(&src, b"first").unwrap();
        replace_file(&src, &dest2).unwrap();
        assert_eq!(std::fs::read_to_string(&dest2).unwrap(), "first");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// RD-06 共用判据：只有越过存活期窗口的 tmp 才算「可清理」。
    #[test]
    fn in_flight_gate_only_excludes_young_tmp() {
        let now = SystemTime::now();
        let young = Some(now - Duration::from_secs(1));
        let old = Some(now - Duration::from_secs(120));
        assert!(tmp_is_in_flight(young, now, Duration::from_secs(60)));
        assert!(!tmp_is_in_flight(old, now, Duration::from_secs(60)));
        // 读不到 mtime：按陈旧处理（无主残件该清）。
        assert!(!tmp_is_in_flight(None, now, Duration::from_secs(60)));
    }

    #[test]
    fn cleanup_removes_only_stale_matching_tmp() {
        let dir = std::env::temp_dir().join(format!("vela-atomic-dir-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let main = dir.join("state.json");
        write_text_atomic(&main, "x").unwrap();
        // 手放一个残件 + 一个无关 tmp。
        std::fs::write(dir.join(".state.json.tmp-9999"), b"stale").unwrap();
        std::fs::write(dir.join(".other.json.tmp-1"), b"keep").unwrap();
        cleanup_tmp_siblings(&main);
        // 刚写入的残件可能是并发写入方的在途 tmp，必须保留（存活期闸门）。
        assert!(dir.join(".state.json.tmp-9999").exists());
        assert!(dir.join(".other.json.tmp-1").exists());
        // 零阈值 = 一切均视为陈旧：证明闸门只是延迟清理，不是放弃清理。
        cleanup_tmp_siblings_older_than(&main, Duration::ZERO);
        assert!(!dir.join(".state.json.tmp-9999").exists());
        assert!(dir.join(".other.json.tmp-1").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
