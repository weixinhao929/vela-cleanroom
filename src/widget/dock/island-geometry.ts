/**
 * 灵动岛**静止几何**的唯一推导入口（纯函数，布局单位）。
 *
 * 背景：同一套几何此前有三份手写公式，改一处就会让另一处漂移：
 *  - `DockShell.applyPlacementStyle`（命令式写内联样式，FLIP 起点用）；
 *  - `DockShell.animatePlacement`（FLIP 目标中心 / 顶端，按 `layoutViewport()` 算）；
 *  - `DockPanel.islandOrigin`（展开面生长起点，实测宽高 ÷ zoom 后再算一遍 x）。
 * 三处分别是「写 CSS」「算目标矩形」「算展开起点」，语义其实只有一个：
 * **岛在静止态占视口里的哪个矩形**。本模块把它写成 {@link islandRect}，
 * 吸附分类（start / end / center + 中心比例）写成 {@link islandAnchor}，
 * CSS 摆放（left 百分比 / 贴边像素 / end 用 right）写成 {@link islandCssPlacement}
 * ——三者共享同一套判定，调用点不再各写一半公式。
 *
 * 收口现状：三个调用点（含 `DockShell.fallbackOrigin` 的兜底矩形与
 * `DockPanel.islandOrigin` 的实测宽高分支）已全部改成 `islandRect(...)`，
 * 贴底边的 y 一律是 `viewport.h - (bottomInset + ISLAND_BOTTOM_GAP_PX) - h`
 * ——没有任何一处再拿实测 `top` 或手写常量凑 y。
 *
 * 坐标模型（见 lib/ui-zoom.ts）：本模块**只认布局单位**。视口由调用方传
 * `layoutViewport()`，宽高先由调用方把实测视觉值 ÷uiZoom 折回布局。zoom 不参与
 * 本模块任何公式——缩放 ≠100% 时同一套公式必须给出同一份布局矩形。
 *
 * offset 语义：`offset` 是岛**中心**相对屏宽的比例（0–1），与 CSS
 * `left:<offset*100>%` + `translateX(-50%)` 的渲染口径一致；start / end 两个
 * 贴边吸附点渲染为像素留白 + `transform:none`，因此矩形左缘就是
 * {@link DOCK_FLUSH_PX}（end 则是右缘贴边）。
 */
import { DOCK_FLUSH_PX } from "./dock-logic";

export { DOCK_FLUSH_PX };

/** 渲染边：解析层已把 edge 归为 top，bottom 分支只为类型稳定保留。 */
export type IslandEdge = "top" | "bottom";

/** 吸附点（`free` 与 `center` 同构：都按 offset 比例摆放）。 */
type IslandSnap = "start" | "center" | "end" | "free";

/** 布局视口尺寸（`layoutViewport()` 的返回值形状）。 */
type IslandViewport = { w: number; h: number };

/** 岛矩形尺寸（布局单位）。 */
type IslandSize = { w: number; h: number };

/** 岛与视口底边之间的额外呼吸距离（px）：贴底时 `bottom = bottomInset + 本值`。 */
export const ISLAND_BOTTOM_GAP_PX = 48;

/** 推导静止矩形所需的全部输入（布局单位；`topInset` 已由调用方折算 bangs）。 */
export type IslandPlacement = {
  edge: IslandEdge;
  snap: IslandSnap;
  /** 岛中心相对屏宽的比例（0–1）；start / end 吸附点上不参与计算。 */
  offset: number;
  /** 顶边贴边内距（px）。bangs 外形贴屏顶边时调用方传 0。 */
  topInset: number;
  /** 底部任务栏避让（px）。缺省 0。 */
  bottomInset?: number;
};

/** 静止矩形（布局单位；x 是**左缘**，不含 translateX(-50%) 的居中位移）。 */
type IslandRect = IslandSize & { x: number; y: number };

/**
 * 吸附分类（CSS 与矩形推导共用的判定）：
 *  - `start` / `end`：贴边像素留白，`transform:none`（`flush`）；
 *  - `center`：按 `fraction`（= offset）摆中心，CSS 侧另配 `translateX(-50%)`。
 */
type IslandAnchor =
  { kind: "start"; flush: true } | { kind: "end"; flush: true } | { kind: "center"; flush: false; fraction: number };

/**
 * 吸附分类：把 `snap` 归成「贴边 / 居中」两类，并带出居中比例。
 *
 * start / end 的偏移量都是常量像素（{@link DOCK_FLUSH_PX}），只有 center
 * （含 free）才消费 `offset`——这条判定此前在 CSS 写法、FLIP 目标、展开起点
 * 三处各写一遍，本函数是唯一入口。
 */
export function islandAnchor(placement: Pick<IslandPlacement, "snap" | "offset">): IslandAnchor {
  if (placement.snap === "start") return { kind: "start", flush: true };
  if (placement.snap === "end") return { kind: "end", flush: true };
  return { kind: "center", flush: false, fraction: placement.offset };
}

/** 归一渲染边（`DockEdge` 的 left / right 在解析层已归 top）。 */
export function islandEdgeOf(edge: string): IslandEdge {
  return edge === "bottom" ? "bottom" : "top";
}

/**
 * 岛静止矩形（布局单位）。
 *
 * @param placement - 边 / 吸附点 / 比例 / 顶底内距。
 * @param viewport - 布局视口（务必传 `layoutViewport()`，不是 `innerWidth`）。
 * @param size - 岛尺寸（布局单位，缺省 0×0：只要锚点时用）。
 */
export function islandRect(placement: IslandPlacement, viewport: IslandViewport, size?: IslandSize): IslandRect {
  const w = size?.w ?? 0;
  const h = size?.h ?? 0;
  const anchor = islandAnchor(placement);
  let x: number;
  if (anchor.kind === "start") x = DOCK_FLUSH_PX;
  else if (anchor.kind === "end") x = viewport.w - DOCK_FLUSH_PX - w;
  else x = anchor.fraction * viewport.w - w / 2;
  const bottomInset = placement.bottomInset ?? 0;
  const y = placement.edge === "bottom" ? viewport.h - (bottomInset + ISLAND_BOTTOM_GAP_PX) - h : placement.topInset;
  return { x, y, w, h };
}

/**
 * CSS 静止摆放（`.dock` 的 fixed 定位）：与 {@link islandRect} 同一套判定。
 *  - start：`left: 8px`（贴边留白，`transform:none`）；
 *  - end：`left: auto` + `right: 8px`（基础样式有 `left:50%`，左右双约束会把
 *    岛拉宽成一条，必须显式 `auto`）；
 *  - center / free：`left: <offset*100>%`（配 `translateX(-50%)`）。
 */
type IslandCssPlacement = { left: string; right: string | null };

export function islandCssPlacement(placement: Pick<IslandPlacement, "snap" | "offset">): IslandCssPlacement {
  const anchor = islandAnchor(placement);
  if (anchor.kind === "start") return { left: `${DOCK_FLUSH_PX}px`, right: null };
  if (anchor.kind === "end") return { left: "auto", right: `${DOCK_FLUSH_PX}px` };
  return { left: `${anchor.fraction * 100}%`, right: null };
}
