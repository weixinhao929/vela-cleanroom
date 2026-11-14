//! Todoist 写回队列（docs/specs/todoist-writeback.md §3–§6）。
//!
//! 为什么写回完全在 Rust 侧：token 的明文只在 DPAPI 解密后短暂驻留本模块，
//! 前端永远拿不到——而写请求会从速记窗、托盘、任务面板、日历源、任务看板、
//! 命令行 6 个入口发起（`addTask/toggleTask/updateTask/deleteTask` 的调用点
//! 见 ARCHITECTURE 写路径）。让前端各自编排 HTTP 等于 6 份必须口径一致的重试/
//! 退避/去重逻辑，且要把凭据散到 6 个窗口。实际契约是：前端只投一条 `WriteOp`
//! （`todoist_queue_write`，fire-and-forget），其余全在这里。
//!
//! 结构：
//! ```text
//! todoist_queue_write(WriteOp) ──→ VecDeque<WriteOp>（容量 500）
//!                                        │
//!                              写线程批量取出（≤BATCH_LIMIT）
//!                                        ↓
//!                     POST /api/v1/sync  commands=[{type,uuid,temp_id,args}]
//!                                        ↓
//!              sync_status[uuid] 逐条判成败 → temp_id_mapping 回填映射
//! ```
//!
//! 幂等的唯一凭据是**入队时**生成的 `uuid`：网络超时后重发必须复用同一个，
//! 否则重试等于一条新命令（会重复建任务）。故 uuid 存 op 里，不在发送时生成。
//!
//! P1-03（持久化 outbox）：队列本身落库（`todoist_outbox` 表，迁移 v14），
//! 内存 `VecDeque` 只是热缓存。每次结构变更（入队 / 取批 / 放行 / 重排）后
//! 写穿到库，启动时从库重建——离线积压遇到退出/崩溃/自更新不再归零。
//!
//! 状态归属（架构评审 08）：整套状态机是一个 [`TodoistQueue`] 实例的内部状态
//! ——队列、在途批次、在途 Create、闸门判定、计数都在里面，时间源与 outbox
//! 由构造参数注入。生产只有一个实例（写线程持有，IPC 经 [`shared`] 拿到同一个
//! Arc），但实例化不带任何全局依赖：用例各造一个，互不干扰。

use std::collections::{HashSet, VecDeque};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::Manager;

/// 队列容量上限。溢出时丢最旧的 Close/Uncomplete（幂等重放代价低、堆积无意义），
/// 保留 Create/Update/Delete（丢了就是丢数据）。见规格 §3。
const QUEUE_CAP: usize = 500;
/// 单批命令数上限（sync 端点单请求 25 命令，保守取 20）。
const BATCH_LIMIT: usize = 20;
/// 单条 op 最多重试次数：反复失败的操作会卡住队列头，5 次后丢弃并计数。
const MAX_ATTEMPTS: u32 = 5;
/// 队列空时的挂起粒度（1s 醒一次查闸门/设置）。
const IDLE_WAIT: Duration = Duration::from_secs(1);
/// 挂起项（`blocked`）的存活上限：超过且**没有**同键未兑现 Create 的队首挂起项
/// 即「孤儿」（P1-07）——它的 Create 已失败/被丢弃，而 `release_blocked(None)`
/// 跑的那一刻它还没进队列，之后不会再有第二次放行。这类项必须由写侧自愈清理，
/// 否则 `take_batch` 遇队首 blocked 即 break，整条写队列永久停摆。
const BLOCKED_TTL: Duration = Duration::from_secs(30);

/// 写操作类型（线协议 camelCase，与前端 `src/lib/todoist-push.ts` 对齐）。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WriteKind {
    /// 新建待办 → Todoist（落 Inbox，不指定 project_id）。
    Create,
    /// 改标题 / 截止 / 优先级（纯排序变化不推，见规格 §6.1）。
    Update,
    /// 勾选 → item_close。
    Close,
    /// 取消勾选 → item_uncomplete。
    Uncomplete,
    /// 删除（破坏性，默认不开，见规格 §6.2 四条件）。
    Delete,
}

impl WriteKind {
    fn as_command(&self) -> &'static str {
        match self {
            Self::Create => "item_add",
            Self::Update => "item_update",
            Self::Close => "item_close",
            Self::Uncomplete => "item_uncomplete",
            Self::Delete => "item_delete",
        }
    }

    /// 持久化用的稳定字符串（P1-03）。与前端线协议的 camelCase 同名，但这里
    /// 落库，改名即等于换 schema——不要为了「好看」动它。
    fn as_key(&self) -> &'static str {
        match self {
            Self::Create => "create",
            Self::Update => "update",
            Self::Close => "close",
            Self::Uncomplete => "uncomplete",
            Self::Delete => "delete",
        }
    }

    /// 从库中读回（未知值返回 `None`，由调用方丢弃该行并计数——迁移/降级
    /// 混跑时宁可丢一条也不要把未知操作发给远端）。
    fn from_key(s: &str) -> Option<Self> {
        match s {
            "create" => Some(Self::Create),
            "update" => Some(Self::Update),
            "close" => Some(Self::Close),
            "uncomplete" => Some(Self::Uncomplete),
            "delete" => Some(Self::Delete),
            _ => None,
        }
    }

    /// 可安全丢弃的低价值操作（队列溢出时优先丢它们）。
    fn droppable(&self) -> bool {
        matches!(self, Self::Close | Self::Uncomplete)
    }
}

/// 创建用的任务内容（Create 载荷）。字段与本地 Task 对齐的子集。
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskPayload {
    pub title: String,
    #[serde(default)]
    pub due_at: String,
    #[serde(default)]
    pub priority: i64,
    #[serde(default)]
    pub labels: Vec<String>,
}

/// 队列中的一条待写操作。
#[derive(Clone, Debug)]
struct WriteOp {
    kind: WriteKind,
    /// 本地任务 id：Create 成功后的映射回填键，也是同键去重的依据。
    local_id: String,
    /// 远端 id（非 Create 必填；入队时由调用方解析好——token 与表都在 Rust）。
    external_id: Option<String>,
    payload: TaskPayload,
    /// **入队时**生成的命令 uuid：sync 幂等凭据，重试复用（见文件头注）。
    uuid: String,
    attempts: u32,
    /// true = 因 Create 未完成而挂起的操作（同键 Create 成功后放行）。
    blocked: bool,
    /// 进入挂起状态的时刻（P1-07 的看护依据，见 `BLOCKED_TTL`）。
    ///
    /// `Some` 的语义严格是「自该时刻起一直 blocked」：放行即清空，由未挂起转
    /// 挂起时重置。曾出现过「入队后 Create 已死、二次反查为空」的孤儿挂起项，
    /// 没有任何写点会再碰它——唯一的兜底就是这里的超时判定。
    blocked_since: Option<Instant>,
}

/// 前端投来的入队请求（`todoist_queue_write` 的入参）。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueRequest {
    pub op: WriteOpReq,
}

/// 前端可投递的操作载荷。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteOpReq {
    pub kind: WriteKind,
    pub local_id: String,
    /// 非 Create 时必填的外部 id；缺省时本模块按 local_id 反查映射表。
    #[serde(default)]
    pub external_id: Option<String>,
    #[serde(default)]
    pub payload: TaskPayload,
}

/// 队列状态（`todoist_write_status` IPC，供设置页状态行）。
#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteStatus {
    /// 当前积压条数。
    pub pending: usize,
    /// 最近一次成功写回的时刻（epoch ms；0 = 从未）。
    pub last_write_at: u64,
    /// 最近一次写错误（空 = 正常）。
    pub last_error: String,
    /// 累计成功条数（进程内）。
    pub written_total: u64,
    /// 累计丢弃条数（重试超限 / 参数错误 / 队列溢出）。
    pub dropped_total: u64,
    /// 累计因无映射而跳过的条数（镜像行以外的本地行不该推）。
    pub skipped_total: u64,
    /// 配额闸门关闭的截止时刻（epoch ms；0 = 未限流）。
    pub rate_limited_until: u64,
    /// 写线程是否存活。
    pub running: bool,
}

/* ─────────────────────── 实例化：时间源 / outbox / 闸门 ───────────────────────
队列状态此前散在 8 个进程级 `OnceLock` cell 里（queue / status / outbox_app /
inflight_batch / persist_lock / inflight_creates / rate_gate / pause_gate），
状态机只能经自由函数借 cell 访问。字段之间的不变量（出队与记在途原子、挂起项
计时起点与队列位置共同决定它是否孤儿、待发包数必须等于队列长度）全靠「锁序
约定」的人工注释维持——没有任何编译器保护；29 个用例还得靠 `test_lock()` 串行
才能不互相踩，时间也只能从 `Instant::now()` 硬读，于是「30s 后过期」这类路径
要么真等、要么绕过实现改内部字段。

现在这些读数都从构造参数进来：时间源是 [`Clock`]，持久化出口是 [`Outbox`]。
唯一保留的进程级资源是配额闸门（[`global_gate`]）——它跨模块（`todoist.rs`
轮询侧与写侧共用一个 token 的配额），拆成实例反而会破坏「单点闸门」的语义。 */

/// 时间源（注入）。
///
/// 队列里每个判断都是「现在 vs 某个时刻」：闸门期限、挂起项 TTL、退避、状态行
/// 的墙钟毫秒。收进 trait 是为了让用例用一台手动推进的假钟覆盖这些路径，测到的
/// 是行为而不是构造技巧。
pub trait Clock: Send + Sync {
    /// 单调钟：只前进不回拨，闸门期限与 TTL 的唯一判据（P3-05）。
    fn now(&self) -> Instant;
    /// 墙钟 epoch 毫秒：只给 UI 展示用（前端与 `Date.now()` 比较），不参与判定
    /// ——系统时间回拨时它会跳，拿它判期限就会永久停摆。
    fn wall_ms(&self) -> u64;
}

/// 生产时间源。
pub struct SystemClock;

impl Clock for SystemClock {
    fn now(&self) -> Instant {
        Instant::now()
    }

    fn wall_ms(&self) -> u64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0)
    }
}

/// 持久化出口（P1-03 的 outbox）。
///
/// 注入而非内联 DB 调用：「快照在什么时候写」是队列语义（每次结构变更写穿），
/// 「写到哪」是可替换的——生产写 `todoist_outbox` 表，用例换成记录型实现就能
/// 在不碰 SQLite 的前提下断言写穿次数与内容。
pub trait Outbox: Send + Sync {
    fn persist(&self, rows: Vec<crate::todoist_outbox::OutboxRow>) -> Result<(), String>;
}

/// 启动时安装的 AppHandle（生产 outbox 的落库入口）。
///
/// 保留为进程级资源而不是实例字段：它由 setup 装配一次、此后只读，而队列实例
/// 可能在 setup 之前就被 IPC/读侧触达创建。让 [`DbOutbox`] 在读的时候取它，
/// 同时满足「依赖注入」与「装配顺序无关」。
fn outbox_app() -> &'static OnceLock<tauri::AppHandle> {
    static S: OnceLock<tauri::AppHandle> = OnceLock::new();
    &S
}

/// 生产 outbox 后端：整份快照写穿到 `todoist_outbox` 表。
struct DbOutbox;

impl Outbox for DbOutbox {
    fn persist(&self, rows: Vec<crate::todoist_outbox::OutboxRow>) -> Result<(), String> {
        // 未安装 AppHandle = 纯内存模式（单测、以及 setup 之前的调用）。
        let Some(app) = outbox_app().get() else {
            return Ok(());
        };
        let Some(state) = app.try_state::<crate::AppState>() else {
            return Ok(());
        };
        let mut conn = crate::db::lock_db(&state.db).map_err(|e| e.to_string())?;
        crate::todoist_outbox::replace_all(&mut conn, &rows).map_err(|e| e.to_string())
    }
}

/// 共享配额闸门。Todoist 的 1000 次/15 分钟是**同一 token 共享**的（规格
/// §4.3）：读侧轮询与写侧写回必须看同一个截止时刻，各退各的等于两边轮流撞
/// 429。故它是跨模块资源——进程内只有一个 [`global_gate`]，由 `todoist.rs`
/// 轮询侧与写队列实例共用；用例各造一个，互不干扰。
///
/// 旧实现拆成 rate_gate / pause_gate 两个 cell，但两者**总是一起写同一个值**
/// （读侧只看前者、写侧只看后者）：合并成一个截止时刻不改变任何可观察行为。
pub struct RateGate {
    until: Mutex<Instant>,
}

impl RateGate {
    fn new(now: Instant) -> Self {
        Self {
            until: Mutex::new(now),
        }
    }

    /// 闸门关闭的判据（纯函数）：只比单调 `Instant`，不读墙钟，故系统时间
    /// 回拨不会把已过期的关闭判成「仍未到期」（P3-05）。
    fn closed_at(until: Instant, now: Instant) -> bool {
        until > now
    }

    fn deadline(&self) -> Instant {
        *self.until.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn close_until(&self, until: Instant) {
        *self.until.lock().unwrap_or_else(|p| p.into_inner()) = until;
    }

    /// 关闭中 = 距截止时刻还剩多少（`None` = 已解除）。
    fn remaining(&self, now: Instant) -> Option<Duration> {
        let remain = self.deadline().saturating_duration_since(now);
        (remain > Duration::ZERO).then_some(remain)
    }

    fn is_closed(&self, now: Instant) -> bool {
        Self::closed_at(self.deadline(), now)
    }
}

/// 进程内唯一的配额闸门（读侧轮询与写侧写回共用，见 [`RateGate`]）。
fn global_gate() -> Arc<RateGate> {
    static G: OnceLock<Arc<RateGate>> = OnceLock::new();
    G.get_or_init(|| Arc::new(RateGate::new(Instant::now())))
        .clone()
}

/// 实例内部状态。**一把锁**装下队列、在途批次、在途 Create 与计数。
///
/// 每条结构变更都要同时改其中至少两项（出队即记在途、溢出即记账并可能连带清走
/// 挂起项、放行即补 external_id），拆成旧实现那样的多把锁只会换来那份
/// 「queue → status / queue → inflight 单向」的人工锁序约定。合成一把后这些
/// 不变量由类型保证；代价是临界区内不能再取第二把锁——DB I/O（[`Outbox`]）与
/// 闸门（叶子锁）都刻意留在锁外。
#[derive(Default)]
struct State {
    queue: VecDeque<WriteOp>,
    /// 本轮已取出、结果未知的 op。与 `queue` 同锁，才能保证「出队 + 记在途」
    /// 是原子的：崩溃点若把「已取出但没发出去」的这批当成已完成，用户刚勾的
    /// 项就静默消失了。恢复时按 pending 重发同一个 uuid。
    inflight: Vec<WriteOp>,
    /// 已被取出、映射尚未回填的 Create 的 local_id（RD-02 的窗口覆盖）。
    inflight_creates: HashSet<String>,
    status: WriteStatus,
}

/// Todoist 写队列实例。
///
/// 深模块：状态全私有，对外只有四个动作——`enqueue`（入队）/ `take_batch`
/// （取一批）/ `requeue`（失败重排）/ `status`（状态快照），外加由状态机自身
/// 触发的 `release_blocked`。生产只有一个实例（写线程持有，IPC 经 [`shared`]
/// 取到同一个 Arc）；用例各自实例化，故不再需要全局串行锁。
pub struct TodoistQueue {
    state: Mutex<State>,
    /// 队列空 / 闸门关时的挂起信号。与 `state` 同一把锁，故不存在「刚判断完
    /// 为空、通知就发了」的丢唤醒竞态。
    wake: Condvar,
    /// 串行化「取快照 + 写库」。**不并在 `state` 里**：队列锁内不做 DB I/O，
    /// 否则一次慢写库会把所有 IPC 入队一起堵住；而少了这把锁，A 取旧快照、
    /// B 取新快照、B 先写、A 后写会把库回退到旧队列。
    persist_lock: Mutex<()>,
    clock: Arc<dyn Clock>,
    outbox: Arc<dyn Outbox>,
    gate: Arc<RateGate>,
}

impl TodoistQueue {
    /// 依赖显式注入——用例造独立实例的唯一入口。
    fn new(clock: Arc<dyn Clock>, outbox: Arc<dyn Outbox>, gate: Arc<RateGate>) -> Self {
        Self {
            state: Mutex::new(State::default()),
            wake: Condvar::new(),
            persist_lock: Mutex::new(()),
            clock,
            outbox,
            gate,
        }
    }

