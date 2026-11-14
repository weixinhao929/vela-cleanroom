/**
 * 外部日程摄取的落盘层（docs/specs/schedule-ingest.md §5「Vela 是执行器」；
 * 待办镜像分支见 docs/specs/todoist-mirror.md §4）。
 *
 * 只做「把已确认的条目写进前端权威数据链路」这一件事，且全部复用各组件
 * 自己的写路径——不新开存储通道：
 *  - course → 课程表小组件的 profiles 配置（saveWidgetConfig，同窗经
 *    CHANGE_EVENT 即时重读；跨窗由 state:layout 的 widget-config 投影）；
 *  - event  → 日历小组件的 localStorage 事件表（calendar-shared 的
 *    appendCalendarEvents，写盘后广播让宿主重读）；
 *  - deadline → app-store 的 addDeadline（SQLite/localStorage 写穿由 store 负责）；
 *  - task → app-store 的 upsertTask/deleteTask 镜像对账（见
 *    {@link writeTasks}：id = `<source>:<externalId>` 稳定键 + 基线比对）。
 *
 * 目标组件缺失时就地补建（与 PinOnSnipHandler 的 addWidget 同款），否则
 * 「让 Agent 配好我的课表」在空画布上无法落地。
 *
 * 课程批次的语义与「导入课表」一致：**整表覆盖当前激活方案**（课表本就是
 * 整学期的快照，增量拼接会留下过期课程）。确认弹层会明示这一点。
 */

import { appendCalendarEvents, normalizeCalendarEvent } from "../../widget/widgets/calendar-shared";
import { getWidgetMeta } from "../../widget/registry";
import { isValidTimeZone } from "../../domain/schedule-ingest";
import {
  loadProfiles,
  profilesPatch,
  activeProfileIdOf,
  type TimetableProfile,
  type TimetableSession
} from "../../widget/timetable";
import { loadWidgetConfig, saveWidgetConfig } from "../../widget/widget-config";
import { useWidgetStore } from "../../widget/widget-store";
import { useAppStore } from "../../store/app-store";
import { useSettingsStore, type TodoistConflictPolicy } from "../../store/settings-store";
import { sameFieldsAs, readBaseline, writeBaseline, locallyTouched } from "../../lib/mirror-baseline";
import { canonicalJson } from "../../lib/canonical-json";
import { passesLabelFilter, queueWrite, toTaskPayload } from "../../lib/todoist-push";
import type { Task } from "../../domain/schemas";
import type { CourseItem, EventItem, DeadlineItem, IngestItem, TaskItem } from "../../domain/schedule-ingest";

/** 落盘统计：`skipped` = 已选但未写入（去重命中 / 无目标承载）。 */
type IngestApplyResult = {
  written: number;
  skipped: number;
  /** 首个失败的英文/中文细节；空串 = 全部成功。 */
  error: string;
  /** 外发到 Todoist 成功入队的条数（外部投递通道 + 用户勾选 + 双闸放行）。
   *  镜像通道恒为 0——远端权威，不往回推。 */
  pushed: number;
};

/** 找到首个某类型的小组件实例；没有就补建一个。 */
function ensureInstance(type: string): string {
  const store = useWidgetStore.getState();
  const existing = store.instances.find((i) => i.type === type)?.id;
  if (existing) return existing;
  const size = getWidgetMeta(type)?.defaultSize ?? { w: 320, h: 320 };
  return store.addWidget(type, size);
}

/** 课程条目 → 课表会话（id 与 rawName 就地补齐，其余字段一一对应）。 */
function toSession(item: CourseItem): TimetableSession {
  return {
    id: crypto.randomUUID(),
    name: item.name,
    rawName: item.name,
    day: item.day,
    startSection: item.startSection,
    endSection: item.endSection,
    weeks: item.weeks,
    weeksLabel: item.weeksLabel,
    location: item.location,
    teacher: item.teacher
  };
}

