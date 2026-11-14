import { z } from "zod";

/**
 * 外部日程摄取的契约层（唯一事实来源）。
 *
 * 定位见 docs/specs/schedule-ingest.md §1：Agent 是解析器，Vela 是执行器。
 * 本模块只做两件事——校验外部投递的批次形状、把合法条目归一化成应用内可
 * 直接消费的形状；不落盘、不感知组件与存储（domain 纯度，见
 * scripts/check-layering.mjs R1）。
 *
 * 校验分两级，与规格 §6 的失败回退一一对应：
 *  - 批次级（version / batchId / timezone / timetable）：失败整批拒绝，对应 HTTP 400；
 *  - 条目级（items[]）：失败条目进 rejected 并附原因，其余照常进入预览。
 *
 * 归一化只做「纯」的部分（周次排序去重、缺省补齐）；周次原文标签等需要课表
 * 领域函数（formatWeeks）的补全留在消费侧，避免 domain 反向依赖 widget。
 */

export const INGEST_VERSION = 1;

/** Rust 侧 emit 的计划事件名（通知中心据此刷新待确认清单）。 */
export const INGEST_PLAN_EVENT = "ingest:plan";
/**
 * Rust 侧把人工确认后的最终条目投给落盘窗口的事件名（只有主小组件窗消费）。
 * 通知中心可能同时开在多块屏的窗口里，各窗自行落盘会互相覆盖同一份课表，
 * 故写者固定为唯一的主小组件窗，见 `schedule_ingest.rs::emit_apply`。
 */
export const INGEST_APPLY_EVENT = "ingest:apply";
/* R10-P2-13：回执不再走 `ingest:commit` 事件（事件面无来源校验，任意 webview
   可伪造）；改为 `commit_ingest_plan` 命令（带窗口身份，过 require_trusted 闸）。
   原先的 INGEST_COMMIT_EVENT 常量已随之移除。 */

/** 重复规则（与日历 CalendarEvent.repeat 同口径）。 */
const RepeatSchema = z.enum(["none", "daily", "weekly", "monthly", "yearly"]);

const ISODateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "需为 yyyy-mm-dd");
const HHMMSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "需为 HH:MM");

/** 课程条目（`kind: "course"`）。字段约束见规格 §4。 */
const CourseItemSchema = z.strictObject({
  kind: z.literal("course"),
  name: z.string().min(1).max(300),
  day: z.number().int().min(1).max(7),
  startSection: z.number().int().min(1).max(30),
  endSection: z.number().int().min(1).max(30),
  /** 绝对周号；空数组 = 每周生效（与 weekMatches 同口径）。 */
  weeks: z.array(z.number().int().min(1).max(60)).default([]),
  weeksLabel: z.string().default(""),
  location: z.string().default(""),
  teacher: z.string().default("")
});

/** 日历事件条目（`kind: "event"`）。 */
const EventItemSchema = z.strictObject({
  kind: z.literal("event"),
  title: z.string().min(1).max(300),
  date: ISODateSchema,
  startTime: HHMMSchema,
  /** 空 = 按展示层默认时长（与 CalendarEvent.endTime 同口径）。 */
  endTime: HHMMSchema.or(z.literal("")).default(""),
  location: z.string().default(""),
  repeat: RepeatSchema.default("none"),
  note: z.string().default("")
});

/** DDL 条目（`kind: "deadline"`）。 */
const DeadlineItemSchema = z.strictObject({
  kind: z.literal("deadline"),
  title: z.string().min(1).max(300),
  /** 必须带时区偏移（规格 §4：Agent 不得自造当前时间）。 */
  dueAt: z.string().datetime({ offset: true }),
  repeat: RepeatSchema.default("none")
});

/**
 * 待办任务条目（`kind: "task"`）——外部待办镜像（docs/specs/todoist-mirror.md）。
 *
 * 与前三类的根本差异：带 `externalId` 稳定键，落盘侧按 id 派生
 * （`todoist:<externalId>`）做 upsert/删除对账，而非追加写。`completed` 是
 * 外部源的权威态——单向镜像下它覆盖本地勾选（local-wins 策略除外，见规格 §4）。
 * `removed` = 显式移除标记（携带最后已知标题）：删除只认这个标记，不凭批次内
 * 缺席推断——确认门下用户剔过的条目不该被当成"该删"。
 */
