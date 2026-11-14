/**
 * 待办 / 今日概览 / 截止 / 番茄 / 专注统计五张「专注」迷你卡。
 * 数据口径全部来自 `widgets/surface/focus`（§1.9），这里只做文案与版式。
 */
import { Activity, CheckSquare, ListTodo, Sun, Timer, Waypoints } from "lucide-react";
import { useT } from "../../../../i18n-lite";
import { formatMMSS } from "../../../dock/dock-logic";
import {
  useDeadlinesSurface,
  useFocusStats,
  usePomodoroSurface,
  useTodoSurface,
  useTodayOverviewSurface
} from "../../../widgets/surface/focus";
import { useHabitSurface } from "../../../widgets/surface/habit";
import { Bar, fmtMinutes, Ring, Stat } from "./shared";

export function TodoView() {
  const tr = useT();
  const { remaining, total, done } = useTodoSurface();
  return (
    <Stat
      icon={CheckSquare}
      hero={remaining}
      sub={total === 0 ? tr("今日无待办") : tr("已完成 {a} / {b}", { a: done, b: total })}
      tone={remaining === 0 ? "success" : "accent"}
      footer={<Bar value={total ? done / total : 0} tone={remaining === 0 ? "success" : "accent"} />}
    />
  );
}

export function TodayOverviewView() {
  const tr = useT();
  const { pending, openDeadlines, focus } = useTodayOverviewSurface();
  return (
    <Stat
      icon={Sun}
      hero={pending}
      sub={openDeadlines > 0 ? tr("{n} 项截止", { n: openDeadlines }) : tr("无未完成截止")}
      detail={focus.count > 0 ? tr("专注 {t}", { t: fmtMinutes(focus.minutes) }) : undefined}
      tone={pending === 0 ? "success" : "accent"}
      footer={<Bar value={openDeadlines ? Math.min(1, openDeadlines / 6) : 0} tone="warn" />}
    />
  );
}

export function DeadlinesView() {
  const tr = useT();
  const { open, overdue, nearest } = useDeadlinesSurface();
  return (
    <Stat
      icon={ListTodo}
      hero={open}
      sub={overdue > 0 ? tr("逾期 {n}", { n: overdue }) : tr("未完成")}
      detail={nearest || undefined}
      tone={overdue > 0 ? "warn" : "accent"}
    />
  );
}

export function PomodoroView() {
  const tr = useT();
  const { remaining, running, rest, progress, completedToday } = usePomodoroSurface();
  return (
    <Stat
      icon={Timer}
      hero={formatMMSS(remaining)}
      sub={running ? (rest ? tr("休息中") : tr("专注中")) : tr("已暂停")}
      detail={completedToday > 0 ? tr("今日已专注 {n} 轮", { n: completedToday }) : undefined}
      tone={running ? "accent" : "muted"}
      footer={<Ring value={progress} tone={rest ? "success" : "accent"} size={26} />}
    />
  );
}

export function AnalyticsView() {
  const tr = useT();
  const { minutes, count, averageMinutes } = useFocusStats();
  return (
    <Stat
      icon={Activity}
      hero={fmtMinutes(minutes)}
      sub={tr("今日专注 · {n} 次", { n: count })}
      detail={count > 0 ? tr("平均 {t}", { t: fmtMinutes(averageMinutes) }) : undefined}
      footer={<Bar value={Math.min(1, minutes / 120)} />}
    />
  );
}

/** 侧栏「习惯」卡：与磁贴 / 卡片同一口径（surface/habit）。 */
export function HabitView() {
  const tr = useT();
  const { done, total, complete, streak } = useHabitSurface();
  return (
    <Stat
      icon={Waypoints}
      hero={`${done}/${total}`}
      sub={complete ? tr("全部完成") : tr("今日打卡")}
      detail={streak > 0 ? tr("连续 {n} 天", { n: streak }) : undefined}
      tone={complete ? "success" : "accent"}
      footer={<Ring value={total ? done / total : 0} tone={complete ? "success" : "accent"} size={26} />}
    />
  );
}
