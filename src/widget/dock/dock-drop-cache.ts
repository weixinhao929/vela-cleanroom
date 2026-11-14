/**
 * 画布卡片拖入岛的**拖动会话缓存**（纯模块：无 React / 无 store / 只读 DOM）。
 *
 * 这套东西此前整个住在 DockDropZone.tsx 里：缓存类型、DOM 读取、命中/插入位
 * 纯函数，以及「一次拖动只读一次 DOM」的会话生命周期。组件于是既是缓存的持有者
 * 又是渲染者——任何一条行为（起拖读一次、之后只比矩形、几何失效重读）都只能
 * 隔着渲染观察。现在拆成两层：
 *
 *  - 本模块：{@link createDropSession} 持有会话缓存（读 DOM → 缓存 → 求几何），
 *    外加几何来源 {@link readDropCache} 与两个纯函数 {@link resolveDrop} /
 *    {@link insertionBarX}；
 *  - DockDropZone：只订阅 store 与 `HIT_RECTS_DIRTY_EVENT`，把会话算出的几何
 *    回写 store，再按缓存矩形渲染高亮 / 插入竖条 / 幽灵芯片。
 *
 * 坐标空间：缓存两侧都是**视觉** px（gBCR 与 clientX/Y 同源），命中结果只驱动
 * 预览，绘制时各自 ÷zoom 转布局。外扩口径走共享 {@link expandHitRect}（与环绕球
 * 命中同源），本模块不另写一份 `± DROP_HIT_MARGIN`。
 */
import { expandHitRect, type LayoutRect } from "../drop-target";
import { pointInRect } from "../shelf/shelf-logic";
import { DOCK_TILE_GAP_PX, insertionIndexAt } from "./dock-logic";

/** 岛命中区外扩（px）：指针离胶囊边缘这么近就算命中，投放不必精确压在岛上。 */
export const DROP_HIT_MARGIN = 24;

/** 一次拖动会话的几何快照（全部为**视觉** px）。 */
export type DropCache = {
  /** 岛本体视口矩形（高亮描边、插入竖条定位用）。 */
  island: LayoutRect;
  /** 岛矩形外扩 {@link DROP_HIT_MARGIN} 后的命中区。 */
  hit: LayoutRect;
  /** 磁贴视口矩形，DOM 顺序即排布顺序（insertionIndexAt 的输入）。 */
  tiles: { left: number; width: number }[];
  /** 被拖卡片的 registry 类型（幽灵芯片图标 / 名称）。 */
  type: string;
};

/**
 * 拖动会话开始时读一次 DOM。返回 null 的两种情况都表示「本次拖动与画布拖入
 * 无关」：页面无 .dock（岛未启用，没有投放目标）、或没有 .widget-card.dragging
 * （不是画布卡片在拖，而是岛内排序 / 岛位移等其他 dockDrag 写方）。
 */
export function readDropCache(doc: Document = document): DropCache | null {
  const dragging = doc.querySelector(".widget-card.dragging");
  const type = dragging?.getAttribute("data-widget-type");
  if (!type) return null;
  const dockEl = doc.querySelector(".dock");
  if (!dockEl) return null;
  const r = dockEl.getBoundingClientRect();
  const tiles = Array.from(dockEl.querySelectorAll(".dock-tiles > .dock-tile"), (el) => {
    const t = el.getBoundingClientRect();
    return { left: t.left, width: t.width };
  });
  /* 命中区 = 岛矩形外扩 DROP_HIT_MARGIN（共享 expandHitRect：外扩口径与环绕球
     同源，负 pad / 边界的处理只此一处）。两侧都是**视觉** px——指针用
     clientX/Y，gBCR 未除缩放；命中结果只驱动预览，绘制时各自 ÷zoom。 */
  const island = { x: r.left, y: r.top, w: r.width, h: r.height };
  return { island, hit: expandHitRect(island, DROP_HIT_MARGIN), tiles, type };
}

