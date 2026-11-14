//! Shell 打开原语（P2-8）：explorer / open / xdg-open 的唯一启动入口。
//!
//! 此前 11 处各自写平台分支与子进程回收；错误文案、`reap_child` 使用不一致。
//! 本模块只负责「启动并回收」，路径安全（UNC/存在性）与窗口闸门仍由调用方
//! 保留。

use std::ffi::OsStr;
use std::process::{Child, Command};

/// spawn 出的子进程交后台线程 `wait()` 回收，避免常驻应用累积僵尸句柄。
pub(crate) fn reap_child(mut child: Child) {
    std::thread::spawn(move || {
        let _ = child.wait();
    });
}

fn spawn(mut cmd: Command) -> Result<(), String> {
    cmd.spawn().map(reap_child).map_err(|e| e.to_string())
}

/// 用系统 Shell 打开路径 / URL / `shell:` / `ms-settings:`。
pub(crate) fn open_explorer(arg: &OsStr) -> Result<(), String> {
    #[cfg(windows)]
    {
        let mut cmd = Command::new("explorer");
        cmd.arg(arg);
        spawn(cmd)
    }
    #[cfg(target_os = "macos")]
    {
        let mut cmd = Command::new("open");
        cmd.arg(arg);
        spawn(cmd)
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let mut cmd = Command::new("xdg-open");
        cmd.arg(arg);
        spawn(cmd)
    }
}

/// 在资源管理器中定位（Windows `/select`；其他平台退回打开父目录）。
pub(crate) fn reveal_in_explorer(path: &str) -> Result<(), String> {
    #[cfg(windows)]
    {
        let mut cmd = Command::new("explorer");
        cmd.arg("/select").arg(path);
        spawn(cmd)
    }
    #[cfg(not(windows))]
    {
        let parent = std::path::Path::new(path)
            .parent()
            .map(|p| p.as_os_str().to_os_string())
            .unwrap_or_else(|| path.into());
        open_explorer(&parent)
    }
}

/// 交给系统默认处理器打开 URL。
pub(crate) fn open_url_default(url: &str) -> Result<(), String> {
    open_explorer(OsStr::new(url))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spawn_reports_missing_program() {
        let cmd = Command::new("vela-definitely-missing-binary-xyz");
        assert!(spawn(cmd).is_err(), "不存在的程序必须以 Err 返回");
    }

    #[test]
    fn reap_child_accepts_short_lived_process() {
        let child = if cfg!(windows) {
            Command::new("cmd").args(["/C", "exit 0"]).spawn()
        } else {
            Command::new("sh").args(["-c", "exit 0"]).spawn()
        }
        .expect("spawn short-lived child");
        reap_child(child);
        // 回收线程是 detach 的；这里只验证调用本身不 panic/不阻塞。
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
}
