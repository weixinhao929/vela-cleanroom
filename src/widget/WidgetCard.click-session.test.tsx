/**
 * FC-08 回归：非编辑模式（或没有在途会话）的 pointerup 不做拖拽收尾。
 *
 * 背景（docs/issues-2026-10-24-global-review.md · FC-08）：非编辑模式单击卡片时
 * `drag.current` 为 null，但 onPointerUp 仍走 onDragEnd → 白减一次全局挂起计数
 * （resumeHitRects 在 0→0 时广播一次全量命中重采）、白写一次瞬态（合并高亮 /
 * dockDrag / 对齐参考线）并白跑一次布局提交。现在没有拖拽/缩放会话就直接早退。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fireEvent, render } from "@testing-library/react";

/** jsdom 没有 PointerEvent：没有它 fireEvent.pointerDown 会丢 clientX/Y。 */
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
const winWithPointer = window as unknown as { PointerEvent?: unknown };
if (!winWithPointer.PointerEvent) winWithPointer.PointerEvent = PointerEventPolyfill;
/* jsdom 也没有指针捕获 API（起拖时 onDragStart 会捕获指针）。 */
const elProto = Element.prototype as unknown as Record<string, unknown>;
if (typeof elProto.setPointerCapture !== "function") {
  elProto.setPointerCapture = () => {};
  elProto.releasePointerCapture = () => {};
  elProto.hasPointerCapture = () => false;
}

import { WidgetCard } from "./WidgetCard";
import { useWidgetStore, useWidgetUIStore, type WidgetInstance } from "./widget-store";

const instance = (over: Partial<WidgetInstance> = {}): WidgetInstance => ({
  id: "w-click",
  type: "clock",
  x: 100,
  y: 100,
  w: 320,
  h: 200,
  z: 1,
  ...over
});

const prev = {
  instances: useWidgetStore.getState().instances,
  editMode: useWidgetStore.getState().editMode,
  selectedId: useWidgetStore.getState().selectedId,
  selectedIds: useWidgetStore.getState().selectedIds,
  commitDragMove: useWidgetStore.getState().commitDragMove,
  clearDockDrag: useWidgetStore.getState().clearDockDrag,
  setMergeTargetId: useWidgetStore.getState().setMergeTargetId
};

const cardEl = () => document.querySelector<HTMLElement>('[data-widget-id="w-click"]')!;

/** 用计数包装替换收尾动作：非编辑单击不应触碰其中任何一个。 */
function spyEndActions() {
  const calls = { commitDragMove: 0, clearDockDrag: 0, setMergeTargetId: 0 };
  const st = useWidgetStore.getState();
  useWidgetStore.setState({
    commitDragMove: () => {
      calls.commitDragMove += 1;
      st.commitDragMove();
    },
    clearDockDrag: () => {
      calls.clearDockDrag += 1;
      st.clearDockDrag();
    },
    setMergeTargetId: (id) => {
      calls.setMergeTargetId += 1;
      st.setMergeTargetId(id);
    }
  });
  return calls;
}

describe("FC-08：单击卡片不做多余的拖拽收尾", () => {
  beforeEach(() => {
    useWidgetStore.setState({ instances: [instance()], editMode: false, selectedId: null, selectedIds: [] });
    useWidgetUIStore.setState({ dragPreview: {}, resizePreview: null });
  });

  afterEach(() => {
    useWidgetStore.setState(prev);
    useWidgetUIStore.setState({ dragPreview: {}, resizePreview: null, alignGuides: { xs: [], ys: [] } });
  });

  it("非编辑模式单击：不提交布局、不清 dockDrag、不写合并目标（早退）", () => {
    const calls = spyEndActions();
    const alignBefore = useWidgetUIStore.getState().alignGuides;
    render(<WidgetCard {...instance()} />);

    fireEvent.pointerDown(cardEl(), { button: 0, pointerId: 1, clientX: 120, clientY: 120 });
    fireEvent.pointerUp(cardEl(), { button: 0, pointerId: 1, clientX: 120, clientY: 120 });

    expect(calls).toEqual({ commitDragMove: 0, clearDockDrag: 0, setMergeTargetId: 0 });
    /* 对齐参考线对象引用都没换（此前空预览也会新建一份 {xs:[],ys:[]}）。 */
    expect(useWidgetUIStore.getState().alignGuides).toBe(alignBefore);
  });

  it("编辑模式真拖拽：收尾照旧执行（早退不吞会话）", () => {
    useWidgetStore.setState({ editMode: true });
    const calls = spyEndActions();
    render(<WidgetCard {...instance()} />);

    fireEvent.pointerDown(cardEl(), { button: 0, pointerId: 1, clientX: 120, clientY: 120 });
    /* 过启动阈值（3px）后才算拖拽会话。 */
    fireEvent.pointerMove(cardEl(), { pointerId: 1, clientX: 160, clientY: 160 });
    fireEvent.pointerUp(cardEl(), { pointerId: 1, clientX: 160, clientY: 160 });

    expect(calls.commitDragMove).toBe(1);
    expect(calls.setMergeTargetId).toBeGreaterThan(0);
  });
});
