/**
 * 画布卡片拖入岛（F-2 入口 a，DROP 会话）的**渲染面**：订阅 store 与几何失效
 * 事件，按会话缓存画三件预览（岛高亮描边 / 插入位竖条 / 指针处幽灵芯片）。
 *
 * 数据契约（CORE 已建）：widget-store.dockDrag 瞬态 {pointer, overIsland, insertIndex}，
 * 由画布卡片拖入（本文件）与岛内排序（DockTiles，REORDER 会话）共用。
 * WidgetCard 拖动的每个 rAF 只写 pointer；本组件用 store.subscribe **同步**订阅：
 *  - 拖动会话开始（dockDrag null → 非 null）由会话缓存读一次 DOM（岛矩形外扩
 *    DROP_HIT_MARGIN、磁贴矩形、被拖卡片类型），会话结束（null）清缓存；缓存
 *    几何、命中口径与失效语义都在 dock-drop-cache。**没有 .widget-card.dragging
 *    即不是画布卡片拖动**（岛内排序 / 岛位移也写 dockDrag），整段会话不计算、
 *    不回写，不干扰其他写方的让位规则。
 *  - 结果有变化才回写：回写发生在 WidgetCard 那次 set 的同步通知链里，pointerup
 *    读到的 overIsland 不会落后一帧（React 渲染 / effect 的异步间隙不参与判定）。
 *
 * 几何失效：DockShell 在收合/弹出/吸附这类只走 translate 的过渡结束时派发
 * HIT_RECTS_DIRTY_EVENT（起拖瞬间岛可能还收在屏缘，缓存会是收合几何）——本组件
 * 只把事件转交会话，由会话作废缓存并按最新指针重算。
 *
 * 渲染只在 overIsland 时出现（指针离开命中区即清除），Portal 到 body——.dock 自带
 * translateX(-50%)，fixed 子元素会以它为包含块。三件预览：岛高亮描边
 * （--accent 45%）、插入位 2px 竖条（槽位变化时 transform 滑动；DockTiles 的共用
 * InsertBar 在场时由 CSS 隐藏本竖条，避免双条）、指针处幽灵芯片（类型图标 + 名称 +
 * D1 语义提示，scale 1.04，拖动 ghost）。
 * 全部 pointer-events:none；位置走 transform，动效只碰 opacity / transform。
 * 样式在 feature-dock.css 的 ══ DROP ══ 区段。
 */
