/**
 * 日历视图的纯布局算法：六行月格、周序列、多日条（自有全天跨天 + ICS 订阅
 * 按 uid 聚链）以及月格行内泳道分配。全部为纯函数，便于单测。
 */
import {
  baseIcsUid,
  calendarDateKey as dateKey,
  parseCalendarKey as parseKey,
  type EventMap
} from "../calendar-shared";
import type { IcsEvent } from "../../../lib/ics";
import type { WeekStart } from "./constants";

export type GridDay = { date: Date; key: string; inMonth: boolean };

export const keyOf = (d: Date) => dateKey(d.getFullYear(), d.getMonth(), d.getDate());

/** 某日所在周的起始日（按周起始日对齐）。 */
function startOfWeek(date: Date, start: WeekStart): Date {
  const dow = start === "monday" ? (date.getDay() + 6) % 7 : date.getDay();
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() - dow);
}

/** 某日所在周的 7 天。 */
export function weekOf(date: Date, start: WeekStart): Date[] {
  const s = startOfWeek(date, start);
  return Array.from({ length: 7 }, (_, i) => new Date(s.getFullYear(), s.getMonth(), s.getDate() + i));
}

/** 固定 6×7 月格骨架（跨月日期可见，多日条与星期列始终对齐）。 */
export function monthMatrix(year: number, month: number, start: WeekStart): GridDay[][] {
  const first = startOfWeek(new Date(year, month, 1), start);
  return Array.from({ length: 6 }, (_, r) =>
    Array.from({ length: 7 }, (_, c) => {
      const date = new Date(first.getFullYear(), first.getMonth(), first.getDate() + r * 7 + c);
      return { date, key: keyOf(date), inMonth: date.getMonth() === month && date.getFullYear() === year };
    })
  );
}

/** 多日条：月格跨列渲染的连续全天事件。 */
export type MultiDaySpan = {
  id: string;
  title: string;
  color: string;
  start: string;
  end: string;
  kind: "event" | "sub";
};

/** 自有全天多日事件（不重复、带 endDate）。 */
export function ownMultiDaySpans(events: EventMap): MultiDaySpan[] {
  const out: MultiDaySpan[] = [];
  for (const [key, list] of Object.entries(events)) {
    for (const ev of list) {
      if (ev.time || ev.repeat !== "none" || !ev.endDate || ev.endDate <= key) continue;
      out.push({ id: ev.id, title: ev.text, color: ev.color, start: key, end: ev.endDate, kind: "event" });
    }
  }
  return out;
}

/** ICS 订阅全天事件（parseIcs 已按天铺开）按 uid 聚回连续链。 */
export function subscriptionSpans(icsEvents: IcsEvent[]): MultiDaySpan[] {
  const allDay = icsEvents.filter((e) => !e.time).sort((a, b) => (a.date + a.uid).localeCompare(b.date + b.uid));
  const tails = new Map<string, MultiDaySpan>();
  const out: MultiDaySpan[] = [];
  for (const ie of allDay) {
    const t = parseKey(ie.date);
    if (!t) continue;
    /* R10-P2-1：parseIcs 的 uid 是逐日的 `${uid}:${date}`——按完整 uid 聚链
       逐日永远不等，多日订阅跨列条一条都画不出；聚链用基 uid。 */
    const base = ie.uid ? baseIcsUid(ie.uid) : "";
    const cur = base ? tails.get(base) : undefined;
    const prev = cur ? parseKey(cur.end) : null;
    if (cur && prev && keyOf(new Date(prev.getFullYear(), prev.getMonth(), prev.getDate() + 1)) === ie.date) {
      cur.end = ie.date;
      continue;
    }
    const span: MultiDaySpan = {
      id: ie.uid || `${ie.date}-${ie.title}`,
      title: ie.title,
      color: "",
      start: ie.date,
      end: ie.date,
      kind: "sub"
    };
    out.push(span);
    if (base) tails.set(base, span);
  }
  return out.filter((s) => s.end > s.start);
}

type LaneSeg = { col: number; span: number; lane: number; item: MultiDaySpan; first: boolean; dayKey: string };

/** 一行（7 天）内的多日条分段 + 贪心泳道分配（不重叠，泳道按需扩展）。 */
export function layoutRowLanes(rowKeys: string[], spans: MultiDaySpan[]): LaneSeg[] {
  if (rowKeys.length === 0) return [];
  const rowFirst = rowKeys[0];
  const rowLast = rowKeys[rowKeys.length - 1];
  const colOf = new Map(rowKeys.map((k, i) => [k, i] as const));
  const segs: Omit<LaneSeg, "lane">[] = [];
  for (const s of spans) {
    if (s.end < rowFirst || s.start > rowLast) continue;
    const a = s.start > rowFirst ? s.start : rowFirst;
    const b = s.end < rowLast ? s.end : rowLast;
    const c0 = colOf.get(a);
    const c1 = colOf.get(b);
    if (c0 == null || c1 == null) continue;
    segs.push({ col: c0, span: c1 - c0 + 1, item: s, first: a === s.start, dayKey: a });
  }
  segs.sort((x, y) => x.col - y.col || y.span - x.span);
  const laneEnds: number[] = [];
  return segs.map((seg) => {
    let lane = laneEnds.findIndex((end) => end < seg.col);
    if (lane < 0) lane = laneEnds.length;
    laneEnds[lane] = seg.col + seg.span - 1;
    return { ...seg, lane };
  });
}