/** 整表覆盖某课程表实例的激活方案。 */
function writeCourses(
  instanceId: string,
  courses: CourseItem[],
  timetable: { semesterStart: string; totalWeeks: number }
): void {
  const cfg = loadWidgetConfig(instanceId);
  const profiles = loadProfiles(cfg);
  const activeId = activeProfileIdOf(cfg, profiles);
  const data = {
    semesterStart: timetable.semesterStart,
    totalWeeks: timetable.totalWeeks,
    sessions: courses.map(toSession),
    importedAt: Date.now()
  };
  const nextProfiles: TimetableProfile[] = profiles.some((p) => p.id === activeId)
    ? profiles.map((p) => (p.id === activeId ? { ...p, data } : p))
    : [{ id: activeId || "default", name: "默认课表", data }];
  saveWidgetConfig(instanceId, { ...cfg, ...profilesPatch(nextProfiles, activeId || nextProfiles[0].id) });
}

/** IANA 时区在某时刻的偏移（tz 墙钟 − UTC，毫秒）。 */
function tzOffsetMs(tz: string, at: number): number {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  });
  const parts = dtf.formatToParts(new Date(at));
  const get = (t: string) => Number(parts.find((x) => x.type === t)?.value ?? "0");
  const wall = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour") % 24, get("minute"), get("second"));
  return wall - at;
}

const pad2 = (n: number) => String(n).padStart(2, "0");

/**
 * 批次时区的墙钟（date + HH:MM）→ 本机墙钟（R10-P2-9）。
 *
 * 契约（规格 §4）声明 event 的 `date + HH:MM` 按批次 `timezone` 解释，而本地
 * 事件表存的是本机墙钟——旧实现校验完 timezone 就再没消费它，跨时区机器上
 * 整体偏移（批次 Asia/Shanghai + 机器 UTC 时，14:00 的组落到 UTC 14:00）。
 * 用偏移两次迭代收敛 DST 边界；"24:00" 经 Date.UTC 自然滚到次日零点。
 */
function tzWallToLocal(date: string, hhmm: string, tz: string): { date: string; time: string } | null {
  const [y, m, d] = date.split("-").map(Number);
  const [hh, mm] = hhmm.split(":").map(Number);
  if (!y || !m || !d || Number.isNaN(hh) || Number.isNaN(mm)) return null;
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  let off = tzOffsetMs(tz, guess);
  off = tzOffsetMs(tz, guess - off);
  const local = new Date(guess - off);
  return {
    date: `${local.getFullYear()}-${pad2(local.getMonth() + 1)}-${pad2(local.getDate())}`,
    time: `${pad2(local.getHours())}:${pad2(local.getMinutes())}`
  };
}

/** 日历事件条目 → 日历草稿（走 normalizeCalendarEvent，与手工/ICS 同口径）。
 *  `timezone` 非空且与本机不同时，定时事件按批次时区换算成本机墙钟；
 *  全天事件（无 startTime）日期本身无时刻，按批次日历日落库不换算。 */
function toEventDrafts(
  events: EventItem[],
  timezone: string
): { date: string; event: NonNullable<ReturnType<typeof normalizeCalendarEvent>> }[] {
  const localTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const convert = !!timezone && timezone !== localTz && isValidTimeZone(timezone);
  const out: { date: string; event: NonNullable<ReturnType<typeof normalizeCalendarEvent>> }[] = [];
  for (const e of events) {
    let date = e.date;
    let startTime = e.startTime;
    let endTime = e.endTime;
    if (convert && e.startTime) {
      const s = tzWallToLocal(e.date, e.startTime, timezone);
      if (s) {
        date = s.date;
        startTime = s.time;
        if (e.endTime) {
          const en = tzWallToLocal(e.date, e.endTime, timezone);
          if (en) endTime = en.time;
        }
      }
    }
    const ev = normalizeCalendarEvent({
      text: e.title,
      time: startTime,
      endTime,
      repeat: e.repeat,
      location: e.location,
      note: e.note
    });
    if (ev) out.push({ date, event: ev });
  }
  return out;
}

