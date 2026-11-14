/**
 * C2 条带重排（纯几何 + 会话状态机 + 收尾编排）。
 *
 * 此前没有 strip-reorder 的单测：三个宿主（岛磁贴 / 编组标签 / 应用栏图标）
 * 各写一遍从「冻结快照」到「flipReorder 落位」的链，改一处只测得到一处。
 * 这里锁：
 *  1. `reorderShifts` / `insertionBarX` / `contentOriginX` 的几何口径；
 *  2. `measureStrip` 的步长（布局单位）、内容原点（视觉 - 滚动）与不可重排退化；
 *  3. `createStripSession` 的状态迁移（跨槽位 / 进出条带 / holdOutside）；
 *  4. 滚动补偿对快照与插入位的联动；
 *  5. 吞点击的布尔口径与时间窗口径；
 *  6. `endStripSession` 的 commit / cancel 与 FLIP 编排顺序。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  contentOriginX,
  createStripClickSwallow,
  createStripSession,
  endStripSession,
  insertionBarX,
  measureStrip,
  pinStripSource,
  reorderShifts,
  stripFollowOffset,
  type StripSnapshot
} from "./strip-reorder";

const setZoom = (v: string | null) => {
  if (v === null) document.documentElement.style.removeProperty("--ui-zoom");
  else document.documentElement.style.setProperty("--ui-zoom", v);
};
afterEach(() => setZoom(null));

describe("reorderShifts", () => {
  it("向后跨：被跨过的元素左移一枚（含目标位，不含被拖者）", () => {
    const shifts = reorderShifts(4, 0, 2, 64, false);
    expect([...shifts.entries()]).toEqual([
      [1, -64],
      [2, -64]
    ]);
  });

  it("向前跨：被跨过的元素右移一枚（含目标位，不含被拖者）", () => {
    const shifts = reorderShifts(4, 3, 1, 64, false);
    expect([...shifts.entries()]).toEqual([
      [1, 64],
      [2, 64]
    ]);
  });

  it("原位不动：无位移项", () => {
    expect(reorderShifts(3, 1, 1, 64, false).size).toBe(0);
  });

  it("outside（拟移除）：from 之后的元素全部左移补位", () => {
    const shifts = reorderShifts(4, 1, 3, 64, true);
    expect([...shifts.entries()]).toEqual([
      [2, -64],
      [3, -64]
    ]);
  });
});

describe("insertionBarX", () => {
  const rects = [
    { left: 100, width: 60 },
    { left: 164, width: 60 },
    { left: 228, width: 60 }
  ];

  it("原位：被拖元素中心", () => {
    expect(insertionBarX(rects, 1, 1)).toBe(194);
  });

  it("向后：落位空槽贴被跨过的最后一枚右缘", () => {
    expect(insertionBarX(rects, 0, 2)).toBe(258);
  });

  it("向前：落位空槽从被跨过的第一枚左缘起", () => {
    expect(insertionBarX(rects, 2, 1)).toBe(194);
  });
});

describe("contentOriginX", () => {
  it("内容原点 = 容器左缘 − scrollLeft × zoom（视觉空间）", () => {
    expect(contentOriginX(200, 0, 1)).toBe(200);
    expect(contentOriginX(200, 50, 1.25)).toBe(137.5);
    /* 视觉减布局的旧偏差：scrollLeft × (1 − 1/zoom)。 */
    expect(contentOriginX(200, 50, 1.25) - (200 - 50)).toBeCloseTo(-12.5, 6);
  });
});

/** 造一排元素并给它们 gBCR 桩（视觉矩形）。 */
function makeStrip(lefts: number[], width = 60) {
  const els = lefts.map((left) => {
    const el = document.createElement("button");
    el.getBoundingClientRect = () => ({ left, top: 0, width, height: 32, right: left + width, bottom: 32 }) as DOMRect;
    return el;
  });
  return els;
}

