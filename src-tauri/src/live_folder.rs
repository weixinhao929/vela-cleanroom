//

use std::path::Path;
use std::sync::mpsc::RecvTimeoutError;
use std::time::Duration;

use notify::Event;
use serde::{Deserialize, Serialize};

use crate::command_result::{blocking_msg, CommandResult};
use crate::watch_registry::{Fnv1a, WatchRegistry, WatchSlot};

/// 静默期：事件停止涌入该时长后才发一条变更（爆发合并成一次重拉）。
const QUIET_MS: u64 = 300;
/// 最大延迟：自首个脏事件起最迟该时长必须发一条（持续写入目录的保底）。
const MAX_LATENCY_MS: u64 = 2_000;
/// 目录消失后等待重现的探测周期。
const RESURRECT_POLL_MS: u64 = 1_000;

#[derive(Clone, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LiveFolderConfig {
    pub instance_id: String,
    /// 要实时同步的目录（空 = 移除该实例的监视）。
    #[serde(default)]
    pub path: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveFolderResult {
    pub instance_id: String,
    /// None = 绑定成功；Some(原因) = 校验/监视失败（前端回退轮询）。
    pub error: Option<String>,
}

/// 路径归一（比较用）：正斜杠统一反斜杠 + 小写。
fn norm_path(p: &str) -> String {
    p.replace('/', "\\").to_lowercase()
}

fn path_hash(path: &str) -> u64 {
    // FxHash 级别即可（只在本进程内比较是否变化）；算法本体与另外两个域共用。
    let mut h = Fnv1a::new();
    h.feed(&norm_path(path));
    h.finish()
}

/// 绑定校验（纯函数 + 文件系统探测，可单测）：见模块注释的拒绝清单。
///
/// C11：判定收到 [`crate::path_policy`]（`Use::WatchBind`）——本模块此前的
/// 系统目录黑名单（环境变量 + `canonical_norm` 归一）与 files.rs 的围栏是
/// 两份并行口径，现在只有一份。这里只把拒绝原因翻成本模块既有的话术
/// （前端把它原样显示给用户，措辞保持不变）。
///
/// `pub(crate)`：auto_organize（R3-01）在「建 watcher / 一键扫描」前复用同一
/// 套校验——UNC、盘根、系统目录、回收站、符号链接目录一律不绑。
pub(crate) fn validate_live_path(raw: &str) -> Result<(), String> {
    use crate::path_policy::{check, Denial, Use};
    let path = Path::new(raw);
    match check(path, Use::WatchBind) {
        Ok(()) => Ok(()),
        Err(Denial::EmptyPath) => Err("路径为空".into()),
        Err(Denial::NetworkPath) => Err("不支持网络路径".into()),
        // 盘根与「没有普通分量」的形态，本模块一直叫「不支持盘根目录」。
        Err(Denial::NoName) => Err("不支持盘根目录".into()),
        Err(Denial::DevicePath) => Err("不支持设备或 verbatim 路径".into()),
        Err(Denial::RecycleBin) => Err("回收站不可绑定".into()),
        Err(Denial::ProtectedData) => Err("系统目录不可绑定".into()),
        Err(Denial::CriticalSystemDir) => Err("系统目录不可绑定".into()),
        Err(Denial::Symlink) => Err("不支持符号链接目录".into()),
        Err(Denial::NotADirectory) => Err("不是目录".into()),
        Err(Denial::Missing) => Err("目录不存在".into()),
        // 形态类拒绝（`..` / `.` / 8.3 / 尾点空格 / 解析不出）：此前靠
        // canonicalize 归一后比对，现在在词法层直接拒。话术沿用「不支持」
        // 系列，前端只展示原因。
        Err(
            Denial::ParentComponent
            | Denial::CurComponent
            | Denial::TrailingDotOrSpace
            | Denial::ShortName
            | Denial::Unresolvable
            | Denial::NotUnderRoot,
        ) => Err("路径形态不可绑定（含上级引用 / 短名 / 尾点空格）".into()),
    }
}

