//

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use notify::EventKind;
use serde::Deserialize;
use tauri::Emitter;

use crate::command_result::{blocking_msg, CommandResult};
use crate::watch_registry::{reusable, Fnv1a, WatchRegistry, WatchSlot};

/**/
const DEBOUNCE_MS: u64 = 500;
/** RS-08：批次聚合窗口（300~500ms 区间取值）。 */
const BATCH_WINDOW_MS: u64 = 400;
/** P2-08：单批上限（一次 IPC 的条数上界；积压按片出队，不丢路径）。 */
const MAX_BATCH_PATHS: usize = 512;
/** P3-13：待投递路径总量上限（内存下界）。超出后新路径计 `Dropped` 并记日志——
 * 监视目录瞬间冒出数十万文件时，无上限的 pending 会吃掉数百 MB。 */
const MAX_PENDING_PATHS: usize = 20_000;
/** 接收线程聚合节拍：醒来 flush 到点批次的最长间隔。 */
const FLUSH_TICK_MS: u64 = 100;
/** 一键扫描的递归深度保险。 */
const MAX_SCAN_DEPTH: usize = 6;

#[derive(Clone, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AutoOrganizeConfig {
    pub instance_id: String,
    /** 监视目录（空 = 该实例不监视）。 */
    #[serde(default)]
    pub watch_path: String,
    /** 扩展名规则（小写含点，如 ".pdf"）。 */
    #[serde(default)]
    pub extensions: Vec<String>,
    /** 文件名关键字规则。 */
    #[serde(default)]
    pub name_tokens: Vec<String>,
    #[serde(default = "default_true")]
    pub ext_enabled: bool,
    #[serde(default)]
    pub name_enabled: bool,
    /// C10 通知动作（命中交互/提示类通知动作）：命中时除
    /// 入列外，前端额外发一条系统通知（新文件名 + 来源目录）。事件载荷携带。
    #[serde(default)]
    pub notify: bool,
    //
    #[serde(default)]
    pub older_than_days: u32,
    /// 年龄依据（默认修改时间）。
    #[serde(default)]
    pub older_by: OlderBy,
    //
    #[serde(default)]
    pub min_size_mb: u64,
}

//
#[derive(Clone, Copy, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub enum OlderBy {
    #[default]
    Modified,
    Created,
}

fn default_true() -> bool {
    true
}

/// 配置指纹：watchPath/extensions/nameTokens/两个子开关。instanceId 是键，
/// 不参与哈希。
fn config_hash(c: &AutoOrganizeConfig) -> u64 {
    let mut s = String::with_capacity(128);
    s.push_str(&c.watch_path);
    s.push('\u{1}');
    for e in &c.extensions {
        s.push_str(e);
        s.push('\u{2}');
    }
    s.push('\u{1}');
    for t in &c.name_tokens {
        s.push_str(t);
        s.push('\u{2}');
    }
    s.push('\u{1}');
    s.push(if c.ext_enabled { '1' } else { '0' });
    s.push(if c.name_enabled { '1' } else { '0' });
    s.push(if c.notify { '1' } else { '0' });
    s.push_str(&c.older_than_days.to_string());
    s.push(match c.older_by {
        OlderBy::Modified => 'm',
        OlderBy::Created => 'c',
    });
    s.push_str(&c.min_size_mb.to_string());
    // FxHash 级别的稳定性即可（只在本进程内比较是否变化）。
    let mut h = Fnv1a::new();
    h.feed(&s);
    h.finish()
}

/// 扩展名归一：小写、确保带前导点。
fn norm_ext(e: &str) -> String {
    let e = e.trim().to_ascii_lowercase();
    if e.starts_with('.') {
        e
    } else {
        format!(".{e}")
    }
}

//
pub fn matches(c: &AutoOrganizeConfig, path: &str) -> bool {
    matches_at(c, path, std::time::SystemTime::now())
}

pub fn matches_at(c: &AutoOrganizeConfig, path: &str, now: std::time::SystemTime) -> bool {
    if c.watch_path.is_empty() {
        return false;
    }
    let p = Path::new(path);
    if !p.is_file() {
        return false;
    }
    let ext = p
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| format!(".{}", e.to_ascii_lowercase()));
    let name = p
        .file_name()
        .and_then(|n| n.to_str())
        .map(str::to_lowercase);

    let (ext, name) = match (ext, name) {
        (Some(e), Some(n)) => (e, n),
        _ => return false,
    };

    let ext_hit = if c.ext_enabled {
        !c.extensions.is_empty() && c.extensions.iter().any(|x| norm_ext(x) == ext)
    } else {
        true
    };
    let name_hit = if c.name_enabled {
        !c.name_tokens.is_empty()
            && c.name_tokens
                .iter()
                .any(|t| name.contains(&t.to_lowercase()))
    } else {
        true
    };
    // 两类都启用 → AND（matches 全 true 才算）；只启用一类 → 该类必须命中
    // （上面未启用侧恒 true 即可）；都没启用 → 无规则可依，不命中。
    if !c.ext_enabled && !c.name_enabled {
        return false;
    }
    if !(ext_hit && name_hit) {
        return false;
    }
    //
    if c.older_than_days > 0 {
        let Ok(meta) = std::fs::metadata(p) else {
            return false;
        };
        let stamped = match c.older_by {
            OlderBy::Modified => meta.modified(),
            OlderBy::Created => meta.created().or_else(|_| meta.modified()),
        };
        let Ok(t) = stamped else {
            return false;
        };
        let age_days = now
            .duration_since(t)
            .map(|d| d.as_secs() / 86_400)
            .unwrap_or(0);
        if age_days < c.older_than_days as u64 {
            return false;
        }
    }
    if c.min_size_mb > 0 {
        let Ok(meta) = std::fs::metadata(p) else {
            return false;
        };
        if meta.len() < min_size_bytes(c.min_size_mb) {
            return false;
        }
    }
    true
}

/// `minSizeMb` 的上限（16 GiB，与前端钳制值 16384 同口径）。
const MAX_MIN_SIZE_MB: u64 = 16_384;

/// 最小体积阈值换算成字节。
///
/// R3-11：此前是裸 `min_size_mb * 1024 * 1024`——自定义命令可绕过 UI 的钳制
/// 送进超大值：debug 下溢出 panic（会越过接收线程的 `alive.store(false)` 与
/// `record_watcher_death`，该死条目被永久复用且不进 `ApplySummary.failed`），
/// release 下静默回绕让阈值失效。现在先钳到 [`MAX_MIN_SIZE_MB`] 再
/// `saturating_mul`，两个方向都不再溢出。
fn min_size_bytes(min_size_mb: u64) -> u64 {
    min_size_mb.min(MAX_MIN_SIZE_MB).saturating_mul(1024 * 1024)
}

