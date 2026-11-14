import { beforeEach, describe, expect, it } from "vitest";
import { act, fireEvent, render } from "@testing-library/react";

/**
 * FW2-10（P3）：任务全览拖动时，setDragLive 已用 rAF 合帧，但 hitTest 仍在
 * pointermove 回调里同步对 5 列 + 全部卡片做 getBoundingClientRect，形成
 * 读-写-读的布局抖动（任务多时拖动掉帧）。现在几何命中也收进那一帧：
 * 一帧内多次 pointermove 只测量一次，落点判定与提交行为不变。
 */
import { useAppStore } from "../../store/app-store";
import type { Task } from "../../domain/schemas";
import { TaskOverview } from "./TaskOverview";

/* jsdom 没有 PointerEvent：fireEvent.pointer* 会退化成不带 clientX / button /
   pointerId 的 Event，组件的 `e.button !== 0` 直接早退。用 MouseEvent 派生一个
   最小实现，让指针事件携带组件真正读取的字段。 */
if (typeof (window as unknown as { PointerEvent?: unknown }).PointerEvent === "undefined") {
  class PointerEventPolyfill extends MouseEvent {
    pointerId: number;
    pointerType: string;
    isPrimary: boolean;
    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 0;
      this.pointerType = init.pointerType ?? "mouse";
      this.isPrimary = init.isPrimary ?? true;
    }
  }
  Object.defineProperty(window, "PointerEvent", { configurable: true, writable: true, value: PointerEventPolyfill });
}

const rect = (left: number, top: number, width: number, height: number): DOMRect =>
  ({
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    x: left,
    y: top,
    toJSON: () => ({})
  }) as DOMRect;

const atHour = (dayOffset: number, hour: number): string => {
  const d = new Date();
  d.setDate(d.getDate() + dayOffset);
  d.setHours(hour, 0, 0, 0);
  return d.toISOString();
};

const task = (id: string, title: string, dueAt: string): Task => ({
  id,
  title,
  completed: false,
  createdAt: new Date().toISOString(),
  dueAt,
  priority: 0,
  tags: [],
  sortOrder: 0
});

/** 等一帧：排队的 rAF（拖动合帧）先跑，再冲掉它触发的 setState。 */
const nextFrame = () =>
  act(async () => {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  });

beforeEach(() => {
  localStorage.clear();
  /* 两列有卡：今天（index 1）一张、之后（index 2）一张。 */
  useAppStore.setState({
    tasks: [task("t-today", "今天的事", atHour(0, 23)), task("t-later", "明天的事", atHour(1, 23))]
  });
});

describe("TaskOverview 拖动命中改到 rAF 里做（FW2-10）", () => {
  it("一帧内多次 pointermove 只测量一轮；落点列高亮不变", async () => {
    const view = render(<TaskOverview instanceId="ko-drag" active />);
    const cols = Array.from(view.container.querySelectorAll<HTMLElement>(".ko-col"));
    const bodies = Array.from(view.container.querySelectorAll<HTMLElement>(".ko-col-body"));
    expect(cols).toHaveLength(5);
    expect(bodies).toHaveLength(5);

    /* 列几何：每列 200×400，横向排开（视觉坐标 = 布局坐标，uiZoom=1）。 */
    let colReads = 0;
    bodies.forEach((el, i) => {
      el.getBoundingClientRect = () => {
        colReads += 1;
        return rect(i * 200, 0, 180, 400);
      };
    });

    /* 卡片几何：列内纵向排列，每张 56 高。 */
    const cardIn = (bucketIndex: number) => {
      const cards = Array.from(bodies[bucketIndex].querySelectorAll<HTMLElement>(":scope > .ko-card"));
      cards.forEach((card, j) => {
        card.getBoundingClientRect = () => rect(bucketIndex * 200, j * 60, 180, 56);
      });
      return cards[0];
    };

    const source = cardIn(1);
    expect(source).toBeTruthy();

    fireEvent.pointerDown(source, { pointerId: 1, button: 0, clientX: 240, clientY: 20 });
    // 越过拾起阈值（起点 240,20 → 第一次移动 300,60）。
    fireEvent.pointerMove(source, { pointerId: 1, clientX: 300, clientY: 60 });
    await nextFrame();
    expect(view.container.querySelector(".ko")?.className).toContain("is-dragging");

    // 同一帧内连发 4 次 move（都在「之后」列 index 2 内）。
    colReads = 0;
    for (let k = 0; k < 4; k++) {
      fireEvent.pointerMove(source, { pointerId: 1, clientX: 420 + k, clientY: 120 + k });
    }
    // 还没到帧点：一次布局读取都不应发生在事件回调里。
    expect(colReads).toBe(0);
    await nextFrame();
    // 合帧后只跑一轮 hitTest（命中即 break：overdue → today → later 共 3 次列读取）。
    expect(colReads).toBeLessThanOrEqual(3);

    // 落点列高亮（「之后」= index 2），源列不再高亮。
    expect(cols[2].className).toContain("is-over");
    expect(cols[1].className).not.toContain("is-over");
    expect(view.container.querySelector(".ko-placeholder")).not.toBeNull();

    // 松手：命中结论沿用最后一次测量（不写库，只验证不抛错）。
    fireEvent.pointerUp(source, { pointerId: 1, clientX: 424, clientY: 124 });
    view.unmount();
  });
});