const TaskItemSchema = z.strictObject({
  kind: z.literal("task"),
  title: z.string().min(1).max(300),
  /** 外部源任务 id；本地 id = `<source>:<externalId>`，由落盘侧派生。 */
  externalId: z.string().min(1).max(200),
  /** ISO 字符串；空 = 无截止（all-day 任务由映射侧归一）。 */
  dueAt: z.string().default(""),
  priority: z.number().int().min(0).max(3).default(0),
  completed: z.boolean().default(false),
  removed: z.boolean().default(false),
  /** 墓碑：远端把它移出了 active 集合，但没说完成还是删除（Todoist sync
   *  的两种情况都是 `is_deleted`）。落盘侧按本地行是否已勾选消歧：
   *  已勾选 = 完成（保留行），未勾选 = 远端删除（走删除对账）。
   *  不消歧的后果是用户刚勾的行凭空消失（见 todoist-writeback.md §0.1）。 */
  tombstone: z.boolean().default(false),
  tags: z.array(z.string().max(50)).default([])
});

const IngestItemSchema = z.discriminatedUnion("kind", [
  CourseItemSchema,
  EventItemSchema,
  DeadlineItemSchema,
  TaskItemSchema
]);

/** 课表上下文：含 `kind: "course"` 时批次级必填。 */
const IngestTimetableSchema = z.strictObject({
  /** 第一周周一（yyyy-mm-dd）。 */
  semesterStart: ISODateSchema,
  totalWeeks: z.number().int().min(1).max(60)
});

/**
 * 批次对象（规格 §4 的固定形状）。顶层 `strictObject`：未知字段整批拒绝，
 * 与条目级的「未知字段拒绝整条」同一口径，不静默忽略。
 */
const IngestBatchSchema = z.strictObject({
  version: z.literal(INGEST_VERSION),
  source: z.string().min(1).max(100),
  /** 幂等键；同 id 重复提交视为同一批（Rust 侧按此去重）。 */
  batchId: z.string().min(1).max(200),
  /** IANA 时区名；event / deadline 缺时区信息时按此解释。 */
  timezone: z.string().min(1).max(64),
  timetable: IngestTimetableSchema.optional(),
  items: z.array(z.unknown()).min(1)
});

export type CourseItem = z.infer<typeof CourseItemSchema>;
export type EventItem = z.infer<typeof EventItemSchema>;
export type DeadlineItem = z.infer<typeof DeadlineItemSchema>;
export type TaskItem = z.infer<typeof TaskItemSchema>;
export type IngestItem = z.infer<typeof IngestItemSchema>;

/** 条目被拒的原因分类（UI 侧按此映射本地化文案，不在数据里塞自然语言）。 */
export type RejectReason = "shape" | "unknown-field" | "date" | "range";

/** 被拒条目：保留源下标与原因，供预览弹层逐条列出。 */
export type RejectedItem = {
  index: number;
  kind: string;
  reason: RejectReason;
  /** 首个校验失败的英文细节（诊断用，展示层只作 title 提示）。 */
  detail: string;
};

export type IngestPlan = {
  source: string;
  batchId: string;
  timezone: string;
  timetable?: { semesterStart: string; totalWeeks: number };
};

/**
 * Rust `ingest:plan` 事件的载荷（schedule_ingest.rs::IngestPlanPayload 的
 * camelCase 序列化）。`items` 原样透传：Rust 只校验信封，条目语义由本模块
 * 的 zod 契约判定。`expiresAt` 是墙上时钟 epoch 毫秒，仅用于提示确认时限。
 */
export type IngestPlanPayload = {
  planId: string;
  batchId: string;
  source: string;
  timezone: string;
  timetable?: { semesterStart: string; totalWeeks: number } | null;
  items: unknown[];
  /** 登记时由 Rust 算出的全量 items 摘要（SHA-256 十六进制）。
   *
   *  apply 时**必须原样回传**：Rust 用它确认「用户同意的那一批」与「登记时的
   *  那一批」是同一批数据（第十一轮审查 P1-Q4）。不能改、也不能省——缺省会是
   *  空串，与计划摘要必然不等，Rust 判 Unknown 拒收。
   *
   *  之所以比对摘要而非 items 本身：前端允许用户逐条剔除后再同意，逐值比对会把
   *  合法的部分确认误判成偷换。 */
  itemsDigest: string;
  expiresAt: number;
};