/**
 * 两条 deadline 是否「同一件事」：标题相同且截止时刻相同。
 *
 * F8-12：此前按 ISO 字符串全等比较，而 schema 只校验
 * `datetime({ offset: true })` 不归一化写法——`2026-10-26T12:00:00Z` 与
 * `2026-10-26T20:00:00+08:00` 是同一时刻却判不出重复，重投的僵尸草稿会
 * 重复入库。先按字符串比（绝大多数命中，零解析开销），再按解析后的时刻比；
 * 任一侧解析失败退回字符串结论，不做「NaN 恒不等」的宽松放行。
 */
function sameDeadlineTime(a: string, b: string): boolean {
  if (a === b) return true;
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  return Number.isFinite(ta) && Number.isFinite(tb) && ta === tb;
}

/**
 * 把已确认的条目写入本地。
 *
 * @param items - 契约层校验通过的条目（顺序即预览顺序）。
 * @param timetable - 批次课表上下文（含 course 时必有）。
 * @param excluded - 用户在预览中取消勾选的条目下标（相对 `items`）。
 * @param source - 批次来源标识（task 条目的本地 id 前缀 + **通道声明**，
 *   见 {@link writeTasks} 的通道表）。
 * @param timezone - 批次时区（event 定时项的墙钟按此解释，R10-P2-9）。
 * @param syncToTodoist - 用户在确认卡上逐条勾选的「同步到 Todoist」下标集
 *   （相对 `items`）。仅对**外部投递通道**的 task 条目生效：这些待办是用户
 *   委托创建的、远端尚无实体，按新建口径外发 Create。内建镜像通道忽略此参数
 *   （远端才是权威，往回推会成环）。
 * @returns 写入 / 跳过条数、首个错误与外发成功投递的条数。**async**：task
 *  分支 await 真实落库结果（计数与 local-wins 基线只认成功——乐观计数曾把
 *  「落库全失败」报成「已导入 N 条」，且基线误推进会让本地行被误判为「用户改过」
 *  而永久跳过同步）；记录修复自 2026-10-15 实机验证（upsert_task 参数线协议
 *  不匹配）。其余分支沿用既有 fire-and-forget 口径。
 */
