/**
 * 8 向缩放手柄的共享渲染（WidgetCard / GroupCard）。
 *
 * 两处手柄的 DOM、读屏语义（separator + 主轴方向 + 可聚焦）、Shift+方向键
 * 缩放与指针命中区逐字相同，只有「提交到哪里」不同：
 *  - WidgetCard：整组选中一起缩放（`resizeSelectedBy`）；
 *  - GroupCard：改本组 w/h（`GROUP_MIN_SIZE` + `snapToGrid`）。
 * 因此这里只保留视觉/可达性契约，位移与手势回调由调用方传入。
 */
import type { CSSProperties, PointerEvent as ReactPointerEvent } from "react";
import { useT } from "../i18n-lite";
import { RESIZE_HANDLES } from "./resize-handles";
import { ARROW_DELTA } from "./widget-store";

export function ResizeHandles({
  active,
  onArrow,
  onResizeStart,
  onGestureMove,
  onGestureUp,
  onGestureCancel
}: {
  /** 仅编辑模式渲染（非编辑模式返回 null，不额外套条件）。 */
  active: boolean;
  /** Shift+方向键：一次一步网格（[dx, dy]）。 */
  onArrow: (dx: number, dy: number) => void;
  onResizeStart: (handle: string, e: ReactPointerEvent<HTMLElement>) => void;
  /** 编组侧把指针手势挂在手柄上（卡片侧在 document 上接管），可选。 */
  onGestureMove?: (e: ReactPointerEvent<HTMLElement>) => void;
  onGestureUp?: (e: ReactPointerEvent<HTMLElement>) => void;
  onGestureCancel?: (e: ReactPointerEvent<HTMLElement>) => void;
}) {
  const tr = useT();
  if (!active) return null;
  return (
    <>
      {RESIZE_HANDLES.map((h) => (
        <div
          key={h.id}
          data-resize-handle={h.id}
          /* 第十一轮审查 Q-27：aria-label 挂在无语义 div 上读屏不播报、键盘也
             触不到（同 GroupCard 的修复）。补 separator 语义 + 可聚焦 +
             键盘缩放，约束与指针缩放同款（吸附网格 + 最小尺寸）。 */
          role="separator"
          aria-orientation={h.id.includes("e") || h.id.includes("w") ? "vertical" : "horizontal"}
          aria-label={tr(h.label)}
          tabIndex={0}
          onKeyDown={(e) => {
            const d = ARROW_DELTA[e.key];
            if (!d || !e.shiftKey) return;
            e.preventDefault();
            e.stopPropagation();
            onArrow(d[0], d[1]);
          }}
          style={{ position: "absolute", cursor: h.cursor, zIndex: 6, ...h.style } as CSSProperties}
          onPointerDown={(e) => onResizeStart(h.id, e)}
          onPointerMove={onGestureMove}
          onPointerUp={onGestureUp}
          onPointerCancel={onGestureCancel}
        />
      ))}
    </>
  );
}
