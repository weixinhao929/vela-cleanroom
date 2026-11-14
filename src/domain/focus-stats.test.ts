import { describe, expect, it } from "vitest";
import { goalStreakDays, goalStreakDaysFromAgg, yearGrid, yearGridFromAgg, type FocusAggregate } from "./analytics";
import { createFocusStats } from "./focus-stats";
import type { PomodoroSessionRecord } from "./pomodoro";

const NOW = new Date(2026, 10, 4, 12, 0, 0); // 2026-11-04 本地正午
const TODAY = new Date(2026, 10, 4, 9, 0, 0);
const YESTERDAY = new Date(2026, 10, 3, 9, 0, 0);

const session = (over: Partial<PomodoroSessionRecord> = {}): PomodoroSessionRecord => ({
  id: "s1",
  type: "focus",
  mode: "focus",
  startedAt: TODAY.toISOString(),
  endedAt: new Date(TODAY.getTime() + 25 * 60_000).toISOString(),
  plannedSeconds: 25 * 60,
  completed: true,
  ...over
});

const sessions: PomodoroSessionRecord[] = [
  session(),
  session({
    id: "s2",
    startedAt: YESTERDAY.toISOString(),
    endedAt: new Date(YESTERDAY.getTime() + 30 * 60_000).toISOString(),
    plannedSeconds: 30 * 60
  }),
  session({ id: "s3", type: "break", mode: "shortBreak", plannedSeconds: 5 * 60 })
];

const aggregate: FocusAggregate = {
  daily: [
    { date: "2026-11-03", focusSeconds: 30 * 60, focusCount: 2 },
    { date: "2026-11-04", focusSeconds: 100 * 60, focusCount: 5 }
  ]
};

const tr = (s: string) => s;

describe("focus-stats", () => {
  it("有聚合时优先 SQL 全量口径", () => {
    const stats = createFocusStats({ sessions, aggregate, now: NOW, vmHour: 0 });
    expect(stats.cumulative()).toMatchObject({ totalFocusCount: 7, totalFocusMinutes: 130 });
    expect(stats.monthTotal()).toEqual({ minutes: 130, count: 7 });
    expect(stats.week()).toMatchObject({ focusMinutes: 130, focusCount: 7 });
    expect(stats.monthlyHeatmap().find((c) => c.date === "2026-11-04")?.focusMinutes).toBe(100);
  });

  it("无聚合时回退内存口径", () => {
    const stats = createFocusStats({ sessions, aggregate: null, now: NOW, vmHour: 0 });
    expect(stats.cumulative()).toMatchObject({ totalFocusCount: 2, totalFocusMinutes: 55 });
    expect(stats.monthTotal()).toEqual({ minutes: 55, count: 2 });
    expect(stats.week()).toMatchObject({ focusMinutes: 55, focusCount: 2 });
    expect(stats.monthlyHeatmap().find((c) => c.date === "2026-11-04")?.focusMinutes).toBe(25);
  });

  it("startDate 只作用于累计统计", () => {
    const stats = createFocusStats({ sessions, aggregate, now: NOW, vmHour: 0, startDate: "2026-11-04" });
    expect(stats.cumulative()).toMatchObject({ totalFocusCount: 5, totalFocusMinutes: 100 });
    expect(stats.monthTotal()).toEqual({ minutes: 130, count: 7 });
  });

  it("goalStreak 透传 goal 与 metric", () => {
    const stats = createFocusStats({ sessions, aggregate, now: NOW, vmHour: 0 });
    expect(stats.goalStreak(3, "sessions")).toBe(goalStreakDaysFromAgg(aggregate, 3, NOW, "sessions"));

    const mem = createFocusStats({ sessions, aggregate: null, now: NOW, vmHour: 0 });
    expect(mem.goalStreak(1, "minutes")).toBe(goalStreakDays(sessions, 1, NOW, "minutes", 0));
  });

  it("yearGrid 透传年份与翻译函数", () => {
    const stats = createFocusStats({ sessions, aggregate, now: NOW, vmHour: 0 });
    expect(stats.yearGrid(2026, tr)).toEqual(yearGridFromAgg(aggregate, 2026, tr, NOW, 0));

    const mem = createFocusStats({ sessions, aggregate: null, now: NOW, vmHour: 0 });
    expect(mem.yearGrid(2026, tr)).toEqual(yearGrid(sessions, 2026, tr, 0, NOW));
  });
});
