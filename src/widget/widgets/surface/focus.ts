/**
 * 专注 / 计划 surface model（§1.9）：今日待办、截止、今日专注与番茄读数的唯一口径。
 *
 * 侧栏迷你卡（`TodoView` / `TodayOverviewView` / `DeadlinesView` / `PomodoroView` /
 * `AnalyticsView`）此前把这些 store 选择器与计数/日期口径各写一份；画布卡片另写
 * 一份。纯派生在这里，时间节拍由各面传入（`useNow` 留在组件，保持各自的降频策略）。
 */
import { useMemo } from "react";
import { plannedSecondsFor } from "../../../domain/pomodoro";
import { dayKeyOf, dayKeyToDate, useNow } from "../../../lib/use-now";
import { useAppStore } from "../../../store/app-store";
import {
  pendingTaskCount,
  summarizeDeadlines,
  summarizeTodayFocus,
  summarizeTodayTasks,
  type DeadlineSummary,
  type TodayFocusSummary,
  type TodayTodoSummary
} from "../../widget-summary";

/** 今日专注（与「专注统计」卡同口径：焦点记录按开始日归日）。 */
function useTodayFocus(): TodayFocusSummary {
  const sessions = useAppStore((s) => s.sessions);
  const todayKey = dayKeyOf(useNow(60_000));
  return useMemo(() => summarizeTodayFocus(sessions, todayKey), [sessions, todayKey]);
}

/** 今日待办（dueAt 晚于今天零点之后的都算今天）。 */
export function useTodoSurface(): TodayTodoSummary {
  const tasks = useAppStore((s) => s.tasks);
  const todayKey = dayKeyOf(useNow(60_000));
  return useMemo(
    () => summarizeTodayTasks(tasks, (dayKeyToDate(todayKey)?.getTime() ?? 0) + 86_400_000),
    [tasks, todayKey]
  );
}

/** 今日概览：未完成任务数 + 未完成截止数 + 今日专注。 */
export function useTodayOverviewSurface(): { pending: number; openDeadlines: number; focus: TodayFocusSummary } {
  const tasks = useAppStore((s) => s.tasks);
  const deadlines = useAppStore((s) => s.deadlines);
  const focus = useTodayFocus();
  return useMemo(
    () => ({
      pending: pendingTaskCount(tasks),
      openDeadlines: summarizeDeadlines(deadlines, Date.now()).open,
      focus
    }),
    [tasks, deadlines, focus]
  );
}

/** 截止：未完成数 / 逾期数 / 最近一件标题。 */
export function useDeadlinesSurface(): DeadlineSummary {
  const deadlines = useAppStore((s) => s.deadlines);
  return useMemo(() => summarizeDeadlines(deadlines, Date.now()), [deadlines]);
}

/** 番茄计时读数（剩余秒、运行态、本段进度与今日轮数）。 */
export function usePomodoroSurface(): {
  remaining: number;
  running: boolean;
  rest: boolean;
  planned: number;
  progress: number;
  completedToday: number;
} {
  const remaining = useAppStore((s) => s.pomodoro.remainingSeconds);
  const running = useAppStore((s) => s.pomodoro.isRunning);
  const mode = useAppStore((s) => s.pomodoro.mode);
  const config = useAppStore((s) => s.pomodoroConfig);
  const focus = useTodayFocus();
  return useMemo(() => {
    const planned = plannedSecondsFor(mode, config);
    const progress = planned > 0 ? 1 - Math.min(1, Math.max(0, remaining / planned)) : 0;
    return { remaining, running, rest: mode !== "focus", planned, progress, completedToday: focus.count };
  }, [remaining, running, mode, config, focus]);
}

/** 今日专注统计（分钟 / 次数 / 平均每次）。 */
export function useFocusStats(): { minutes: number; count: number; averageMinutes: number } {
  const focus = useTodayFocus();
  return useMemo(() => ({ ...focus, averageMinutes: focus.count > 0 ? focus.minutes / focus.count : 0 }), [focus]);
}
