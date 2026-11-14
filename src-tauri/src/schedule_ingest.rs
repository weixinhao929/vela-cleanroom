//! 外部日程摄取的接收端（docs/specs/schedule-ingest.md §5）。
//!
//! 只保管「待确认计划」与「最终处置结果」两样东西，落盘一律交前端：
//!  - `POST /api/ingest/plan`（push_server.rs 路由）→ 登记计划 → emit
//!    `ingest:plan` 给设置窗与**全部 widget-\* 窗**（通知中心可能挂在任意屏；
//!    不含远程页 webview）；
//!  - 草稿不弹模态框（桌面层是沉底+点击穿透窗口，模态层在里面既看不见也点不到），
//!    而是进**通知中心**当一条待确认消息：通知中心打开时拉 [`list_pending`]
//!    渲染可编辑清单（逐条勾选剔除 / 改学期参数），点同意 → [`emit_apply`]
//!    把最终条目投给主小组件窗落盘；点不同意直接回执 discarded；
//!  - 落盘窗写完经 `commit_ingest_plan` 命令回执 → 按 planId 记录处置
//!    （写入 / 跳过条数、失败原因），供 `POST /api/ingest/commit` 查询；
//!  - `GET /api/ingest/schema` 回本文件的 [`SCHEMA_JSON`]：调用方自己拉格式；
//!  - `GET /api/ingest/guide` 回 [`GUIDE_MD`]：调用方自己拉**用法说明**（token 位置、
//!    端点清单、投递/轮询流程、错误对照）。两个端点合起来让「给个端口」即可接入——
//!    格式与说明都从服务自取，用户不必人工把规格或提示词转述给 Agent。
//!
//! 为什么不在这里落盘：`course` / `event` 的权威源在前端 localStorage
//! （规格 §4），Rust 直写镜像会被下一次 hydrate 覆盖，也破坏单一事实来源。
//!
//! 时钟口径：TTL 判定用进程内单调毫秒（`monotonic_ms`），对外回显的
//! `expiresAt` 才用墙上时钟 epoch 毫秒——单调量不可注入测试，墙上量会跳。

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

/// Rust → 窗口：待确认计划（载荷 [`IngestPlanPayload`]）。
pub const EVENT_INGEST_PLAN: &str = "ingest:plan";
/// Rust → 主小组件窗：人工确认后的最终条目，请落盘（载荷 [`IngestApplyPayload`]）。
pub const EVENT_INGEST_APPLY: &str = "ingest:apply";

/// 计划有效期（规格 §6：无窗口消费时过期作废，不写入）。审阅入口在通知中心，
/// 用户可能过几小时才回来看，故放宽到 24h——早期 5 分钟会让「回头再看」时
/// 草稿已经作废，等于逼用户守在屏幕前。
const PLAN_TTL: Duration = Duration::from_secs(24 * 3600);
/// 已完结计划的保留时长（供调用方轮询结果，到期清出）。
///
/// 必须 ≥ PLAN_TTL：batchId 幂等只在「计划还在」期间成立，若已完结的保留期
/// 短于待确认期，调用方按接入说明「410 → 重投」行事会把**已消费**的批次当成
/// 新草稿复活（用户二次确认、日程二次写入）。与待确认同长后，24h 内的同
/// batchId 重投恒为幂等回放（`done_retention_covers_idempotency_window` 锁定）。
const DONE_TTL: Duration = Duration::from_secs(24 * 3600);
/// 计划表容量上限（超出丢最早登记的）。
const PLAN_CAP: usize = 64;

/// 批次形状的自描述（`GET /api/ingest/schema` 的响应体）。
///
/// 编译期嵌入 `docs/specs/ingest-schema.json`——与前端 zod 契约同源同文件，
/// 前端 `src/domain/schedule-ingest.test.ts` 用同一份文件做一致性校验，避免
/// 「端点宣称的格式」和「真正校验的格式」各改各的（单一事实来源）。
pub const SCHEMA_JSON: &str = include_str!("../../docs/specs/ingest-schema.json");

/// Agent 接入说明（`GET /api/ingest/guide` 的响应体）。
///
/// 编译期嵌入 `docs/specs/ingest-guide.md`。与 [`SCHEMA_JSON`] 的分工：
/// schema 回答「字段长什么样」，本文件回答「整条链路怎么用」——token 在哪个文件、
/// 有哪几个端点、投递与轮询怎么走、错误码怎么对照。外部 Agent 拉这一个端点即可
/// 自助接入，不必由用户把提示词人工塞进它的上下文。
pub const GUIDE_MD: &str = include_str!("../../docs/specs/ingest-guide.md");

/// 发给窗口的计划载荷。`items` 原样透传：条目级校验与归一化的单一事实来源
/// 是前端 `src/domain/schedule-ingest.ts` 的 zod 契约，Rust 不重复实现。
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IngestPlanPayload {
    pub plan_id: String,
    pub batch_id: String,
    pub source: String,
    pub timezone: String,
    pub timetable: Option<serde_json::Value>,
    pub items: serde_json::Value,
    /// 全量 items 的完整性凭证（第十一轮审查 P1-Q4）。
    ///
    /// 登记时由 [`items_digest`] 算出，随计划下发；前端在 apply 时**原样回传**，
    /// Rust 比对以确保「用户同意的那一批」与「登记时的那一批」是同一批数据。
    /// 只挡偷换、不约束部分确认——前端本就允许剔除条目后再同意，逐值比对会
    /// 把合法的部分确认误判为偷换。
    pub items_digest: String,
    /// 墙上时钟 epoch 毫秒，供调用方显示「几分钟内确认」。
    pub expires_at: u64,
}

/// 全量 items 的摘要（第十一轮审查 P1-Q4）。
///
/// `pub` 是因为内建镜像通道（`todoist.rs` 的 confirm-gate 关闭分支）直接构造
/// `IngestApplyPayload` 而不经过登记流程，需要同一口径自算摘要。
///
/// 选 SHA-256 而非 `to_string()` 比对：载荷可达 1MB（`INGEST_BODY_LIMIT`），
/// 每次 apply 都序列化两遍做字符串比较在长文本上是 O(n) 分配 + 分配 2MB 临时串；
/// 摘要只需固定 64 字节，且抗碰撞性足够（这里防的是误用与篡改，不是密码学攻击）。
///
/// 用紧凑写法（紧凑 JSON，非 `{:#?}` 的 Debug 美化）：Debug 输出会带换行与引号
/// 转义，既慢又会引入格式漂移。
pub fn items_digest_of(items: &serde_json::Value) -> String {
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    h.update(items.to_string().as_bytes());
    format!("{:x}", h.finalize())
}

/// 计划最终处置（前端回执写入，调用方轮询读取）。
///
/// R10-P2-13：回执从 `listen_any` 事件面改为 `commit_ingest_plan` 命令面
/// （命令的 `window` 参数可过 `require_trusted` 闸，事件面的 `Event` 不携带
/// 来源 label，等于向 web-preview 远程页开放伪造入口），故这里需要 Deserialize。
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IngestOutcome {
    pub plan_id: String,
    pub batch_id: String,
    /// committed（已写入）/ discarded（用户取消）/ rejected（批次级校验失败）。
    pub status: String,
    pub written: u32,
    pub skipped: u32,
    pub error: String,
}

/// 批次信封（push_server 校验后的最小字段集）。
#[derive(Clone, Debug, PartialEq)]
pub struct IngestEnvelope {
    pub source: String,
    pub batch_id: String,
    pub timezone: String,
    pub timetable: Option<serde_json::Value>,
    pub items: serde_json::Value,
}

