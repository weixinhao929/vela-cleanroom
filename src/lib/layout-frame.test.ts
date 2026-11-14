/**
 * 布局坐标系门面（FC-05 的后继）：视觉 px ↔ 布局 px 的换算与视口配方。
 *
 * 这里锁四件事：
 *  1. `toLayout` / `toLayoutRect` 在 60% / 100% / 125% 三档缩放下除回正确值；
 *  2. `viewport()` 的三种来源（inner / visual / root）各自的口径，以及
 *     `insetBottom` 按**实测渲染比例**折算（任务栏 / 底边避让）；
 *  3. `contentOrigin` 把 `scrollLeft`（布局 px）正确折算进视觉原点；
 *  4. `originLimit` / `clampToViewport` 的取整与退化（元素比视口还大）。
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  clampToViewport,
  contentOrigin,
  contentOriginX,
  originLimit,
  toLayout,
  toLayoutRect,
  viewport,
  type Viewport
} from "./layout-frame";

const INNER_W = 1600;
const INNER_H = 900;

const setZoom = (v: string | null) => {
  if (v === null) document.documentElement.style.removeProperty("--ui-zoom");
  else document.documentElement.style.setProperty("--ui-zoom", v);
};

const setViewport = (w: number, h: number) => {
  Object.defineProperty(window, "innerWidth", { value: w, configurable: true, writable: true });
  Object.defineProperty(window, "innerHeight", { value: h, configurable: true, writable: true });
};

/** jsdom 没有 visualViewport：按用例注入 / 摘除。 */
const setVisualViewport = (w: number | null, h = 0) => {
  const w0 = window as unknown as { visualViewport?: unknown };
  if (w === null) {
    delete w0.visualViewport;
    return;
  }
  w0.visualViewport = { width: w, height: h > 0 ? h : w };
};

/** jsdom 的 offsetWidth/offsetHeight 恒为 0，按用例注入布局视口。 */
const fakeRoot = (w: number, h: number): HTMLElement => {
  const el = document.createElement("div");
  Object.defineProperty(el, "offsetWidth", { value: w, configurable: true });
  Object.defineProperty(el, "offsetHeight", { value: h, configurable: true });
  return el;
};

afterEach(() => {
  setZoom(null);
  setVisualViewport(null);
  setViewport(1024, 768);
});

describe("toLayout / toLayoutRect", () => {
  it("无缩放时恒等（测试环境 / 未应用主题）", () => {
    expect(toLayout(120)).toBe(120);
    expect(toLayout({ x: 120, y: 80 })).toEqual({ x: 120, y: 80 });
    expect(toLayoutRect({ left: 40, top: 20, width: 400, height: 200 })).toEqual({ x: 40, y: 20, w: 400, h: 200 });
  });

  it.each([
    ["0.6", 0.6],
    ["1.25", 1.25],
    ["1.6", 1.6]
  ])("zoom=%s：视觉 px ÷ zoom = 布局 px", (raw, z) => {
    setZoom(raw);
    expect(toLayout(600)).toBeCloseTo(600 / z, 6);
    expect(toLayout({ x: 600, y: 320 })).toEqual({ x: 600 / z, y: 320 / z });
    const rect = toLayoutRect({ left: 600, top: 320, width: 300, height: 200 });
    expect(rect.x).toBeCloseTo(600 / z, 6);
    expect(rect.y).toBeCloseTo(320 / z, 6);
    expect(rect.w).toBeCloseTo(300 / z, 6);
    expect(rect.h).toBeCloseTo(200 / z, 6);
  });
});

