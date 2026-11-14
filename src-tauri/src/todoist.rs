//! 外部待办镜像：Todoist → Vela **单向轮询拉取**（docs/specs/todoist-mirror.md）。
//!
//! 为什么是轮询不是 webhook：Todoist 有 webhook（item:added/completed/…），但
//! 回调 URL 必须公网可达（配在 App Management Console）、且只对经该 app OAuth
//! 授权的账号生效——Vela 是本机桌面应用，唯一入站端口只听回环，没有公网端点。
//! 官方自己也建议 webhook 只当通知、配轮询兜底。REST v1 限流约 450–1000
//! 次/15 分钟，60s 轮询仅占 ~3% 预算，轮询即为正解。
//!
//! 数据流（规格 §1）：
//! ```text
//! settings 镜像（todoistEnabled / todoistIntervalSec / todoistConfirmGate /
//!               todoistConflictPolicy）
//!   │ 监视线程（本模块，push_server 同款：变更即醒 + 2s 兜底）
//!   ▼
//! GET https://api.todoist.com/api/v1/tasks（Bearer，limit=200 翻页）
//!   │ 映射为 ingest `kind:"task"` 条目（本地 id = "todoist:<外部id>"）
//!   │ 与上一拍快照 diff（新增/变更 → 原样；消失 → removed:true 移除标记）
//!   ▼
//!   ├─ 确认门开：schedule_ingest::register + emit_plan（通知中心待确认）
//!   └─ 确认门关：emit_apply 定向主小组件窗（落盘；跨窗由 `state:*` 投影）
//! ```
//! 条目级校验与归一化的单一事实来源在前端 zod（`schedule-ingest.ts`），Rust
//! 只做信封与转发——与 Agent 投递路径同一套契约，落盘侧不区分来源。
//!
//! token 存取：DPAPI 加密后入 settings KV（键 `todoist:token`，与 IMAP 密码
//! 同级别，`dpapi.rs`）；明文永不进 settings-store localStorage、永不写日志。

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use crate::command_result::{blocking_msg, CommandResult};
use crate::schedule_ingest::{IngestApplyPayload, IngestEnvelope};

const TODOIST_API_BASE: &str = "https://api.todoist.com/api/v1";
/// settings KV 键（DPAPI 密文）。delete_setting 的 `email:*` 同族纪律：凭据
/// 只经本模块命令面管理，前端拿不到明文。
const TOKEN_KEY: &str = crate::settings_keys::TODOIST_TOKEN_KEY;
/// 计划/批次标识：确认门下同一 batchId 重投幂等（待确认期间只有一条计划，
/// 内容变了则原位刷新该计划），与 Agent 投递路径共用 schedule_ingest 的幂等语义。
/// 注意幂等判据是「同 batchId **且** 同 itemsDigest」——只看 batchId 会把后续
/// 变更回放成首批 payload（P0-1）。
const SOURCE_TODOIST: &str = "todoist";
const BATCH_MIRROR: &str = "todoist:mirror";
/// 批次信封的 timezone。task 条目不消费它（只有 event/deadline 解释相对时间），
/// 但信封要求合法 IANA 名；Windows 无轻量 IANA 名获取途径（未引
/// iana_time_zone），本项目面向中文用户固定 Asia/Shanghai。
const BATCH_TIMEZONE: &str = "Asia/Shanghai";
/// 设置镜像监视频度（push_server 同款：变更即醒，2s 兜底）。
const WATCH_FALLBACK: Duration = Duration::from_secs(2);
/// 轮询间隔钳制口径（与前端 settings-store sanitize 一致）。
const MIN_INTERVAL_SEC: i64 = 30;
const MAX_INTERVAL_SEC: i64 = 600;
const DEFAULT_INTERVAL_SEC: i64 = 60;
/// 单次请求超时（reqwest blocking；15s 与 email.rs 手工超时同量级）。
const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);

/// 进程级复用的 HTTP 客户端（Q-20 遗留项）。
///
/// 此前 `post_sync` / `fetch_all_tasks` 各自 `Client::builder()` 新建客户端：
/// 轮询线程每分钟跑一轮、每轮可能翻页数次，等于**每次请求都重走 TCP+TLS
/// 握手**，连接池永远为空。提为 `OnceLock` 后同进程共用一条连接池。
///
/// 顺带关掉自动重定向：请求头带 `Bearer <token>`，默认策略会把凭据原样转发
/// 给 302 指向的任意主机（同 `system_integration::guarded_client` 的口径）。
/// Todoist API 不返回重定向，真出现即按 `HTTP 3xx` 失败处理。
fn client() -> Result<&'static reqwest::blocking::Client, String> {
    // P3-06：客户端构造失败不再 panic（此前 `unwrap_or_else(|| panic!)` 会让
    // 首次调用的轮询/写线程直接死掉，而 `running` 标志仍为 true——状态页显示
    // 「运行中」却永不再同步）。缓存 Result：失败只构造一次，每次调用返回同一
    // 错误串，调用方按普通网络错误退避重试。
    static CLIENT: OnceLock<Result<reqwest::blocking::Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::blocking::Client::builder()
                .timeout(REQUEST_TIMEOUT)
                .redirect(reqwest::redirect::Policy::none())
                .build()
                // 与 guarded_client 同款 fail-fast 口径：宁可明确失败，也不静默
                // 换回「会跟随重定向」的默认客户端而把 token 送出去。
                .map_err(|e| format!("HTTP 客户端构造失败: {e}"))
        })
        .as_ref()
        .map_err(|e| e.clone())
}

/// 单页条数（Todoist 上限 200）。
const PAGE_LIMIT: usize = 200;
/// 失败退避：30s 起、翻倍、300s 封顶（网络抖动不放大成限流）。
const BACKOFF_BASE: Duration = Duration::from_secs(30);
const BACKOFF_MAX: Duration = Duration::from_secs(300);
/// 401（token 失效/撤销）后的重试间隔：停轮询等用户修 token，不做高频重试。
const UNAUTHORIZED_RETRY: Duration = Duration::from_secs(300);
/// 前端保存新 token 时解除 401 闭锁（见 AUTH_FAILED）。
const TOKEN_MASK: &str = "***";

/// 401 闭锁：token 失效后停止发请求，直到用户重新保存 token 或改动任何
/// 本功能设置（监视线程被真实变更唤醒时解除）。防止失效 token 每 2s 打一次
/// API 撞限流，同时不让「改个间隔」顺带解除（兜底超时唤醒不解锁）。
static AUTH_FAILED: AtomicBool = AtomicBool::new(false);

// ---------------------------------------------------------------- 设置面

/// 覆盖策略（规格 §4）：`poll-wins` 轮询权威 / `local-wins` 本地修改优先保留。
/// 策略的判定在前端落盘侧（需要本地行与基线对比），Rust 只透传设置值。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ConflictPolicy {
    PollWins,
    LocalWins,
}

impl ConflictPolicy {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::PollWins => "poll-wins",
            Self::LocalWins => "local-wins",
        }
    }
}

fn parse_conflict_policy(v: Option<&str>) -> ConflictPolicy {
    match v {
        Some("local-wins") => ConflictPolicy::LocalWins,
        _ => ConflictPolicy::PollWins,
    }
}

#[derive(Clone, Copy, Debug)]
struct TodoistConfig {
    enabled: bool,
    interval_sec: i64,
    confirm_gate: bool,
    conflict_policy: ConflictPolicy,
}

impl Default for TodoistConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            interval_sec: DEFAULT_INTERVAL_SEC,
            confirm_gate: true,
            conflict_policy: ConflictPolicy::PollWins,
        }
    }
}

/// 间隔钳制（与前端 normalizeTodoistInterval 同口径；两侧独立实现同一规则，
/// 镜像里被手改坏的值在这里兜底）。
fn clamp_interval(v: Option<i64>) -> i64 {
    match v {
        Some(n) if (MIN_INTERVAL_SEC..=MAX_INTERVAL_SEC).contains(&n) => n,
        _ => DEFAULT_INTERVAL_SEC,
    }
}

/// 从设置镜像读配置（读失败 / 缺切片 → 默认：全关）。字段名即线协议，改名需
/// 同步 settings-store 的 notifications 切片。
fn read_config(app: &AppHandle) -> TodoistConfig {
    let n = crate::settings_mirror::view(app).notifications;
    TodoistConfig {
        enabled: n.todoist_enabled,
        interval_sec: clamp_interval(n.todoist_interval_sec),
        confirm_gate: n.todoist_confirm_gate.unwrap_or(true),
        conflict_policy: parse_conflict_policy(n.todoist_conflict_policy.as_deref()),
    }
}

