import { describe, expect, it } from "vitest";
import { pendingTaskCount, summarizeDeadlines, summarizeTodayFocus, summarizeTodayTasks } from "./widget-summary";

const NOW = Date.parse("2026-11-04T12:00:00+08:00");

describe("widget-summary", () => {
  it("pendingTaskCount 只数未完成", () => {
    expect(pendingTaskCount([{ completed: false }, { completed: true }, { completed: false }])).toBe(2);
    expect(pendingTaskCount([])).toBe(0);
  });

  it("summarizeDeadlines：未完成数、逾期数、最近一件", () => {
    const summary = summarizeDeadlines(
      [
        { completed: false, dueAt: "2026-11-05T09:00:00+08:00", title: "明天" },
        { completed: false, dueAt: "2026-11-03T09:00:00+08:00", title: "已逾期" },
        { completed: true, dueAt: "2026-11-01T09:00:00+08:00", title: "已完成" }
      ],
      NOW
    );
    expect(summary).toEqual({ open: 2, overdue: 1, nearest: "已逾期" });
    expect(summarizeDeadlines([], NOW)).toEqual({ open: 0, overdue: 0, nearest: "" });
  });

  it("summarizeTodayTasks：无截止的算今日，超过日终的不算", () => {
    const dayEnd = Date.parse("2026-11-05T00:00:00+08:00");
    const summary = summarizeTodayTasks(
      [
        { completed: false, dueAt: "" },
        { completed: true, dueAt: "2026-11-04T18:00:00+08:00" },
        { completed: false, dueAt: "2026-11-06T09:00:00+08:00" },
        { completed: false, dueAt: "not-a-date" }
      ],
      dayEnd
    );
    expect(summary).toEqual({ remaining: 2, total: 3, done: 1 });
  });

  it("summarizeTodayFocus：只算今日专注段，跨日排除", () => {
    const summary = summarizeTodayFocus(
      [
        { type: "focus", startedAt: "2026-11-04T09:00:00+08:00", endedAt: "2026-11-04T09:25:00+08:00" },
        { type: "focus", startedAt: "2026-11-04T10:00:00+08:00", endedAt: "2026-11-04T10:30:00+08:00" },
        { type: "break", startedAt: "2026-11-04T09:25:00+08:00", endedAt: "2026-11-04T09:30:00+08:00" },
        { type: "focus", startedAt: "2026-11-03T23:50:00+08:00", endedAt: "2026-11-04T00:10:00+08:00" }
      ],
      "2026-11-04"
    );
    expect(summary).toEqual({ minutes: 55, count: 2 });
  });

  it("summarizeTodayFocus：无效或倒挂的区间不贡献分钟，但仍计轮数", () => {
    const summary = summarizeTodayFocus(
      [{ type: "focus", startedAt: "2026-11-04T10:00:00+08:00", endedAt: "2026-11-04T09:00:00+08:00" }],
      "2026-11-04"
    );
    expect(summary).toEqual({ minutes: 0, count: 1 });
  });
});
