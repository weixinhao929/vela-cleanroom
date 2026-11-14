/**
 * W-013 事件编辑共享类型与常量：事件结构、色板与提醒档位（编辑器与归一化逻辑共用）。
 * 类型放在这里而不是 CalendarWidget：弹层组件（calendar-event-editor）若反向
 * import 宿主组件，会形成 widget ↔ 弹层的循环依赖。
 */
import type { IcsEvent } from "../../lib/ics";
import { remoteHoliday } from "../../lib/holiday-update";
import { getLunarMonthDay } from "../../lib/lunar";
import { scheduleMirrorSync } from "../../lib/local-backup";
import { pruneCorruptQuarantineCopies } from "../../lib/quarantine-prune";
import { SYNC_EVENTS, emitWithRetry } from "../../lib/sync/events";
import { CALENDAR_KEY_PREFIX, calendarKey } from "../../lib/storage-keys";
import { currentWindowLabel, isTauri } from "../../lib/tauri";

/** 重复规则：基础五种 + 工作日（跟随法定调休）/ 每月最后一天 / 农历每年 / 艾宾浩斯复习。 */
export type CalendarRepeat =
  "none" | "daily" | "weekly" | "monthly" | "yearly" | "workday" | "monthEnd" | "lunarYearly" | "ebbinghaus";

/** 艾宾浩斯复习节点（距锚点天数；锚点日本身为第 0 天首学）。 */
const EBBINGHAUS_OFFSETS = [0, 1, 2, 4, 7, 15, 30];

/** 不支持「每 N 个周期」间隔的规则（编辑器隐藏间隔输入）。 */
export const FIXED_STEP_REPEATS: CalendarRepeat[] = ["workday", "monthEnd", "lunarYearly", "ebbinghaus"];

/**/
export type CalendarEvent = {
  id: string;
  text: string;
  /** HH:MM；空 = 全天事件。 */
  time: string;
  /** HH:MM 结束；空 = 默认时长（展示层按 60 分钟）。 */
  endTime: string;
  /** 主题色（hex；空 = 默认）。 */
  color: string;
  /** 重复规则；none = 仅锚点日。 */
  repeat: CalendarRepeat;
  /** 间隔倍数（每 N 个周期；1 = 每）。 */
  repeatEvery: number;
  /** 重复终止日（YYYY-MM-DD，含当日；空 = 永久）。 */
  repeatUntil: string;
  /** 全天多日事件的结束日（YYYY-MM-DD，含当日；空 = 单日）。
   *  仅当 time 为空（全天）且不重复时有意义；定时事件一律为空。 */
  endDate: string;
  /** 单次删除的例外日期键（重复事件「仅此日」删除；含锚点日）。 */
  excepted: string[];
  /** 提前提醒（分钟；0 = 不提醒）。 */
  remind: number;
  /** 地点；空 = 无。 */
  location: string;
  /** 备注；空 = 无。 */
  note: string;
  /** 已完成的发生日键（不重复事件 = 锚点日；重复事件逐次记录）。
   *  可选：外部构造的字面量可省略，读入层补 []。 */
  doneOn?: string[];
  /** 倒数日：在卡片底部倒数条显示「距 X 还有 N 天」。 */
  countdown?: boolean;
};

/** 事件在 dayKey 这一次是否已完成。 */
export function isDoneOn(ev: CalendarEvent, dayKey: string): boolean {
  return !!ev.doneOn && ev.doneOn.includes(dayKey);
}

/** W-013 事件主题色板（空 = 跟随主题默认色）。 */
export const EVENT_COLORS = ["", "#5b8def", "#f59e0b", "#34d399", "#fb7185", "#8b7cf8"];

/** W-013 提前提醒档位（分钟；0 = 不提醒）。 */
export const REMIND_CHOICES = [0, 5, 15, 30, 60];

/** 重复间隔上限（每 N 天/周/月/年）。 */
export const MAX_REPEAT_EVERY = 30;

/* ------------------------------------------------------------------ */
/* 存储 / 读取 / 重复展开（W-013 领域层：今日概览等聚合方与组件共用；
   键型同步登记在 instance-data.ts 的迁移说明里）。 */
/* ------------------------------------------------------------------ */

/** 事件表：锚点日期键（YYYY-MM-DD）→ 当日事件列表。 */
export type EventMap = Record<string, CalendarEvent[]>;

/** 事件按 instanceId 持久化到 localStorage（兼容旧版纯文本数组）。 */
export function calendarEventsKey(instanceId: string): string {
  return calendarKey(instanceId);
}

/** 重复规则白名单。 */
const REPEATS: CalendarRepeat[] = [
  "none",
  "daily",
  "weekly",
  "monthly",
  "yearly",
  "workday",
  "monthEnd",
  "lunarYearly",
  "ebbinghaus"
];
/**
 * 日期键「形状 + 日历有效性」判定（R10-P3：只查形状会放行 2026-02-30 这类
 * 不存在的日期——它会以字符串比较参与 repeatUntil/endDate 判定，让事件静默
 * 早终止或延跨度；parseCalendarKey 的 Date 往返是唯一权威口径）。
 */
const isValidDayKey = (v: unknown): v is string => typeof v === "string" && parseCalendarKey(v) !== null;

/** "9:05"/"09:05" → 545；非法返回 null，结束时间可显式允许 24:00。 */
export function hhmmToMin(v: string, allowEndOfDay = false): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(v.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (min > 59 || h > (allowEndOfDay ? 24 : 23) || (h === 24 && min !== 0)) return null;
  return h * 60 + min;
}

/** 分钟数 → "HH:MM"。 */
export function minToHHMM(min: number): string {
  const m = Math.max(0, Math.min(24 * 60, Math.round(min)));
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}

/**
 * 内容派生的确定性事件 id（F4-07）。
 *
 * 无 id 的旧数据（字符串形态 / 手改库 / 外部工具写入）此前每次读入都现场
 * `crypto.randomUUID()`：提醒调度的去重键含 `event.id`，每 30s 重读一次就换
 * 一次 id，窗口内同一件事被反复推送；`loadCalendarEvents` 自己不回写，随机
 * id 也无法固化。改为由「锚点日 + 内容」经 FNV-1a 派生——同一份存储每次读到
 * 的 id 恒定，日历卡是否挂载过不影响。
 *
 * 同锚点日出现两条完全相同内容的无 id 事件时，调用方（loadCalendarEvents）
 * 负责后缀递增去碰撞。
 */
function derivedEventId(seed: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `ev-${(h >>> 0).toString(36)}`;
}

/** 由派生 id 标记（`ev-`）判断这条 id 是否为本层生成（需要去碰撞）。 */
const DERIVED_ID_RE = /^ev-[0-9a-z]+$/;

/** 归一化单条事件载荷（字符串视为无时间的一天事件；非法返回 null）。
    v2 字段缺失时补默认值——旧数据（v1：无 endTime/repeatEvery/…）读取即迁移。
    `idSeed` 为缺 id 事件的确定性 id 种子（锚点日键，见 {@link derivedEventId}）；
    不给则退回随机 id（新建/摄取的草稿，id 落到存储后即固定）。 */
