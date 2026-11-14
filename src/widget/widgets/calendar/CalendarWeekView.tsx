/**
 * 周视图：7 行议程列表（左侧日期徽章 + 右侧当天安排胶囊），三档密度
 * 按卡片高度自适应；任一行 / 胶囊 / +N 点进该日详情。
 */
import type { MouseEvent } from "react";
import { Check, Repeat } from "lucide-react";
import { getHoliday, getLunarInfo } from "../../../lib/lunar";
import { useT } from "../../../i18n-lite";
import { isDoneOn, type CalendarEvent } from "../calendar-shared";
import { WEEKDAY_SHORT } from "./constants";
import { keyOf } from "./grid";
import type { MonthDisplay } from "./CalendarMonthView";
import type { ExternalDay } from "./use-calendar-sources";

type WeekDensity = "dense" | "comfy" | "spacious";

const take = <T,>(list: T[], n: number) => [list.slice(0, n), Math.max(0, list.length - n)] as const;

export function CalendarWeekView({
  days,
  density,
  dir,
  display: o,
  selected,
  todayKey,
  ownOn,
  extOn,
  onOpen
}: {
  days: Date[];
  density: WeekDensity;
  dir: number;
  display: MonthDisplay;
  selected: string | null;
  todayKey: string;
  ownOn: (d: Date) => CalendarEvent[];
  extOn: (d: Date) => ExternalDay;
  onOpen: (key: string) => void;
}) {
  const tr = useT();
  return (
    <div className={`widget-week-list den-${density}`} style={{ ["--cal-dir" as string]: dir }}>
      {days.map((date) => {
        const key = keyOf(date);
        const own = ownOn(date);
        const ext = extOn(date);
        const holiday = getHoliday(date);
        const lunar = getLunarInfo(date);
        const [ownShown, ownMore] = take(own, 3);
        const [courseShown, courseMore] = take(ext.courses, 2);
        const [subShown, subMore] = take(ext.subs, 2);
        const [taskShown, taskMore] = take(ext.tasks, 2);
        const [ddlShown, ddlMore] = take(ext.deadlines, 2);
        const more = ownMore + courseMore + subMore + taskMore + ddlMore;
        const empty =
          own.length + ext.courses.length + ext.subs.length + ext.deadlines.length + ext.tasks.length === 0 &&
          ext.habits.length === 0;
        const open = (e: MouseEvent) => {
          e.stopPropagation();
          onOpen(key);
        };
        const dow = date.getDay();
        const cls = [
          "widget-week-row",
          key === todayKey ? "today" : "",
          selected === key ? "selected" : "",
          dow === 0 || dow === 6 ? "weekend" : ""
        ];
        return (
          <div
            key={key}
            className={cls.filter(Boolean).join(" ")}
            onClick={() => onOpen(key)}
            onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && onOpen(key)}
            role="button"
            tabIndex={0}
            data-interactive
          >
            <div className="widget-week-day">
              <span className="widget-week-dow">{tr(WEEKDAY_SHORT[dow])}</span>
              <span className="widget-week-num">{date.getDate()}</span>
              {o.showLunar && density !== "dense" && (
                <span className="widget-week-lunar">{o.showSolarTerms && lunar.term ? lunar.term : lunar.lunar}</span>
              )}
              {o.showHolidays && o.showRestMarks && holiday?.mark === "休" && (
                <span className="widget-cal-rest-dot" aria-hidden="true" />
              )}
            </div>
            <div className="widget-week-body">
              {empty && <span className="widget-week-empty">{tr("无安排")}</span>}
              {ownShown.map((ev) => (
                <div
                  key={ev.id}
                  className={`widget-week-ev${ev.time ? "" : " allday"}${isDoneOn(ev, key) ? " done" : ""}`}
                  style={ev.color ? { ["--ev-c" as string]: ev.color } : undefined}
                  onClick={open}
                  title={`${ev.time ? `${ev.time} ` : ""}${ev.text}`}
                  data-interactive
                >
                  {ev.time && (
                    <span className="widget-week-ev-time">
                      {ev.time}
                      {ev.endTime ? `–${ev.endTime}` : ""}
                    </span>
                  )}
                  <span className="widget-week-ev-text">{ev.text}</span>
                  {ev.repeat !== "none" && <Repeat size={10} className="widget-week-ev-repeat" />}
                </div>
              ))}
              {courseShown.map((c) => (
                <div
                  key={c.id}
                  className="widget-week-ev course"
                  style={c.color ? { ["--ev-c" as string]: c.color } : undefined}
                  onClick={open}
                  data-interactive
                >
                  <span className="widget-week-ev-time">{c.start}</span>
                  <span className="widget-week-ev-text">
                    {c.name}
                    {c.location ? ` · ${c.location}` : ""}
                  </span>
                </div>
              ))}
              {subShown.map((s) => (
                <div key={s.uid} className="widget-week-ev sub" onClick={open} data-interactive>
                  {s.time && <span className="widget-week-ev-time">{s.time}</span>}
                  <span className="widget-week-ev-text">{s.title}</span>
                </div>
              ))}
              {taskShown.map((t) => (
                <div
                  key={t.id}
                  className="widget-week-ev task"
                  onClick={open}
                  title={`${tr("待办")} · ${t.title}`}
                  data-interactive
                >
                  <span className="widget-week-ev-time">{t.time}</span>
                  <span className="widget-week-ev-text">{t.title}</span>
                </div>
              ))}
              {ddlShown.map((d) => (
                <div key={d.id} className={`widget-week-ev ddl${d.completed ? " done" : ""}`}>
                  <span className="widget-week-ev-text">{d.title}</span>
                </div>
              ))}
              {ext.habits.length > 0 && (
                <div className="widget-week-ev habit">
                  <Check size={10} className="widget-week-ev-repeat" />
                  <span className="widget-week-ev-text">
                    {tr("打卡")} {ext.habits.length}
                  </span>
                </div>
              )}
              {more > 0 && (
                <button className="widget-week-ev more" onClick={open} data-interactive>
                  +{more}
                </button>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