// ---------------------------------------------------------------- 远端形状

#[derive(Debug, Deserialize)]
struct TasksPage {
    results: Vec<RemoteTask>,
    #[serde(default)]
    next_cursor: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RemoteTask {
    id: String,
    content: String,
    #[serde(default)]
    priority: i64,
    #[serde(default)]
    due: Option<RemoteDue>,
    #[serde(default)]
    labels: Vec<String>,
    /// v1（与 sync 模型合一）用 `checked`；兼容旧 REST 的 `completed` 字段。
    /// GET /tasks 只回 active 任务，两者实际恒 false——字段保留是为表达
    /// 「外部源侧的未完成权威态」（覆盖本地勾选，见规格 §4 单向边界）。
    #[serde(default)]
    checked: bool,
    #[serde(default)]
    completed: bool,
}

/// 任务的截止信息。pub：`SyncItem`（sync 端点响应形状）复用它，
/// 故其可见性不能低于 SyncItem 的字段（否则 clippy 判私有性倒挂）。
#[derive(Debug, Clone, Deserialize)]
pub struct RemoteDue {
    /// all-day 为 `2026-10-15`；带时刻时该字段本身也可能是完整时间串。
    date: String,
    #[serde(default)]
    datetime: Option<String>,
}

/// 镜像条目 = ingest `kind:"task"` 契约形状（camelCase 线协议）。快照内存里
/// 存的也是它（`removed`/`tombstone` 恒 false）——diff 与投递共用同一形状。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct MirrorItem {
    kind: String,
    title: String,
    external_id: String,
    due_at: String,
    priority: i64,
    completed: bool,
    removed: bool,
    /// 墓碑：远端把它移出了 active 集合，但**没说**是完成还是删除（sync API
    /// 两者都是 `is_deleted: true`）。与 `removed`（确知是删除）的区别是：
    /// 墓碑要由落盘侧按本地行状态消歧——本地已勾选 = 完成（保留行），
    /// 未勾选 = 远端删除（走删除对账）。见 todoist-writeback.md §0.1。
    ///
    /// 不消歧会怎样：用户在 Vela 勾选 → close 推给Todoist → 下一轮墓碑到达
    /// → 若按删除处理，用户刚勾的那行凭空消失（数据丢失）。
    tombstone: bool,
    tags: Vec<String>,
}

/// Todoist priority 1–4 → 本地 0–3（4→3、3→2、2→1、1→0）。
fn map_priority(p: i64) -> i64 {
    match p {
        4 => 3,
        3 => 2,
        2 => 1,
        _ => 0,
    }
}

/// due 归一：优先 `datetime`（带时刻），否则 `date`（all-day 原样保留——
/// `new Date("2026-10-15")` 解析为 UTC 零点 = 当地时间早 8 点，不会提前逾期）。
fn map_due_at(due: &Option<RemoteDue>) -> String {
    match due {
        Some(d) => d.datetime.clone().unwrap_or_else(|| d.date.clone()),
        None => String::new(),
    }
}

fn map_task(t: &RemoteTask) -> MirrorItem {
    let mut tags = t.labels.clone();
    // UI 区分来源的恒定标签（规格 §4）：用户一眼看出哪些行是镜像来的。
    if !tags.iter().any(|x| x == SOURCE_TODOIST) {
        tags.push(SOURCE_TODOIST.to_string());
    }
    MirrorItem {
        kind: "task".to_string(),
        title: t.content.clone(),
        external_id: t.id.clone(),
        due_at: map_due_at(&t.due),
        priority: map_priority(t.priority),
        completed: t.checked || t.completed,
        removed: false,
        tombstone: false,
        tags,
    }
}

/// 墓碑集合：id = 外部 id。墓碑不是「删除」，而是「远端把它移出了 active」，
/// 完成与删除共用该信号；落盘侧按本地行是否已勾选消歧（见 MirrorItem.tombstone）。
fn tombstone_cell() -> &'static Mutex<HashSet<String>> {
    static S: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    S.get_or_init(|| Mutex::new(HashSet::new()))
}

/// 与上一拍快照比对：新增 / 变更 → 原样入批；消失 → 移除标记。
///
/// 消失分两种来源（todoist-writeback.md §0.1）：
///  - 本轮收到该 id 的墓碑（`is_deleted`）→ 打 `tombstone`，交落盘侧消歧；
///  - 无墓碑却不见了（全量重同步后本地快照被清、或远端分页漏项）→ `removed`，
///    按确知删除处理。
///
/// 删除只认显式标记、不凭批次内缺席推断——确认门下用户剔除的条目不该被
/// 顺手删掉（规格 §4 删除对账安全规则）。
fn diff_items(prev: &[MirrorItem], next: &[MirrorItem]) -> Vec<MirrorItem> {
    let tombs = tombstone_cell()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clone();
    let prev_by_id: HashMap<&str, &MirrorItem> =
        prev.iter().map(|i| (i.external_id.as_str(), i)).collect();
    let mut out: Vec<MirrorItem> = Vec::new();
    for item in next {
        match prev_by_id.get(item.external_id.as_str()) {
            Some(p) if **p == *item => {}
            _ => out.push(item.clone()),
        }
    }
    let next_ids: HashSet<&str> = next.iter().map(|i| i.external_id.as_str()).collect();
    for item in prev {
        if !next_ids.contains(item.external_id.as_str()) {
            let tombstone = tombs.contains(&item.external_id);
            out.push(MirrorItem {
                removed: !tombstone,
                tombstone,
                ..item.clone()
            });
        }
    }
    out
}

// ---------------------------------------------------------------- 状态

/// 设置页状态行数据（`todoist_sync_status` IPC）。
#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TodoistSyncStatus {
    /// epoch 毫秒；0 = 从未成功拉取。
    pub last_poll_at: u64,
    /// 最近一次成功拉取的 active 任务数。
    pub task_count: usize,
    /// 最近一次错误（空 = 正常）。
    pub last_error: String,
    /// 轮询线程是否在跑（enabled 且循环活跃）。
    pub running: bool,
    /// 当前生效的覆盖策略（poll-wins / local-wins）——状态行展示，与前端
    /// 设置值同源（都读设置镜像）。
    pub conflict_policy: String,
    /// 当前生效的确认门状态。
    pub confirm_gate: bool,
}

/// 上一拍成功投递的快照（diff 基线）。只在投递成功后推进——确认门关时
/// emit_apply 失败（无 widget 窗）不推进，下轮自然重算同一 diff 重投。
fn snapshot_cell() -> &'static Mutex<Vec<MirrorItem>> {
    static S: OnceLock<Mutex<Vec<MirrorItem>>> = OnceLock::new();
    S.get_or_init(|| Mutex::new(Vec::new()))
}

/// 远端视图（sync 增量合并后的当前全貌）。与 {@link snapshot_cell} 的
/// 「已同步基线」是两份状态：基线只在投递成功后推进，远端视图每轮拉取都变。
fn remote_cell() -> &'static Mutex<Vec<MirrorItem>> {
    static S: OnceLock<Mutex<Vec<MirrorItem>>> = OnceLock::new();
    S.get_or_init(|| Mutex::new(Vec::new()))
}

/// 恢复备份 / 迁移导入提交后让 diff 基线失效（P2-01）。
///
/// `import_inner` 是整表替换：备份点之后新增的 `todoist:<id>` 镜像行被删掉，
/// 而内存里的 `snapshot_cell`（已投递基线）与 `remote_cell`（远端全貌）都还
/// 停留在导入前的状态。下一轮 `diff_items(prev, next)` 两侧相同 → diff 为空
/// → 不投递 → 被覆盖的镜像行**永不回填**（只有「关→开同步」的启用沿会清
/// cells）。这里在提交后清基线，让下一轮 `diff_items([], remote)` 把所有现存
/// 远端条目重新入批，镜像行随之重建。
///
/// **不清 `remote_cell`**：游标是保留的（下面这轮仍是增量拉取），清掉远端
/// 视图后 `fetch_and_merge` 只把增量片段灌进空视图，`next` 就只是「自上次
/// 游标以来的变化」——未变更的条目两边都没有（`prev` 空、`next` 缺），正是
/// 本项要修的同一类漏投。远端视图本就是权威全貌缓存，无需失效。
///
/// 保留 `token`（凭据）与 `sync_token`（增量游标）：导入不影响账号与本机已
/// 同步位点，不必让用户重配、也不必多付一次全量拉取。
pub fn reset_sync_state() {
    snapshot_cell()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clear();
    tombstone_cell()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clear();
}

