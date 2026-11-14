/**
 * FC-05 回归：视口坐标系的单一事实源。
 *
 * 背景（docs/issues-2026-10-24-global-review.md · FC-05）：CSS zoom 下
 * `window.innerWidth/innerHeight` 是**视觉** px，而 `position:fixed` 的
 * left/top、画布几何、`offsetWidth` 是**布局** px；环绕球早已按「布局视口 =
 * innerWidth / zoom」换算，配置弹层 / 沉浸面板 / 穿透命中层却各用一套模型。
 * 本文件锁定两个入口的语义与数值，防止再次分叉。
 */
import { afterEach, describe, expect, it } from "vitest";
import { layoutViewport, uiZoom, visualViewport } from "./ui-zoom";

const setZoom = (v: string | null) => {
  if (v === null) document.documentElement.style.removeProperty("--ui-zoom");
  else document.documentElement.style.setProperty("--ui-zoom", v);
};
const setFit = (v: string | null) => {
  if (v === null) document.documentElement.style.removeProperty("--dpi-fit");
  else document.documentElement.style.setProperty("--dpi-fit", v);
};

afterEach(() => {
  setZoom(null);
  setFit(null);
});

describe("uiZoom / 视口换算（FC-05）", () => {
  it("--ui-zoom 缺省 / 非法值时按 1 处理（测试环境与未应用主题）", () => {
    setZoom(null);
    expect(uiZoom()).toBe(1);
    setZoom("0");
    expect(uiZoom()).toBe(1);
    setZoom("abc");
    expect(uiZoom()).toBe(1);
  });

  it.each([
    ["1", 1],
    ["1.25", 1.25],
    ["0.8", 0.8]
  ])("layoutViewport：zoom=%s 时布局视口 = innerWidth / zoom", (raw, z) => {
    setZoom(raw);
    expect(uiZoom()).toBe(z);
    const { w, h } = layoutViewport();
    expect(w).toBeCloseTo(window.innerWidth / z, 6);
    expect(h).toBeCloseTo(window.innerHeight / z, 6);
  });

  it.each([
    ["1", 1],
    ["1.25", 1.25],
    ["0.8", 0.8]
  ])("visualViewport：zoom=%s 时视觉视口就是 innerWidth/innerHeight 原值", (raw) => {
    setZoom(raw);
    const { w, h } = visualViewport();
    expect(w).toBe(window.innerWidth);
    expect(h).toBe(window.innerHeight);
  });

  it("--dpi-fit 与用户 zoom 相乘：待机卡 200% DPR 时补偿 0.75", () => {
    setZoom("0.95");
    setFit("0.75");
    expect(uiZoom()).toBeCloseTo(0.7125, 6);
    const layout = layoutViewport();
    /* 实际视口 1280，fit 0.75 → 布局视口 1797（= 150% 下的正常 1707 / 0.95）。 */
    expect(layout.w).toBeCloseTo(window.innerWidth / 0.7125, 6);
  });

  it("两套坐标同一模型：视觉 = 布局 × zoom（缩放 0.8 时布局视口更大）", () => {
    setZoom("0.8");
    const layout = layoutViewport();
    const visual = visualViewport();
    expect(layout.w * 0.8).toBeCloseTo(visual.w, 6);
    expect(layout.h * 0.8).toBeCloseTo(visual.h, 6);
    /* 放大到 125% 则相反：可用布局空间变小。 */
    setZoom("1.25");
    const zoomedIn = layoutViewport();
    expect(zoomedIn.w).toBeLessThan(visual.w);
  });
});
