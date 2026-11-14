/**
 * 月视图（单月 / 双月共用）：固定 6×7 骨架，格内为日期数字 + 农历/节气/
 * 纪念日 + 角标聚簇；舒适密度下额外渲染事件预览胶囊与跨列多日条。
 * 键盘：方向键 / Home / End / PageUp / PageDown（Shift = 跨年）移动高亮。
 */
import type { KeyboardEvent } from "react";
import { getHoliday, getLunarInfo } from "../../../lib/lunar";
import { useT } from "../../../i18n-lite";
import { isDoneOn, type CalendarEvent } from "../calendar-shared";
import { WEEKDAY_CN, WEEKDAY_SHORT, getISOWeekNumber, weekdayOrder, type WeekStart } from "./constants";
import { layoutRowLanes, monthMatrix, type GridDay, type MultiDaySpan } from "./grid";
import type { ExternalDay } from "./use-calendar-sources";

export type MonthDisplay = {
  weekStart: WeekStart;
  showLunar: boolean;
  showSolarTerms: boolean;
  showHolidays: boolean;
  showRestMarks: boolean;
  showMemorialMarks: boolean;
  showEventDots: boolean;
  showWeekNumber: boolean;
  showCellEvents: boolean;
};

type GridProps = {
  year: number;
  month: number;
  mini: boolean;
  /** 舒适密度才画多日条与事件胶囊（矮卡不挤）。 */
  roomy: boolean;
  dir: number;
  display: MonthDisplay;
  selected: string | null;
  todayKey: string;
  spans: MultiDaySpan[];
  ownOn: (d: Date) => CalendarEvent[];
  extOn: (d: Date) => ExternalDay;
  onOpen: (key: string) => void;
  onMoveFocus: (target: Date) => void;
};

/** 星期表头（周末列弱强调）。 */
export function WeekdayHeader({
  weekStart,
  withNum,
  mini
}: {
  weekStart: WeekStart;
  withNum: boolean;
  mini?: boolean;
}) {
  const tr = useT();
  return (
    <div className={`widget-cal-week${withNum ? " with-week-num" : ""}${mini ? " mini" : ""}`} aria-hidden="true">
      {withNum && <span className="widget-cal-week-num-head">{tr("周")}</span>}
      {weekdayOrder(weekStart).map((dow) => (
        <span key={dow} className={dow === 0 || dow === 6 ? "weekend" : ""}>
          {tr(WEEKDAY_SHORT[dow])}
        </span>
      ))}
    </div>
  );
}

function keyTarget(e: KeyboardEvent, date: Date): Date | null {
  const y = date.getFullYear();
  const m = date.getMonth();
  const d = date.getDate();
  const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[e.key];
  if (step) return new Date(y, m, d + step);
  if (e.key === "Home") return new Date(y, m, 1);
  if (e.key === "End") return new Date(y, m + 1, 0);
  if (e.key === "PageUp" || e.key === "PageDown") {
    const dm = (e.key === "PageUp" ? -1 : 1) * (e.shiftKey ? 12 : 1);
    const last = new Date(y, m + dm + 1, 0).getDate();
    return new Date(y, m + dm, Math.min(d, last));
  }
  return null;
}

