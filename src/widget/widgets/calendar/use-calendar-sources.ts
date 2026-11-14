/**
 * 日历的只读数据源聚合：ICS 订阅（拉取 + 30 分钟自动刷新）、课程表同步
 * （派生读取、按天惰性缓存）、DDL、带截止的待办、习惯打卡、节假日版本。
 * 视图层只通过 day(date) 拿到某天的全部外部安排，不关心来源细节。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useAppStore } from "../../../store/app-store";
import { useHabitsStore } from "../../../store/habits-store";
import { loadWidgetConfig, CHANGE_EVENT } from "../../widget-config";
import { useWidgetStore, loadInstances } from "../../widget-store";
import { parseTimeList, sanitizeTimetableData, type TimetableData } from "../../timetable";
import { sessionsOnDate, type SyncedCourseEvent } from "../../timetable-extras";
import { ensureHolidayData, subscribeRemoteHolidays } from "../../../lib/holiday-update";
import { fetchIcsEvents, type IcsEvent } from "../../../lib/ics";
import { ICS_AUTO_REFRESH_MS, hhmmOf } from "./constants";
import { keyOf } from "./grid";

export type DeadlineItem = { id: string; title: string; completed: boolean };
type DueTaskItem = { id: string; title: string; time: string };
export type IcsState = "idle" | "loading" | "stale" | "error";

export type ExternalDay = {
  courses: SyncedCourseEvent[];
  subs: IcsEvent[];
  deadlines: DeadlineItem[];
  tasks: DueTaskItem[];
  habits: string[];
};

const EMPTY: never[] = [];

/** 按本地日分组。 */
function groupByDay<T, R>(list: T[], at: (x: T) => string | null, map: (x: T) => R): Record<string, R[]> {
  const out: Record<string, R[]> = {};
  for (const x of list) {
    const key = at(x);
    if (key) (out[key] ||= []).push(map(x));
  }
  return out;
}

const dayOfIso = (iso: string | undefined | null) => {
  if (!iso) return null;
  const dt = new Date(iso);
  return Number.isNaN(dt.getTime()) ? null : keyOf(dt);
};