    /// 生产实例：真实时间 + 落库 outbox + 进程共享闸门。
    fn production() -> Self {
        Self::new(Arc::new(SystemClock), Arc::new(DbOutbox), global_gate())
    }

    /// 取内部状态。中毒即恢复原 guard：写入都是「整段结构改动 + 计数」，没有
    /// 半更新的中间态，继续用比让写队列永久停摆好。
    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// 注入的「现在」（单调钟）。
    fn now(&self) -> Instant {
        self.clock.now()
    }
}

/// 进程内唯一的写队列（生产组合根）：写线程与 IPC 命令都指向它。
///
/// 用例**不**走这里——它们各自 `TodoistQueue::new(...)`，所以旧实现那把
/// `test_lock()` 串行锁不再需要。
fn shared() -> &'static Arc<TodoistQueue> {
    static S: OnceLock<Arc<TodoistQueue>> = OnceLock::new();
    S.get_or_init(|| Arc::new(TodoistQueue::production()))
}

/// 一条 `WriteOp` → outbox 行。
fn to_outbox_row(op: &WriteOp, inflight: bool) -> crate::todoist_outbox::OutboxRow {
    crate::todoist_outbox::OutboxRow {
        uuid: op.uuid.clone(),
        local_id: op.local_id.clone(),
        kind: op.kind.as_key().to_string(),
        external_id: op.external_id.clone(),
        payload: serde_json::to_string(&op.payload).unwrap_or_else(|_| "{}".to_string()),
        attempts: op.attempts,
        blocked: op.blocked,
        inflight,
    }
}

// ── 持久化（P1-03）──

impl TodoistQueue {
    /// 把「当前内存队列 + 在途批次」整份写穿到 outbox。
    ///
    /// 失败只留痕并置 `last_error`：内存队列才是当下的工作副本，一次落库失败
    /// 不应该让用户的操作失败（下一次变更会再试；进程若在此刻崩溃，最坏退回
    /// 「本轮改动没持久化」的旧行为）。
    ///
    /// 锁序：`persist_lock` → `state`（只取快照）→ outbox。收尾顺序保证最后落库
    /// 的一定是最新快照。
    fn persist(&self) {
        let _serial = self.persist_lock.lock().unwrap_or_else(|p| p.into_inner());
        // 快照：队列锁内只做 clone，不做 I/O。
        let (rows, total) = {
            let s = self.lock();
            let mut rows: Vec<crate::todoist_outbox::OutboxRow> =
                s.queue.iter().map(|o| to_outbox_row(o, false)).collect();
            rows.extend(s.inflight.iter().map(|o| to_outbox_row(o, true)));
            (rows, s.queue.len())
        };
        match self.outbox.persist(rows) {
            Ok(()) => log::trace!("todoist: outbox 已持久化（队列 {total} 条）"),
            Err(e) => {
                log::warn!("todoist: outbox 持久化失败（队列 {total} 条）：{e}");
                self.set_last_error(format!("写队列持久化失败：{e}"));
            }
        }
    }
}

/// 只读映射表的本地行 → 远端 id（P1-03 启动恢复用）。
///
/// 与 [`resolve_external_id`] 的区别：**不**消费「最近删除」备忘。恢复阶段
/// 的问题是「这个 Create 上次到底成功了吗」，拿删除备忘去回答会把一条残留
/// 的删除记录误当成「已建成功」，进而把挂起项放行成一条必然失败的 update。
fn lookup_mapping(app: &tauri::AppHandle, local_id: &str) -> Option<String> {
    if let Some(rest) = local_id.strip_prefix("todoist:") {
        if !rest.is_empty() {
            return Some(rest.to_string());
        }
    }
    let state = app.try_state::<crate::AppState>()?;
    let conn = state.read_db.acquire().ok()?;
    conn.query_row(
        "SELECT external_id FROM task_external_refs WHERE local_id = ?1",
        rusqlite::params![local_id],
        |r| r.get::<_, String>(0),
    )
    .ok()
}

// ── 启动恢复（P1-03）──

impl TodoistQueue {
    /// 把 outbox 读回内存队列。
    ///
    /// 语义见 `todoist_outbox::restore_plan`：已映射的 Create 视为成功、无映射的
    /// Create 重发同一 uuid、孤儿挂起项丢弃计数。
    fn restore_from_outbox(&self, app: &tauri::AppHandle) {
        let Some(state) = app.try_state::<crate::AppState>() else {
            return;
        };
        let rows = {
            let Ok(conn) = crate::db::lock_db(&state.db) else {
                log::warn!("todoist: 启动恢复读不到 outbox（库锁定失败），本轮按空队列启动");
                return;
            };
            match crate::todoist_outbox::load(&conn) {
                Ok(rows) => rows,
                Err(e) => {
                    log::warn!("todoist: 读取 outbox 失败：{e}");
                    return;
                }
            }
        };
        if rows.is_empty() {
            return;
        }
        let check_total = rows.len();
        let plan =
            crate::todoist_outbox::restore_plan(rows, |local_id| lookup_mapping(app, local_id));
        let restored: VecDeque<WriteOp> = plan
            .rows
            .into_iter()
            .filter_map(|r| {
                let kind = WriteKind::from_key(&r.kind).or_else(|| {
                    log::warn!(
                        "todoist: outbox 含未知操作类型 {:?}（local_id={}），已丢弃",
                        r.kind,
                        r.local_id
                    );
                    None
                })?;
                let payload: TaskPayload = serde_json::from_str(&r.payload).unwrap_or_else(|e| {
                    log::warn!(
                        "todoist: outbox 载荷解析失败（local_id={}）：{e}，按空载荷发送",
                        r.local_id
                    );
                    TaskPayload::default()
                });
                Some(WriteOp {
                    kind,
                    local_id: r.local_id,
                    external_id: r.external_id,
                    payload,
                    uuid: r.uuid,
                    attempts: r.attempts,
                    blocked: r.blocked,
                    // 跨重启无法复原单调时钟：给一个「此刻起算」的起点，让孤儿
                    // TTL 从启动时刻重新计时（否则重启即判孤儿，把还在等映射的
                    // 项误杀）。
                    blocked_since: r.blocked.then(|| self.clock.now()),
                })
            })
            .collect();
        let dropped = plan.dropped_blocked + plan.dropped_duplicate;
        let pending = {
            let mut s = self.lock();
            // 与调用顺序无关地重建：启动时队列必空，这里 clear 只是幂等保险。
            s.queue.clear();
            s.queue.extend(restored);
            s.queue.len()
        };
        if dropped > 0 {
            self.note_dropped(
                dropped as u64,
                format!("启动恢复丢弃 {dropped} 条无法继续的写操作"),
            );
        }
        log::info!(
            "todoist: 从 outbox 恢复写队列 {check_total} 行 → 待发送 {pending} 条（放行 {} / 丢弃 {dropped}）",
            plan.released.len()
        );
        // 规范化落库：已映射的 Create / 孤儿在这一步被真正清掉。
        self.persist();
    }
}

/// 队列内是否还有该键的 Create（调用方**已持队列锁**，见 `take_batch`）。
fn queued_has_create(q: &VecDeque<WriteOp>, local_id: &str) -> bool {
    q.iter()
        .any(|o| o.local_id == local_id && o.kind == WriteKind::Create)
}

// ── 在途 Create / 闸门 / 计数：状态机维护内部状态的出入口 ──

impl TodoistQueue {
    /// 标记「该 local_id 的 Create 在途」。生产上该标记**只**由 `take_batch`
    /// 在出队临界区内写入（见那里的注释），这里给用例留一个人为制造该窗口的
    /// 入口——RD-02 的竞态（Create 已取出、映射未回填）正是靠它复现的。
    ///
    /// RD-02：写线程取批后 Create 已不在队列里，`enqueue` 的「队里有同键 Create」
    /// 判定看不到它；这段窗口内前端投来的 close/update 反查 `task_external_refs`
    /// 为空，旧实现在 IPC 边界直接 `skipped_total += 1` 丢弃——「新建 → 立刻勾掉
    /// /改名」必然丢写，随后 poll-wins 把远端未完成态 upsert 回来，用户看到勾选
    /// 被弹回且无任何提示。本集合覆盖该窗口：命中即入队并挂起（复用 `blocked`
    /// 保序语义），等 Create 的 `put_ref` 成功（或确认失败）后由 `release_blocked`
    /// 放行/清理。
    #[cfg(test)]
    fn mark_create_inflight(&self, local_id: &str) {
        self.lock().inflight_creates.insert(local_id.to_string());
    }

    /// 清除在途标记（Create 已成功 / 已放弃 / 已重排回队列）。
    fn clear_create_inflight(&self, local_id: &str) {
        self.lock().inflight_creates.remove(local_id);
    }

    /// 清空在途批次副本（本批已有结论：成功 / 丢弃 / 重排都已落定）。
    fn clear_inflight_batch(&self) {
        self.lock().inflight.clear();
    }

    /// 该 local_id 是否还有未兑现的 Create：在途**或**仍在队列里。
    fn has_pending_create(&self, local_id: &str) -> bool {
        let s = self.lock();
        s.inflight_creates.contains(local_id) || queued_has_create(&s.queue, local_id)
    }

    /// 闸门是否仍关闭（= 现在还不该发请求）。
    fn gate_remaining(&self) -> Option<Duration> {
        self.gate.remaining(self.clock.now())
    }

    /// 写侧暂停判据。与读侧看同一个截止时刻（见 [`RateGate`]）。
    fn paused(&self) -> bool {
        self.gate.is_closed(self.clock.now())
    }

    /// 记一次 429：关闭共享闸门（读写两侧一并暂停）。`retry_after` 缺省 60s。
    fn close_gate(&self, retry_after: Option<Duration>) {
        let wait = retry_after
            .unwrap_or(Duration::from_secs(60))
            .max(Duration::from_secs(5));
        self.gate.close_until(self.clock.now() + wait);
        log::warn!("todoist: 触发配额（429），读写两侧一并暂停 {wait:?}");
    }

    /// 解除闸门（重存 token / 用户真实改动设置时，与 401 闭锁同纪律地显式调用）。
    fn open_gate(&self) {
        self.gate.close_until(self.clock.now());
    }

    /// 状态快照（接口之一）：`pending` 取队列实时长度，`rate_limited_until` 由
    /// 单调闸门换算成墙钟毫秒（UI 与 `Date.now()` 比较，P3-05 换算只发生在这里），
    /// 其余是累计计数。
    fn status(&self) -> WriteStatus {
        let now = self.clock.now();
        let wall = self.clock.wall_ms();
        let until = self.gate.deadline();
        let (pending, mut out) = {
            let s = self.lock();
            (s.queue.len(), s.status.clone())
        };
        out.pending = pending;
        out.rate_limited_until = if RateGate::closed_at(until, now) {
            wall.saturating_add(until.saturating_duration_since(now).as_millis() as u64)
        } else {
            0
        };
        out
    }

    /// 记一次丢弃（含原因）。丢弃必须留痕：状态行是「数据为什么没上去」的唯一
    /// 用户可见出口。
    fn note_dropped(&self, count: u64, msg: impl Into<String>) {
        let mut s = self.lock();
        s.status.dropped_total += count;
        s.status.last_error = msg.into();
    }

    /// 只计丢弃条数、不写原因（原因由同批末尾的汇总统一写入，避免被逐条覆盖）。
    fn count_dropped(&self, count: u64) {
        self.lock().status.dropped_total += count;
    }

    /// 记一次「按闸门跳过」：正常配置态，不写 last_error——每次用户操作都弹一条
    /// 失败提示等于把正常配置报成故障。
    fn note_skipped(&self, count: u64) {
        self.lock().status.skipped_total += count;
    }

    fn set_last_error(&self, msg: impl Into<String>) {
        self.lock().status.last_error = msg.into();
    }

    /// 记一次成功写回。P2-04：只清网络类错误——参数错误 / 映射冲突 / 丢弃原因
    /// 必须留在状态行，否则同批任意一条成功就把刚记录的静默失败抹掉了。
    fn note_written(&self) {
        let mut s = self.lock();
        s.status.written_total += 1;
        s.status.last_write_at = self.clock.wall_ms();
        if is_transient_error(&s.status.last_error) {
            s.status.last_error.clear();
        }
    }

    fn set_running(&self, running: bool) {
        self.lock().status.running = running;
    }

    #[cfg(test)]
    fn queued(&self) -> Vec<WriteOp> {
        self.lock().queue.iter().cloned().collect()
    }

    /// 用例读内部状态（生产不暴露：外部只看 `status`）。孤儿判定这类「必须看
    /// 在途集合 + 队列」的判据需要整个 `State`。
    #[cfg(test)]
    fn state_guard(&self) -> MutexGuard<'_, State> {
        self.lock()
    }

    #[cfg(test)]
    fn inflight(&self) -> Vec<WriteOp> {
        self.lock().inflight.clone()
    }

    #[cfg(test)]
    fn dropped_total(&self) -> u64 {
        self.lock().status.dropped_total
    }
}

/// 记一次 429：关闭进程共享闸门 + 写侧暂停（`todoist.rs` 轮询侧的唯一入口）。
pub fn note_rate_limited(retry_after: Option<Duration>) {
    shared().close_gate(retry_after);
}