export function MonthGrid(p: GridProps) {
  const tr = useT();
  const { display: o, mini } = p;
  const withNum = o.showWeekNumber && !mini;
  const rows = monthMatrix(p.year, p.month, o.weekStart);
  const chipsOn = o.showCellEvents && !mini && p.roomy;

  const renderCell = (cell: GridDay) => {
    const { date, key, inMonth } = cell;
    const own = p.ownOn(date);
    const ext = p.extOn(date);
    const lunar = getLunarInfo(date);
    const holiday = getHoliday(date);
    const timedCount = own.length + ext.courses.length + ext.subs.length;
    const total = timedCount + ext.deadlines.length + ext.tasks.length;
    const isMemorial = o.showMemorialMarks && holiday != null && holiday.mark !== "休";
    const isRest = o.showHolidays && o.showRestMarks && holiday?.mark === "休";
    const dow = date.getDay();
    const chips = chipsOn ? own.filter((ev) => ev.time).slice(0, 2) : [];
    const more = chipsOn ? timedCount - chips.length : 0;
    const sub = isMemorial ? holiday!.name : o.showSolarTerms && lunar.term ? lunar.term : lunar.lunar;
    const aria = [
      `${date.getFullYear()}${tr("年")}${date.getMonth() + 1}${tr("月")}${date.getDate()}${tr("日")}`,
      tr(WEEKDAY_CN[dow]),
      holiday?.name,
      total > 0 ? tr("{n} 条安排", { n: total }) : null
    ].filter(Boolean);
    const cls = [
      "widget-cal-cell",
      inMonth ? "" : "adjacent",
      key === p.todayKey ? "today" : "",
      p.selected === key ? "selected" : "",
      holiday ? "has-holiday" : "",
      isRest ? "is-rest" : "",
      dow === 0 || dow === 6 ? "weekend" : ""
    ];
    return (
      <button
        key={key}
        className={cls.filter(Boolean).join(" ")}
        onClick={() => p.onOpen(key)}
        onKeyDown={(e) => {
          const target = keyTarget(e, date);
          if (!target) return;
          e.preventDefault();
          p.onMoveFocus(target);
        }}
        data-interactive
        data-cdate={key}
        aria-label={aria.join(" ")}
        aria-current={key === p.todayKey ? "date" : undefined}
        tabIndex={inMonth ? 0 : -1}
      >
        <span className="widget-cal-day">{date.getDate()}</span>
        {(o.showLunar || isMemorial) && !mini && <span className="widget-cal-lunar">{sub}</span>}
        {(isRest || (o.showEventDots && (total > 0 || ext.habits.length > 0))) && (
          <span className="widget-cal-markers" aria-hidden="true">
            {isRest && <span className="widget-cal-rest-dot" />}
            {o.showEventDots && (
              <span className="widget-cal-dots">
                {timedCount > 0 && <span className="d ev" />}
                {/* 待办与 DDL 同属「截止类」，共用琥珀点。 */}
                {(ext.deadlines.length > 0 || ext.tasks.length > 0) && <span className="d ddl" />}
                {ext.habits.length > 0 && <span className="d habit" />}
              </span>
            )}
          </span>
        )}
        {(chips.length > 0 || more > 0) && (
          <span className="widget-cal-cell-events">
            {chips.map((ev) => (
              <span
                key={ev.id}
                className={`widget-cal-chip${isDoneOn(ev, key) ? " done" : ""}`}
                style={ev.color ? { ["--ev-c" as string]: ev.color } : undefined}
              >
                {ev.text}
              </span>
            ))}
            {more > 0 && <span className="widget-cal-chip more">+{more}</span>}
          </span>
        )}
      </button>
    );
  };

  return (
    <div
      className={`widget-cal-grid${withNum ? " with-week-num" : ""}${mini ? " mini" : ""}`}
      style={{ ["--cal-dir" as string]: p.dir }}
    >
      {rows.map((row, ri) => {
        const lanes =
          p.roomy && !mini
            ? layoutRowLanes(
                row.map((c) => c.key),
                p.spans
              )
            : [];
        return (
          <div
            className={`widget-cal-row${lanes.length ? " has-lanes" : ""}`}
            key={ri}
            /* R10-P2-5：--lane-n 必须挂在行元素上——自定义属性只沿 DOM 向下
               继承、不跨兄弟；此前挂在 .widget-cal-lanes 上而消费方
               .widget-cal-cell-events 在同级子树里，var() 永远取回退值 0，
               cozy 密度下多日条与事件胶囊重叠。上限 2：行高（56–77px）只容
               得下两条泳道，更多时按 2 计以避免把胶囊推出固定六行网格。 */
            style={lanes.length ? { ["--lane-n" as string]: Math.min(lanes.length, 2) } : undefined}
          >
            {withNum && <span className="widget-cal-week-num">{getISOWeekNumber(row[0].date)}</span>}
            {row.map(renderCell)}
            {lanes.length > 0 && (
              <div className="widget-cal-lanes">
                {lanes.map((l) => (
                  <button
                    key={`${l.item.id}-${l.dayKey}`}
                    className={`widget-cal-md ${l.item.kind}${l.first ? " first" : ""}`}
                    style={{
                      gridColumn: `${l.col + 1} / span ${l.span}`,
                      gridRow: l.lane + 1,
                      ...(l.item.color ? { ["--ev-c" as string]: l.item.color } : {})
                    }}
                    title={l.item.title}
                    onClick={(e) => {
                      e.stopPropagation();
                      p.onOpen(l.dayKey);
                    }}
                    tabIndex={-1}
                    data-interactive
                  >
                    <span className="widget-cal-md-text">{l.item.title}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
