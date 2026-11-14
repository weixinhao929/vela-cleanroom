//! 启动安全模式（M5 / ADR-0013 第 4 条）。
//!
//! 判定分两步：
//! 1. `crash_dump::check_last_shutdown` 用 clean marker + session marker 判断
//!    上次是否异常退出（任务管理器硬杀也覆盖）；
//! 2. 本模块把「异常」或已持久化的安全模式标记转成运行期开关，供窗口层、
//!    任务栏注入、低级钩子与卫星监督器共同读取。
//!
//! 安全模式**持久到用户显式恢复**（托盘「重新启用高级集成」），不在下一次
//! 正常退出时自动清除——否则崩溃循环会每次重新放宽高级能力。

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

const SAFE_MODE_FILE: &str = "startup-safe-mode.json";

/// 持久化状态。`safe=false` 也会落盘，明确覆盖上一次崩溃留下的标记。
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
struct SafeModeState {
    safe: bool,
    #[serde(default)]
    reason: Option<String>,
    #[serde(default)]
    since_ms: Option<i64>,
}

static SAFE_MODE: AtomicBool = AtomicBool::new(false);
static SAFE_REASON: Mutex<Option<String>> = Mutex::new(None);

fn state_path(data_dir: &Path) -> PathBuf {
    data_dir.join(SAFE_MODE_FILE)
}

fn read_state(path: &Path) -> Option<SafeModeState> {
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

fn write_state(data_dir: &Path, state: &SafeModeState) -> Result<(), String> {
    std::fs::create_dir_all(data_dir).map_err(|e| format!("创建数据目录失败: {e}"))?;
    let text =
        serde_json::to_string_pretty(state).map_err(|e| format!("序列化安全模式失败: {e}"))?;
    crate::storage_util::write_text_atomic(&state_path(data_dir), &text)
        .map_err(|e| format!("写入安全模式失败: {e}"))
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// setup 早期调用一次：读取持久化标记，并把本次异常退出升级为安全模式。
/// 返回本次是否安全模式；同时初始化全局开关。
pub fn init(data_dir: Option<&Path>, abnormal_last_shutdown: bool) -> bool {
    let persisted = data_dir.and_then(|dir| read_state(&state_path(dir)));
    let mut reason = persisted.as_ref().and_then(|s| s.reason.clone());
    let safe = abnormal_last_shutdown || persisted.as_ref().is_some_and(|s| s.safe);

    if abnormal_last_shutdown {
        reason = Some("上次异常退出，已进入安全模式".to_string());
        if let Some(dir) = data_dir {
            let state = SafeModeState {
                safe: true,
                reason: reason.clone(),
                since_ms: Some(now_ms()),
            };
            if let Err(e) = write_state(dir, &state) {
                log::warn!("startup_guard: 持久化安全模式失败: {e}");
            }
        }
    }

    SAFE_MODE.store(safe, Ordering::SeqCst);
    *SAFE_REASON.lock().unwrap_or_else(|p| p.into_inner()) = reason.clone();
    if safe {
        log::warn!(
            "startup_guard: 安全模式开启（{}）；注入 / 低级钩子 / 卫星进程不加载",
            reason.as_deref().unwrap_or("未知原因")
        );
    } else {
        log::info!("startup_guard: 正常启动");
    }
    safe
}

pub fn is_safe() -> bool {
    SAFE_MODE.load(Ordering::SeqCst)
}

pub fn reason() -> Option<String> {
    SAFE_REASON
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clone()
}

/// 托盘「重新启用高级集成」：清除持久化标记并翻转运行期开关。
/// 调用方负责随后重启任务栏注入 / 低级钩子 / 卫星监督器。
pub fn clear(data_dir: Option<&Path>) -> Result<(), String> {
    if let Some(dir) = data_dir {
        let state = SafeModeState {
            safe: false,
            reason: None,
            since_ms: Some(now_ms()),
        };
        write_state(dir, &state)?;
    }
    SAFE_MODE.store(false, Ordering::SeqCst);
    *SAFE_REASON.lock().unwrap_or_else(|p| p.into_inner()) = None;
    log::info!("startup_guard: 已清除安全模式，等待高级集成重新启用");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    static TEST_LOCK: Mutex<()> = Mutex::new(());

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "vela-startup-guard-{tag}-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    #[test]
    fn first_run_is_normal() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        let dir = temp_dir("first");
        assert!(!init(Some(&dir), false));
        assert!(!is_safe());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn abnormal_shutdown_persists_safe_mode() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        let dir = temp_dir("abnormal");
        assert!(init(Some(&dir), true));
        assert!(is_safe());
        assert!(reason().is_some());
        // 下一次正常启动仍保持，直到显式 clear。
        assert!(init(Some(&dir), false));
        assert!(is_safe());
        clear(Some(&dir)).expect("clear");
        assert!(!is_safe());
        assert!(!init(Some(&dir), false));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn clear_survives_restart_without_new_abnormal_event() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        let dir = temp_dir("clear");
        assert!(init(Some(&dir), true));
        clear(Some(&dir)).expect("clear");
        assert!(!init(Some(&dir), false));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