/// 闸门是否仍然关闭（= 现在还不该发请求）。轮询侧发请求前查它。
pub fn rate_limited() -> Option<Duration> {
    shared().gate_remaining()
}

/// 解除闸门（重存 token / 用户真实改动设置时，与 401 闭锁同纪律地显式调用）。
pub fn clear_rate_limit() {
    shared().open_gate();
}

// ── 状态机：enqueue / take_batch / requeue 与其内部转移 ──

impl TodoistQueue {
    /// 入队（对外接口之一）。返回前完成同键合并 / 溢出淘汰 / 挂起标记 / 写穿。
    ///
    /// 锁序（第十一轮审查 Q-10 的教训）：临界区**只碰 `state` 一把锁**。旧实现
    /// 要维护「queue → status 单向」的人工约定——状态闭包里一旦有人「顺手加个
    /// 队列计数」就是死锁，而写线程是后台线程：死锁后 Todoist 写回静默停止，
    /// 进程不崩、无看门狗、用户毫无察觉。现在计数与队列同锁，这类嵌套在类型层面
    /// 就不存在了；淘汰事件的记账仍留在出锁之后，为的是把日志与写穿留在临界区外。
    fn enqueue(&self, mut op: WriteOp) {
        // P1-01：挂起就一定有起始时刻——TTL 自愈只看时间戳。此前唯一的两个写点都
        // 要求「入队时恰好查到同键 Create」，而真实竞态（Create 已被写线程取走、
        // `release_blocked(None)` 也已经跑完）构造时就给 `None`，于是
        // `blocked_is_orphan` 恒返回 false，队首永久 blocked、整条队列停摆。
        // 收口在这里：任何路径入队的挂起项都补上计时起点。
        if op.blocked && op.blocked_since.is_none() {
            op.blocked_since = Some(self.clock.now());
        }
        // 淘汰记账：临界区内只做结构改动并**记下待上报的文案**，释放锁后再记账。
        let mut dropped_note: Option<&'static str> = None;
        // 随「被淘汰的 Create」一起出队的同键挂起项条数（RD-02 清理，见下）。
        let mut orphaned_blocked: u64 = 0;
        {
            let mut s = self.lock();
            // 同键去重：与队尾同 local_id 的 droppable 操作合并（连续勾选/取消只推最后
            // 一条——中间态在远端没有独立价值）。跳过 blocked 的 op：那条还等着它的
            // Create 成功，合并掉会让后者的状态跟着一起跳变。
            //
            // P3-02：合并前置于淘汰——离线堆积到容量上限是可及场景，同键重复勾选
            // 本可原位替换（长度不变），旧实现却先丢掉一条无关 droppable，白丢一次
            // 真实操作。先合并即直接返回，队列长度不会超出上限，无需再淘汰。
            let merge_at = if op.kind.droppable() {
                s.queue
                    .iter()
                    .rposition(|o| o.local_id == op.local_id && o.kind.droppable() && !o.blocked)
            } else {
                None
            };
            match merge_at {
                Some(pos) => s.queue[pos] = op,
                None => {
                    if s.queue.len() >= QUEUE_CAP {
                        // 优先丢最旧的 droppable 操作；全是非 droppable 时丢队首
                        // ——宁可丢一条也不能让写侧无限膨胀（配额是硬约束）。
                        if let Some(pos) = s.queue.iter().position(|o| o.kind.droppable()) {
                            s.queue.remove(pos);
                            dropped_note = Some("写队列已满，丢弃一条勾选类操作");
                            log::warn!("todoist: 写队列满（{QUEUE_CAP}），丢弃一条低价值操作");
                        } else {
                            // RD-02：被淘汰的若是个带着挂起项的 Create，那些挂起项再也
                            // 等不到映射回填——留在队首就是永久 blocked（写队列从此不再
                            // 前进），故就地一并出队并计数。这是「Create 最终没成功」的
                            // 一条确定路径（另一条是重试超限，见 `requeue`）。
                            if let Some(front) = s.queue.pop_front() {
                                if front.kind == WriteKind::Create {
                                    let key = front.local_id;
                                    let before = s.queue.len();
                                    s.queue.retain(|o| !(o.local_id == key && o.blocked));
                                    orphaned_blocked = (before - s.queue.len()) as u64;
                                }
                            }
                            dropped_note = Some("写队列已满，丢弃队首操作");
                            log::warn!("todoist: 写队列满（{QUEUE_CAP}），丢弃队首操作");
                        }
                    }
                    // Create 入队时把队列里同 local_id 的后续操作挂起（它们必须等映射
                    // 回填）。
                    if op.kind == WriteKind::Create {
                        let now = self.clock.now();
                        for o in s.queue.iter_mut() {
                            if o.local_id == op.local_id && !o.blocked {
                                o.blocked = true;
                                o.blocked_since = Some(now);
                            }
                        }
                    }
                    // 反向：若队里已有一个**未成功**的同键 Create，本条也必须挂起。否则
                    // Update 会抢在 Create 之前发出——远端此刻还没有这个任务，
                    // item_update 必然失败，而单条失败按「参数错误不重试」处置，用户
                    // 刚建的待办就永远推不上去了。
                    if op.kind != WriteKind::Create && queued_has_create(&s.queue, &op.local_id) {
                        op.blocked = true;
                        op.blocked_since = Some(self.clock.now());
                    }
                    // RD-02 保序不变量：Create 必须排在**同键挂起项之前**。网络失败重排
                    // 时 Create 会被 enqueue 回队列，若照旧排到队尾就会落到挂起项后面
                    // ——take_batch 遇 blocked 即停，Create 永远取不出来，挂起项把它堵
                    // 死，整个写队列从此不再前进（旧实现在「Create 失败重排 + 同键阻塞」
                    // 下正是永久卡死）。故前插到第一个同键挂起项的位置。
                    let insert_at = if op.kind == WriteKind::Create {
                        s.queue
                            .iter()
                            .position(|o| o.local_id == op.local_id && o.blocked)
                    } else {
                        None
                    };
                    match insert_at {
                        Some(pos) => s.queue.insert(pos, op),
                        None => s.queue.push_back(op),
                    }
                }
            }
        }
        if let Some(msg) = dropped_note {
            self.note_dropped(1 + orphaned_blocked, msg);
        }
        // P1-03：写穿到 outbox。放在状态记账之后，保证「队列 + 计数」对库的两次
        // 写入顺序与内存一致（outbox 只存队列，计数不落库，顺序不影响正确性）。
        self.persist();
        self.wake.notify_one();
    }

    /// 队首挂起项是否是**孤儿**（P1-07 的自愈判据）。
    ///
    /// 孤儿 = 已挂起超过 `BLOCKED_TTL` **且**没有同键未兑现的 Create（在途或仍在
    /// 队列）。正常挂起项的 Create 迟早会兑现（成功 → `release_blocked(Some)`；
    /// 失败/超限 → `release_blocked(None)` 就地清理），故 TTL 只会落在「两侧都没
    /// 看见它」的竞态残余上：
    ///
    /// `plan_write` 判 `has_pending_create` 与 `enqueue(blocked)` 之间，写线程可能
    /// 已因 Create 失败跑完 `release_blocked(local_id, None)`——那次扫描看不到尚未
    /// 入队的这条 op，之后也不会再有第二次放行。它就成了永久 blocked 的队首，
    /// 而 `take_batch` 遇队首 blocked 即 break（保序），整条写队列从此停摆。
    ///
    /// 是 [`State`] 的纯函数，判定所需的「现在」由调用方传入：用例推进假钟就能
    /// 覆盖 TTL 边界，既不必真等 30s，也不必绕过实现去改内部字段。
    fn blocked_is_orphan(s: &State, op: &WriteOp, now: Instant) -> bool {
        // P1-01：缺时间戳不再「一律放行」——那正是自愈的盲区，而它恰恰是真实竞态
        // 的形态（构造时给 None，之后再没人碰过它）。`enqueue` 入口已统一补戳，
        // 落到 None 只剩「旧形态 / 异常构造」，故按「已超出保守窗口」处理；但同键
        // 仍有未兑现 Create（在队或在途）时照旧保留，不误杀刚入队的挂起项。
        let aged_out = op
            .blocked_since
            .map(|since| now.saturating_duration_since(since) >= BLOCKED_TTL)
            .unwrap_or(true);
        if !aged_out {
            return false;
        }
        !s.inflight_creates.contains(&op.local_id) && !queued_has_create(&s.queue, &op.local_id)
    }

    /// 超时孤儿挂起项的丢弃记账（队列锁已释放后调用）。
    fn note_orphans_dropped(&self, count: u64) {
        if count == 0 {
            return;
        }
        log::warn!(
            "todoist: {count} 条挂起超过 {BLOCKED_TTL:?} 且无同键未兑现 Create 的操作已丢弃（队首恢复）"
        );
        self.note_dropped(
            count,
            format!("{count} 条等待新建映射的操作超时未兑现，已丢弃（写队列恢复）"),
        );
    }

    /// 阻塞取一批（对外接口之一）：闸门关闭或队首挂起时挂起等待，闸门开了自动
    /// 放行。
    fn take_batch(&self) -> Vec<WriteOp> {
        let mut s = self.lock();
        let mut orphans: u64 = 0;
        loop {
            if self.gate_remaining().is_some() || self.paused() {
                let (guard, _timeout) = self
                    .wake
                    .wait_timeout(s, IDLE_WAIT)
                    .unwrap_or_else(|p| p.into_inner());
                s = guard;
                continue;
            }
            // 取队首连续的可发送 op（遇 blocked 即停——保序，见规格 §3）。
            let mut batch: Vec<WriteOp> = Vec::new();
            while batch.len() < BATCH_LIMIT {
                let Some(front) = s.queue.front() else { break };
                if front.blocked {
                    // 队首挂起 = 其 Create 未确认成功。正常等 release_blocked（由
                    // run_batch 在 Create 成功/放弃时调用）；但若它已超时且同键再也
                    // 没有未兑现的 Create（孤儿），留下它就是永久停摆 → 就地丢弃，
                    // 并**继续**取后续可发送项（保序语义只对仍有效的 Create 保留）。
                    if Self::blocked_is_orphan(&s, front, self.clock.now()) {
                        let victim = s.queue.pop_front().expect("刚 front 过");
                        orphans += 1;
                        log::warn!(
                            "todoist: 丢弃孤儿挂起项（local_id={}，{:?}）",
                            victim.local_id,
                            victim.kind
                        );
                        continue;
                    }
                    break;
                }
                let op = s.queue.pop_front().expect("刚 front 过");
                if op.kind == WriteKind::Create {
                    // 与出队同一临界区标记在途：IPC 侧从这一刻起就知道映射
                    // 还在路上，不会把 close/update 当「无映射」丢掉（RD-02）。
                    s.inflight_creates.insert(op.local_id.clone());
                }
                batch.push(op);
            }
            if !batch.is_empty() {
                /* P1-03：出队即记为在途（与出队同一临界区）——崩溃点若把「已取出
                但没发出去」的这批当成已完成，用户刚勾的项就静默消失了。在途副本
                随快照落库，启动恢复按 pending 重发同一个 uuid。 */
                s.inflight = batch.clone();
                drop(s);
                self.note_orphans_dropped(orphans);
                self.persist();
                return batch;
            }
            if orphans > 0 {
                // 队列里只剩刚被清掉的孤儿（清完即空）：先把记账落地再重新等下一批，
                // 否则状态页要等到「下一批发出去」才看得到这次丢弃。
                drop(s);
                self.note_orphans_dropped(orphans);
                orphans = 0;
                s = self.lock();
                continue;
            }
            // 队首挂起且不是刚被解除的 → 可能队列只由挂起 op 组成。此时挂起等
            // Create 成功或被丢弃（两者都会解除挂起并 notify），不空转。
            // 等 1s 后重来：超时孤儿正是在这条路径上被下一轮判定清掉。
            let (guard, _timeout) = self
                .wake
                .wait_timeout(s, IDLE_WAIT)
                .unwrap_or_else(|p| p.into_inner());
            s = guard;
        }
    }

    /// 放行 / 清理指定 local_id 的挂起项。
    ///
    /// - `external_id = Some(ext)`：其 Create 已确认成功且映射已落库——把远端 id
    ///   补给这些 op（RD-02：它们在 IPC 边界入队时还拿不到 id）并解除挂起；
    /// - `None`：Create 已确认不可用（单条失败 / 映射冲突 / 重试超限）——这些 op
    ///   没有远端实体可推，**出队并计入 dropped_total**，绝不留在队列里永久
    ///   blocked（队首一直挂起 = 写线程空转，后续所有键都推不出去）。
    ///
    /// **不能**在取批时提前解除：Create 发出≠成功，提前放行的后续 op 会在 Create
    /// 重排到队尾后抢先发出，远端尚无该任务，item_update/item_close 必然失败。
    fn release_blocked(&self, local_id: &str, external_id: Option<&str>) {
        let mut released = 0usize;
        let mut abandoned = 0u64;
        {
            let mut s = self.lock();
            let mut kept: VecDeque<WriteOp> = VecDeque::with_capacity(s.queue.len());
            while let Some(mut o) = s.queue.pop_front() {
                if o.local_id != local_id || !o.blocked {
                    kept.push_back(o);
                    continue;
                }
                match external_id {
                    Some(ext) => {
                        o.external_id = Some(ext.to_string());
                        o.blocked = false;
                        o.blocked_since = None;
                        released += 1;
                        kept.push_back(o);
                    }
                    None => abandoned += 1,
                }
            }
            s.queue = kept;
        }
        if released > 0 {
            self.wake.notify_all();
        }
        // P1-03：放行/清理同样是结构变更（放行会补上 external_id、清理会删行）。
        if released > 0 || abandoned > 0 {
            self.persist();
        }
        if abandoned > 0 {
            self.note_dropped(
                abandoned,
                format!("{abandoned} 条等待新建映射的操作因新建未成功而丢弃"),
            );
        }
    }

