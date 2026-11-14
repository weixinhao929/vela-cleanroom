//! 文件监视原语（P2-8）：notify watcher 与事件通道的唯一创建入口。
//!
//! 三个域（auto_organize / live_folder / shortcut_watch）的**生命周期策略**
//! 不同（批次、去抖、目录自愈、owner 回收），不强行合并；这里只统一：
//! - `recommended_watcher` 创建与错误文案；
//! - 单目录 / 多目录（父目录并集）注册与「一个都没成功」判定。
//!
//! 接收线程与停止语义仍由各域持有：drop watcher → Sender 关闭 → 接收线程
//! Disconnected 退出。

use std::path::Path;
use std::sync::mpsc::Receiver;

use notify::Watcher;

pub(crate) struct WatchChannel {
    pub watcher: notify::RecommendedWatcher,
    pub rx: Receiver<notify::Result<notify::Event>>,
}

fn channel() -> Result<
    (
        notify::RecommendedWatcher,
        Receiver<notify::Result<notify::Event>>,
    ),
    String,
> {
    let (tx, rx) = std::sync::mpsc::channel();
    let watcher = notify::recommended_watcher(tx).map_err(|e| format!("创建监视器失败：{e}"))?;
    Ok((watcher, rx))
}

/// 监视单个路径；递归模式由调用方决定。
pub(crate) fn watch_one(path: &Path, recursive: bool) -> Result<WatchChannel, String> {
    let (mut watcher, rx) = channel()?;
    let mode = if recursive {
        notify::RecursiveMode::Recursive
    } else {
        notify::RecursiveMode::NonRecursive
    };
    watcher
        .watch(path, mode)
        .map_err(|e| format!("监视目录失败（{}）：{e}", path.display()))?;
    Ok(WatchChannel { watcher, rx })
}

/// 监视多个目录（非递归）；部分目录失败只告警，全部失败才报错。
pub(crate) fn watch_many(paths: &[String]) -> Result<WatchChannel, String> {
    let (mut watcher, rx) = channel()?;
    let mut watched = 0usize;
    for dir in paths {
        match watcher.watch(Path::new(dir), notify::RecursiveMode::NonRecursive) {
            Ok(()) => watched += 1,
            Err(e) => log::warn!("监视跳过目录（{dir}）：{e}"),
        }
    }
    if watched == 0 {
        return Err("没有可监视的目录".into());
    }
    Ok(WatchChannel { watcher, rx })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir =
            std::env::temp_dir().join(format!("vela-watcher-{tag}-{}-{nanos}", std::process::id()));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn watch_one_temp_dir_succeeds() {
        let dir = temp_dir("one");
        let ch = watch_one(&dir, false).expect("watch temp dir");
        drop(ch);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn watch_many_requires_at_least_one_live_dir() {
        assert!(watch_many(&[]).is_err());

        let missing = temp_dir("missing");
        fs::remove_dir_all(&missing).expect("remove temp dir");
        match watch_many(&[missing.to_string_lossy().into_owned()]) {
            Ok(_) => panic!("missing dir must fail"),
            Err(err) => assert!(err.contains("没有可监视的目录")),
        }
    }

    #[test]
    fn watch_many_tolerates_partial_failure() {
        let dir = temp_dir("partial");
        let missing = dir.join("does-not-exist");
        let ch = watch_many(&[
            dir.to_string_lossy().into_owned(),
            missing.to_string_lossy().into_owned(),
        ])
        .expect("one live dir is enough");
        drop(ch);
        let _ = fs::remove_dir_all(&dir);
    }
}
