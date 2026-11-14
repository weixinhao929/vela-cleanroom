/**
 * 岛体静止几何（`dock/island-geometry`）的回归。
 *
 * 锁五件事，都是三份手写公式分歧过的现场：
 *  1) 吸附点分类：start 贴左、end 贴右、center/free 按 offset 比例摆**中心**；
 *  2) start / end / middle × top / bottom 的矩形（含 topInset 与底部呼吸距离）；
 *  3) 布局单位：同一套公式在 100% / 125% / 160% 下给出同一份布局矩形——
 *     缩放只改变入参视口（`layoutViewport()`），公式里没有 zoom；
 *  4) 窄视口：start / end 贴边不互相越界，center 仍以视口中线为锚；
 *  5) CSS 写法与矩形同源：`islandCssPlacement` 的 left / right 与
 *     `islandRect` 的左 / 右缘一一对应（DockShell 的 CSS 摆放、FLIP 目标、
 *     DockPanel 的展开起点都从这两者推导）。
 */
import { afterEach, describe, expect, it } from "vitest";
import { layoutViewport } from "../../lib/ui-zoom";
import {
  DOCK_FLUSH_PX,
  ISLAND_BOTTOM_GAP_PX,
  islandAnchor,
  islandCssPlacement,
  islandEdgeOf,
  islandRect,
  type IslandPlacement
} from "./island-geometry";

const VP = { w: 1024, h: 640 };
const SIZE = { w: 200, h: 40 };

const place = (patch: Partial<IslandPlacement> = {}): IslandPlacement => ({
  edge: "top",
  snap: "center",
  offset: 0.5,
  topInset: 10,
  ...patch
});

const setZoom = (v: string | null) => {
  if (v === null) document.documentElement.style.removeProperty("--ui-zoom");
  else document.documentElement.style.setProperty("--ui-zoom", v);
};

afterEach(() => {
  setZoom(null);
  Object.defineProperty(window, "innerWidth", { value: 1024, configurable: true, writable: true });
  Object.defineProperty(window, "innerHeight", { value: 768, configurable: true, writable: true });
});

describe("吸附点分类（start / end / center / free）", () => {
  it("start / end 是贴边（flush），只有 center / free 消费 offset", () => {
    expect(islandAnchor({ snap: "start", offset: 0.9 })).toEqual({ kind: "start", flush: true });
    expect(islandAnchor({ snap: "end", offset: 0.1 })).toEqual({ kind: "end", flush: true });
    expect(islandAnchor({ snap: "center", offset: 0.5 })).toEqual({ kind: "center", flush: false, fraction: 0.5 });
    expect(islandAnchor({ snap: "free", offset: 0.2 })).toEqual({ kind: "center", flush: false, fraction: 0.2 });
  });

  it("edge 归一：left / right 等旧值一律归 top", () => {
    expect(islandEdgeOf("top")).toBe("top");
    expect(islandEdgeOf("bottom")).toBe("bottom");
    expect(islandEdgeOf("left")).toBe("top");
    expect(islandEdgeOf("right")).toBe("top");
  });
});

describe("islandRect 表驱动（布局单位）", () => {
  it.each([
    // [说明, placement, 期望 x, 期望 y]
    ["start · top", place({ snap: "start", offset: 0 }), DOCK_FLUSH_PX, 10],
    ["center · top（offset 0.5 → 中点减半宽）", place({ snap: "center", offset: 0.5 }), 512 - 100, 10],
    ["free · top（offset 0.25）", place({ snap: "free", offset: 0.25 }), 256 - 100, 10],
    ["end · top（贴右缘）", place({ snap: "end", offset: 1 }), 1024 - DOCK_FLUSH_PX - 200, 10],
    ["start · top + topInset 24", place({ snap: "start", topInset: 24 }), DOCK_FLUSH_PX, 24],
    ["start · top + bangs 折算 topInset 0", place({ snap: "start", topInset: 0 }), DOCK_FLUSH_PX, 0],
    [
      "end · bottom（底边 = 视口底 − (bottomInset + 呼吸距离) − 高）",
      place({ snap: "end", edge: "bottom", bottomInset: 24 }),
      1024 - DOCK_FLUSH_PX - 200,
      640 - (24 + ISLAND_BOTTOM_GAP_PX) - 40
    ],
    [
      "center · bottom（bottomInset 缺省 0）",
      place({ snap: "center", edge: "bottom" }),
      512 - 100,
      640 - ISLAND_BOTTOM_GAP_PX - 40
    ]
  ])("%s", (_label, placement, x, y) => {
    expect(islandRect(placement, VP, SIZE)).toEqual({ x, y, w: 200, h: 40 });
  });

  it("缺省尺寸 0×0：只要锚点时不必传宽高（center 给出岛中心）", () => {
    expect(islandRect(place({ snap: "center", offset: 0.75 }), VP)).toEqual({ x: 768, y: 10, w: 0, h: 0 });
  });
});