// ---------------------------------------------------------------- 测试钩子

/// 墓碑集与快照都是全局单例，故依赖它们的测试必须串行化（Rust 测试默认
/// 并行执行，用例间会互相踩状态）。
///
/// 返回的是**已持有**的守卫（drop 时解锁），调用点只需 `let _g = test_lock();`
/// 就能真正串行化。此前返回 `&'static Mutex` 让调用点的 `let _g = …` 只绑定
/// 了一个引用、从未加锁，锁形同虚设。
///
/// 放在模块级（而非 tests 内）：`repositories::tests` 的导入用例也要动同一套
/// 全局状态，两处各持一把锁等于没锁。
#[cfg(test)]
pub(crate) fn test_lock() -> std::sync::MutexGuard<'static, ()> {
    static S: OnceLock<Mutex<()>> = OnceLock::new();
    S.get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|p| p.into_inner())
}

/// 造镜像条目（测试钩子：`MirrorItem` 是本模块私有类型）。
#[cfg(test)]
fn mirror_item(id: &str) -> MirrorItem {
    MirrorItem {
        kind: "task".to_string(),
        title: id.to_string(),
        external_id: id.to_string(),
        due_at: String::new(),
        priority: 0,
        completed: false,
        removed: false,
        tombstone: false,
        tags: vec![],
    }
}

/// 预置「已同步基线 / 远端视图」（P2-01 用例）。
#[cfg(test)]
pub(crate) fn seed_sync_state_for_test(snapshot_ids: &[&str], remote_ids: &[&str]) {
    *snapshot_cell().lock().unwrap_or_else(|p| p.into_inner()) =
        snapshot_ids.iter().map(|id| mirror_item(id)).collect();
    *remote_cell().lock().unwrap_or_else(|p| p.into_inner()) =
        remote_ids.iter().map(|id| mirror_item(id)).collect();
    tombstone_cell()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clear();
}

/// （基线条数, 远端视图条数, 墓碑条数）
#[cfg(test)]
pub(crate) fn sync_state_lens_for_test() -> (usize, usize, usize) {
    let snap = snapshot_cell()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .len();
    let remote = remote_cell()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .len();
    let tomb = tombstone_cell()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .len();
    (snap, remote, tomb)
}

/// 清空全部内存状态（用例收尾，避免污染同进程的后续用例）。
#[cfg(test)]
pub(crate) fn clear_sync_state_for_test() {
    seed_sync_state_for_test(&[], &[]);
}

/// 以当前基线为 prev 算一次 diff（验证「基线未失效时 diff 为空」）。
#[cfg(test)]
pub(crate) fn diff_against_current_baseline_for_test() -> usize {
    let prev = snapshot_cell()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clone();
    let next = remote_cell()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clone();
    diff_items(&prev, &next).len()
}

/// 在远端视图上算一次 diff 的条目数（验证「基线失效后全部重投」）。
#[cfg(test)]
pub(crate) fn diff_against_empty_baseline_for_test() -> usize {
    let next = remote_cell()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clone();
    diff_items(&[], &next).len()
}

/// settings KV 键：sync 游标。非敏感（只是个增量位点），故明文存——
/// 与 token 的 DPAPI 纪律不同，游标泄露不构成凭据泄露。键名只在
/// [`crate::settings_keys`] 定义一次（C10：类别表按同一组常量分类）。
const SYNC_TOKEN_KEY: &str = crate::settings_keys::TODOIST_SYNC_KEY;

/// 读增量游标。`Err` = 读库失败（触发本轮退避）；`Ok(None)` = 从未同步过，
/// 下次走全量（`*`）。
fn read_sync_token(app: &AppHandle) -> Result<Option<String>, String> {
    use tauri::Manager;
    let Some(state) = app.try_state::<crate::AppState>() else {
        return Ok(None);
    };
    let conn = state
        .read_db
        .acquire()
        .map_err(|e| format!("读游标失败: {e}"))?;
    let v: Option<String> = conn
        .query_row(
            "SELECT value FROM settings WHERE key = ?1",
            rusqlite::params![SYNC_TOKEN_KEY],
            |r| r.get(0),
        )
        .ok();
    Ok(v.filter(|s| !s.is_empty()))
}

/// 写增量游标。写失败只报不致命（下次退化成全量拉取，正确性不受影响）。
fn write_sync_token(app: &AppHandle, token: &str) -> Result<(), String> {
    use tauri::Manager;
    let state = app.state::<crate::AppState>();
    let conn = crate::db::lock_db(&state.db).map_err(|e| format!("数据库锁定失败: {e}"))?;
    // C10：走仓库写入口（裸 SQL 会被类别表拒在凭据键之外，这里也统一）。
    crate::repositories::SettingsRepo::set(&conn, SYNC_TOKEN_KEY, token)
        .map_err(|e| format!("保存游标失败: {e}"))?;
    Ok(())
}

/// 删游标（与 [`write_sync_token`] 同表同键）。抽成连接级函数，
/// 单测可直连内存库验证删除生效，不必构造 AppHandle。
fn delete_sync_token_row(conn: &rusqlite::Connection) -> crate::db::DbResult<()> {
    crate::repositories::SettingsRepo::delete(conn, SYNC_TOKEN_KEY)
}

/// 清除持久化增量游标（RD-04）：重新启用时必须调用，否则首轮仍带旧游标只拉
/// 增量——灌进刚清空的远端视图后 `diff_items(prev=[], next=delta)` 产不出
/// `removed`（消失的条目从未进过 prev），关停期间在 Todoist 删掉/完成的任务
/// 永远留成本地僵尸行，注释承诺的「关→开重放」不成立。
///
/// 删的是**游标**而非凭据：失败只影响首轮的增量/全量选择，故调用方只记日志、
/// 不阻断启用（下次 `read_sync_token` 若仍读到旧值，增量失效时还有
/// `fetch_and_merge` 的「增量失败 → 全量重来」兜底）。
fn clear_sync_token(app: &AppHandle) -> Result<(), String> {
    use tauri::Manager;
    let state = app.state::<crate::AppState>();
    let conn = crate::db::lock_db(&state.db).map_err(|e| format!("数据库锁定失败: {e}"))?;
    delete_sync_token_row(&conn).map_err(|e| format!("清除游标失败: {e}"))?;
    Ok(())
}

fn status_cell() -> &'static Mutex<TodoistSyncStatus> {
    static S: OnceLock<Mutex<TodoistSyncStatus>> = OnceLock::new();
    S.get_or_init(|| Mutex::new(TodoistSyncStatus::default()))
}

fn with_status<R>(f: impl FnOnce(&mut TodoistSyncStatus) -> R) -> R {
    let mut s = status_cell().lock().unwrap_or_else(|p| p.into_inner());
    f(&mut s)
}

fn epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

// ---------------------------------------------------------------- 网络

/// Sync API 端点（写命令 + 增量读共用；规格 todoist-writeback.md §0.1）。
const SYNC_URL: &str = "https://api.todoist.com/api/v1/sync";

/// Sync 响应（写命令视角）。`sync_status` 的值有两种形状：成功为字符串
/// `"ok"`，失败为 `{error_code, error}` 对象——故用 `serde_json::Value` 而非
/// `String` 解（强行按 String 解会在失败分支整个响应解析失败，拿不到其他命令的
/// 逐条结果，等于把一条坏 op 的信息放大成整批盲写）。
#[derive(Debug, Default, Deserialize)]
pub struct SyncCommandsResponse {
    #[serde(default)]
    pub sync_status: HashMap<String, serde_json::Value>,
    /// temp_id → 真实 id（Create 成功后的映射回填依据）。
    #[serde(default)]
    pub temp_id_mapping: HashMap<String, String>,
    /// 增量读：墓碑条目（`is_deleted: true`）与活跃条目同数组，靠该字段区分
    /// 「完成/删除」与「存活」——REST `GET /tasks` 只回 active，无法区分二者。
    #[serde(default)]
    pub items: Vec<SyncItem>,
    /// 增量读：新游标（下次带上）。
    #[serde(default)]
    pub sync_token: String,
    /// true = 本次是全量（`sync_token=*`）。
    #[serde(default)]
    pub full_sync: bool,
}

