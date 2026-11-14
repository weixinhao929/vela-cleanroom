//! 按 key 键控的协作式取消作业登记。
//!
//! 三个域（文件搬运 / 批量删除 / 文件哈希）此前各维护一套「按 key 注册
//! AtomicBool + Drop 摘除」的账本，形状与清理路径各不相同。这里把
//! key→flag 的登记、取消与生命周期收进一个模块；各域只保留自己的循环与
//! 检查点语义（例：搬运在条目边界检查、哈希按块检查）。
//!
//! 同一 key 允许登记多个作业（同一路径并发哈希各自独立可取消）。

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

struct Entry {
    id: u64,
    key: String,
    flag: Arc<AtomicBool>,
}

static ENTRIES: OnceLock<Mutex<Vec<Entry>>> = OnceLock::new();
static NEXT_ID: AtomicU64 = AtomicU64::new(1);

fn table() -> &'static Mutex<Vec<Entry>> {
    ENTRIES.get_or_init(|| Mutex::new(Vec::new()))
}

/// 一个在飞作业的取消句柄。Drop 时自动从登记表摘除（正常结束、`?` 提前
/// 返回与 panic 展开都会走到），晚到的取消随后是 no-op。
pub struct JobHandle {
    id: u64,
    flag: Arc<AtomicBool>,
}

impl JobHandle {
    pub fn is_cancelled(&self) -> bool {
        self.flag.load(Ordering::SeqCst)
    }

    /// 取出可移动的取消标志（跨线程交给阻塞任务时用；句柄本身仍持有登记）。
    pub fn flag(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.flag)
    }
}

impl Drop for JobHandle {
    fn drop(&mut self) {
        let mut entries = table().lock().unwrap_or_else(|p| p.into_inner());
        entries.retain(|e| e.id != self.id);
    }
}

/// 登记一个在飞作业，返回取消句柄。
pub fn register(key: impl Into<String>) -> JobHandle {
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    let flag = Arc::new(AtomicBool::new(false));
    let mut entries = table().lock().unwrap_or_else(|p| p.into_inner());
    entries.push(Entry {
        id,
        key: key.into(),
        flag: Arc::clone(&flag),
    });
    JobHandle { id, flag }
}

/// 取消某个 key 下全部在飞作业，返回被置位的数量。
pub fn cancel(key: &str) -> usize {
    let entries = table().lock().unwrap_or_else(|p| p.into_inner());
    let mut n = 0;
    for e in entries.iter().filter(|e| e.key == key) {
        e.flag.store(true, Ordering::SeqCst);
        n += 1;
    }
    n
}

/// 取消全部在飞作业（应用退出 / 用户放弃时用），返回被置位的数量。
pub fn cancel_all() -> usize {
    let entries = table().lock().unwrap_or_else(|p| p.into_inner());
    for e in entries.iter() {
        e.flag.store(true, Ordering::SeqCst);
    }
    entries.len()
}

/// 在飞作业数（诊断 / 单测用）。
pub fn inflight_count() -> usize {
    table().lock().unwrap_or_else(|p| p.into_inner()).len()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn register_cancel_and_cleanup() {
        let a = register("job-test-a");
        assert!(inflight_count() >= 1);
        assert!(!a.is_cancelled());
        assert_eq!(cancel("job-test-a"), 1);
        assert!(a.is_cancelled());

        // 同一 key 允许多个在飞作业（并发哈希同一路径）。
        let b = register("job-test-a");
        assert_eq!(cancel("job-test-a"), 2);
        assert!(b.is_cancelled());

        let c = register("job-test-other");
        assert!(cancel_all() >= 3);
        assert!(c.is_cancelled());

        drop(a);
        drop(b);
        drop(c);
        // 本键的三个句柄都已摘除；全局表里可能还有并行用例的登记。
        assert_eq!(cancel("job-test-a"), 0);
    }
}
