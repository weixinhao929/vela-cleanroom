import { describe, expect, it } from "vitest";
import { keyOf, layoutRowLanes, monthMatrix, ownMultiDaySpans, subscriptionSpans, weekOf } from "./grid";
import type { IcsEvent } from "../../../lib/ics";
import type { CalendarEvent } from "../calendar-shared";

const ics = (date: string, uid: string, title = uid): IcsEvent =>
  ({ date, uid, title, time: "", endTime: "", location: "" }) as IcsEvent;

describe("calendar/grid", () => {
  it("月格固定 6×7，跨闰年与年界（本地日期键，不受时区影响）", () => {
    const feb = monthMatrix(2028, 1, "monday");
    expect(feb).toHaveLength(6);
    expect(feb.flat()).toHaveLength(42);
    expect(feb[0][0].key).toBe("2028-01-31");
    expect(feb.flat().find((c) => c.key === "2028-02-29")?.inMonth).toBe(true);
    const jan = monthMatrix(2027, 0, "sunday");
    expect(jan[0][0].key).toBe("2026-12-27");
    expect(jan[5][6].key).toBe("2027-02-06");
  });

  it("周起始日：周一 / 周日", () => {
    expect(monthMatrix(2026, 8, "monday")[0][0].date.getDay()).toBe(1);
    expect(monthMatrix(2026, 8, "sunday")[0][0].date.getDay()).toBe(0);
    expect(weekOf(new Date(2026, 9, 8), "monday").map(keyOf)[0]).toBe("2026-10-05");
    expect(weekOf(new Date(2026, 9, 8), "sunday").map(keyOf)[6]).toBe("2026-10-10");
  });

  it("自有多日事件只收「全天 + 不重复 + endDate 晚于锚点」", () => {
    const base = { time: "", repeat: "none", endDate: "2026-10-10", color: "", text: "旅行" };
    const spans = ownMultiDaySpans({
      "2026-10-08": [
        { ...base, id: "a" } as CalendarEvent,
        { ...base, id: "b", time: "09:00" } as CalendarEvent,
        { ...base, id: "c", repeat: "weekly" } as CalendarEvent
      ]
    });
    expect(spans.map((s) => s.id)).toEqual(["a"]);
  });

  it("订阅全天事件按 uid 聚链，跨月连续日正确合并，断档另起", () => {
    const spans = subscriptionSpans([
      ics("2026-10-30", "x"),
      ics("2026-10-31", "x"),
      ics("2026-11-01", "x"),
      ics("2026-11-03", "x"),
      ics("2026-11-04", "x"),
      ics("2026-11-05", "solo")
    ]);
    expect(spans.map((s) => [s.start, s.end])).toEqual([
      ["2026-10-30", "2026-11-01"],
      ["2026-11-03", "2026-11-04"]
    ]);
  });

  it("行内泳道：重叠分道、错开复用、跨行截断标记 first", () => {
    const row = weekOf(new Date(2026, 9, 5), "monday").map(keyOf); // 10-05..10-11
    const mk = (id: string, start: string, end: string) =>
      ({ id, title: id, color: "", start, end, kind: "event" }) as const;
    const lanes = layoutRowLanes(row, [
      mk("long", "2026-10-01", "2026-10-07"),
      mk("mid", "2026-10-06", "2026-10-09"),
      mk("late", "2026-10-09", "2026-10-11")
    ]);
    const by = Object.fromEntries(lanes.map((l) => [l.item.id, l]));
    expect(by.long).toMatchObject({ col: 0, span: 3, lane: 0, first: false });
    expect(by.mid).toMatchObject({ col: 1, span: 4, lane: 1, first: true });
    expect(by.late).toMatchObject({ col: 4, span: 3, lane: 0 });
  });
});