/// sync 端点的任务条目。字段名与镜像侧 RemoteTask 对齐。
#[derive(Debug, Clone, Deserialize)]
pub struct SyncItem {
    pub id: String,
    #[serde(default)]
    pub content: String,
    #[serde(default)]
    pub priority: i64,
    #[serde(default)]
    pub due: Option<RemoteDue>,
    #[serde(default)]
    pub labels: Vec<String>,
    /// 墓碑标记：`true` = 该任务已删除或已完成（移出 active）。
    #[serde(default)]
    pub is_deleted: bool,
    #[serde(default)]
    pub checked: bool,
    #[serde(default)]
    pub completed: bool,
}

/// 发一次 sync 请求（form-urlencoded）。
///
/// 手工拼 body 而非 reqwest 的 `.form()`：后者要 `urlencoded` feature
/// （serde_urlencoded），为两个表单字段扩依赖不值；`url` 本就是既有依赖，
/// 其 `form_urlencoded` 正是与 HTTP 侧同源的编码器（与 `tasks_url` 用
/// `query_pairs` 同款取舍）。
fn post_sync(token: &str, form: &[(&str, &str)]) -> Result<serde_json::Value, String> {
    let body: String = url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs(form.iter().copied())
        .finish();
    let resp = client()?
        .post(SYNC_URL)
        .bearer_auth(token)
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(body)
        .send()
        .map_err(|e| format!("网络请求失败: {e}"))?;
    let status = resp.status();
    if status == reqwest::StatusCode::UNAUTHORIZED {
        return Err("token 无效或已撤销（401）".to_string());
    }
    if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
        return Err("触发 Todoist 限流（429），稍后自动重试".to_string());
    }
    if !status.is_success() {
        return Err(format!("Todoist 返回 HTTP {}", status.as_u16()));
    }
    let body = resp.text().map_err(|e| format!("响应读取失败: {e}"))?;
    serde_json::from_str(&body).map_err(|e| format!("响应解析失败: {e}"))
}

/// 写命令入口（供 todoist_write.rs 消费）。`commands` 是 JSON 数组串。
pub fn sync_commands(token: &str, commands: &str) -> Result<SyncCommandsResponse, String> {
    let value = post_sync(token, &[("commands", commands)])?;
    serde_json::from_value(value).map_err(|e| format!("sync 响应解析失败: {e}"))
}