describe("measureStrip", () => {
  it("冻结快照：others 去掉被拖者，步长折布局单位，原点折滚动", () => {
    setZoom("1.25");
    const els = makeStrip([100, 164, 228]);
    const container = document.createElement("div");
    container.scrollLeft = 40;
    Object.defineProperty(container, "getBoundingClientRect", {
      value: () => ({ left: 100, top: 0, width: 400, height: 40, right: 500, bottom: 40 }) as DOMRect
    });
    const snap = measureStrip({ elements: els, from: 1, container })!;
    expect(snap.rects).toHaveLength(3);
    /* others 与 rects 共享矩形对象（滚动补偿就地平移两者）。 */
    expect(snap.others[0]).toBe(snap.rects[0]);
    expect(snap.from).toBe(1);
    /* stride：视觉 (60 + gap 4) ÷ 1.25。 */
    expect(snap.stride).toBeCloseTo(64 / 1.25, 6);
    expect(snap.originX).toBeCloseTo(100 - 40 * 1.25, 6);
    expect(snap.zoom).toBeCloseTo(1.25, 6);
  });

  it("包裹层作原点、条带作滚动源（编组标签条口径）", () => {
    setZoom("1");
    const els = makeStrip([100, 164]);
    const strip = document.createElement("div");
    strip.scrollLeft = 20;
    const wrap = document.createElement("div");
    Object.defineProperty(wrap, "getBoundingClientRect", {
      value: () => ({ left: 90, top: 0, width: 400, height: 30, right: 490, bottom: 30 }) as DOMRect
    });
    const snap = measureStrip({ elements: els, from: 0, container: strip, origin: wrap })!;
    expect(snap.originX).toBe(70);
  });

  it("布局矩形（应用栏 offsetLeft 口径）：步长 = 宽 + 配置间距，zoom = 1", () => {
    const els = makeStrip([0, 44]);
    const snap = measureStrip({
      elements: els,
      from: 0,
      zoom: 1,
      originX: 0,
      measure: (_el, i) => ({ left: i * 44, width: 40 })
    })!;
    expect(snap.stride).toBe(44);
  });

  it("元素不足 2 枚 / from 越界 → 不可重排（null）", () => {
    expect(measureStrip({ elements: makeStrip([100]), from: 0 })).toBeNull();
    expect(measureStrip({ elements: makeStrip([100, 164]), from: 2 })).toBeNull();
    expect(measureStrip({ elements: makeStrip([100, 164]), from: -1 })).toBeNull();
  });
});

