/**
 * 日详情时间线（日视图式）：小时刻度 + 半点虚线 + 当前时刻指示线，
 * 事件块按重叠分列。交互：
 * - 块竖拖改时刻 / 拖底边改时长（15 分钟吸附，≤4px 视为点击进编辑）；
 * - ↑↓ 微调时刻（Shift ±60）、Alt+↑↓ 调时长；
 * - 空白处单击 = 在该时刻快速创建；空白处竖拖 = 框选时段创建（带幽灵块）。
 */
import { useEffect, useRef, useState, type PointerEvent as RPointerEvent } from "react";
import { Bell, Check, Repeat, X } from "lucide-react";
import { useT } from "../../../i18n-lite";
import { uiZoom } from "../../../lib/ui-zoom";
import { hhmmToMin, minToHHMM, type CalendarEvent, type TimelineItem } from "../calendar-shared";
import { DRAG_THRESHOLD_PX, SNAP_MIN } from "./constants";

type Laid = TimelineItem & { col: number; cols: number };
export type TimelineLayout = { items: Laid[]; hourStart: number; hourEnd: number };

type Drag = {
  id: string;
  mode: "move" | "resize";
  startY: number;
  startMin: number;
  durMin: number;
  newStart: number;
  newDur: number;
  moved: boolean;
};
type Sweep = { y0: number; m0: number; m1: number; moved: boolean };

const snap = (min: number) => Math.round(min / SNAP_MIN) * SNAP_MIN;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const durationOf = (ev: CalendarEvent) => {
  const s = hhmmToMin(ev.time) ?? 0;
  const e = ev.endTime ? hhmmToMin(ev.endTime) : null;
  return e != null && e > s ? e - s : 60;
};

