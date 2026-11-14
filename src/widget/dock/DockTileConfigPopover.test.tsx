/**
 * P2（缩放弹层越界）：DockTileConfigPopover 的 fixed 弹层定位此前把锚点
 * （磁贴 gBCR ÷ uiZoom，布局单位）与 `window.innerWidth/innerHeight`（视觉 px）
 * 混用——界面缩放 >100% 时可用区域算大（弹层右/下越界被裁），<100% 时算小
 * （过度钳制）。口径参照 ShelfTypePicker / WidgetConfigPopoverInner：
 * 锚点与视口共用一个坐标系（布局单位，见 lib/ui-zoom 的 layoutViewport）。
 *
 * jsdom 无布局引擎：offsetWidth / gBCR 恒 0，本测试注入几何后断言内联
 * left/top（fixed 的 left/top 即布局单位）。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { render, waitFor } from "@testing-library/react";

import { DockTileConfigPopover } from "./DockTileConfigPopover";

/** 弹层实测尺寸（布局 px，注入给 offsetWidth/offsetHeight）。 */
const POP_W = 220;
const POP_H = 420;
/** jsdom 默认视口：1024 × 768（视觉 px，与 uiZoom 无关）。 */
const VIEW_W = 1024;
const VIEW_H = 768;

type Saved = { width?: PropertyDescriptor; height?: PropertyDescriptor };
let saved: Saved = {};

/** 只对弹层根节点返回注入尺寸（jsdom 的 offsetWidth 恒 0）。 */
function stubPopoverSize(size: { w: number; h: number }) {
  const onPop = (el: unknown) => el instanceof HTMLElement && el.classList.contains("dock-tile-cfg");
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
    configurable: true,
    get(this: HTMLElement) {
      return onPop(this) ? size.w : 0;
    }
  });
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return onPop(this) ? size.h : 0;
    }
  });
}

function setViewport(w: number, h: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: w });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: h });
}

function setZoom(z: number) {
  document.documentElement.style.setProperty("--ui-zoom", String(z));
}

/** 打开弹层并返回根节点（portal 到 body），等到定位落定。 */
async function openPopover(anchor: { x: number; y: number; w: number; h: number }) {
  render(<DockTileConfigPopover tile={{ id: "t1", type: "clock" }} anchor={anchor} open onClose={() => {}} />);
  return waitFor(() => {
    const pop = document.querySelector<HTMLElement>(".dock-tile-cfg");
    expect(pop).not.toBeNull();
    // 定位完成前 style 是兜底 -9999；等真实坐标落定。
    expect(pop!.style.left).not.toBe("-9999px");
    return pop!;
  });
}

beforeEach(() => {
  saved = {
    width: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth"),
    height: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight")
  };
  setViewport(VIEW_W, VIEW_H);
  stubPopoverSize({ w: POP_W, h: POP_H });
});

afterEach(() => {
  setZoom(1);
  if (saved.width) Object.defineProperty(HTMLElement.prototype, "offsetWidth", saved.width);
  if (saved.height) Object.defineProperty(HTMLElement.prototype, "offsetHeight", saved.height);
  document.documentElement.style.removeProperty("--ui-zoom");
});

describe("DockTileConfigPopover · 缩放感知的视口钳制（P2）", () => {
  /* anchor 是磁贴 gBCR 的**视觉**快照，组件内除以 uiZoom 后交给 placePopover；
     期望值按布局视口（innerWidth / z）手算，旧实现（视口用视觉 px）明显不同。 */

  it("z=1.6：右缘/下缘按布局视口钳制（弹层不再越界被裁）", async () => {
    setZoom(1.6);
    // 布局视口 640 × 480；锚点 = (625, 62.5, 62.5, 50)。
    const pop = await openPopover({ x: 1000, y: 100, w: 100, h: 80 });
    // 水平：max(10, 640 - 220 - 10) = 410（旧实现用 innerWidth=1024 → 546.25，右缘越界）。
    expect(pop.style.left).toBe("410px");
    // 垂直：上方放不下 → 翻下方，仍旧越界 → 贴底钳制 max(10, 480 - 420 - 10) = 50。
    expect(pop.style.top).toBe("50px");
    expect(pop.classList.contains("is-below")).toBe(true);
  });

  it("z=0.8：右缘/下缘不再过度钳制（可用区域按布局视口放大）", async () => {
    setZoom(0.8);
    // 布局视口 1280 × 960；锚点 = (1250, 925, 125, 75)。
    const pop = await openPopover({ x: 1000, y: 740, w: 100, h: 60 });
    // 水平：max(10, 1280 - 220 - 10) = 1050（旧实现用 innerWidth=1024 → 794，过度钳制）。
    expect(pop.style.left).toBe("1050px");
    // 垂直：上方放得下且不越界 → 不钳制：925 - 420 - 8 = 497（旧实现误钳到 338）。
    expect(pop.style.top).toBe("497px");
    expect(pop.classList.contains("is-below")).toBe(false);
  });

  it("z=1（对照）：行为不变，锚点居中并钳进视口", async () => {
    setZoom(1);
    const pop = await openPopover({ x: 1000, y: 100, w: 100, h: 80 });
    // 水平：1024 - 220 - 10 = 794；垂直：上方放不下 → 下方 188，且未越界。
    expect(pop.style.left).toBe("794px");
    expect(pop.style.top).toBe("188px");
  });
});