/// watcher 本体由注册表持有：条目被替换/移除时 drop watcher → 事件 Sender
/// 关闭 → 接收线程断连退出（与 auto_organize 相同的干净停止语义）。
/// 条目的 owner 是注册来源窗口：窗口销毁时集中回收其名下条目（前端 cleanup
/// 不会跑的崩溃/强销场景，防止 watcher 与接收线程按实例 id 永久残留）。
static LIVE_WATCHERS: WatchRegistry = WatchRegistry::new();

/// 窗口销毁时回收其名下的全部 watcher（lib.rs 的 RunEvent::Destroyed 钩子）。
pub fn drop_window(label: &str) {
    // 静默回收（与迁移前的 `retain` 同语义，不新增日志噪音）；注册表负责
    // 退役标记 + drop 句柄。
    let _ = LIVE_WATCHERS.remove_owner(label);
}

/// 广播一条变更事件。P3（与 clipboard 事件同口径）：走 `emit_filter` 限定
/// 受信窗口——全局 `emit` 会把用户正在浏览的目录路径投给任意可 listen 的
/// WebView（含 web-preview 远程页）。
fn emit_live_change(app: &tauri::AppHandle, instance_id: &str, path: &str) {
    #[derive(serde::Serialize, Clone)]
    #[serde(rename_all = "camelCase")]
    struct Payload<'a> {
        instance_id: &'a str,
        path: &'a str,
    }
    let _ = tauri::Emitter::emit_filter(
        app,
        "live-folder:change",
        Payload { instance_id, path },
        |win| match win {
            tauri::EventTarget::WebviewWindow { label }
            | tauri::EventTarget::Webview { label }
            | tauri::EventTarget::Window { label }
            | tauri::EventTarget::AnyLabel { label } => crate::trusted_window(label),
            _ => false,
        },
    );
}

/// 目录本体消失后的等待重现（接收线程内调用）：notify 句柄挂在已删除的
/// 目录对象上，之后重建的同名目录事件永远收不到。周期探测目录是否重现，
/// 重现即重建 watcher 并按哈希一致性替换注册表条目——旧 Sender 随旧
/// watcher 被 drop，调用方的外层 recv 随即 Disconnected 自然退出。channel
/// 断连（注销/窗口销毁/条目已换绑）立即返回。
fn await_dir_resurrect(
    app: &tauri::AppHandle,
    rx: &std::sync::mpsc::Receiver<notify::Result<Event>>,
    instance_id: &str,
    path: &str,
) {
    loop {
        match rx.recv_timeout(Duration::from_millis(RESURRECT_POLL_MS)) {
            Err(RecvTimeoutError::Disconnected) => return,
            Err(RecvTimeoutError::Timeout) => {
                if !Path::new(path).is_dir() {
                    continue;
                }
                match spawn_live_watcher(app, instance_id, path) {
                    Ok(w) => {
                        let h = path_hash(path);
                        // 指纹一致才替换：期间用户换绑了别的目录（或已注销）时
                        // 不覆盖新状态；未命中则丢弃新 watcher（其线程随 Sender
                        // drop 退出）。注册表换句柄时旧句柄一并 drop。
                        LIVE_WATCHERS.replace_watcher_if(instance_id, h, w);
                    }
                    Err(_) => { /* 重建失败（校验不过等）：下轮探测再试 */ }
                }
                return;
            }
            Ok(_) => { /* 旧句柄的残留事件：忽略 */ }
        }
    }
}