export function CalendarTimeline({
  layout,
  hourPx,
  isToday,
  now,
  scrollKey,
  editingId,
  createLocked,
  onEdit,
  onRemove,
  isDone,
  onToggleDone,
  onSetTimes,
  onCreate
}: {
  layout: TimelineLayout;
  hourPx: number;
  isToday: boolean;
  now: Date;
  /** 变化时重新定位滚动（切换查看日）。 */
  scrollKey: string;
  editingId: string | null;
  /** 快速创建已打开：空白点击不再覆盖已选时刻（防丢草稿）。 */
  createLocked: boolean;
  onEdit: (ev: CalendarEvent) => void;
  onRemove: (ev: CalendarEvent) => void;
  /** 该事件在查看日这一次是否已完成（划线 + 沉色）。 */
  isDone: (ev: CalendarEvent) => boolean;
  onToggleDone: (ev: CalendarEvent) => void;
  onSetTimes: (ev: CalendarEvent, time: string, endTime: string) => void;
  onCreate: (start: string, end?: string) => void;
}) {
  const tr = useT();
  const { items, hourStart, hourEnd } = layout;
  const hours = hourEnd - hourStart;
  const lo = hourStart * 60;
  const scrollRef = useRef<HTMLDivElement>(null);
  const [drag, setDragState] = useState<Drag | null>(null);
  const dragRef = useRef<Drag | null>(null);
  const setDrag = (d: Drag | null) => {
    dragRef.current = d;
    setDragState(d);
  };
  const [sweep, setSweepState] = useState<Sweep | null>(null);
  const sweepRef = useRef<Sweep | null>(null);
  const setSweep = (s: Sweep | null) => {
    sweepRef.current = s;
    setSweepState(s);
  };
  /* 拖拽结束后浏览器仍会补发一次 click：本帧内吞掉，避免误开编辑 / 误建。 */
  const swallowClick = useRef(false);
  const armSwallow = () => {
    swallowClick.current = true;
    requestAnimationFrame(() => {
      swallowClick.current = false;
    });
  };

  const nowMin = now.getHours() * 60 + now.getMinutes();
  const topOf = (min: number) => ((min - lo) / 60) * hourPx;

  /* 换天定位：今天 → 当前时刻；其余 → 首个事件；空日保持晨间窗口。 */
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const target = isToday ? nowMin : (items[0]?.startMin ?? lo + 60);
    el.scrollTop = Math.max(0, topOf(target) - 100);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅在切换查看日时定位，避免拖拽/节拍打断滚动
  }, [scrollKey]);

  /* R10-P2-3：clientY / getBoundingClientRect 是视觉坐标（含 UI 缩放），
     hourPx 是布局单位（渲染时 ×zoom）——不除回 zoom，指针→分钟换算整体
     偏移 z 倍（缩放 125% 时拖 1 视觉小时算成 75 分钟），落盘时刻与视觉
     脱节。同仓 anim.ts flipReorder 的 `dy / z` 是同一口径。 */
  const minuteAt = (el: HTMLElement, clientY: number) => {
    const rect = el.getBoundingClientRect();
    return lo + ((clientY - rect.top) / (hourPx * uiZoom())) * 60;
  };

  /* ---------- 空白画布：单击创建 / 竖拖框选创建 ---------- */
  const onCanvasDown = (e: RPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || e.target !== e.currentTarget || createLocked) return;
    const m = clamp(snap(minuteAt(e.currentTarget, e.clientY) - SNAP_MIN / 2), 0, 23 * 60 + 45);
    setSweep({ y0: e.clientY, m0: m, m1: m + SNAP_MIN, moved: false });
  };
  const onCanvasMove = (e: RPointerEvent<HTMLDivElement>) => {
    const s = sweepRef.current;
    if (!s) return;
    if (!s.moved && Math.abs(e.clientY - s.y0) <= DRAG_THRESHOLD_PX) return;
    if (!s.moved) {
      try {
        e.currentTarget.setPointerCapture?.(e.pointerId);
      } catch {
        /* 合成事件无活动指针时 setPointerCapture 会抛，忽略即可 */
      }
    }
    const m = clamp(snap(minuteAt(e.currentTarget, e.clientY)), 0, 24 * 60);
    setSweep({ ...s, m1: m, moved: true });
  };
  const onCanvasUp = () => {
    const s = sweepRef.current;
    if (!s) return;
    setSweep(null);
    if (!s.moved) return; // 未拖动：交给 click 处理（单击创建）
    armSwallow();
    const a = Math.min(s.m0, s.m1);
    const b = Math.max(s.m0 + SNAP_MIN, s.m1);
    onCreate(minToHHMM(clamp(a, 0, 23 * 60 + 45)), minToHHMM(clamp(b, a + SNAP_MIN, 23 * 60 + 59)));
  };
  const onCanvasClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (swallowClick.current || createLocked || e.target !== e.currentTarget) return;
    const min = clamp(lo + snap(minuteAt(e.currentTarget, e.clientY) - lo), 0, 23 * 60 + 45);
    onCreate(minToHHMM(min));
  };

  /* ---------- 事件块：拖动 / 改时长 / 键盘微调 ---------- */
  const canDrag = (it: Laid) => it.kind === "event" && !!it.ev && it.ev.repeat === "none" && !!it.ev.time;
  const beginDrag = (e: RPointerEvent<HTMLElement>, it: Laid, mode: Drag["mode"]) => {
    if (e.button !== 0 || !it.ev || !canDrag(it)) return;
    const s = hhmmToMin(it.ev.time);
    if (s == null) return;
    const dur = durationOf(it.ev);
    setDrag({ id: it.id, mode, startY: e.clientY, startMin: s, durMin: dur, newStart: s, newDur: dur, moved: false });
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {
      /* 同上：合成事件无活动指针 */
    }
  };
  const moveDrag = (e: RPointerEvent<HTMLElement>, it: Laid) => {
    const d = dragRef.current;
    if (!d || d.id !== it.id) return;
    /* 视觉位移除回 zoom（R10-P2-3）：阈值与换算统一到布局单位。 */
    const dy = (e.clientY - d.startY) / uiZoom();
    if (!d.moved && Math.abs(dy) <= DRAG_THRESHOLD_PX) return;
    const deltaMin = (dy / hourPx) * 60;
    if (d.mode === "move") {
      setDrag({ ...d, newStart: clamp(d.startMin + snap(deltaMin), lo, hourEnd * 60 - d.durMin), moved: true });
    } else {
      setDrag({ ...d, newDur: clamp(snap(d.durMin + deltaMin), SNAP_MIN, 24 * 60 - d.startMin), moved: true });
    }
  };
  const endDrag = (it: Laid, commit: boolean) => {
    const d = dragRef.current;
    if (!d || d.id !== it.id) return;
    setDrag(null);
    if (!d.moved) return;
    armSwallow();
    if (!commit || !it.ev) return;
    if (d.mode === "move" && d.newStart !== d.startMin) {
      onSetTimes(it.ev, minToHHMM(d.newStart), it.ev.endTime ? minToHHMM(d.newStart + d.durMin) : "");
    } else if (d.mode === "resize" && d.newDur !== d.durMin) {
      onSetTimes(it.ev, it.ev.time, minToHHMM(d.startMin + d.newDur));
    }
  };
  const nudge = (e: React.KeyboardEvent, ev: CalendarEvent) => {
    const s = hhmmToMin(ev.time);
    if (s == null) return;
    const dur = durationOf(ev);
    const down = e.key === "ArrowDown";
    if (e.altKey) {
      const nd = clamp(dur + (down ? SNAP_MIN : -SNAP_MIN), SNAP_MIN, 24 * 60 - s);
      if (nd !== dur) onSetTimes(ev, ev.time, minToHHMM(s + nd));
      return;
    }
    const ns = clamp(s + (down ? 1 : -1) * (e.shiftKey ? 60 : SNAP_MIN), lo, hourEnd * 60 - dur);
    if (ns !== s) onSetTimes(ev, minToHHMM(ns), ev.endTime ? minToHHMM(ns + dur) : "");
  };

  const nowTop = isToday ? topOf(nowMin) : -1;
  const ghost = sweep?.moved ? { a: Math.min(sweep.m0, sweep.m1), b: Math.max(sweep.m0 + SNAP_MIN, sweep.m1) } : null;

  return (
    <div className="widget-cal-tl-scroll" ref={scrollRef}>
      <div
        className={`widget-cal-tl-body${hourPx < 52 ? " compact" : ""}`}
        style={{ ["--tl-hours" as string]: hours, ["--tl-hour-px" as string]: `${hourPx}px` }}
      >
        <div className="widget-cal-tl-hours" aria-hidden="true">
          {Array.from({ length: hours }, (_, i) => (
            <span key={i}>{minToHHMM((hourStart + i) * 60)}</span>
          ))}
        </div>
        <div
          className={`widget-cal-tl-canvas${sweep?.moved ? " sweeping" : ""}`}
          onPointerDown={onCanvasDown}
          onPointerMove={onCanvasMove}
          onPointerUp={onCanvasUp}
          onPointerCancel={() => setSweep(null)}
          onClick={onCanvasClick}
        >
          {nowTop >= 0 && nowTop <= hours * hourPx && (
            <div className="widget-cal-tl-now" style={{ top: nowTop }} aria-hidden="true">
              <span className="widget-cal-tl-now-time">{minToHHMM(nowMin)}</span>
            </div>
          )}
          {ghost && (
            <div
              className="widget-cal-tl-ghost"
              style={{ top: topOf(ghost.a), height: Math.max(12, ((ghost.b - ghost.a) / 60) * hourPx - 2) }}
              aria-hidden="true"
            >
              {minToHHMM(ghost.a)}–{minToHHMM(ghost.b)}
            </div>
          )}
          {items.map((it) => {
            const live = drag?.id === it.id && drag.moved ? drag : null;
            const start = live?.mode === "move" ? live.newStart : it.startMin;
            const dur = live?.mode === "resize" ? live.newDur : it.endMin - it.startMin;
            const h = Math.max(20, (dur / 60) * hourPx - 2);
            const label = `${minToHHMM(start)}${dur >= SNAP_MIN ? `–${minToHHMM(start + dur)}` : ""}`;
            const draggable = canDrag(it);
            const ev = it.ev;
            const cls = [
              "widget-cal-tl-ev",
              it.kind,
              ev && editingId === ev.id ? "editing" : "",
              ev && isDone(ev) ? "done" : "",
              draggable ? "grabbable" : "",
              live ? "dragging" : "",
              h < 34 ? "short" : ""
            ];
            return (
              <div
                key={`${it.kind}-${it.id}`}
                className={cls.filter(Boolean).join(" ")}
                style={{
                  top: topOf(start),
                  height: h,
                  left: `${(it.col / it.cols) * 100}%`,
                  width: `calc(${(100 / it.cols).toFixed(3)}% - 3px)`,
                  ...(it.color ? { ["--ev-c" as string]: it.color } : {})
                }}
                title={`${label} ${it.title}${it.location ? ` · ${it.location}` : ""}${ev?.note ? `\n${ev.note}` : ""}`}
                onPointerDown={(e) => beginDrag(e, it, "move")}
                onPointerMove={(e) => moveDrag(e, it)}
                onPointerUp={() => endDrag(it, true)}
                onPointerCancel={() => endDrag(it, false)}
                onClick={(e) => {
                  e.stopPropagation();
                  if (!swallowClick.current && ev) onEdit(ev);
                }}
                onKeyDown={(e) => {
                  if (!ev) return;
                  if ((e.key === "ArrowUp" || e.key === "ArrowDown") && draggable) {
                    e.preventDefault();
                    e.stopPropagation();
                    nudge(e, ev);
                  } else if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    e.stopPropagation();
                    onEdit(ev);
                  }
                }}
                role={ev ? "button" : undefined}
                tabIndex={ev ? 0 : undefined}
                aria-label={`${label} ${it.title}${it.location ? ` · ${it.location}` : ""}`}
                data-interactive={ev ? true : undefined}
              >
                <span className="widget-cal-tl-ev-body">
                  {h >= 34 && <span className="widget-cal-tl-ev-time">{label}</span>}
                  <span className="widget-cal-tl-ev-title">{it.title}</span>
                  {h >= 50 && it.location && <span className="widget-cal-tl-ev-loc">{it.location}</span>}
                </span>
                {ev && ev.repeat !== "none" && <Repeat size={9} className="widget-cal-tl-ev-repeat" />}
                {ev && ev.remind > 0 && h >= 34 && <Bell size={9} className="widget-cal-tl-ev-repeat" />}
                {ev && (
                  <button
                    className={`widget-cal-task-check ev${isDone(ev) ? " checked" : ""}`}
                    aria-label={isDone(ev) ? tr("标记为未完成") : tr("标记为完成")}
                    aria-pressed={isDone(ev)}
                    title={isDone(ev) ? tr("标记为未完成") : tr("标记为完成")}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      onToggleDone(ev);
                    }}
                    data-interactive
                  >
                    <Check size={9} />
                  </button>
                )}
                {ev && (
                  <button
                    className="widget-cal-tl-ev-del"
                    aria-label={tr("删除事件")}
                    title={tr("删除事件")}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      onRemove(ev);
                    }}
                    data-interactive
                  >
                    <X size={10} />
                  </button>
                )}
                {draggable && (
                  <span
                    className="widget-cal-tl-ev-resize"
                    aria-hidden="true"
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      beginDrag(e, it, "resize");
                    }}
                  />
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
