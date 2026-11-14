/**
 * P2（缩放弹层越界）：Dropdown 的 fixed 弹层定位此前把锚点（gBCR ÷ uiZoom，布局
 * 单位）与 `window.innerWidth/innerHeight`（视觉 px）混用——界面缩放 >100% 时
 * 算出的可用区域偏大（弹层右/下越界被 .tm-content 裁剪），<100% 时偏小（过度
 * 钳制、离边缘很远就贴边）。口径参照 ShelfTypePicker：锚点与视口共用一个
 * 坐标系（布局单位，见 lib/ui-zoom 的 layoutViewport）。
 *
 * jsdom 无布局引擎：gBCR / offsetWidth 恒 0，本测试显式注入几何后断言弹层的
 * 内联 left/top（fixed 的 left/top 就是布局单位，无需再换算）。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fireEvent, render, waitFor } from "@testing-library/react";

import { Dropdown } from "./shared";

/** 弹层实测尺寸（布局 px，注入给 offsetWidth/offsetHeight）。 */
const MENU_W = 220;
const MENU_H = 420;
/** jsdom 默认视口：1024 × 768（视觉 px，与 uiZoom 无关）。 */
const VIEW_W = 1024;
const VIEW_H = 768;

type Saved = { width?: PropertyDescriptor; height?: PropertyDescriptor };

let saved: Saved = {};

/** 只对弹层根节点返回注入尺寸（jsdom 的 offsetWidth 恒 0）。 */
function stubMenuSize(size: { w: number; h: number }) {
  const onMenu = (el: unknown) => el instanceof HTMLElement && el.classList.contains("tm-select-menu");
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
    configurable: true,
    get(this: HTMLElement) {
      return onMenu(this) ? size.w : 0;
    }
  });
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return onMenu(this) ? size.h : 0;
    }
  });
}

/** 注入触发器 gBCR（**视觉**坐标，界面缩放下 = 布局 × uiZoom）。 */
function stubTriggerRect(el: HTMLElement, rect: { left: number; top: number; width: number; height: number }) {
  el.getBoundingClientRect = () =>
    ({
      ...rect,
      x: rect.left,
      y: rect.top,
      right: rect.left + rect.width,
      bottom: rect.top + rect.height,
      toJSON: () => rect
    }) as DOMRect;
}

function setViewport(w: number, h: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: w });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: h });
}

function setZoom(z: number) {
  document.documentElement.style.setProperty("--ui-zoom", String(z));
}

/** 打开下拉并返回弹层根节点（portal 到 body）。 */
async function openDropdown(rect: { left: number; top: number; width: number; height: number }) {
  const { container } = render(
    <Dropdown
      value="a"
      options={[
        { id: "a", label: "甲" },
        { id: "b", label: "乙" }
      ]}
      onChange={() => {}}
    />
  );
  const trig = container.querySelector(".tm-dropdown") as HTMLElement;
  stubTriggerRect(trig, rect);
  fireEvent.click(trig);
  return waitFor(() => {
    const menu = document.querySelector<HTMLElement>(".tm-select-menu");
    expect(menu).not.toBeNull();
    // 定位完成前是 visibility:hidden + 无 left/top；等到位置落定再断言。
    expect(menu!.style.left).not.toBe("");
    return menu!;
  });
}

beforeEach(() => {
  saved = {
    width: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth"),
    height: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight")
  };
  setViewport(VIEW_W, VIEW_H);
  stubMenuSize({ w: MENU_W, h: MENU_H });
});

afterEach(() => {
  setZoom(1);
  if (saved.width) Object.defineProperty(HTMLElement.prototype, "offsetWidth", saved.width);
  if (saved.height) Object.defineProperty(HTMLElement.prototype, "offsetHeight", saved.height);
  document.documentElement.style.removeProperty("--ui-zoom");
});

describe("Dropdown · 缩放感知的视口钳制（P2）", () => {
  /* 布局视口 = innerWidth / z；触发器锚点 = gBCR / z。两组期望值都按
     layoutViewport 手算，旧实现（视口用视觉 px）会得到明显不同的数。 */

  it("z=1.6：右缘/下缘按布局视口钳制（弹层不再越界被裁）", async () => {
    setZoom(1.6);
    // 布局视口 640 × 480；锚点 = (625, 62.5, 62.5, 50)。
    const menu = await openDropdown({ left: 1000, top: 100, width: 100, height: 80 });
    // 水平：max(10, 640 - 220 - 10) = 410（旧实现用 innerWidth=1024 → 794，越界）。
    expect(menu.style.left).toBe("410px");
    // 垂直：上方放不下 → 翻下方，仍旧越界 → 贴底钳制 max(10, 480 - 420 - 10) = 50。
    expect(menu.style.top).toBe("50px");
    expect(menu.dataset.side).toBe("bottom");
  });

  it("z=0.8：右缘/下缘不再过度钳制（可用区域按布局视口放大）", async () => {
    setZoom(0.8);
    // 布局视口 1280 × 960；锚点 = (1250, 925, 125, 75)。
    const menu = await openDropdown({ left: 1000, top: 740, width: 100, height: 60 });
    // 水平：max(10, 1280 - 220 - 10) = 1050（旧实现用 innerWidth=1024 → 794，过度钳制）。
    expect(menu.style.left).toBe("1050px");
    // 垂直：上方放得下且不越界 → 不钳制：925 - 420 - 8 = 497（旧实现会误钳到 338）。
    expect(menu.style.top).toBe("497px");
    expect(menu.dataset.side).toBe("top");
  });

  it("z=1（对照）：行为不变，锚点居中并钳进视口", async () => {
    setZoom(1);
    const menu = await openDropdown({ left: 1000, top: 100, width: 100, height: 80 });
    // 水平：1024 - 220 - 10 = 794；垂直：上方放不下 → 下方 188，且未越界。
    expect(menu.style.left).toBe("794px");
    expect(menu.style.top).toBe("188px");
  });
});
