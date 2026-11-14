/**
 * 通知中心「待确认的外部日程」的数据面（docs/specs/schedule-ingest.md §5）。
 *
 * 只做三件事：拉待确认清单、同意（把用户改过的最终条目转交落盘窗口）、
 * 不同意（不写入，直接回执）。落盘本身不在这里——`course` 是整表覆盖语义，
 * 而通知中心小组件可能同时存在于多块屏的窗口里，各窗自行落盘会互相覆盖同一
 * 份课表；唯一写者固定为主小组件窗（`ScheduleIngestHost`），本模块只负责把
 * 最终条目交给它（经 Rust 定向转发）。
 *
 * R10-P2-13：回执从 `emit("ingest:commit")` 事件面改为 `commit_ingest_plan`
 * 命令面——事件不携带来源窗口 label，任意 webview（含 web-preview 远程页）
 * 都可伪造；命令面带 window 身份，Rust 侧过 `require_trusted` 闸。
 */
import { invokeWithTimeout, isTauri } from "../../lib/tauri";
import {
  parseIngestBatch,
  planPayloadToBatch,
  type IngestApplyPayload,
  type IngestCommitStatus,
  type IngestItem,
  type IngestPlan,
  type IngestPlanPayload,
  type RejectedItem
} from "../../domain/schedule-ingest";

/** 一条待确认草稿（含本窗解析结果）。 */
export type PendingPlan = {
  payload: IngestPlanPayload;
  /** 批次级校验通过时的课表上下文与来源信息；失败时为 null。 */
  plan: IngestPlan | null;
  items: IngestItem[];
  rejected: RejectedItem[];
  /** 批次级失败原因（非空 = 整批不可确认，只能拒绝）。 */
  error: string;
};

/**
 * FF-07：待确认卡片的 IPC 超时阈值（10s 量级）。
 *
 * 这三条命令都是「用户点了按钮就等结果」的短命令：主窗忙/挂起时裸 `invoke`
 * 可能永不 settle，而卡片的 busy 只在 `finally` 复位、同意/拒绝按钮都
 * `disabled={busy}`——一次挂起就把整批日程永久卡死（只能重启）。超时只放弃
 * **等待**，写路径幂等（`apply_ingest_plan` 按 planId 去重），用户重试安全。
 */
const INGEST_TIMEOUT_MS = 10_000;

/**
 * FF-07：错误是否来自 {@link invokeWithTimeout} 超时（而非 Rust 侧拒绝）。
 *
 * 调用方据此把「可重试的超时」与「真失败」分开提示：超时后草稿保留、按钮
 * 已复位，用户点一次即可重试；真失败则把原始错误原样透出。
 *
 * @param err - `catch` 到的错误值（类型未知）。
 * @returns true 表示等待超时。
 */
export function isIngestTimeout(err: unknown): boolean {
  return err instanceof Error && /timed out after/i.test(err.message);
}

/**
 * 已处置 planId 集合的保留上限（与 `ScheduleIngestHost` 的 `TOASTED_PLANS_CAP`
 * 同口径）。
 *
 * F8-09：`PendingIngestSection` 的 `resolved` 此前只增不减——通知中心挂住
 * 期间每个处置过的 planId 都留一条，Agent 频繁投递时缓慢泄漏。超限丢最早
 * 一条：该 planId 若真被重投，最坏是卡片再出现一次（处置接口按 planId 幂等）。
 */
export const RESOLVED_PLANS_CAP = 256;

/**
 * 记下「已处置的 planId」，超过 {@link RESOLVED_PLANS_CAP} 时按插入顺序丢掉
 * 最早一条（Set 迭代顺序即插入顺序）。
 *
 * @param resolved - 调用方持有的集合（原地修改）。
 * @param planId - 已处置的计划 id。
 */
export function rememberResolved(resolved: Set<string>, planId: string): void {
  resolved.add(planId);
  if (resolved.size > RESOLVED_PLANS_CAP) {
    const oldest = resolved.values().next().value;
    if (oldest !== undefined) resolved.delete(oldest);
  }
}

/**
 * Rust 计划载荷 → 可渲染的待确认条目。
 *
 * 条目级失败照常进 `rejected` 分区展示；批次级失败（时区名非法 / 含 course
 * 无 timetable / semesterStart 非周一）返回 `items` 空 + `error` 非空，
 * 调用方只给「不同意」。
 */
function toPendingPlan(payload: IngestPlanPayload): PendingPlan {
  const parsed = parseIngestBatch(planPayloadToBatch(payload));
  if (!parsed.ok) return { payload, plan: null, items: [], rejected: [], error: parsed.error };
  return { payload, plan: parsed.plan, items: parsed.items, rejected: parsed.rejected, error: "" };
}