/// 为一个实例建 watcher + 接收线程。所有 event kind 都算脏（对目录列表而
/// 言创建/删除/改名/修改都可能改变展示），不去分辨具体种类。
fn spawn_live_watcher(
    app: &tauri::AppHandle,
    instance_id: &str,
    path: &str,
) -> Result<notify::RecommendedWatcher, String> {
    let crate::watcher_pool::WatchChannel { watcher, rx } =
        crate::watcher_pool::watch_one(Path::new(path), false)?;
    let app = app.clone();
    let instance_id = instance_id.to_string();
    let path = path.to_string();
    std::thread::spawn(move || {
        // 首个脏事件的时间戳：None = 干净。等待时长取「静默期」与「距最大
        // 延迟的剩余时间」的较小者——持续写入的目录最迟 MAX_LATENCY 冲刷。
        let mut dirty_since: Option<std::time::Instant> = None;
        loop {
            let timeout = match dirty_since {
                Some(t0) => {
                    let remain_ms = MAX_LATENCY_MS.saturating_sub(t0.elapsed().as_millis() as u64);
                    Duration::from_millis(QUIET_MS.min(remain_ms))
                }
                None => Duration::from_millis(QUIET_MS),
            };
            match rx.recv_timeout(timeout) {
                Ok(_) => {
                    if dirty_since.is_none() {
                        dirty_since = Some(std::time::Instant::now());
                    }
                }
                Err(RecvTimeoutError::Timeout) => {
                    // 目录本体仍在？部分文件系统不为目录自删派发事件——句柄
                    // 挂在旧目录对象上，重建后的同名目录事件永远收不到，须
                    // 主动探测转入自愈等待（见 await_dir_resurrect）。
                    if !Path::new(&path).is_dir() {
                        if dirty_since.take().is_some() {
                            emit_live_change(&app, &instance_id, &path);
                        }
                        await_dir_resurrect(&app, &rx, &instance_id, &path);
                        continue;
                    }
                    if dirty_since.take().is_some() {
                        emit_live_change(&app, &instance_id, &path);
                    }
                }
                Err(RecvTimeoutError::Disconnected) => {
                    if dirty_since.take().is_some() {
                        emit_live_change(&app, &instance_id, &path);
                    }
                    break;
                }
            }
        }
    });
    Ok(watcher)
}

/// 按实例 id upsert 实时文件夹绑定：路径未变跳过拆建；路径空 = 移除；
/// 未提及的实例保持不动（多实例互不踩踏）。逐条返回校验结果。
/// P3（主线程冻结）：`validate_live_path` 的 symlink_metadata 与
/// `watcher.watch()` 都会碰盘——映射盘符（Z:\foo 指向断连的网络共享）不被
/// UNC 前缀拦截，stat 可阻塞数秒；同步命令跑在主线程会冻结所有窗口
/// （同 files.rs open_path 的口径），本体挪 spawn_blocking。
#[tauri::command]
pub async fn apply_live_folders(
    window: tauri::Window,
    app: tauri::AppHandle,
    configs: Vec<LiveFolderConfig>,
) -> CommandResult<Vec<LiveFolderResult>> {
    // P2-10：改写「实时文件夹监视配置」与 rename_path 同级，收口到 `Cap::Ui`
    // （settings + widget-* + launcher）；零交互的 `taskbar-net` 与注入面最大的
    // `snip` 不得重配监视目录。此前是布尔档 `require_trusted`。
    crate::require_cap(&window, crate::Cap::Ui)?;
    let window_label = window.label().to_string();
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]，JoinError 由 command_result
    // 统一翻译（原 `.map_err(|e| format!("实时文件夹任务失败: {e}"))`）。
    blocking_msg(move || apply_live_folders_impl(app, configs, window_label)).await
}