    /// 重排失败的 op（退避后放回队列），或达到重试上限则丢弃计数（对外接口
    /// 之一：writer_loop 的发送失败路径与 panic 围栏共用它）。
    ///
    /// R5-01：`transient` 区分失败性质。
    /// - `true`（网络断开 / 429 / 5xx / 响应解析失败，判据见
    ///   [`is_transient_error`]）：属环境故障，重发同一 uuid 完全幂等，故**不消耗
    ///   重试预算、不丢弃**。旧实现一律 `attempts += 1`，离线约 5 轮就把用户刚
    ///   勾选/刚新建的条目判死；而前端 `todoist-push.ts` 是 fire-and-forget 无
    ///   补偿，随后 poll-wins 把远端旧态写回——用户看到「勾选自己弹回去」。
    /// - `false`（参数错误 / 权限 / 映射冲突等确定性失败）：重试无意义，仍计数，
    ///   `MAX_ATTEMPTS` 轮后丢弃并记账。
    fn requeue(&self, mut op: WriteOp, transient: bool) {
        if transient {
            self.enqueue(op);
            return;
        }
        op.attempts += 1;
        if op.attempts >= MAX_ATTEMPTS {
            log::warn!(
                "todoist: {:?} 重试超限，丢弃（local_id={}）",
                op.kind,
                op.local_id
            );
            // Create 被丢弃时，其后的同键 op 会永久挂起（等一个永远不来的映射
            // 回填）→ 队列堵死。RD-02：这些 op 没有远端实体可推，出队并计数
            //（旧实现只解除挂起，它们随后仍会以「无映射」失败，白绕一圈且期间
            // 堵着队首）。
            if op.kind == WriteKind::Create {
                self.release_blocked(&op.local_id, None);
            }
            self.note_dropped(
                1,
                format!("一条 {:?} 操作连续 {MAX_ATTEMPTS} 次失败，已丢弃", op.kind),
            );
            return;
        }
        self.enqueue(op);
    }
}

/// 外部 id 解析：入队时把「本地行 → Todoist id」定下来，之后各 op 不再查表。
/// 镜像行自带外部 id（`todoist:<id>`），推上行查 `task_external_refs`。
pub fn resolve_external_id(app: &tauri::AppHandle, local_id: &str) -> Option<String> {
    if let Some(rest) = local_id.strip_prefix("todoist:") {
        if !rest.is_empty() {
            return Some(rest.to_string());
        }
    }
    let state = app.try_state::<crate::AppState>()?;
    let conn = state.read_db.acquire().ok()?;
    let found = conn
        .query_row(
            "SELECT external_id FROM task_external_refs WHERE local_id = ?1",
            rusqlite::params![local_id],
            |r| r.get::<_, String>(0),
        )
        .ok();
    if found.is_some() {
        return found;
    }
    // RD-09：映射表在任务删除时就被清掉（防孤儿占用 external_id），而删除
    // 回传的外 id 正是在这里反查——前端是「先落库删除、再投 delete op」，
    // 若不兜底，远端删除会被静默跳过。删除路径把刚清掉的映射记进短期备忘，
    // 这里取出即消费（见 repositories::take_recent_deleted_ref）。
    crate::repositories::take_recent_deleted_ref(local_id)
}

/// 命令 args（sync API 的 `args` 对象）。
fn args_of(op: &WriteOp) -> serde_json::Value {
    let mut args = serde_json::Map::new();
    if op.kind == WriteKind::Create {
        args.insert("content".into(), serde_json::json!(op.payload.title));
        // 无截止 = 省略该字段（Create 不必显式 null，Todoist 默认无截止）。
        if !op.payload.due_at.trim().is_empty() {
            insert_due_arg(&mut args, &op.payload.due_at);
        }
        // 本地 0–3 → Todoist 1–4（镜像侧 map_priority 的逆映射）。
        args.insert(
            "priority".into(),
            serde_json::json!(map_priority_push(op.payload.priority)),
        );
        if !op.payload.labels.is_empty() {
            args.insert("labels".into(), serde_json::json!(op.payload.labels));
        }
        return serde_json::Value::Object(args);
    }
    if let Some(ext) = &op.external_id {
        args.insert("id".into(), serde_json::json!(ext));
    }
    if op.kind == WriteKind::Update {
        args.insert("content".into(), serde_json::json!(op.payload.title));
        // 截止语义（易错点）：Todoist 的 item_update **省略** due 字段 = 保留
        // 远端原值，故本地清空截止时必须显式传 null，否则「Vela 里删了日期、
        // Todoist 里还挂着」这类静默发散会一直存在。
        // all-day（无 'T'）走 due_date，带时刻走 due_datetime——写错字段名会被
        // 当作无操作静默丢弃。
        insert_due_arg(&mut args, &op.payload.due_at);
        args.insert(
            "priority".into(),
            serde_json::json!(map_priority_push(op.payload.priority)),
        );
    }
    serde_json::Value::Object(args)
}

/// 写入截止参数。空串 = 清空远端截止（显式 null）；`YYYY-MM-DD` = all-day
/// （`due_date`）；含时刻 = `due_datetime`（UTC ISO）。
fn insert_due_arg(args: &mut serde_json::Map<String, serde_json::Value>, due_at: &str) {
    let d = due_at.trim();
    if d.is_empty() {
        args.insert("due_datetime".into(), serde_json::Value::Null);
    } else if d.contains('T') {
        args.insert("due_datetime".into(), serde_json::json!(d));
    } else {
        args.insert("due_date".into(), serde_json::json!(d));
    }
}

/// 本地 0–3 → Todoist 1–4（与 todoist.rs 的 map_priority 严格互逆）。
fn map_priority_push(local: i64) -> i64 {
    match local {
        3 => 4,
        2 => 3,
        1 => 2,
        _ => 1,
    }
}

/// 写入正向映射。`Ok(true)` = 已登记；`Ok(false)` = 该 external_id 已被别的本地
/// 行占用（不覆盖——一个远端任务只该对应一个本地行）。
fn put_ref(app: &tauri::AppHandle, local_id: &str, external_id: &str) -> Result<bool, String> {
    let state = app.state::<crate::AppState>();
    let conn = crate::db::lock_db(&state.db).map_err(|e| e.to_string())?;
    let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    // 先查占用者：同一 external_id 已属别的本地行 → 拒绝（防重复推送）。
    let owner: Option<String> = conn
        .query_row(
            "SELECT local_id FROM task_external_refs WHERE source = 'todoist' AND external_id = ?1",
            rusqlite::params![external_id],
            |r| r.get(0),
        )
        .ok();
    if let Some(prev) = owner {
        if prev != local_id {
            return Ok(false);
        }
    }
    conn.execute(
        "INSERT OR REPLACE INTO task_external_refs (local_id, source, external_id, created_at)
         VALUES (?1, 'todoist', ?2, ?3)",
        rusqlite::params![local_id, external_id, now],
    )
    .map_err(|e| e.to_string())?;
    Ok(true)
}

/// 一批 op 的处置结果（写线程据此决定退避）。
///
/// 分成三档而非布尔，是因为「配置态挂起」（写回总闸关闭 / 未配 token）不是
/// 失败证据：把它计入连续失败会让退避一路涨到 300s，用户刚打开闸门或刚存好
/// token 后要等好几分钟才看到积压发出去。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum BatchOutcome {
    /// 整批已确定成功（含「按闸门整批跳过」）。
    Done,
    /// 有失败需要退避重试。
    Failed,
    /// 配置态挂起：本批已原样回队，稍后短等再试。
    Gated,
}

// ── 发送：一批评判与逐条处置 ──

impl TodoistQueue {
    /// 批量执行一批 op。返回值见 [`BatchOutcome`]（调用方无需重排）。
    fn run_batch(&self, app: &tauri::AppHandle, batch: &[WriteOp]) -> BatchOutcome {
        let outcome = self.send_batch(app, batch);
        // 在途标记的唯一清理点（RD-02）：本函数返回时，批次里的 Create 都不再
        // 「在途」——成功 = 映射已落库；失败/放弃 = 同键挂起项已放行或已清理；
        // 重排 = 回到队列（`enqueue` 会重新挂起同键 op）。分散在各分支清理容易
        // 漏路径，一个漏掉的 local_id 会让它的后续操作永久挂起，故收口在此。
        for op in batch {
            if op.kind == WriteKind::Create {
                self.clear_create_inflight(&op.local_id);
            }
        }
        outcome
    }
}

/// 单条命令失败的 `sync_status` 值 → 一行可读原因（P2-04）。
///
/// 成功值是字符串 `"ok"`，失败值是 `{error_code, error}`（error_code 在 v1 里
/// 是数字，旧版是字符串，两种都兜），实在不认识就把原值打出来。
fn sync_failure_reason(v: &serde_json::Value) -> String {
    let Some(obj) = v.as_object() else {
        return v.to_string();
    };
    let code = obj.get("error_code").map(|c| {
        c.as_str()
            .map(str::to_string)
            .unwrap_or_else(|| c.to_string())
    });
    let msg = obj.get("error").and_then(|m| m.as_str());
    match (code, msg) {
        (Some(c), Some(m)) => format!("{c}: {m}"),
        (Some(c), None) => c,
        (None, Some(m)) => m.to_string(),
        (None, None) => v.to_string(),
    }
}

/// `last_error` 是否属于「网络 / 瞬时」类——成功写回时唯一该被清空的一类，
/// 也是 [`TodoistQueue::requeue`] 是否消耗重试预算的判据。
///
/// P2-04：旧实现无条件清空，同批任意一条成功就会抹掉刚记录的单条失败原因
///（用户永远看不到「3 条已丢弃」到底为什么）。判据取 `todoist::post_sync`
/// 的错误文案前缀，不新增状态字段（last_error 是展示用字符串，不参与逻辑）。
///
/// P2-05：401（token 失效/撤销，文案见 `todoist::post_sync` 的 UNAUTHORIZED
/// 分支）归入瞬时类。此前它被当确定性失败 `attempts+1`，5 轮后整批丢弃
/// （Create 还连带 `release_blocked(None)` 丢同键挂起项）——而 token 失效
/// 与 op 本身的参数/权限无关，用户重存 token 后积压本应照常补发。归类为
/// transient 后：不消耗预算、不丢弃，走写侧既有退避（≤300s/轮）；读侧的
/// AUTH_FAILED 闭锁负责停轮询，写侧靠退避限频，不再空烧配额。
/// 400 / 参数权限类的永久失败语义不变（它们重试无意义，仍计数丢弃）。
fn is_transient_error(msg: &str) -> bool {
    let m = msg.trim();
    m.is_empty()
        || m.starts_with("网络请求失败")
        || m.starts_with("触发 Todoist 限流")
        || m.starts_with("响应读取失败")
        || m.starts_with("响应解析失败")
        || m.starts_with("Todoist 返回 HTTP 5")
        || m.starts_with("token 无效或已撤销")
}

/// R5-02 的纯函数部分：按**发送侧**闸门过滤一批 op。
///
/// 总闸关闭时调用方整批回队（不经过这里）；删除闸关闭时只把 Delete 剔出本批
/// 并计数——整批回队会连带压住队首后面的普通写，而 Delete 是可安全暂缓的
/// 破坏性动作。返回 (可发送的 op, 被跳过的 Delete 条数)。
fn filter_by_gates(batch: &[WriteOp], delete_allowed: bool) -> (Vec<WriteOp>, u64) {
    let mut sendable: Vec<WriteOp> = Vec::with_capacity(batch.len());
    let mut skipped_delete: u64 = 0;
    for op in batch {
        if op.kind == WriteKind::Delete && !delete_allowed {
            skipped_delete += 1;
            continue;
        }
        sendable.push(op.clone());
    }
    (sendable, skipped_delete)
}

// ── 发送本体 ──

impl TodoistQueue {
    /// 发送 + 逐条判成败（`run_batch` 的本体）。
    fn send_batch(&self, app: &tauri::AppHandle, batch: &[WriteOp]) -> BatchOutcome {
        use crate::todoist as td;
        // R5-02：**发送前**复核闸门。入队侧（`todoist_queue_write`）已按设置镜像
        // 复核过一次，但闸门变更既不清队列也不暂停写线程——积压期间用户把闸门
        // 关掉，旧实现仍然只读 token 就发，两个承诺（总闸 / 删除闸）在「有积压」
        // 这一唯一需要它们的场景下是空的。
        let (push_enabled, delete_allowed) = read_push_gates(app);
        if !push_enabled {
            log::debug!("todoist: 发送前复核发现写回总闸已关闭，整批回队（不消耗重试次数）");
            // 与「未配 token」同一处置：配置态而非瞬时故障，回队且不动 attempts；
            // Create 回队会自动前插到同键挂起项之前（见 enqueue）。
            for op in batch {
                self.enqueue(op.clone());
            }
            return BatchOutcome::Gated;
        }
        let (sendable, skipped_delete) = filter_by_gates(batch, delete_allowed);
        if skipped_delete > 0 {
            log::debug!("todoist: 删除闸未开启，跳过 {skipped_delete} 条 Delete 写回（不外发）");
            // 与入队侧同口径：静默跳过 + 计数，不写 last_error（这是正常配置态）。
            self.note_skipped(skipped_delete);
        }
        if sendable.is_empty() {
            // 整批都被删除闸跳过：本轮无失败，不必退避。
            return BatchOutcome::Done;
        }
        let batch: &[WriteOp] = &sendable;
        let Some(token) = td::read_token_public(app) else {
            self.set_last_error("未配置 API token，写队列暂停");
            // 旧实现这里直接 return，整批 op 凭空消失：用户刚新建/刚勾选的条目
            // 静默丢掉，而等它们的同键挂起项因为 Create 永远不会兑现，会永久
            // blocked 堵住队首（RD-02 的清理承诺必须覆盖这条路径）。
            // 现原样回队，且**不消耗重试次数**——「没配 token」是配置状态而非瞬时
            // 网络错误，不该在 5 轮退避后把用户数据判死。Create 回队会自动前插到
            // 同键挂起项之前（见 enqueue），token 配好后按序补发。
            for op in batch {
                self.enqueue(op.clone());
            }
            return BatchOutcome::Gated;
        };
        // 组装 commands（form-urlencoded 的 commands 字段是 JSON 数组串）。
        let mut cmds: Vec<serde_json::Value> = Vec::new();
        let mut temp_of: Vec<(String, String)> = Vec::new(); // (temp_id, local_id)
        for op in batch {
            let mut cmd = serde_json::Map::new();
            cmd.insert("type".into(), serde_json::json!(op.kind.as_command()));
            // uuid 在入队时生成，此处只是把它带上（重试复用同一 uuid = sync 幂等）。
            cmd.insert("uuid".into(), serde_json::json!(op.uuid));
            if op.kind == WriteKind::Create {
                let temp = format!("vela-{}", op.uuid);
                cmd.insert("temp_id".into(), serde_json::json!(temp));
                temp_of.push((temp, op.local_id.clone()));
            }
            cmd.insert("args".into(), args_of(op));
            cmds.push(serde_json::Value::Object(cmd));
        }
        let commands = serde_json::to_string(&cmds).unwrap_or_else(|_| "[]".to_string());
        let result = td::sync_commands(&token, &commands);
        match result {
            Ok(resp) => {
                let statuses = resp.sync_status; // HashMap<uuid, "ok" | {error_code,error}>
                let temps = resp.temp_id_mapping;
                let mut all_ok = true;
                // P2-04：失败值本是 `{error_code, error}`（见 todoist.rs 的
                // `SyncCommandsResponse` 注释，特意用 Value 保留），旧实现只计数，
                // 用户看到「已丢弃 N」却永远不知道是权限、project 不存在还是参数错误。
                // 这里取前 3 条原因汇总进 last_error。
                let mut failures: Vec<String> = Vec::new();
                let mut failed_total: u64 = 0;
                for op in batch {
                    let ok = statuses.get(&op.uuid).is_some_and(|s| s == "ok");
                    if !ok {
                        // 单条命令失败不重试（参数/权限类错误重试无意义），直接丢弃计数。
                        self.count_dropped(1);
                        all_ok = false;
                        failed_total += 1;
                        if failures.len() < 3 {
                            let reason = statuses
                                .get(&op.uuid)
                                .map(sync_failure_reason)
                                .unwrap_or_else(|| "未返回该命令的 sync_status".to_string());
                            failures.push(format!("{:?}: {reason}", op.kind));
                        }
                        // Create 被放弃 → 其后同键 op 不再有远端实体，出队计数
                        //（否则队列会被永久挂死，RD-02）。
                        if op.kind == WriteKind::Create {
                            self.release_blocked(&op.local_id, None);
                        }
                        continue;
                    }
                    if op.kind == WriteKind::Create {
                        // 映射回填是 Create 成功判定的一部分：回填失败则整条重试
                        // （同 uuid 幂等，不会重复建任务）。见规格 §4.2。
                        let Some((_, local_id)) = temp_of
                            .iter()
                            .find(|(t, _)| *t == format!("vela-{}", op.uuid))
                        else {
                            continue;
                        };
                        let Some(ext) = temps.get(&format!("vela-{}", op.uuid)) else {
                            self.note_dropped(1, "Todoist 未返回 temp_id 映射");
                            self.release_blocked(&op.local_id, None);
                            all_ok = false;
                            continue;
                        };
                        match put_ref(app, local_id, ext) {
                            Ok(true) => {
                                // Create 确认成功 → 放行其后同键 op 并补上远端 id
                                // （RD-02：它们在 IPC 边界入队时映射还不存在）。
                                self.release_blocked(local_id, Some(ext));
                            }
                            Ok(false) => {
                                self.note_dropped(
                                    1,
                                    format!("远端任务 {ext} 已属其他本地行，未重复映射"),
                                );
                                // 映射不会存在 → 后续 op 无从推送，出队计数，而不是
                                // 堵住整个队列。
                                self.release_blocked(local_id, None);
                            }
                            Err(e) => {
                                let msg = format!("映射回填失败: {e}");
                                // 本地 DB 写入失败：不在瞬时名单内（非网络/429/解析），
                                // 仍按确定性失败计数，避免磁盘异常时无限重试。
                                let transient = is_transient_error(&msg);
                                self.set_last_error(msg);
                                self.requeue(op.clone(), transient);
                                all_ok = false;
                                continue;
                            }
                        }
                    }
                    self.note_written();
                }
                if failed_total > 0 {
                    self.set_last_error(format!(
                        "{failed_total} 条写回失败（参数/权限类，不重试）：{}",
                        failures.join("；")
                    ));
                }
                if all_ok {
                    BatchOutcome::Done
                } else {
                    BatchOutcome::Failed
                }
            }
            Err(e) => {
                if e.contains("429") {
                    self.close_gate(None);
                }
                self.set_last_error(e.clone());
                // R5-01：网络/429/5xx/响应解析失败不消耗重试预算（同一 uuid 幂等），
                // 只有确定性失败才计入 attempts 并最终丢弃。
                let transient = is_transient_error(&e);
                for op in batch {
                    self.requeue(op.clone(), transient);
                }
                BatchOutcome::Failed
            }
        }
    }
}