/**
 * 拉取待确认清单（按登记先后）。
 *
 * 必须主动拉而不能只等 `ingest:plan`：草稿到达的那一刻通知中心很可能压根
 * 没开（应用常态是「托盘 + 桌面层」），事件无人接收就永远看不到待确认项。
 */
export async function listPendingPlans(): Promise<PendingPlan[]> {
  if (!isTauri()) return [];
  const payloads = await invokeWithTimeout<IngestPlanPayload[]>(
    "list_pending_ingest_plans",
    undefined,
    INGEST_TIMEOUT_MS
  );
  return payloads.map(toPendingPlan);
}

/** apply 的处置结果（Rust `schedule_ingest::ApplyResult`，R10-P1-2）。 */
type ApplyResult =
  | { kind: "applied" }
  /** 计划已完结（多窗双点的第二窗 / 重投）：回放状态，不得二次落盘。 */
  | { kind: "alreadyDone"; status: string }
  /** 计划不存在或已过期（TTL 到点 / 重启丢失）。 */
  | { kind: "unknown" }
  /** 没有可落盘的窗口（桌面层未运行）：草稿保留。 */
  | { kind: "noWindow" };

/**
 * 同意：把用户改过的最终条目转交主小组件窗落盘。
 *
 * R10-P1-2：返回值从「布尔 = 已投递」细化为处置结果——`true` 只代表事件
 * 已投递、不保证被消费（主窗未加载完 / 投递间被销毁时写入丢失），UI 却曾
 * 据此提示成功并移除卡片（假成功 → 僵尸 pending → 重复写入）。现在：
 *  - `applied`：已投递（写路径幂等，重投安全）；
 *  - `alreadyDone`：该批次已被处理过，回执状态原样提示；
 *  - `unknown`：草稿已过期，卡片移除并提示重新投递；
 *  - `noWindow`：无可写窗口，**保留草稿**让用户显示桌面层后再点。
 *
 * FF-07：等待走 {@link invokeWithTimeout}（10s），超时抛错由调用方复位 busy 并
 * 提示可重试——裸 `invoke` 挂起会让卡片永久 disabled。
 *
 * @param syncToTodoist - 用户逐条勾选要外发到 Todoist 的下标（相对 `items`）。
 *   必须**跨窗口**传：确认发生在通知中心窗（可能挂在任意屏），落盘在主小组件
 *   窗，两者不是同一个渲染进程，只能经 Rust 线协议转发。内建镜像通道下落盘窗
 *   恒忽略它（远端权威，往回推会成环）。
 */
export async function acceptPlan(
  payload: IngestPlanPayload,
  items: IngestItem[],
  timetable: { semesterStart: string; totalWeeks: number } | undefined,
  syncToTodoist: ReadonlySet<number> = new Set()
): Promise<ApplyResult> {
  if (!isTauri()) return { kind: "noWindow" };
  const apply: IngestApplyPayload = {
    planId: payload.planId,
    batchId: payload.batchId,
    source: payload.source,
    timezone: payload.timezone,
    timetable: timetable ?? null,
    items,
    // 原样回传登记时的批次摘要：Rust 据此确认「同意的」与「登记的」是同一批
    // 数据（第十一轮审查 P1-Q4）。注意它对应**全量** items，与此处经过剔除的
    // items 子集无关——这正是「部分确认」不被误判为偷换的原因。
    itemsDigest: payload.itemsDigest,
    syncToTodoist: [...syncToTodoist]
  };
  return invokeWithTimeout<ApplyResult>("apply_ingest_plan", { payload: apply }, INGEST_TIMEOUT_MS);
}

/** 回执给 Rust（命令面，见 R10-P2-13）。 */
async function commit(payload: IngestPlanPayload, status: IngestCommitStatus, error = ""): Promise<void> {
  if (!isTauri()) return;
  await invokeWithTimeout(
    "commit_ingest_plan",
    {
      payload: {
        planId: payload.planId,
        batchId: payload.batchId,
        status,
        written: 0,
        skipped: 0,
        error
      }
    },
    INGEST_TIMEOUT_MS
  );
}

/** 不同意：整批丢弃，不写入，直接回执 `discarded` 释放计划。 */
export async function declinePlan(payload: IngestPlanPayload): Promise<void> {
  await commit(payload, "discarded");
}

/**
 * 批次级校验失败：按规格回执 `rejected`（附错误原因），释放计划。
 *
 * R10-P2-10：规格承诺「批次语义非法 → 200 rejected + error」，旧实现里
 * blocked 卡片只能点「不同意」→ 回执 `discarded`，文档承诺的 rejected
 * 永不可达，外部 Agent 无法区分「格式错」与「用户拒绝」。
 */
export async function rejectPlan(payload: IngestPlanPayload, error: string): Promise<void> {
  await commit(payload, "rejected", error);
}
