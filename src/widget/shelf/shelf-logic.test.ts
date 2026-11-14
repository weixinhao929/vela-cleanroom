import { describe, expect, it } from "vitest";
import {
  FAN_SCALE_MIN,
  GRID_SCALE_MIN,
  SHELF_EDGE_PAD,
  anchorFromCenter,
  canEnterShelf,
  clampShelfPos,
  expandedRect,
  fanLayout,
  hiddenCanvasIds,
  insertShelfMember,
  moveShelfMember,
  pointInRect,
  reconcileShelfMembers,
  rectsOverlap,
  removeShelfMember,
  resolveReturnSpot,
  shelfMemberIdSet
} from "./shelf-logic";

const M = (...ids: string[]) => ids.map((instanceId) => ({ instanceId }));

describe("shelf-logic · 成员表", () => {
  it("追加幂等，已在表内返回原引用", () => {
    const a = M("a");
    expect(insertShelfMember(a, "a")).toBe(a);
    expect(insertShelfMember(a, "b").map((m) => m.instanceId)).toEqual(["a", "b"]);
    expect(insertShelfMember(a, "")).toBe(a);
  });

  it("按索引插入并钳位", () => {
    const a = M("a", "b");
    expect(insertShelfMember(a, "x", 0).map((m) => m.instanceId)).toEqual(["x", "a", "b"]);
    expect(insertShelfMember(a, "x", 99).map((m) => m.instanceId)).toEqual(["a", "b", "x"]);
  });

  it("全局作用域插入成员时带上所属视图", () => {
    const a = M("a");
    expect(insertShelfMember(a, "b", 1, "work")).toEqual([{ instanceId: "a" }, { instanceId: "b", view: "work" }]);
    // 已在表内：幂等（不因后一次传了 view 而改写）
    expect(insertShelfMember(a, "a", 0, "work")).toBe(a);
  });

  it("移除不存在的成员返回原引用", () => {
    const a = M("a");
    expect(removeShelfMember(a, "z")).toBe(a);
    expect(removeShelfMember(a, "a")).toEqual([]);
  });

  it("移动是「先移出再插入」，越界钳位、原位 no-op", () => {
    const a = M("a", "b", "c");
    expect(moveShelfMember(a, "a", 2).map((m) => m.instanceId)).toEqual(["b", "c", "a"]);
    expect(moveShelfMember(a, "c", 0).map((m) => m.instanceId)).toEqual(["c", "a", "b"]);
    expect(moveShelfMember(a, "b", 99).map((m) => m.instanceId)).toEqual(["a", "c", "b"]);
    expect(moveShelfMember(a, "b", 1)).toBe(a);
    expect(moveShelfMember(a, "zz", 0)).toBe(a);
  });

  it("对账幂等：剔除悬空成员，无变化返回原引用", () => {
    const a = M("a", "b", "c");
    const live = new Set(["a", "c"]);
    expect(reconcileShelfMembers(a, live)).toEqual(M("a", "c"));
    const once = reconcileShelfMembers(a, live);
    expect(reconcileShelfMembers(once, live)).toBe(once);
    expect(reconcileShelfMembers(a, new Set(["a", "b", "c"]))).toBe(a);
  });

  it("id 集合与画布可见集合：关掉环绕时成员渲染回画布", () => {
    expect(shelfMemberIdSet(M("a", "b"))).toEqual(new Set(["a", "b"]));
    expect(hiddenCanvasIds({ enabled: false, members: M("a") })).toEqual(new Set());
    expect(hiddenCanvasIds({ enabled: true, members: M("a") })).toEqual(new Set(["a"]));
  });

  it("dockOnly / hidden 类型不允许进环绕", () => {
    expect(canEnterShelf({ dockOnly: true })).toBe(false);
    expect(canEnterShelf({ hidden: true })).toBe(false);
    expect(canEnterShelf({})).toBe(true);
    expect(canEnterShelf(undefined)).toBe(false);
  });
});

describe("shelf-logic · 移回画布", () => {
  const rect = { x: 100, y: 100, w: 200, h: 160 };

  it("原位空闲时回原位（搬入从未改几何）", () => {
    expect(resolveReturnSpot(rect, [{ x: 400, y: 400, w: 100, h: 100 }], { w: 1280, h: 800 })).toEqual({
      x: 100,
      y: 100
    });
  });

  it("原位被占用时找最近的空位", () => {
    const spot = resolveReturnSpot(rect, [{ x: 100, y: 100, w: 200, h: 160 }], { w: 1280, h: 800 });
    expect(spot).not.toEqual({ x: 100, y: 100 });
    expect(rectsOverlap({ ...rect, ...spot }, { x: 100, y: 100, w: 200, h: 160 })).toBe(false);
  });

  it("越界坐标先钳回视口内（右侧留 40px 可抓握，与画布同口径）", () => {
    expect(resolveReturnSpot({ ...rect, x: 5000, y: -40 }, [], { w: 1280, h: 800 })).toEqual({ x: 1240, y: 0 });
  });

  it("贴边不算相交（x2 == x1 时不重叠）", () => {
    expect(rectsOverlap({ x: 0, y: 0, w: 10, h: 10 }, { x: 10, y: 0, w: 10, h: 10 })).toBe(false);
    expect(rectsOverlap({ x: 0, y: 0, w: 11, h: 10 }, { x: 10, y: 0, w: 10, h: 10 })).toBe(true);
  });
});