/// 人工确认后投给主小组件窗的落盘载荷：`items` / `timetable` 是用户在通知中心
/// 改过的最终版本（前端已按 zod 契约归一化），Rust 只做转发不做解释。
///
/// 带 `source` 不是转发所需，而是让落盘窗口能用同一份 zod 契约复核整批
/// （跨了一次 JSON 往返，口径仍唯一，见 `applyPayloadToBatch`）。
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IngestApplyPayload {
    pub plan_id: String,
    pub batch_id: String,
    pub source: String,
    pub timezone: String,
    pub timetable: Option<serde_json::Value>,
    pub items: serde_json::Value,
    /// 用户在确认卡上逐条勾选要外发到 Todoist 的条目下标（相对 `items`）。
    ///
    /// 纯透传：Rust 不解释它，由落盘窗按通道语义消费（外部投递通道 → 新建
    /// 待办额外投 Create；内建镜像通道 `todoist` → 忽略，远端才是权威）。
    /// 之所以必须走线协议：确认发生在通知中心窗（可能挂在任意屏），落盘在
    /// 主小组件窗，两者不是同一个渲染进程。`#[serde(default)]` 兼容缺省，
    /// 旧载荷或非本版本的窗口发来的请求按「不外发」处置（保守方向）。
    #[serde(default)]
    pub sync_to_todoist: Vec<usize>,
    /// 登记时下发的全量 items 摘要，原样回传（第十一轮审查 P1-Q4）。
    ///
    /// `#[serde(default)]` 兼容缺省：旧窗口发来的载荷没有这个字段时为空串，
    /// 与计划摘要必然不等 → 判 Unknown（保守方向：宁可让旧版窗口的确认失败，
    /// 也不能让它在缺少内容绑定的情况下落盘）。窗口与 Rust 同版本发布，实际不会
    /// 走到这条路径。
    #[serde(default)]
    pub items_digest: String,
    /// 落盘窗是否需要回执（`commit_ingest_plan`），由 **Rust 按投递通道**决定。
    ///
    /// P1-02：此前落盘窗用 `payload.source === "todoist"` 推断「这是直投、没有
    /// 计划要释放」，但确认门路径的载荷同样是 `source: "todoist"`——于是确认门
    /// 下同意一次，落盘窗跳过回执，计划永远是 `Fresh`，下一轮 diff 又把这批重投
    /// 一遍（基线不推进，用户反复收到同一张待确认卡）。`source` 表示数据来源，
    /// 不表示投递通道，不能兼作语义判据。
    ///
    /// - 确认门路径（[`apply_ingest_plan`] 的 `Fresh` 分支）→ 强制 `true`；
    /// - 直投路径（`todoist.rs::deliver`，确认门关闭）→ `false`，没有计划可释放。
    ///
    /// `#[serde(default)]`：旧窗口发来的载荷缺这个字段时为 false。窗口与 Rust
    /// 同版本发布，实际不会混跑；缺省值取「不回执」是与旧行为一致的保守方向
    /// （旧前端的 source 判断也正是跳过 todoist）。
    #[serde(default)]
    pub commit_required: bool,
}

struct Plan {
    payload: IngestPlanPayload,
    /// 登记时刻（单调毫秒）。
    created: u64,
    outcome: Option<IngestOutcome>,
    /// 完结时刻（单调毫秒）。
    finished: Option<u64>,
}

/// 计划表（**进程内存**，R10-P3 明示：应用重启后全部未决草稿与已完结结果
/// 一并作废，轮询方得 410 需重新投递——规格 §6「重启语义」行）。
#[derive(Default)]
struct Store {
    plans: HashMap<String, Plan>,
    /// batchId → planId（幂等键，规格 §6「重复提交同一批次」）。
    by_batch: HashMap<String, String>,
}

/// 查询结果：待人工确认 / 已完结 / 不存在或已过期。
#[derive(Debug, PartialEq)]
pub enum Lookup {
    Pending(IngestPlanPayload),
    Done(IngestOutcome),
    Unknown,
}

/// apply 的状态闸结果（R10-P1-2 / P2-12）。
#[derive(Debug, PartialEq)]
pub enum ApplyDecision {
    /// 待确认：可以投递。
    Fresh,
    /// 已完结：回放既有结果，不得二次落盘。
    Done(IngestOutcome),
    /// 计划不存在或已过期（TTL 到点 / 重启后内存态丢失）。
    Unknown,
}

/// 回执落库结果（R10-P3：首次生效，重复回执不覆盖）。
#[derive(Debug, PartialEq)]
pub enum FinishResult {
    /// 首次记录成功。
    Recorded,
    /// 计划已完结（幂等重投）：保留首次结果。
    AlreadyDone,
    /// 计划不存在或已过期。
    Unknown,
}

fn store() -> &'static Mutex<Store> {
    static S: OnceLock<Mutex<Store>> = OnceLock::new();
    S.get_or_init(|| Mutex::new(Store::default()))
}

/// 进程内单调毫秒（不受系统时间调整影响，可注入测试）。
fn monotonic_ms() -> u64 {
    static BASE: OnceLock<Instant> = OnceLock::new();
    BASE.get_or_init(Instant::now).elapsed().as_millis() as u64
}

fn epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// batch 索引只留仍活着的计划（过期/淘汰后清出死键，同 id 重投拿新计划）。
fn clean_batch_index(s: &mut Store) {
    let Store { plans, by_batch } = s;
    by_batch.retain(|_, id| plans.contains_key(id));
}

/// 过期清理：未完结计划按 PLAN_TTL 判过期，已完结按 DONE_TTL 保留；同步清出
/// batch 索引中已失效的键。容量封顶不在这里做——它必须在插入**前**完成，见
/// [`register_in`]（插入后裁剪在同毫秒登记时可能误删刚登记的计划）。
fn prune(s: &mut Store, now: u64) {
    let plan_ttl = PLAN_TTL.as_millis() as u64;
    let done_ttl = DONE_TTL.as_millis() as u64;
    s.plans.retain(|_, p| match p.finished {
        Some(t) => now.saturating_sub(t) < done_ttl,
        None => now.saturating_sub(p.created) < plan_ttl,
    });
    clean_batch_index(s);
}