export function normalizeCalendarEvent(raw: unknown, idSeed?: string): CalendarEvent | null {
  const fallbackId = (contentSeed: string) =>
    idSeed ? derivedEventId(`${idSeed}|${contentSeed}`) : crypto.randomUUID();
  if (typeof raw === "string") {
    const t = raw.trim();
    return t
      ? {
          id: fallbackId(t),
          text: t,
          time: "",
          endTime: "",
          color: "",
          repeat: "none",
          repeatEvery: 1,
          repeatUntil: "",
          endDate: "",
          excepted: [],
          remind: 0,
          location: "",
          note: "",
          doneOn: [],
          countdown: false
        }
      : null;
  }
  if (!raw || typeof raw !== "object") return null;
  const e = raw as Record<string, unknown>;
  const text = typeof e.text === "string" ? e.text.trim() : "";
  if (!text) return null;
  const rawTimeValue = typeof e.time === "string" ? hhmmToMin(e.time) : null;
  const rawEndValue = typeof e.endTime === "string" ? hhmmToMin(e.endTime, true) : null;
  const rawTime = rawTimeValue === null ? "" : minToHHMM(rawTimeValue);
  // 结束时间早于开始时间视为未设置（展示层回退默认时长）。
  const endTime =
    rawTimeValue !== null && rawEndValue !== null && rawEndValue > rawTimeValue ? minToHHMM(rawEndValue) : "";
  const remind = Number(e.remind);
  const every = Number(e.repeatEvery);
  const repeat = REPEATS.includes(e.repeat as CalendarRepeat) ? (e.repeat as CalendarRepeat) : "none";
  // 多日跨度仅属于「全天 + 不重复」事件；定时/重复事件携带的 endDate
  // 在读入层即剥离（编辑器源头也不让并存），避免展开口径歧义。
  const rawEndDate = !rawTime && repeat === "none" && isValidDayKey(e.endDate) ? e.endDate : "";
  return {
    id: typeof e.id === "string" && e.id ? e.id : fallbackId(`${text}|${rawTime}|${repeat}`),
    text,
    time: rawTime,
    endTime,
    color: typeof e.color === "string" && /^#[0-9a-fA-F]{6}$/.test(e.color) ? e.color : "",
    repeat,
    repeatEvery: Number.isFinite(every) && every >= 1 && every <= MAX_REPEAT_EVERY ? Math.floor(every) : 1,
    repeatUntil: isValidDayKey(e.repeatUntil) ? e.repeatUntil : "",
    endDate: rawEndDate,
    excepted: Array.isArray(e.excepted) ? [...new Set(e.excepted.filter((k): k is string => isValidDayKey(k)))] : [],
    remind: Number.isFinite(remind) && REMIND_CHOICES.includes(remind) ? remind : 0,
    location: typeof e.location === "string" ? e.location.trim().slice(0, 120) : "",
    note: typeof e.note === "string" ? e.note.trim().slice(0, 500) : "",
    doneOn: Array.isArray(e.doneOn) ? [...new Set(e.doneOn.filter((k): k is string => isValidDayKey(k)))] : [],
    countdown: e.countdown === true
  };
}

/**
 * 解析失败时按仓库既定约定抢救原文：另存 `${key}.corrupt-<ts>` 并移除原键。
 *
 * FW1-05：读入层此前解析失败直接返回空表，`useCalendarEvents` 的写盘 effect
 * 挂载首帧就把 `{}` 写回同一键——原始事件（断电写坏 / 手工改库 / 旧格式）被
 * 永久覆盖。写副本前先清旧隔离副本（与 persistence 适配器同策略），移除原键
 * 让后续读取不再反复隔离同一份垃圾。
 *
 * @param key - 损坏的存储键。
 * @param raw - 损坏的原始文本（原样保存，便于人工取证恢复）。
 */
function quarantineCorrupt(key: string, raw: string): void {
  // 隔离副本自身永不再隔离（否则取证副本会被反复改名成链式键）。
  if (key.includes(".corrupt-")) return;
  try {
    pruneCorruptQuarantineCopies(key);
    localStorage.setItem(`${key}.corrupt-${Date.now()}`, raw);
    localStorage.removeItem(key);
  } catch {
    // best-effort：隔离失败不能阻断读取（下方 warn 仍留证据）。
  }
  console.warn("[calendar-shared] corrupt event table quarantined for recovery:", key);
  /* P3-29：与便签隔离同口径——用户要能看见「日历事件表损坏、原文已另存」，
     而不是发现某天的事件凭空消失。 */
  void import("../../i18n-lite")
    .then(async ({ t }) => {
      const { pushAppToast } = await import("../../components/ToastHost");
      pushAppToast(t("日历数据损坏，原文已另存副本"), t("可从设置页的备份/隔离副本恢复"), "error");
    })
    .catch(() => {
      /* 提示失败不影响隔离本身。 */
    });
}

/**
 * 当前 localStorage 键名快照（P3-17）。
 *
 * `loadCalendarEvents` 命中损坏时会隔离（移除原键）。一边按下标枚举一边删除
 * 会让后续键左移进已处理的槽位、被 `i` 自增跳过——本轮就静默漏聚合那个
 * 实例。枚举前先快照键名即可免疫删键。
 *
 * @returns 键名数组；localStorage 不可用（极端）时为空。
 */
function storageKeySnapshot(): string[] {
  const keys: string[] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key) keys.push(key);
    }
  } catch {
    // localStorage 不可用：调用方拿到空集合，按「无事件」降级。
  }
  return keys;
}

