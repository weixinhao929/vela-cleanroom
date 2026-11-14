/**
 * 日历迷你磁贴（ISLAND-MINI）：日期数字 + 星期 + 下一事件（时间 + 标题）。
 * 复用 calendar-shared 的 loadCalendarEvents/calendarEventsOnDay（归一化 +
 * 重复展开 + 单次例外同口径——此前这里裸 JSON.parse 并复制了一份
 * repeatMatches，主组件改规则时会静默分裂）。「下一事件」= 今天尚未开始的
 * 最早定时事件，否则今天首个全天事件。时间由 lib/use-now 共享节拍器（30s）
 * 驱动，无自建定时器；无绑定实例只显日期。
 */
import { useEffect, useMemo, useState } from "react";
import { useAppLocale } from "../../../i18n-lite";
import { useNow } from "../../../lib/use-now";
import { getLunarInfo } from "../../../lib/lunar";
import { calendarEventsKey, createCalendarEventIndex, loadCalendarEvents, nextEventLabel } from "../calendar-shared";
import type { MiniComponentProps } from "../../registry";
import { useWidgetConfigValues } from "../../widget-config";

export function CalendarMini({ instanceId }: MiniComponentProps) {
  const now = useNow();
  const locale = useAppLocale();
  /* 磁贴吃配置（2026-10-17）：showLunar 在星期后追加农历（如「周三 · 八月初五」）。
     此前磁贴完全不读 config，磁贴「配置」里的「显示农历」永远不生效。 */
  const { config } = useWidgetConfigValues(instanceId ?? "", "calendar");
  /* showLunar 的默认值只来自 schema（calendarConfigSchema bool(true)）：空配置 =
     显示农历，与弹层显示一致。 */
  const showLunar = config.showLunar;
  const lunar = showLunar ? getLunarInfo(now).lunar : "";
  const [snapshot, setSnapshot] = useState<{
    instanceId: string;
    events: ReturnType<typeof loadCalendarEvents>;
  } | null>(null);
  useEffect(() => {
    if (!instanceId) return;
    const refresh = () => setSnapshot({ instanceId, events: loadCalendarEvents(instanceId) });
    refresh();
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === calendarEventsKey(instanceId)) refresh();
    };
    window.addEventListener("focus-desk:calendar-changed", refresh);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener("focus-desk:calendar-changed", refresh);
      window.removeEventListener("storage", onStorage);
    };
  }, [instanceId]);
  const eventsOnDay = useMemo(
    () =>
      createCalendarEventIndex(
        instanceId ? (snapshot?.instanceId === instanceId ? snapshot.events : loadCalendarEvents(instanceId)) : {}
      ),
    [instanceId, snapshot]
  );
  const next = nextEventLabel(eventsOnDay(now), now);
  return (
    <span className="dock-mini dock-mini-calendar">
      <b className="dock-mini-cal-day">{now.getDate()}</b>
      <span className="dock-mini-cal-wd">
        {now.toLocaleDateString(locale, { weekday: "short" })}
        {lunar ? ` · ${lunar}` : ""}
      </span>
      {next && <span className="dock-mini-text">{next}</span>}
    </span>
  );
}
