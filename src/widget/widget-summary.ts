import type { PomodoroSessionRecord } from "../domain/pomodoro";
import type { Deadline, Task } from "../domain/schemas";
import { dayKeyOf } from "../lib/use-now";

/**
 * 组件摘要的唯一口径：Dock 磁贴（registry.miniSummary）与侧栏迷你卡共用。
 * 纯函数，时间与 day key 由调用方注入，UI 文案仍留在各 surface。
 */
export function pendingTaskCount(tasks: readonly Pick<Task, "completed">[]): number {
  return tasks.filter((task) => !task.completed).length;
}

export type DeadlineSummary = {
  open: number;
  overdue: number;
  nearest: string;
};

export function summarizeDeadlines(
  deadlines: readonly Pick<Deadline, "completed" | "dueAt" | "title">[],
  now: number
): DeadlineSummary {
  const live = deadlines.filter((d) => !d.completed);
  if (live.length === 0) return { open: 0, overdue: 0, nearest: "" };
  const sorted = [...live].sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt));
  return {
    open: live.length,
    overdue: live.filter((d) => Date.parse(d.dueAt) < now).length,
    nearest: sorted[0]?.title ?? ""
  };
}

export type TodayTodoSummary = {
  remaining: number;
  total: number;
  done: number;
};

export function summarizeTodayTasks(
  tasks: readonly Pick<Task, "completed" | "dueAt">[],
  dayEndMs: number
): TodayTodoSummary {
  const due = tasks.filter((t) => {
    if (!t.dueAt) return true;
    const at = new Date(t.dueAt).getTime();
    return Number.isNaN(at) || at < dayEndMs;
  });
  const remaining = due.filter((t) => !t.completed).length;
  return { remaining, total: due.length, done: due.length - remaining };
}

export type TodayFocusSummary = {
  minutes: number;
  count: number;
};

export function summarizeTodayFocus(
  sessions: readonly Pick<PomodoroSessionRecord, "type" | "startedAt" | "endedAt">[],
  todayKey: string
): TodayFocusSummary {
  let sec = 0;
  let count = 0;
  for (const s of sessions) {
    if (s.type !== "focus") continue;
    if (dayKeyOf(new Date(s.startedAt)) !== todayKey) continue;
    const from = Date.parse(s.startedAt);
    const to = Date.parse(s.endedAt);
    if (Number.isFinite(from) && Number.isFinite(to) && to > from) sec += (to - from) / 1000;
    count += 1;
  }
  return { minutes: Math.round(sec / 60), count };
}