import { useEffect, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import { useT } from "../../i18n-lite";
import { uiZoom } from "../../lib/ui-zoom";
import { getWidgetMeta } from "../registry";
import { useWidgetStore, type DockDrag } from "../widget-store";
import { HIT_RECTS_DIRTY_EVENT } from "../useClickThrough";
import { createDropSession, insertionBarX, type DropGeometry } from "./dock-drop-cache";

/* 缓存类型 / DOM 读取 / 命中与插入位纯函数 / 失效语义都在 dock-drop-cache；
   本文件只剩「订阅 → 回写 → 渲染」。此前 DROP_HIT_MARGIN、readDropCache、
   resolveDrop、insertionBarX、DropCache 全从这里导出，测试与消费方各取一半。 */

export function DockDropZone() {
  const tr = useT();
  /* 细粒度订阅：只在布尔 / 槽位变化时重渲。此前整对象订阅 s.dockDrag——画布
     任意卡片拖动的每个 rAF 都写新对象，本组件（即使指针远离岛、返回 null）
     也要跑一遍 render + vdom diff。指针坐标经下方 subscribe 直写幽灵芯片
     transform，不参与 React 渲染。 */
  const overIsland = useWidgetStore((s) => s.dockDrag?.overIsland ?? false);
  const insertIndex = useWidgetStore((s) => s.dockDrag?.insertIndex ?? 0);
  const ghostRef = useRef<HTMLDivElement | null>(null);
  /* 一次拖动会话的缓存（生命周期见 dock-drop-cache.createDropSession）：
     一次拖动只读一次 DOM，几何失效才重读。 */
  const session = useMemo(() => createDropSession(), []);

  useEffect(() => {
    /* 会话算出的几何 → store：session 只在「与传入 drag 不同」时返回非 null，
       变化判定也归缓存模块，本组件不再自己比一遍。 */
    const apply = (next: DropGeometry | null, d: DockDrag | null) => {
      if (!next || !d?.pointer) return;
      useWidgetStore.getState().setDockDrag({ pointer: d.pointer, ...next });
    };
    const sync = (d: DockDrag | null) => apply(session.update(d), d);
    /* 幽灵芯片跟随指针：订阅回调里直写 transform（写方已保证一帧一次）。
       portal 到 body 的 fixed 元素是布局单位——指针视觉坐标 ÷zoom。 */
    const moveGhost = (d: DockDrag | null) => {
      const el = ghostRef.current;
      if (el && d?.pointer) {
        const z = uiZoom();
        el.style.transform = `translate3d(${(d.pointer.x + 14) / z}px, ${(d.pointer.y + 18) / z}px, 0) scale(1.04)`;
      }
    };
    sync(useWidgetStore.getState().dockDrag);
    moveGhost(useWidgetStore.getState().dockDrag);
    /* 几何失效：收合 / 弹出 / 吸附这类只走 translate 的过渡结束后由 DockShell
       派发；会话作废缓存并按最新指针立即重算（吸附 FLIP 的 cleanup 派发同一
       事件，顺带覆盖）。判定与重读都在会话里，这里只转发。 */
    const onGeomDirty = () => {
      const d = useWidgetStore.getState().dockDrag;
      apply(session.invalidate(d), d);
    };
    window.addEventListener(HIT_RECTS_DIRTY_EVENT, onGeomDirty);
    const unsub = useWidgetStore.subscribe((s, prev) => {
      if (s.dockDrag !== prev.dockDrag) {
        sync(s.dockDrag);
        moveGhost(s.dockDrag);
      }
    });
    return () => {
      window.removeEventListener(HIT_RECTS_DIRTY_EVENT, onGeomDirty);
      unsub();
    };
  }, [session]);

  const c = session.cache;
  if (!overIsland || !c) return null;

  /* 挂载/槽位变化时刻的指针位置（非响应式读取即可：后续帧由 moveGhost 直写）。
     三件预览全 fixed（布局单位）：缓存里的 gBCR 视觉值与指针坐标统一 ÷zoom。 */
  const z = uiZoom();
  const { x, y } = useWidgetStore.getState().dockDrag?.pointer ?? { x: 0, y: 0 };
  const meta = getWidgetMeta(c.type);
  const Icon = meta?.icon;
  const name = meta ? tr(meta.name) : c.type;
  const barX = insertionBarX(c, insertIndex);
  const barTop = c.island.y + 5;
  const barHeight = Math.max(8, c.island.h - 10);

  return createPortal(
    <div className="dock-drop" aria-hidden="true" data-testid="dock-drop">
      <div
        className="dock-drop-ring"
        style={{
          left: c.island.x / z,
          top: c.island.y / z,
          width: c.island.w / z,
          height: c.island.h / z,
          borderRadius: c.island.h / 2 / z
        }}
      />
      <div
        className="dock-drop-bar"
        data-insert-index={insertIndex}
        style={{ height: barHeight / z, transform: `translate3d(${(barX - 1) / z}px, ${barTop / z}px, 0)` }}
      />
      <div
        ref={ghostRef}
        className="dock-drop-ghost"
        style={{ transform: `translate3d(${(x + 14) / z}px, ${(y + 18) / z}px, 0) scale(1.04)` }}
      >
        {Icon && <Icon size={14} />}
        <span className="dock-drop-ghost-name">{name}</span>
        <span className="dock-drop-ghost-hint">{tr("松手添加 · Alt 移动")}</span>
      </div>
    </div>,
    document.body
  );
}