/// watcher 本体由注册表持有：条目被替换/移除时 drop watcher → 其内部的事件
/// Sender 一并关闭 → 接收线程 recv 出错退出（干净的停止语义，无需额外信号）。
///
/// P2-17：沿用判据只有配置哈希是不够的——监视目录被删 / 改名、网络盘掉线后
/// watcher 的接收线程会退出，若只看哈希，此后每次重放都被跳过，该实例的自动
/// 整理永久失效。注册表的 `alive` 标记由接收线程在退出时置 false，调用侧用
/// `reusable(probe, hash, true)` 把「哈希相同且存活」作为沿用判据。
static WATCHERS: WatchRegistry = WatchRegistry::new();
static DEBOUNCE: Mutex<Option<HashMap<String, Instant>>> = Mutex::new(None);

/* --------------------------- RS-08 批次聚合 --------------------------- */

/// 单个路径的入批结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PushOutcome {
    /// 已入批。
    Accepted,
    /// 同一批次内重复（合并为一条，不算丢弃）。
    Duplicate,
    /// 待投递总量已达 `MAX_PENDING_PATHS`，本路径被丢弃（记日志，不炸内存）。
    Dropped,
}

/// 事件洪峰聚合器（纯逻辑，注入 `Instant` 可单测）：
///  - 400ms 窗口内的路径合并成一批（同批同路径只留一条）；
///  - **不丢路径**（P2-08）：窗口到期按 `MAX_BATCH_PATHS` 分片投递，攒下的
///    路径在后续窗口继续出，单次 IPC 的条数与刷新频率都有界，但没有任何
///    路径会被静默丢掉——此前超 200 条/秒直接丢弃并只记一行 warn，批量
///    解压/下载的新文件永久不再出现，UI 毫无反馈。
///  - P3-13：同批去重走 `HashSet`（此前 `pending.iter().any(...)` 是 O(n²)，
///    5 万文件 ≈ 1.25e9 次字符串比较），并给 pending 加总量上限
///    [`MAX_PENDING_PATHS`]——只有超出该上限的新路径才计 `Dropped`（记日志 +
///    计数），这是唯一会丢路径的边界。
pub struct EventBatcher {
    /// 待投递批次（保持到达顺序）。
    pending: Vec<String>,
    /// 同批去重索引（与 `pending` 同增同减，O(1) 判定）。
    seen: HashSet<String>,
    /// 批次窗口起点 = 首批入队时刻。
    window_start: Instant,
    /// 累计接受条数（诊断/单测用）。
    accepted_total: u64,
    /// 因总量上限被丢弃的条数（诊断/单测用）。
    dropped_total: u64,
}

impl EventBatcher {
    pub fn new(now: Instant) -> Self {
        Self {
            pending: Vec::new(),
            seen: HashSet::new(),
            window_start: now,
            accepted_total: 0,
            dropped_total: 0,
        }
    }

    /// 收入一个（已过去抖的）路径。
    pub fn push(&mut self, path: &str, now: Instant) -> PushOutcome {
        if self.seen.contains(path) {
            return PushOutcome::Duplicate;
        }
        if self.pending.len() >= MAX_PENDING_PATHS {
            self.dropped_total += 1;
            log::warn!(
                "auto_organize: batcher pending reached {MAX_PENDING_PATHS}, dropping `{path}` \
                 (dropped total {})",
                self.dropped_total
            );
            return PushOutcome::Dropped;
        }
        if self.pending.is_empty() {
            self.window_start = now;
        }
        self.pending.push(path.to_string());
        self.seen.insert(path.to_string());
        self.accepted_total += 1;
        PushOutcome::Accepted
    }

    /// 窗口到期则取出一批（至多 `MAX_BATCH_PATHS` 条）；未到期（或空批）返回 None。
    ///
    /// 积压超过批上限时**提前**分片投递（不等窗口），让洪峰以有界速率出队而
    /// 不丢路径；正常节奏仍是「每窗口一批」。
    pub fn take_batch(&mut self, now: Instant) -> Option<Vec<String>> {
        if self.pending.is_empty() {
            return None;
        }
        let expired =
            now.duration_since(self.window_start) >= Duration::from_millis(BATCH_WINDOW_MS);
        if !expired && self.pending.len() < MAX_BATCH_PATHS {
            return None;
        }
        let take = self.pending.len().min(MAX_BATCH_PATHS);
        let rest = self.pending.split_off(take);
        let batch = std::mem::replace(&mut self.pending, rest);
        // 已投递的路径移出去重索引：之后同一路径的新事件必须能再次入批。
        for p in &batch {
            self.seen.remove(p);
        }
        // 下一片的窗口从现在起算（分片之间保持同样的节流节奏）。
        self.window_start = now;
        Some(batch)
    }

    /// 待投递条数（诊断/单测）。
    pub fn pending_len(&self) -> usize {
        self.pending.len()
    }

    /// 累计接受条数（诊断/单测用）。
    #[allow(dead_code)]
    pub fn accepted_total(&self) -> u64 {
        self.accepted_total
    }

    /// 因总量上限被丢弃的条数（诊断/单测用）。
    #[allow(dead_code)]
    pub fn dropped_total(&self) -> u64 {
        self.dropped_total
    }
}

/// P3 watcher 泄漏修复：按窗口 label 回收其名下全部 watcher
/// （lib.rs 的 RunEvent::Destroyed 钩子调用，与 live_folder::drop_window 同构）。
///
/// 条目的 owner 是注册来源窗口：窗口被强销 / WebView 崩溃时前端 cleanup 不会
/// 跑，Destroyed 钩子没有回收点就会让 RecursiveWatcher + 接收线程 + 目录句柄
/// 按实例 id 永久残留。注册表回收时先立 retired 标记再 drop 句柄——接收线程随
/// Disconnected 退出且不计入「意外死亡」账本。未知 label 是 no-op。
pub(crate) fn drop_window(label: &str) {
    let retired = WATCHERS.remove_owner(label);
    if retired.is_empty() {
        return;
    }
    log::info!(
        "auto_organize: window `{label}` gone, retiring {} watcher(s): {}",
        retired.len(),
        retired.join(", ")
    );
}