/// 写线程主循环。它是 [`TodoistQueue`] 实例的唯一持有者：状态机只能从这里被
/// 驱动，而本模块其余入口（IPC、读侧闸门）拿到的是同一个 Arc。
fn writer_loop(app: tauri::AppHandle, queue: Arc<TodoistQueue>) {
    log::info!("todoist: 写回线程已启动（默认无内容，队列驱动）");
    queue.set_running(true);
    // R5-01：连续失败计数。旧实现恒调 `backoff_duration(1)`，而该函数
    // `for _ in 1..streak.min(6)` 在 streak=1 时循环体为空 → 恒定 30s，
    // 注释承诺的「30s 起翻倍、300s 封顶」从未生效（断网时每 30s 空转一次）。
    let mut failure_streak: u32 = 0;
    loop {
        let batch = queue.take_batch();
        // P3-06：线程围栏——单批 panic 不得让写线程死掉（线程死后 `running`
        // 仍是 true，队列只进不出，用户后续勾选/改名全落本地）。panic 按一次
        // 失败处理：同批 op 已出队，退回重排并退避，下一轮照常消费。
        // panic 不属网络瞬时故障，故按非 transient 计数（与旧行为一致）。
        let outcome = {
            let q = Arc::clone(&queue);
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| q.run_batch(&app, &batch)))
                .unwrap_or_else(|_| {
                    queue.set_last_error("内部错误（写回 panic），已隔离并退避");
                    for op in &batch {
                        queue.requeue(op.clone(), false);
                    }
                    BatchOutcome::Failed
                })
        };
        /* P1-03：本批已有结论（成功 / 丢弃 / 重排都已在 run_batch 内落定）——
        清空在途副本并写穿，库中只剩「真正还欠着的」op。崩溃点落在这行之前
        最坏是重发同一 uuid（幂等），不会丢也不会重复建任务。 */
        queue.clear_inflight_batch();
        queue.persist();
        match outcome {
            BatchOutcome::Done => {
                failure_streak = 0;
            }
            BatchOutcome::Gated => {
                // 写回总闸关闭 / 未配 token：不是失败证据，清零连续失败并按
                // 空闲粒度短等（配置好了就能在一秒内接上，不必等退避到 300s）。
                failure_streak = 0;
                std::thread::sleep(IDLE_WAIT);
            }
            BatchOutcome::Failed => {
                // 失败已在 run_batch 内逐条重排；此处给退避留出让路时间，避免
                // 网络完全不可用时把队列空转到 CPU 打满。连续失败按
                // 30s→60s→…→300s 翻倍，任一成功批即清零。
                failure_streak = failure_streak.saturating_add(1);
                let backoff = backoff_deadline(queue.now(), failure_streak)
                    .saturating_duration_since(queue.now());
                log::debug!("todoist: 写回连续失败 {failure_streak} 次，退避 {backoff:?}");
                std::thread::sleep(backoff);
            }
        }
    }
}

/// 写侧退避（与轮询侧 backoff_duration 同口径：30s 起翻倍、300s 封顶）。
fn backoff_duration(streak: u32) -> Duration {
    let mut d = Duration::from_secs(30);
    for _ in 1..streak.min(6) {
        d = std::cmp::min(d * 2, Duration::from_secs(300));
    }
    d
}

/// 退避的唤醒时刻：`now` 由注入的时钟给出，时长是纯函数。分成「时长」与
/// 「截止时刻」两步，是为了让用例用假钟断言整条退避曲线（含时间已推进的情形）
/// 而不必真的睡 30s。
fn backoff_deadline(now: Instant, streak: u32) -> Instant {
    now + backoff_duration(streak)
}

/// 启动写回线程（setup 阶段调用一次）。
pub fn start_todoist_writer(app: tauri::AppHandle) {
    /* P1-03：安装持久化后端并恢复上次未完成的队列。必须在起线程之前——
    否则写线程第一轮取批时内存队列还是空的，outbox 里的积压要等到下一次
    用户动作才会被带出来（离线重启后「什么都没发」的假象）。 */
    let _ = outbox_app().set(app.clone());
    let queue = Arc::clone(shared());
    queue.restore_from_outbox(&app);
    // P3-06：spawn 失败（线程数/内存耗尽）必须显式留痕并把状态置为非运行，
    // 不能让 `running=true` 冒充「还在同步」。
    let writer = Arc::clone(&queue);
    if let Err(e) = std::thread::Builder::new()
        .name("todoist-writer".into())
        .spawn(move || writer_loop(app, writer))
    {
        log::error!("todoist: 写回线程启动失败：{e}");
        queue.set_running(false);
        queue.set_last_error(format!("写回线程启动失败: {e}"));
    }
}

/// 入队前的映射判定结果（`todoist_queue_write` 的决策，纯数据便于单测）。
#[derive(Debug, PartialEq, Eq)]
enum WritePlan {
    /// 直接入队（`kind` 可能被降级，见 P2-04 的 Create → Update）。
    Ready {
        kind: WriteKind,
        external_id: Option<String>,
    },
    /// 同键 Create 在途/在队，映射尚未回填：入队但挂起，等放行时补 id（RD-02）。
    AwaitingCreate,
    /// 同键 Create 已入队/在途（本条也是 Create）：远端只该有一条，丢弃重投。
    DuplicateCreate,
    /// 无远端实体（纯本地行）：跳过并计数。
    NoRemote,
}

/// 决定一条写操作怎么入队。DB 反查由调用方注入（`resolve`），队列侧的「同键
/// Create 是否未兑现」由 `queue` 回答——本函数自身不持有任何状态。
///
/// RD-02：`resolve` 为空**不等于**「纯本地行」——Create 刚入队/刚被取走时映射
/// 还没写进 `task_external_refs`。此时同键 Create 未兑现（在途或在队），必须
/// 入队挂起等放行；只有「反查为空且压根没有未兑现的 Create」才是真正的本地行。
///
/// P2-04：Create 也必须反查映射。外部投递（push_server / 导入 / 备份恢复）以
/// `local_id` 为稳定键，同一 item 在新批次带改动重投时若再发 `kind:"create"`，
/// Todoist 会出现第二条同名任务；`put_ref` 覆盖映射后旧远端任务成为无主残留，
/// 本地再也操作不到它。命中映射即降级为 Update；同键 Create 尚未兑现时直接
/// 丢弃本条（第一条 Create 会把远端任务建出来）。
fn plan_write(
    kind: WriteKind,
    local_id: &str,
    provided: Option<String>,
    resolve: impl FnOnce(&str) -> Option<String>,
    queue: &TodoistQueue,
) -> WritePlan {
    if kind == WriteKind::Create {
        /* P2-04：先反查已有映射——已建过就降级为 Update，不再新建第二条。
        `provided` 对 Create 无意义（创建时远端 id 还不存在），忽略。 */
        return match resolve(local_id) {
            Some(ext) => WritePlan::Ready {
                kind: WriteKind::Update,
                external_id: Some(ext),
            },
            None if queue.has_pending_create(local_id) => WritePlan::DuplicateCreate,
            None => WritePlan::Ready {
                kind: WriteKind::Create,
                external_id: None,
            },
        };
    }
    // P1-02：非 Create 的直给 `external_id` 必须与 `local_id` 的映射一致。
    // 旧实现无条件采信调用方字符串——受信窗被注入后，「任意 local_id + 任意外
    // id」即可对远端任意实体 close/update/delete。不一致（或无映射可核）一律
    // 以服务端映射为准，直给值不再参与。
    let resolved = resolve(local_id);
    if let Some(id) = provided {
        if resolved.as_deref() == Some(id.as_str()) {
            return WritePlan::Ready {
                kind,
                external_id: Some(id),
            };
        }
    }
    if let Some(id) = resolved {
        return WritePlan::Ready {
            kind,
            external_id: Some(id),
        };
    }
    if queue.has_pending_create(local_id) {
        return WritePlan::AwaitingCreate;
    }
    WritePlan::NoRemote
}

/// 从设置镜像 JSON 取写回闸门（P1-02）：`(总闸, 删除闸)`。缺切片 / 读失败 /
/// 值非 bool 一律按**关**处理（外发动作默认关，docs/API.md 的承诺）。
#[cfg(test)]
fn push_gates_from_settings(v: Option<&serde_json::Value>) -> (bool, bool) {
    let n = v.and_then(|v| v.get("notifications"));
    let flag = |key: &str| {
        n.and_then(|n| n.get(key))
            .and_then(|b| b.as_bool())
            .unwrap_or(false)
    };
    (flag("todoistPushEnabled"), flag("todoistPushDelete"))
}

/// 读设置镜像里的写回闸门（单一入口见 `settings_mirror`，不另建机制）。
fn read_push_gates(app: &tauri::AppHandle) -> (bool, bool) {
    let n = crate::settings_mirror::view(app).notifications;
    (n.todoist_push_enabled, n.todoist_push_delete)
}

/// 入队命令（`todoist_queue_write`）。fire-and-forget：入队成功即返回，
/// 实际写回由写线程异步完成——UI 不因网络慢而阻塞。
#[tauri::command]
pub async fn todoist_queue_write(
    window: tauri::Window,
    app: tauri::AppHandle,
    req: QueueRequest,
) -> Result<(), String> {
    // P1-02：能力档从布尔 `trusted_window`（含 snip / taskbar-net）提到
    // `Cap::Ui`——本命令可增删改远端任务，不该由截图浮层或零交互网速条触达。
    crate::require_cap(&window, crate::Cap::Ui)?;
    // 生产只有一个实例（写线程持有），命令侧拿到的是同一个 Arc——状态机在实例
    // 内部，命令不碰任何全局 cell。
    let queue = shared();
    let r = req.op;
    // P1-02：入队前按设置镜像复核「同步总闸 / 删除闸」。此前两道承诺只在前端
    // 判断，绕过前端（注入受信窗后直接 invoke）即可任意写远端。闸门关闭是**正常
    // 配置态**而非错误：静默跳过并计数，避免每次用户操作都弹一条失败提示。
    let (push_enabled, delete_allowed) = read_push_gates(&app);
    if !push_enabled || (r.kind == WriteKind::Delete && !delete_allowed) {
        log::debug!(
            "todoist: 写回闸门未开启（enabled={push_enabled} deleteAllowed={delete_allowed}），跳过 {:?}",
            r.kind
        );
        queue.note_skipped(1);
        return Ok(());
    }
    // 非 Create 必须有外部 id（调用方解析或由本模块反查）。
    let (kind, external_id) = match plan_write(
        r.kind,
        &r.local_id,
        r.external_id.clone(),
        |id| resolve_external_id(&app, id),
        queue,
    ) {
        WritePlan::Ready { kind, external_id } => (kind, external_id),
        WritePlan::DuplicateCreate => {
            // P2-04：同键 Create 已在队/在途，远端任务会被那一条建出来。再投一次
            // 只会多建一条同名任务（且映射被后者覆盖，前者成为无主残留）。
            queue.note_skipped(1);
            return Ok(());
        }
        WritePlan::AwaitingCreate => {
            // RD-02：Create 已入队/在途，映射要等 HTTP 响应后才回填。放弃这条
            // 操作 = 用户看到勾选被弹回，故入队并挂起，由 Create 的成功/失败
            // 分支统一放行或清理计数。
            let local_id = r.local_id.clone();
            queue.enqueue(WriteOp {
                kind: r.kind,
                local_id: r.local_id,
                external_id: None,
                payload: r.payload,
                uuid: uuid::Uuid::new_v4().to_string(),
                attempts: 0,
                blocked: true,
                // enqueue 见 blocked=true 会立刻补上 block 起始时刻（P1-07 的
                // TTL 看护依据）；这里给 None 只是构造占位。
                blocked_since: None,
            });
            // 竞态兜底：Create 可能在「反查为空」与「入队」之间刚好成功——
            // put_ref 已落库、release_blocked 也已跑完（那次看不到本条），
            // 之后不会再有第二次放行。入队后二次反查，命中即就地放行。
            if let Some(ext) = resolve_external_id(&app, &local_id) {
                queue.release_blocked(&local_id, Some(&ext));
            }
            return Ok(());
        }
        WritePlan::NoRemote => {
            // 无映射且无未兑现的 Create = 该行没有远端实体（纯本地待办），
            // 静默跳过并计数。
            queue.note_skipped(1);
            return Ok(());
        }
    };
    queue.enqueue(WriteOp {
        kind,
        local_id: r.local_id,
        external_id,
        payload: r.payload,
        // uuid 入队时生成：重试复用同一值 = sync 端点的幂等保证（见文件头注）。
        uuid: uuid::Uuid::new_v4().to_string(),
        attempts: 0,
        blocked: false,
        // P1-07：TTL 看护的计时起点；Direct 入队不挂起，故为 None。
        blocked_since: None,
    });
    Ok(())
}