export function useCalendarSources(opts: {
  icsEnabled: boolean;
  icsUrl: string;
  showTimetableCourses: boolean;
  yearLo: number;
  yearHi: number;
}) {
  const { icsEnabled, icsUrl, showTimetableCourses, yearLo, yearHi } = opts;

  /* ---- 节假日在线更新：版本号作为农历/节假日派生的失效信号 ---- */
  const [holVersion, setHolVersion] = useState(0);
  useEffect(() => {
    void ensureHolidayData();
    return subscribeRemoteHolidays(() => setHolVersion((v) => v + 1));
  }, []);

  /* ---- ICS 订阅 ---- */
  const [icsEvents, setIcsEvents] = useState<IcsEvent[]>([]);
  const [icsState, setIcsState] = useState<IcsState>("idle");
  const [icsStamp, setIcsStamp] = useState(0);
  const active = icsEnabled && !!icsUrl;
  useEffect(() => {
    if (!active) {
      setIcsEvents([]);
      setIcsState("idle");
      return;
    }
    let disposed = false;
    setIcsState("loading");
    fetchIcsEvents(icsUrl, new Date(yearLo, 0, 1), new Date(yearHi, 11, 31))
      .then((list) => {
        if (disposed) return;
        setIcsEvents(list);
        setIcsState("idle");
      })
      .catch(() => {
        if (disposed) return;
        // 拉取失败保留上次数据（stale），从未成功则 error。
        setIcsEvents((cur) => {
          setIcsState(cur.length > 0 ? "stale" : "error");
          return cur;
        });
      });
    return () => {
      disposed = true;
    };
  }, [active, icsUrl, icsStamp, yearLo, yearHi]);
  useEffect(() => {
    if (!active) return;
    const id = window.setInterval(() => {
      if (!document.hidden) setIcsStamp((v) => v + 1);
    }, ICS_AUTO_REFRESH_MS);
    return () => window.clearInterval(id);
  }, [active]);
  /* R10-P3：refreshIcs 曾被返回对象 memo 的依赖引用——不加 useCallback 会让
     该 memo 每次渲染都失效。 */
  const refreshIcs = useCallback(() => setIcsStamp((v) => v + 1), []);
  const icsByDay = useMemo(
    () =>
      groupByDay(
        icsEvents,
        (e) => e.date,
        (e) => e
      ),
    [icsEvents]
  );

  /* ---- 课程表同步：所有视图里 calendarSync=true 的课表实例 ---- */
  const views = useWidgetStore((s) => s.views);
  const timetableIds = useWidgetStore(
    useShallow((s) => s.instances.filter((i) => i.type === "timetable").map((i) => i.id))
  );
  const [cfgVersion, setCfgVersion] = useState(0);
  useEffect(() => {
    const bump = () => setCfgVersion((v) => v + 1);
    window.addEventListener(CHANGE_EVENT, bump);
    return () => window.removeEventListener(CHANGE_EVENT, bump);
  }, []);

  const syncSources = useMemo(() => {
    const ids = new Set<string>(timetableIds);
    for (const v of views) for (const inst of loadInstances(v.id)) if (inst.type === "timetable") ids.add(inst.id);
    const out: { data: TimetableData; starts: string[]; ends: string[] }[] = [];
    for (const id of ids) {
      const cfg = loadWidgetConfig(id);
      if (!showTimetableCourses || cfg.calendarSync !== true) continue;
      const data = sanitizeTimetableData(cfg.data);
      if (data) out.push({ data, starts: parseTimeList(cfg.sectionTimes), ends: parseTimeList(cfg.sectionTimesEnd) });
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- cfgVersion / showTimetableCourses 是课表与显示开关的失效信号
  }, [views, timetableIds, cfgVersion, showTimetableCourses]);

  /** 课程按天惰性展开（任何视图请求哪天算哪天，同一 sources 下缓存复用）。 */
  const coursesOn = useMemo(() => {
    const cache = new Map<string, SyncedCourseEvent[]>();
    return (date: Date): SyncedCourseEvent[] => {
      if (syncSources.length === 0) return EMPTY;
      const key = keyOf(date);
      let hit = cache.get(key);
      if (!hit) {
        hit = syncSources.flatMap((src) => sessionsOnDate(src.data, date, src.starts, src.ends));
        hit.sort((a, b) => a.start.localeCompare(b.start));
        cache.set(key, hit);
      }
      return hit;
    };
  }, [syncSources]);

  /* ---- DDL / 待办 / 习惯 ---- */
  const deadlines = useAppStore((s) => s.deadlines);
  const tasks = useAppStore((s) => s.tasks);
  const toggleTask = useAppStore((s) => s.toggleTask);
  const habits = useHabitsStore((s) => s.habits);

  const deadlinesByDay = useMemo(
    () =>
      groupByDay(
        deadlines,
        (d) => dayOfIso(d.dueAt),
        (d): DeadlineItem => ({ id: d.id, title: d.title, completed: d.completed })
      ),
    [deadlines]
  );
  /* 带截止时间的待办：只收未完成项（与今日概览同口径），按截止时刻排序。 */
  const tasksByDay = useMemo(() => {
    const map = groupByDay(
      tasks.filter((t) => !t.completed && t.dueAt),
      (t) => dayOfIso(t.dueAt),
      (t): DueTaskItem => ({ id: t.id, title: t.title, time: hhmmOf(new Date(t.dueAt!)) })
    );
    for (const list of Object.values(map)) list.sort((a, b) => a.time.localeCompare(b.time));
    return map;
  }, [tasks]);
  const habitsByDay = useMemo(() => {
    const map: Record<string, string[]> = {};
    for (const h of habits) for (const [key, done] of Object.entries(h.done)) if (done) (map[key] ||= []).push(h.name);
    return map;
  }, [habits]);

  const day = useMemo(
    () =>
      (date: Date): ExternalDay => {
        const key = keyOf(date);
        return {
          courses: coursesOn(date),
          subs: icsByDay[key] ?? EMPTY,
          deadlines: deadlinesByDay[key] ?? EMPTY,
          tasks: tasksByDay[key] ?? EMPTY,
          habits: habitsByDay[key] ?? EMPTY
        };
      },
    [coursesOn, icsByDay, deadlinesByDay, tasksByDay, habitsByDay]
  );

  /* R10-P3：返回值整体 memo——字面量对象每次渲染换引用，会让消费方
     （CalendarSearch 结果 memo 等）在父组件任意重渲染（30s 时钟节拍、配置
     变更、其它 store 更新）时全量重扫事件源。 */
  return useMemo(
    () => ({
      day,
      holVersion,
      icsEvents,
      icsByDay,
      icsState,
      refreshIcs,
      coursesOn,
      deadlines,
      tasks,
      toggleTask
    }),
    [day, holVersion, icsEvents, icsByDay, icsState, refreshIcs, coursesOn, deadlines, tasks, toggleTask]
  );
}

export type CalendarSources = ReturnType<typeof useCalendarSources>;