/** 前端 → Rust 的回执状态（schedule_ingest.rs::IngestOutcome.status）。 */
export type IngestCommitStatus = "committed" | "discarded" | "rejected";

/**
 * 人工确认后投给落盘窗口的载荷（`schedule_ingest.rs::IngestApplyPayload` 的
 * camelCase 序列化）。`items` 是用户在通知中心改过、且已按本模块契约归一化的
 * 最终条目（勾选剔除在投递前完成，载荷里只有要写入的条目）。
 */
export type IngestApplyPayload = {
  planId: string;
  batchId: string;
  source: string;
  timezone: string;
  timetable?: { semesterStart: string; totalWeeks: number } | null;
  items: unknown[];
  /** 登记时下发的全量 items 摘要，原样回传（见 IngestPlanPayload.itemsDigest）。 */
  itemsDigest: string;
  /** 用户逐条勾选要外发到 Todoist 的条目下标（相对 `items`）。
   *
   *  Rust 只做透传（`#[serde(default)]` 兼容缺省），由落盘窗按通道语义消费：
   *  外部投递通道 → 这些新建待办额外投 Create；内建镜像通道 → 忽略。
   *  必须跨窗口转发：确认在通知中心窗、落盘在主小组件窗。 */
  syncToTodoist?: number[];
  /** 落盘后是否需要回执 `commit_ingest_plan`（P1-02，**由 Rust 决定**）。
   *
   *  确认门路径（登记过的计划）恒为 `true`——不回执计划就永远挂在待确认态，
   *  下一轮 diff 会把同一批重投一遍；直投路径（Todoist 轮询线程，确认门关闭）
   *  为 `false`——没有计划可释放。落盘窗只读这个字段，不再看 `source`：
   *  两条通道的 `source` 都是 `todoist`，用它推断通道正是原缺陷。 */
  commitRequired?: boolean;
};

/**
 * 事件载荷 → 批次对象。Rust 已强制 `version === 1` 并校验信封必填字段，
 * 这里补回 `version` 让前端契约能整批复用同一套校验（单一事实来源）。
 */
export function planPayloadToBatch(p: IngestPlanPayload): unknown {
  return {
    version: INGEST_VERSION,
    source: p.source,
    batchId: p.batchId,
    timezone: p.timezone,
    timetable: p.timetable ?? undefined,
    items: p.items
  };
}

/**
 * 落盘载荷 → 批次对象。落盘窗口拿到的条目虽然出自本模块自己的校验结果，
 * 但中间跨了一次 Rust 的 JSON 往返，仍按同一套契约复核一遍（口径唯一）。
 */
export function applyPayloadToBatch(p: IngestApplyPayload): unknown {
  return {
    version: INGEST_VERSION,
    source: p.source,
    batchId: p.batchId,
    timezone: p.timezone,
    timetable: p.timetable ?? undefined,
    items: p.items
  };
}

type IngestParseResult =
  { ok: false; error: string } | { ok: true; plan: IngestPlan; items: IngestItem[]; rejected: RejectedItem[] };

/** 本地零点日期解析（非法或越界如 2026-02-31 返回 null）。
 *
 *  F9-07：年份也要回验——`new Date(26, 9, 26)` 是**1926** 年（JS 对 0–99 的
 *  年份按 19xx 解释），此前只回验月/日，`0026-09-26` 这类串会被静默接受，
 *  条目落进 `rejected` 之外的正常路径并在周次/周几判定里指向错年。
 *  与 use-now.ts 的 `dayKeyOf(d) === key` 同口径：整体往返，含年份。 */
function parseLocalDate(iso: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return null;
  const [y, mo, day] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const d = new Date(y, mo - 1, day);
  return d.getFullYear() === y && d.getMonth() === mo - 1 && d.getDate() === day ? d : null;
}

/** IANA 时区名有效性：交给 Intl 判定，自研白名单会随 tzdata 漂移。 */
export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** 内建来源标识（与 Rust `todoist.rs` 的 SOURCE_TODOIST 同口径）。
 *
 *  `source` 是外部投递方完全可控的自由串，同时又是 task 条目的本地 id 前缀
 *  （`ingest-writer.ts::mirrorId` = `<source>:<externalId>`）。外部批次冒用
 *  内建标识，其 task 条目就会落进真实镜像命名空间——本地行与轮询写入的行无法
 *  区分，进而被覆盖策略与删除回传的基线判定当成「用户自己镜像来的」。
 *
 *  删除侧的根治在落盘层（删除对账改走不回传的 `deleteMirrorRow`，见
 *  todoist-writeback.md §4.1）；这里供确认卡把「这批来源可疑」摆到用户面前。 */
