/**
 * 时钟 / 日历 / 倒计时三个「时间」迷你卡。
 *
 * 秒级刷新只发生在 `ClockTime` / `ClockSeconds` 两个 memo 子组件里（整卡重渲会把
 * 图标、日期、骨架一起走 diff）；时间与日期口径来自 `widgets/surface/clock`（§1.9），
 * 与完整时钟卡片同源。
 */
import { AlarmClock, CalendarDays, CalendarHeart } from "lucide-react";
import { memo, useMemo } from "react";
import type { ReactNode } from "react";
import { useAppLocale, useT } from "../../../../i18n-lite";
import { dayKeyOf, dayKeyToDate, useNow } from "../../../../lib/use-now";
import { getLunarInfo } from "../../../../lib/lunar";
import { useWidgetConfigValues } from "../../../widget-config";
import { clockShortDateText, clockTimeText } from "../../../widgets/surface/clock";
import { createCalendarEventIndex, loadCalendarEvents, nextEventLabel } from "../../../widgets/calendar-shared";
import { Bar, Stat } from "./shared";

export function ClockView({ instanceId }: { instanceId: string }) {
  const locale = useAppLocale();
  const { config } = useWidgetConfigValues(instanceId, "clock");
  /* 其余部分只需要分钟级节拍（日期跨零点才变）——秒级刷新全在下面两个子组件里。 */
  const now = useNow(60_000);
  const date = clockShortDateText(now, locale, config.timeZone);
  return (
    <Stat
      icon={AlarmClock}
      hero={
        <ClockTime locale={locale} hour12={config.hour12} withSeconds={config.showSeconds} timeZone={config.timeZone} />
      }
      sub={date}
      /* 秒进度：时间在走这件事本身也是信息（且不靠文字）。 */
      footer={<ClockSeconds />}
    />
  );
}

/**
 * 时钟卡的两块秒级内容各自成组件：`useNow(1000)` 的重渲只发生在这里。
 * 侧栏常驻时每个时钟卡都在跑 1s 节拍，整卡重渲会把图标 / 日期 / 骨架一起
 * 走一遍 diff；拆开后每秒只动一个文本节点 + 一根进度条。两处 interval 相同，
 * `useNow` 内部按 interval 共享同一个定时器（不会多排一个）。
 */
const ClockTime = memo(function ClockTime({
  locale,
  hour12,
  withSeconds,
  timeZone
}: {
  locale: string;
  hour12: boolean;
  withSeconds: boolean;
  timeZone?: string;
}) {
  const now = useNow(1000);
  return <>{clockTimeText(now, locale, { hour12, showSeconds: withSeconds, timeZone })}</>;
});

const ClockSeconds = memo(function ClockSeconds() {
  const now = useNow(1000);
  return <Bar value={now.getSeconds() / 60} tone="muted" />;
});

export function CalendarView({ instanceId }: { instanceId: string }) {
  const tr = useT();
  const locale = useAppLocale();
  const { config } = useWidgetConfigValues(instanceId, "calendar");
  const now = useNow(60_000);
  const lunar = config.showLunar ? getLunarInfo(now).lunar : "";
  const weekday = now.toLocaleDateString(locale, { weekday: "short" });
  /* 今日事件数与「下一件」：与日历磁贴 / 卡片同一展开口径（calendar-shared）。 */
  const today = useMemo(() => {
    const list = createCalendarEventIndex(loadCalendarEvents(instanceId))(now);
    return { count: list.length, next: nextEventLabel(list, now) };
  }, [instanceId, now]);
  return (
    <Stat
      icon={CalendarDays}
      hero={now.getDate()}
      sub={lunar ? `${weekday} · ${lunar}` : weekday}
      detail={
        today.count > 0
          ? `${tr("今日 {n} 件").replace("{n}", String(today.count))}${today.next ? ` · ${today.next}` : ""}`
          : tr("今日无事件")
      }
      footer={<Bar value={now.getDate() / 31} tone="muted" />}
    />
  );
}

export function CountdownView({ instanceId }: { instanceId: string }): ReactNode {
  const tr = useT();
  const locale = useAppLocale();
  const { config } = useWidgetConfigValues(instanceId, "countdown");
  const todayKey = dayKeyOf(useNow(60_000));
  const nearest = useMemo(() => {
    const base = dayKeyToDate(todayKey)?.getTime() ?? 0;
    const list = config.targets
      .map((t) => ({
        label: t.label,
        date: t.date,
        days: Math.round((new Date(`${t.date}T00:00:00`).getTime() - base) / 86_400_000)
      }))
      .filter((t) => Number.isFinite(t.days))
      .sort((a, b) => a.days - b.days);
    return list.find((t) => t.days >= 0) ?? list[list.length - 1] ?? null;
  }, [config.targets, todayKey]);
  if (!nearest) return <Stat icon={CalendarHeart} hero="—" sub={tr("倒计时")} tone="muted" />;
  const dateText = new Date(`${nearest.date}T00:00:00`).toLocaleDateString(locale, {
    month: "short",
    day: "numeric"
  });
  return (
    <Stat
      icon={CalendarHeart}
      hero={nearest.days >= 0 ? nearest.days : `-${-nearest.days}`}
      sub={`${nearest.label}${nearest.days >= 0 ? ` · ${tr("天")}` : ""}`}
      detail={dateText}
      tone={nearest.days === 0 ? "warn" : nearest.days < 0 ? "muted" : "accent"}
    />
  );
}