describe("shelf-logic · 扇排布局", () => {
  const base = {
    viewportW: 1920,
    viewportH: 1080,
    bx: 960,
    by: 520,
    radius: 280,
    cardW: 136,
    cardH: 94,
    count: 5,
    bottomInset: 40
  };

  /** 与渲染层同口径的「不叠卡」判定：卡是不旋转的矩形，任一轴投影间距过线即可。 */
  const assertNoOverlap = (slots: { x: number; y: number }[], w: number, h: number) => {
    for (let a = 0; a < slots.length; a++) {
      for (let b = a + 1; b < slots.length; b++) {
        const dx = Math.abs(slots[a].x - slots[b].x);
        const dy = Math.abs(slots[a].y - slots[b].y);
        if (dx < w - 1 && dy < h - 1) {
          throw new Error(
            `叠卡：#${a}/#${b} dx=${dx.toFixed(1)} dy=${dy.toFixed(1)}（要求 dx≥${w.toFixed(0)} 或 dy≥${h.toFixed(0)}）`
          );
        }
      }
    }
  };
  const assertInViewport = (slots: { x: number; y: number }[], w: number, h: number) => {
    const { viewportW, viewportH, bottomInset } = base;
    for (const s of slots) {
      expect(s.x).toBeGreaterThanOrEqual(SHELF_EDGE_PAD + w / 2 - 1);
      expect(s.x).toBeLessThanOrEqual(viewportW - SHELF_EDGE_PAD - w / 2 + 1);
      expect(s.y).toBeGreaterThanOrEqual(SHELF_EDGE_PAD + h / 2 - 1);
      expect(s.y).toBeLessThanOrEqual(viewportH - bottomInset - SHELF_EDGE_PAD - h / 2 + 1);
    }
  };

  it("屏中央 5 张：扇排落位，静止且不叠（这是默认形态）", () => {
    const l = fanLayout(base);
    expect(l.isGrid).toBe(false);
    expect(l.scale).toBe(1);
    expect(l.slots).toHaveLength(5);
    assertNoOverlap(l.slots, base.cardW, base.cardH);
    assertInViewport(l.slots, base.cardW, base.cardH);
  });

  it("不变量：任意球位 × 成员数都不叠、不出屏（四角/四边/居中 × 1–12）", () => {
    const spots: [number, number][] = [
      [960, 520],
      [90, 90],
      [1830, 90],
      [90, 980],
      [1830, 980],
      [960, 50],
      [1900, 520],
      [40, 520],
      [960, 1010],
      [480, 260],
      [1440, 780]
    ];
    for (const [bx, by] of spots) {
      for (let count = 1; count <= 12; count++) {
        const l = fanLayout({ ...base, bx, by, count });
        const w = base.cardW * l.scale,
          h = base.cardH * l.scale;
        expect(l.slots).toHaveLength(count);
        assertNoOverlap(l.slots, w, h);
        assertInViewport(l.slots, base.cardW, base.cardH);
        if (l.scale < 1) expect(l.scale).toBeGreaterThanOrEqual(l.isGrid ? GRID_SCALE_MIN : FAN_SCALE_MIN);
      }
    }
  });

  it("成员 9+ 直接网格绽放（不再挤弧）", () => {
    const l = fanLayout({ ...base, count: 9 });
    expect(l.isGrid).toBe(true);
    assertNoOverlap(l.slots, base.cardW * l.scale, base.cardH * l.scale);
  });

  it("球贴角：弧在角落撑不开时自动降级（缩卡保扇形或切网格），仍不叠不出屏", () => {
    const corner = fanLayout({ ...base, bx: 90, by: 90, count: 6 });
    const w = base.cardW * corner.scale,
      h = base.cardH * corner.scale;
    assertNoOverlap(corner.slots, w, h);
    assertInViewport(corner.slots, base.cardW, base.cardH);
    /* 降级路径要么缩卡保扇（≥0.8），要么网格——不允许更小的扇排。 */
    if (!corner.isGrid) expect(corner.scale).toBeGreaterThanOrEqual(FAN_SCALE_MIN);
  });

  it("小视口也不出屏：整块网格按可用空间收缩", () => {
    const l = fanLayout({ ...base, viewportW: 900, viewportH: 640, count: 12 });
    for (const s of l.slots) {
      expect(s.x).toBeGreaterThanOrEqual(SHELF_EDGE_PAD - 1);
      expect(s.x).toBeLessThanOrEqual(900 - SHELF_EDGE_PAD + 1);
      expect(s.y).toBeGreaterThanOrEqual(SHELF_EDGE_PAD - 1);
      expect(s.y).toBeLessThanOrEqual(640 - base.bottomInset - SHELF_EDGE_PAD + 1);
    }
    expect(l.scale).toBeLessThanOrEqual(1);
    expect(l.scale).toBeGreaterThanOrEqual(GRID_SCALE_MIN);
  });

  it("空成员 / 单成员：槽位表与成员数一致，单成员也能落位", () => {
    expect(fanLayout({ ...base, count: 0 }).slots).toEqual([]);
    const one = fanLayout({ ...base, count: 1 });
    expect(one.slots).toHaveLength(1);
    expect(Number.isFinite(one.slots[0].x)).toBe(true);
  });

  it("展开方向朝屏心；球在正中时给稳定默认（不随浮点摇摆）", () => {
    const left = fanLayout({ ...base, bx: 200, by: 520 });
    expect(left.slots.every((s) => s.x > 200)).toBe(true);
    const center = fanLayout({ ...base, bx: 960, by: 520 });
    const again = fanLayout({ ...base, bx: 960, by: 520 });
    expect(again.facing).toBe(center.facing);
  });

  it("锚点与球心互为逆运算：拖到哪就停在哪", () => {
    expect(anchorFromCenter(1920, 1080, 300, 400)).toEqual({ x: 300 / 1920, y: 400 / 1080 });
    expect(anchorFromCenter(1920, 1080, -50, 2000)).toEqual({ x: 0, y: 1 });
    expect(anchorFromCenter(0, 0, 10, 10)).toEqual({ x: 0, y: 0 });
  });

  it("展开面板：以卡片为中心铺开，钳进视口（贴边时向内收）", () => {
    const r = expandedRect({ cx: 500, cy: 400, w: 320, h: 240, viewportW: 1920, viewportH: 1080, bottomInset: 40 });
    expect(r).toEqual({ x: 340, y: 280, w: 320, h: 240 });
    const edge = expandedRect({ cx: 5, cy: 5, w: 320, h: 240, viewportW: 1920, viewportH: 1080, bottomInset: 40 });
    expect(edge.x).toBe(SHELF_EDGE_PAD);
    expect(edge.y).toBe(SHELF_EDGE_PAD);
    const bottom = expandedRect({
      cx: 900,
      cy: 1070,
      w: 320,
      h: 240,
      viewportW: 1920,
      viewportH: 1080,
      bottomInset: 40
    });
    expect(bottom.y + bottom.h).toBe(1080 - 40 - SHELF_EDGE_PAD);
    /* 组件比屏还大：压到可用区域，不溢出。 */
    const huge = expandedRect({ cx: 400, cy: 300, w: 4000, h: 3000, viewportW: 800, viewportH: 600, bottomInset: 0 });
    expect(huge.w).toBe(800 - SHELF_EDGE_PAD * 2);
    expect(huge.h).toBe(600 - SHELF_EDGE_PAD * 2);
  });

  it("位置比例钳位：越界与 NaN 都回落到合法区间", () => {
    expect(clampShelfPos(-2)).toBe(0);
    expect(clampShelfPos(3)).toBe(1);
    expect(clampShelfPos(0.42)).toBe(0.42);
    expect(clampShelfPos(Number.NaN)).toBe(0);
  });
});

describe("shelf-logic · 拖放命中", () => {
  const zone = { x: 100, y: 200, w: 64, h: 64 };

  it("点在矩形内（含边界）算命中，外面不算", () => {
    expect(pointInRect(120, 300, { ...zone, y: 280, h: 64 })).toBe(true);
    expect(pointInRect(100, 280, { ...zone, y: 280, h: 64 })).toBe(true);
    expect(pointInRect(164, 344, { ...zone, y: 280, h: 64 })).toBe(true);
    expect(pointInRect(99, 300, { ...zone, y: 280, h: 64 })).toBe(false);
    expect(pointInRect(120, 345, { ...zone, y: 280, h: 64 })).toBe(false);
    expect(pointInRect(165, 300, { ...zone, y: 280, h: 64 })).toBe(false);
  });
});