fn register_in(s: &mut Store, env: IngestEnvelope, now: u64) -> (IngestPlanPayload, bool) {
    prune(s, now);
    // 摘要先算：替换分支会把 `env.items` move 进 payload。
    let digest = items_digest_of(&env.items);
    if let Some(id) = s.by_batch.get(&env.batch_id).cloned() {
        if let Some(p) = s.plans.get_mut(&id) {
            // 幂等的判据是「同批次 **且** 同内容」，不是只看 batchId。
            // 只看 batchId 时，内建镜像通道（Todoist，恒定 batchId）的第二批
            // 变更会命中旧计划、被回放成首批 payload，而调用方仍收到「已交付」
            // → 基线推进 → 新变更永久丢失（P0-1）。
            if p.payload.items_digest == digest {
                return (p.payload.clone(), true);
            }
            if p.outcome.is_none() {
                // 待确认期间内容变了：原位刷新这一条计划（保留 plan_id，通知中心
                // 按 planId 去重、卡片内容随事件刷新），而不是回放旧载荷。
                // 旧内容从未落盘，故被覆盖不构成数据丢失；新载荷是相对「已同步
                // 基线」的完整 diff，覆盖面只增不减。
                p.payload.timezone = env.timezone;
                p.payload.timetable = env.timetable;
                p.payload.items = env.items;
                p.payload.items_digest = digest;
                p.payload.expires_at = epoch_ms() + PLAN_TTL.as_millis() as u64;
                p.created = now;
                let payload = p.payload.clone();
                return (payload, false);
            }
            // 已完结且内容不同 = 新的一批：落到下面新建计划（by_batch 改指新
            // plan_id）。24h 内同 batchId **同内容** 的重投仍走上面的幂等回放，
            // 接入约定「410 → 重投」不受影响。
        }
    }
    // 容量封顶：满员时先淘汰最旧一条再插入。若改成插入后再裁剪，
    // 同一毫秒登记的多条 created 相同，稳定排序退化为 HashMap 迭代序，可能
    // 把刚登记的计划裁掉；先腾位则新计划必然存活。
    //
    // R10-P3：优先淘汰最旧的**未完结**计划——已完结计划在 DONE_TTL 内是
    // batchId 幂等回放的依据（接入约定「410 → 重投」依赖它），被容量淘汰
    // 会把已消费的批次复活成新草稿（用户二次确认、日程二次写入）。全是
    // 已完结时才退化为淘汰最旧，容量总要腾出来。
    if s.plans.len() >= PLAN_CAP {
        let victim = s
            .plans
            .iter()
            .filter(|(_, p)| p.outcome.is_none())
            .min_by_key(|(_, p)| p.created)
            .or_else(|| s.plans.iter().min_by_key(|(_, p)| p.created))
            .map(|(k, _)| k.clone());
        if let Some(oldest) = victim {
            s.plans.remove(&oldest);
        }
    }
    let plan_id = uuid::Uuid::new_v4().simple().to_string();
    let payload = IngestPlanPayload {
        plan_id: plan_id.clone(),
        batch_id: env.batch_id.clone(),
        source: env.source,
        timezone: env.timezone,
        timetable: env.timetable,
        items: env.items,
        items_digest: digest,
        expires_at: epoch_ms() + PLAN_TTL.as_millis() as u64,
    };
    s.by_batch.insert(env.batch_id, plan_id.clone());
    s.plans.insert(
        plan_id,
        Plan {
            payload: payload.clone(),
            created: now,
            outcome: None,
            finished: None,
        },
    );
    // 上一步的手工淘汰在 prune 之后，需再清一次 batch 索引。
    clean_batch_index(s);
    (payload, false)
}

fn lookup_in(s: &Store, plan_id: &str) -> Lookup {
    match s.plans.get(plan_id) {
        None => Lookup::Unknown,
        Some(p) => match &p.outcome {
            Some(o) => Lookup::Done(o.clone()),
            None => Lookup::Pending(p.payload.clone()),
        },
    }
}

/// apply 状态闸：计划是否可投递（R10-P1-2 / P2-12）。
///
/// 通知中心可同时挂多块屏的 widget 窗，A 窗同意后 B 窗的卡片不会消失
/// （无事件驱动 B 刷新）：没有这道闸，B 窗再点一次就是二次落盘。
///
/// P3-1（纵深防御）：一并断言载荷的 `batchId` / `source` 与已登记计划一致。
/// 状态闸原本只看 `plan_id`，理论上受信任窗口可以拿一个合法 planId 配任意
/// items/source 投递；source 又是 task 条目的 id 前缀（`mirrorId`），冒名会落进
/// 他人的镜像命名空间。当前三道闸门（trusted_window 只放自家本地窗、
/// web-preview 已排除）已使该路径不可利用，故这是缺失的第二层而非现存漏洞。
///
/// 第十一轮审查 P1-Q4 补齐第三层：**内容绑定**。此前只比对 `batchId` /
/// `source` 两个身份字段，而 `items`（真正的数据）与 `timezone` 完全不校验 ——
/// 任何拿到合法 planId 的受信窗口都能把 A 批次的「用户已同意」套在 B 批次的
/// 数据上，用户看到的确认卡与实际落盘内容不一致。纵深防御的标准是身份 + 内容
/// 双绑定，故这里补上 items / timezone / timetable 的等值断言。
///
/// 比对口径：直接比 `serde_json::Value` 的结构相等（`==`），而非字符串化后比。
/// 前端 zod 已把两侧都归一成同构对象，故结构相等即语义相等；且避免序列化键序
/// 差异（`serde_json` 的 Map 默认为有序 BTreeMap，`to_string` 输出稳定，但结构
/// 比对不依赖这一实现细节，更稳）。
///
/// R4-21 再补第四层：**内容包含性**——`itemsDigest` 只绑定「哪一批登记过」，
/// 通过后 apply 携带的 `items` 仍是任意超集（可自造条目），见
/// [`items_are_subset`]。
/// R4-21：apply.items 必须是登记批次 items 的**多重集子集**（逐条消费，不能
/// 用同一条重复冒充多条）。非数组形状保持兼容语义（视为空子集），真正的
/// 形状校验在 zod 落盘侧。
fn items_are_subset(applied: &serde_json::Value, registered: &serde_json::Value) -> bool {
    let Some(applied) = applied.as_array() else {
        return true;
    };
    let Some(registered) = registered.as_array() else {
        return applied.is_empty();
    };
    /* 前端 zod 会给条目补默认字段（weeksLabel/location/teacher 等），严格
    结构相等会把合法的部分确认误判成偷换；这里只要求「登记过的字段全部
    等值」，忽略 apply 侧新增的默认键。新增条目仍因找不到匹配项被拒。 */
    fn matches(applied: &serde_json::Value, registered: &serde_json::Value) -> bool {
        fn same_field(key: &str, a: &serde_json::Value, r: &serde_json::Value) -> bool {
            /* zod 会把 weeks 排序去重；按集合比较，避免合法的归一化被当成
            内容偷换。其它字段（name/kind/externalId 等）仍严格等值。 */
            if key == "weeks" {
                if let (Some(aa), Some(rr)) = (a.as_array(), r.as_array()) {
                    let mut aa: Vec<i64> = aa.iter().filter_map(|v| v.as_i64()).collect();
                    let mut rr: Vec<i64> = rr.iter().filter_map(|v| v.as_i64()).collect();
                    if aa.len() == a.as_array().map_or(0, Vec::len)
                        && rr.len() == r.as_array().map_or(0, Vec::len)
                    {
                        aa.sort_unstable();
                        aa.dedup();
                        rr.sort_unstable();
                        rr.dedup();
                        return aa == rr;
                    }
                }
            }
            a == r
        }
        match (applied.as_object(), registered.as_object()) {
            (Some(a), Some(r)) => r
                .iter()
                .all(|(k, v)| a.get(k).is_some_and(|av| same_field(k, av, v))),
            _ => applied == registered,
        }
    }
    let mut used = vec![false; registered.len()];
    for item in applied {
        let Some(idx) = registered
            .iter()
            .enumerate()
            .find(|(i, r)| !used[*i] && matches(item, r))
            .map(|(i, _)| i)
        else {
            return false;
        };
        used[idx] = true;
    }
    true
}