/// 写队列状态（设置页状态行）。
#[tauri::command]
pub async fn todoist_write_status(window: tauri::Window) -> Result<WriteStatus, String> {
    // P2-05（闸门收窄）：唯一调用方是设置页 TodoistSection——布尔 trusted_window
    // 会把 snip / taskbar-net / super-panel 一并放进来，与同族的
    // save/load/clear_todoist_token（均 Cap::Settings）档位也不一致。
    crate::require_cap(&window, crate::Cap::Settings)?;
    // 状态快照由实例给出：`pending` 取队列实时长度，速率闸门换算成墙钟毫秒
    // （前端与 Date.now() 比较；闸门判据本身不经墙钟，P3-05）。
    Ok(shared().status())
}

// ---------------------------------------------------------------- 测试

#[cfg(test)]
mod tests {
    use super::*;

    /// 假钟的墙钟起点（2023-11 附近的固定值）：状态行换算出的毫秒数因此可精确
    /// 断言，而不是「大于 0」这种只能证明没归零的弱断言。
    const TEST_WALL_BASE_MS: u64 = 1_700_000_000_000;

    /// 可推进的假钟。队列里所有「等到某个时刻」的判定（闸门期限、挂起项 TTL、
    /// 退避）都靠推进它触发——旧实现要么真等 30s，要么绕过实现去改内部字段。
    struct TestClock {
        base: Instant,
        offset: Mutex<Duration>,
    }

    impl TestClock {
        fn new() -> Arc<Self> {
            Arc::new(Self {
                base: Instant::now(),
                offset: Mutex::new(Duration::ZERO),
            })
        }

        fn advance(&self, d: Duration) {
            *self.offset.lock().unwrap_or_else(|p| p.into_inner()) += d;
        }
    }

    impl Clock for TestClock {
        fn now(&self) -> Instant {
            self.base + *self.offset.lock().unwrap_or_else(|p| p.into_inner())
        }

        fn wall_ms(&self) -> u64 {
            TEST_WALL_BASE_MS
                + self
                    .offset
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .as_millis() as u64
        }
    }

    /// 不落任何地方的 outbox：只关心队列行为的用例用它（500 条规模的快照不必
    /// 逐份留存）。
    struct NoopOutbox;

    impl Outbox for NoopOutbox {
        fn persist(&self, _rows: Vec<crate::todoist_outbox::OutboxRow>) -> Result<(), String> {
            Ok(())
        }
    }

    /// 记录型 outbox：断言「结构变更有没有真的写穿」而不碰 SQLite。
    #[derive(Default)]
    struct RecordingOutbox {
        writes: Mutex<Vec<Vec<crate::todoist_outbox::OutboxRow>>>,
    }

    impl RecordingOutbox {
        fn count(&self) -> usize {
            self.writes.lock().unwrap_or_else(|p| p.into_inner()).len()
        }

        fn last(&self) -> Vec<crate::todoist_outbox::OutboxRow> {
            self.writes
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .last()
                .cloned()
                .unwrap_or_default()
        }
    }

    impl Outbox for RecordingOutbox {
        fn persist(&self, rows: Vec<crate::todoist_outbox::OutboxRow>) -> Result<(), String> {
            self.writes
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .push(rows);
            Ok(())
        }
    }

    /// 组装一个实例（假钟 + 指定 outbox + 自己的闸门）。
    fn queue_with(clock: Arc<TestClock>, outbox: Arc<dyn Outbox>) -> TodoistQueue {
        let gate = Arc::new(RateGate::new(clock.now()));
        TodoistQueue::new(clock, outbox, gate)
    }

    /// 独立实例：自己的队列 / 在途集合 / 闸门 / 假钟 / outbox。**不需要任何全局
    /// 串行锁**——旧实现 29 个用例共用 8 个进程级 cell，只能靠 `test_lock()` 排队。
    fn detached() -> (TodoistQueue, Arc<TestClock>) {
        let clock = TestClock::new();
        let queue = queue_with(Arc::clone(&clock), Arc::new(NoopOutbox));
        (queue, clock)
    }

    fn op(kind: WriteKind, local: &str) -> WriteOp {
        WriteOp {
            kind,
            local_id: local.to_string(),
            external_id: Some("ext-1".to_string()),
            payload: TaskPayload::default(),
            uuid: uuid::Uuid::new_v4().to_string(),
            attempts: 0,
            blocked: false,
            blocked_since: None,
        }
    }

    /// 与 IPC 边界在 Create 未兑现时投递的形态一致：无 external_id 且挂起。
    fn blocked_op(kind: WriteKind, local: &str) -> WriteOp {
        WriteOp {
            external_id: None,
            blocked: true,
            ..op(kind, local)
        }
    }

    /// 入队 + 同键去重：连续两次勾选只保留最后一条（中间态远端无价值）。
    #[test]
    fn enqueue_dedupes_droppable_same_key() {
        let (queue, _clock) = detached();
        queue.enqueue(op(WriteKind::Close, "local-a"));
        queue.enqueue(op(WriteKind::Close, "local-a"));
        queue.enqueue(op(WriteKind::Close, "local-b"));
        let queued = queue.queued();
        let a_count = queued.iter().filter(|o| o.local_id == "local-a").count();
        assert_eq!(a_count, 1, "同键 droppable 应合并");
        assert_eq!(queued.len(), 2);
    }

    /// release_blocked：解除挂起是「Create 确认成功或被放弃」触发的，不能在
    /// 取批时提前解除——Create 发出≠成功，提前放行的后续 op 会在 Create 重排
    /// 到队尾后抢先发出，远端尚无该任务，item_update/item_close 必然失败。
    #[test]
    fn release_unblocks_only_named_key() {
        let (queue, _clock) = detached();
        queue.enqueue(op(WriteKind::Create, "local-x"));
        queue.enqueue(op(WriteKind::Update, "local-x"));
        queue.enqueue(op(WriteKind::Create, "local-y"));
        queue.enqueue(op(WriteKind::Update, "local-y"));
        queue.release_blocked("local-x", Some("ext-x"));
        let queued = queue.queued();
        let ux = queued
            .iter()
            .find(|o| o.local_id == "local-x" && o.kind == WriteKind::Update);
        let uy = queued
            .iter()
            .find(|o| o.local_id == "local-y" && o.kind == WriteKind::Update);
        assert!(!ux.expect("local-x 的 Update").blocked, "被释放的键应放行");
        assert!(uy.expect("local-y 的 Update").blocked, "未提及的键维持挂起");
    }

    /// RD-02 主回归：Create 在途（已被写线程取走、映射未回填）时投来的勾选
    /// 不能按「无映射」丢弃，而要入队挂起；Create 回填映射后放行并带上
    /// external_id（否则 item_close 会以缺 id 的 args 发出）。
    #[test]
    fn in_flight_create_queues_write_and_fills_external_id() {
        let (queue, _clock) = detached();
        queue.mark_create_inflight("local-new");
        assert_eq!(
            plan_write(WriteKind::Close, "local-new", None, |_| None, &queue),
            WritePlan::AwaitingCreate,
            "Create 在途时不得判为纯本地行"
        );
        queue.enqueue(blocked_op(WriteKind::Close, "local-new"));
        {
            let queued = queue.queued();
            let o = queued
                .iter()
                .find(|o| o.local_id == "local-new")
                .expect("勾选应已入队");
            assert!(o.blocked, "映射未回填前必须挂起");
            assert!(o.external_id.is_none(), "此刻还拿不到远端 id");
        }
        // Create 成功 + put_ref 落库 → 放行并补上远端 id。
        queue.clear_create_inflight("local-new");
        queue.release_blocked("local-new", Some("ext-42"));
        let queued = queue.queued();
        let o = queued
            .iter()
            .find(|o| o.local_id == "local-new")
            .expect("仍在队列");
        assert!(!o.blocked, "映射回填后应放行");
        assert_eq!(o.external_id.as_deref(), Some("ext-42"));
        assert_eq!(args_of(o)["id"], "ext-42", "放行后的命令必须带远端 id");
    }

    /// RD-02 失败清理：Create 最终没成功时，等它的挂起项必须出队并计入
    /// dropped_total——留在队列里会让队首永久 blocked，写线程空转、后续所有
    /// 键都推不出去。
    #[test]
    fn abandoned_create_drops_blocked_ops_with_count() {
        let (queue, _clock) = detached();
        queue.mark_create_inflight("local-fail");
        queue.enqueue(blocked_op(WriteKind::Close, "local-fail"));
        queue.clear_create_inflight("local-fail");
        let before = queue.dropped_total();
        queue.release_blocked("local-fail", None);
        assert_eq!(queue.dropped_total() - before, 1, "应计一次丢弃");
        assert!(
            queue.queued().iter().all(|o| o.local_id != "local-fail"),
            "无映射可推的挂起项应已出队"
        );
    }

    /// P1-01 主回归：同键 Create 已被写线程取走（在途），`release_blocked(None)`
    /// 也在本条入队**之前**跑完——之后再没有任何放行者。TTL 判定必须把它当孤儿
    /// 清掉，队首恢复后**队列仍能自愈前进**（旧实现里 `blocked_since == None`
    /// 恒判「仍有效」，写队列从此永久停摆，状态页却还显示 running）。
    #[test]
    fn orphan_blocked_front_self_heals_and_queue_moves_on() {
        let (queue, clock) = detached();
        // 竞态复现：Create 在途时前端投递 Close；放行扫描先跑完（那时队列里还
        // 没有这条），随后 Create 失败也不会再有第二次放行。
        queue.mark_create_inflight("local-race");
        queue.release_blocked("local-race", None);
        queue.clear_create_inflight("local-race");
        queue.enqueue(blocked_op(WriteKind::Close, "local-race"));
        queue.enqueue(op(WriteKind::Update, "local-next"));
        // 推进假钟到 TTL 之外（等价于「入队后挂满整个窗口」），免去 30s 实等。
        clock.advance(BLOCKED_TTL + Duration::from_secs(1));
        let before = queue.dropped_total();
        let batch = queue.take_batch();
        assert_eq!(
            queue.dropped_total() - before,
            1,
            "孤儿挂起项应被丢弃并计数"
        );
        assert_eq!(batch.len(), 1, "队首恢复后应能取出后续 op");
        assert_eq!(batch[0].local_id, "local-next");
    }

    /// P1-01：缺时间戳的挂起项不再「一律有效」——那正是真实竞态的形态；但同键
    /// Create 仍在队/在途时照旧保留，不误杀刚入队的挂起项。
    #[test]
    fn blocked_without_timestamp_judged_orphan_only_without_create() {
        let (queue, clock) = detached();
        let mut o = blocked_op(WriteKind::Close, "local-no-ts");
        o.blocked_since = None;
        {
            let s = queue.state_guard();
            assert!(
                TodoistQueue::blocked_is_orphan(&s, &o, clock.now()),
                "无时间戳且无同键 Create = 孤儿，必须可自愈"
            );
        }
        queue.enqueue(op(WriteKind::Create, "local-no-ts"));
        let s = queue.state_guard();
        assert!(
            !TodoistQueue::blocked_is_orphan(&s, &o, clock.now()),
            "同键 Create 未兑现时不得判孤儿"
        );
    }

    /// P1-01 + 08：TTL 边界由注入的假钟推进触发——同一条挂起项在「未满窗口」
    /// 不是孤儿、「满窗口且无同键 Create」才是。旧用例只能手工把 `blocked_since`
    /// 改到过去（测的是构造技巧），或真的等 30s。
    #[test]
    fn blocked_ttl_expires_only_after_clock_advances() {
        let (queue, clock) = detached();
        queue.enqueue(blocked_op(WriteKind::Close, "local-wait"));
        clock.advance(BLOCKED_TTL - Duration::from_secs(1));
        let s = queue.state_guard();
        let front = s.queue.front().expect("队首");
        assert!(
            !TodoistQueue::blocked_is_orphan(&s, front, clock.now()),
            "未满 TTL 不得判孤儿"
        );
        clock.advance(Duration::from_secs(2));
        assert!(
            TodoistQueue::blocked_is_orphan(&s, front, clock.now()),
            "满 TTL 且无同键 Create = 孤儿"
        );
    }

    /// P1-01：计时起点收口在 `enqueue` 入口——不再依赖「入队时恰好查到同键
    /// Create」这两个偶然写点。假钟让起点成为可精确断言的值。
    #[test]
    fn enqueue_stamps_blocked_since() {
        let (queue, clock) = detached();
        let o = blocked_op(WriteKind::Close, "local-stamp");
        assert!(o.blocked_since.is_none());
        queue.enqueue(o);
        let queued = queue.queued();
        let front = queued.first().expect("已入队");
        assert!(front.blocked, "应保持挂起态");
        assert_eq!(
            front.blocked_since,
            Some(clock.now()),
            "挂起项必须有起始时刻（TTL 看护依据）"
        );
    }

