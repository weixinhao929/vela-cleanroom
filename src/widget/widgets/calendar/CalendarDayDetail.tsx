/**
 * 选中日详情（日视图式）：头部（返回 / 前后一日 / 添加 / 关闭）→ 周条
 * → 农历/节气/节假日 → 置顶全天区 → 时间线 → 常驻编辑器。
 * 换天时只重挂 .widget-cal-detail-day（带方向滑入），编辑器挂在外层，
 * 草稿不随换天丢失（WD-8）。
 */
import { useEffect, useMemo } from "react";
import { ArrowLeft, Check, ChevronLeft, ChevronRight, Plus, Repeat, X } from "lucide-react";
import { getHoliday, getLunarInfo } from "../../../lib/lunar";
import { useT } from "../../../i18n-lite";
import { hhmmToMin, isDoneOn, layoutTimeline, type CalendarEvent, type TimelineItem } from "../calendar-shared";
import { CalendarEventEditor } from "../calendar-event-editor";
import { WEEKDAY_CN, WEEKDAY_SHORT, addDays, holidayMarkKind, type WeekStart } from "./constants";
import { keyOf, weekOf } from "./grid";
import { CalendarTimeline } from "./CalendarTimeline";
import type { MonthDisplay } from "./CalendarMonthView";
import type { CalendarEventsApi, EventRef } from "./use-calendar-events";
import type { ExternalDay } from "./use-calendar-sources";

export type QuickCreate = { start: string; end?: string };

type AllDayRow = {
  type: "event" | "task" | "ddl" | "sub" | "habit";
  id: string;
  label: string;
  done?: boolean;
  ev?: CalendarEvent;
  range?: string;
  dueTime?: string;
};

