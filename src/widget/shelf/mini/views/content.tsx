/**
 * 便签 / 回收站 / 通知 / 秒表四张「内容与保留」迷你卡：只读已有的轻量数据源。
 */
import { Bell, Recycle, StickyNote, TimerReset } from "lucide-react";
import { useMemo } from "react";
import { useAppLocale, useT } from "../../../../i18n-lite";
import { loadNotes } from "../../../../lib/layout/notes-store";
import { loadStopwatchState } from "../../../../lib/timer-state";
import { useNow } from "../../../../lib/use-now";
import { selectUnreadCount, useNotificationStore } from "../../../notifications/notification-store";
import { TRASH_RETENTION_DAYS } from "../../../store/types";
import { fmtStopwatch } from "../../../widgets/StopwatchWidget";
import { useWidgetStore } from "../../../widget-store";
import { Bar, Stat } from "./shared";

export function NotesView({ instanceId }: { instanceId: string }) {
  const tr = useT();
  const locale = useAppLocale();
  const notes = useMemo(() => loadNotes(instanceId), [instanceId]);
  const first = notes[0]?.text?.trim() ?? "";
  /* 「更新于」取全量最新一条（不能拿 notes[0]：列表顺序跟置顶走，未必最新）。 */
  const latestAt = useMemo(() => Math.max(0, ...notes.map((n) => Date.parse(n.updatedAt) || 0)), [notes]);
  const updated =
    latestAt > 0
      ? tr("更新于 {t}", {
          t: new Date(latestAt).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" })
        })
      : undefined;
  return (
    <Stat
      icon={StickyNote}
      hero={notes.length}
      sub={first || tr("条便签")}
      detail={notes.length > 0 ? updated : undefined}
      compact={Boolean(first)}
      footer={<Bar value={Math.min(1, notes.length / 8)} />}
    />
  );
}

export function RecycleView() {
  const tr = useT();
  const trash = useWidgetStore((s) => s.trash);
  const n = trash.length;
  const latest = useMemo(() => {
    let item: (typeof trash)[number] | null = null;
    let at = Number.NEGATIVE_INFINITY;
    for (const w of trash) {
      const t = Date.parse(w.deletedAt);
      if (Number.isFinite(t) && t > at) {
        at = t;
        item = w;
      }
    }
    return { item, at };
  }, [trash]);
  /* 保留期与 purge 同源（TRASH_RETENTION_DAYS），取最近删除的那一件。 */
  const left =
    n > 0 && Number.isFinite(latest.at)
      ? Math.max(0, TRASH_RETENTION_DAYS - Math.floor((Date.now() - latest.at) / 86_400_000))
      : 0;
  return (
    <Stat
      icon={Recycle}
      hero={n}
      sub={n > 0 ? latest.item?.label || tr("可恢复") : tr("空")}
      detail={n > 0 ? tr("保留 {n} 天", { n: left }) : undefined}
      tone={n > 0 ? "warn" : "muted"}
    />
  );
}

export function NotificationsView() {
  const tr = useT();
  const unread = useNotificationStore(selectUnreadCount);
  const list = useNotificationStore((s) => s.records);
  const total = list.length;
  const latest = list[0]?.title?.trim() ?? "";
  return (
    <Stat
      icon={Bell}
      hero={unread}
      sub={total > 0 ? tr("共 {n} 条", { n: total }) : tr("全部已读")}
      detail={latest || undefined}
      tone={unread > 0 ? "warn" : "muted"}
      footer={<Bar value={total ? 1 - unread / total : 0} tone="muted" />}
    />
  );
}

export function StopwatchView({ instanceId }: { instanceId: string }) {
  const tr = useT();
  /* 与 StopwatchMini 同源：读 StopwatchWidget 的持久化状态（同 key）。 */
  const state = useMemo(() => loadStopwatchState(instanceId), [instanceId]);
  useNow(state?.running ? 200 : 1000);
  const elapsed = state ? state.accumulated + (state.running ? Math.max(0, Date.now() - state.startAt) : 0) : 0;
  return (
    <Stat
      icon={TimerReset}
      hero={elapsed > 0 ? fmtStopwatch(elapsed, false) : "00:00"}
      sub={state?.running ? tr("计时中") : elapsed > 0 ? tr("已暂停") : tr("秒表")}
      tone={state?.running ? "accent" : "muted"}
    />
  );
}