/// 增量读取任务（规格 todoist-writeback.md §6.3）。`sync_token=None` → 全量
/// （`*`）。返回 items + 新游标；token 失效时服务端返回错误，由调用方回退全量。
pub fn sync_fetch_items(
    token: &str,
    sync_token: Option<&str>,
) -> Result<(Vec<SyncItem>, String, bool), String> {
    let st = sync_token.unwrap_or("*");
    let value = post_sync(
        token,
        &[("sync_token", st), ("resource_types", r#"["items"]"#)],
    )?;
    let parsed: SyncCommandsResponse =
        serde_json::from_value(value).map_err(|e| format!("sync 响应解析失败: {e}"))?;
    Ok((parsed.items, parsed.sync_token, parsed.full_sync))
}

/// 任务列表 URL（游标翻页）。用 `url` crate 的 query_pairs 拼参而非
/// reqwest 的 `.query()`——后者要 reqwest 的 `query` feature（serde_urlencoded），
/// 为两个参数引依赖不值；`url` 本就是既有依赖，编码也更稳（游标是 opaque
/// token，手工拼接会把 `+`/`=` 弄丢）。
fn tasks_url(cursor: Option<&str>) -> String {
    let mut url =
        url::Url::parse(&format!("{TODOIST_API_BASE}/tasks")).expect("Todoist base url 合法");
    {
        let mut pairs = url.query_pairs_mut();
        pairs.append_pair("limit", &PAGE_LIMIT.to_string());
        if let Some(c) = cursor {
            pairs.append_pair("cursor", c);
        }
    }
    url.to_string()
}

/// 拉取全部 active 任务（游标翻页）。错误串即面向设置页的用户可读文案。
fn fetch_all_tasks(token: &str) -> Result<Vec<RemoteTask>, String> {
    let client = client()?;
    let mut cursor: Option<String> = None;
    let mut out: Vec<RemoteTask> = Vec::new();
    // 翻页护栏：正常账号远到不了；防对端异常时无限循环。
    for _ in 0..50 {
        let resp = client
            .get(tasks_url(cursor.as_deref()))
            .bearer_auth(token)
            .send()
            .map_err(|e| format!("网络请求失败: {e}"))?;
        let status = resp.status();
        if status == reqwest::StatusCode::UNAUTHORIZED {
            return Err("token 无效或已撤销（401）".to_string());
        }
        if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
            // 配额是同 token 共享的（1000 次/15 分钟）：读侧打满会连累写侧，
            // 故登记共享闸门让两侧一并退（规格 todoist-writeback.md §4.3）。
            crate::todoist_write::note_rate_limited(None);
            return Err("触发 Todoist 限流（429），稍后自动重试".to_string());
        }
        if !status.is_success() {
            return Err(format!("Todoist 返回 HTTP {}", status.as_u16()));
        }
        // reqwest 的 `json` 要 `json` feature（未启用）；`text()` 无门禁，
        // 拿串后走项目既有的 serde_json 解析，不为一个方法引依赖。
        let body = resp.text().map_err(|e| format!("响应读取失败: {e}"))?;
        let page: TasksPage =
            serde_json::from_str(&body).map_err(|e| format!("响应解析失败: {e}"))?;
        let next = page.next_cursor.filter(|c| !c.is_empty());
        out.extend(page.results);
        match next {
            Some(c) => cursor = Some(c),
            None => break,
        }
    }
    Ok(out)
}

/// 轮询失败退避：30s 起翻倍、300s 封顶（base/cap 见 [`BACKOFF_BASE`] /
/// [`BACKOFF_MAX`]）。
///
/// 算术本身收敛到 [`crate::backoff`]：本函数只负责「把本域的 base/factor/cap
/// 喂进去」。旧实现是 `for _ in 1..streak.min(6) { d = min(d*2, MAX) }`，
/// `.min(6)` 只是防溢出的早停——封顶 300s 在第 5 次就已到达，故结果逐项相同。
fn backoff_duration(streak: u32) -> Duration {
    crate::backoff::backoff_delay(BACKOFF_BASE, 2, BACKOFF_MAX, streak)
}

// ---------------------------------------------------------------- 投递

/// 计划的终态是否等于「已落盘」（R5-03）。
///
/// `Lookup::Done` 只代表**已处置**：用户点「不同意」（`discarded`）或批次
/// 校验失败（`rejected`）也是终态，可本地镜像里根本没有这批内容。旧实现把
/// `Done` 一律当「已落盘」→ 基线推进到这批远端内容，镜像里却缺行，且此后
/// 再也不会重投（diff 基线已越过它们）——一次「不同意」造成永久错位。
fn outcome_is_applied(status: &str) -> bool {
    status == "committed"
}

/// 确认门下最近一次投递过的 (planId, itemsDigest)：同一待确认计划不再每轮
/// 重投（待确认清单是**主动拉取**的 `list_pending`，事件只负责「来了」提醒；
/// 每 60s 重投同一张卡只会刷日志与跨窗事件）。内容刷新（digest 变）仍重投。
static LAST_PLAN_EMITTED: Mutex<Option<(String, String)>> = Mutex::new(None);

/// 投递一批 diff。返回值 = 「这批内容是否已经落到本地镜像」（决定快照基线
/// 是否推进）：
///  - 确认门开：登记计划 + emit_plan。**只有计划已完结为 `committed`
///    （用户已同意且落盘窗已回执）才返回 true**。待确认期间返回 false，基线
///    停在原位——这样下一轮 diff 仍是「基线 → 当前远端」的完整增量，用户
///    确认第二批时不会漏掉第一批。早期实现恒返回 true，导致待确认期间基线
///    照常推进、后续变更永久丢失。
///    R5-03：`Done` 不等于已落盘——`discarded`（用户不同意）/ `rejected`
///    （批次校验失败）同样是终态，但本地镜像里没有这批内容，基线必须停住。
///  - 确认门关：定向 emit_apply 给主小组件窗。无 widget 窗可写（桌面层未
///    运行 / 全屏被拔的瞬间）→ false，基线不推进，下轮重投同一 diff。
fn deliver(app: &AppHandle, cfg: &TodoistConfig, diff: &[MirrorItem]) -> bool {
    if diff.is_empty() {
        return true;
    }
    let items = serde_json::to_value(diff).unwrap_or_else(|_| serde_json::Value::Array(Vec::new()));
    if cfg.confirm_gate {
        let env = IngestEnvelope {
            source: SOURCE_TODOIST.to_string(),
            batch_id: BATCH_MIRROR.to_string(),
            timezone: BATCH_TIMEZONE.to_string(),
            timetable: None,
            items,
        };
        // 同 batchId 重投：内容相同 → 幂等回放（待确认时同一张卡；已完结时
        // 说明用户已确认过这批内容）；内容变了 → 原位刷新待确认计划。
        let (payload, _reused) = crate::schedule_ingest::register(env);
        let key = (payload.plan_id.clone(), payload.items_digest.clone());
        {
            let mut last = LAST_PLAN_EMITTED.lock().unwrap_or_else(|p| p.into_inner());
            if last.as_ref() != Some(&key) {
                crate::schedule_ingest::emit_plan(app, &payload);
                *last = Some(key);
            }
        }
        return match crate::schedule_ingest::lookup(&payload.plan_id) {
            // 已落盘：基线可以推进到这批内容。
            crate::schedule_ingest::Lookup::Done(o) if outcome_is_applied(&o.status) => true,
            // 已处置但**未**落盘（不同意 / 校验失败）：基线停住，等远端或用户
            // 下一步动作；不因为「终态」就把这批内容当成已同步。
            crate::schedule_ingest::Lookup::Done(o) => {
                log::debug!(
                    "todoist: 计划 {} 终态为 {}（未落盘），基线不推进",
                    payload.plan_id,
                    o.status
                );
                false
            }
            // 待确认 / 已过期：基线停住，下轮重投同一 diff。
            _ => false,
        };
    }
    let payload = IngestApplyPayload {
        // 未经登记的计划号（仅用于日志关联）。
        plan_id: format!("todoist:{}", uuid::Uuid::new_v4().simple()),
        batch_id: BATCH_MIRROR.to_string(),
        source: SOURCE_TODOIST.to_string(),
        timezone: BATCH_TIMEZONE.to_string(),
        timetable: None,
        // 摘要须在 items 被 move 之前算出。
        items_digest: crate::schedule_ingest::items_digest_of(&items),
        items,
        // 内建镜像通道：外发勾选恒空——远端才是权威，往回推会成环。
        sync_to_todoist: Vec::new(),
        // P1-02：直投路径没有登记过计划，落盘窗不必回执。此前靠
        // `source == "todoist"` 隐式推断，把确认门路径也一并吞掉（两者的
        // source 相同，通道不同），故改为显式字段。
        commit_required: false,
    };
    if crate::schedule_ingest::emit_apply(app, &payload) {
        true
    } else {
        log::warn!("todoist: 无 widget 窗口可落盘（桌面层未运行？），下轮重投同一 diff");
        false
    }
}

/// fetch_and_merge 把远端视图合并进 `remote_cell()`；本函数比对「已同步基线」
/// (`snapshot_cell()`，上一轮**投递成功**时定格) 与当前远端视图产出 diff，
/// 并在投递成功后把基线推进到远端视图。
///
/// 为什么分两个cell：diff 必须在「已投递」基线上算。��把远端视图当基线，
/// 投递失败（无 widget 窗可写）时这轮变化就永久丢了，用户看到的待办永远补不回来。
fn poll_once(app: &AppHandle, cfg: &TodoistConfig, token: &str) -> Result<(), String> {
    fetch_and_merge(app, token)?;
    let (prev, next) = {
        let snap = snapshot_cell().lock().unwrap_or_else(|p| p.into_inner());
        let remote = remote_cell().lock().unwrap_or_else(|p| p.into_inner());
        (snap.clone(), remote.clone())
    };
    let diff = diff_items(&prev, &next);
    let delivered = deliver(app, cfg, &diff);
    if delivered {
        // 基线推进到远端视图：此后这批视为已投递。
        *snapshot_cell().lock().unwrap_or_else(|p| p.into_inner()) = next.clone();
        // 墓碑标记只在下一轮 diff 用一次（消歧消失的条目）：用后即清，
        // 避免陈旧墓碑把未来的新增误判成删除。
        tombstone_cell()
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
    }
    with_status(|s| {
        s.last_poll_at = epoch_ms();
        s.task_count = next.len();
        if delivered {
            s.last_error = String::new();
        }
    });
    // 拉取本身成功；投递失败不算错误（基线未推进，下轮重投同一 diff）。
    Ok(())
}

fn fetch_and_merge(app: &AppHandle, token: &str) -> Result<(), String> {
    let st = read_sync_token(app)?;
    // 游标被服务端判失效时（增量返回错误）回退全量重同步：这是与既有
    // 「关→开 = 全新同步」同族的恢复手段（spec todoist-writeback.md §6.3）。
    let (items, new_token, full_sync) = match sync_fetch_items(token, st.as_deref()) {
        Ok(v) => v,
        Err(e) if st.is_some() => {
            log::warn!("todoist: 增量拉取失败（{e}），回退全量重同步");
            tombstone_cell()
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .clear();
            sync_fetch_items(token, None)?
        }
        Err(e) => return Err(e),
    };
    // 全量（无游标或游标失效回退）= 权威全貌，丢弃旧视图重来；增量 = 合并。
    if full_sync {
        let mut fresh: Vec<MirrorItem> = Vec::new();
        for it in &items {
            if it.is_deleted {
                record_tombstone(&it.id);
            } else {
                fresh.push(map_sync_item(it));
            }
        }
        *remote_cell().lock().unwrap_or_else(|p| p.into_inner()) = fresh;
    } else {
        let mut view = remote_cell().lock().unwrap_or_else(|p| p.into_inner());
        let mut index: HashMap<String, usize> = view
            .iter()
            .enumerate()
            .map(|(i, it)| (it.external_id.clone(), i))
            .collect();
        for it in &items {
            if it.is_deleted {
                // 墓碑：记入墓碑集并从视图移除（完成与删除同信号，见 tombstone）。
                record_tombstone(&it.id);
                if let Some(pos) = index.remove(&it.id) {
                    view.remove(pos);
                    index = view
                        .iter()
                        .enumerate()
                        .map(|(i, x)| (x.external_id.clone(), i))
                        .collect();
                }
            } else {
                let mapped = map_sync_item(it);
                match index.get(&it.id) {
                    Some(&pos) => view[pos] = mapped,
                    None => {
                        index.insert(it.id.clone(), view.len());
                        view.push(mapped);
                    }
                }
            }
        }
    }
    if !new_token.is_empty() {
        // 游标写失败非致命（RD-04）：本轮 items 已合并进视图，凭旧游标下轮重放
        // 同一段增量是幂等的（按 id 合并）；此处若用 `?` 把整轮判失败，会让
        // 「拉取成功但游标落库失败」变成连续退避，状态页还误报拉取失败。
        if let Err(e) = write_sync_token(app, &new_token) {
            log::warn!("todoist: 增量游标落库失败（下轮重放同一段增量）：{e}");
        }
    }
    Ok(())
}

fn map_sync_item(t: &SyncItem) -> MirrorItem {
    let remote = RemoteTask {
        id: t.id.clone(),
        content: t.content.clone(),
        priority: t.priority,
        due: t.due.clone(),
        labels: t.labels.clone(),
        checked: t.checked,
        completed: t.completed,
    };
    map_task(&remote)
}

fn record_tombstone(id: &str) {
    tombstone_cell()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .insert(id.to_string());
}

// ---------------------------------------------------------------- 轮询线程

/// 启动轮询线程（setup 阶段调用一次）。生命周期完全由设置镜像驱动：
/// 关开关 / 无 token 即空转（Condvar 挂起，零请求），开开关即拉。
pub fn start_todoist_poller(app: AppHandle) {
    // R5-10：裸 `std::thread::spawn` 失败即 panic，而本函数在 lib.rs 的 setup
    // 内调用——线程/内存耗尽会把**启动流程**一起带走。同族三处
    // （todoist_write / push_server / process_watch）都已收口成
    // `Builder + log::error`，这里对齐：失败只让镜像本次进程内不同步。
    if let Err(e) = std::thread::Builder::new()
        .name("todoist-poller".into())
        .spawn(move || {
            log::info!("todoist: 轮询线程已启动（默认关，设置镜像驱动）");
            let mut next_poll_at = Instant::now();
            let mut fail_streak: u32 = 0;
            let mut was_enabled = false;
            loop {
                let cfg = read_config(&app);
                if !cfg.enabled {
                    was_enabled = false;
                    with_status(|s| {
                        s.running = false;
                        s.last_error = String::new();
                    });
                    latch_on_settings_change();
                    next_poll_at = Instant::now(); // 重新启用立即拉一次
                    continue;
                }
                // 关→开（或进程内首次启用）视作一次全新同步：清空已同步基线与远端
                // 视图，下次全量重投。这同时是「上一轮投递成功但前端落盘失败、
                // 基线已推进」卡死状态的用户恢复手段（关一下再开即可重放），重启同效。
                if !was_enabled {
                    was_enabled = true;
                    // RD-04：只清内存不足以「重放」。持久化游标还在，首轮就会带着
                    // 旧游标只拉增量；灌进刚清空的视图后 `diff_items(prev=[], …)`
                    // 产不出 removed（消失的条目从未进过 prev），且此后远端视图
                    // 永远只是「增量叠加」，不是完整全貌——后续每轮的墓碑/删除
                    // 判定都缺依据。删掉游标让首轮走 `sync_token=None`（= `*` 全量），
                    // 才是注释承诺的「关→开重放」。
                    // 失败不阻断启用：游标只是增量位点，退化成增量还有
                    // `fetch_and_merge` 的「增量失败 → 全量重来」兜底。
                    //
                    // 边界（不在本项范围）：全量轮把「当前全部 active 条目」重新
                    // 投递一遍，标题/截止/优先级漂移随之纠正；但「关停期间远端
                    // 删掉、本地镜像仍留着」的行仍要靠 diff 的 removed 标记清理，
                    // 而基线与视图都在内存、重启即空——收口需要载荷携带「本次为
                    // 全量」的语义（前端整表对账），属后续项。
                    match clear_sync_token(&app) {
                        Ok(()) => log::info!("todoist: 重新启用，已清除增量游标（首轮全量同步）"),
                        Err(e) => {
                            log::warn!(
                                "todoist: 重新启用但清除增量游标失败（首轮可能仍为增量）：{e}"
                            )
                        }
                    }
                    snapshot_cell()
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .clear();
                    remote_cell()
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .clear();
                    tombstone_cell()
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .clear();
                }
                // 401 闭锁：挂起等真实变更（兜底超时唤醒不解除，见 AUTH_FAILED）。
                if AUTH_FAILED.load(Ordering::SeqCst) {
                    with_status(|s| s.running = false);
                    latch_on_settings_change();
                    next_poll_at = Instant::now();
                    continue;
                }
                let now = Instant::now();
                if now < next_poll_at {
                    // 等设置变更或最近 1s——间隔改动在下次 poll 生效，开关即时。
                    let seen = crate::settings_mirror::generation();
                    crate::settings_mirror::wait_for_change_since(
                        seen,
                        std::cmp::min(next_poll_at - now, Duration::from_secs(1)),
                    );
                    continue;
                }

                let Some(token) = read_token(&app) else {
                    with_status(|s| {
                        s.running = true;
                        s.conflict_policy = cfg.conflict_policy.as_str().to_string();
                        s.confirm_gate = cfg.confirm_gate;
                        s.last_error = "未配置 API token".to_string();
                    });
                    next_poll_at = now + Duration::from_secs(cfg.interval_sec.max(0) as u64);
                    continue;
                };
                with_status(|s| {
                    s.running = true;
                    s.conflict_policy = cfg.conflict_policy.as_str().to_string();
                    s.confirm_gate = cfg.confirm_gate;
                });

                // 共享配额闸门：写侧或本侧上轮撞过 429 时，一并暂停到闸门开。
                if let Some(remain) = crate::todoist_write::rate_limited() {
                    with_status(|s| s.last_error = format!("配额暂停中，{remain:?} 后重试"));
                    next_poll_at = Instant::now() + remain.min(Duration::from_secs(30));
                    continue;
                }

                // P3-06：线程围栏——本轮任何 panic 都不得让轮询线程死掉（线程死后
                // `running` 仍是 true，状态页显示「运行中」却永不再同步）。按一次
                // 普通失败计入退避，下一轮照常重试。
                let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    poll_once(&app, &cfg, &token)
                }))
                .unwrap_or_else(|_| Err("内部错误（轮询 panic），已隔离并按失败重试".to_string()));
                match outcome {
                    Ok(()) => {
                        fail_streak = 0;
                        next_poll_at =
                            Instant::now() + Duration::from_secs(cfg.interval_sec.max(0) as u64);
                    }
                    Err(e) => {
                        fail_streak += 1;
                        let unauthorized = e.contains("401");
                        if unauthorized {
                            AUTH_FAILED.store(true, Ordering::SeqCst);
                        }
                        log::warn!("todoist: 拉取失败（第 {fail_streak} 次）: {e}");
                        next_poll_at = Instant::now()
                            + if unauthorized {
                                UNAUTHORIZED_RETRY
                            } else {
                                backoff_duration(fail_streak)
                            };
                    }
                }
            }
        })
    {
        log::error!("todoist: spawn 轮询线程失败: {e}（本次进程内 Todoist 镜像不会同步）");
    }
}

