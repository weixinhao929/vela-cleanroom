/**
 * 节次起止时刻的单一推导入口。
 *
 * 「开始时间表为空 → 用默认作息」「结束时间缺失 → 开始 + 45 分钟」这套规则
 * 此前在四处各写一份，且回退粒度不同：
 *  - TimetableWidget（周视图节次栏 / 课程块的起止）：结束表**整体**为空才回退，
 *    部分填写被整表忽略；
 *  - timetable-extras（日历同步 / 今日课程 / ICS）：逐节回退，ICS 另支持自定义
 *    时长，且开始表为空时把所有课钉在 08:00；
 *  - 设置页节次时间表：逐节回退。
 * 同一份配置在「卡片上看到的课间时刻」与「提醒 / 日历里的事件时刻」可能因此
 * 不一致。现在统一走 resolveSectionTimes，四个消费面算出的 starts / ends
 * 完全同源。
 */
import { addMinutesToTime, DEFAULT_SECTION_TIMES, parseTimeList } from "./timetable";

/** 默认每节时长（分钟）：结束时间缺失时按「该节开始 + 45 分钟」推导。 */
export const DEFAULT_SECTION_MINUTES = 45;

/** 解析后的节次起止表：下标 i 对应第 i+1 节。 */
type SectionTimes = {
  /** 每节开始时刻（"HH:MM"）；空表回退 DEFAULT_SECTION_TIMES。 */
  starts: string[];
  /** 每节结束时刻（"HH:MM"），与 starts 等长；缺项按「开始 + 时长」推导。 */
  ends: string[];
};

/** 起止表来源：配置原串（"08:00,08:55"）或已解析数组（下标即节号，空位保留）。 */
type SectionTimeSource = {
  sectionTimes?: unknown;
  sectionTimesEnd?: unknown;
};

type SectionTimeOptions = {
  /** 结束时间缺失时的每节时长（分钟），默认 DEFAULT_SECTION_MINUTES。
   *  ICS 导出用它承接「自定义时长」。 */
  sectionMinutes?: number;
};

/**
 * 列表归一：数组按原样保留**空位**（下标即节号，调用方可传
 * `["", "", "10:00"]` 只指定第 3 节），其它输入走 parseTimeList 语义
 * （逗号/空白分隔、非法项丢弃——与配置串一致）。
 */
function toTimeList(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map((v) => (typeof v === "string" ? v.trim() : ""));
  return parseTimeList(raw);
}

/**
 * 推导节次起止时刻（全仓唯一实现）。
 *
 * @param source - `sectionTimes` / `sectionTimesEnd` 原串或数组。
 * @param options - 见 {@link SectionTimeOptions}。
 * @returns `{ starts, ends }`：starts 无任何有效项时回退默认作息；ends 与
 *          starts 等长，缺项按「该节开始 + 时长」推导（开始也缺失时留空串）。
 *
 * @example
 * ```ts
 * // 只配了前三节、结束时间一个没填
 * resolveSectionTimes({ sectionTimes: "09:00,09:55,11:00" }).ends; // ["09:45","10:40","11:45"]
 * ```
 */
export function resolveSectionTimes(source: SectionTimeSource, options: SectionTimeOptions = {}): SectionTimes {
  const minutes = options.sectionMinutes ?? DEFAULT_SECTION_MINUTES;
  const given = toTimeList(source.sectionTimes);
  const starts = given.some(Boolean) ? given : [...DEFAULT_SECTION_TIMES];
  const givenEnds = toTimeList(source.sectionTimesEnd);
  const ends = starts.map((t, i) => givenEnds[i] || (t ? addMinutesToTime(t, minutes) : ""));
  return { starts, ends };
}
