import {
  cumulativeStats,
  cumulativeStatsFromAgg,
  goalStreakDays,
  goalStreakDaysFromAgg,
  monthFocusCount,
  monthFocusMinutes,
  monthTotalFromAgg,
  monthlyHeatmap,
  monthlyHeatmapFromAgg,
  weekStats,
  weekStatsFromAgg,
  yearGrid,
  yearGridFromAgg,
  type CumulativeStats,
  type FocusAggregate,
  type HeatCell,
  type WeekStats,
  type YearWeekGrid
} from "./analytics";
import type { PomodoroSessionRecord } from "./pomodoro";

/**
 * 专注统计的「选择」层：内存口径（受 SESSIONS_CAP 截断）与 SQLite 全量聚合
 * 二选一，并负责失败回退。调用方只问统计问题，不再各自写三元与回退。
 */
type FocusStatsSource = {
  sessions: PomodoroSessionRecord[];
  aggregate: FocusAggregate | null;
  now: Date;
  vmHour: number;
  startDate?: string | null;
};

type FocusStats = {
  cumulative(): CumulativeStats;
  monthTotal(): { minutes: number; count: number };
  week(): WeekStats;
  goalStreak(goal: number, metric?: "sessions" | "minutes"): number;
  monthlyHeatmap(): HeatCell[];
  yearGrid(year: number, tr?: (s: string) => string): YearWeekGrid;
};

export function createFocusStats(source: FocusStatsSource): FocusStats {
  const { sessions, aggregate, now, vmHour, startDate } = source;
  return {
    cumulative: () =>
      aggregate ? cumulativeStatsFromAgg(aggregate, now, startDate) : cumulativeStats(sessions, now, startDate, vmHour),
    monthTotal: () =>
      aggregate
        ? monthTotalFromAgg(aggregate, now)
        : { minutes: monthFocusMinutes(sessions, now, vmHour), count: monthFocusCount(sessions, now, vmHour) },
    week: () => (aggregate ? weekStatsFromAgg(aggregate, now) : weekStats(sessions, now, vmHour)),
    goalStreak: (goal, metric = "sessions") =>
      aggregate
        ? goalStreakDaysFromAgg(aggregate, goal, now, metric)
        : goalStreakDays(sessions, goal, now, metric, vmHour),
    monthlyHeatmap: () =>
      aggregate ? monthlyHeatmapFromAgg(aggregate, now, vmHour) : monthlyHeatmap(sessions, now, vmHour),
    yearGrid: (year, tr) =>
      aggregate ? yearGridFromAgg(aggregate, year, tr, now, vmHour) : yearGrid(sessions, year, tr, vmHour, now)
  };
}
