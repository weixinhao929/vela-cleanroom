/**
 * P1-06 回归：编辑工具条（拖拽把手 / resize 收边）的钳制上界必须是**布局**视口。
 *
 * 事故现场：`clamp` 把 `window.innerWidth`（视觉 px）当布局上界——125% 时上界
 * 多出 0.25×屏宽、160% 时上界超过布局宽，工具条（含「设置 / 退出编辑」）能被
 * 拖到完全在可视区外且本会话无复位入口；缩放 <100% 时右侧 / 底部留出拖不到
 * 的死区。本文件锁定 `usableViewport`（= layoutViewport 扣任务栏）与
 * `clampBarToViewport` 在 60% / 125% / 160% 三档下的数值。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { clampBarToViewport, usableViewport } from "./WidgetCanvas";

const INNER_W = 1920;
const INNER_H = 1080;
/** jsdom 的 window.screen 恒为 0×0 → 任务栏按 52px 兜底（与可用视口同款钳制）。 */
const TASKBAR_FALLBACK = 52;

const setZoom = (v: string | null) => {
  if (v === null) document.documentElement.style.removeProperty("--ui-zoom");
  else document.documentElement.style.setProperty("--ui-zoom", v);
};

const setViewport = (w: number, h: number) => {
  Object.defineProperty(window, "innerWidth", { value: w, configurable: true, writable: true });
  Object.defineProperty(window, "innerHeight", { value: h, configurable: true, writable: true });
};

beforeEach(() => {
  setViewport(INNER_W, INNER_H);
});

afterEach(() => {
  setZoom(null);
  setViewport(1024, 768);
});

/** 工具条尺寸（布局 px）：与 gBCR ÷ zoom 后的实际值同空间。 */
const BAR = { w: 300, h: 40 };

describe("P1-06 · 工具条钳制用布局视口", () => {
  it.each([
    ["0.6", 0.6, 3200],
    ["1.25", 1.25, 1536],
    ["1.6", 1.6, 1200]
  ])("zoom=%s：可用视口宽 = innerWidth / zoom，高度扣任务栏后再折算", (raw, z, layoutW) => {
    setZoom(raw);
    const vp = usableViewport();
    expect(vp.width).toBeCloseTo(layoutW, 6);
    // 任务栏读屏幕 px，与视口一起除回 zoom（旧实现直接减 innerHeight / 用视觉 px 当上界）。
    expect(vp.height).toBeCloseTo((INNER_H - TASKBAR_FALLBACK) / z, 6);
  });

  it.each([
    ["0.6", 0.6, 3200],
    ["1.25", 1.25, 1536],
    ["1.6", 1.6, 1200]
  ])("zoom=%s：往右下死拖，落点仍完整留在布局视口内", (raw, z, layoutW) => {
    setZoom(raw);
    const vp = usableViewport();
    const pos = clampBarToViewport(9999, 9999, BAR, vp);
    expect(pos.x).toBe(Math.round(layoutW - BAR.w));
    expect(pos.y).toBe(Math.round(vp.height - BAR.h));
    // 回归断言：上界不是视觉 px 的 innerWidth（旧实现会多算 1/zoom 倍）。
    expect(pos.x + BAR.w).toBeLessThanOrEqual(window.innerWidth / z);
  });

  it("缩放 160%：旧实现的上界会让工具条整体出屏（本实现贴住布局右缘）", () => {
    setZoom("1.6");
    const vp = usableViewport();
    const pos = clampBarToViewport(2000, 0, BAR, vp);
    // 布局右缘 1200 - 300 = 900；视觉上屏宽 1920、工具条视觉宽 480 → 900+480=1380 仍在屏内。
    expect(pos.x).toBe(900);
    expect((pos.x + BAR.w) * 1.6).toBeLessThanOrEqual(window.innerWidth);
  });

  it("缩放 60%：能拖到布局右缘（旧实现在右侧留下 1/zoom 的死区）", () => {
    setZoom("0.6");
    const vp = usableViewport();
    const pos = clampBarToViewport(3190, 0, BAR, vp);
    expect(pos.x).toBe(2900);
    // 视觉上 2900×0.6=1740 加工具条视觉宽 180 = 1920，恰好贴满屏宽。
    expect((pos.x + BAR.w) * 0.6).toBeCloseTo(window.innerWidth, 6);
  });

  it("左上越界钳到 0；工具条比视口还宽时上界退化为 0（不回绕成负数）", () => {
    setZoom("1");
    const vp = usableViewport();
    expect(clampBarToViewport(-40, -10, BAR, vp)).toEqual({ x: 0, y: 0 });
    expect(clampBarToViewport(100, 100, { w: 4000, h: 2000 }, vp)).toEqual({ x: 0, y: 0 });
  });
});