//
fn spawn_watcher(
    app: &tauri::AppHandle,
    config: &AutoOrganizeConfig,
    owner: &str,
    fingerprint: u64,
) -> Result<WatchSlot, String> {
    // R3-01：与 `live_folder::apply_live_folders` 复用同一套路径校验（UNC /
    // 盘根 / 系统目录 / 回收站 / 符号链接目录一律不建 watcher）。此前这里只有
    // 布尔窗口闸门、没有路径校验：低信任窗（snip / taskbar-net）被动进来后
    // 就能让本进程对任意目录建递归监视并经 `auto-organize:add-batch` 拿到
    // 文件名。失败由 apply 的 Err 臂收进 `ApplySummary::failed`。
    crate::live_folder::validate_live_path(&config.watch_path)?;
    let instance_id = config.instance_id.clone();
    let watch_cfg = config.clone();
    let app = app.clone();
    let crate::watcher_pool::WatchChannel { watcher, rx } =
        crate::watcher_pool::watch_one(Path::new(&config.watch_path), true)?;
    // 条目先建好、线程再拿同一份标记：存活标记供管理表判「需重建」，退役标记
    // 供线程区分「主动拆建」与「意外死亡」（后者进死亡账本、下次 apply 上报）。
    let slot = WatchSlot::new(watcher, fingerprint, owner);
    let thread_alive = slot.alive_flag();
    let thread_retired = slot.retired_flag();
    std::thread::spawn(move || {
        // RS-08：接收线程按节拍醒来 flush 批次；`recv_timeout` 让「批窗口到期」
        // 与「新事件到达」都能推进，不会为了等一个事件而把批扣住。
        let mut batcher = EventBatcher::new(Instant::now());
        loop {
            match rx.recv_timeout(Duration::from_millis(FLUSH_TICK_MS)) {
                Ok(Ok(ev)) => {
                    let relevant = matches!(
                        ev.kind,
                        EventKind::Create(_)
                            | EventKind::Modify(notify::event::ModifyKind::Name(
                                notify::event::RenameMode::Both
                            ))
                    );
                    // 无关事件也要落到循环末尾的批次 flush（不走 continue）。
                    if relevant {
                        for path in ev.paths {
                            let Some(path_str) = path.to_str().map(str::to_string) else {
                                continue;
                            };
                            if !matches(&watch_cfg, &path_str) {
                                continue;
                            }
                            // 同路径去抖：500ms 内的重复事件只发一次。
                            // P3-19：键必须带实例维度——两个自动整理实例监视
                            // 同一目录时，旧实现只按 path 记时刻，先到的实例
                            // 会把另一实例的事件整条吞掉（那一侧永远少条目）。
                            if !debounce_pass(&instance_id, &path_str, Instant::now()) {
                                continue;
                            }
                            // 入批（同批重复合并；不丢路径，见 EventBatcher）。
                            let _ = batcher.push(&path_str, Instant::now());
                        }
                    }
                }
                // 单条 notify 错误（不含路径信息）：忽略，不影响后续事件。
                Ok(Err(_)) => {}
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                // watcher 被 drop（实例移除/配置变更）：残余批次不再投递——
                // 用户已关掉该实例的自动整理，迟到的入列反而突兀。
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
            }
            // P2-08：积压按批分片出队（每次至多 MAX_BATCH_PATHS 条），窗口未到
            // 且未积压时不产出——不丢路径，也不让一次洪峰撑爆单次 IPC。
            while let Some(batch) = batcher.take_batch(Instant::now()) {
                emit_add_batch(&app, &instance_id, &watch_cfg, &batch);
            }
        }
        // P2-17：标记死亡，让下一次 apply 知道该实例需要重建；主动退役（配置
        // 变更 / 实例移除）不算「意外死亡」，也不计入 ApplySummary.failed。
        thread_alive.store(false, Ordering::Relaxed);
        if thread_retired.load(Ordering::Relaxed) {
            log::debug!(
                "auto_organize[{instance_id}]: watcher retired ({} pending dropped)",
                batcher.pending_len()
            );
        } else {
            log::info!(
                "auto_organize[{instance_id}]: watcher exited unexpectedly ({} pending dropped); \
                 it will be rebuilt on the next apply",
                batcher.pending_len()
            );
            WATCHERS.record_death(&instance_id);
        }
    });
    Ok(slot)
}

/// 同路径 500ms 去抖：返回 true = 本次放行（并登记时刻）。
///
/// P3-19：账本键是 `instance_id\0path`——去抖只该合并「同一实例对同一路径的
/// 重复通知」，跨实例共享同一目录时两个实例各自都要收到。
fn debounce_pass(instance_id: &str, path_str: &str, now: Instant) -> bool {
    let key = format!("{instance_id}\u{0}{path_str}");
    let mut guard = DEBOUNCE.lock().unwrap_or_else(|p| p.into_inner());
    let map = guard.get_or_insert_with(HashMap::new);
    if let Some(t) = map.get(&key) {
        if now.duration_since(*t) < Duration::from_millis(DEBOUNCE_MS) {
            return false;
        }
    }
    map.insert(key, now);
    if map.len() > 512 {
        map.retain(|_, t| now.duration_since(*t) < Duration::from_secs(5));
    }
    true
}

/// 投递一批命中路径。
///
/// P2-08：真正发**数组载荷**（`auto-organize:add-batch` { instanceId, paths,
/// notify, watchPath }）——此前逐条 `emit_filter`，5000 个新文件就是 5000 次
/// IPC（每次都要跨 webview 序列化 + 前端逐条 setState）。单条事件
/// `auto-organize:add` 保留给旧前端/旧版本兼容路径（本版本不再发）。
fn emit_add_batch(
    app: &tauri::AppHandle,
    instance_id: &str,
    cfg: &AutoOrganizeConfig,
    batch: &[String],
) {
    if batch.is_empty() {
        return;
    }
    // RUST-9（第九轮审查，与 live-folder/clipboard 事件同口径）：载荷含新建
    // 文件绝对路径与 watchPath，全局 emit 会投给任意 WebView（含 web-preview
    // 远程页）——emit_filter 限定受信窗口。
    // R3-01：谓词与命令闸门统一到能力档 `Cap::Ui`（此前是布尔档
    // `trusted_window`，会把路径元数据投给零交互的 `taskbar-net` / `snip`）。
    let _ = app.emit_filter(
        "auto-organize:add-batch",
        serde_json::json!({
            "instanceId": instance_id,
            "paths": batch,
            "notify": cfg.notify,
            "watchPath": cfg.watch_path,
        }),
        |win| match win {
            tauri::EventTarget::WebviewWindow { label }
            | tauri::EventTarget::Webview { label }
            | tauri::EventTarget::Window { label }
            | tauri::EventTarget::AnyLabel { label } => crate::Cap::Ui.allows(label),
            _ => false,
        },
    );
    log::debug!(
        "auto_organize[{instance_id}]: flushed batch of {} path(s)",
        batch.len()
    );
}