fn apply_live_folders_impl(
    app: tauri::AppHandle,
    configs: Vec<LiveFolderConfig>,
    window_label: String,
) -> Result<Vec<LiveFolderResult>, String> {
    let mut results = Vec::with_capacity(configs.len());
    for c in configs {
        let h = path_hash(&c.path);
        if c.path.is_empty() {
            LIVE_WATCHERS.remove(&c.instance_id);
            results.push(LiveFolderResult {
                instance_id: c.instance_id,
                error: None,
            });
            continue;
        }
        let unchanged = LIVE_WATCHERS.probe(&c.instance_id).map(|p| p.fingerprint) == Some(h);
        if unchanged {
            /* R3-10：路径没变就不重建 watcher，但**归属**必须跟着本次登记的
            窗口走。此前早退分支完全不碰归属：跨屏迁移 / 窗口重建时新旧两窗
            先后登记同一个 instanceId，条目仍记在旧 label 名下，旧窗销毁触发
            `drop_window` 会按 label 把新窗正在用的 watcher 一起删掉（登记侧
            拿到的是 `error: None`，前端不会回退轮询，实时刷新永久失效）。*/
            LIVE_WATCHERS.rebind_owner(&c.instance_id, &window_label);
            results.push(LiveFolderResult {
                instance_id: c.instance_id,
                error: None,
            });
            continue;
        }
        let spawned = validate_live_path(&c.path)
            .and_then(|()| spawn_live_watcher(&app, &c.instance_id, &c.path));
        match spawned {
            Ok(watcher) => {
                // 路径变化 = 同 key 装新指纹：注册表替换旧条目（先退役再 drop，
                // 旧接收线程据此不把这次正常拆建记成意外死亡）。
                LIVE_WATCHERS.install(&c.instance_id, WatchSlot::new(watcher, h, &window_label));
                results.push(LiveFolderResult {
                    instance_id: c.instance_id,
                    error: None,
                });
            }
            Err(e) => {
                // 绑定失败不留半开条目：该实例维持无监视，前端按返回值回退轮询。
                LIVE_WATCHERS.remove(&c.instance_id);
                results.push(LiveFolderResult {
                    instance_id: c.instance_id,
                    error: Some(e),
                });
            }
        }
    }
    Ok(results)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_rejects_unc_root_blacklist_and_missing() {
        assert!(validate_live_path("").is_err());
        assert!(validate_live_path("   ").is_err());
        assert!(validate_live_path("\\\\server\\share").is_err());
        assert!(validate_live_path("//server/share").is_err());
        // 盘根（parent 为 None）。
        assert!(validate_live_path("C:\\").is_err());
        assert!(validate_live_path("C:").is_err());
        // 黑名单来自环境变量（系统不在 C 盘同样命中）。
        let sysroot = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".into());
        let progfiles =
            std::env::var("ProgramFiles").unwrap_or_else(|_| "C:\\Program Files".into());
        assert!(validate_live_path(&format!("{sysroot}\\System32")).is_err());
        assert!(validate_live_path(&format!("{progfiles}/foo")).is_err());
        // 回收站（任意盘、嵌套组件）。
        assert!(validate_live_path("D:\\$RECYCLE.BIN\\S-1-5").is_err());
        // 不存在的路径。
        assert!(validate_live_path("C:\\definitely-not-here-vela").is_err());
    }

    #[test]
    fn validate_rejects_equivalent_writings() {
        let sysroot = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
        // `..` 回环写法：字符串前缀比较不命中，此前靠 canonicalize 归一后才
        // 等于系统目录；现在 C11 的归一在词法层直接拒（更早、不触盘）。
        let via_dotdot = format!("{sysroot}\\..\\Windows");
        assert!(validate_live_path(&via_dotdot).is_err());
        // `.` 分量同样在词法层被拒。
        assert!(validate_live_path(&format!("{sysroot}\\.\\System32")).is_err());
    }

    #[test]
    fn validate_accepts_normal_dir() {
        let p = std::env::temp_dir().join(format!("vela-live-test-{}", std::process::id()));
        std::fs::create_dir_all(&p).unwrap();
        assert!(validate_live_path(p.to_str().unwrap()).is_ok());
        // 前缀只是字符串黑名单，不是子串误伤：普通目录含 "windows" 字样也放行。
        let w = std::env::temp_dir().join(format!(
            "vela-live-test-{}/windows-notes",
            std::process::id()
        ));
        std::fs::create_dir_all(&w).unwrap();
        assert!(validate_live_path(w.to_str().unwrap()).is_ok());
        let _ = std::fs::remove_dir_all(&p);
    }

    #[test]
    fn validate_rejects_files_and_path_hash_normalizes() {
        let f = std::env::temp_dir().join(format!("vela-live-file-{}", std::process::id()));
        std::fs::write(&f, b"x").unwrap();
        assert!(validate_live_path(f.to_str().unwrap()).is_err());
        let _ = std::fs::remove_file(&f);
        // 哈希对大小写/斜杠归一：同一路径两种写法不触发拆建。
        assert_eq!(
            path_hash("C:\\Users\\x\\Desktop"),
            path_hash("c:/users/x/desktop")
        );
        assert_ne!(path_hash("C:\\a"), path_hash("C:\\b"));
    }

    /// P2-10：`apply_live_folders` 的闸门是 `Cap::Ui`——改写监视配置与写盘同级，
    /// 零交互的 `taskbar-net` 与注入面最大的 `snip` 都不得重配监视目录。
    #[test]
    fn apply_live_folders_gate_is_ui_cap() {
        use crate::Cap;
        assert!(Cap::Ui.allows("settings"));
        assert!(Cap::Ui.allows("widget-0"));
        assert!(Cap::Ui.allows(crate::launcher::LABEL));
        assert!(!Cap::Ui.allows("snip"));
        assert!(!Cap::Ui.allows("taskbar-net"));
        assert!(!Cap::Ui.allows("quick-note"));
        // 旧的布尔档会放行这两个——回归时必须能发现口径收窄。
        assert!(crate::trusted_window("snip"));
        assert!(crate::trusted_window("taskbar-net"));
    }

    /// R3-10：watcher 复用时归属必须跟着**新**登记窗口走，否则旧窗销毁会按
    /// label 把新窗正在用的 watcher 一起删掉。
    #[test]
    fn rebind_moves_ownership_so_old_window_drop_spares_watcher() {
        let dir = std::env::temp_dir().join(format!("vela-live-owner-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let (tx, _rx) = std::sync::mpsc::channel();
        let watcher = notify::recommended_watcher(tx).expect("创建 watcher");
        let instance = format!("live-owner-{}", std::process::id());
        LIVE_WATCHERS.install(
            &instance,
            WatchSlot::new(watcher, path_hash(dir.to_str().unwrap()), "widget-old"),
        );

        // 新窗口登记同一实例：归属改绑。
        assert!(LIVE_WATCHERS.rebind_owner(&instance, "widget-new"));

        // 旧窗销毁不得带走条目。
        drop_window("widget-old");
        assert!(
            LIVE_WATCHERS.contains(&instance),
            "旧窗口销毁不得误删新窗口的 watcher"
        );
        // 新窗销毁才是真正的回收。
        drop_window("widget-new");
        assert!(!LIVE_WATCHERS.contains(&instance));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 路径变化（换绑目录）走注册表替换：同一实例不叠加条目，指纹换新。
    #[test]
    fn path_change_replaces_slot_without_stacking() {
        let pid = std::process::id();
        let instance = format!("live-swap-{pid}");
        let before = LIVE_WATCHERS.len();
        let (tx, _rx) = std::sync::mpsc::channel();
        let w = notify::recommended_watcher(tx).expect("创建 watcher");
        LIVE_WATCHERS.install(&instance, WatchSlot::new(w, 111, "widget-0"));
        let (tx2, _rx2) = std::sync::mpsc::channel();
        let w2 = notify::recommended_watcher(tx2).expect("创建 watcher");
        assert!(LIVE_WATCHERS.install(&instance, WatchSlot::new(w2, 222, "widget-0")));
        assert_eq!(LIVE_WATCHERS.len(), before + 1, "同实例换目录不得叠加条目");
        assert_eq!(
            LIVE_WATCHERS.probe(&instance).map(|p| p.fingerprint),
            Some(222)
        );
        // 收尾：显式销毁（等价于该实例上报空路径）。
        assert!(LIVE_WATCHERS.remove(&instance));
        assert_eq!(LIVE_WATCHERS.len(), before);
    }
}