const BUILTIN_INGEST_SOURCES = ["todoist"] as const;

/** 该批次来源是否冒用了内建标识。 */
export function isBuiltinIngestSource(source: string): boolean {
  return (BUILTIN_INGEST_SOURCES as readonly string[]).includes(source);
}

/** 周次归一化：去重 + 升序（保持「绝对周号」语义，不做区间压缩）。 */
export function normalizeWeeks(weeks: number[]): number[] {
  return [...new Set(weeks)].sort((a, b) => a - b);
}

/** zod 校验失败 → 原因分类（未知字段 / 日期时间 / 其余形状问题）。 */
function classifyIssues(issues: z.core.$ZodIssue[]): RejectReason {
  if (issues.some((i) => i.code === "unrecognized_keys")) return "unknown-field";
  const dateKeys = new Set(["date", "dueAt", "startTime", "endTime"]);
  // 只有「格式不合法」才算日期问题；必填缺失（invalid_type）仍归 shape。
  if (issues.some((i) => i.code === "invalid_format" && dateKeys.has(String(i.path[0] ?? "")))) return "date";
  return "shape";
}

function issueText(issue: z.core.$ZodIssue): string {
  const at = issue.path.length ? `${issue.path.join(".")}: ` : "";
  return `${at}${issue.message}`;
}

/**
 * 解析一份外部批次。
 *
 * 批次级失败返回 `{ ok: false, error }`（调用方映射成 400 整批拒绝）；条目级
 * 失败只进 `rejected`，合法条目照常返回供预览。语义校验（`endSection >=
 * startSection`）放在 shape 通过之后单判，便于给出比 zod 更贴切的 reason。
 */
export function parseIngestBatch(raw: unknown): IngestParseResult {
  const parsed = IngestBatchSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: issueText(parsed.error.issues[0]) };
  }
  const batch = parsed.data;
  if (!isValidTimeZone(batch.timezone)) {
    return { ok: false, error: `timezone: 未知的 IANA 时区名（${batch.timezone}）` };
  }

  const items: IngestItem[] = [];
  const rejected: RejectedItem[] = [];
  let courseCount = 0;

  for (const [index, rawItem] of batch.items.entries()) {
    const kind = rawItem && typeof rawItem === "object" ? String((rawItem as Record<string, unknown>).kind ?? "") : "";
    const one = IngestItemSchema.safeParse(rawItem);
    if (!one.success) {
      rejected.push({
        index,
        kind: kind || "unknown",
        reason: classifyIssues(one.error.issues),
        detail: issueText(one.error.issues[0])
      });
      continue;
    }
    const item = one.data;
    if (item.kind === "course") {
      /* R10-P3：先判范围再计数——倒挂课程会被拒，计数在拒绝之前会把
         「含 course 才必填 timetable」的判定误触发，报错指向错误方向。 */
      if (item.endSection < item.startSection) {
        rejected.push({ index, kind, reason: "range", detail: "endSection < startSection" });
        continue;
      }
      courseCount++;
      items.push({ ...item, weeks: normalizeWeeks(item.weeks) });
      continue;
    }
    // 正则只认 yyyy-mm-dd 的形状，2026-02-31 这类越界日期要在语义层拦下。
    if (item.kind === "event" && !parseLocalDate(item.date)) {
      rejected.push({ index, kind, reason: "date", detail: `date: 不存在的日期（${item.date}）` });
      continue;
    }
    items.push(item);
  }

  // 课表上下文按「含 course 才必填」判定，且起点必须是周一——否则整学期周号
  // 会整体偏移，属于规格 §4 的硬契约（宁可整批拒绝，不做静默吸附）。
  if (courseCount > 0) {
    if (!batch.timetable) {
      return { ok: false, error: "timetable: 含 course 条目时必填" };
    }
    const start = parseLocalDate(batch.timetable.semesterStart);
    if (!start || start.getDay() !== 1) {
      return { ok: false, error: "timetable.semesterStart: 必须是第一周周一" };
    }
  }

  return {
    ok: true,
    plan: {
      source: batch.source,
      batchId: batch.batchId,
      timezone: batch.timezone,
      timetable: batch.timetable
    },
    items,
    rejected
  };
}