export async function applyIngestItems(
  items: IngestItem[],
  timetable: { semesterStart: string; totalWeeks: number } | undefined,
  excluded: ReadonlySet<number>,
  source = "",
  timezone = "",
  syncToTodoist?: ReadonlySet<number>
): Promise<IngestApplyResult> {
  const selected = items.filter((_, i) => !excluded.has(i));
  const courses = selected.filter((i): i is CourseItem => i.kind === "course");
  const events = selected.filter((i): i is EventItem => i.kind === "event");
  const deadlines = selected.filter((i): i is DeadlineItem => i.kind === "deadline");

  let written = 0;
  let skipped = 0;
  let error = "";
  let pushed = 0;

  if (courses.length && !timetable) {
    /* R10-P3：无课表上下文时课程无处落地——旧实现静默丢弃（既不计 written
       也不计 skipped），调用方看到「全部成功」是假成功。域层已挡（含 course
       必须带 timetable），这里是导出 API 的防御。 */
    skipped += courses.length;
    error ||= "course 条目缺少 timetable 上下文";
  }
  if (courses.length && timetable) {
    try {
      writeCourses(ensureInstance("timetable"), courses, timetable);
      written += courses.length;
    } catch (e) {
      error ||= e instanceof Error ? e.message : String(e);
      skipped += courses.length;
    }
  }

  if (events.length) {
    const drafts = toEventDrafts(events, timezone);
    // normalizeCalendarEvent 可能拒收个别条目（非法时间等）——按未写入计。
    skipped += events.length - drafts.length;
    if (drafts.length) {
      try {
        const { added, skipped: dup } = appendCalendarEvents(ensureInstance("calendar"), drafts);
        written += added;
        skipped += dup;
      } catch (e) {
        error ||= e instanceof Error ? e.message : String(e);
        skipped += drafts.length;
      }
    }
  }

  for (const d of deadlines) {
    try {
      const store = useAppStore.getState();
      /* R10-P1-2：deadline 写入无幂等（addDeadline 永远 append 新 id），僵尸
         pending 被二次消费会重复入库；按 标题+截止 去重（与 event 的签名
         去重同口径）。同批次内的完全重复条目也被此处吸收。
         F8-12：截止按**时刻**比（见 sameDeadlineTime），等价时刻的两种 ISO
         写法才算同一件事。 */
      if (store.deadlines.some((x) => x.title === d.title && sameDeadlineTime(x.dueAt, d.dueAt))) {
        skipped += 1;
        continue;
      }
      store.addDeadline(d.title, d.dueAt, d.repeat);
      written += 1;
    } catch (e) {
      error ||= e instanceof Error ? e.message : String(e);
      skipped += 1;
    }
  }

  if (selected.some((i) => i.kind === "task")) {
    /* P1-10：**原始下标是 writeTasks 的输入契约**，不再传裸数组。
       `syncToTodoist` 是确认卡按**原始 `items` 下标**勾出来的，而 tasks 已按
       kind / excluded 过滤过；把过滤后的数组交给 writeTasks 再拿它的下标去
       `has(i)` 必然错位（[deadline, taskA, taskB] 勾 A=1 → 命中 tasks[1]=B）。
       先把 i 与条目绑成对象再过滤，剔除的条目就不会影响其它条目的下标。
       用 entries 定位而非 indexOf：同批次可能有内容完全相同的条目对象。 */
    const taskEntries: TaskEntry[] = items
      .map((item, i) => ({ item, i }))
      .filter((e): e is { item: TaskItem; i: number } => e.item.kind === "task" && !excluded.has(e.i))
      .map(({ item, i }) => ({ item, sourceIndex: i }));
    if (import.meta.env.DEV) {
      // 契约自检（仅 DEV）：下标必须唯一且在原始 items 范围内，否则外发会错位。
      const seen = new Set<number>();
      for (const { sourceIndex } of taskEntries) {
        if (seen.has(sourceIndex) || sourceIndex < 0 || sourceIndex >= items.length) {
          // 开发者断言（仅 DEV），不进 i18n 词典：文案面向实现者而非用户。
          throw new Error(`ingest: task sourceIndex out of range or duplicated (${sourceIndex})`);
        }
        seen.add(sourceIndex);
      }
    }
    const r = await writeTasks(taskEntries, source, syncToTodoist);
    written += r.written;
    skipped += r.skipped;
    error ||= r.error;
    pushed = r.pushed;
  }

  return { written, skipped, error, pushed };
}

/* ---------------------------------------------------------------- 待办镜像 */

/** 墓碑消歧的判据：本地行是否已勾选（无行 = 未勾选，走删除分支）。
 *  语义：远端把它移出 active 时，本地勾选态是唯一的「谁完成的」线索
 *  （Todoist sync 对完成与删除都给 is_deleted，见 todoist-writeback.md §0.1）。 */
function isCompletedLocally(local: Task | undefined): boolean {
  return local?.completed === true;
}

/** 镜像行的来源标签（UI 区分「本地待办」与「外部镜像」）。 */
const MIRROR_TAG = "Todoist";

/** 外部投递行的来源标签——与镜像行区分，UI 上「谁投的」一眼可辨。 */
const INGEST_TAG = "Ingest";

