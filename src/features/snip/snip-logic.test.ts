import { describe, expect, it } from "vitest";
import {
  MIN_SELECTION,
  clampRect,
  hitTestCorner,
  moveRect,
  normalizeRect,
  rectContains,
  resizeRect,
  snipFileName,
  snipLayout
} from "./snip-logic";

/** 截图套件纯逻辑：框选矩形运算（归一/钳制/移动/角点缩放/命中/包含）。 */

describe("normalizeRect", () => {
  it("任意拖拽方向都归一为正向矩形", () => {
    expect(normalizeRect(10, 20, 30, 60)).toEqual({ x: 10, y: 20, w: 20, h: 40 });
    expect(normalizeRect(30, 60, 10, 20)).toEqual({ x: 10, y: 20, w: 20, h: 40 });
  });
});

describe("clampRect", () => {
  it("越界部分裁回视口", () => {
    expect(clampRect({ x: -5, y: -5, w: 100, h: 50 }, 1920, 1080)).toEqual({ x: 0, y: 0, w: 100, h: 50 });
    expect(clampRect({ x: 1900, y: 500, w: 100, h: 200 }, 1920, 1080)).toEqual({ x: 1900, y: 500, w: 20, h: 200 });
  });
});

describe("moveRect", () => {
  it("平移并钳制在视口内", () => {
    expect(moveRect({ x: 100, y: 100, w: 50, h: 50 }, 30, -200, 1920, 1080)).toEqual({ x: 130, y: 0, w: 50, h: 50 });
    expect(moveRect({ x: 100, y: 100, w: 50, h: 50 }, -500, 0, 1920, 1080)).toEqual({ x: 0, y: 100, w: 50, h: 50 });
  });
});

describe("resizeRect", () => {
  const r = { x: 100, y: 100, w: 100, h: 80 };
  it("拖东南角：西北角为锚", () => {
    expect(resizeRect(r, "se", 200, 200, 1920, 1080)).toEqual({ x: 100, y: 100, w: 100, h: 100 });
  });
  it("拖西北角反向穿过时翻转为正向矩形", () => {
    expect(resizeRect(r, "nw", 160, 160, 1920, 1080)).toEqual({ x: 160, y: 160, w: 40, h: 20 });
  });
});

describe("hitTestCorner / rectContains", () => {
  const r = { x: 100, y: 100, w: 100, h: 80 };
  it("四角命中（含容差）", () => {
    expect(hitTestCorner(r, 100, 100)).toBe("nw");
    expect(hitTestCorner(r, 200, 100)).toBe("ne");
    expect(hitTestCorner(r, 100, 180)).toBe("sw");
    expect(hitTestCorner(r, 200, 180)).toBe("se");
    expect(hitTestCorner(r, 105, 95)).toBe("nw");
    expect(hitTestCorner(r, 150, 140)).toBeNull();
  });
  it("包含判定含边界", () => {
    expect(rectContains(r, 150, 140)).toBe(true);
    expect(rectContains(r, 100, 100)).toBe(true);
    expect(rectContains(r, 99, 140)).toBe(false);
  });
});

describe("常量与文件名", () => {
  it("最小选区阈值合理（防误触）", () => {
    expect(MIN_SELECTION).toBeGreaterThanOrEqual(4);
  });
  it("文件名格式 截图_yyyyMMdd_HHmmss.png", () => {
    const name = snipFileName(new Date(2026, 8, 26, 14, 5, 9));
    expect(name).toBe("截图_20260926_140509.png");
  });
});

/**
 * FF-01：覆盖层三套坐标域换算。
 *
 * 2560×1440 @1.5× 的屏幕 → 逻辑 1706.67×960；界面缩放 125% 时布局域是
 * 1365.33×768（比逻辑小，因为 `html{zoom}` 渲染时会再乘 1.25）。旧实现把
 * 逻辑值直接写进 inline 宽高，等于把覆盖层放大 25%，右下被裁掉。
 */
describe("snipLayout —— 缩放下的覆盖层坐标域（FF-01）", () => {
  const near = (a: number, b: number) => expect(a).toBeCloseTo(b, 6);

  it("1920×1080 @1× / 界面缩放 100%：三域重合", () => {
    const l = snipLayout(1920, 1080, 1, 1);
    near(l.logicalW, 1920);
    near(l.layoutW, 1920);
    near(l.pxScale, 1);
  });

  it("界面缩放 125%：布局尺寸缩小到 1/1.25，换算系数乘 1.25", () => {
    const l = snipLayout(2560, 1440, 1.5, 1.25);
    near(l.logicalW, 2560 / 1.5); // 1706.67 逻辑 px
    near(l.layoutW, 2560 / 1.5 / 1.25); // 1365.33 布局 px
    near(l.layoutH, 1440 / 1.5 / 1.25); // 768 布局 px
    near(l.pxScale, 1.875);
    /* 关键恒等式：inline 宽高 × zoom 才是窗口的视觉宽；布局宽 × pxScale
       才是冻结帧的物理宽（导出一致性的来源）。 */
    near(l.layoutW * 1.25, l.logicalW);
    near(l.layoutW * l.pxScale, 2560);
  });

  it("界面缩放 80%：布局尺寸放大到 1/0.8（不再留右下死区）", () => {
    const l = snipLayout(1366, 768, 1, 0.8);
    near(l.layoutW, 1366 / 0.8); // 1707.5 布局 px
    near(l.layoutH, 768 / 0.8); // 960 布局 px
    near(l.pxScale, 0.8);
    near(l.layoutW * 0.8, 1366);
    near(l.layoutH * l.pxScale, 768);
  });

  it("非法 scale / zoom 一律按 1 处理，且不让除零产生 Infinity", () => {
    const l = snipLayout(800, 600, 0, Number.NaN);
    near(l.layoutW, 800);
    near(l.layoutH, 600);
    near(l.pxScale, 1);
    expect(Number.isFinite(snipLayout(800, 600, -2, -1).layoutW)).toBe(true);
  });
});