describe("createStripSession", () => {
  const snapshot = (over: Partial<StripSnapshot> = {}): StripSnapshot => {
    /* rects 与 others 必须**共享矩形对象**：会话的滚动补偿就地平移 rects。 */
    const from = over.from ?? 0;
    const rects = over.rects ?? [
      { left: 100, width: 60 },
      { left: 164, width: 60 },
      { left: 228, width: 60 }
    ];
    return {
      rects,
      others: rects.filter((_, i) => i !== from),
      from,
      stride: 64,
      originX: 100,
      zoom: 1,
      ...over
    };
  };

  const session = (over: Parameters<typeof createStripSession>[0] extends infer T ? Partial<T> : never = {}) =>
    createStripSession({
      snapshot: snapshot(),
      start: { x: 130, y: 20 },
      outside: (p) => p.y < 0 || p.y > 40,
      ...over
    });

  it("初始态：原位、不在条带外、空让位、竖条在最右槽中心", () => {
    const s = session();
    expect(s.state).toEqual({ from: 0, to: 0, outside: false });
    expect(s.shifts().size).toBe(0);
    /* 原位竖条 = 被拖元素中心 − 原点。 */
    expect(s.barX()).toBe(30);
  });

  it("跨槽位：to 变化触发 onChange，让位位移同为布局单位", () => {
    const onChange = vi.fn();
    const s = session({ onChange });
    /* 指针越过最后一枚（others 口径）中线 → 插到末尾（下标 2）。 */
    const changed = s.move({ x: 300, y: 20 });
    expect(changed).toBe(true);
    expect(s.state.to).toBe(2);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect([...s.shifts().entries()]).toEqual([
      [1, -64],
      [2, -64]
    ]);
    /* 同一槽位内继续移动：不再回调。 */
    expect(s.move({ x: 310, y: 22 })).toBe(false);
    expect(onChange).toHaveBeenCalledTimes(1);
    /* 竖条落在末尾空槽中心（布局偏移：rects[2] 右缘 − 半宽 − 原点）。 */
    expect(s.barX()).toBe(158);
  });

  it("拖出条带：outside=true、竖条隐藏、其余元素补位收拢", () => {
    const onChange = vi.fn();
    const s = session({ onChange });
    s.move({ x: 300, y: 20 });
    onChange.mockClear();
    expect(s.move({ x: 300, y: 200 })).toBe(true);
    expect(s.state.outside).toBe(true);
    expect(s.barX()).toBeNull();
    expect([...s.shifts().entries()]).toEqual([
      [1, -64],
      [2, -64]
    ]);
    /* 回到条带内：恢复插入位。 */
    expect(s.move({ x: 120, y: 20 })).toBe(true);
    expect(s.state.outside).toBe(false);
    expect(s.barX()).not.toBeNull();
  });

  it("holdOutside（应用栏口径）：拖出条带时全员原位、to 归位", () => {
    const s = session({ holdOutside: true });
    s.move({ x: 300, y: 20 });
    expect(s.state.to).toBe(2);
    s.move({ x: 300, y: 300 });
    expect(s.state).toEqual({ from: 0, to: 0, outside: true });
    expect(s.shifts().size).toBe(0);
  });

  it("onMove 逐次回调（跟手），与离散 onChange 互不重复", () => {
    const onMove = vi.fn();
    const onChange = vi.fn();
    const s = session({ onMove, onChange });
    s.move({ x: 131, y: 20 });
    s.move({ x: 132, y: 20 });
    expect(onMove).toHaveBeenCalledTimes(2);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("滚动补偿：快照矩形与内容原点同步平移（同一指针落到新槽位）", () => {
    const s = session();
    s.move({ x: 250, y: 20 });
    expect(s.state.to).toBe(1);
    const before = s.barX()!;
    /* 内容向右滚 32（布局 px，zoom=1）：矩形与原点的视觉 x 各左移 32。 */
    s.scrollBy(32);
    expect(s.snapshot.rects[0].left).toBe(68);
    expect(s.snapshot.originX).toBe(68);
    /* 矩形与原点同量平移 → 竖条仍在同一槽位。 */
    expect(s.barX()).toBe(before);
    /* 指针未动但槽位已相对左移：重新判定后落到最后一格。 */
    s.move({ x: 250, y: 20 });
    expect(s.state.to).toBe(2);
    expect(s.barX()).toBe(158);
  });

  it("滚动补偿按 zoom 折算（视觉 = 布局 × zoom）", () => {
    const s = session({ snapshot: snapshot({ zoom: 2 }) });
    s.scrollBy(10);
    expect(s.snapshot.rects[0].left).toBe(80);
    expect(s.snapshot.originX).toBe(80);
  });

  it("stripFollowOffset：跟手位移折成布局单位（幽灵 / 本体 translate）", () => {
    const s = session({ snapshot: snapshot({ zoom: 2 }) });
    expect(stripFollowOffset(s, { x: 150, y: 60 })).toEqual({ dx: 10, dy: 20 });
  });

  it("pinStripSource：把本体钉到跟手位（FLIP 的 First），可带幽灵缩放", () => {
    const source = document.createElement("button");
    const s = session({ snapshot: snapshot({ zoom: 2 }) });
    pinStripSource(source, s, { x: 150, y: 60 }, 1.04);
    expect(source.style.transform).toBe("translate3d(10px, 20px, 0) scale(1.04)");
    expect(source.style.transition).toBe("none");
  });
});

describe("createStripClickSwallow", () => {
  let swallow: ReturnType<typeof createStripClickSwallow>;
  beforeEach(() => {
    swallow = createStripClickSwallow();
  });

  it("布尔口径：标记后只吞一次", () => {
    swallow.mark();
    expect(swallow.consume()).toBe(true);
    expect(swallow.consume()).toBe(false);
  });

  it("时间窗口径：窗口内吞一次，过期后不再吞", () => {
    swallow.markFor(1000, 350);
    expect(swallow.consume(1200)).toBe(true);
    expect(swallow.consume(1250)).toBe(false);
    swallow.markFor(1000, 350);
    expect(swallow.consume(1400)).toBe(false);
  });

  it("reset 清空两种标记（新手势开始）", () => {
    swallow.mark();
    swallow.markFor(0, 10_000);
    swallow.reset();
    expect(swallow.consume(1)).toBe(false);
  });
});

describe("endStripSession", () => {
  const setup = () => {
    const container = document.createElement("div");
    const child = document.createElement("button");
    container.appendChild(child);
    const calls: string[] = [];
    return {
      container,
      calls,
      cleanup: () => calls.push("cleanup"),
      apply: () => calls.push("apply")
    };
  };

  it("提交：先清场再施加（FLIP 的 First 必须量在让位之前）", () => {
    const { container, calls, cleanup, apply } = setup();
    endStripSession({ commit: true, container, selector: "button", cleanup, apply });
    expect(calls).toEqual(["cleanup", "apply"]);
  });

  it("取消：只清场，不施加", () => {
    const { container, calls, cleanup, apply } = setup();
    endStripSession({ commit: false, container, selector: "button", cleanup, apply });
    expect(calls).toEqual(["cleanup"]);
  });

  it("无容器兜底：直接施加（关岛 / 容器已卸载）", () => {
    const { calls, cleanup, apply } = setup();
    endStripSession({ commit: true, container: null, selector: "button", cleanup, apply });
    expect(calls).toEqual(["cleanup", "apply"]);
  });
});
