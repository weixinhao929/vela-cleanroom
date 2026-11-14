/**
 * 自有事件的状态、持久化与全部写操作：系列/例外删除语义、撤销快照、
 * 时间线拖拽落盘、编辑保存（含重复事件「仅此日」分裂）、ICS 导入导出。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import {
  applyCalendarAppend,
  CALENDAR_EXTERNAL_WRITE_EVENT,
  calendarEventsKey as eventsKey,
  collapseIcsAllDaySpans,
  createCalendarEventIndex,
  icsDateYearSpan,
  icsToEventDraft,
  loadCalendarEvents,
  mergeImportedEvents,
  normalizeCalendarEvent,
  parseCalendarKey as parseKey,
  rolloverUnfinished,
  splitIcsByRecurrence,
  splitRepeatOnce,
  toggleEventDone,
  type CalendarAppendPayload,
  type CalendarEvent,
  type EventMap
} from "../calendar-shared";
import { buildCalendarIcs, parseIcs } from "../../../lib/ics";
import { scheduleMirrorSync } from "../../../lib/local-backup";
import { SYNC_EVENTS } from "../../../lib/sync/events";
import { currentWindowLabel, isTauri } from "../../../lib/tauri";
import { useSafeTimeout } from "../../../lib/use-safe-timeout";
import { UNDO_MS, addDays } from "./constants";
import { keyOf } from "./grid";

/** 事件引用：key = 锚点日（存储位置），dayKey = 操作发生时的查看日。 */
export type EventRef = { key: string; id: string; dayKey: string };
export type DeleteMenu = EventRef & { repeating: boolean };
type UndoState = { key: string; prev: CalendarEvent; kind: "whole" | "once"; dayKey?: string };
export type ImportNotice = { added: number; skipped: number };

const replaceIn = (map: EventMap, key: string, id: string, fn: (e: CalendarEvent) => CalendarEvent): EventMap => ({
  ...map,
  [key]: (map[key] ?? []).map((e) => (e.id === id ? fn(e) : e))
});