describe("viewport", () => {
  it("缺省 inner：布局视口 = innerWidth / zoom，scale = zoom", () => {
    setViewport(INNER_W, INNER_H);
    setZoom("1.25");
    const vp = viewport();
    expect(vp.w).toBeCloseTo(INNER_W / 1.25, 6);
    expect(vp.h).toBeCloseTo(INNER_H / 1.25, 6);
    expect(vp.scale).toBeCloseTo(1.25, 6);
  });

  it("source=visual：优先 visualViewport，缺失时退回 innerWidth", () => {
    setViewport(INNER_W, INNER_H);
    setZoom("1");
    expect(viewport({ source: "visual" }).w).toBe(INNER_W);
    setVisualViewport(1280, 720);
    const vp = viewport({ source: "visual" });
    expect(vp.w).toBe(1280);
    expect(vp.h).toBe(720);
  });

  it("source=root：布局视口取根节点 offset，scale = 视觉 ÷ 布局", () => {
    setViewport(1797, 1012);
    setVisualViewport(1280, 720);
    const root = fakeRoot(1600, 900);
    const vp = viewport({ source: "root", root, zoom: 1 });
    expect(vp.w).toBe(1600);
    expect(vp.h).toBe(900);
    /* 1280 / 1600 = 0.8：真实渲染比例来自实测，不是 --ui-zoom 的名义值。 */
    expect(vp.scale).toBeCloseTo(0.8, 6);
  });

  it("source=root：根节点尚未挂载时退回 layoutViewport 口径", () => {
    setViewport(INNER_W, INNER_H);
    /* 视觉视口与 innerWidth 同值（常态）：布局视口 = innerWidth / zoom，
       scale = 视觉 ÷ 布局 = zoom，与旧 readViewport 的兜底逐值一致。 */
    setVisualViewport(INNER_W, INNER_H);
    setZoom("0.8");
    const vp = viewport({ source: "root", root: null, zoom: 0.8 });
    expect(vp.w).toBeCloseTo(INNER_W / 0.8, 6);
    expect(vp.h).toBeCloseTo(INNER_H / 0.8, 6);
    expect(vp.scale).toBeCloseTo(0.8, 6);
  });

  it("insetBottom 是视觉 px：按 scale 折成布局 px 后扣掉（任务栏避让）", () => {
    setViewport(INNER_W, INNER_H);
    setZoom("0.8");
    const vp = viewport({ insetBottom: 80 });
    expect(vp.h).toBeCloseTo(INNER_H / 0.8 - 80 / 0.8, 6);
    /* 让位大于视口时不回绕成负数。 */
    expect(viewport({ insetBottom: 100_000 }).h).toBe(0);
  });
});

describe("contentOrigin", () => {
  it("内容原点 = 容器左缘 − scrollLeft × zoom（视觉空间）", () => {
    expect(contentOriginX(100, 0, 1.25)).toBe(100);
    expect(contentOriginX(100, 40, 1.25)).toBe(50);
    /* 旧实现「视觉减布局」的偏差正是 scrollLeft × (1 − 1/zoom)。 */
    expect(contentOriginX(100, 40, 1.25) - (100 - 40)).toBeCloseTo(-10, 6);
  });

  it("DOM 便利版读 gBCR 与 scrollLeft；容器缺失时退化为 0", () => {
    setZoom("1.25");
    const el = document.createElement("div");
    el.scrollLeft = 40;
    el.getBoundingClientRect = () => ({ left: 100, top: 0, width: 800, height: 40, right: 900, bottom: 40 }) as DOMRect;
    expect(contentOrigin(el)).toBe(50);
    expect(contentOrigin(null)).toBe(0);
  });
});

describe("originLimit / clampToViewport", () => {
  const vp: Viewport = { w: 1200, h: 800, scale: 1 };

  it("上界是布局视口减抓边留白，非负", () => {
    expect(originLimit(40, vp)).toEqual({ x: 1160, y: 760 });
    expect(originLimit(40, { w: 20, h: 10, scale: 1 })).toEqual({ x: 0, y: 0 });
  });

  it("钳到视口并按落盘口径取整；元素比视口大时退化为 0", () => {
    expect(clampToViewport({ x: 9999, y: 9999 }, { w: 300, h: 40 }, vp)).toEqual({ x: 900, y: 760 });
    expect(clampToViewport({ x: -40, y: -10 }, { w: 300, h: 40 }, vp)).toEqual({ x: 0, y: 0 });
    expect(clampToViewport({ x: 100, y: 100 }, { w: 4000, h: 2000 }, vp)).toEqual({ x: 0, y: 0 });
  });
});
