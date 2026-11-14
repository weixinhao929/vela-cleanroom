/**
 * 投放命中表（R4-04）：优先级表 + 外扩/包含几何。
 *
 * 这些用例是「岛 → 环绕球 → 合并编组 → 画布」这条交互语义的活文档：
 * WidgetCard.onEnd 只按 resolveDropHit 的结果分支，改 DROP_PRIORITY 的顺序会
 * 先在这里红——不会等到手测才发现「拖到球上却并进了组」。
 *
 * 坐标空间：几何 helper 本身不做换算（只要求「矩形与点同空间」）。调用方的两种
 * 口径在最后一组用例里显式对照——环绕球折回**布局** px（容差随缩放等比放大），
 * 灵动岛留在**视觉** px（容差是固定的屏幕距离）。这不是两套实现，是同一 helper
 * 的两次合法调用。
 */
import { afterEach, describe, expect, it } from "vitest";
import { toLayout, toLayoutRect } from "../lib/layout-frame";
import { DROP_FALLBACK, DROP_PRIORITY, expandHitRect, pointInExpandedRect, resolveDropHit } from "./drop-target";

describe("resolveDropHit：唯一优先级表", () => {
  it("岛命中压过球与合并（同时命中 → island）", () => {
    expect(resolveDropHit({ island: true, shelf: true, merge: true })).toBe("island");
    // 岛命中时下游通常根本没算，缺键也要压住
    expect(resolveDropHit({ island: true })).toBe("island");
  });

  it("球命中压过合并（岛未命中 → shelf）", () => {
    expect(resolveDropHit({ island: false, shelf: true, merge: true })).toBe("shelf");
    expect(resolveDropHit({ shelf: true })).toBe("shelf");
  });

  it("只有合并命中才落 merge", () => {
    expect(resolveDropHit({ island: false, shelf: false, merge: true })).toBe("merge");
    expect(resolveDropHit({ merge: true })).toBe("merge");
  });

  it("全灭 / 缺省 / 显式 false → 画布兜底", () => {
    expect(resolveDropHit({})).toBe("canvas");
    expect(resolveDropHit({ island: false, shelf: false, merge: false })).toBe("canvas");
    // 非 true 的真值（历史调用方可能传 0/''/对象）不算命中——只认 === true
    expect(resolveDropHit({ merge: 1 as unknown as boolean })).toBe("canvas");
    expect(DROP_FALLBACK).toBe("canvas");
  });

  it("优先级表内容与顺序：island → shelf → merge，画布不在表内", () => {
    expect([...DROP_PRIORITY]).toEqual(["island", "shelf", "merge"]);
    expect([...DROP_PRIORITY]).not.toContain("canvas");
  });
});

describe("expandHitRect：外扩 / 收缩 / 边界", () => {
  const rect = { x: 100, y: 200, w: 80, h: 40 };

  it("正 pad 四周等比外扩", () => {
    expect(expandHitRect(rect, 18)).toEqual({ x: 82, y: 182, w: 116, h: 76 });
    expect(expandHitRect(rect, 24)).toEqual({ x: 76, y: 176, w: 128, h: 88 });
  });

  it("pad 0 是恒等（不产生新几何口径）", () => {
    expect(expandHitRect(rect, 0)).toEqual(rect);
  });

  it("负 pad 四周等比收缩", () => {
    expect(expandHitRect(rect, -10)).toEqual({ x: 110, y: 210, w: 60, h: 20 });
  });

  it("负 pad 超过半宽/半高：宽高钳到 0，不翻成负值", () => {
    // w=80 → -50 收缩后 -20，钳成 0（x 仍在中心：100 - (-50) = 150，w=0）
    expect(expandHitRect(rect, -50)).toEqual({ x: 150, y: 250, w: 0, h: 0 });
    expect(expandHitRect(rect, -1e6)).toEqual({ x: 1e6 + 100, y: 1e6 + 200, w: 0, h: 0 });
  });

  it("非有限 pad 按 0（不制造 NaN 命中框）", () => {
    expect(expandHitRect(rect, NaN)).toEqual(rect);
    expect(expandHitRect(rect, Infinity)).toEqual(rect);
    expect(expandHitRect(rect, -Infinity)).toEqual(rect);
  });
});