/// 批量应用失败项（RS-03：逐项错误收集）。
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyFailure {
    pub instance_id: String,
    pub error: String,
}

/// 批量应用摘要。`active`/`changed` 保持旧语义（旧返回值是元组
/// `(active, changed)`，前端只 `void invoke(...)` 不看返回值，故扩成结构体
/// 不破坏调用方）；新增 `failed` 让「哪个实例没装上」可见。
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplySummary {
    /// 当前监视中的实例数。
    pub active: usize,
    /// 本次新建/替换/移除成功的实例数。
    pub changed: usize,
    /// 本次失败的实例（目录被删、网络盘离线、权限不足等）。
    pub failed: Vec<ApplyFailure>,
}

/// 按实例 id upsert 自动整理配置（未提及的实例保持不动——调用方只送自己
/// 这一份，多实例互不踩踏）。watchPath 为空 = 移除该实例的监视；配置哈希
/// 未变跳过拆建。
///
/// RS-03：单实例建 watcher 失败**不再 `?` 上抛中断整批**——收集进
/// `failed` 继续处理下一个实例（盘符根/网络盘/权限目录下多组件共存时，
/// 一个坏实例不该让其余组件全部失去自动整理）。
#[tauri::command]
pub async fn apply_auto_organize(
    window: tauri::Window,
    app: tauri::AppHandle,
    configs: Vec<AutoOrganizeConfig>,
) -> CommandResult<ApplySummary> {
    // R3-01：改写「监视哪些目录」与 live_folder 的 `apply_live_folders` 同级，
    // 收口到 `Cap::Ui`（settings + widget-* + launcher）。零交互的
    // `taskbar-net` 与注入面最大的 `snip` 不得重配监视目录。
    crate::require_cap(&window, crate::Cap::Ui)?;
    /* R3-04：本命令此前是**同步**命令——tauri 的同步命令在**主线程**内联
    执行（`tauri-macros::body_blocking`），而这里要 `validate_live_path` 的
    `symlink_metadata`、`notify::watch()` 的 `CreateFileW` /
    `ReadDirectoryChangesW`。断连的映射盘（`Z:/foo` 指向离线的网络共享）
    不被 UNC 前缀拦截，上述调用可阻塞数秒，冻结的是**全部** webview。
    live_folder 对同一件事早就加了 spawn_blocking（见其头注），这里补齐。
    闸门留在 async 侧（`Window` 不跨线程移动）。 */
    // P3 watcher 泄漏修复：调用窗口 label 一并带进 blocking 侧，作为条目的
    // `owner`（窗口销毁时 `drop_window` 按归属回收；`Window` 本身不跨线程）。
    let owner = window.label().to_string();
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]，JoinError 由 command_result
    // 统一翻译（原 `.map_err(|e| format!("自动整理任务失败: {e}"))`）。
    blocking_msg(move || apply_auto_organize_impl(&app, &owner, configs)).await
}

fn apply_auto_organize_impl(
    app: &tauri::AppHandle,
    owner: &str,
    configs: Vec<AutoOrganizeConfig>,
) -> Result<ApplySummary, String> {
    let mut changed = 0usize;
    let mut failed: Vec<ApplyFailure> = Vec::new();
    // P2-17：上次 apply 之后意外死亡的 watcher——本次若重建成功算 changed，
    // 否则（未出现在本次 configs / 重建失败）汇总进 failed 让用户可见。
    let deaths = WATCHERS.take_deaths();
    let mut revived: Vec<String> = Vec::new();
    for c in configs {
        let h = config_hash(&c);
        // P2-17：哈希相同但 watcher 已死（目录被删 / 网络盘掉线）必须重建，
        // 否则该实例的自动整理永久失效——故沿用判据要求接收线程存活
        // （`require_alive = true`，本域独有口径）。
        let probe = WATCHERS.probe(&c.instance_id);
        if reusable(probe, h, true) {
            // P3 watcher 泄漏修复：沿用也要把归属改绑到本次调用的窗口——
            // 否则旧窗销毁触发 `drop_window` 会把新窗正在用的 watcher 一并误回收。
            WATCHERS.rebind_owner(&c.instance_id, owner);
            continue; // 配置未变且 watcher 存活：沿用现有 watcher。
        }
        if let Some(p) = probe {
            if p.fingerprint == h && !p.alive {
                log::info!(
                    "auto_organize: instance `{}` watcher is dead, rebuilding",
                    c.instance_id
                );
            }
        }
        if c.watch_path.is_empty() {
            // 显式移除：注册表退役并 drop watcher（接收线程随 channel 断连退出）。
            if WATCHERS.remove(&c.instance_id) {
                changed += 1;
            }
            continue;
        }
        match spawn_watcher(app, &c, owner, h) {
            Ok(slot) => {
                // 注册表替换同 key 的旧条目时先退役再 drop（否则旧接收线程会把
                // 这次正常拆建记成意外死亡）。
                WATCHERS.install(&c.instance_id, slot);
                changed += 1;
                revived.push(c.instance_id.clone());
            }
            Err(e) => {
                // 失败时拆掉该实例的旧 watcher：否则它继续按已过时的
                // 目录/规则投递事件，界面看到的配置与真实监视行为不一致。
                WATCHERS.remove(&c.instance_id);
                log::warn!(
                    "auto_organize: instance `{}` watcher failed: {e}",
                    c.instance_id
                );
                failed.push(ApplyFailure {
                    instance_id: c.instance_id.clone(),
                    error: e,
                });
            }
        }
    }
    // P2-17：曾意外死亡、本次仍没恢复的实例——显式计入 failed（前端可提示
    // 重新应用配置），不再只留一行 debug 日志。
    for id in deaths {
        if revived.iter().any(|r| r == &id) {
            continue;
        }
        if failed.iter().any(|f| f.instance_id == id) {
            continue;
        }
        failed.push(ApplyFailure {
            instance_id: id,
            error:
                "监视器已退出（目录被删除或网络盘离线？）；该实例的自动整理已停止，请重新应用配置"
                    .into(),
        });
    }
    let active = WATCHERS.len();
    Ok(ApplySummary {
        active,
        changed,
        failed,
    })
}

