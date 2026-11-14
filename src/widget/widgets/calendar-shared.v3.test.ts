/**/
import { describe, expect, it } from "vitest";
import {
  createCalendarEventIndex,
  listCountdowns,
  nextRepeatAfter,
  normalizeCalendarEvent,
  repeatMatches,
  rolloverUnfinished,
  splitRepeatOnce,
  toggleEventDone,
  type CalendarEvent,
  type EventMap
} from "./calendar-shared";
import { buildCalendarIcs } from "../../lib/ics";

const mk = (p: Partial<CalendarEvent> & Pick<CalendarEvent, "id" | "text">): CalendarEvent => ({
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
  countdown: false,
  ...p
});
const d = (y: number, m: number, day: number) => new Date(y, m - 1, day);

describe("normalizeCalendarEvent v3 字段", () => {
  it("旧数据补默认 doneOn/countdown，非法日期键剔除", () => {
    const ev = normalizeCalendarEvent({ text: "a", doneOn: ["2026-10-01", "bad", 3, "2026-10-01"], countdown: 1 });
    expect(ev?.doneOn).toEqual(["2026-10-01"]);
    expect(ev?.countdown).toBe(false);
    expect(normalizeCalendarEvent({ text: "b" })?.doneOn).toEqual([]);
  });
  it("接受扩展重复规则，未知规则回退 none", () => {
    expect(normalizeCalendarEvent({ text: "a", repeat: "lunarYearly" })?.repeat).toBe("lunarYearly");
    expect(normalizeCalendarEvent({ text: "a", repeat: "hourly" })?.repeat).toBe("none");
  });
});

describe("扩展重复规则", () => {
  it("monthEnd 命中每月最后一天（含闰年二月）", () => {
    const ev = mk({ id: "1", text: "月结", repeat: "monthEnd" });
    const a = d(2026, 1, 31);
    expect(repeatMatches(a, ev, d(2026, 2, 28))).toBe(true);
    expect(repeatMatches(a, ev, d(2028, 2, 29))).toBe(true);
    expect(repeatMatches(a, ev, d(2028, 2, 28))).toBe(false);
    expect(repeatMatches(a, ev, d(2026, 4, 30))).toBe(true);
  });
  it("workday 无远程数据时为周一至周五", () => {
    const ev = mk({ id: "1", text: "站会", repeat: "workday" });
    const a = d(2026, 10, 12); // 周一
    expect(repeatMatches(a, ev, d(2026, 10, 16))).toBe(true); // 周五
    expect(repeatMatches(a, ev, d(2026, 10, 17))).toBe(false); // 周六
  });
  it("lunarYearly 按农历月日命中（中秋 2025-10-06 → 2026-09-25）", () => {
    const ev = mk({ id: "1", text: "中秋", repeat: "lunarYearly" });
    const a = d(2025, 10, 6);
    expect(repeatMatches(a, ev, d(2026, 9, 25))).toBe(true);
    expect(repeatMatches(a, ev, d(2026, 10, 6))).toBe(false);
    expect(nextRepeatAfter(a, ev, d(2025, 10, 6))?.getTime()).toBe(d(2026, 9, 25).getTime());
  });
  it("ebbinghaus 只在 0/1/2/4/7/15/30 天命中，推尽后无下一次", () => {
    const ev = mk({ id: "1", text: "背单词", repeat: "ebbinghaus" });
    const a = d(2026, 10, 1);
    const hits = Array.from({ length: 40 }, (_, i) => i).filter((i) => repeatMatches(a, ev, d(2026, 10, 1 + i)));
    expect(hits).toEqual([0, 1, 2, 4, 7, 15, 30]);
    expect(nextRepeatAfter(a, ev, d(2026, 10, 31))).toBeNull();
  });
  it("ebbinghaus「仅此日」编辑：原系列记例外，不换锚", () => {
    const ev = mk({ id: "s", text: "复习", repeat: "ebbinghaus" });
    const out = splitRepeatOnce({ "2026-10-01": [ev] }, "2026-10-01", "s", "2026-10-05", { ...ev, text: "改" });
    expect(out["2026-10-01"][0].excepted).toEqual(["2026-10-05"]);
    expect(out["2026-10-05"][0]).toMatchObject({ text: "改", repeat: "none" });
    const on = createCalendarEventIndex(out);
    expect(on(d(2026, 10, 8)).map((e) => e.text)).toEqual(["复习"]);
  });
  it("ICS 导出：monthEnd/workday 映射 RRULE，农历/艾宾浩斯按单次", () => {
    const ics = buildCalendarIcs({
      "2026-10-31": [mk({ id: "a", text: "月结", repeat: "monthEnd" })],
      "2026-10-12": [mk({ id: "b", text: "站会", repeat: "workday" })],
      "2026-09-25": [mk({ id: "c", text: "中秋", repeat: "lunarYearly" })]
    });
    expect(ics).toContain("RRULE:FREQ=MONTHLY;BYMONTHDAY=-1");
    expect(ics).toContain("RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR");
    expect(ics.match(/RRULE/g)).toHaveLength(2);
  });
});