/// 挂起直到设置镜像发生**真实变更**（兜底超时不返回动作）。用于关开关 /
/// 401 闭锁两条空转路径：用户改任何设置都会写镜像 → 唤醒 → 重读配置。
/// 仅当代数确实前进过才解除 401 闭锁——否则兜底超时的空转唤醒会把失效
/// token 放回去打 API。
fn latch_on_settings_change() {
    let seen = crate::settings_mirror::generation();
    crate::settings_mirror::wait_for_change_since(seen, WATCH_FALLBACK);
    if crate::settings_mirror::generation() != seen {
        AUTH_FAILED.store(false, Ordering::SeqCst);
    }
}

// ---------------------------------------------------------------- token 存取

/// 读 token（DPAPI 解密）。未配置 / 解密失败 → None。
fn read_token(app: &AppHandle) -> Option<String> {
    use tauri::Manager;
    let state = app.try_state::<crate::AppState>()?;
    let conn = state.read_db.acquire().ok()?;
    let stored: String = conn
        .query_row(
            "SELECT value FROM settings WHERE key = ?1",
            rusqlite::params![TOKEN_KEY],
            |r| r.get(0),
        )
        .ok()?;
    let token = crate::dpapi::unprotect_secret(&stored);
    if token.is_empty() {
        None
    } else {
        Some(token)
    }
}

/// 供同 crate 的 `todoist_write` 取 token（写线程不在本模块内）。明文仍不外泄
/// 前端——只有这条 crate 内路径能拿到，与 `read_token` 同一份 DPAPI 解密逻辑。
pub fn read_token_public(app: &AppHandle) -> Option<String> {
    read_token(app)
}

/// 保存 token（DPAPI 加密入 settings KV）。同时解除 401 闭锁——用户修好
/// token 的那一刻就该恢复轮询，不必再等一次设置变更。
#[tauri::command]
pub async fn save_todoist_token(
    window: tauri::Window,
    app: tauri::AppHandle,
    token: String,
) -> CommandResult<()> {
    // P1-02：凭据写入只给设置窗（与 save_email_accounts 对称）；布尔
    // trusted_window 会把 snip / taskbar-net 一并放进来。
    crate::require_cap(&window, crate::Cap::Settings)?;
    let token = token.trim().to_string();
    // 掩码回传 = 用户没改 token：跳过覆写（与 email 账户空密码同语义）。
    if token.is_empty() || token == TOKEN_MASK {
        return Ok(());
    }
    let enc = crate::dpapi::protect_secret(&token)?;
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]，JoinError 由 command_result
    // 统一翻译（原 `.map_err(|e| format!("token 保存任务失败: {e}"))`）。
    // 阻塞段之后还有解锁动作，所以这里保留 `?` 取结果。
    blocking_msg(move || -> Result<(), String> {
        let state = app.state::<crate::AppState>();
        let conn = crate::db::lock_db(&state.db).map_err(|e| format!("数据库锁定失败: {e}"))?;
        // C10：凭据只能经 put_credential 落库（裸 SQL 曾绕过全部键级口径）。
        crate::repositories::SettingsRepo::put_credential(&conn, TOKEN_KEY, &enc)
            .map_err(|e| format!("保存失败: {e}"))?;
        Ok(())
    })
    .await?;
    // 落库成功才解除 401 闭锁：用户修好 token 的那一刻恢复轮询，不必再等
    // 一次设置变更（闭锁语义见 AUTH_FAILED）。配额闸门一并解除——新 token
    // 的配额从零计，继续按旧闸门暂停只是白等（与闭锁同纪律：仅真实修复才解）。
    AUTH_FAILED.store(false, Ordering::SeqCst);
    crate::todoist_write::clear_rate_limit();
    Ok(())
}