/** 读取某实例的事件表；缺失返回空表，损坏时先隔离另存再返回空表。 */
export function loadCalendarEvents(instanceId: string): EventMap {
  const key = calendarEventsKey(instanceId);
  let raw: string | null = null;
  let parsed: unknown;
  try {
    raw = localStorage.getItem(key);
    if (!raw) return {};
    parsed = JSON.parse(raw) as unknown;
  } catch {
    if (raw) quarantineCorrupt(key, raw);
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    if (raw) quarantineCorrupt(key, raw);
    return {};
  }
  try {
    const out: EventMap = {};
    /* WD-3 + R10-P3：同 id 去重要**跨日期键**——R-前端-1 修复前的写入把同 id
       的残系列与 once 写进不同键，单键 findIndex 抓不到，残留双胞胎在展开
       视图出现两次且其中之一不可编辑（幽灵）。整表保留首现、丢弃后续；
       Object.entries 按存储插入序遍历，与旧「保留首现」口径一致。 */
    const seenIds = new Set<string>();
    /* F4-07：缺 id 的事件按「锚点日 + 内容」派生确定性 id（{@link derivedEventId}）；
       同一天里两条完全同内容的无 id 事件会撞同一个派生 id，靠 derivedSeq 后缀
       递增分开——第二条拿到 `ev-xxx~2`，跨轮稳定（不会像随机 id 那样每次读入
       都变）。已有显式 id 的事件原样保留，不参与去碰撞。 */
    const derivedSeq = new Map<string, number>();
    const uniqueDerivedId = (e: CalendarEvent): CalendarEvent => {
      if (!DERIVED_ID_RE.test(e.id)) return e;
      const n = (derivedSeq.get(e.id) ?? 0) + 1;
      derivedSeq.set(e.id, n);
      return n === 1 ? e : { ...e, id: `${e.id}~${n}` };
    };
    const hasExplicitId = (raw: unknown): boolean =>
      !!raw &&
      typeof raw === "object" &&
      typeof (raw as Record<string, unknown>).id === "string" &&
      !!(raw as Record<string, unknown>).id;
    for (const [dayKey, list] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(list)) continue;
      const events = list
        .map((raw) => {
          const ev = normalizeCalendarEvent(raw, dayKey);
          return ev && !hasExplicitId(raw) ? uniqueDerivedId(ev) : ev;
        })
        .filter((e): e is CalendarEvent => e !== null)
        // 防护：终止日早于锚点日会让事件在所有日期静默消失（编辑器日期
        // 选错/外部数据都可能造成），读入时视为未设置终止。
        .map((e) => (e.repeatUntil && e.repeatUntil < dayKey ? { ...e, repeatUntil: "" } : e))
        // 多日结束日同理：早于锚点日的 endDate 视为单日。
        .map((e) => (e.endDate && e.endDate < dayKey ? { ...e, endDate: "" } : e))
        .filter((e) => !seenIds.has(e.id) && (seenIds.add(e.id), true));
      if (events.length) out[dayKey] = events;
    }
    return out;
  } catch {
    /* 归一化阶段异常（形状合法但某条事件触发内部错误）：不隔离——表本身
       可能完好，隔离会误伤；按空表降级并由调用方回写。 */
    return {};
  }
}

/** 重复事件是否落在 date（anchor = 事件锚点日期）。
    纯周期判断：例外日（excepted）与终止日（repeatUntil）由 calendarEventsOnDay 统一过滤。 */
export function repeatMatches(anchor: Date, ev: CalendarEvent, date: Date): boolean {
  if (ev.repeat === "none") return false;
  if (date < anchor) return false;
  if (ev.repeatUntil && calendarDateKey(date.getFullYear(), date.getMonth(), date.getDate()) > ev.repeatUntil) {
    return false;
  }
  const every = ev.repeatEvery >= 1 ? Math.floor(ev.repeatEvery) : 1;
  // 零点差比较（DST 周 23/25h 用 round 归整到天数/周数）。
  const aZero = new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate()).getTime();
  const dZero = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  switch (ev.repeat) {
    case "daily":
      return Math.round((dZero - aZero) / 86_400_000) % every === 0;
    case "weekly": {
      if (anchor.getDay() !== date.getDay()) return false;
      return Math.round((dZero - aZero) / 604_800_000) % every === 0;
    }
    case "monthly": {
      if (anchor.getDate() !== date.getDate()) return false;
      const months = (date.getFullYear() - anchor.getFullYear()) * 12 + (date.getMonth() - anchor.getMonth());
      return months % every === 0;
    }
    case "yearly": {
      if (anchor.getMonth() !== date.getMonth() || anchor.getDate() !== date.getDate()) return false;
      return (date.getFullYear() - anchor.getFullYear()) % every === 0;
    }
    case "workday":
      return isWorkday(date);
    case "monthEnd":
      return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getDate() === 1;
    case "lunarYearly": {
      const a = getLunarMonthDay(anchor);
      const d = getLunarMonthDay(date);
      // 闰月不重复命中（闰月生日按常规月过，日历清单同口径）；小月无三十则当年跳过。
      return !!a && !!d && !d.isLeap && a.month === d.month && a.day === d.day;
    }
    case "ebbinghaus":
      return EBBINGHAUS_OFFSETS.includes(Math.round((dZero - aZero) / 86_400_000));
  }
}

/**
 * 法定工作日：远程节假日表（holiday-cn）优先——放假日不算、调休上班日算；
 * 无远程数据时回退周一至周五。
 */
function isWorkday(date: Date): boolean {
  const remote = remoteHoliday(calendarDateKey(date.getFullYear(), date.getMonth(), date.getDate()));
  if (remote) return !remote.off;
  const dow = date.getDay();
  return dow !== 0 && dow !== 6;
}

/** 事件在某一日期键上是否有安排（不含 excepted 过滤）：锚点当日 /
 *  重复命中 / 全天多日跨度内。组件 memo 版与通用版共用此判定，避免
 *  BA-2 双实现单侧漂移（endDate 展开新增时即收敛于此）。 */
export function eventCoversDay(anchorKey: string, ev: CalendarEvent, dayKey: string): boolean {
  if (anchorKey === dayKey) return true;
  if (ev.endDate && dayKey > anchorKey && dayKey <= ev.endDate) return true;
  return false;
}

