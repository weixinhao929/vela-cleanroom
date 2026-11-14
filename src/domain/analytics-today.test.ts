/**
 * C13「今天专注」聚合口径：虚拟日边界 / NaN 守卫 / 非专注段过滤 / 时长文案。
 *
 * 这条规则此前有三份实现（番茄钟面板内联、统计面板内联、统计面板末尾的
 * countFocusToday）与两个取整时机不同的格式化器（fmtDuration 先取整、fmtDur
 * 不取整），59.5 分钟在一个面板显示「60分」、另一个显示「59.5分」。
 */
import { describe, expect, it } from "vitest";
import { fmtMinutes, todayFocus, todayTotals } from "./analytics";
import type { PomodoroSessionRecord } from "./pomodoro";

function session(overrides: Partial<PomodoroSessionRecord>): PomodoroSessionRecord {
  const startedAt = overrides.startedAt ?? "2026-08-13T10:00:00Z";
  return {
    id: "s",
    type: "focus",
    mode: "focus",
    startedAt,
    endedAt: startedAt,
    plannedSeconds: 1500,
    completed: true,
    ...overrides
  };
}

/** 本地时刻构造（断言用本地日历语义，避免测试机时区影响）。 */
const at = (y: number, m: number, d: number, h: number, min = 0): string =>
  new Date(y, m, d, h, min, 0, 0).toISOString();

// 2026-08-13 是周四。
const now = new Date(2026, 7, 13, 12, 0, 0);

describe("todayFocus / todayTotals", () => {
  it("只取今天开始的专注段：昨天 / 今天一天前 / 明天都不算", () => {
    const sessions = [
      session({ id: "yesterday", startedAt: at(2026, 7, 12, 22, 0), plannedSeconds: 600 }),
      session({ id: "today-morning", startedAt: at(2026, 7, 13, 9, 0), plannedSeconds: 1200 }),
      session({ id: "today-noon", startedAt: at(2026, 7, 13, 11, 30), plannedSeconds: 300 }),
      session({ id: "tomorrow", startedAt: at(2026, 7, 14, 1, 0), plannedSeconds: 900 })
    ];
    expect(todayFocus(sessions, now).map((s) => s.id)).toEqual(["today-morning", "today-noon"]);
    expect(todayTotals(sessions, now)).toMatchObject({ count: 2, seconds: 1500, minutes: 25 });
  });

  it("虚拟午夜（vmHour=4）：凌晨段归前一个虚拟日", () => {
    const sessions = [
      /* 08-13 01:30 本地：vmHour=4 时属于 08-12 的虚拟日（现在是 08-13 12:00）。 */
      session({ id: "early", startedAt: at(2026, 7, 13, 1, 30), plannedSeconds: 600 }),
      /* 08-13 05:00 本地：已过虚拟午夜，属于 08-13。 */
      session({ id: "after-cut", startedAt: at(2026, 7, 13, 5, 0), plannedSeconds: 900 })
    ];
    /* vmHour=0 时两段都算今天。 */
    expect(todayFocus(sessions, now, 0).map((s) => s.id)).toEqual(["early", "after-cut"]);
    /* vmHour=4 时凌晨那段归昨天。 */
    expect(todayFocus(sessions, now, 4).map((s) => s.id)).toEqual(["after-cut"]);
    expect(todayTotals(sessions, now, 4)).toMatchObject({ count: 1, seconds: 900 });
  });

  it("跨虚拟午夜的边界：04:00 整属于新的一天，03:59 属于旧的一天", () => {
    const sessions = [
      session({ id: "before", startedAt: at(2026, 7, 13, 3, 59), plannedSeconds: 60 }),
      session({ id: "at-cut", startedAt: at(2026, 7, 13, 4, 0), plannedSeconds: 120 })
    ];
    expect(todayFocus(sessions, now, 4).map((s) => s.id)).toEqual(["at-cut"]);
  });

  it("NaN 守卫：起始时刻不可解析的段被跳过（不抛错、不计入）", () => {
    const sessions = [
      session({ id: "broken", startedAt: "not-a-date", endedAt: "not-a-date", plannedSeconds: 900 }),
      session({ id: "ok", startedAt: at(2026, 7, 13, 10, 0), plannedSeconds: 600 })
    ];
    expect(todayFocus(sessions, now).map((s) => s.id)).toEqual(["ok"]);
    expect(todayTotals(sessions, now)).toMatchObject({ count: 1, seconds: 600, minutes: 10 });
  });

  it("非专注段过滤：休息段 / 其它 type 一律不计", () => {
    const sessions = [
      session({ id: "focus", startedAt: at(2026, 7, 13, 9, 0), plannedSeconds: 1500 }),
      session({ id: "break", type: "break", mode: "shortBreak", startedAt: at(2026, 7, 13, 9, 30) })
    ];
    expect(todayFocus(sessions, now).map((s) => s.id)).toEqual(["focus"]);
    expect(todayTotals(sessions, now)).toMatchObject({ count: 1, seconds: 1500 });
  });

  it("轮数只计完成段，分钟含未完成段（A-36 / P1 双口径）", () => {
    const sessions = [
      session({ id: "done", startedAt: at(2026, 7, 13, 9, 0), plannedSeconds: 1500, completed: true }),
      session({ id: "abandoned", startedAt: at(2026, 7, 13, 10, 0), plannedSeconds: 659, completed: false })
    ];
    const totals = todayTotals(sessions, now);
    expect(totals.count).toBe(1);
    expect(totals.seconds).toBe(2159);
    expect(totals.minutes).toBe(36);
  });

  it("空列表返回零值", () => {
    expect(todayFocus([], now)).toEqual([]);
    expect(todayTotals([], now)).toEqual({ count: 0, seconds: 0, minutes: 0 });
  });
});

describe("fmtMinutes（两面板统一后的唯一时长文案）", () => {
  it("59.5 分：先取整再分支 → 进位为 1 小时（不再出现 59.5 分）", () => {
    expect(fmtMinutes(59.5)).toBe("1小时");
    expect(fmtMinutes(59.4)).toBe("59分");
    expect(fmtMinutes(59)).toBe("59分");
  });

  it("整点 / 带零头 / 多日时长", () => {
    expect(fmtMinutes(0)).toBe("0分");
    expect(fmtMinutes(60)).toBe("1小时");
    expect(fmtMinutes(75)).toBe("1小时15分");
    expect(fmtMinutes(4524)).toBe("75小时24分");
  });

  it("非有限输入按 0 处理（数值滚动补间的残帧不会是 NaN 分）", () => {
    expect(fmtMinutes(Number.NaN)).toBe("0分");
    expect(fmtMinutes(Number.POSITIVE_INFINITY)).toBe("0分");
  });

  it("走传入的翻译函数（en 词典形态）", () => {
    const tr = (s: string): string => ({ 分: " min", 小时: " h " })[s] ?? s;
    expect(fmtMinutes(59.5, tr)).toBe("1 h ");
    expect(fmtMinutes(75, tr)).toBe("1 h 15 min");
  });
});