describe("pointInExpandedRect：包含判断（边界算命中）", () => {
  const rect = { x: 100, y: 200, w: 80, h: 40 };

  it("外扩区内命中、区外不命中，四个边界都算命中", () => {
    // 外扩 18 后：x 82..198，y 182..258
    expect(pointInExpandedRect({ x: 140, y: 220 }, rect, 18)).toBe(true);
    expect(pointInExpandedRect({ x: 82, y: 182 }, rect, 18)).toBe(true); // 左上角
    expect(pointInExpandedRect({ x: 198, y: 258 }, rect, 18)).toBe(true); // 右下角
    expect(pointInExpandedRect({ x: 81.9, y: 220 }, rect, 18)).toBe(false);
    expect(pointInExpandedRect({ x: 198.1, y: 220 }, rect, 18)).toBe(false);
    expect(pointInExpandedRect({ x: 140, y: 258.1 }, rect, 18)).toBe(false);
  });

  it("pad 0：与矩形本身的包含口径一致（贴边算命中）", () => {
    expect(pointInExpandedRect({ x: 100, y: 200 }, rect, 0)).toBe(true);
    expect(pointInExpandedRect({ x: 180, y: 240 }, rect, 0)).toBe(true);
    expect(pointInExpandedRect({ x: 180.5, y: 240 }, rect, 0)).toBe(false);
  });

  it("负 pad：收缩后的边界生效", () => {
    // -10 收缩后：x 110..170，y 210..230
    expect(pointInExpandedRect({ x: 110, y: 210 }, rect, -10)).toBe(true);
    expect(pointInExpandedRect({ x: 105, y: 210 }, rect, -10)).toBe(false);
  });
});

describe("zoom 折回：容差落在哪个坐标空间，行为就在哪", () => {
  afterEach(() => {
    document.documentElement.style.removeProperty("--ui-zoom");
  });
  const setZoom = (z: number) => document.documentElement.style.setProperty("--ui-zoom", String(z));

  it("zoom=1：视觉与布局同空间，折回是恒等——两种口径结果一致", () => {
    setZoom(1);
    const ball = { left: 800, top: 80, width: 80, height: 80 };
    const layout = toLayoutRect(ball);
    expect(layout).toEqual({ x: 800, y: 80, w: 80, h: 80 });
    // 球右边缘 x=880，容差 18 → 898 命中、899 不命中（同一组数字两口径同结果）
    for (const [x, hit] of [
      [880, true],
      [898, true],
      [898.5, false]
    ] as const) {
      expect(pointInExpandedRect(toLayout({ x, y: 120 }), layout, 18)).toBe(hit);
      expect(pointInExpandedRect({ x, y: 120 }, { x: 800, y: 80, w: 80, h: 80 }, 18)).toBe(hit);
    }
  });

  it("zoom=1.25：折回布局后容差按布局 px 计（球外 22 视觉 px 仍命中），视觉口径会漏", () => {
    setZoom(1.25);
    const ballVisual = { left: 1250, top: 250, width: 100, height: 100 };
    const ballLayout = toLayoutRect(ballVisual);
    expect(ballLayout).toEqual({ x: 1000, y: 200, w: 80, h: 80 });

    // 球右侧视觉边缘 1350 = 布局 1080；布局容差 18 → 布局 1098 = 视觉 1372.5
    const at22 = toLayout({ x: 1372, y: 300 }); // 布局 ≈ (1097.6, 240)
    expect(at22.x).toBeCloseTo(1097.6, 6);
    expect(at22.y).toBe(240);
    expect(pointInExpandedRect(at22, ballLayout, 18)).toBe(true);
    // 视觉空间里同一指针离球 22px > 18px：旧口径（不折回）判不命中
    expect(pointInExpandedRect({ x: 1372, y: 300 }, { x: 1250, y: 250, w: 100, h: 100 }, 18)).toBe(false);

    // 再往外 0.5 视觉 px（布局 1098.4 > 1098）就出界——边界按布局 px 卡
    expect(pointInExpandedRect(toLayout({ x: 1373, y: 300 }), ballLayout, 18)).toBe(false);
  });
});