/// 一键扫描存量文件（递归）：返回命中的全部文件路径，前端逐个入列。
/// 参数即扫描规则全集（设置页表单一一对应），拆结构体反而隔一层。
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn scan_auto_organize(
    window: tauri::Window,
    watch_path: String,
    extensions: Vec<String>,
    name_tokens: Vec<String>,
    ext_enabled: bool,
    name_enabled: bool,
    older_than_days: u32,
    older_by: OlderBy,
    min_size_mb: u64,
) -> CommandResult<Vec<String>> {
    // R3-01：一键扫描是递归触盘（stat 全树、会把命中的绝对路径回给调用方），
    // 与 apply 同级收口到 `Cap::Ui`。
    crate::require_cap(&window, crate::Cap::Ui)?;
    // P3-61 口径：UNC 一律先拒（`read_dir` 第一层就会发起 SMB 协商）；随后复用
    // live_folder 的路径校验（盘根 / 系统目录 / 回收站 / 符号链接目录）。
    crate::files::reject_unc_path(&watch_path)?;
    crate::live_folder::validate_live_path(&watch_path)?;
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]，JoinError 由 command_result
    // 统一翻译（原 `.map_err(|e| format!("扫描任务失败：{e}"))`）。
    blocking_msg(move || -> Result<Vec<String>, String> {
        let cfg = AutoOrganizeConfig {
            instance_id: String::new(),
            watch_path,
            extensions,
            name_tokens,
            ext_enabled,
            name_enabled,
            notify: false,
            older_than_days,
            older_by,
            min_size_mb,
        };
        let mut out = Vec::new();
        visit_dir(Path::new(&cfg.watch_path), &cfg, &mut out, 0)?;
        Ok(out)
    })
    .await
}

/// 目录条目读取（生产实现）。抽成函数指针是为了让「不可读子目录」这一
/// Windows 专有失败路径可单测：注入器可按路径返回 PermissionDenied。
type DirReader<'a> = &'a dyn Fn(&Path) -> std::io::Result<Vec<PathBuf>>;

fn read_dir_entries(dir: &Path) -> std::io::Result<Vec<PathBuf>> {
    Ok(std::fs::read_dir(dir)?
        .flatten()
        .map(|e| e.path())
        .collect())
}

//
fn visit_dir(
    dir: &Path,
    cfg: &AutoOrganizeConfig,
    out: &mut Vec<String>,
    depth: usize,
) -> Result<(), String> {
    visit_dir_with(dir, cfg, out, depth, &read_dir_entries)
}

fn visit_dir_with(
    dir: &Path,
    cfg: &AutoOrganizeConfig,
    out: &mut Vec<String>,
    depth: usize,
    read: DirReader<'_>,
) -> Result<(), String> {
    if depth > MAX_SCAN_DEPTH {
        return Ok(()); // 深度保险：映射整盘时避免无界遍历
    }
    let entries = match read(dir) {
        Ok(v) => v,
        Err(e) => {
            if depth == 0 {
                return Err(format!("读取目录失败（{}）：{e}", dir.display()));
            }
            log::debug!(
                "auto_organize: skip unreadable subdir {}: {e}",
                dir.display()
            );
            return Ok(());
        }
    };
    for p in entries {
        if p.is_dir() {
            // 子层错误已在内部吞掉（只在顶层根返回 Err）。
            visit_dir_with(&p, cfg, out, depth + 1, read)?;
        } else if let Some(s) = p.to_str() {
            if matches(cfg, s) {
                out.push(s.to_string());
            }
        }
    }
    Ok(())
}

