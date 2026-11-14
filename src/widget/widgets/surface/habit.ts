/**
 * 习惯 surface model（§1.9）：今日打卡进度与「全员连续天数」的唯一口径。
 *
 * 灵动岛磁贴（`HabitMini`）与侧栏迷你卡（`HabitView`）此前各算一份 `done/total`
 * （reduce vs filter），侧栏还另算一份连续天数；画布卡片只算 done 数。口径统一到
 * 这里，三个面只保留布局。
 */
import { useMemo } from "react";
import { dayKeyOf, dayKeyToDate, useNow } from "../../../lib/use-now";
import { habitDateKey, useHabitsStore, type Habit } from "../../../store/habits-store";

type HabitProgress = { done: number; total: number; ratio: number; complete: boolean };

/** 指定日键上「已打卡 / 总数」（ratio 供进度环直接用）。 */
export function habitProgress(habits: readonly Habit[], dayKey: string): HabitProgress {
  const total = habits.length;
  let done = 0;
  for (const h of habits) if (h.done[dayKey]) done += 1;
  return { done, total, ratio: total > 0 ? done / total : 0, complete: total > 0 && done === total };
}

/**
 * 「所有习惯都打卡」的连续天数（从今天或昨天往回数）。
 *
 * 今天还没全部完成不算断档——从昨天起算，否则每天零点归零。上限 365 天防止
 * 脏数据造成死循环。
 */
function habitAllDoneStreak(habits: readonly Habit[], dayKey: string): number {
  if (habits.length === 0) return 0;
  const allDone = (d: Date) => habits.every((h) => h.done[habitDateKey(d)]);
  const cursor = dayKeyToDate(dayKey) ?? new Date();
  if (!allDone(cursor)) cursor.setDate(cursor.getDate() - 1);
  let n = 0;
  while (n < 365 && allDone(cursor)) {
    n += 1;
    cursor.setDate(cursor.getDate() - 1);
  }
  return n;
}

/**
 * 订阅习惯表并派生今日进度与连续天数。`intervalMs` 只决定跨零点的翻新粒度
 * （默认 30s，与各面板共享同一个 `useNow` 定时器）。
 */
export function useHabitSurface(intervalMs = 30_000): HabitProgress & { streak: number; dayKey: string } {
  const habits = useHabitsStore((s) => s.habits);
  const dayKey = dayKeyOf(useNow(intervalMs));
  return useMemo(() => {
    const progress = habitProgress(habits, dayKey);
    return { ...progress, streak: habitAllDoneStreak(habits, dayKey), dayKey };
  }, [habits, dayKey]);
}