export function useCalendarEvents(
  instanceId: string,
  opts: { autoRollover: boolean; todayKey: string; holVersion: number }
) {
  const safeTimeout = useSafeTimeout();
  const [events, setEvents] = useState<EventMap>(() => loadCalendarEvents(instanceId));
  const [deleteMenu, setDeleteMenu] = useState<DeleteMenu | null>(null);
  const [undo, setUndo] = useState<UndoState | null>(null);
  const [importNotice, setImportNotice] = useState<ImportNotice | null>(null);
  /* 最新 events 的同步快照：importIcs 等异步流程在 await 之后不能再信任
     闭包里的 events（可能已过时），以 ref 为基合并。 */
  const eventsRef = useRef(events);
  eventsRef.current = events;

  /* P3：撤销定时器必须「先清旧再登记新」——UNDO_MS（5s）内连删两条时，
     旧实现只登记不取消，第一条的定时器到点就把第二条的撤销条提前清掉
     （第二条的撤销窗口被压到不足 1s，该次删除变成不可逆）。用 ref 保存
     当前 timer id，undo 变化 / 卸载时清掉旧的；useSafeTimeout 的卸载兜底
     仍保留（ref 清理与 hook 登记表双保险）。 */
  const undoTimerRef = useRef<number | null>(null);
  useEffect(() => {
    if (undoTimerRef.current !== null) {
      window.clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
    if (undo) undoTimerRef.current = safeTimeout(() => setUndo(null), UNDO_MS);
    return () => {
      if (undoTimerRef.current !== null) {
        window.clearTimeout(undoTimerRef.current);
        undoTimerRef.current = null;
      }
    };
  }, [undo, safeTimeout]);
  useEffect(() => {
    if (importNotice) safeTimeout(() => setImportNotice(null), 3000);
  }, [importNotice, safeTimeout]);

  /* 持久化 + 本地镜像 + 广播（提醒调度器 / 概览订阅）。 */
  useEffect(() => {
    try {
      localStorage.setItem(eventsKey(instanceId), JSON.stringify(events));
    } catch {
      // best-effort：配额满等异常不阻断交互
    }
    scheduleMirrorSync();
    window.dispatchEvent(new Event("focus-desk:calendar-changed"));
  }, [events, instanceId]);

  /* 外部写入（日程摄取 appendCalendarEvents）后重读。 */
  useEffect(() => {
    const onExternal = (e: Event) => {
      if ((e as CustomEvent<string>).detail === instanceId) setEvents(loadCalendarEvents(instanceId));
    };
    window.addEventListener(CALENDAR_EXTERNAL_WRITE_EVENT, onExternal);
    return () => window.removeEventListener(CALENDAR_EXTERNAL_WRITE_EVENT, onExternal);
  }, [instanceId]);

  /* P1-09：跨窗追加（外部日程摄取的 `sync:calendar-append`）。
     上面那条 window 事件只到得了「写盘的那个窗口」——摄取宿主只在 primary
     挂载，日历卡在其它屏的 widget 窗时收不到，内存停在旧表，用户下一次编辑
     整表回写就把摄取结果覆盖掉。这里按 id 把新增草稿**合并**进内存（不整表
     替换、不直接写 localStorage：上方持久化 effect 会写回同一份数据）。
     - `payload.instanceId` 不匹配 → 别家实例的追加，忽略；
     - `origin === 本窗 label` → 本窗写入，已由上面的 window 事件重读过；
     - 用 eventsRef 取最新内存态（监听回调闭包会过期）。
     浏览器模式不注册（无接收方，且 jsdom 下 listen 会抛）。 */
  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void import("@tauri-apps/api/event")
      .then(({ listen }) =>
        listen<CalendarAppendPayload>(SYNC_EVENTS.calendarAppend, (e) => {
          if (disposed) return;
          const payload = e.payload;
          if (!payload || payload.instanceId !== instanceId) return;
          if (payload.origin !== null && payload.origin === currentWindowLabel()) return;
          const base = eventsRef.current;
          const merged = applyCalendarAppend(base, instanceId, payload);
          if (merged.added === 0) return;
          /* 以 ref 为基算出结果，但落 state 时再按实际 p 重算一次——两者之间
             可能已插入了本窗编辑（重放/并发），拿旧基的整表写回会吞掉它。 */
          setEvents((p) => (p === base ? merged.events : applyCalendarAppend(p, instanceId, payload).events));
        })
      )
      .then((un) => {
        if (disposed) un();
        else unlisten = un;
      })
      .catch((err: unknown) => {
        // 注册失败只损失「副屏即时刷新」，本窗读写与下一次挂载自愈。
        console.warn("[calendar] sync:calendar-append listen failed", err);
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [instanceId]);

  /* 未完成自动顺延：开启时每到新的一天（todayKey 变化）把近 30 天未完成的
     全天待办滚到今天；无变化时 rolloverUnfinished 返回原引用，不触发写盘。 */
  useEffect(() => {
    if (opts.autoRollover) setEvents((p) => rolloverUnfinished(p, opts.todayKey));
  }, [opts.autoRollover, opts.todayKey]);

  /** 重复展开索引：任意日期 → 当天发生的自有事件。
   *  holVersion 是节假日远端数据的失效信号（R10-P3）：workday 规则的
   *  isWorkday 读远程调休缓存，冷缓存首启时索引先按周一至五建好，数据到位
   *  后不重建就会一直显示错调休——把它并进依赖，数据到达即重建。 */
  // eslint-disable-next-line react-hooks/exhaustive-deps -- holVersion 是节假日远端数据的失效信号，数据到位必须重建 workday 展开索引
  const onDay = useMemo(() => createCalendarEventIndex(events), [events, opts.holVersion]);
  /** 事件 id → 锚点日（时间线/置顶区点开展开实例时回溯存储位置）。 */
  const anchorOf = useMemo(() => {
    const m = new Map<string, string>();
    for (const [key, list] of Object.entries(events)) for (const ev of list) m.set(ev.id, key);
    return m;
  }, [events]);

  const find = (key: string, id: string) => (events[key] ?? []).find((e) => e.id === id) ?? null;

  const removeWhole = (key: string, id: string) => {
    const prev = find(key, id);
    if (prev) setUndo({ key, prev, kind: "whole" });
    setEvents((p) => {
      const list = (p[key] ?? []).filter((e) => e.id !== id);
      const next = { ...p };
      if (list.length) next[key] = list;
      else delete next[key];
      return next;
    });
    setDeleteMenu(null);
  };

  const removeOnce = ({ key, id, dayKey }: EventRef) => {
    const prev = find(key, id);
    if (!prev) return;
    setUndo({ key, prev, kind: "once", dayKey });
    setEvents((p) => replaceIn(p, key, id, (e) => ({ ...e, excepted: [...new Set([...e.excepted, dayKey])] })));
    setDeleteMenu(null);
  };

  /** 「此日及以后」：系列截断到查看日前一天；查看日即锚点时等价删整个系列。 */
  const removeFrom = ({ key, id, dayKey }: EventRef) => {
    const prev = find(key, id);
    const anchor = parseKey(key);
    const day = parseKey(dayKey);
    if (!prev) return;
    if (!anchor || !day || anchor >= day) return removeWhole(key, id);
    setUndo({ key, prev, kind: "whole" });
    setEvents((p) => replaceIn(p, key, id, (e) => ({ ...e, repeatUntil: keyOf(addDays(day, -1)) })));
    setDeleteMenu(null);
  };

  const undoLast = () => {
    const u = undo;
    if (!u) return;
    setEvents((p) => {
      const list = p[u.key] ?? [];
      if (u.kind === "once" && u.dayKey) {
        return replaceIn(p, u.key, u.prev.id, (e) => ({ ...e, excepted: e.excepted.filter((d) => d !== u.dayKey) }));
      }
      return list.some((e) => e.id === u.prev.id)
        ? replaceIn(p, u.key, u.prev.id, () => u.prev)
        : { ...p, [u.key]: [...list, u.prev] };
    });
    setUndo(null);
  };

  const requestRemove = (ref: EventRef) => {
    const ev = find(ref.key, ref.id);
    setDeleteMenu({ ...ref, repeating: !!ev && ev.repeat !== "none" });
  };

  const setTimes = (key: string, id: string, time: string, endTime: string) =>
    setEvents((p) => replaceIn(p, key, id, (e) => ({ ...e, time, endTime })));

  /** 勾选 / 取消某次发生的完成（ref.dayKey = 发生日）。 */
  const toggleDone = ({ key, id, dayKey }: EventRef) => setEvents((p) => toggleEventDone(p, key, id, dayKey));

  /** 保存编辑器草稿：editing 为空即新增到 dayKey；重复事件 + once 走系列分裂。 */
  const save = (editing: EventRef | null, dayKey: string, draft: CalendarEvent, scope: "series" | "once") => {
    if (editing && scope === "once") {
      const target = find(editing.key, editing.id);
      if (target && target.repeat !== "none") {
        setEvents((p) => splitRepeatOnce(p, editing.key, editing.id, editing.dayKey, draft));
        return;
      }
    }
    const key = editing?.key ?? dayKey;
    setEvents((p) => {
      const list = p[key] ?? [];
      /* R10-P1-3：编辑目标已不存在（编辑期间被删除/外部整包替换）时，旧实现
         `list.map` 匹配不到 id，草稿被静默丢弃。回退为追加——用户的修改
         落成一条新事件，而不是无声消失（壳层同时会把 editing 清掉关闭
         编辑器，双保险）。 */
      const hit = editing ? list.some((e) => e.id === editing.id) : false;
      return { ...p, [key]: editing && hit ? list.map((e) => (e.id === editing.id ? draft : e)) : [...list, draft] };
    });
  };

  const importIcs = async (file: File, yearLo: number, yearHi: number) => {
    try {
      const text = await file.text();
      /* F4-05：展开窗口此前固定为「浏览年 ±1」，文件里窗口外的一次性事件被
         parseIcs 静默丢弃（提示只报 added/重复数，不披露丢弃）。现在按 RRULE
         把文件拆成两段各用各的窗口：
         - 重复事件：仍按可见年窗口展开（逐周期配额+每实例 400 天铺开上限，
           盲目扩窗会让长系列爆量）；
         - 一次性事件：窗口取「可见年 ∪ 文件自身日期年份区间」——每条一次性
           事件最多铺开 400 天，扩窗无成本，历史归档与远期日程都能进来。 */
      const narrowStart = new Date(yearLo - 1, 0, 1);
      const narrowEnd = new Date(yearHi + 1, 11, 31);
      const { oneOff, recurring } = splitIcsByRecurrence(text);
      const span = icsDateYearSpan(oneOff);
      const oneOffStart = new Date(Math.min(yearLo, span?.min ?? yearLo) - 1, 0, 1);
      const oneOffEnd = new Date(Math.max(yearHi, span?.max ?? yearHi) + 1, 11, 31);
      const parsed = [...parseIcs(recurring, narrowStart, narrowEnd), ...parseIcs(oneOff, oneOffStart, oneOffEnd)];
      if (parsed.length === 0) return setImportNotice({ added: 0, skipped: -1 });
      /* 多日全天折叠为单条 endDate 事件（订阅渲染仍按天铺开）；草稿再过一遍
         normalizeCalendarEvent（R10-P3：icsToEventDraft 不产 doneOn/countdown、
         repeatEvery 不钳上界——与「读入即迁移」契约割裂，统一在入口归一）。 */
      const drafts = collapseIcsAllDaySpans(parsed)
        .map((ie) => {
          const ev = normalizeCalendarEvent(icsToEventDraft(ie));
          return ev ? { date: ie.date, event: ev } : null;
        })
        .filter((d): d is { date: string; event: CalendarEvent } => d !== null);
      /* 以最新 state（ref）为基合并：读取文件是异步的，闭包里的 events 可能
         已过时；计数与基同一来源，避免提示条数与实际写入不符（R10-P3）。 */
      const base = eventsRef.current;
      const merged = mergeImportedEvents(base, drafts);
      setEvents((p) => (p === base ? merged.events : mergeImportedEvents(p, drafts).events));
      setImportNotice({ added: merged.added, skipped: merged.skipped });
    } catch {
      setImportNotice({ added: 0, skipped: -1 });
    }
  };

  const exportIcs = (stamp: string) => {
    if (Object.keys(events).length === 0) return;
    const url = URL.createObjectURL(new Blob([buildCalendarIcs(events)], { type: "text/calendar;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `focusdesk-calendar-${stamp}.ics`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    // FW1-09：revoke 延迟到下载启动之后（同步 revoke 在 WebView2 下会截断/空文件）。
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return {
    events,
    onDay,
    anchorOf,
    find,
    deleteMenu,
    setDeleteMenu,
    requestRemove,
    removeWhole,
    removeOnce,
    removeFrom,
    undo,
    undoLast,
    setTimes,
    toggleDone,
    save,
    importIcs,
    exportIcs,
    importNotice
  };
}

export type CalendarEventsApi = ReturnType<typeof useCalendarEvents>;
