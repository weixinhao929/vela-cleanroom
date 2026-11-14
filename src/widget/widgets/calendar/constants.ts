/**
 * 日历小组件的静态常量与无状态小工具（不依赖 React）。
 */
import type { CalendarEvent } from "../calendar-shared";

export type WeekStart = "monday" | "sunday";
export type ViewMode = "month" | "week" | "double";

/** 星期全称（i18n 词典键）。 */
export const WEEKDAY_CN = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];
/** 星期短称（i18n 词典键）。 */
export const WEEKDAY_SHORT = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
export const MONTHS_CN = [
  "一月",
  "二月",
  "三月",
  "四月",
  "五月",
  "六月",
  "七月",
  "八月",
  "九月",
  "十月",
  "十一月",
  "十二月"
];

/** 按周起始日排好的 getDay 序列（表头 / 周条列序）。 */
export function weekdayOrder(start: WeekStart): number[] {
  return start === "monday" ? [1, 2, 3, 4, 5, 6, 0] : [0, 1, 2, 3, 4, 5, 6];
}

/** 时间线每小时刻度高度（px），JS 定位与 CSS 变量同值。 */
export const TL_HOUR_PX = 52;
export const TL_HOUR_PX_COMPACT = 42;
/** 时间线吸附粒度（分钟）。 */
export const SNAP_MIN = 15;
/** 指针位移超过该像素才视为拖拽（否则按点击处理）。 */
export const DRAG_THRESHOLD_PX = 4;

export const ICS_AUTO_REFRESH_MS = 30 * 60_000;
/** 卡片高度达到该值时月历与日详情同屏分栏。 */
export const SPLIT_LAYOUT_MIN_H = 700;
/** 课程/订阅搜索窗口（以周游标为中心 ± 天）。 */
export const SEARCH_RANGE_DAYS = 45;
/** 撤销条停留时长。 */
export const UNDO_MS = 5000;

/** 日历角标语义：数据源以「休」「班」标记放假 / 调休上班。 */
type HolidayKind = "rest" | "work";
export function holidayMarkKind(mark: string | undefined): HolidayKind | null {
  if (mark === "休") return "rest";
  if (mark === "班") return "work";
  return null;
}

/** ISO 8601 周数（周一为一周起点，第 1 周含当年首个周四）。 */
export function getISOWeekNumber(date: Date): number {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  return Math.ceil(((d.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
}

/** 重复规则 → [短标签, 间隔单位]（单位空 = 不支持间隔）。i18n 词典键。 */
export const REPEAT_BASE: Record<Exclude<CalendarEvent["repeat"], "none">, [string, string]> = {
  daily: ["每天", "天"],
  weekly: ["每周", "周"],
  monthly: ["每月", "月"],
  yearly: ["每年", "年"],
  workday: ["工作日", ""],
  monthEnd: ["每月末", ""],
  lunarYearly: ["农历每年", ""],
  ebbinghaus: ["艾宾浩斯", ""]
};

/** 重复规则短标签（搜索结果 meta）。 */
export function repeatLabel(ev: CalendarEvent, tr: (s: string) => string): string {
  if (ev.repeat === "none") return "";
  const [base, unit] = REPEAT_BASE[ev.repeat];
  return unit && ev.repeatEvery > 1 ? `${tr("每")} ${ev.repeatEvery} ${tr(unit)}` : tr(base);
}

export const pad2 = (n: number) => String(n).padStart(2, "0");
export const hhmmOf = (d: Date) => `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
export const sameDay = (a: Date, b: Date) =>
  a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
export const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
export const monthStart = (d: Date) => new Date(d.getFullYear(), d.getMonth(), 1);