/// 读 token 的掩码状态（明文永不回前端）：未配置 → 空串；已配置 → `"***"`。
#[tauri::command]
pub async fn load_todoist_token(
    window: tauri::Window,
    app: tauri::AppHandle,
) -> Result<String, String> {
    crate::require_cap(&window, crate::Cap::Settings)?;
    Ok(if read_token(&app).is_some() {
        TOKEN_MASK.to_string()
    } else {
        String::new()
    })
}

/// 测试连接：用给定 token（或掩码 = 已存 token）拉一页任务，成功回 "OK"。
/// 与 email 的 test_email_account 同定位：配完当场验证，不用等轮询才发现错。
#[tauri::command]
pub async fn test_todoist_token(
    window: tauri::Window,
    app: tauri::AppHandle,
    token: String,
) -> CommandResult<String> {
    if !crate::trusted_window(window.label()) {
        return Err("untrusted window".into());
    }
    let token = token.trim().to_string();
    // 第四轮候选 09：阻塞段改走 [`blocking_msg`]，JoinError 由 command_result
    // 统一翻译（原 `.map_err(|e| format!("连接测试任务失败: {e}"))`）。
    blocking_msg(move || -> Result<String, String> {
        let effective = if token.is_empty() || token == TOKEN_MASK {
            read_token(&app).ok_or_else(|| "尚未配置 API token".to_string())?
        } else {
            token
        };
        let tasks = fetch_all_tasks(&effective)?;
        Ok(format!("OK:{}", tasks.len()))
    })
    .await
}

/// 设置页状态行数据。策略/确认门两字段按**当前设置镜像**盖章（不是上次
/// poll 的旧值）——用户刚翻完开关还没到下一拍，状态行也该说实话。
#[tauri::command]
pub async fn todoist_sync_status(
    window: tauri::Window,
    app: tauri::AppHandle,
) -> Result<TodoistSyncStatus, String> {
    if !crate::trusted_window(window.label()) {
        return Err("untrusted window".into());
    }
    let cfg = read_config(&app);
    Ok(with_status(|s| {
        s.conflict_policy = cfg.conflict_policy.as_str().to_string();
        s.confirm_gate = cfg.confirm_gate;
        s.clone()
    }))
}

/// 删除 token（设置页「清除」按钮）：清 KV + 401 闭锁 + 状态复位。
/// 复用 delete_setting 会绕过闭锁管理，故单独开命令面（email 同族纪律）。
///
/// 第四轮候选 09：阻塞段改走 [`blocking_msg`]。本命令
/// 历史上是 `Result<(), String>` 面，错误线上形状是**裸串**——`blocking_msg`
/// 的业务错误与 JoinError 都落 `CommandError::Message`（裸串），形状不变
/// （前端 `TodoistSection` 只做 toast 展示）。
#[tauri::command]
pub async fn clear_todoist_token(
    window: tauri::Window,
    app: tauri::AppHandle,
) -> CommandResult<()> {
    if !crate::trusted_window(window.label()) {
        return Err("untrusted window".into());
    }
    blocking_msg(move || -> Result<(), String> {
        let state = app.state::<crate::AppState>();
        let conn = crate::db::lock_db(&state.db).map_err(|e| format!("数据库锁定失败: {e}"))?;
        // C10：凭据删除也只走凭据入口。
        crate::repositories::SettingsRepo::delete_credential(&conn, TOKEN_KEY)
            .map_err(|e| format!("清除失败: {e}"))?;
        // RD-09：顺手清掉历史遗留的孤儿映射（local_id 已无对应任务行）。
        // **不**清掉全部映射：用户清 token 后很可能重连同一账号，映射仍然
        // 有效；无脑清空会让已推上云端的本地任务失去外部 id（后续编辑静默
        // 不再同步），镜像再拉回时还会多出一份重复行。这里的差集清理只负责
        // 把旧版本（删除任务不清理映射）留下的垃圾收掉。
        conn.execute(
            "DELETE FROM task_external_refs
             WHERE local_id NOT IN (SELECT id FROM tasks)",
            [],
        )
        .map_err(|e| format!("清理孤儿映射失败: {e}"))?;
        Ok(())
    })
    .await?;
    AUTH_FAILED.store(false, Ordering::SeqCst);
    with_status(|s| {
        s.last_error = String::new();
    });
    Ok(())
}

// ---------------------------------------------------------------- 测试

#[cfg(test)]
mod tests {
    use super::*;

    fn item(id: &str, title: &str) -> MirrorItem {
        MirrorItem {
            kind: "task".to_string(),
            title: title.to_string(),
            external_id: id.to_string(),
            due_at: String::new(),
            priority: 0,
            completed: false,
            removed: false,
            tombstone: false,
            tags: vec!["Todoist".to_string()],
        }
    }

    /// 间隔钳制：越界 / 非数字回落默认（与前端 sanitize 同口径）。
    #[test]
    fn interval_clamp() {
        assert_eq!(clamp_interval(Some(60)), 60);
        assert_eq!(clamp_interval(Some(30)), 30);
        assert_eq!(clamp_interval(Some(600)), 600);
        assert_eq!(clamp_interval(Some(10)), DEFAULT_INTERVAL_SEC);
        assert_eq!(clamp_interval(Some(601)), DEFAULT_INTERVAL_SEC);
        assert_eq!(clamp_interval(None), DEFAULT_INTERVAL_SEC);
    }

    /// 策略解析：仅 local-wins 特判，其余（含缺失）回落 poll-wins。
    #[test]
    fn conflict_policy_parse() {
        assert_eq!(
            parse_conflict_policy(Some("local-wins")),
            ConflictPolicy::LocalWins
        );
        assert_eq!(
            parse_conflict_policy(Some("poll-wins")),
            ConflictPolicy::PollWins
        );
        assert_eq!(
            parse_conflict_policy(Some("garbage")),
            ConflictPolicy::PollWins
        );
        assert_eq!(parse_conflict_policy(None), ConflictPolicy::PollWins);
        assert_eq!(ConflictPolicy::LocalWins.as_str(), "local-wins");
    }

    /// priority 映射：Todoist 1–4 → 本地 0–3。
    #[test]
    fn priority_mapping() {
        assert_eq!(map_priority(4), 3);
        assert_eq!(map_priority(3), 2);
        assert_eq!(map_priority(2), 1);
        assert_eq!(map_priority(1), 0);
        assert_eq!(map_priority(0), 0);
    }

    /// due 归一：datetime 优先，all-day 原样；无 due 为空串。
    #[test]
    fn due_mapping() {
        let dated = Some(RemoteDue {
            date: "2026-10-15".to_string(),
            datetime: Some("2026-10-15T10:00:00Z".to_string()),
        });
        assert_eq!(map_due_at(&dated), "2026-10-15T10:00:00Z");
        let all_day = Some(RemoteDue {
            date: "2026-10-15".to_string(),
            datetime: None,
        });
        assert_eq!(map_due_at(&all_day), "2026-10-15");
        assert_eq!(map_due_at(&None), "");
    }

    /// R5-03：只有 `committed` 才算「已落盘」。`discarded`（用户点不同意）
    /// 与 `rejected`（批次校验失败）也是终态，但本地镜像里没有这批内容——
    /// 按终态推进基线会让这批远端改动永久错位（镜像缺行且不再重投）。
    #[test]
    fn only_committed_counts_as_applied() {
        assert!(outcome_is_applied("committed"));
        assert!(!outcome_is_applied("discarded"));
        assert!(!outcome_is_applied("rejected"));
        assert!(!outcome_is_applied(""));
    }