/** 纯函数：指针对缓存几何求 {overIsland, insertIndex}；岛外 insertIndex 归 0。 */
export function resolveDrop(
  cache: DropCache,
  pointer: { x: number; y: number }
): { overIsland: boolean; insertIndex: number } {
  /* 包含口径走 shelf-logic.pointInRect（边界算命中），与环绕球 / 合并编组的
     点命中同一套——不再手写四个 `>=` / `<=`。 */
  const over = pointInRect(pointer.x, pointer.y, cache.hit);
  return { overIsland: over, insertIndex: over ? insertionIndexAt(cache.tiles, pointer.x) : 0 };
}

/** 插入竖条中心 x：落在目标槽位两侧磁贴的间隙中线；空岛取岛中心。 */
export function insertionBarX(cache: DropCache, insertIndex: number): number {
  const { tiles, island } = cache;
  if (tiles.length === 0) return island.x + island.w / 2;
  if (insertIndex >= tiles.length) {
    const last = tiles[tiles.length - 1];
    return last.left + last.width + DOCK_TILE_GAP_PX / 2;
  }
  return tiles[Math.max(0, insertIndex)].left - DOCK_TILE_GAP_PX / 2;
}

/** 需要回写的几何（`widget-store.dockDrag` 里由本组件负责的两个字段）。 */
export type DropGeometry = { overIsland: boolean; insertIndex: number };

/**
 * 会话输入的最小形状：`widget-store` 的 `DockDrag` 结构化满足它。
 * 本模块因此不必 import store（判据只读，写回由组件做）。
 */
type DropDragSample = {
  pointer: { x: number; y: number } | null;
  overIsland: boolean;
  insertIndex: number;
};

/** 拖动会话缓存（生命周期见 {@link createDropSession}）。 */
type DropSession = {
  /** 会话缓存：null = 未起拖 / 已判定与画布拖入无关 / 已失效待重读。渲染读它。 */
  readonly cache: DropCache | null;
  /** 拖动帧入口；返回**需要回写**的几何（无变化 / 无关会话 → null）。 */
  update(drag: DropDragSample | null): DropGeometry | null;
  /** 几何失效入口；返回**需要回写**的几何（同上口径）。 */
  invalidate(drag: DropDragSample | null): DropGeometry | null;
};

/**
 * 新建一次拖动会话缓存。
 *
 * 生命周期（与拆分前逐条一致）：
 *  1. `update(null)`（拖动结束）：丢弃缓存，会话结束；
 *  2. `update(drag)` 且无缓存：读一次 DOM 并缓存——**一次拖动只读一次**，
 *     之后每帧只做矩形包含 + insertionIndexAt（拖动热路径不碰 DOM）；
 *  3. 缓存为 null（未启用岛 / 不是画布卡片在拖）时整段会话不再重读，
 *     其他 dockDrag 写方（岛内排序 / 岛位移）不被打扰；
 *  4. `invalidate(drag)`：**只对已开始的会话生效**——作废缓存并按最新指针
 *     重读重算（DockShell 收合/弹出/吸附过渡结束派发 HIT_RECTS_DIRTY_EVENT；
 *     起拖瞬间岛可能还收在屏缘，缓存会是收合几何）。
 *
 * `update` / `invalidate` 只回报「结果与传入 drag 不同」的几何：回写判定
 * （overIsland / insertIndex 任一变化）也归本模块，组件不再自己比一遍。
 *
 * @param read - DOM 读取口（缺省 {@link readDropCache}；单测可注入）。
 */
export function createDropSession(read: () => DropCache | null = () => readDropCache()): DropSession {
  /** null = 会话未开始；{cache:null} = 已判定与画布拖入无关；{cache} = 已缓存。 */
  let session: { cache: DropCache | null } | null = null;

  const settle = (drag: DropDragSample): DropGeometry | null => {
    if (!session) session = { cache: read() };
    const c = session.cache;
    if (!c || !drag.pointer) return null;
    const next = resolveDrop(c, drag.pointer);
    return next.overIsland !== drag.overIsland || next.insertIndex !== drag.insertIndex ? next : null;
  };

  return {
    get cache() {
      return session?.cache ?? null;
    },
    update(drag) {
      if (!drag) {
        session = null;
        return null;
      }
      return settle(drag);
    },
    invalidate(drag) {
      if (!session) return null; // 非本组件会话：不重读、不回写
      session = null;
      return drag ? settle(drag) : null;
    }
  };
}