/** 内建镜像通道标识（与 Rust `todoist.rs` 的 SOURCE_TODOIST 同口径）。
 *
 *  **这是两条语义完全不同的通道，`source` 是它们的声明而非展示标签：**
 *
 *  | 通道 | 来源 | task 条目的语义 | 写回方向 |
 *  | ---- | ---- | ---------------- | -------- |
 *  | 内建镜像 | Vela 自己的 Todoist 轮询（`source:"todoist"`） | 远端行的本地副本 | 不推（远端是权威，见 todoist-writeback.md §4.1） |
 *  | 外部投递 | 任何 Agent / 脚本（`source:"agent:x"` 等） | 用户委托创建的**新**待办 | 可推 Create（它在远端没有任何实体） |
 *
 *  早先的实现对两者一刀切按镜像处理（`upsertTask` 不推），导致外部投递的待办
 *  永远只落本地、进不了 Todoist——用户明确要求「Agent 放进去的要能上 Todoist」。
 *  同时 `source` 无保留字，外部方冒名 `todoist` 即可让条目落进真实镜像命名空间，
 *  与轮询写入的行无法区分（P1 缺陷）。这里按通道分流，一次改动同时根治两者：
 *  冒名的批次仍会被当作镜像通道处理（不外发任何远端写），真实的新建走 Create。 */
const MIRROR_CHANNEL_SOURCE = "todoist";

/** 该批次是否走内建镜像通道。 */
function isMirrorChannel(source: string): boolean {
  return source === MIRROR_CHANNEL_SOURCE;
}

/** 外部投递上云的双闸判定（两道都过才推）。
 *
 *  ① `ingestPushToTodoist`（新增，独立外发闸，默认关）——外部输入影响云端
 *     数据，值得与「我自己改的要不要同步」分开管；用户不必靠「记得同时关
 *     两个开关」来兜底。
 *  ② `todoistPushEnabled`（既有写回总闸）+ 标签前缀过滤——与用户在 Vela 里
 *     手动新建任务共用同一套写回策略，不新增第二套标签语义。
 *
 *  与 app-store 的 `writebackAllows` 同构但多了①；刻意不在此处复述标签过滤
 *  逻辑，改为复用 `passesLabelFilter`。 */
function ingestPushAllowed(task: Pick<Task, "tags">): boolean {
  const n = useSettingsStore.getState().notifications;
  if (!n.ingestPushToTodoist) return false;
  if (!n.todoistPushEnabled) return false;
  return passesLabelFilter(task, n.todoistPushLabelPrefix);
}

/** 镜像行的本地 id 派生：`<source>:<externalId>`。Rust diff 侧同口径
 *  （schedule_ingest 的 source 字段即批次来源，Todoist 轮询为 "todoist"）。 */
function mirrorId(source: string, externalId: string): string {
  return `${source}:${externalId}`;
}

/** 本地行与镜像目标态在**用户可编辑字段**上是否已一致（一致 ⇒ 无需写库）。
 *
 *  字段策略不在本文件复述：它单点在 lib/mirror-baseline（身份/系统字段之外逐键
 *  规范化比较、缺省按 schema 补齐），与 local-wins 的「用户动过」判定共用同一份
 *  口径。此前这里手列一遍 `title/dueAt/priority/completed/tags`——Task 新增字段时
 *  两处都得记得改，漏一处就会把「已一致」读成「有变化」而在每轮轮询里白写一次库。
 *  比较字段集取**目标态**的（{@link sameFieldsAs}）：本地独有、镜像不携带的字段
 *  不参与，否则新字段会让每轮都判「有变化」。 */
function sameAsDesired(local: Task, desired: Omit<Task, "id" | "createdAt" | "sortOrder">): boolean {
  return sameFieldsAs(desired, local);
}

/**
 * 待办条目 + 它在**原始 `items`** 里的下标（P1-10）。
 *
 * `syncToTodoist` 的坐标系是原始 items，而本函数只收到 task 条目；把下标绑在
 * 条目上一起传，才能让「勾选」与「条目」永远对得上。类型上强制携带该字段——
 * 未来新增调用方也躲不掉这次换算。
 */
type TaskEntry = { item: TaskItem; sourceIndex: number };