export function CalendarDayDetail(p: {
  date: Date;
  split: boolean;
  dir: number;
  display: MonthDisplay;
  weekStart: WeekStart;
  todayKey: string;
  now: Date;
  hourPx: number;
  holVersion: number;
  own: CalendarEvent[];
  ext: ExternalDay;
  api: CalendarEventsApi;
  editing: EventRef | null;
  quick: QuickCreate | null;
  addNonce: number;
  onSelectDay: (d: Date) => void;
  onBack: () => void;
  onClose: () => void;
  onAdd: () => void;
  onEdit: (ref: EventRef | null) => void;
  onQuick: (q: QuickCreate | null) => void;
  onToggleTask: (id: string) => void;
}) {
  const tr = useT();
  const { date, display: o, api, editing } = p;
  const dayKey = keyOf(date);
  const isToday = dayKey === p.todayKey;
  const strip = weekOf(date, p.weekStart);

  const meta = useMemo(() => {
    const l = getLunarInfo(date);
    return { lunar: l.lunar, term: l.term, holiday: getHoliday(date) };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- holVersion 是节假日远端更新的失效信号
  }, [dayKey, p.holVersion]);

  const refOf = (ev: CalendarEvent): EventRef => ({ key: api.anchorOf.get(ev.id) ?? dayKey, id: ev.id, dayKey });
  const toggleEdit = (ev: CalendarEvent) => p.onEdit(editing?.id === ev.id ? null : refOf(ev));

  const timeline = useMemo(() => {
    const items: TimelineItem[] = [];
    const add = (it: Omit<TimelineItem, "startMin" | "endMin">, start: string, end: string, fallback: number) => {
      const s = hhmmToMin(start);
      if (s == null) return;
      const e = end ? hhmmToMin(end) : null;
      items.push({ ...it, startMin: s, endMin: e != null && e > s ? e : s + fallback });
    };
    for (const ev of p.own) {
      if (ev.time)
        add(
          { id: ev.id, kind: "event", title: ev.text, color: ev.color, location: ev.location, ev },
          ev.time,
          ev.endTime,
          60
        );
    }
    for (const c of p.ext.courses) {
      add({ id: c.id, kind: "course", title: c.name, color: c.color, location: c.location }, c.start, c.end, 45);
    }
    for (const s of p.ext.subs) {
      if (s.time)
        add({ id: s.uid, kind: "sub", title: s.title, color: "", location: s.location }, s.time, s.endTime, 60);
    }
    return layoutTimeline(items);
  }, [p.own, p.ext]);

  const allDay = useMemo(() => {
    const rows: AllDayRow[] = [];
    for (const ev of p.own) {
      if (ev.time) continue;
      const range =
        ev.endDate && ev.endDate !== dayKey
          ? `–${Number(ev.endDate.slice(5, 7))}/${Number(ev.endDate.slice(8, 10))}`
          : "";
      rows.push({ type: "event", id: ev.id, label: ev.text, ev, range, done: isDoneOn(ev, dayKey) });
    }
    for (const t of p.ext.tasks) rows.push({ type: "task", id: t.id, label: t.title, dueTime: t.time });
    for (const d of p.ext.deadlines) rows.push({ type: "ddl", id: d.id, label: d.title, done: d.completed });
    for (const s of p.ext.subs) if (!s.time) rows.push({ type: "sub", id: s.uid, label: s.title });
    if (p.ext.habits.length) rows.push({ type: "habit", id: "habits", label: `${tr("打卡")} ${p.ext.habits.length}` });
    return rows;
  }, [p.own, p.ext, dayKey, tr]);

  const editingEv = editing ? (api.events[editing.key]?.find((e) => e.id === editing.id) ?? null) : null;
  /* R10-P1-3：编辑目标被删除（删除确认 / 外部整包替换）后，壳层 editing 残留
     会让编辑器退化成「添加」外观却仍携带旧草稿——不关掉它，保存时会因 id
     匹配不到被静默丢弃（旧实现 HEAD 有同款防护，重构时丢失）。目标不在即
     清 editing，与旧的 setEditingEvent(null) 语义一致。 */
  const onEditProp = p.onEdit;
  useEffect(() => {
    if (editing && !editingEv) onEditProp(null);
  }, [editing, editingEv, onEditProp]);
  const restKind = (d: Date) => (o.showHolidays && o.showRestMarks ? holidayMarkKind(getHoliday(d)?.mark) : null);

  return (
    <div className={`widget-cal-detail${p.split ? " is-split" : " is-page"}`}>
      <div className="widget-cal-detail-day" key={dayKey} style={{ ["--day-dir" as string]: p.dir }}>
        <div className="widget-cal-detail-head">
          {!p.split && (
            <button
              className="widget-cal-detail-back"
              onClick={p.onBack}
              aria-label={tr("返回月历")}
              title={tr("返回月历")}
              data-interactive
            >
              <ArrowLeft size={14} />
            </button>
          )}
          <div className={`widget-cal-detail-title${isToday ? " is-today" : ""}`}>
            <strong>{date.getDate()}</strong>
            <span>
              {date.getFullYear()}
              {tr("年")}
              {date.getMonth() + 1}
              {tr("月")} {tr(WEEKDAY_CN[date.getDay()])}
            </span>
          </div>
          <button
            className="widget-cal-detail-day-nav"
            onClick={() => p.onSelectDay(addDays(date, -1))}
            aria-label={tr("上一日")}
            title={tr("上一日")}
            data-interactive
          >
            <ChevronLeft size={14} />
          </button>
          <button
            className="widget-cal-detail-day-nav"
            onClick={() => p.onSelectDay(addDays(date, 1))}
            aria-label={tr("下一日")}
            title={tr("下一日")}
            data-interactive
          >
            <ChevronRight size={14} />
          </button>
          <button
            className="widget-cal-detail-add"
            onClick={p.onAdd}
            aria-label={tr("添加事件")}
            title={tr("添加事件")}
            data-interactive
          >
            <Plus size={14} />
          </button>
          <button className="widget-cal-detail-close" onClick={p.onClose} aria-label={tr("关闭")} data-interactive>
            <X size={14} />
          </button>
        </div>

        <div className="widget-cal-weekstrip">
          <button
            className="widget-cal-weekstrip-nav"
            onClick={() => p.onSelectDay(addDays(strip[0], -1))}
            aria-label={tr("上一周")}
            data-interactive
          >
            <ChevronLeft size={13} />
          </button>
          {strip.map((d, i) => {
            const key = keyOf(d);
            const kind = restKind(d);
            const lun = getLunarInfo(d);
            return (
              <button
                key={key}
                className={`widget-cal-weekstrip-day${key === dayKey ? " selected" : ""}${key === p.todayKey ? " today" : ""}`}
                onClick={() => p.onSelectDay(d)}
                onKeyDown={(e) => {
                  if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
                  e.preventDefault();
                  const step = e.key === "ArrowLeft" ? -1 : 1;
                  const next = strip[i + step] ?? addDays(d, step);
                  /* R10-P3：查询限定在本周条内——文档级 querySelector 在多日历
                     实例（画布上两个日历）时会命中另一实例的首个匹配，焦点串台。 */
                  const stripEl = (e.currentTarget as HTMLElement).closest(".widget-cal-weekstrip");
                  p.onSelectDay(next);
                  requestAnimationFrame(() =>
                    stripEl?.querySelector<HTMLElement>(`[data-wsdate="${keyOf(next)}"]`)?.focus()
                  );
                }}
                data-interactive
                data-wsdate={key}
                aria-label={`${d.getMonth() + 1}${tr("月")}${d.getDate()}${tr("日")} ${tr(WEEKDAY_CN[d.getDay()])}`}
                aria-pressed={key === dayKey}
              >
                <span className="widget-cal-weekstrip-dow">{tr(WEEKDAY_SHORT[d.getDay()])}</span>
                <span className="widget-cal-weekstrip-num">{d.getDate()}</span>
                {kind === "rest" && <i className="mark rest">{tr("休")}</i>}
                {kind === "work" && <i className="mark work">{tr("班")}</i>}
                {o.showLunar && (
                  <span className="widget-cal-weekstrip-lunar">
                    {o.showSolarTerms && lun.term ? lun.term : lun.lunar}
                  </span>
                )}
              </button>
            );
          })}
          <button
            className="widget-cal-weekstrip-nav"
            onClick={() => p.onSelectDay(addDays(strip[6], 1))}
            aria-label={tr("下一周")}
            data-interactive
          >
            <ChevronRight size={13} />
          </button>
        </div>

        {(o.showLunar || (o.showSolarTerms && meta.term) || (o.showHolidays && meta.holiday)) && (
          <div className="widget-cal-detail-meta">
            {o.showLunar && <span className="widget-cal-detail-lunar">{meta.lunar}</span>}
            {o.showSolarTerms && meta.term && <span className="widget-cal-detail-term">{meta.term}</span>}
            {o.showHolidays && meta.holiday && (
              <span className={`widget-cal-detail-holiday ${meta.holiday.mark === "休" ? "kind-rest" : "kind-mem"}`}>
                {meta.holiday.name}
              </span>
            )}
          </div>
        )}

        {allDay.length > 0 && (
          <div className="widget-cal-tl-allday">
            <span className="widget-cal-allday-label">{tr("全天")}</span>
            {allDay.map((row) => {
              const ev = row.ev;
              return (
                <div
                  key={`${row.type}-${row.id}`}
                  className={`widget-cal-allday-chip ${row.type}${row.done ? " done" : ""}${ev && editing?.id === ev.id ? " editing" : ""}`}
                  style={ev?.color ? { ["--ev-c" as string]: ev.color } : undefined}
                  onClick={() => ev && toggleEdit(ev)}
                  onKeyDown={(e) => {
                    if (!ev || (e.key !== "Enter" && e.key !== " ")) return;
                    e.preventDefault();
                    toggleEdit(ev);
                  }}
                  role={ev ? "button" : undefined}
                  tabIndex={ev ? 0 : undefined}
                  aria-label={
                    ev
                      ? `${tr("全天")} · ${row.label}`
                      : row.type === "task"
                        ? `${tr("待办")} · ${row.label}`
                        : undefined
                  }
                  data-interactive={ev ? true : undefined}
                >
                  {row.type === "habit" && <Check size={10} />}
                  {ev && (
                    <button
                      className={`widget-cal-task-check ev${row.done ? " checked" : ""}`}
                      aria-label={row.done ? tr("标记为未完成") : tr("标记为完成")}
                      aria-pressed={!!row.done}
                      title={row.done ? tr("标记为未完成") : tr("标记为完成")}
                      onClick={(e) => {
                        e.stopPropagation();
                        api.toggleDone(refOf(ev));
                      }}
                      data-interactive
                    >
                      <Check size={9} />
                    </button>
                  )}
                  {row.type === "task" && (
                    <button
                      className="widget-cal-task-check"
                      aria-label={tr("完成待办")}
                      title={tr("完成待办")}
                      onClick={(e) => {
                        e.stopPropagation();
                        p.onToggleTask(row.id);
                      }}
                      data-interactive
                    >
                      <Check size={9} />
                    </button>
                  )}
                  <span>{row.label}</span>
                  {row.dueTime && <span className="widget-cal-allday-range">{row.dueTime}</span>}
                  {row.range && <span className="widget-cal-allday-range">{row.range}</span>}
                  {ev && ev.repeat !== "none" && <Repeat size={10} className="widget-cal-tl-ev-repeat" />}
                  {ev && (
                    <button
                      className="widget-cal-tl-ev-del"
                      aria-label={tr("删除事件")}
                      title={tr("删除事件")}
                      onClick={(e) => {
                        e.stopPropagation();
                        api.requestRemove(refOf(ev));
                      }}
                      data-interactive
                    >
                      <X size={10} />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}

        <div className="widget-cal-tl-wrap">
          {timeline.items.length === 0 && (
            <div className="widget-cal-tl-hint">
              {allDay.length > 0 ? tr("当天无定时安排") : tr("暂无安排 · 在下方添加事件")}
            </div>
          )}
          <CalendarTimeline
            layout={timeline}
            hourPx={p.hourPx}
            isToday={isToday}
            now={p.now}
            scrollKey={dayKey}
            editingId={editing?.id ?? null}
            createLocked={p.quick !== null}
            onEdit={toggleEdit}
            onRemove={(ev) => api.requestRemove(refOf(ev))}
            isDone={(ev) => isDoneOn(ev, dayKey)}
            onToggleDone={(ev) => api.toggleDone(refOf(ev))}
            onSetTimes={(ev, time, endTime) => api.setTimes(refOf(ev).key, ev.id, time, endTime)}
            onCreate={(start, end) => {
              p.onEdit(null);
              p.onQuick({ start, end });
            }}
          />
        </div>
      </div>
      {/* DeleteSheet / UndoToast 已上移到 CalendarWidget 壳层（R10-P2-4）：挂在
          本组件的 keyed 容器内会随换天卸载，按 Esc 关详情更会让 5s 撤销入口
          当场消失（撤销永久不可达）。 */}
      <CalendarEventEditor
        key={editing ? `edit-${editing.id}` : `add-${p.quick?.start ?? ""}-${p.quick?.end ?? ""}`}
        editing={editingEv}
        presetTime={editing ? undefined : p.quick?.start}
        presetEndTime={editing ? undefined : p.quick?.end}
        anchorDate={editing?.key ?? dayKey}
        focusNonce={p.addNonce}
        onSave={(draft, scope) => {
          api.save(editing, dayKey, draft, scope);
          p.onEdit(null);
          p.onQuick(null);
        }}
        onCancel={() => {
          p.onEdit(null);
          p.onQuick(null);
        }}
      />
    </div>
  );
}