fn begin_apply(s: &Store, payload: &IngestApplyPayload) -> ApplyDecision {
    match s.plans.get(&payload.plan_id) {
        None => ApplyDecision::Unknown,
        Some(p) => {
            // 身份：批次与来源（source 兼作 task 的 id 命名空间前缀）。
            if p.payload.batch_id != payload.batch_id || p.payload.source != payload.source {
                return ApplyDecision::Unknown;
            }
            // 内容绑定（第十一轮审查 P1-Q4）。**不能**直接比对 `items`：前端
            // 允许用户在确认卡上逐条剔除后再同意（`acceptPlan` 收到的是
            // keptIdx 子集，`timetable` 也可被编辑），逐值比对会把所有正常的
            // 「部分确认」判成偷换而误伤产品功能。
            //
            // 正确口径是校验**批次完整性凭证**：`itemsDigest` 由登记时对全量
            // items 算出并随计划下发，前端原样回传。受信窗口若要偷换数据，必须
            // 同时改掉 items 与 digest —— 而 digest 只在登记那一刻由 Rust 写死，
            // 窗口无从伪造。这样既堵住「A 批次确认套 B 批次数据」，又不约束
            // 用户合法的部分确认。
            if payload.items_digest != p.payload.items_digest {
                return ApplyDecision::Unknown;
            }
            // R4-21：内容侧的包含性校验——apply 只能落「登记过的那几条」，
            // 不能凭空追加条目（digest 只绑批次，挡不住超集）。
            if !items_are_subset(&payload.items, &p.payload.items) {
                log::warn!(
                    "ingest: apply items are not a subset of the registered batch (plan {})",
                    payload.plan_id
                );
                return ApplyDecision::Unknown;
            }
            match &p.outcome {
                Some(o) => ApplyDecision::Done(o.clone()),
                None => ApplyDecision::Fresh,
            }
        }
    }
}

/// 记录前端回执；**仅首次生效**（R10-P3）。
///
/// 重复回执（双点 / 丢回执后重试）不覆盖已完结的 outcome、不重置保留期——
/// 否则僵尸 pending 被二次消费时，第一次的真实统计会被第二次（可能残缺
/// 或伪造的）回执盖掉。计划不存在或已过期返回 [`FinishResult::Unknown`]。
fn finish_in(s: &mut Store, outcome: IngestOutcome, now: u64) -> FinishResult {
    prune(s, now);
    match s.plans.get_mut(&outcome.plan_id) {
        None => FinishResult::Unknown,
        Some(p) => match p.outcome {
            Some(_) => FinishResult::AlreadyDone,
            None => {
                p.outcome = Some(outcome);
                p.finished = Some(now);
                FinishResult::Recorded
            }
        },
    }
}

/// 登记待确认计划；同 batchId **且同内容**重复提交返回同一计划（`reused = true`）。
///
/// 同 batchId 但内容不同：待确认计划被原位刷新（同一 `planId`，新 payload），
/// 已完结计划则另建一条新计划——否则恒定 batchId 的调用方（Todoist 镜像）
/// 第二批变更会被幂等回放吞掉（P0-1）。
pub fn register(env: IngestEnvelope) -> (IngestPlanPayload, bool) {
    let now = monotonic_ms();
    let mut s = store().lock().unwrap_or_else(|p| p.into_inner());
    register_in(&mut s, env, now)
}

/// 查询计划状态（顺带清理过期项）。
pub fn lookup(plan_id: &str) -> Lookup {
    let now = monotonic_ms();
    let mut s = store().lock().unwrap_or_else(|p| p.into_inner());
    prune(&mut s, now);
    lookup_in(&s, plan_id)
}

/// 待人工确认的计划（按登记先后排序，顺带清理过期项）。
///
/// 通知中心打开时主动拉取，不能只靠 `ingest:plan` 事件：草稿到达的那一刻
/// 设置窗很可能压根没开（应用常态是「托盘 + 桌面层」），事件无人接收。
pub fn list_pending() -> Vec<IngestPlanPayload> {
    let now = monotonic_ms();
    let mut s = store().lock().unwrap_or_else(|p| p.into_inner());
    list_pending_in(&mut s, now)
}

fn list_pending_in(s: &mut Store, now: u64) -> Vec<IngestPlanPayload> {
    prune(s, now);
    let mut pending: Vec<(u64, IngestPlanPayload)> = s
        .plans
        .values()
        .filter(|p| p.outcome.is_none())
        .map(|p| (p.created, p.payload.clone()))
        .collect();
    pending.sort_by_key(|(created, _)| *created);
    pending.into_iter().map(|(_, p)| p).collect()
}

/// 记录前端回执（命令面，见 [`commit_ingest_plan`]）。
pub fn finish(outcome: IngestOutcome) -> FinishResult {
    let now = monotonic_ms();
    let mut s = store().lock().unwrap_or_else(|p| p.into_inner());
    finish_in(&mut s, outcome, now)
}

/// emit 计划给设置窗与**全部 widget-\* 窗口**：草稿在通知中心当一条待确认
/// 消息出现，而通知中心小组件 / dock 面板可能挂在任意一块屏的 widget 窗里，
/// 只投主窗会让其余屏的清单不刷新（用户得等下次重开通知中心才看得到）。
///
/// 仍然 emit_filter 而不 app.emit：载荷含用户的课表 / 日程内容，不能投给
/// web-preview 这类远程页 webview（同族敏感事件一律定向，见 API.md §3）。
/// 「来了」提示只有主小组件窗消费（`ScheduleIngestHost` 挂 `isPrimaryWidgetWindow`
/// 闸），故不担心多窗重复弹。
pub fn emit_plan(app: &AppHandle, payload: &IngestPlanPayload) {
    let _ = app.emit_filter(EVENT_INGEST_PLAN, payload, |win| match win {
        tauri::EventTarget::WebviewWindow { label }
        | tauri::EventTarget::Webview { label }
        | tauri::EventTarget::Window { label }
        | tauri::EventTarget::AnyLabel { label } => {
            label == "settings" || label.starts_with("widget-")
        }
        _ => false,
    });
}

/// 把人工确认后的最终条目定向投给主小组件窗落盘（唯一写者，多窗口会重复写）。
///
/// 返回 false = 没有任何 widget 窗可落盘（层未运行 / 全部屏被拔的瞬间），
/// 调用方据此提示用户，而不是让草稿静默消失。
pub fn emit_apply(app: &AppHandle, payload: &IngestApplyPayload) -> bool {
    let Some(label) = crate::windows::primary_widget_label(app) else {
        log::warn!("schedule_ingest: 无 widget 窗口可落盘（桌面层未运行？）");
        return false;
    };
    match app.emit_to(label.as_str(), EVENT_INGEST_APPLY, payload) {
        Ok(()) => {
            log::info!(
                "schedule_ingest: 计划 {} 转交 {label} 落盘",
                payload.plan_id
            );
            true
        }
        Err(e) => {
            log::warn!("schedule_ingest: 投递落盘事件失败（{label}）: {e}");
            false
        }
    }
}

/// 确认门路径的投递载荷：**无条件**把 `commit_required` 置 true（P1-02）。
///
/// 抽成纯函数有两个目的：
///  1. 落盘窗只读 `commitRequired`，不必再猜 `source` / `planId` 前缀；
///  2. 调用方（前端）即使传了 `commitRequired: false` 也无效——回执义务由
///     Rust 按「有没有登记过计划」决定，不由窗口自述（否则受信窗口可以自称
///     直投来跳过回执，把计划永久挂在 `Fresh`）。
fn outbound_apply(payload: &IngestApplyPayload) -> IngestApplyPayload {
    IngestApplyPayload {
        commit_required: true,
        ..payload.clone()
    }
}

/// 摄取命令面的窗口闸门（P2-11）。
///
/// 与 [`emit_plan`] / [`emit_apply`] 的投递目标集合对齐：草稿只投给
/// `settings` 与全部 `widget-*` 窗，因此也只有这两类窗能拉取草稿、能替用户
/// 给出终态。此前三条命令用 `require_trusted`（含 `snip` / `taskbar-net`）：
/// 截图浮层与零交互网速条可读到最多 64 条草稿全文（含 items / timezone /
/// itemsDigest），也可抢先回执——`finish_in` 只认首次，用户真实回答会被
/// `AlreadyDone` 吞掉，草稿内容与统计数据都停留在伪造值上。
const INGEST_CAP: crate::Cap = crate::Cap::Ui;