/**
 * 待办条目落盘（两条通道语义不同，见 {@link isMirrorChannel} 的通道表）。
 *
 * **镜像通道**（`source === "todoist"`，Vela 自家轮询）：
 *  - 覆盖策略（settings.notifications.todoistConflictPolicy）：
 *    `poll-wins`（默认）远端无条件覆盖本地；`local-wins` 本地改过的行跳过。
 *  - 删除只认显式 `removed` 标记，不凭批次内缺席推断。
 *  - 删除一律走 {@link useAppStore.deleteMirrorRow}（**不回传 Todoist**，与
 *    upsert 不推对称）；upsert 也从不外发——远端才是权威，往回推会成环。
 *
 * **外部投递通道**（其他 source，Agent 委托创建的新待办）：
 *  - 语义等同用户在 Vela 里手动新建，故按 `addTask` 的口径外发 Create；
 *  - 受两道闸约束：`todoistPushEnabled`（既有写回总闸 + 标签前缀过滤）与
 *    新增的 `ingestPushToTodoist`（独立外发闸，默认关）——外部输入影响云端
 *    数据，值得单独一道，用户不必靠「记得同时关两个开关」来兜底；
 *  - `removed` 仍然只删本地（本地行从未上过云，不存在远端实体可删）。
 *
 * async：upsert 走 store.upsertTask（可等待，见 app-store 注释），落库失败的行
 * 不计 written、不推进基线。
 *
 * @param entries - task 条目及其在**原始 `items`** 里的下标（见 {@link TaskEntry}）。
 *   计数（written/skipped/pushed）与遍历都按 entries 走，不再依赖过滤后的数组下标。
 * @param syncSet - 用户在确认卡上逐条勾选的「同步到 Todoist」下标集，坐标系是
 *   **原始 items**（即 `TaskEntry.sourceIndex`）。仅对外部投递通道有意义；
 *   镜像通道恒忽略（远端权威，不往回推）。
 */