    /// diff：新增 / 变更入批，未变不入批，消失转 removed 标记（带最后标题）。
    #[test]
    fn diff_semantics() {
        let _g = test_lock();
        tombstone_cell().lock().unwrap().clear();
        let prev = vec![item("a", "旧A"), item("b", "B")];
        let mut changed = item("a", "新A");
        changed.priority = 2;
        let next = vec![changed.clone(), item("b", "B"), item("c", "C")];
        let diff = diff_items(&prev, &next);
        assert_eq!(diff.len(), 2, "a 变更 + c 新增；b 未变不入批");
        let a = diff
            .iter()
            .find(|i| i.external_id == "a")
            .expect("a 应在批内");
        assert_eq!(a.title, "新A");
        assert_eq!(a.priority, 2);
        assert!(!a.removed);
        let c = diff
            .iter()
            .find(|i| i.external_id == "c")
            .expect("c 应在批内");
        assert!(!c.removed);

        // b 从快照消失 → removed 标记 + 最后已知标题
        let next2 = vec![changed];
        let diff2 = diff_items(&next, &next2);
        assert_eq!(diff2.len(), 2, "b 消失 + a 相对上一拍又变回去");
        let b = diff2
            .iter()
            .find(|i| i.external_id == "b")
            .expect("b 应在批内");
        assert!(b.removed);
        assert_eq!(b.title, "B", "removed 条目带最后已知标题供确认清单展示");
    }

    /// 空 diff：完全相同的两拍不产生任何条目（不打扰确认门）。
    #[test]
    fn diff_empty_when_unchanged() {
        let _g = test_lock();
        tombstone_cell().lock().unwrap().clear();
        let snap = vec![item("a", "A")];
        assert!(diff_items(&snap, &snap).is_empty());
        assert!(diff_items(&[], &[]).is_empty());
    }

    /// 墓碑 vs 删除：消失的条目按本轮墓碑集分成两类（todoist-writeback.md §0.1）。
    /// 这是档 B 的正确性命门——用户勾选后远端给墓碑，若一律当删除，那行会凭空消失。
    #[test]
    fn diff_marks_tombstone_vs_removed() {
        let _g = test_lock();
        tombstone_cell().lock().unwrap().clear();
        let prev = vec![item("done-a", "已完成A"), item("gone-b", "远端删了B")];
        let next: Vec<MirrorItem> = Vec::new();
        // 场景一：无墓碑 = 确知删除
        let diff = diff_items(&prev, &next);
        assert_eq!(diff.len(), 2);
        for d in &diff {
            assert!(d.removed, "无墓碑时按删除处理");
            assert!(!d.tombstone);
        }
        // 场景二：其中一条是墓碑（远端完成，非删除）
        tombstone_cell().lock().unwrap().insert("done-a".into());
        let diff2 = diff_items(&prev, &next);
        let a = diff2.iter().find(|i| i.external_id == "done-a").unwrap();
        let b = diff2.iter().find(|i| i.external_id == "gone-b").unwrap();
        assert!(a.tombstone && !a.removed, "墓碑条目不该被当删除");
        assert!(b.removed && !b.tombstone, "无墓碑的仍是删除");
        assert_eq!(a.title, "已完成A", "墓碑条目带最后已知标题");
    }

    /// P2-01：恢复备份 / 迁移导入后基线必须失效——否则 `diff_items(prev, next)`
    /// 两侧相同、diff 为空，被覆盖的镜像行永不回填。
    #[test]
    fn reset_sync_state_clears_baseline_but_keeps_remote_view() {
        let _g = test_lock();
        seed_sync_state_for_test(&["a", "mirror-today"], &["a", "mirror-today"]);
        record_tombstone("gone");
        assert_eq!(
            diff_against_current_baseline_for_test(),
            0,
            "基线与远端相同 → 无 diff（问题现场：镜像行被覆盖后永不回填）"
        );

        reset_sync_state();

        let (snap, remote, tomb) = sync_state_lens_for_test();
        assert_eq!(snap, 0, "已投递基线必须清空");
        assert_eq!(tomb, 0, "陈旧墓碑必须清空（否则下轮会把新增误判成删除）");
        assert_eq!(
            remote, 2,
            "远端视图必须保留：清掉后增量片段灌进空视图，未变更条目会漏投"
        );
        assert_eq!(
            diff_against_empty_baseline_for_test(),
            2,
            "基线失效后下一轮应把全部现存远端条目重新入批"
        );
        clear_sync_state_for_test();
    }

    /// 墓碑标记每轮用后即清（陈旧墓碑会把未来的新增误判成删除）。
    #[test]
    fn tombstone_set_is_cleared_between_rounds() {
        let _g = test_lock();
        tombstone_cell().lock().unwrap().clear();
        record_tombstone("x");
        assert_eq!(tombstone_cell().lock().unwrap().len(), 1);
        tombstone_cell().lock().unwrap().clear();
        assert!(tombstone_cell().lock().unwrap().is_empty());
    }

    /// sync 游标键与 token 键分离（游标非敏感可明文存，token 必须 DPAPI）。
    #[test]
    fn sync_token_key_distinct_from_credential_key() {
        assert_eq!(SYNC_TOKEN_KEY, "todoist:sync_token");
        assert_eq!(TOKEN_KEY, "todoist:token");
        assert_ne!(SYNC_TOKEN_KEY, TOKEN_KEY, "游标与凭据不得共用键");
    }

    /// RD-04：重新启用必须删掉持久化游标（否则首轮只拉增量，关停期间远端
    /// 删除的任务永远留成本地僵尸行）。这里直连内存库验证删除落到该键，
    /// 且幂等（游标本来就不存在时不报错）。
    #[test]
    fn clear_sync_token_row_deletes_cursor_only() {
        let conn = crate::db::in_memory(crate::db::MIGRATIONS).expect("内存库");
        // 造一行游标 + 一行凭据（DPAPI 密文形态，纯占位；凭据走唯一入口）。
        let _ = write_row(&conn, SYNC_TOKEN_KEY, "token-123");
        crate::repositories::SettingsRepo::put_credential(&conn, TOKEN_KEY, "dpapi-blob")
            .expect("写凭据");
        delete_sync_token_row(&conn).expect("删除游标");
        assert!(read_row(&conn, SYNC_TOKEN_KEY).is_none(), "游标应已删除");
        assert_eq!(
            read_row(&conn, TOKEN_KEY).as_deref(),
            Some("dpapi-blob"),
            "删游标不得碰凭据"
        );
        delete_sync_token_row(&conn).expect("重复删除应幂等");
    }

    /// 测试用：写/读 settings KV（与 `write_sync_token` 同表同键口径）。
    fn write_row(conn: &rusqlite::Connection, key: &str, value: &str) -> rusqlite::Result<usize> {
        conn.execute(
            "INSERT OR REPLACE INTO settings (key, value) VALUES (?1, ?2)",
            rusqlite::params![key, value],
        )
    }

    fn read_row(conn: &rusqlite::Connection, key: &str) -> Option<String> {
        conn.query_row(
            "SELECT value FROM settings WHERE key = ?1",
            rusqlite::params![key],
            |r| r.get::<_, String>(0),
        )
        .ok()
    }

    /// 退避：30s 起翻倍、300s 封顶； streak 越大越慢但有限。
    #[test]
    fn backoff_growth_and_cap() {
        assert_eq!(backoff_duration(1), Duration::from_secs(30));
        assert_eq!(backoff_duration(2), Duration::from_secs(60));
        assert_eq!(backoff_duration(3), Duration::from_secs(120));
        assert_eq!(backoff_duration(4), Duration::from_secs(240));
        assert_eq!(backoff_duration(5), Duration::from_secs(300));
        assert_eq!(backoff_duration(50), Duration::from_secs(300));
    }

    /// 条目形状的线协议：camelCase + kind 常量，前端 zod discriminatedUnion 直接吃。
    #[test]
    fn mirror_item_wire_shape() {
        let v = serde_json::to_value(item("x1", "买牛奶")).expect("序列化");
        assert_eq!(v["kind"], "task");
        assert_eq!(v["externalId"], "x1");
        assert_eq!(v["dueAt"], "");
        assert_eq!(v["removed"], false);
        assert_eq!(v["tags"][0], "Todoist");
        // 快照条目绝不带 removed=true（那只存在于 diff 产物里）
        assert!(!v["removed"].as_bool().unwrap());
    }
}