describe("完成态", () => {
  it("toggleEventDone 逐次切换，重复事件只影响当次", () => {
    const ev = mk({ id: "r", text: "跑步", repeat: "daily" });
    let m: EventMap = { "2026-10-01": [ev] };
    m = toggleEventDone(m, "2026-10-01", "r", "2026-10-03");
    expect(m["2026-10-01"][0].doneOn).toEqual(["2026-10-03"]);
    m = toggleEventDone(m, "2026-10-01", "r", "2026-10-03");
    expect(m["2026-10-01"][0].doneOn).toEqual([]);
    expect(toggleEventDone(m, "2026-10-01", "nope", "2026-10-03")).toBe(m);
  });
  it("当天列表已完成沉底", () => {
    const m: EventMap = {
      "2026-10-01": [
        mk({ id: "a", text: "A", time: "08:00", doneOn: ["2026-10-01"] }),
        mk({ id: "b", text: "B", time: "10:00" })
      ]
    };
    expect(createCalendarEventIndex(m)(d(2026, 10, 1)).map((e) => e.id)).toEqual(["b", "a"]);
  });
});

describe("rolloverUnfinished", () => {
  it("只移动近 30 天内未完成的全天单次事件", () => {
    const m: EventMap = {
      "2026-10-10": [
        mk({ id: "todo", text: "买菜" }),
        mk({ id: "done", text: "取快递", doneOn: ["2026-10-10"] }),
        mk({ id: "timed", text: "会议", time: "09:00" }),
        mk({ id: "rep", text: "每天", repeat: "daily" })
      ],
      "2026-08-01": [mk({ id: "old", text: "太久" })],
      "2026-10-14": [mk({ id: "today", text: "今天的" })]
    };
    const out = rolloverUnfinished(m, "2026-10-14");
    expect(out["2026-10-14"].map((e) => e.id)).toEqual(["today", "todo"]);
    expect(out["2026-10-10"].map((e) => e.id)).toEqual(["done", "timed", "rep"]);
    expect(out["2026-08-01"]).toBe(m["2026-08-01"]);
  });
  it("无可顺延时返回原引用", () => {
    const m: EventMap = { "2026-10-14": [mk({ id: "a", text: "a" })] };
    expect(rolloverUnfinished(m, "2026-10-14")).toBe(m);
  });
});

describe("listCountdowns", () => {
  it("未到期近者在前、已过在后；重复事件取下一次", () => {
    const m: EventMap = {
      "2026-12-31": [mk({ id: "a", text: "跨年", countdown: true })],
      "2026-10-20": [mk({ id: "b", text: "考试", countdown: true })],
      "2026-10-01": [mk({ id: "c", text: "国庆", countdown: true })],
      "2000-10-16": [mk({ id: "e", text: "生日", countdown: true, repeat: "yearly" })],
      "2026-10-15": [mk({ id: "x", text: "不倒数" })]
    };
    const list = listCountdowns(m, "2026-10-14");
    expect(list.map((i) => [i.id, i.days])).toEqual([
      ["e", 2],
      ["b", 6],
      ["a", 78],
      ["c", -13]
    ]);
    expect(list[0].dateKey).toBe("2026-10-16");
  });
  it("重复事件当天即今天", () => {
    const m: EventMap = { "2020-10-14": [mk({ id: "a", text: "纪念日", countdown: true, repeat: "yearly" })] };
    expect(listCountdowns(m, "2026-10-14")[0].days).toBe(0);
  });
});