/// 前端回执（R10-P2-13：命令面，替代原 `listen_any` 事件监听）。
///
/// 事件面的 `Event` 不携带来源窗口 label，`listen_any` 等于对全部 webview
/// （含加载远程页的 web-preview）开放伪造入口——恶意页可窃听真实 planId 后
/// 重放伪造的 `discarded` / 残缺统计。命令面的 `window` 参数可过能力档闸门
/// （[`INGEST_CAP`]），与本仓其余敏感 IPC 同口径。
///
/// 仅首次生效（[`finish`]）：重复回执保留首次结果。
#[tauri::command]
pub fn commit_ingest_plan(window: tauri::Window, payload: IngestOutcome) -> Result<(), String> {
    crate::require_cap(&window, INGEST_CAP)?;
    if !matches!(
        payload.status.as_str(),
        "committed" | "discarded" | "rejected"
    ) {
        return Err(format!("ingest: 非法回执状态 {:?}", payload.status));
    }
    match finish(payload.clone()) {
        FinishResult::Recorded => log::info!(
            "schedule_ingest: 计划 {} → {}（写入 {} / 跳过 {}）",
            payload.plan_id,
            payload.status,
            payload.written,
            payload.skipped
        ),
        // 幂等重投（双点 / 丢回执后重试）：保留首次结果，不算错误。
        FinishResult::AlreadyDone => {
            log::debug!(
                "schedule_ingest: 计划 {} 回执重复，保留首次结果",
                payload.plan_id
            )
        }
        // 计划过期 / 不存在（含确认门关时 Todoist 直投路径的无计划回执）。
        FinishResult::Unknown => {
            log::debug!(
                "schedule_ingest: 回执对应计划不存在或已过期（{}）",
                payload.plan_id
            )
        }
    }
    Ok(())
}

/// 待人工确认的外部日程计划（通知中心打开时主动拉取渲染可编辑清单）。
///
/// 必须主动拉而不是只等 `ingest:plan`：草稿到达的那一刻通知中心很可能压根
/// 没开（应用常态是「托盘 + 桌面层」），事件无人接收就永远看不到待确认项。
#[tauri::command]
pub fn list_pending_ingest_plans(window: tauri::Window) -> Result<Vec<IngestPlanPayload>, String> {
    crate::require_cap(&window, INGEST_CAP)?;
    Ok(list_pending())
}

/// apply 的处置结果（前端据此决定提示文案与卡片去留）。
#[derive(Serialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum ApplyResult {
    /// 已投递给主小组件窗（写路径幂等，重投安全）。
    Applied,
    /// 计划已完结：回放状态，不得二次落盘。
    AlreadyDone { status: String },
    /// 计划不存在或已过期。
    Unknown,
    /// 没有可落盘的窗口（桌面层未运行）：保留草稿。
    NoWindow,
}