async function writeTasks(
  entries: TaskEntry[],
  source: string,
  syncSet: ReadonlySet<number> | undefined
): Promise<{ written: number; skipped: number; error: string; pushed: number }> {
  const mirrorChannel = isMirrorChannel(source);
  const policy: TodoistConflictPolicy = useSettingsStore.getState().notifications.todoistConflictPolicy ?? "poll-wins";
  const store = useAppStore.getState();
  const localById = new Map(store.tasks.map((t) => [t.id, t]));
  /* local-wins 的基线机制对**两条通道都生效**：它的语义是「用户在 Vela 侧
     改过的行，跳过外部覆盖」——这正是用户对自己数据的保护，与行从哪来无关。
     镜像通道是它的原始场景（远端轮询 vs 本地编辑），外部投递同样适用。 */
  const baseline = policy === "local-wins" ? readBaseline() : null;
  const nextBaseline: Record<string, string> = baseline ? { ...baseline } : {};
  const batchIds = new Set(entries.map(({ item }) => mirrorId(source, item.externalId)));

  let written = 0;
  let skipped = 0;
  let error = "";
  let pushed = 0;

  for (const { item, sourceIndex } of entries) {
    const id = mirrorId(source, item.externalId);
    const local = localById.get(id);

    if (item.removed || (item.tombstone && !isCompletedLocally(local))) {
      // 墓碑消歧（todoist-writeback.md §0.1）：远端把它移出了 active 集合，
      // 但没说完成还是删除。判据是本地行是否已勾选——
      //  已勾选 = 用户（我们）完成了它 → 保留行（completed 状态已对）；
      //  未勾选 = 远端删除 → 走删除对账。
      // 不消歧会怎样：用户在 Vela 勾选 → close 推给 Todoist → 下一轮墓碑到达
      // → 若一律当删除，用户刚勾的那行凭空消失（数据丢失）。
      if (!local) {
        // 本地本来就没有：无需删（基线残留一并清掉）。
        if (baseline) delete nextBaseline[id];
        continue;
      }
      // local-wins：本地改过的行连删除也跳过——删了用户的编辑就没了。
      if (baseline && locallyTouched(local, baseline[id])) {
        skipped += 1;
        continue;
      }
      try {
        /* 走 deleteMirrorRow 而非 deleteTask：镜像删除对账**不回传 Todoist**。
           语义是「远端已把它移出 active 集合」，再对远端发一次 delete 既多余，
           又会在 source 被外部投递方冒名（`source:"todoist"` 落进 `todoist:`
           命名空间）时把已发生的删除变成对真实任务的二次破坏性写入——而用户
           在确认卡上只看到「移除：xxx」。远端删除只由用户手动删本地行触发。 */
        store.deleteMirrorRow(id);
        written += 1;
      } catch (e) {
        error ||= e instanceof Error ? e.message : String(e);
        skipped += 1;
      }
      if (baseline) delete nextBaseline[id];
      continue;
    }
    if (item.tombstone && isCompletedLocally(local)) {
      // 墓碑 + 本地已勾选 = 远端完成（不是删除）。行要留下，且 completed 已对：
      // 基线跟上即可，不写库（写入只会产生一次无意义 upsert）。
      if (baseline) nextBaseline[id] = canonicalJson(local);
      continue;
    }

    /* 来源标签按通道打（P1 修复）：早先对所有 task 条目硬打 `Todoist`，外部
       Agent 投递的行在 UI 上与真镜像行一模一样——既误导用户，也正是外部方
       冒名 `source:"todoist"` 难以被识别的帮佣。 */
    const channelTag = mirrorChannel ? MIRROR_TAG : INGEST_TAG;
    const tags = item.tags.some((t) => t === channelTag) ? item.tags : [...item.tags, channelTag];
    const desired = {
      title: item.title,
      dueAt: item.dueAt,
      priority: item.priority,
      completed: item.completed,
      tags
    };
    if (local && sameAsDesired(local, desired)) {
      // 无变化：不写，但基线要跟上（local-wins 的判定依赖它）。
      if (baseline) nextBaseline[id] = canonicalJson(desired);
      continue;
    }
    if (baseline && local && locallyTouched(local, baseline[id])) {
      skipped += 1;
      continue;
    }
    /* 插入与更新共用 upsert_task（Rust 侧 INSERT … ON CONFLICT DO UPDATE）：
       await 真实落库结果——失败不计 written、不推进基线（基线误推进会让
       本地行被下一轮误判为「用户改过」而永久跳过同步）。失败已由 store
       动作弹标准 persist toast，这里只归入 skipped 与 error。createdAt /
       sortOrder 沿用本地行：Rust 冲突侧本就不动这两列，内存态保持一致。 */
    try {
      await store.upsertTask({
        id,
        title: desired.title,
        completed: desired.completed,
        createdAt: local?.createdAt ?? new Date().toISOString(),
        dueAt: desired.dueAt,
        priority: desired.priority,
        tags: desired.tags,
        sortOrder: local?.sortOrder ?? 0
      });
      written += 1;
    } catch (e) {
      error ||= e instanceof Error ? e.message : String(e);
      skipped += 1;
      continue;
    }
    if (baseline) nextBaseline[id] = canonicalJson(desired);
    /* 外部投递通道：这条待办是**用户委托创建的新任务**，远端尚无实体，按
       `addTask` 的口径外发 Create（两道闸都过才推，见函数头）。已存在映射
       的重投由 Rust 的 `task_external_refs` 反查转 Update，不会重复建。
       镜像通道恒不走这里——远端才是权威，往回推会成环。 */
    /* 外发判定用**原始 items 下标**（`sourceIndex`），不是过滤后的数组下标：
       混装批次里 tasks 的序号与用户在确认卡上勾的序号不是同一个坐标系。 */
    if (!mirrorChannel && syncSet?.has(sourceIndex) && ingestPushAllowed(desired)) {
      queueWrite({ kind: "create", localId: id, payload: toTaskPayload(desired) });
      pushed += 1;
    }
  }

  if (baseline) {
    // 基线修剪：本地已不存在且不在本批的条目清掉（用户手动删了镜像行）。
    const live = new Set(useAppStore.getState().tasks.map((t) => t.id));
    for (const id of Object.keys(nextBaseline)) {
      if (!live.has(id) && !batchIds.has(id)) delete nextBaseline[id];
    }
    writeBaseline(nextBaseline);
  }
  return { written, skipped, error, pushed };
}
