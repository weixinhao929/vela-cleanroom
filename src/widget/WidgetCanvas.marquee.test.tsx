/**
 * P3 框选失焦残留回归（WidgetCanvas）。
 *
 * 旧行为：框选只挂 `pointerup` / `pointercancel`。编辑模式拖框途中 Alt-Tab 到
 * 其它窗口再松手，`pointerup` 落在别处、永远不到达本窗口——监听器与 marquee
 * state 都留着；回到本窗后即使没按任何键，无按键的 `pointermove` 仍在更新
 * marquee，幽灵选框常驻并随鼠标伸缩（且此时不在拖拽态，用户完全无法解释）。
 *
 * 现在：拖框期间额外挂 window `blur` 与 document `visibilitychange`（转隐藏），
 * 走与 pointercancel 同一条对称清理路径；detach 时一并摘除。正常松手的命中
 * 选中 + 淡出退场保持不变。
 *
 * 环境要点同 WidgetCanvas.panels.test：jsdom 无 PointerEvent，需 polyfill（否则
 * fireEvent.pointerDown 只发裸 Event，`button` 丢失会被 onCanvasPointerDown
 * 早退）；预写布局键跳过默认种子播种。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { act, fireEvent, render, waitFor } from "@testing-library/react";

import { WidgetCanvas } from "./WidgetCanvas";
import { useWidgetStore, type WidgetInstance } from "./widget-store";

/** jsdom 没有 PointerEvent：没有它 fireEvent.pointerDown 只发裸 Event，button 丢失。 */
class PointerEventPolyfill extends MouseEvent {
  readonly pointerId: number;
  readonly pointerType: string;
  readonly isPrimary: boolean;
  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 1;
    this.pointerType = init.pointerType ?? "mouse";
    this.isPrimary = init.isPrimary ?? true;
  }
}

beforeAll(() => {
  const w = window as unknown as { PointerEvent?: unknown };
  if (!w.PointerEvent) w.PointerEvent = PointerEventPolyfill;
});

const LAYOUT_KEY = "focus-desk.screen.0.widgets.home.v1";

const mkInst = (id: string, over: Partial<WidgetInstance> = {}): WidgetInstance => ({
  id,
  type: "clock",
  x: 0,
  y: 0,
  w: 200,
  h: 120,
  z: 1,
  ...over
});
/** a 在 (0,0,200,120)，b 在 (300,0)：从 (0,0) 拖到 (250,150) 只命中 a。 */
const INSTANCES = [mkInst("a"), mkInst("b", { x: 300 })];

/** 模块加载时的 pristine store 快照：逐用例整包回滚（hydrate 会改 instances）。 */
const pristine = useWidgetStore.getState();

const marqueeEl = () => document.querySelector(".widget-marquee") as HTMLElement | null;

/** 挂载画布（编辑模式已在 beforeEach 置位，切一次视图确保 hydrate 后的闭包已提交）。 */
function mountCanvas() {
  const r = render(<WidgetCanvas />);
  const canvas = r.container.querySelector(".widget-canvas") as HTMLElement;
  expect(canvas).not.toBeNull();
  return { ...r, canvas };
}

describe("框选失焦残留（P3）", () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem(LAYOUT_KEY, JSON.stringify(INSTANCES));
    useWidgetStore.setState({ ...pristine, editMode: true, selectedIds: [] }, true);
  });
  afterEach(() => {
    useWidgetStore.setState(pristine, true);
    localStorage.clear();
  });

  it("拖框中窗口失焦（Alt-Tab）：框选被取消，回来后的 pointermove 不再画幽灵选框", async () => {
    const { canvas } = mountCanvas();
    fireEvent.pointerDown(canvas, { button: 0, clientX: 10, clientY: 10 });
    expect(marqueeEl()).not.toBeNull();

    // 拖框中：无按键的 pointermove 照常伸缩矩形（rAF 合帧，等一帧落地）。
    fireEvent.pointerMove(window, { clientX: 90, clientY: 70 });
    await act(async () => {});

    // Alt-Tab：本窗失焦 → 取消本轮框选（pointerup 永不回传）。
    fireEvent.blur(window);
    expect(marqueeEl()).toBeNull();

    // 回窗后鼠标移动：监听器已摘除，不会再长出新矩形。
    fireEvent.pointerMove(window, { clientX: 220, clientY: 180 });
    await act(async () => {});
    expect(marqueeEl()).toBeNull();
  });

  it("正常松手仍走原路径：命中选中 + 矩形淡出后退场（失焦监听不残留）", async () => {
    const { canvas } = mountCanvas();
    fireEvent.pointerDown(canvas, { button: 0, clientX: 0, clientY: 0 });
    expect(marqueeEl()).not.toBeNull();

    fireEvent.pointerUp(window, { clientX: 250, clientY: 150 });
    // 命中矩形内的实例被选中（只 a；b 在 300 起）。
    expect(useWidgetStore.getState().selectedIds).toEqual(["a"]);
    // 保留淡出定时器：先打 is-ending，再按时长卸载。
    expect(marqueeEl()?.className).toContain("is-ending");
    await waitFor(() => expect(marqueeEl()).toBeNull(), { timeout: 2000 });
  });
});