describe("zoom 无关（布局单位）", () => {
  it.each([
    ["1", 1, 1280],
    ["1.25", 1.25, 1024],
    ["1.6", 1.6, 800]
  ])("zoom=%s：end 贴布局右缘、center 贴布局中线（公式里没有 zoom）", (raw, _z, layoutW) => {
    setZoom(raw as string);
    Object.defineProperty(window, "innerWidth", { value: 1280, configurable: true, writable: true });
    Object.defineProperty(window, "innerHeight", { value: 800, configurable: true, writable: true });
    const vp = layoutViewport();
    expect(vp.w).toBe(layoutW);

    expect(islandRect(place({ snap: "end" }), vp, SIZE).x).toBe(layoutW - DOCK_FLUSH_PX - SIZE.w);
    expect(islandRect(place({ snap: "center", offset: 0.5 }), vp, SIZE).x).toBe(layoutW / 2 - SIZE.w / 2);
    expect(islandRect(place({ snap: "start" }), vp, SIZE).x).toBe(DOCK_FLUSH_PX);
  });
});

describe("窄视口", () => {
  const narrow = { w: 320, h: 480 };

  it("start 与 end 各自贴边；岛比视口还宽时 end 得到负 x（不被夹到 0，交由渲染裁剪）", () => {
    expect(islandRect(place({ snap: "start" }), narrow, { w: 200, h: 40 }).x).toBe(DOCK_FLUSH_PX);
    expect(islandRect(place({ snap: "end" }), narrow, { w: 200, h: 40 }).x).toBe(320 - 8 - 200);
    expect(islandRect(place({ snap: "end" }), narrow, { w: 400, h: 40 }).x).toBe(320 - 8 - 400);
  });

  it("center 仍以视口中线为锚（offset 0.5 → 160 − 半宽）", () => {
    expect(islandRect(place({ snap: "center", offset: 0.5 }), narrow, { w: 200, h: 40 }).x).toBe(160 - 100);
  });
});

describe("CSS 写法与矩形同源（DockShell 静止样式 / FLIP 目标 / DockPanel 起点共用）", () => {
  it("start：left 像素 = 矩形左缘；end：右缘 = 视口右缘 − 留白；center：left 百分比 = 岛中心", () => {
    const vw = VP.w;
    const start = place({ snap: "start", offset: 0.3 });
    const rectStart = islandRect(start, VP, SIZE);
    expect(islandCssPlacement(start)).toEqual({ left: `${rectStart.x}px`, right: null });

    const end = place({ snap: "end", offset: 0.3 });
    const rectEnd = islandRect(end, VP, SIZE);
    const cssEnd = islandCssPlacement(end);
    expect(cssEnd.left).toBe("auto");
    expect(vw - Number.parseFloat(cssEnd.right!)).toBe(rectEnd.x + rectEnd.w);

    /* center / free：CSS 摆的是岛中心（配 translateX(-50%)），矩形给的是左缘。 */
    for (const offset of [0, 0.25, 0.5, 1]) {
      const p = place({ snap: "center", offset });
      const rect = islandRect(p, VP, SIZE);
      const left = Number.parseFloat(islandCssPlacement(p).left);
      expect((left / 100) * vw).toBeCloseTo(rect.x + rect.w / 2, 6);
    }
  });

  it("free 与 center 的 CSS 完全一致（offset 决定的一切）", () => {
    expect(islandCssPlacement({ snap: "free", offset: 0.42 })).toEqual(
      islandCssPlacement({ snap: "center", offset: 0.42 })
    );
    expect(islandRect(place({ snap: "free", offset: 0.42 }), VP, SIZE)).toEqual(
      islandRect(place({ snap: "center", offset: 0.42 }), VP, SIZE)
    );
  });
});