    /// 队列里的 Create 同样算「未兑现」；真正没有 Create 的纯本地行仍走
    /// 跳过计数（RD-02 不能把「跳过」整条路堵死）。
    #[test]
    fn plan_write_distinguishes_pending_create_from_local_only_row() {
        let (queue, _clock) = detached();
        queue.enqueue(op(WriteKind::Create, "local-q"));
        assert_eq!(
            plan_write(WriteKind::Update, "local-q", None, |_| None, &queue),
            WritePlan::AwaitingCreate,
            "队列里的 Create 也未兑现"
        );
        assert_eq!(
            plan_write(WriteKind::Update, "local-pure", None, |_| None, &queue),
            WritePlan::NoRemote,
            "既无映射也无 Create = 纯本地行"
        );
        // 反查命中 → 直接入队（不受 Create 状态影响）。
        // P1-02 之后直给的 external_id 必须与映射一致才被采信，故此处走反查。
        assert_eq!(
            plan_write(
                WriteKind::Update,
                "local-q",
                None,
                |_| Some("ext-z".into()),
                &queue
            ),
            WritePlan::Ready {
                kind: WriteKind::Update,
                external_id: Some("ext-z".to_string())
            }
        );
        assert_eq!(
            plan_write(
                WriteKind::Close,
                "local-db",
                None,
                |_| Some("ext-db".into()),
                &queue
            ),
            WritePlan::Ready {
                kind: WriteKind::Close,
                external_id: Some("ext-db".to_string())
            }
        );
    }

    /// P2-04：Create 也要反查映射——同一 local_id 二次投递 Create 若照旧新建，
    /// Todoist 会出现第二条同名任务，`put_ref` 覆盖后旧任务成为无主残留。
    #[test]
    fn create_downgrades_to_update_when_mapping_exists() {
        let (queue, _clock) = detached();
        assert_eq!(
            plan_write(
                WriteKind::Create,
                "local-dup",
                None,
                |_| Some("ext-dup".into()),
                &queue
            ),
            WritePlan::Ready {
                kind: WriteKind::Update,
                external_id: Some("ext-dup".to_string())
            },
            "已建过 → 降级为 Update，不再新建"
        );
        // 首次创建：无映射、无同键 Create → 正常 Create。
        assert_eq!(
            plan_write(WriteKind::Create, "local-new", None, |_| None, &queue),
            WritePlan::Ready {
                kind: WriteKind::Create,
                external_id: None
            }
        );
        // 同键 Create 在队（映射尚未回填）→ 丢弃重投，远端只留一条。
        queue.enqueue(op(WriteKind::Create, "local-dup2"));
        assert_eq!(
            plan_write(WriteKind::Create, "local-dup2", None, |_| None, &queue),
            WritePlan::DuplicateCreate
        );
    }

    /// P1-02：调用方直给的外部 id 必须与 `local_id` 的映射一致，不一致改走
    /// `resolve`——否则受信窗被注入后可借「任意 localId + 任意 externalId」
    /// 对远端任意实体 close/update/delete。
    #[test]
    fn provided_external_id_must_match_mapping() {
        let (queue, _clock) = detached();
        assert_eq!(
            plan_write(
                WriteKind::Delete,
                "todoist:abc",
                Some("abc".into()),
                |_| Some("abc".into()),
                &queue
            ),
            WritePlan::Ready {
                kind: WriteKind::Delete,
                external_id: Some("abc".to_string())
            },
            "一致时照常采信"
        );
        assert_eq!(
            plan_write(
                WriteKind::Delete,
                "todoist:abc",
                Some("victim".into()),
                |_| Some("abc".into()),
                &queue
            ),
            WritePlan::Ready {
                kind: WriteKind::Delete,
                external_id: Some("abc".to_string())
            },
            "不一致 → 以服务端映射为准，直给值不再参与"
        );
        assert_eq!(
            plan_write(
                WriteKind::Close,
                "local-pure",
                Some("victim".into()),
                |_| None,
                &queue
            ),
            WritePlan::NoRemote,
            "无映射可核 = 不采信直给 id，按纯本地行跳过"
        );
    }