//
#[tauri::command]
pub async fn check_paths_exist(
    window: tauri::Window,
    paths: Vec<String>,
) -> CommandResult<Vec<bool>> {
    crate::require_trusted(&window)?;
    /// 单次探测上限（防批量枚举闸门）：正常失效检查（快捷方式目标复检）远低于
    /// 此；超量场景由前端按同值分片串行调用（ShortcutsWidget 60s 复检，P3-1）。
    const MAX_PATHS_PER_CALL: usize = 500;
    if paths.len() > MAX_PATHS_PER_CALL {
        return Err(format!("路径数超上限（{MAX_PATHS_PER_CALL}）").into());
    }
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]，JoinError 由 command_result
    // 统一翻译（原 `.map_err(|e| format!("检查任务失败：{e}"))`）。
    blocking_msg(move || -> Result<Vec<bool>, String> {
        Ok(paths
            .iter()
            .map(|p| {
                // P3-61 口径：`exists()` 触盘前先拒 UNC——探测 `\\attacker\share`
                // 会把本机 NetNTLMv2 送出去。按「不存在」返回（false = 已失效），
                // 让前端照常清理该条目，而不是整批报错。
                !p.is_empty() && crate::files::reject_unc_path(p).is_ok() && Path::new(p).exists()
            })
            .collect())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicBool;

    fn cfg(
        watch: &str,
        exts: &[&str],
        tokens: &[&str],
        ext_on: bool,
        name_on: bool,
    ) -> AutoOrganizeConfig {
        AutoOrganizeConfig {
            instance_id: "w".into(),
            watch_path: watch.into(),
            extensions: exts.iter().map(|s| s.to_string()).collect(),
            name_tokens: tokens.iter().map(|s| s.to_string()).collect(),
            ext_enabled: ext_on,
            name_enabled: name_on,
            notify: false,
            older_than_days: 0,
            older_by: OlderBy::Modified,
            min_size_mb: 0,
        }
    }

    /// matches 按真实文件判定（is_file）：测试用临时文件驱动，返回其路径。
    fn temp_file(name: &str) -> String {
        let p = std::env::temp_dir().join(format!("vela-ao-test-{}-{name}", std::process::id()));
        std::fs::write(&p, b"x").unwrap();
        p.to_string_lossy().to_string()
    }

    #[test]
    fn matches_extension_rule() {
        let c = cfg("C:/dl", &[".PDF", "png"], &[], true, false);
        assert!(matches(&c, &temp_file("report.PDF")));
        assert!(matches(&c, &temp_file("a.png")));
        assert!(!matches(&c, &temp_file("a.jpg")));
        // 无前导点的规则项也归一。
        let c2 = cfg("C:/dl", &["mp4"], &[], true, false);
        assert!(matches(&c2, &temp_file("movie.MP4")));
    }

    #[test]
    fn matches_name_rule_and_combined_and() {
        let name_only = cfg("C:/dl", &[], &["发票", "invoice"], false, true);
        assert!(matches(&name_only, &temp_file("2026发票.pdf")));
        assert!(matches(&name_only, &temp_file("Invoice_Q1.pdf")));
        assert!(!matches(&name_only, &temp_file("报告.pdf")));
        // 双启用 = AND。
        let both = cfg("C:/dl", &[".pdf"], &["发票"], true, true);
        assert!(matches(&both, &temp_file("6月发票.pdf")));
        assert!(!matches(&both, &temp_file("发票.docx")));
        assert!(!matches(&both, &temp_file("报告.pdf")));
        // 双关闭 / 目录为空 = 不命中。
        assert!(!matches(
            &cfg("C:/dl", &[".pdf"], &["x"], false, false),
            &temp_file("a.pdf")
        ));
        assert!(!matches(
            &cfg("", &[".pdf"], &[], true, false),
            &temp_file("b.pdf")
        ));
    }

    #[test]
    fn matches_ignores_missing_paths_and_directories() {
        let c = cfg("C:/dl", &[".pdf"], &[], true, false);
        // 不存在的路径（is_file=false）：目录与幽灵文件都不命中。
        assert!(!matches(&c, "C:/dl/not-exist-dir.pdf"));
        // 真实目录即使带 .pdf 后缀也不命中。
        let dir = std::env::temp_dir().join(format!("vela-ao-test-dir-{}.pdf", std::process::id()));
        let _ = std::fs::create_dir(&dir);
        assert!(!matches(&c, &dir.to_string_lossy()));
        let _ = std::fs::remove_dir(&dir);
    }

    #[test]
    fn matches_older_than_and_min_size_leaves() {
        // 年龄：新文件 + 需要 1 天前 → 不命中；now 推到 2 天后 → 命中（时间注入）。
        let mut c = cfg("C:/dl", &[".pdf"], &[], true, false);
        c.older_than_days = 1;
        let f = temp_file("age.pdf");
        assert!(!matches_at(&c, &f, std::time::SystemTime::now()));
        let future = std::time::SystemTime::now() + std::time::Duration::from_secs(86_400 * 2);
        assert!(matches_at(&c, &f, future));
        // 0 = 不参与：新文件也命中。
        c.older_than_days = 0;
        assert!(matches_at(&c, &f, std::time::SystemTime::now()));
        // 体积：1MB 阈值，临时小文件不命中；0 = 不参与。
        let mut s = cfg("C:/dl", &[".pdf"], &[], true, false);
        s.min_size_mb = 1;
        assert!(!matches(&s, &f));
        s.min_size_mb = 0;
        assert!(matches(&s, &f));
        // 附加条件是 AND：基础规则不命中时年龄/体积放宽也不命中。
        let mut a = cfg("C:/dl", &[".png"], &[], true, false);
        a.min_size_mb = 0;
        assert!(!matches(&a, &f));
    }

    /// R3-11：`minSizeMb` 必须有上限钳制，乘算永不溢出（debug 下 panic 会
    /// 越过接收线程的 `alive.store(false)`；release 下回绕会让阈值静默失效）。
    #[test]
    fn min_size_threshold_clamps_and_does_not_overflow() {
        assert_eq!(min_size_bytes(0), 0);
        assert_eq!(min_size_bytes(1), 1024 * 1024);
        assert_eq!(
            min_size_bytes(MAX_MIN_SIZE_MB),
            MAX_MIN_SIZE_MB * 1024 * 1024
        );
        // 绕过 UI 的自定义命令送进 u64::MAX：钳制后仍是有限值，不 panic。
        assert_eq!(min_size_bytes(u64::MAX), MAX_MIN_SIZE_MB * 1024 * 1024);
        // 真文件走一遍：阈值超上限 → 小文件不命中（而不是溢出 panic）。
        let mut c = cfg("C:/dl", &[".pdf"], &[], true, false);
        c.min_size_mb = u64::MAX;
        assert!(!matches(&c, &temp_file("huge-threshold.pdf")));
    }

    #[test]
    fn config_hash_distinguishes_fields_and_ignores_instance() {
        let a = cfg("C:/dl", &[".pdf"], &["x"], true, false);
        let b = cfg("C:/dl", &[".pdf"], &["x"], true, false);
        let c = cfg("C:/other", &[".pdf"], &["x"], true, false);
        let d = cfg("C:/dl", &[".pdf"], &["x"], false, false);
        assert_eq!(config_hash(&a), config_hash(&b));
        assert_ne!(config_hash(&a), config_hash(&c));
        assert_ne!(config_hash(&a), config_hash(&d));
        // instanceId 不参与哈希（同配置换实例 = 等价 watcher）。
        let mut e = a.clone();
        e.instance_id = "other".into();
        assert_eq!(config_hash(&a), config_hash(&e));
        // C10：notify 参与哈希（开关变化要拆建 watcher 才能把新载荷带出去）。
        let mut n = a.clone();
        n.notify = true;
        assert_ne!(config_hash(&a), config_hash(&n));
        //
        let mut o = a.clone();
        o.older_than_days = 3;
        assert_ne!(config_hash(&a), config_hash(&o));
        let mut m = a.clone();
        m.min_size_mb = 2;
        assert_ne!(config_hash(&a), config_hash(&m));
    }

    /* ------------------------- RS-03 扫描容错 ------------------------- */

    /// RS-03：不可读子目录被跳过，其余文件仍被收集；只有顶层根失败才报错。
    /// 用注入的目录读取器模拟 Windows 系统目录的 PermissionDenied。
    #[test]
    fn unreadable_subdir_skipped_but_root_error_propagates() {
        let root = std::env::temp_dir().join(format!("vela-ao-scan-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        // 顶层：两个命中文件 + 一个「不可读」子目录 + 一个可读子目录。
        let locked = root.join("System Volume Information");
        let open = root.join("sub");
        std::fs::create_dir_all(&locked).unwrap();
        std::fs::create_dir_all(&open).unwrap();
        std::fs::write(root.join("a.pdf"), b"x").unwrap();
        std::fs::write(root.join("b.pdf"), b"x").unwrap();
        std::fs::write(open.join("c.pdf"), b"x").unwrap();

        let c = cfg(&root.to_string_lossy(), &[".pdf"], &[], true, false);
        // 注入：locked 子目录 read_dir 失败（真实环境下 ACL/系统目录同型）。
        let reader = |p: &Path| -> std::io::Result<Vec<PathBuf>> {
            if p == locked.as_path() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "access denied",
                ));
            }
            read_dir_entries(p)
        };
        let mut out = Vec::new();
        visit_dir_with(&root, &c, &mut out, 0, &reader).expect("子目录不可读不应拖垮整次扫描");
        out.sort();
        let names: Vec<String> = out
            .iter()
            .map(|p| {
                Path::new(p)
                    .file_name()
                    .unwrap()
                    .to_string_lossy()
                    .to_string()
            })
            .collect();
        assert_eq!(names, vec!["a.pdf", "b.pdf", "c.pdf"], "out={out:?}");

        // 顶层根不可读（目录被删 / 盘未挂载）：必须报错提示用户。
        let deny_all = |_: &Path| -> std::io::Result<Vec<PathBuf>> {
            Err(std::io::Error::from_raw_os_error(2))
        };
        let mut out2 = Vec::new();
        let err = visit_dir_with(&root, &c, &mut out2, 0, &deny_all).unwrap_err();
        assert!(err.contains("读取目录失败"), "err={err}");
        assert!(out2.is_empty());

        let _ = std::fs::remove_dir_all(&root);
    }

    /// RS-03：批量摘要是逐项收集的（失败不中断整批），序列化字段为 camelCase。
    #[test]
    fn apply_summary_serializes_failures() {
        let s = ApplySummary {
            active: 2,
            changed: 1,
            failed: vec![ApplyFailure {
                instance_id: "w1".into(),
                error: "监视目录失败（C:/gone）：not found".into(),
            }],
        };
        let v = serde_json::to_value(&s).unwrap();
        assert_eq!(v["active"].as_u64(), Some(2));
        assert_eq!(v["changed"].as_u64(), Some(1));
        assert_eq!(v["failed"][0]["instanceId"], "w1");
        assert!(v["failed"][0]["error"]
            .as_str()
            .unwrap()
            .contains("监视目录"));
    }

    /* ------------------------- RS-08 批次聚合 ------------------------- */

    #[test]
    fn batcher_merges_window_and_dedupes() {
        let t0 = Instant::now();
        let mut b = EventBatcher::new(t0);
        assert_eq!(b.push("C:/dl/a.pdf", t0), PushOutcome::Accepted);
        // 同批同路径：合并为一条（不算丢弃）。
        assert_eq!(
            b.push("C:/dl/a.pdf", t0 + Duration::from_millis(10)),
            PushOutcome::Duplicate
        );
        assert_eq!(
            b.push("C:/dl/b.pdf", t0 + Duration::from_millis(20)),
            PushOutcome::Accepted
        );
        assert_eq!(b.pending_len(), 2);
        // 窗口未到期：不产出（继续攒）。
        assert!(b
            .take_batch(t0 + Duration::from_millis(BATCH_WINDOW_MS - 1))
            .is_none());
        // 到期：整批一次取出并清空。
        let batch = b
            .take_batch(t0 + Duration::from_millis(BATCH_WINDOW_MS))
            .unwrap();
        assert_eq!(
            batch,
            vec!["C:/dl/a.pdf".to_string(), "C:/dl/b.pdf".to_string()]
        );
        assert_eq!(b.pending_len(), 0);
        assert!(b
            .take_batch(t0 + Duration::from_millis(BATCH_WINDOW_MS + 1))
            .is_none());
    }

    /// P2-08：不再按「每秒 200 条」丢路径——洪峰全部入队，按批上限分片出队。
    #[test]
    fn batcher_never_drops_and_chunks_oversized_backlog() {
        let t0 = Instant::now();
        let mut b = EventBatcher::new(t0);
        // 一次解压 2000 个文件：全部接受（此前 200 条/秒以后全被丢）。
        let total = MAX_BATCH_PATHS * 3 + 7;
        for i in 0..total {
            assert_eq!(
                b.push(&format!("C:/dl/{i}.bin"), t0),
                PushOutcome::Accepted,
                "第 {i} 条必须入批"
            );
        }
        assert_eq!(b.pending_len(), total);
        assert_eq!(b.accepted_total(), total as u64);

        // 积压超批上限：即便窗口未到期也立即分片投递，单片不超过上限。
        let first = b.take_batch(t0 + Duration::from_millis(1)).unwrap();
        assert_eq!(first.len(), MAX_BATCH_PATHS);
        assert_eq!(b.pending_len(), total - MAX_BATCH_PATHS);
        // 积压仍超上限：继续立即分片（不必等窗口），每片都不超过上限。
        let mut drained = first.len();
        let mut at_now = t0;
        while b.pending_len() >= MAX_BATCH_PATHS {
            at_now += Duration::from_millis(1);
            let chunk = b.take_batch(at_now).expect("积压超上限必须立即出队");
            assert_eq!(chunk.len(), MAX_BATCH_PATHS);
            drained += chunk.len();
        }
        // 积压降到上限以下后恢复「等窗口」节奏。
        assert!(b.take_batch(at_now + Duration::from_millis(1)).is_none());
        let mut at = at_now;
        while let Some(batch) = b.take_batch(at + Duration::from_millis(BATCH_WINDOW_MS)) {
            drained += batch.len();
            at += Duration::from_millis(BATCH_WINDOW_MS);
            if b.pending_len() == 0 {
                break;
            }
        }
        assert_eq!(drained, total);
        assert_eq!(b.pending_len(), 0);
    }

    /// P3-13：同批去重是 `HashSet`（不再 O(n²)），pending 有总量上限；
    /// 出队后同一路径的新事件仍可再次入批。
    #[test]
    fn batcher_dedupes_via_hash_set_and_caps_pending() {
        let t0 = Instant::now();
        let mut b = EventBatcher::new(t0);
        for i in 0..MAX_PENDING_PATHS {
            assert_eq!(b.push(&format!("C:/dl/{i}.bin"), t0), PushOutcome::Accepted);
        }
        assert_eq!(b.pending_len(), MAX_PENDING_PATHS);
        // 已入队路径仍判重（O(1) 命中 HashSet）。
        assert_eq!(b.push("C:/dl/0.bin", t0), PushOutcome::Duplicate);
        // 到上限：新路径计 Dropped，pending 不再增长、无内存暴涨。
        assert_eq!(b.push("C:/dl/overflow.bin", t0), PushOutcome::Dropped);
        assert_eq!(b.dropped_total(), 1);
        assert_eq!(b.pending_len(), MAX_PENDING_PATHS);
        // 出队腾出空间后：腾出的路径与之前被丢的路径都能再入批。
        let batch = b.take_batch(t0 + Duration::from_millis(1)).unwrap();
        assert_eq!(batch.len(), MAX_BATCH_PATHS);
        assert_eq!(b.pending_len(), MAX_PENDING_PATHS - MAX_BATCH_PATHS);
        assert_eq!(b.push("C:/dl/0.bin", t0), PushOutcome::Accepted);
        assert_eq!(b.push("C:/dl/overflow.bin", t0), PushOutcome::Accepted);
    }

    /// P2-17：沿用 watcher 的判据必须是「哈希相同 **且** 存活」——只看哈希
    /// 会让死掉的实例被永久跳过（监视目录被删 / 网络盘掉线后再也不重建）。
    /// 判据本体已迁到 `watch_registry::reusable`，这里只钉住本域的口径
    /// （`require_alive = true`，与另外两个域不同）。
    #[test]
    fn watcher_reuse_requires_liveness_not_only_hash() {
        use crate::watch_registry::SlotProbe;
        let live = Some(SlotProbe {
            fingerprint: 7,
            alive: true,
        });
        let dead = Some(SlotProbe {
            fingerprint: 7,
            alive: false,
        });
        assert!(reusable(live, 7, true));
        assert!(!reusable(dead, 7, true), "哈希相同但已死：必须重建");
        assert!(!reusable(live, 8, true), "配置变了要重建");
        assert!(!reusable(None, 7, true), "没有条目要新建");
    }

    /// P2-17：意外死亡的 watcher 进账本，下一次 apply 取出后计入 failed；
    /// 同一实例重复死亡只记一条，取出即清空（不重复上报）。
    #[test]
    fn watcher_deaths_are_recorded_once_and_drained() {
        // 账本已并入注册表（各域独立实例），这里走本域真实的那一份。
        let _ = WATCHERS.take_deaths();
        WATCHERS.record_death("dead-inst");
        WATCHERS.record_death("dead-inst");
        assert_eq!(WATCHERS.take_deaths(), vec!["dead-inst".to_string()]);
        assert!(WATCHERS.take_deaths().is_empty(), "取出后清空");
    }

    /// P3 watcher 泄漏修复：`drop_window` 只回收对应 owner 的条目（retire
    /// 置位 + 从注册表移除，drop watcher 关 Sender → 接收线程退出）；
    /// 其它窗口的条目原样保留，未知 label 是 no-op。
    #[test]
    fn drop_window_retires_only_entries_owned_by_that_label() {
        // 不依赖 tauri::AppHandle 的最小条目：真 watcher（RecommendedWatcher
        // 创建不触盘）+ 可断言的 retired 标记副本。
        fn dummy_entry(owner: &str) -> (WatchSlot, std::sync::Arc<AtomicBool>) {
            let watcher = notify::recommended_watcher(|_r: notify::Result<notify::Event>| {})
                .expect("创建监视器");
            let slot = WatchSlot::new(watcher, 0, owner);
            let retired = slot.retired_flag();
            (slot, retired)
        }
        let pid = std::process::id();
        let (id_a1, id_a2, id_b) = (
            format!("ao-drop-test-a1-{pid}"),
            format!("ao-drop-test-a2-{pid}"),
            format!("ao-drop-test-b-{pid}"),
        );
        let (e_a1, retired_a1) = dummy_entry("win-a");
        let (e_a2, retired_a2) = dummy_entry("win-a");
        let (e_b, retired_b) = dummy_entry("win-b");
        WATCHERS.install(&id_a1, e_a1);
        WATCHERS.install(&id_a2, e_a2);
        WATCHERS.install(&id_b, e_b);

        // 未知 label：no-op，谁的条目都不动。
        drop_window("no-such-window");
        assert!(WATCHERS.contains(&id_a1) && WATCHERS.contains(&id_a2));
        assert!(WATCHERS.contains(&id_b));
        assert!(!retired_a1.load(Ordering::Relaxed));
        assert!(!retired_b.load(Ordering::Relaxed));

        // 回收 win-a：同 owner 的多条全部移除并 retire；win-b 不受牵连。
        drop_window("win-a");
        assert!(!WATCHERS.contains(&id_a1), "owner 匹配的条目必须移除");
        assert!(!WATCHERS.contains(&id_a2), "同 owner 的第二条也要移除");
        assert!(WATCHERS.contains(&id_b), "其它窗口的条目不得误伤");
        assert!(retired_a1.load(Ordering::Relaxed), "回收必须置 retire 标记");
        assert!(retired_a2.load(Ordering::Relaxed));
        assert!(!retired_b.load(Ordering::Relaxed), "存留条目不应被标记退役");

        // 重复 drop 同一 label：已清空，仍是 no-op。
        drop_window("win-a");

        // 清理测试残留（真实 watcher 随条目 drop 释放）。
        WATCHERS.remove(&id_b);
    }

    /// P3 watcher 泄漏修复：沿用路径（哈希相同且存活）也要把归属改绑到本次
    /// 调用的窗口——否则旧窗销毁时 `drop_window` 会误回收新窗正在用的条目。
    #[test]
    fn reuse_path_rebinds_owner_to_calling_window() {
        let pid = std::process::id();
        let id = format!("ao-rebind-test-{pid}");
        let watcher = notify::recommended_watcher(|_r: notify::Result<notify::Event>| {}).unwrap();
        let slot = WatchSlot::new(watcher, 42, "win-old");
        let retired = slot.retired_flag();
        WATCHERS.install(&id, slot);
        // 模拟 apply_auto_organize_impl 的沿用分支：新窗口重放同配置。
        assert!(reusable(WATCHERS.probe(&id), 42, true));
        assert!(WATCHERS.rebind_owner(&id, "win-new"));
        // 旧窗销毁：条目已改绑，不得被回收。
        drop_window("win-old");
        assert!(WATCHERS.contains(&id), "改绑后旧窗销毁不得误回收");
        // 新窗销毁：正常回收。
        drop_window("win-new");
        assert!(!WATCHERS.contains(&id));
        assert!(retired.load(Ordering::Relaxed));
    }

    #[test]
    fn debounce_pass_blocks_repeats_within_window() {
        let p = format!("C:/dl/debounce-{}.pdf", std::process::id());
        assert!(debounce_pass("inst-a", &p, Instant::now()));
        assert!(!debounce_pass("inst-a", &p, Instant::now()));
        // 500ms 之后放行（同路径去抖语义保留）。
        assert!(debounce_pass(
            "inst-a",
            &p,
            Instant::now() + Duration::from_millis(DEBOUNCE_MS)
        ));
    }

    /// P3-19：去抖账本按实例隔离——两个实例监视同一目录时互不吞事件。
    #[test]
    fn debounce_pass_is_per_instance_for_same_path() {
        let p = format!("C:/dl/shared-{}.zip", std::process::id());
        let now = Instant::now();
        assert!(debounce_pass("inst-a", &p, now));
        assert!(
            debounce_pass("inst-b", &p, now),
            "另一实例的同路径事件必须放行"
        );
        assert!(!debounce_pass("inst-a", &p, now), "同实例重复仍去抖");
    }
}