/// 人工确认后的最终条目：转交主小组件窗落盘（唯一写者，见 [`emit_apply`]）。
///
/// R10-P1-2：原实现 `Ok(emit_apply(...))` 的 `true` 只代表「事件已投递」，
/// 不保证被消费——主窗 webview 未加载完 / 窗口在投递间被销毁时写入丢失，
/// UI 却已提示成功并移除卡片（假成功）；commit 再丢失则计划永挂 pending，
/// 用户再点即二次写入。现加状态闸：
///  - 已完结 → 回放状态（多窗双点的第二窗走这里）；
///  - 已过期 → Unknown（卡片移除，提示重新投递）；
///  - 待确认 → 投递；无窗口可写时明确返回 NoWindow 保留草稿。
#[tauri::command]
pub fn apply_ingest_plan(
    window: tauri::Window,
    app: AppHandle,
    payload: IngestApplyPayload,
) -> Result<ApplyResult, String> {
    crate::require_cap(&window, INGEST_CAP)?;
    let now = monotonic_ms();
    let decision = {
        let mut s = store().lock().unwrap_or_else(|p| p.into_inner());
        prune(&mut s, now);
        begin_apply(&s, &payload)
    };
    match decision {
        ApplyDecision::Done(o) => Ok(ApplyResult::AlreadyDone { status: o.status }),
        ApplyDecision::Unknown => Ok(ApplyResult::Unknown),
        // P1-02：登记路径一律要求回执（见 [`outbound_apply`]）。
        ApplyDecision::Fresh => Ok(if emit_apply(&app, &outbound_apply(&payload)) {
            ApplyResult::Applied
        } else {
            ApplyResult::NoWindow
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(batch_id: &str) -> IngestEnvelope {
        IngestEnvelope {
            source: "agent:test".into(),
            batch_id: batch_id.into(),
            timezone: "Asia/Shanghai".into(),
            timetable: None,
            items: serde_json::json!([{ "kind": "event" }]),
        }
    }

    /// 指定条目集的信封（R4-21 的子集/归一化测试用）。
    fn env_with_items(batch_id: &str, items: serde_json::Value) -> IngestEnvelope {
        IngestEnvelope {
            items,
            ..env(batch_id)
        }
    }

    fn outcome(plan_id: &str, status: &str, written: u32) -> IngestOutcome {
        IngestOutcome {
            plan_id: plan_id.into(),
            batch_id: "b1".into(),
            status: status.into(),
            written,
            skipped: 0,
            error: String::new(),
        }
    }

    /// 与已登记计划同身份的 apply 载荷（状态闸只比 batchId / source）。
    fn apply_of(p: &IngestPlanPayload) -> IngestApplyPayload {
        IngestApplyPayload {
            plan_id: p.plan_id.clone(),
            batch_id: p.batch_id.clone(),
            source: p.source.clone(),
            timezone: p.timezone.clone(),
            timetable: p.timetable.clone(),
            items: p.items.clone(),
            sync_to_todoist: Vec::new(),
            // 正常路径：前端原样回传登记时的摘要。
            items_digest: p.items_digest.clone(),
            // 前端不决定回执义务（见 outbound_apply），测试里取「前端没写」的缺省值。
            commit_required: false,
        }
    }

    /// P1-02：确认门路径的投递载荷必须带 `commitRequired: true`，且**不能被
    /// 窗口自述覆盖**——否则受信窗口传 false 就能跳过回执，计划永久 Fresh、
    /// 每轮 diff 重投同一批。
    #[test]
    fn outbound_apply_forces_commit_required() {
        let mut s = Store::default();
        let (payload, _) = register_in(&mut s, env("p1-02-gate"), 0);
        let mut incoming = apply_of(&payload);
        // 窗口自称「不用回执」也无效。
        incoming.commit_required = false;
        assert!(outbound_apply(&incoming).commit_required);
        // 其余字段原样透传（摘要 / items / 勾选下标都要保持）。
        let out = outbound_apply(&incoming);
        assert_eq!(out.plan_id, incoming.plan_id);
        assert_eq!(out.items_digest, incoming.items_digest);
        assert_eq!(out.items, incoming.items);
    }

    /// P1-02：确认门路径与直投路径在线上载荷里必须**可区分**（同 source，
    /// 不同 `commitRequired`）。序列化后字段名是 camelCase，前端读 `commitRequired`。
    #[test]
    fn apply_payload_serializes_commit_required_as_camel_case() {
        let mut s = Store::default();
        let (payload, _) = register_in(&mut s, env("p1-02-serde"), 0);
        let gate = serde_json::to_value(outbound_apply(&apply_of(&payload))).unwrap();
        assert_eq!(
            gate.get("commitRequired"),
            Some(&serde_json::Value::Bool(true))
        );

        // 直投路径的形状（todoist.rs::deliver）：同 source，但不需要回执。
        let direct = IngestApplyPayload {
            commit_required: false,
            ..apply_of(&payload)
        };
        let direct = serde_json::to_value(direct).unwrap();
        assert_eq!(
            direct.get("commitRequired"),
            Some(&serde_json::Value::Bool(false))
        );

        // 旧载荷缺字段 → 反序列化为 false（保守方向：不回执）。
        let legacy: IngestApplyPayload = serde_json::from_value(serde_json::json!({
            "planId": "p1",
            "batchId": "b1",
            "source": "todoist",
            "timezone": "Asia/Shanghai",
            "items": [],
        }))
        .unwrap();
        assert!(!legacy.commit_required);
    }

    /// `syncToTodoist` 缺省时必须解析为空（向后兼容：非本版本的窗口发来的
    /// 载荷没有这个字段，按「不外发」处置）。
    #[test]
    fn apply_payload_tolerates_missing_sync_to_todoist() {
        let raw = serde_json::json!({
            "planId": "p1",
            "batchId": "b1",
            "source": "agent:x",
            "timezone": "Asia/Shanghai",
            "items": [],
        });
        let p: IngestApplyPayload =
            serde_json::from_value(raw).expect("缺省 syncToTodoist 不应导致反序列化失败");
        assert!(p.sync_to_todoist.is_empty());
    }

    /// P2-11：三条摄取命令（list / apply / commit）的闸门是 [`INGEST_CAP`]，
    /// 必须与 `emit_plan` 的投递目标同集合——`snip` / `taskbar-net` 不得读草稿
    /// 全文（正文 / itemsDigest），也不得抢先给出终态（`finish_in` 只认首次，
    /// 用户真实回答会被 `AlreadyDone` 吞掉）。web-preview 远程页恒拒。
    #[test]
    fn ingest_cap_matches_emit_targets_and_rejects_snip() {
        assert!(INGEST_CAP.allows("settings"));
        assert!(INGEST_CAP.allows("widget-0"));
        assert!(INGEST_CAP.allows("widget-3"));
        for label in ["snip", "taskbar-net", "quick-note", "web-preview", ""] {
            assert!(!INGEST_CAP.allows(label), "{label} 不得触碰待确认日程草稿");
        }
    }

    #[test]
    fn register_then_pending() {
        let mut s = Store::default();
        let (payload, reused) = register_in(&mut s, env("b1"), 0);
        assert!(!reused);
        assert_eq!(payload.batch_id, "b1");
        assert_eq!(lookup_in(&s, &payload.plan_id), Lookup::Pending(payload));
    }

    #[test]
    fn same_batch_id_is_idempotent() {
        let mut s = Store::default();
        let (a, _) = register_in(&mut s, env("b1"), 0);
        let (b, reused) = register_in(&mut s, env("b1"), 10);
        assert!(reused);
        assert_eq!(a.plan_id, b.plan_id);
        assert_eq!(s.plans.len(), 1);
    }

    /// P0-1 回归：同一 batchId、内容变了 → 待确认计划原位刷新（同一 planId，
    /// 新 payload），而不是回放旧载荷。恒定 batchId 的 Todoist 镜像依赖这条。
    #[test]
    fn same_batch_id_with_new_content_refreshes_pending_plan() {
        let mut s = Store::default();
        let (a, _) = register_in(&mut s, env("b1"), 0);
        let mut second = env("b1");
        second.items = serde_json::json!([{ "kind": "event", "title": "second" }]);
        let (b, reused) = register_in(&mut s, second, 10);
        assert!(!reused, "内容不同不得判为幂等复用");
        assert_eq!(a.plan_id, b.plan_id, "待确认期间只保留一条计划");
        assert_eq!(s.plans.len(), 1);
        assert_eq!(
            b.items,
            serde_json::json!([{ "kind": "event", "title": "second" }])
        );
        assert_ne!(a.items_digest, b.items_digest);
        assert_eq!(lookup_in(&s, &b.plan_id), Lookup::Pending(b));
    }

    /// P0-1 回归：同 batchId、内容不同、旧计划已完结 → 另建新计划。
    /// 否则 24h 保留期内（DONE_TTL）的新批次会被幂等回放成已消费的旧批次。
    #[test]
    fn same_batch_id_after_finish_with_new_content_creates_new_plan() {
        let mut s = Store::default();
        let (a, _) = register_in(&mut s, env("b1"), 0);
        assert_eq!(
            finish_in(&mut s, outcome(&a.plan_id, "committed", 1), 5),
            FinishResult::Recorded
        );
        let mut third = env("b1");
        third.items = serde_json::json!([{ "kind": "event", "title": "third" }]);
        let (c, reused) = register_in(&mut s, third, 10);
        assert!(!reused);
        assert_ne!(c.plan_id, a.plan_id);
        assert_eq!(lookup_in(&s, &c.plan_id), Lookup::Pending(c.clone()));
        // 已完结的旧计划仍在 DONE_TTL 内可查（供 /api/ingest/commit 轮询）。
        assert!(matches!(lookup_in(&s, &a.plan_id), Lookup::Done(_)));
    }

    #[test]
    fn pending_plan_expires_after_ttl() {
        let mut s = Store::default();
        let (payload, _) = register_in(&mut s, env("b1"), 0);
        let after = PLAN_TTL.as_millis() as u64 + 1;
        prune(&mut s, after);
        assert_eq!(lookup_in(&s, &payload.plan_id), Lookup::Unknown);
        // batch 索引同步清出：同 id 重投能拿到新计划而非失效旧 id。
        let (again, reused) = register_in(&mut s, env("b1"), after);
        assert!(!reused);
        assert_ne!(again.plan_id, payload.plan_id);
    }

    #[test]
    fn finish_records_outcome_and_keeps_it_for_done_ttl() {
        let mut s = Store::default();
        let (payload, _) = register_in(&mut s, env("b1"), 0);
        assert_eq!(
            finish_in(&mut s, outcome(&payload.plan_id, "committed", 3), 5),
            FinishResult::Recorded
        );
        assert_eq!(
            lookup_in(&s, &payload.plan_id),
            Lookup::Done(outcome(&payload.plan_id, "committed", 3))
        );
        // 已完结按 DONE_TTL 保留（供调用方轮询结果）：TTL 内仍可查询，超出才清出。
        let done_ttl = DONE_TTL.as_millis() as u64;
        prune(&mut s, 5 + done_ttl - 1);
        assert!(matches!(lookup_in(&s, &payload.plan_id), Lookup::Done(_)));
        prune(&mut s, 5 + done_ttl);
        assert_eq!(lookup_in(&s, &payload.plan_id), Lookup::Unknown);
    }

    #[test]
    fn finish_unknown_plan_is_rejected() {
        let mut s = Store::default();
        assert_eq!(
            finish_in(&mut s, outcome("nope", "committed", 0), 0),
            FinishResult::Unknown
        );
    }

    /// R10-P3：重复回执不覆盖首次结果——僵尸 pending 被二次消费时，第一次的
    /// 真实统计会被第二次（残缺/伪造）回执盖掉。
    #[test]
    fn duplicate_finish_keeps_first_outcome() {
        let mut s = Store::default();
        let (payload, _) = register_in(&mut s, env("b1"), 0);
        assert_eq!(
            finish_in(&mut s, outcome(&payload.plan_id, "committed", 3), 5),
            FinishResult::Recorded
        );
        assert_eq!(
            finish_in(&mut s, outcome(&payload.plan_id, "discarded", 0), 6),
            FinishResult::AlreadyDone
        );
        assert_eq!(
            lookup_in(&s, &payload.plan_id),
            Lookup::Done(outcome(&payload.plan_id, "committed", 3))
        );
    }

    /// 已完结保留期不得短于待确认期：否则 410→重投 的接入约定会把已消费的
    /// 批次复活成新草稿（二次确认/二次写入），幂等承诺出现空窗。
    #[test]
    fn done_retention_covers_idempotency_window() {
        assert!(
            DONE_TTL >= PLAN_TTL,
            "DONE_TTL 必须 ≥ PLAN_TTL，否则已完结批次在幂等窗口内会被重投复活"
        );
    }

    #[test]
    fn capacity_cap_drops_oldest() {
        let mut s = Store::default();
        for i in 0..(PLAN_CAP + 5) {
            register_in(&mut s, env(&format!("b{i}")), i as u64);
        }
        assert_eq!(s.plans.len(), PLAN_CAP);
        assert_eq!(s.by_batch.len(), PLAN_CAP);
    }

    /// R10-P3：容量淘汰优先丢未完结的——已完结计划在 DONE_TTL 内是幂等回放
    /// 的依据，被淘汰会让「410 → 重投」把已消费批次复活（二次写入）。
    #[test]
    fn capacity_cap_prefers_evicting_unfinished() {
        let mut s = Store::default();
        let mut ids = Vec::new();
        for i in 0..PLAN_CAP {
            let (p, _) = register_in(&mut s, env(&format!("b{i}")), i as u64);
            ids.push(p.plan_id);
        }
        // 最早登记的一条（b0）先完结。
        assert_eq!(
            finish_in(&mut s, outcome(&ids[0], "committed", 1), 10_000),
            FinishResult::Recorded
        );
        // 再登记 5 条触发淘汰：死的必须是未完结的，b0 的结果要能继续查。
        for i in PLAN_CAP..(PLAN_CAP + 5) {
            register_in(&mut s, env(&format!("b{i}")), 20_000 + i as u64);
        }
        assert_eq!(s.plans.len(), PLAN_CAP);
        assert_eq!(
            lookup_in(&s, &ids[0]),
            Lookup::Done(outcome(&ids[0], "committed", 1)),
            "已完结计划不得被容量淘汰"
        );
        assert_eq!(
            lookup_in(&s, &ids[1]),
            Lookup::Unknown,
            "最旧的未完结计划应被淘汰"
        );
    }

    /// R10-P1-2/P2-12：apply 状态闸——已完结回放、过期 Unknown、待确认 Fresh。
    #[test]
    fn begin_apply_gates_on_plan_state() {
        let mut s = Store::default();
        let (payload, _) = register_in(&mut s, env("b1"), 0);
        assert_eq!(begin_apply(&s, &apply_of(&payload)), ApplyDecision::Fresh);
        assert_eq!(
            begin_apply(
                &s,
                &IngestApplyPayload {
                    plan_id: "nope".into(),
                    ..apply_of(&payload)
                }
            ),
            ApplyDecision::Unknown
        );
        assert_eq!(
            finish_in(&mut s, outcome(&payload.plan_id, "committed", 2), 5),
            FinishResult::Recorded
        );
        assert_eq!(
            begin_apply(&s, &apply_of(&payload)),
            ApplyDecision::Done(outcome(&payload.plan_id, "committed", 2))
        );
    }

    /// P3-1：载荷的 batchId / source 必须与已登记计划一致，否则按 Unknown 拒。
    /// source 冒名会落进他人的镜像命名空间（task 条目的本地 id 由它派生）。
    #[test]
    fn begin_apply_rejects_payload_identity_mismatch() {
        let mut s = Store::default();
        let (payload, _) = register_in(&mut s, env("b1"), 0);
        assert_eq!(
            begin_apply(
                &s,
                &IngestApplyPayload {
                    batch_id: "other".into(),
                    ..apply_of(&payload)
                }
            ),
            ApplyDecision::Unknown,
            "batchId 不符必须拒绝"
        );
        assert_eq!(
            begin_apply(
                &s,
                &IngestApplyPayload {
                    source: "todoist".into(),
                    ..apply_of(&payload)
                }
            ),
            ApplyDecision::Unknown,
            "source 冒名必须拒绝"
        );
    }

    /// schema 端点回的是编译期嵌入的 docs/specs/ingest-schema.json：这里只钉
    /// 「结构没写坏 + 与 Rust 信封校验同口径」，字段语义的比对在前端 zod 侧。
    #[test]
    fn schema_json_matches_envelope_contract() {
        let v: serde_json::Value =
            serde_json::from_str(SCHEMA_JSON).expect("ingest-schema.json 必须是合法 JSON");
        let kinds: Vec<&str> = v["properties"]["items"]["items"]["oneOf"]
            .as_array()
            .expect("items.oneOf 必须是数组")
            .iter()
            .map(|b| {
                b["properties"]["kind"]["const"]
                    .as_str()
                    .expect("每种条目都要有 kind const")
            })
            .collect();
        assert_eq!(kinds, ["course", "event", "deadline", "task"]);
        let required: Vec<&str> = v["required"]
            .as_array()
            .expect("顶层 required")
            .iter()
            .map(|x| x.as_str().expect("required 元素是字符串"))
            .collect();
        // 与 parse_ingest_envelope 的信封必填项一致（timetable 按需必填，故不在列）。
        assert_eq!(
            required,
            ["version", "source", "batchId", "timezone", "items"]
        );
        assert_eq!(v["additionalProperties"], serde_json::Value::Bool(false));
        // 第十一轮审查 P0-3：三个字符串字段的 maxLength 必须与 Rust 侧
        // parse_ingest_envelope 的实际上限同值。此前 Rust 侧根本没有长度校验，
        // 而 schema 与前端 zod 都写着 maxLength —— 文档说限制、代码不设防，
        // 三方各说各话。绑死后，任何一侧单独改上限都会被这条用例挡下。
        for (field, expected) in [
            ("source", crate::push_server::SOURCE_MAX_LEN as u64),
            ("batchId", crate::push_server::BATCH_ID_MAX_LEN as u64),
            ("timezone", crate::push_server::TIMEZONE_MAX_LEN as u64),
        ] {
            assert_eq!(
                v["properties"][field]["maxLength"].as_u64(),
                Some(expected),
                "{field} 的 schema maxLength 必须与 Rust 校验上限一致"
            );
        }
        // 含 course 时 timetable 必填这条硬契约要在文档里说清楚。
        assert!(v["properties"]["timetable"]["description"]
            .as_str()
            .unwrap_or("")
            .contains("course"));
    }

    /// 接入说明的自描述契约：Agent 只靠这一个端点就该能自助接入，故必须覆盖
    /// token 位置、四个端点、三类条目与「写入须人工确认」这条硬边界。
    /// 断言的是「说明没有退化成残篇 / 没嵌错文件」，不是逐字文案。
    #[test]
    fn guide_md_covers_agent_entry_contract() {
        assert!(GUIDE_MD.len() > 800, "接入说明不应是残篇");
        for needle in [
            "push-token",
            "/api/ingest/schema",
            "/api/ingest/guide",
            "/api/ingest/plan",
            "/api/ingest/commit",
            "47310",
            "batchId",
            "course",
            "event",
            "deadline",
            "同意",
        ] {
            assert!(GUIDE_MD.contains(needle), "接入说明缺少 {needle}");
        }
    }

    #[test]
    fn list_pending_returns_only_unfinished_in_order() {
        let mut s = Store::default();
        let (a, _) = register_in(&mut s, env("b1"), 0);
        let (b, _) = register_in(&mut s, env("b2"), 10);
        let (c, _) = register_in(&mut s, env("b3"), 20);
        assert_eq!(
            finish_in(&mut s, outcome(&b.plan_id, "discarded", 0), 30),
            FinishResult::Recorded
        );
        let ids: Vec<String> = list_pending_in(&mut s, 40)
            .into_iter()
            .map(|p| p.plan_id)
            .collect();
        // 已完结的 b2 不在清单里，其余按登记先后（非 HashMap 迭代序）。
        assert_eq!(ids, vec![a.plan_id, c.plan_id]);
        // 全部过期后清单清空（TTL 相对各自登记时刻：以最晚登记的 c=20 为基准）。
        let after = 20 + PLAN_TTL.as_millis() as u64;
        assert!(list_pending_in(&mut s, after).is_empty());
    }

    // ---- apply 内容绑定（第十一轮审查 P1-Q4）----

    #[test]
    fn begin_apply_rejects_wrong_items_digest() {
        // 核心防护：身份对（planId/batchId/source 都合法）但内容被换掉。
        // 修复前闸门只看身份字段，items 完全不校验 —— A 批次的「用户已同意」
        // 可以被套在 B 批次的数据上落盘。
        let mut s = Store::default();
        let (payload, _) = register_in(&mut s, env("b1"), 0);
        let mut forged = apply_of(&payload);
        forged.items_digest = items_digest_of(&serde_json::json!([
            { "kind": "task", "title": "偷换的条目", "externalId": "evil" }
        ]));
        assert_eq!(begin_apply(&s, &forged), ApplyDecision::Unknown);
    }

    #[test]
    fn begin_apply_rejects_missing_items_digest() {
        // 旧窗口不带该字段时为空串，必然不等 → 保守拒收（而非跳过校验放行）。
        let mut s = Store::default();
        let (payload, _) = register_in(&mut s, env("b1"), 0);
        let mut no_digest = apply_of(&payload);
        no_digest.items_digest = String::new();
        assert_eq!(begin_apply(&s, &no_digest), ApplyDecision::Unknown);
    }

    #[test]
    fn begin_apply_allows_partial_confirmation() {
        // **防回归的关键一条**：前端允许用户在确认卡上逐条剔除后再同意，
        // 所以 items 是原批次的子集、timetable 也可能被编辑。摘要绑定的是
        // **全量** items，故部分确认必须照常放行 —— 这也是当初不能直接逐值
        // 比对 items 的原因（会误伤产品功能）。R4-21 之后仍须放行：剔除后
        // 剩的条目逐值对得上登记批次。
        let mut s = Store::default();
        let (payload, _) = register_in(
            &mut s,
            env_with_items(
                "b1",
                serde_json::json!([
                    { "kind": "task", "title": "保留的那条", "externalId": "e0" },
                    { "kind": "task", "title": "被剔除的那条", "externalId": "e1" }
                ]),
            ),
            0,
        );
        let mut partial = apply_of(&payload);
        // 剔除到只剩 1 条，timetable 也改掉。
        partial.items = serde_json::json!([
            { "kind": "task", "title": "保留的那条", "externalId": "e0" }
        ]);
        partial.timetable = Some(serde_json::json!({
            "semesterStart": "2026-09-07", "totalWeeks": 20
        }));
        assert_eq!(begin_apply(&s, &partial), ApplyDecision::Fresh);
    }

    // ---- R4-21：apply 条目 ⊆ 登记条目（内容侧包含性）----

    #[test]
    fn begin_apply_rejects_items_outside_registered_batch() {
        // digest 只绑批次：自造一条登记里没有的条目（超集）必须被拒。
        let mut s = Store::default();
        let (payload, _) = register_in(&mut s, env("b1"), 0);
        let mut forged = apply_of(&payload);
        forged.items = serde_json::json!([
            { "kind": "event" },                            // 登记过
            { "kind": "task", "title": "自造", "externalId": "evil" }
        ]);
        assert_eq!(begin_apply(&s, &forged), ApplyDecision::Unknown);
    }

    #[test]
    fn begin_apply_ignores_zod_defaults_but_not_tampered_values() {
        // 前端 zod 会补齐缺省键、`weeks` 会排序去重——这些都应放行；
        // 但登记侧出现过的字段值被改写必须拒（这才是偷换内容）。
        let mut s = Store::default();
        let (payload, _) = register_in(
            &mut s,
            env_with_items(
                "b1",
                serde_json::json!([
                    { "kind": "course", "name": "高数", "weeks": [3, 1] }
                ]),
            ),
            0,
        );
        // ① 补齐默认键 + weeks 归一去重 → 仍算同一批。
        let mut normalized = apply_of(&payload);
        normalized.items = serde_json::json!([
            {
                "kind": "course", "name": "高数", "weeks": [1, 3],
                "weeksLabel": "", "location": "", "teacher": ""
            }
        ]);
        assert_eq!(begin_apply(&s, &normalized), ApplyDecision::Fresh);
        // ② 改名（登记侧字段被改写）→ 拒。
        let mut tampered = apply_of(&payload);
        tampered.items = serde_json::json!([
            { "kind": "course", "name": "偷换的课", "weeks": [1, 3] }
        ]);
        assert_eq!(begin_apply(&s, &tampered), ApplyDecision::Unknown);
    }

    #[test]
    fn items_subset_is_multiset_aware() {
        // 登记只有 1 条时，同一条不能投两遍冒充两条。
        let registered = serde_json::json!([{ "kind": "event", "title": "A" }]);
        let twice = serde_json::json!([
            { "kind": "event", "title": "A" },
            { "kind": "event", "title": "A" }
        ]);
        assert!(items_are_subset(&registered, &registered));
        assert!(!items_are_subset(&twice, &registered));
        // 非数组形状不在此收口（返回值保持兼容语义）。
        assert!(items_are_subset(&serde_json::json!({}), &registered));
    }

    #[test]
    fn items_digest_is_stable_and_discriminating() {
        let a = serde_json::json!([{ "kind": "task", "externalId": "1" }]);
        let b = serde_json::json!([{ "kind": "task", "externalId": "2" }]);
        // 同值同摘要（前端必须能原样回传，故必须确定性）。
        assert_eq!(items_digest_of(&a), items_digest_of(&a));
        // 键序不同但语义相同 → 摘要相同（serde_json 输出规范，保证前端重序列化不漂移）。
        let reordered = serde_json::json!([{ "externalId": "1", "kind": "task" }]);
        assert_eq!(items_digest_of(&a), items_digest_of(&reordered));
        // 内容不同 → 摘要不同。
        assert_ne!(items_digest_of(&a), items_digest_of(&b));
    }

    #[test]
    fn registered_plan_carries_digest_matching_its_items() {
        // 登记时写入的摘要必须与该计划的 items 严格对应。
        let mut s = Store::default();
        let (payload, _) = register_in(&mut s, env("b1"), 0);
        assert_eq!(payload.items_digest, items_digest_of(&payload.items));
        assert_eq!(
            payload.items_digest.len(),
            64,
            "SHA-256 十六进制应为 64 字符"
        );
    }
}