    /// P1-02：写回闸门从设置镜像读；缺切片 / 非 bool 一律按关（总闸默认关，
    /// 删除闸独立于总闸，同样默认关）。
    #[test]
    fn push_gates_default_off_and_follow_mirror() {
        assert_eq!(
            push_gates_from_settings(None),
            (false, false),
            "读不到 = 全关"
        );
        let on: serde_json::Value =
            serde_json::from_str(r#"{"notifications":{"todoistPushEnabled":true}}"#).unwrap();
        assert_eq!(
            push_gates_from_settings(Some(&on)),
            (true, false),
            "删除闸独立于总闸，不随总闸打开"
        );
        let both: serde_json::Value = serde_json::from_str(
            r#"{"notifications":{"todoistPushEnabled":true,"todoistPushDelete":true}}"#,
        )
        .unwrap();
        assert_eq!(push_gates_from_settings(Some(&both)), (true, true));
        let broken: serde_json::Value =
            serde_json::from_str(r#"{"notifications":{"todoistPushEnabled":"true"}}"#).unwrap();
        assert_eq!(
            push_gates_from_settings(Some(&broken)),
            (false, false),
            "镜像值类型不对按关处理（外发动作宁可少推）"
        );
        let no_slice: serde_json::Value = serde_json::from_str(r#"{"general":{}}"#).unwrap();
        assert_eq!(push_gates_from_settings(Some(&no_slice)), (false, false));
    }

    /// RD-02 保序：Create 重排回队列时必须前插到同键挂起项之前，否则
    /// take_batch 遇 blocked 即停，Create 永远取不出来（写队列永久卡死）。
    #[test]
    fn requeued_create_jumps_ahead_of_blocked_same_key() {
        let (queue, _clock) = detached();
        // 模拟「Create 已发出后被 requeue」：挂起项已在队列，Create 才入队。
        queue.enqueue(blocked_op(WriteKind::Close, "local-r"));
        queue.enqueue(op(WriteKind::Create, "local-r"));
        let queued = queue.queued();
        let first = queued.first().expect("队列非空");
        assert_eq!(first.kind, WriteKind::Create, "Create 必须排在挂起项之前");
        assert!(!first.blocked, "Create 自身不挂起");
    }

    /// RD-02 清理（溢出路径）：排队过满不得不淘汰队首时，若淘汰的是一个带着
    /// 挂起项的 Create，那些挂起项必须一并出队计数——否则它们永久 blocked
    /// 堵住队首，写队列从此不再前进。
    #[test]
    fn overflow_evicting_create_drops_its_blocked_dependents() {
        let (queue, _clock) = detached();
        queue.enqueue(op(WriteKind::Create, "victim"));
        queue.enqueue(op(WriteKind::Update, "victim")); // 被同键 Create 挂起
                                                        // 其余全塞非 droppable（键各不相同，避免被同键合并）。
        for i in 0..(QUEUE_CAP - 2) {
            queue.enqueue(op(WriteKind::Update, &format!("filler-{i}")));
        }
        let before = queue.dropped_total();
        queue.enqueue(op(WriteKind::Update, "trigger")); // 队列已满 → 触发淘汰
        assert_eq!(
            queue.dropped_total() - before,
            2,
            "淘汰 1 条 + 其挂起项 1 条都要计数"
        );
        let queued = queue.queued();
        assert!(
            queued.iter().all(|o| o.local_id != "victim"),
            "被淘汰 Create 的挂起项不得留在队列里"
        );
        assert!(
            queued.iter().any(|o| o.local_id == "trigger"),
            "新 op 应已入队"
        );
    }

    /// Create 入队挂起同键后续操作，保序（Create 必须先于 Update 成功）。
    #[test]
    fn create_blocks_later_ops_same_key() {
        let (queue, _clock) = detached();
        queue.enqueue(op(WriteKind::Create, "local-x"));
        queue.enqueue(op(WriteKind::Update, "local-x"));
        let queued = queue.queued();
        let upd = queued
            .iter()
            .find(|o| o.kind == WriteKind::Update)
            .expect("Update 应在队列");
        assert!(upd.blocked, "Create 未完成前 Update 应挂起");
    }

    /// 非 droppable 操作不合并（Update 连续两次保留两条）。
    #[test]
    fn updates_not_deduped() {
        let (queue, _clock) = detached();
        queue.enqueue(op(WriteKind::Update, "local-y"));
        queue.enqueue(op(WriteKind::Update, "local-y"));
        let queued = queue.queued();
        assert_eq!(
            queued.iter().filter(|o| o.local_id == "local-y").count(),
            2,
            "Update 不做同键合并（各自语义独立）"
        );
    }

    /// 队列溢出：丢 droppable、保留 Create。
    #[test]
    fn overflow_drops_droppable_keeps_create() {
        let (queue, _clock) = detached();
        // 先塞满 droppable（键各不相同，避免被同键去重合并掉）。
        for i in 0..QUEUE_CAP {
            queue.enqueue(op(WriteKind::Close, &format!("local-{i}")));
        }
        queue.enqueue(op(WriteKind::Create, "precious"));
        let queued = queue.queued();
        assert!(
            queued.iter().any(|o| o.local_id == "precious"),
            "Create 不应被溢出丢弃"
        );
        assert!(queued.len() <= QUEUE_CAP, "队列长度应受容量约束");
    }

    /// P3-02：队满时同键重复勾选应**原位合并**，而不是先丢掉一条无关的
    /// droppable（离线堆积到容量上限是可及场景，白丢的是一条真实操作）。
    #[test]
    fn full_queue_merges_same_key_before_evicting() {
        let (queue, _clock) = detached();
        for i in 0..QUEUE_CAP {
            queue.enqueue(op(WriteKind::Close, &format!("local-{i}")));
        }
        let before = queue.dropped_total();
        queue.enqueue(op(WriteKind::Close, "local-7"));
        assert_eq!(queue.dropped_total(), before, "原位合并不得产生淘汰计数");
        let queued = queue.queued();
        assert_eq!(queued.len(), QUEUE_CAP, "长度不变（没有淘汰）");
        assert_eq!(
            queued.iter().filter(|o| o.local_id == "local-7").count(),
            1,
            "同键只剩一条"
        );
        for i in 0..QUEUE_CAP {
            assert!(
                queued.iter().any(|o| o.local_id == format!("local-{i}")),
                "无关条目 local-{i} 不得被淘汰"
            );
        }
    }

    /// 优先级映射：本地 0–3 → Todoist 1–4（与镜像侧 map_priority 互逆）。
    #[test]
    fn priority_push_mapping() {
        assert_eq!(map_priority_push(3), 4);
        assert_eq!(map_priority_push(2), 3);
        assert_eq!(map_priority_push(1), 2);
        assert_eq!(map_priority_push(0), 1);
        assert_eq!(map_priority_push(99), 1);
    }

    /// Create 的 args 组装：content + 反向 priority 映射。
    #[test]
    fn create_args_shape() {
        let mut o = op(WriteKind::Create, "local-a");
        o.payload = TaskPayload {
            title: "买牛奶".into(),
            due_at: "2026-10-16T09:00:00Z".into(),
            priority: 2,
            labels: vec!["work".into()],
        };
        let args = args_of(&o);
        assert_eq!(args["content"], "买牛奶");
        assert_eq!(args["priority"], 3, "本地 2 → Todoist 3");
        assert_eq!(args["due_datetime"], "2026-10-16T09:00:00Z");
        assert_eq!(args["labels"][0], "work");
    }

    /// 闸门：登记 429 后闸门关闭（读写两侧同一个截止时刻），清除后解除。
    #[test]
    fn rate_gate_set_and_clear() {
        let (queue, _clock) = detached();
        assert!(queue.gate_remaining().is_none());
        assert!(!queue.paused());
        queue.close_gate(Some(Duration::from_secs(30)));
        assert!(queue.gate_remaining().is_some(), "429 后闸门应关闭");
        assert!(queue.paused(), "写侧应暂停");
        queue.open_gate();
        assert!(queue.gate_remaining().is_none(), "清除后闸门应解除");
        assert!(!queue.paused(), "清除后写侧应恢复");
    }

    /// 限流闸门 + 注入时钟：「还剩多久」是精确值而不是「大于零」，到期即解除。
    #[test]
    fn rate_gate_remaining_follows_injected_clock() {
        let (queue, clock) = detached();
        queue.close_gate(Some(Duration::from_secs(30)));
        assert_eq!(queue.gate_remaining(), Some(Duration::from_secs(30)));
        clock.advance(Duration::from_secs(10));
        assert_eq!(queue.gate_remaining(), Some(Duration::from_secs(20)));
        clock.advance(Duration::from_secs(20));
        assert_eq!(queue.gate_remaining(), None, "到期即解除（不多不少）");
        // retry_after 有 5s 下限：429 头里给 0 不该让写侧立刻重撞配额。
        queue.close_gate(Some(Duration::ZERO));
        assert_eq!(queue.gate_remaining(), Some(Duration::from_secs(5)));
    }

    /// P3-05：写侧暂停闸门的判据必须是单调 `Instant`——旧实现存墙钟毫秒，
    /// 系统时间回拨后 `until > 墙钟 now` 永远成立，写侧恒暂停、写线程空转
    /// （队列只进不出，用户毫无察觉）。单调钟只前进不回拨，过期的暂停必然
    /// 解除；墙钟毫秒只保留给 UI 展示字段。
    #[test]
    fn pause_gate_is_monotonic_and_wall_ms_is_display_only() {
        let (queue, clock) = detached();
        let now = clock.now();
        // 纯判据：只比相对顺序。截止在未来 = 暂停；已过期 = 放行——即使墙钟
        // 被回拨到「看起来还没到」，这里也读不到墙钟，不会停摆。
        assert!(RateGate::closed_at(now + Duration::from_secs(30), now));
        assert!(!RateGate::closed_at(now, now), "恰到期即放行");
        assert!(
            !RateGate::closed_at(now - Duration::from_secs(3600), now),
            "过期暂停必须解除（时间回拨不停摆的判据本身）"
        );
        // 实例联动：429 → 暂停，状态行给出精确墙钟毫秒；解除后归 0。
        assert!(!queue.paused());
        assert_eq!(queue.status().rate_limited_until, 0, "未暂停 = 0");
        queue.close_gate(Some(Duration::from_secs(30)));
        assert!(queue.paused(), "429 后写侧应暂停");
        assert_eq!(
            queue.status().rate_limited_until,
            TEST_WALL_BASE_MS + 30_000,
            "暂停中给 UI 回墙钟毫秒（前端与 Date.now() 比较）"
        );
        queue.open_gate();
        assert!(!queue.paused(), "清除后写侧应恢复");
        assert_eq!(queue.status().rate_limited_until, 0);
    }

    /// 实例化不能切断跨模块闸门：`todoist.rs` 轮询侧登记 429 必须压住生产实例
    /// 的写侧（同一 token 的配额是共享的）。**只有本用例碰进程级单例**，故不
    /// 需要串行锁——其余用例都在自己的实例里跑。
    #[test]
    fn global_rate_gate_still_reaches_the_shared_queue() {
        clear_rate_limit();
        assert!(rate_limited().is_none());
        note_rate_limited(Some(Duration::from_secs(30)));
        assert!(rate_limited().is_some(), "429 后读侧闸门应关闭");
        assert!(shared().paused(), "写侧必须看到读侧登记的 429");
        clear_rate_limit();
        assert!(rate_limited().is_none());
        assert!(!shared().paused());
    }

    /// P2-05：401（token 失效/撤销）归为瞬时——不消耗 attempts、不丢弃，
    /// 走既有退避；用户重存 token 后积压照常补发。400/参数权限类的永久失败
    /// 语义不变（仍计数、到 MAX_ATTEMPTS 丢弃）。
    #[test]
    fn token_invalid_401_is_transient_and_never_dropped() {
        let (queue, _clock) = detached();
        assert!(
            is_transient_error("token 无效或已撤销（401）"),
            "401 必须归为瞬时（旧实现按确定性失败 5 轮丢整批）"
        );
        // 把 attempts 顶到阈值边缘再连推 10 轮：瞬时失败不得丢弃、不得递增。
        let mut t = op(WriteKind::Create, "local-401");
        t.attempts = MAX_ATTEMPTS - 1;
        let before = queue.dropped_total();
        for _ in 0..10 {
            queue.requeue(t.clone(), is_transient_error("token 无效或已撤销（401）"));
        }
        assert_eq!(queue.dropped_total(), before, "401 不得触发丢弃计数");
        let queued = queue.queued();
        let item = queued
            .iter()
            .find(|o| o.local_id == "local-401")
            .expect("401 的 op 必须回队等待 token 修复，不能凭空消失");
        assert_eq!(item.attempts, MAX_ATTEMPTS - 1, "瞬时失败不递增 attempts");
        // 永久失败语义不变：参数/权限类文案仍是非瞬时。
        assert!(!is_transient_error(
            "1 条写回失败（参数/权限类，不重试）：Close: 400: Invalid item id"
        ));
        assert!(!is_transient_error("Todoist 返回 HTTP 400"));
        assert!(!is_transient_error("映射回填失败: database is locked"));
    }

    /// 截止参数的三种形态：带时刻 → due_datetime；all-day → due_date；
    /// 空串 → 显式 null（**Update 必需**：省略 = 保留远端原值，本地清空会被忽略）。
    #[test]
    fn due_arg_three_forms() {
        let mut a = serde_json::Map::new();
        insert_due_arg(&mut a, "2026-10-16T09:00:00Z");
        assert_eq!(a["due_datetime"], "2026-10-16T09:00:00Z");
        assert!(a.get("due_date").is_none());

        let mut b = serde_json::Map::new();
        insert_due_arg(&mut b, "2026-10-16");
        assert_eq!(
            b["due_date"], "2026-10-16",
            "all-day 走 due_date 而非 due_datetime"
        );
        assert!(b.get("due_datetime").is_none());

        let mut c = serde_json::Map::new();
        insert_due_arg(&mut c, "");
        assert!(
            c["due_datetime"].is_null(),
            "清空截止必须显式 null，否则远端保留旧值"
        );
    }

    /// Update 的 args：无截止时仍须带 null（否则本地清空不生效）。
    #[test]
    fn update_args_clear_due_sends_null() {
        let mut o = op(WriteKind::Update, "local-a");
        o.external_id = Some("ext-9".into());
        o.payload = TaskPayload {
            title: "新标题".into(),
            due_at: "".into(),
            priority: 0,
            labels: vec![],
        };
        let args = args_of(&o);
        assert_eq!(args["id"], "ext-9");
        assert!(args["due_datetime"].is_null());
    }

    /// P2-04：单条失败原因取 `{error_code, error}`；`last_error` 只允许被后续
    /// 成功清除「网络类」错误——参数 / 权限类原因必须留在状态行。
    #[test]
    fn failure_reason_text_and_transient_clearing() {
        let v: serde_json::Value =
            serde_json::from_str(r#"{"error_code":400,"error":"Invalid item id"}"#).unwrap();
        assert_eq!(sync_failure_reason(&v), "400: Invalid item id");
        let s: serde_json::Value =
            serde_json::from_str(r#"{"error_code":"AUTH_INVALID","error":"token revoked"}"#)
                .unwrap();
        assert_eq!(sync_failure_reason(&s), "AUTH_INVALID: token revoked");
        let only: serde_json::Value = serde_json::from_str(r#"{"error":"boom"}"#).unwrap();
        assert_eq!(sync_failure_reason(&only), "boom");
        assert_eq!(
            sync_failure_reason(&serde_json::json!("weird")),
            "\"weird\"",
            "非预期形状也要把原值打出来"
        );

        assert!(is_transient_error(""), "空 = 无错误，可清");
        assert!(is_transient_error("网络请求失败: connection reset"));
        assert!(is_transient_error("触发 Todoist 限流（429），稍后自动重试"));
        assert!(is_transient_error("Todoist 返回 HTTP 502"));
        assert!(
            !is_transient_error("1 条写回失败（参数/权限类，不重试）：Close: 400: Invalid item id"),
            "参数类错误不得被后续成功抹掉"
        );
        assert!(!is_transient_error("远端任务 x 已属其他本地行，未重复映射"));
    }

    /// R5-01：瞬时失败（断网 / 429 / 5xx / 响应解析）只回队——不消耗重试预算、
    /// 不丢弃；确定性失败仍计数，到 `MAX_ATTEMPTS` 轮丢弃并记账。
    #[test]
    fn requeue_transient_never_drops_permanent_counts_and_drops() {
        let (queue, _clock) = detached();

        // 瞬时：把 attempts 顶到阈值边缘，连推 10 次都不该被丢弃。
        let mut t = op(WriteKind::Update, "local-transient");
        t.attempts = MAX_ATTEMPTS - 1;
        let before = queue.dropped_total();
        for _ in 0..10 {
            queue.requeue(t.clone(), true);
        }
        assert_eq!(queue.dropped_total(), before, "瞬时失败不得计入丢弃");
        {
            let queued = queue.queued();
            let item = queued
                .iter()
                .find(|o| o.local_id == "local-transient")
                .expect("瞬时失败的 op 必须回队，不能凭空消失");
            assert_eq!(item.attempts, MAX_ATTEMPTS - 1, "瞬时失败不递增 attempts");
        }

        // 确定性失败：每次 +1，未到阈值仍回队。
        let mut p = op(WriteKind::Update, "local-perm");
        p.attempts = 0;
        queue.requeue(p, false);
        {
            let queued = queue.queued();
            let item = queued
                .iter()
                .find(|o| o.local_id == "local-perm")
                .expect("未到阈值的失败应回队重试");
            assert_eq!(item.attempts, 1, "确定性失败递增 attempts");
        }

        // 确定性失败到阈值：丢弃 + 计数。
        let mut last = op(WriteKind::Update, "local-perm-last");
        last.attempts = MAX_ATTEMPTS - 1;
        let before = queue.dropped_total();
        queue.requeue(last, false);
        assert_eq!(queue.dropped_total(), before + 1, "到阈值应丢弃并计数");
        assert!(
            queue
                .queued()
                .iter()
                .all(|o| o.local_id != "local-perm-last"),
            "到阈值的 op 不得留在队列"
        );
    }

    /// R5-01：写侧退避必须随连续失败翻倍、300s 封顶（旧实现恒传 1 = 恒 30s）。
    #[test]
    fn backoff_doubles_and_caps() {
        assert_eq!(backoff_duration(1), Duration::from_secs(30));
        assert_eq!(backoff_duration(2), Duration::from_secs(60));
        assert_eq!(backoff_duration(3), Duration::from_secs(120));
        assert_eq!(backoff_duration(4), Duration::from_secs(240));
        assert_eq!(backoff_duration(5), Duration::from_secs(300), "300s 封顶");
        assert_eq!(backoff_duration(6), Duration::from_secs(300));
        assert_eq!(backoff_duration(99), Duration::from_secs(300));
    }

    /// 退避的截止时刻由注入的「现在」算出（不读任何环境时钟）：整条曲线可直接
    /// 断言，假钟推进后起算点跟着走。旧实现只能「跑 5 轮 30s」来观察这条曲线，
    /// 实际没人跑。
    #[test]
    fn backoff_deadline_follows_injected_now() {
        let clock = TestClock::new();
        let t0 = clock.now();
        assert_eq!(backoff_deadline(t0, 1), t0 + Duration::from_secs(30));
        assert_eq!(backoff_deadline(t0, 2), t0 + Duration::from_secs(60));
        assert_eq!(
            backoff_deadline(t0, 9),
            t0 + Duration::from_secs(300),
            "300s 封顶"
        );
        clock.advance(Duration::from_secs(1000));
        assert_eq!(
            clock.now().duration_since(t0),
            Duration::from_secs(1000),
            "假钟可推进"
        );
        assert_eq!(
            backoff_deadline(clock.now(), 3),
            clock.now() + Duration::from_secs(120),
            "推进后仍是从新的「现在」起算"
        );
    }

    /// 实例隔离（架构评审 08 的核心验收）：队列 / 在途标记 / 闸门 / 计数 / 时钟
    /// 全是实例内部状态，两个实例互不影响。这正是旧实现做不到的事——8 个进程级
    /// cell 让任意两个用例互相踩，只能靠 `test_lock()` 串行。
    #[test]
    fn instances_do_not_share_state() {
        let (a, a_clock) = detached();
        let (b, _b_clock) = detached();

        a.enqueue(op(WriteKind::Update, "local-a"));
        a.mark_create_inflight("local-inflight");
        a.close_gate(Some(Duration::from_secs(60)));

        assert_eq!(a.status().pending, 1);
        assert_eq!(b.status().pending, 0, "b 的队列不受 a 影响");
        assert!(a.has_pending_create("local-inflight"));
        assert!(!b.has_pending_create("local-inflight"), "在途标记不跨实例");
        assert!(a.paused());
        assert!(!b.paused(), "闸门不跨实例");

        // 丢弃计数也不共享：b 丢一条，a 的计数不动。
        let mut victim = op(WriteKind::Update, "local-b-bad");
        victim.attempts = MAX_ATTEMPTS - 1;
        b.requeue(victim, false);
        assert_eq!(b.dropped_total(), 1);
        assert_eq!(a.dropped_total(), 0, "a 的计数不受 b 影响");

        // 时钟各自独立：推进 a 的假钟只让 a 的闸门到期。
        a_clock.advance(Duration::from_secs(61));
        assert!(!a.paused(), "a 的闸门按自己的钟到期");
        assert_eq!(a.status().pending, 1, "读状态不该改动队列");
        assert!(b.queued().is_empty(), "b 的队列始终是空的");
    }

    /// 取批 / 重排：按入队顺序取出、出队即留崩溃恢复副本（在途），失败重排必须
    /// 复用同一个 uuid（sync 幂等的唯一凭据）。
    #[test]
    fn take_batch_moves_ops_to_inflight_and_requeue_puts_them_back() {
        let (queue, _clock) = detached();
        queue.enqueue(op(WriteKind::Update, "local-1"));
        queue.enqueue(op(WriteKind::Update, "local-2"));

        let batch = queue.take_batch();
        assert_eq!(
            batch
                .iter()
                .map(|o| o.local_id.as_str())
                .collect::<Vec<_>>(),
            vec!["local-1", "local-2"],
            "按入队顺序取批"
        );
        assert!(queue.queued().is_empty(), "取出即出队");
        assert_eq!(queue.inflight().len(), 2, "已取出的批次必须留在途副本");
        assert_eq!(queue.status().pending, 0);

        // 发送失败（瞬时）→ 原样回队，不消耗重试预算。
        let uuids: Vec<String> = batch.iter().map(|o| o.uuid.clone()).collect();
        for o in &batch {
            queue.requeue(o.clone(), true);
        }
        queue.clear_inflight_batch();
        let queued = queue.queued();
        assert_eq!(queued.len(), 2);
        assert_eq!(
            queued.iter().map(|o| o.uuid.clone()).collect::<Vec<_>>(),
            uuids,
            "重排必须复用同一 uuid"
        );
        assert!(
            queued.iter().all(|o| o.attempts == 0),
            "瞬时失败不递增 attempts"
        );
        assert!(queue.inflight().is_empty(), "结论落定后在途副本清空");
    }

    /// 写穿（P1-03）：入队 / 取批 / 重排 / 放行都各写一份快照，且最后落库的
    /// 一定是最新快照——「DB 是权威副本」这条承诺全靠它。
    #[test]
    fn every_structural_change_writes_through_outbox() {
        let clock = TestClock::new();
        let outbox = Arc::new(RecordingOutbox::default());
        let queue = queue_with(Arc::clone(&clock), Arc::clone(&outbox) as Arc<dyn Outbox>);

        queue.enqueue(op(WriteKind::Update, "local-w"));
        assert_eq!(outbox.count(), 1, "入队即写穿");

        let batch = queue.take_batch();
        assert_eq!(outbox.count(), 2, "取批要连在途副本一起落库");
        assert!(outbox.last()[0].inflight, "最后一行为在途副本");

        queue.requeue(batch[0].clone(), true);
        assert_eq!(
            outbox.last().len(),
            2,
            "回队时在途副本还没清（崩溃点仍按 pending 重发同一 uuid）"
        );
        queue.clear_inflight_batch();
        queue.persist();
        let last = outbox.last();
        assert_eq!(last.len(), 1, "清在途并写穿后，库中只剩真正还欠着的 op");
        assert_eq!(last[0].local_id, "local-w");
        assert!(!last[0].inflight, "重排后的 op 不再算在途");
    }

    /// R5-02：发送侧删除闸只剔除 Delete（不连带压住同批普通写），并回报条数。
    #[test]
    fn send_side_delete_gate_filters_only_delete() {
        let batch = vec![
            op(WriteKind::Update, "gate-a"),
            op(WriteKind::Delete, "gate-b"),
            op(WriteKind::Close, "gate-c"),
        ];
        let (kept, skipped) = filter_by_gates(&batch, true);
        assert_eq!(skipped, 0, "删除闸开着就原样外发");
        assert_eq!(kept.len(), 3);

        let (kept, skipped) = filter_by_gates(&batch, false);
        assert_eq!(skipped, 1, "删除闸关着 → Delete 计入 skipped_total");
        assert_eq!(kept.len(), 2);
        assert!(
            kept.iter().all(|o| o.kind != WriteKind::Delete),
            "Delete 不得外发"
        );
    }

    /// 命令名映射：四种操作各自对应 sync 命令。
    #[test]
    fn command_names() {
        assert_eq!(WriteKind::Create.as_command(), "item_add");
        assert_eq!(WriteKind::Update.as_command(), "item_update");
        assert_eq!(WriteKind::Close.as_command(), "item_close");
        assert_eq!(WriteKind::Uncomplete.as_command(), "item_uncomplete");
        assert_eq!(WriteKind::Delete.as_command(), "item_delete");
    }
}