/** Date → YYYY-MM-DD 键。 */
export function calendarDateKey(y: number, m: number, d: number): string {
  return `${y}-${String(m + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** 「仅此日」编辑的系列分裂（纯函数，便于单测）：
 *  原系列终止到 dayKey 前一天（编辑锚点日本身则原系列整体退役）+
 *  dayKey 落一条不重复的单次事件 + 从 dayKey 之后的首个命中日起续系列
 *  （续系列存到新命中日的键下——相位由原锚点决定；等于/早于新锚点的
 *  旧例外清理，晚于的保留）。返回新事件表。 */
export function splitRepeatOnce(
  events: EventMap,
  key: string,
  id: string,
  dayKey: string,
  draft: CalendarEvent
): EventMap {
  const list = events[key] ?? [];
  const target = list.find((e) => e.id === id);
  const anchor = parseCalendarKey(key);
  const day = parseCalendarKey(dayKey);
  if (!target || !anchor || !day || target.repeat === "none") return events;

  // R-前端-1（复审）：once 必须换新 id——编辑器 submit 的 draft.id 复用了
  // 原系列 id，截断后的残系列（out.push({...target})) 保有同一 id，同 id
  // 双事件会让 anchorKeyById 的 id→键映射按插入顺序漂移，编辑/删除命中
  // 错误对象（点 A 删的是 B）。续系列早已换新 id（下方 crypto），此处对齐。
  const once: CalendarEvent = {
    ...draft,
    id: crypto.randomUUID(),
    repeat: "none",
    repeatEvery: 1,
    repeatUntil: "",
    endDate: "",
    excepted: [],
    // 单次实例只继承这一天的完成态（不重复事件的 doneOn 口径 = 锚点日）。
    doneOn: isDoneOn(target, dayKey) ? [dayKey] : []
  };

  // 艾宾浩斯节点相对锚点计算，换锚续系列会错位：改为原系列记例外 + 落单次。
  if (target.repeat === "ebbinghaus") {
    const next: EventMap = {
      ...events,
      [key]: list.map((e) => (e.id === id ? { ...e, excepted: [...new Set([...e.excepted, dayKey])] } : e))
    };
    next[dayKey] = [...(next[dayKey] ?? []), once];
    return next;
  }

  const out: CalendarEvent[] = list.filter((e) => e.id !== id);

  // 原系列：编辑日之后不再出现（锚点日被编辑时前移到锚点前 = 永不显示，剔除）。
  const prevDay = new Date(day.getFullYear(), day.getMonth(), day.getDate() - 1);
  const prevKey = calendarDateKey(prevDay.getFullYear(), prevDay.getMonth(), prevDay.getDate());
  if (prevKey >= key) {
    out.push({ ...target, repeatUntil: prevKey });
  }

  const next: EventMap = { ...events };
  if (out.length > 0) next[key] = out;
  else delete next[key];
  // ZW-1：push 目标一律复制——next 是浅拷贝，dayKey 已有事件时 next[dayKey]
  // 与调用方 state 数组同引用，原地 push 会变异 React 当前 state（本函数
  // 在 setState updater 内调用，StrictMode 双调用即产出重复事件）。
  next[dayKey] = [...(next[dayKey] ?? []), once];

  // 续系列：dayKey 后首个命中日为新锚点（相位保持：同星期/同日推进），
  // 存到新锚点键下（存原键会让编辑日前的日期双份显示）。
  const nextOcc = nextRepeatAfter(anchor, target, day);
  if (nextOcc) {
    const nextKey = calendarDateKey(nextOcc.getFullYear(), nextOcc.getMonth(), nextOcc.getDate());
    next[nextKey] = [
      ...(next[nextKey] ?? []),
      {
        ...target,
        id: crypto.randomUUID(),
        // 早于新锚点的旧例外已无意义；等于/晚于的保留——等于新锚点日 =
        // 该天曾被单独删除过，隐藏语义延续到续系列。
        excepted: target.excepted.filter((k) => k >= nextKey),
        doneOn: (target.doneOn ?? []).filter((k) => k >= nextKey)
      }
    ];
  }
  return next;
}

/** 重复规则在 after（不含）之后的下一个命中日；系列已终止/推尽返回 null。
 *  相位由锚点决定（monthly 31 日溢出的周期自然跳过）。
 *  R-前端-2（复审）：步进起点按「锚点→after 的周期数」解析计算，不从
 *  step=1 空转——daily every=1 的系列锚点距今超过 500 天时，旧实现的前
 *  500 步全部落在 after 之前被 continue 吃掉，循环耗尽 return null，续系列
 *  静默丢失（原系列已被 splitRepeatOnce 截断，编辑日之后整段消失）。
 *  起点留 1 周期余量（DST/月末溢出的日期差近似），落 in-after 的步照旧
 *  被跳过，命中/终止语义不变。 */
export function nextRepeatAfter(anchor: Date, ev: CalendarEvent, after: Date): Date | null {
  if (ev.repeat === "none") return null;
  if (FIXED_STEP_REPEATS.includes(ev.repeat)) {
    // 非等距规则逐日扫描：农历年最长约 385 天一遇（闰年），给 400 天上界。
    const start = after < anchor ? new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate() - 1) : after;
    for (let i = 1; i <= 400; i++) {
      const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
      if (ev.repeatUntil && calendarDateKey(d.getFullYear(), d.getMonth(), d.getDate()) > ev.repeatUntil) return null;
      if (repeatMatches(anchor, ev, d)) return d;
    }
    return null;
  }
  const every = ev.repeatEvery >= 1 ? Math.floor(ev.repeatEvery) : 1;
  // 周期数下界：各形态用日历粗差近似（宁可低估起点多走几步，不可高估跳过命中）。
  let startStep = 1;
  if (ev.repeat === "daily") {
    startStep = Math.max(1, Math.floor((after.getTime() - anchor.getTime()) / 86_400_000 / every) - 1);
  } else if (ev.repeat === "weekly") {
    startStep = Math.max(1, Math.floor((after.getTime() - anchor.getTime()) / (7 * 86_400_000) / every) - 1);
  } else if (ev.repeat === "monthly") {
    const months = (after.getFullYear() - anchor.getFullYear()) * 12 + (after.getMonth() - anchor.getMonth());
    startStep = Math.max(1, Math.floor(months / every) - 1);
  } else {
    startStep = Math.max(1, Math.floor((after.getFullYear() - anchor.getFullYear()) / every) - 1);
  }
  for (let step = startStep; step <= startStep + 500; step++) {
    const d = new Date(anchor);
    if (ev.repeat === "daily") d.setDate(d.getDate() + every * step);
    else if (ev.repeat === "weekly") d.setDate(d.getDate() + 7 * every * step);
    else if (ev.repeat === "monthly") d.setMonth(d.getMonth() + every * step);
    else d.setFullYear(d.getFullYear() + every * step);
    if (d <= after) continue;
    if (repeatMatches(anchor, ev, d)) return d;
    // 已越过终止日仍未命中（溢出周期）→ 系列实际已终结。
    if (ev.repeatUntil && calendarDateKey(d.getFullYear(), d.getMonth(), d.getDate()) > ev.repeatUntil) return null;
  }
  return null;
}

/** ICS 导入合并（去重，纯函数便于单测）：与既有事件「同日 + 同时 + 同标题」
 *  （锚点级或重复展开级命中均算）或与本次导入中前条重复的草稿跳过。
 *  返回新表与 {added, skipped} 统计；`addedDrafts` 是本次**真正落表**的
 *  草稿子集（P1-09 跨窗追加广播只发这部分，不发全表也不发被跳过的重复项）。 */
export function mergeImportedEvents(
  existing: EventMap,
  drafts: { date: string; event: CalendarEvent }[]
): { events: EventMap; added: number; skipped: number; addedDrafts: { date: string; event: CalendarEvent }[] } {
  const seen = new Set<string>();
  for (const [key, list] of Object.entries(existing)) {
    for (const ev of list) seen.add(`${key}|${ev.time}|${ev.text}`);
  }
  /* F4-06：展开级查重此前对**每条草稿**调一次 `calendarEventsOnDay(existing, day)`，
     而它内部每次 `createCalendarEventIndex(existing)` 全表重建索引——导入成本是
     O(草稿数 × 既有事件数)，几千条草稿要秒级冻结。索引只依赖 existing（本轮
     新加的草稿已由 seen 签名覆盖），建一次复用即可。 */
  const onDay = createCalendarEventIndex(existing);
  const next: EventMap = { ...existing };
  const addedDrafts: { date: string; event: CalendarEvent }[] = [];
  let added = 0;
  let skipped = 0;
  for (const { date, event } of drafts) {
    const sig = `${date}|${event.time}|${event.text}`;
    if (seen.has(sig)) {
      skipped++;
      continue;
    }
    // 重复展开级：既有系列的命中日上也撞款才算重复。
    const day = parseCalendarKey(date);
    const expandedHit = day && onDay(day).some((ev) => ev.time === event.time && ev.text === event.text);
    if (expandedHit) {
      skipped++;
      continue;
    }
    // ZW-2：同款复制语义——next 与 existing 共享数组引用，原地 push 变异
    // 调用方 state（调用点在 setState updater 内重放，必须纯函数）。
    next[date] = [...(next[date] ?? []), event];
    seen.add(sig);
    addedDrafts.push({ date, event });
    added++;
  }
  return { events: next, added, skipped, addedDrafts };
}

/**
 * 外部批量写入后广播：同窗口的 CalendarWidget 据此重读 localStorage。
 * 与 `focus-desk:calendar-changed`（CalendarWidget 自己写盘后派发，供今日
 * 概览等只读方重扫）分开命名——本事件是「别处写了盘，宿主请重读」，宿主
 * 监听后 setState 回同一份真值，其写盘 effect 再派发前者，不构成回环。
 */
export const CALENDAR_EXTERNAL_WRITE_EVENT = "focus-desk:calendar-external-write";

/**
 * 向某实例的事件表追加事件并落盘（外部日程摄取用；去重口径与 ICS 导入
 * 完全一致，复用 {@link mergeImportedEvents}）。写入后派发
 * {@link CALENDAR_EXTERNAL_WRITE_EVENT} 让同窗口的 CalendarWidget 重读，
 * 避免宿主组件的内存态在下次编辑时把外部写入整包覆盖。
 *
 * P1-09：**同窗事件不足以覆盖多屏**——摄取宿主（ScheduleIngestHost）只在
 * primary 挂载，日历卡在其它屏的 widget 窗，它们收不到 window 事件，内存仍是
 * 旧表；用户随后在该卡上勾选/拖拽任一事件，整表回写就把摄取结果抹掉。因此
 * 写盘成功后另发一条跨窗增量 `sync:calendar-append`（只带本次**新增**的
 * drafts，不是全表），接收窗按 id 合并——追加语义不会覆盖接收窗的本地编辑，
 * 而整表 `sync:calendar` 会。50ms 尾随防抖把连写批次合并成一包。
 *
 * @param instanceId - 日历小组件实例 id。
 * @param drafts - 待追加的「日期键 + 事件」草稿。
 * @returns `{added, skipped}`：实际追加与按去重口径跳过的条数。
 */
export function appendCalendarEvents(
  instanceId: string,
  drafts: { date: string; event: CalendarEvent }[]
): { added: number; skipped: number } {
  const merged = mergeImportedEvents(loadCalendarEvents(instanceId), drafts);
  if (merged.added > 0) {
    /* R10-P2-8：写盘失败必须外抛——旧实现 best-effort 吞掉后仍返回
       added>0，writer 据此回执 committed 并提示「已导入 N 条」，而配额满 /
       禁存储环境下一条都没落盘（假成功）。调用方（ingest-writer）按
       skipped + error 计并回执失败。 */
    localStorage.setItem(calendarEventsKey(instanceId), JSON.stringify(merged.events));
    scheduleMirrorSync();
    window.dispatchEvent(new CustomEvent(CALENDAR_EXTERNAL_WRITE_EVENT, { detail: instanceId }));
    /* 跨窗广播放在写盘成功之后：落盘失败会先抛出去，别让副屏合并进一份
       没有持久化的事件（本窗重读也拿不到它）。 */
    queueAppendBroadcast(instanceId, merged.addedDrafts);
  }
  return { added: merged.added, skipped: merged.skipped };
}

/* ------------------------------------------------------------------ */
/* P1-09：外部日程摄取的跨窗追加（sync:calendar-append）                 */
/* ------------------------------------------------------------------ */

/** 跨窗追加载荷：只带本次新增的条目 + 写入方窗口标识。 */
export type CalendarAppendPayload = {
  /** 目标日历实例 id（接收窗据此过滤）。 */
  instanceId: string;
  /** 本次新增的「日期键 + 事件」草稿（**不是全表**；接收端按 id 合并）。 */
  drafts: { date: string; event: CalendarEvent }[];
  /** 写入方窗口 label（`currentWindowLabel()`）：接收窗据此跳过本窗回声。 */
  origin: string | null;
};

/** 连续写入的合并窗口（ms）：一次摄取可能分批写多轮，合并成一包发。 */
const APPEND_BROADCAST_DEBOUNCE_MS = 50;

/**
 * 待发队列：instanceId → 本窗尚未广播的新增草稿。
 *
 * 只承载**发送副作用**，不参与任何事件表计算：`appendCalendarEvents` 的返回值
 * 完全由入参与 localStorage 决定（它可能在 setState updater 的重放路径被调用，
 * 追加顺序只增不减，重放产生的多余入队由合并时的 `date|time|text` 去重吸收）。
 */
const pendingAppend = new Map<string, { date: string; event: CalendarEvent }[]>();
let appendTimer = 0;

/** 到点把各实例的待发批次合并发出（一实例一包）。 */
function flushAppendBroadcast(): void {
  appendTimer = 0;
  if (pendingAppend.size === 0) return;
  const origin = currentWindowLabel();
  for (const [instanceId, drafts] of pendingAppend) {
    if (drafts.length === 0) continue;
    // 重放/重复入队去重：同一「锚点日 + 时刻 + 标题」只广播一次。
    const seen = new Set<string>();
    const unique = drafts.filter((d) => {
      const sig = `${d.date}|${d.event.time}|${d.event.text}`;
      if (seen.has(sig)) return false;
      seen.add(sig);
      return true;
    });
    const payload: CalendarAppendPayload = { instanceId, drafts: unique, origin };
    // 失败留痕由 emitWithRetry 负责（warn + 300ms×n 重发），这里不再吞错。
    emitWithRetry(SYNC_EVENTS.calendarAppend, payload);
  }
  pendingAppend.clear();
}

/** 入队并（重）排 50ms 尾随广播。非 Tauri 环境完全跳过。 */
function queueAppendBroadcast(instanceId: string, drafts: { date: string; event: CalendarEvent }[]): void {
  /* 浏览器 dev / jsdom：没有跨窗接收方，且模块级定时器会在用例结束后才
     到点（测试框架记成挂起句柄）。与 emitWithRetry 的 no-op 同口径。 */
  if (drafts.length === 0 || !isTauri()) return;
  // 浅拷贝一份：入参批次之后可能被调用方复用/改写，队列不能跟着变。
  const copies = drafts.map((d) => ({ date: d.date, event: { ...d.event } }));
  const prev = pendingAppend.get(instanceId);
  if (prev) prev.push(...copies);
  else pendingAppend.set(instanceId, copies);
  if (appendTimer) window.clearTimeout(appendTimer);
  appendTimer = window.setTimeout(flushAppendBroadcast, APPEND_BROADCAST_DEBOUNCE_MS);
}

/**
 * 接收侧纯函数：把一条跨窗追加载荷合并进**内存**事件表。
 *
 * 合并口径与 ICS 导入一致（{@link mergeImportedEvents}：同日 + 同时 + 同标题
 * 去重），因此重复投递 / 多窗同时收到都不会产生重复事件；不整表替换，接收窗
 * 本地已有的事件（含外部写入之后它自己的编辑）不会被覆盖。无变化时返回原
 * 引用，调用方可据此跳过 setState（避免无意义的写盘 effect）。
 *
 * @param events - 接收窗当前内存事件表。
 * @param instanceId - 接收窗的日历实例 id。
 * @param payload - 跨窗载荷；`instanceId` 不匹配即忽略。
 * @returns `{events, added}`；`added` 为本次真正并入的条数。
 */
export function applyCalendarAppend(
  events: EventMap,
  instanceId: string,
  payload: CalendarAppendPayload | null | undefined
): { events: EventMap; added: number } {
  if (!payload || payload.instanceId !== instanceId) return { events, added: 0 };
  const raw = Array.isArray(payload.drafts) ? payload.drafts : [];
  const drafts: { date: string; event: CalendarEvent }[] = [];
  for (const d of raw) {
    if (!d || typeof d.date !== "string" || !isValidDayKey(d.date)) continue;
    // 归一化：跨窗载荷是同一版本的产物，但正常化能挡住手改/半截对象
    // （缺 excepted/doneOn 会让展开索引在 `.includes` 上抛错）。
    const ev = normalizeCalendarEvent(d.event);
    if (ev) drafts.push({ date: d.date, event: ev });
  }
  if (drafts.length === 0) return { events, added: 0 };
  const merged = mergeImportedEvents(events, drafts);
  return merged.added > 0 ? { events: merged.events, added: merged.added } : { events, added: 0 };
}

/** YYYY-MM-DD 键 → Date（非法返回 null，本地零点）。 */
export function parseCalendarKey(key: string): Date | null {
  const [y, m, d] = key.split("-").map(Number);
  if (!y || !m || !d) return null;
  const date = new Date(y, m - 1, d);
  if (date.getMonth() !== m - 1 || date.getDate() !== d) return null;
  return date;
}

/** 预解析重复与多日事件锚点，按日缓存展开结果；事件表更新后应重建索引。 */
export function createCalendarEventIndex(events: EventMap): (date: Date) => CalendarEvent[] {
  const direct = new Map<string, CalendarEvent[]>();
  const anchors: { anchorKey: string; anchor: Date; list: CalendarEvent[] }[] = [];
  for (const [anchorKey, list] of Object.entries(events)) {
    const anchor = parseCalendarKey(anchorKey);
    if (!anchor) continue;
    direct.set(anchorKey, list);
    const expanded = list.filter((ev) => ev.repeat !== "none" || ev.endDate);
    if (expanded.length) anchors.push({ anchorKey, anchor, list: expanded });
  }
  const cache = new Map<string, CalendarEvent[]>();
  return (date) => {
    const key = calendarDateKey(date.getFullYear(), date.getMonth(), date.getDate());
    const cached = cache.get(key);
    if (cached) return cached;
    const out = (direct.get(key) ?? []).filter((ev) => !ev.excepted.includes(key));
    for (const { anchorKey, anchor, list } of anchors) {
      if (anchorKey === key) continue;
      for (const ev of list) {
        if ((eventCoversDay(anchorKey, ev, key) || repeatMatches(anchor, ev, date)) && !ev.excepted.includes(key)) {
          out.push(ev);
        }
      }
    }
    // 已完成沉底（日历清单「完成自动排到末尾」），其余按时刻 / 标题。
    out.sort(
      (a, b) =>
        Number(isDoneOn(a, key)) - Number(isDoneOn(b, key)) ||
        a.time.localeCompare(b.time) ||
        a.text.localeCompare(b.text)
    );
    cache.set(key, out);
    return out;
  };
}

/** 切换某次发生的完成态（纯函数：返回新事件表；目标不存在原样返回）。 */
export function toggleEventDone(events: EventMap, key: string, id: string, dayKey: string): EventMap {
  const list = events[key];
  if (!list || !list.some((e) => e.id === id)) return events;
  return {
    ...events,
    [key]: list.map((e) => {
      if (e.id !== id) return e;
      const done = e.doneOn ?? [];
      return { ...e, doneOn: done.includes(dayKey) ? done.filter((k) => k !== dayKey) : [...done, dayKey] };
    })
  };
}

/** 自动顺延回看窗口（天）：只滚动近 30 天内的未完成待办（日历清单同口径）。 */
const ROLLOVER_WINDOW_DAYS = 30;

/**
 * 未完成自动顺延：把锚点在 [today−30, today) 内、未完成的「全天 + 不重复 +
 * 单日」事件移到 todayKey。定时事件是约会不是待办，不动；多日 / 重复不动。
 * 无变化时返回原引用（调用方据此跳过写盘）。
 */
export function rolloverUnfinished(events: EventMap, todayKey: string): EventMap {
  const today = parseCalendarKey(todayKey);
  if (!today) return events;
  const lo = new Date(today.getFullYear(), today.getMonth(), today.getDate() - ROLLOVER_WINDOW_DAYS);
  const loKey = calendarDateKey(lo.getFullYear(), lo.getMonth(), lo.getDate());
  let next: EventMap | null = null;
  for (const [key, list] of Object.entries(events)) {
    if (key >= todayKey || key < loKey) continue;
    const moving = list.filter((e) => !e.time && e.repeat === "none" && !e.endDate && !isDoneOn(e, key));
    if (moving.length === 0) continue;
    next ??= { ...events };
    const stay = list.filter((e) => !moving.includes(e));
    if (stay.length) next[key] = stay;
    else delete next[key];
    next[todayKey] = [...(next[todayKey] ?? []), ...moving];
  }
  return next ?? events;
}

/** 倒数条目：days > 0 还有 N 天，0 今天，< 0 已过 N 天。 */
export type CountdownItem = { id: string; text: string; color: string; dateKey: string; days: number };

/**
 * 倒数日列表：重复事件取今天起的下一次发生（生日 / 纪念日），不重复事件取
 * 锚点日（可能已过）。排序：未到期按近到远在前，已过的按近到远在后。
 */
export function listCountdowns(events: EventMap, todayKey: string): CountdownItem[] {
  const today = parseCalendarKey(todayKey);
  if (!today) return [];
  const out: CountdownItem[] = [];
  for (const [key, list] of Object.entries(events)) {
    const anchor = parseCalendarKey(key);
    if (!anchor) continue;
    for (const ev of list) {
      if (!ev.countdown) continue;
      let target: Date | null = anchor;
      if (ev.repeat !== "none") {
        const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
        target = anchor >= today ? anchor : nextRepeatAfter(anchor, ev, yesterday);
      }
      if (!target) continue;
      const days = Math.round((target.getTime() - today.getTime()) / 86_400_000);
      const dateKey = calendarDateKey(target.getFullYear(), target.getMonth(), target.getDate());
      out.push({ id: ev.id, text: ev.text, color: ev.color, dateKey, days });
    }
  }
  out.sort((a, b) => (a.days < 0 ? 1 : 0) - (b.days < 0 ? 1 : 0) || Math.abs(a.days) - Math.abs(b.days));
  return out;
}

export function calendarEventsOnDay(events: EventMap, date: Date): CalendarEvent[] {
  return createCalendarEventIndex(events)(date);
}

/**
 * 某日事件里「接下来那件事」的展示文本（`HH:MM 标题`）：取尚未开始的
 * **定时**事件中最早的一个，否则回退首个全天事件。
 *
 * 灵动岛日历磁贴与侧栏迷你卡共用——两处此前各写一份，改口径时会静默漂移。
 *
 * @param list - 该日事件（已展开重复规则）。
 * @param now - 参照时刻，决定哪些定时事件算「尚未开始」。
 * @returns 展示文本；当日没有可展示的事件返回 null。O(n log n)。
 */
export function nextEventLabel(list: CalendarEvent[], now: Date): string | null {
  if (list.length === 0) return null;
  const nowHM = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
  const timed = list.filter((ev) => ev.time && ev.time >= nowHM).sort((a, b) => a.time.localeCompare(b.time));
  const hit = timed[0] ?? list.find((ev) => !ev.time);
  if (!hit) return null;
  return hit.time ? `${hit.time} ${hit.text}` : hit.text;
}

/**
 * 跨实例聚合某日事件（今日概览用）：扫描全部 focus-desk.calendar.* 键，
 * 展开重复规则，返回 {实例, 事件} 平铺列表（按时间排序）。日历事件按实例
 * 分键，此前概览只能聚合全局数据（待办/DDL/习惯），日历进不了「今天」。
 */
export function listCalendarEventsOnDayAcrossInstances(date: Date): { instanceId: string; event: CalendarEvent }[] {
  const out: { instanceId: string; event: CalendarEvent }[] = [];
  const prefix = CALENDAR_KEY_PREFIX;
  const suffix = ".v1";
  /* P3-17：先快照键名再遍历——`loadCalendarEvents` 命中损坏会隔离（移除原键），
     边删边按下标枚举会让紧随其后的键左移进已处理槽位而被跳过，本轮漏聚合。 */
  for (const key of storageKeySnapshot()) {
    if (!key.startsWith(prefix) || !key.endsWith(suffix)) continue;
    const instanceId = key.slice(prefix.length, key.length - suffix.length);
    if (!instanceId) continue;
    for (const event of calendarEventsOnDay(loadCalendarEvents(instanceId), date)) {
      out.push({ instanceId, event });
    }
  }
  out.sort((a, b) => a.event.time.localeCompare(b.event.time) || a.event.text.localeCompare(b.event.text));
  return out;
}

/* ------------------------------------------------------------------ */
/* 时间线日视图（纯函数，组件与测试共用）                                */
/* ------------------------------------------------------------------ */

/** 时间线上的一条安排（自有事件 / 同步课程 / ICS 订阅）。 */
export type TimelineItem = {
  id: string;
  kind: "event" | "course" | "sub";
  title: string;
  /** 相对 0 点的分钟（0–1440）。 */
  startMin: number;
  /** 含；endMin > startMin。 */
  endMin: number;
  color: string;
  location: string;
  /** 自有事件（可编辑/删除）；课程与订阅只读。 */
  ev?: CalendarEvent;
};

/** 布局结果：事件块已分列（重叠并排）。 */
export type TimelineLayout = {
  /** 轴范围（含 hourEnd；6→22 渲染 6:00..21:59 的块，高度 16 格）。 */
  hourStart: number;
  hourEnd: number;
  items: (TimelineItem & { col: number; cols: number })[];
};

/** 时间轴默认范围与外扩边界。 */
const TL_MIN_HOUR = 0;
const TL_MAX_HOUR = 24;
const TL_DEFAULT_START = 7;
const TL_DEFAULT_END = 22;

/**
 * 时间线布局：范围取事件覆盖 ±1 小时（钳到 [0,24]，默认 7–22），
 * 重叠事件贪心分列、连通重叠组内均分宽度（col 从 0 起，cols 为组宽）。
 * 纯函数，供详情面板与单测共用。
 */
export function layoutTimeline(items: TimelineItem[]): TimelineLayout {
  const timed = items
    .map((it) => {
      const startMin = Math.max(0, Math.min(24 * 60 - 1, Math.round(it.startMin)));
      return {
        ...it,
        startMin,
        endMin: Math.min(24 * 60, Math.max(startMin + 5, Math.round(it.endMin)))
      };
    })
    .sort((a, b) => a.startMin - b.startMin || b.endMin - a.endMin);

  // 范围：有事件时按最早/最晚 ±1 小时外扩，留至少默认窗口的视野。
  let hourStart = TL_DEFAULT_START;
  let hourEnd = TL_DEFAULT_END;
  if (timed.length > 0) {
    hourStart = Math.max(TL_MIN_HOUR, Math.min(hourStart, Math.floor(timed[0].startMin / 60) - 1));
    const lastEnd = timed.reduce((max, it) => Math.max(max, it.endMin), 0);
    hourEnd = Math.min(TL_MAX_HOUR, Math.max(hourEnd, Math.ceil(lastEnd / 60) + 1));
  }

  // 贪心分列：每列记录当前占用末尾，找第一个空列。
  const colEnds: number[] = [];
  for (const it of timed) {
    let col = colEnds.findIndex((end) => end <= it.startMin);
    if (col < 0) {
      col = colEnds.length;
      colEnds.push(it.endMin);
    } else {
      colEnds[col] = it.endMin;
    }
    (it as TimelineItem & { col: number }).col = col;
  }

  // 连通重叠组（后项 startMin < 组内 running maxEnd 即同组）：组宽 = 组内
  // 最大列数 + 1，组内所有块均分宽度——一遍扫描边界、组闭合时统一回填。
  type Laid = TimelineItem & { col: number; cols: number };
  const laid = timed as Laid[];
  let i = 0;
  while (i < laid.length) {
    let j = i;
    let maxEnd = laid[i].endMin;
    let maxCol = 0;
    while (j < laid.length && laid[j].startMin < maxEnd) {
      maxCol = Math.max(maxCol, laid[j].col);
      maxEnd = Math.max(maxEnd, laid[j].endMin);
      j++;
    }
    for (let k = i; k < j; k++) laid[k].cols = maxCol + 1;
    i = j;
  }

  return { hourStart, hourEnd, items: laid };
}

/* ------------------------------------------------------------------ */
/* ICS 导入转换（本地 .ics → 本实例事件草稿）                           */
/* ------------------------------------------------------------------ */

/** 导入的 ICS 提醒分钟数吸附到最近档位（>60 钳到 60）。 */
function snapRemind(min: number): number {
  let best = 0;
  let bestDist = Infinity;
  for (const c of REMIND_CHOICES) {
    const d = Math.abs(c - min);
    if (d < bestDist) {
      bestDist = d;
      best = c;
    }
  }
  return best;
}

/** ICS 解析事件 → 本地事件草稿（重复/提醒/地点尽力映射，COUNT 语义丢弃）。 */
export function icsToEventDraft(
  src: Pick<
    IcsEvent,
    "title" | "location" | "time" | "endTime" | "remind" | "repeat" | "repeatEvery" | "repeatUntil"
  > & { endDate?: string }
): CalendarEvent {
  return {
    id: crypto.randomUUID(),
    text: src.title || "（无标题）",
    time: src.time,
    endTime: src.endTime,
    color: "",
    repeat: src.repeat,
    repeatEvery: src.repeatEvery,
    repeatUntil: src.repeatUntil,
    // 全天多日跨度（由 collapseIcsAllDaySpans 折叠产出）；定时事件为空。
    endDate: !src.time && src.repeat === "none" && src.endDate ? src.endDate : "",
    excepted: [],
    remind: snapRemind(src.remind ?? 0),
    location: src.location,
    note: ""
  };
}

/** 折叠后的 ICS 条目：末条的 endDate 记录全天跨度的末日（含）。 */
type CollapsedIcsEvent = IcsEvent & { endDate?: string };

/**
 * parseIcs 给逐日展开实例盖的是 `${uid}:${date}` 逐日 uid（同 uid 的各日
 * 实例需要唯一键）；聚链/折叠必须按**基 uid**——R10-P2-1：按完整 uid 聚链
 * 逐日永远不相等，多日订阅在月格一条跨列都画不出、导入折叠永不发生。
 */
export const baseIcsUid = (uid: string): string => uid.replace(/:\d{4}-\d{2}-\d{2}$/, "");

/**
 * 本地 ICS 导入预处理：parseIcs 把跨天全天事件按天铺开（订阅渲染需要），
 * 直接落本地会产生 N 条单日事件。这里把「同 uid + 均为全天 + 日期连续 +
 * 不重复」的铺开条目折叠回首条，并在首条记 endDate（含末日）。定时跨天
 * 事件保持逐日铺开（本地模型暂不支持定时跨天）；重复实例不折叠。
 */
export function collapseIcsAllDaySpans(list: IcsEvent[]): CollapsedIcsEvent[] {
  const dayMs = 86_400_000;
  const toDay = (iso: string) => {
    const d = parseCalendarKey(iso);
    return d ? d.getTime() : NaN;
  };
  const out: CollapsedIcsEvent[] = [];
  /** 基 uid → 当前开放跨度（首条）在 out 中的下标。 */
  const open = new Map<string, number>();
  for (const ie of list) {
    const t = toDay(ie.date);
    const base = ie.uid ? baseIcsUid(ie.uid) : "";
    const idx = base ? open.get(base) : undefined;
    if (idx !== undefined && !ie.time && ie.repeat === "none" && !Number.isNaN(t)) {
      const head = out[idx];
      const prev = toDay(head.endDate ?? head.date);
      if (t - prev === dayMs) {
        head.endDate = ie.date;
        continue;
      }
    }
    if (!ie.time && ie.repeat === "none" && base && !Number.isNaN(t)) open.set(base, out.length);
    out.push({ ...ie });
  }
  return out;
}

/** 带日期票的 ICS 属性行（VALARM 的 TRIGGER 是时长不是日期，不参与）。 */
const ICS_DATE_PROP_RE = /^(DTSTART|DTEND|DUE|UNTIL|RDATE|EXDATE|RECURRENCE-ID)\b/i;
/** 属性值里的 `YYYYMMDD` 日期票（可能紧跟 `T090000` 时分，故不吃尾部词边界）。 */
const ICS_DATE_STAMP_RE = /\b(?:19|20)\d{6}/g;

/**
 * ICS 文本里 **VEVENT 块内**出现的日期年份区间（只扫 DTSTART/DTEND/UNTIL/
 * RDATE/EXDATE/RECURRENCE-ID 等带日期的属性行；UID 里的数字、VTIMEZONE 的
 * 规则 DTSTART 都不参与）。无日期返回 null。
 *
 * F4-05：导入窗口此前固定为「当前浏览年 ±1」，文件里窗口外的一次性事件被
 * parseIcs 直接丢弃且提示不披露。用文件自身的年份区间给一次性事件扩窗即可
 * 覆盖；重复事件仍按可见年窗口展开（逐周期配额有限，盲目扩窗会让长系列爆量）。
 */
export function icsDateYearSpan(text: string): { min: number; max: number } | null {
  let min = Infinity;
  let max = -Infinity;
  let inEvent = false;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    const upper = trimmed.toUpperCase();
    if (upper.startsWith("BEGIN:VEVENT")) {
      inEvent = true;
      continue;
    }
    if (upper.startsWith("END:VEVENT")) {
      inEvent = false;
      continue;
    }
    if (!inEvent || !ICS_DATE_PROP_RE.test(trimmed)) continue;
    for (const m of trimmed.matchAll(ICS_DATE_STAMP_RE)) {
      const y = Number(m[0].slice(0, 4));
      if (y < min) min = y;
      if (y > max) max = y;
    }
  }
  return Number.isFinite(min) && Number.isFinite(max) ? { min, max } : null;
}

/**
 * 把 ICS 文本拆成「无 RRULE 的一次性 VEVENT」与「带 RRULE 的重复 VEVENT」
 * 两段（各自保留 VCALENDAR 外壳与其余组件），使两者可用不同展开窗口解析。
 *
 * 行级切分而非展开折行：RRULE 属性名不会被折行拆开（折行只发生在长值处），
 * 只需匹配属性行起首的 `RRULE[:;]`。
 */
export function splitIcsByRecurrence(text: string): { oneOff: string; recurring: string } {
  const shell: string[] = [];
  const oneOff: string[] = [];
  const recurring: string[] = [];
  let cur: string[] | null = null;
  for (const line of text.split(/\r?\n/)) {
    const upper = line.trim().toUpperCase();
    if (upper.startsWith("BEGIN:VEVENT")) {
      cur = [line];
      continue;
    }
    if (cur) {
      cur.push(line);
      if (upper.startsWith("END:VEVENT")) {
        const block = cur;
        cur = null;
        (block.some((l) => /^RRULE[:;]/i.test(l.trim())) ? recurring : oneOff).push(...block);
      }
      continue;
    }
    shell.push(line);
  }
  // 未闭合的 VEVENT（被截断的文件）按一次性事件处理，交给 parseIcs 判废。
  if (cur) oneOff.push(...cur);
  const wrap = (blocks: string[]) => [...shell, ...blocks].join("\n");
  return { oneOff: wrap(oneOff), recurring: wrap(recurring) };
}
