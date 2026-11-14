/**
 * 卡片内搜索浮层：覆盖自有事件 / ICS 订阅 / DDL / 带截止待办 / 课程
 * （以周游标为中心 ±SEARCH_RANGE_DAYS）。combobox + listbox 语义，方向键
 * 循环高亮、Enter 跳转、Esc / 外部点击关闭并把焦点还给触发器。
 */
import { useEffect, useId, useMemo, useRef, useState, type RefObject } from "react";
import { Search } from "lucide-react";
import { useT } from "../../../i18n-lite";
import { EVENT_COLORS, isDoneOn, parseCalendarKey as parseKey, type EventMap } from "../calendar-shared";
import { SEARCH_RANGE_DAYS, WEEKDAY_CN, addDays, hhmmOf, repeatLabel } from "./constants";
import { keyOf } from "./grid";
import type { CalendarSources } from "./use-calendar-sources";

type Result = { uid: string; dateKey: string; time: string; title: string; meta: string };

const hit = (q: string, ...fields: (string | undefined)[]) => fields.some((f) => (f ?? "").toLowerCase().includes(q));

export function CalendarSearch({
  open,
  events,
  sources,
  center,
  triggerRef,
  onPick,
  onClose
}: {
  /** false = 退场动画中（父层延迟卸载，与 CalendarPicker 同款，R10-P3）。 */
  open: boolean;
  events: EventMap;
  sources: CalendarSources;
  /** 课程搜索窗口中心（周游标）。 */
  center: Date;
  triggerRef: RefObject<HTMLButtonElement | null>;
  onPick: (dateKey: string) => void;
  onClose: () => void;
}) {
  const tr = useT();
  const [q, setQ] = useState("");
  const [idx, setIdx] = useState(0);
  /**/
  const [doneFilter, setDoneFilter] = useState<"all" | "todo" | "done">("all");
  const [colorFilter, setColorFilter] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const baseId = useId().replace(/:/g, "");
  const listId = `${baseId}-results`;

  const close = () => {
    onClose();
    triggerRef.current?.focus();
  };

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (rootRef.current?.contains(t) || triggerRef.current?.contains(t)) return;
      onClose();
      triggerRef.current?.focus();
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [onClose, triggerRef]);

  const filtering = doneFilter !== "all" || colorFilter !== null;
  const results = useMemo<Result[]>(() => {
    const needle = q.trim().toLowerCase();
    if (!needle && !filtering) return [];
    const out: Result[] = [];
    const seen = new Set<string>();
    const push = (uid: string, dateKey: string, time: string, title: string, meta = "") => {
      const sig = `${uid}|${dateKey}|${time}`;
      if (seen.has(sig)) return;
      seen.add(sig);
      out.push({ uid, dateKey, time, title, meta });
    };
    for (const [key, list] of Object.entries(events)) {
      for (const ev of list) {
        if (!hit(needle, ev.text, ev.location, ev.note)) continue;
        // 完成度：不重复看锚点日；重复事件「有任一次完成」即算已完成（粗口径）。
        const done = ev.repeat === "none" ? isDoneOn(ev, key) : (ev.doneOn?.length ?? 0) > 0;
        if (doneFilter === "done" && !done) continue;
        if (doneFilter === "todo" && done) continue;
        if (colorFilter !== null && ev.color !== colorFilter) continue;
        const rl = repeatLabel(ev, tr);
        push(ev.id, key, ev.time, ev.text, `${rl ? ` · ${rl}` : ""}${done ? ` · ${tr("已完成")}` : ""}`);
      }
    }
    // 筛选只作用于自有事件（外部源无完成态 / 颜色语义），筛选态下不混入外部结果。
    if (filtering) {
      out.sort((a, b) => (a.dateKey + a.time).localeCompare(b.dateKey + b.time));
      return out.slice(0, 50);
    }
    for (const [key, list] of Object.entries(sources.icsByDay)) {
      for (const s of list) if (hit(needle, s.title, s.location)) push(`sub-${s.uid}-${key}`, key, s.time, s.title);
    }
    for (const d of sources.deadlines) {
      const dt = new Date(d.dueAt);
      if (hit(needle, d.title) && !Number.isNaN(dt.getTime())) push(`ddl-${d.id}`, keyOf(dt), "", d.title);
    }
    for (const t of sources.tasks) {
      if (t.completed || !t.dueAt || !hit(needle, t.title)) continue;
      const dt = new Date(t.dueAt);
      if (!Number.isNaN(dt.getTime())) push(`task-${t.id}`, keyOf(dt), hhmmOf(dt), t.title);
    }
    for (let off = -SEARCH_RANGE_DAYS; off <= SEARCH_RANGE_DAYS; off++) {
      const d = addDays(center, off);
      for (const c of sources.coursesOn(d)) {
        if (hit(needle, c.name, c.location)) push(`course-${c.id}-${keyOf(d)}`, keyOf(d), c.start, c.name);
      }
    }
    out.sort((a, b) => (a.dateKey + a.time).localeCompare(b.dateKey + b.time));
    return out.slice(0, 20);
  }, [q, events, sources, center, tr, doneFilter, colorFilter, filtering]);

  const pick = (r: Result) => {
    onPick(r.dateKey);
    close();
  };

  return (
    <div className={`widget-cal-search${open ? "" : " is-closing"}`} ref={rootRef}>
      <div className="widget-cal-search-field">
        <Search size={13} aria-hidden="true" />
        <input
          autoFocus
          value={q}
          role="combobox"
          aria-expanded={true}
          aria-controls={listId}
          aria-activedescendant={results[idx] ? `${baseId}-option-${idx}` : undefined}
          aria-label={tr("搜索事件 / 地点 / 备注…")}
          placeholder={tr("搜索事件 / 地点 / 备注…")}
          onChange={(e) => {
            setQ(e.target.value);
            setIdx(0);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Escape") {
              e.stopPropagation();
              close();
            } else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && results.length) {
              e.preventDefault();
              const step = e.key === "ArrowDown" ? 1 : -1;
              setIdx((i) => (i + step + results.length) % results.length);
            } else if (e.key === "Enter" && !e.nativeEvent.isComposing && results[idx]) {
              e.preventDefault();
              pick(results[idx]);
            }
          }}
          data-interactive
        />
        <kbd className="widget-cal-search-kbd">Esc</kbd>
      </div>
      <div className="widget-cal-search-filters" aria-label={tr("筛选")}>
        {(["all", "todo", "done"] as const).map((f) => (
          <button
            key={f}
            className={doneFilter === f ? "active" : ""}
            aria-pressed={doneFilter === f}
            onClick={() => {
              setDoneFilter(f);
              setIdx(0);
            }}
            data-interactive
          >
            {tr(f === "all" ? "全部" : f === "todo" ? "未完成" : "已完成")}
          </button>
        ))}
        <span className="widget-cal-search-filters-sep" aria-hidden="true" />
        {EVENT_COLORS.filter(Boolean).map((c) => (
          <button
            key={c}
            className={`swatch${colorFilter === c ? " active" : ""}`}
            style={{ background: c }}
            aria-label={`${tr("颜色")} ${c}`}
            aria-pressed={colorFilter === c}
            onClick={() => {
              setColorFilter((v) => (v === c ? null : c));
              setIdx(0);
            }}
            data-interactive
          />
        ))}
      </div>
      {(q.trim() || filtering) && (
        <div className="widget-cal-search-results" id={listId} role="listbox">
          {results.length === 0 && <div className="widget-cal-search-empty">{tr("无匹配事件")}</div>}
          {results.map((r, i) => {
            const d = parseKey(r.dateKey);
            const label = d
              ? `${d.getMonth() + 1}${tr("月")}${d.getDate()}${tr("日")} ${tr(WEEKDAY_CN[d.getDay()])}`
              : r.dateKey;
            return (
              <button
                key={`${r.uid}-${r.dateKey}`}
                id={`${baseId}-option-${i}`}
                className={i === idx ? "active" : ""}
                role="option"
                aria-selected={i === idx}
                onMouseEnter={() => setIdx(i)}
                onClick={() => pick(r)}
                data-interactive
              >
                <span className="t">{r.title}</span>
                <span className="m">
                  {label}
                  {r.time ? ` · ${r.time}` : ""}
                  {r.meta}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
