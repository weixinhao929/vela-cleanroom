/**
 * C1 CanvasGesture：8 向缩放数学 + 指针手势会话。
 *
 * 锁四组行为（此前在 WidgetCard / GroupCard 各写一遍，改动无法同时对齐）：
 *  1. `resizeRect`：8 方向外推、网格吸附、左上边界、最小尺寸（w/n 侧连带改原点）；
 *  2. 会话阈值：未过 3px 不起会话、不起编辑会话、不落帧；
 *  3. 合帧：一帧多次 move 只回调一次 `onFrame`，取**最新**指针；
 *  4. 收尾：pointerup/pointercancel 提交（带落帧位移），Esc / editMode 翻假 /
 *     卸载丢弃；IME 组合期 Esc 放行；多指事件过滤。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";

const beginEditSession = vi.hoisted(() => vi.fn());
vi.mock("./edit-session", () => ({ beginEditSession }));

import { beginCanvasGesture, gestureCommits, resizeRect, useCanvasGesture } from "./canvas-gesture";

const snap = (v: number) => Math.round(v / 20) * 20;

describe("resizeRect（8 向缩放数学）", () => {
  const base = { rect: { x: 100, y: 100, w: 200, h: 120 }, min: { w: 80, h: 60 }, snap };

  it("e / s：只改宽高，原点不动（含网格吸附）", () => {
    const e = resizeRect({ ...base, handle: "e", dx: 33, dy: 0 });
    expect(e).toEqual({ x: 100, y: 100, w: 240, h: 120 });
    const s = resizeRect({ ...base, handle: "s", dx: 0, dy: 27 });
    expect(s).toEqual({ x: 100, y: 100, w: 200, h: 140 });
  });

  it("w / n：原点随边移动，右/下边固定", () => {
    const w = resizeRect({ ...base, handle: "w", dx: -33, dy: 0 });
    expect(w).toEqual({ x: 60, y: 100, w: 240, h: 120 });
    const n = resizeRect({ ...base, handle: "n", dx: 0, dy: -27 });
    expect(n).toEqual({ x: 100, y: 80, w: 200, h: 140 });
  });

  it("角手柄同时外推两个方向（nw / se）", () => {
    expect(resizeRect({ ...base, handle: "nw", dx: -21, dy: -19 })).toEqual({ x: 80, y: 80, w: 220, h: 140 });
    expect(resizeRect({ ...base, handle: "se", dx: 21, dy: 19 })).toEqual({ x: 100, y: 100, w: 220, h: 140 });
  });

  it("最小尺寸：w 侧缩到下限时原点内收，e 侧缩到下限时右缘固定", () => {
    /* w 边被推过右缘：右侧先被 sRight = max(snap(rawRight), sLeft) 跟上，
       随后最小宽兜底把原点内收到「右缘 − 最小宽」。 */
    const w = resizeRect({ ...base, handle: "w", dx: 400, dy: 0 });
    expect(w.w).toBe(80);
    expect(w.x).toBe(420);
    const e = resizeRect({ ...base, handle: "e", dx: -400, dy: 0 });
    expect(e.w).toBe(80);
    expect(e.x).toBe(100);
    const n = resizeRect({ ...base, handle: "n", dx: 0, dy: 400 });
    expect(n.h).toBe(60);
    expect(n.y).toBe(440); // 下缘被推过底缘后跟随，再按最小高内收
  });

  it("左上边界：不允许拖出 0（左/上缘钳到 0 后尺寸随之收缩）", () => {
    const nw = resizeRect({ ...base, handle: "nw", dx: -400, dy: -400 });
    expect(nw.x).toBe(0);
    expect(nw.y).toBe(0);
    expect(nw.w).toBe(300);
    expect(nw.h).toBe(220);
  });

  it("可注入自定义最小原点（编组/特殊容器的边界）", () => {
    const out = resizeRect({ ...base, handle: "nw", dx: -400, dy: -400, minX: 40, minY: 40 });
    expect(out.x).toBe(40);
    expect(out.y).toBe(40);
  });
});

describe("gestureCommits", () => {
  it("松手与系统取消提交，Esc / editMode / 卸载丢弃", () => {
    expect(gestureCommits("pointerup")).toBe(true);
    expect(gestureCommits("pointercancel")).toBe(true);
    expect(gestureCommits("escape")).toBe(false);
    expect(gestureCommits("edit-mode")).toBe(false);
    expect(gestureCommits("unmount")).toBe(false);
  });
});

describe("beginCanvasGesture", () => {
  /** 手动驱动的 rAF：合帧行为可断言且不依赖真实时钟。 */
  let frames: FrameRequestCallback[];
  const flush = () => {
    const list = frames.splice(0);
    for (const cb of list) cb(0);
  };
  const endSession = vi.fn();

  beforeEach(() => {
    frames = [];
    endSession.mockReset();
    beginEditSession.mockReset();
    beginEditSession.mockImplementation(() => ({ active: true, end: endSession }));
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb: FrameRequestCallback) => {
      frames.push(cb);
      return frames.length;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    document.documentElement.style.removeProperty("--ui-zoom");
  });

  const dragSpec = (over: Partial<Parameters<typeof beginCanvasGesture>[0]> = {}) => {
    const onEngage = vi.fn();
    const onFrame = vi.fn();
    const onEnd = vi.fn();
    const gesture = beginCanvasGesture({
      kind: "drag",
      start: { clientX: 100, clientY: 100, pointerId: 1 },
      threshold: 3,
      suspendHitRects: true,
      onEngage,
      onFrame,
      onEnd,
      ...over
    });
    return { gesture, onEngage, onFrame, onEnd };
  };

  it("未过阈值：不起会话、不挂起编辑会话、不落帧", () => {
    const { gesture, onEngage, onFrame, onEnd } = dragSpec();
    gesture.move({ clientX: 102, clientY: 101, pointerId: 1 });
    expect(gesture.engaged).toBe(false);
    expect(onEngage).not.toHaveBeenCalled();
    expect(beginEditSession).not.toHaveBeenCalled();
    flush();
    expect(onFrame).not.toHaveBeenCalled();
    gesture.end("pointerup");
    expect(onEnd).toHaveBeenCalledWith(expect.objectContaining({ engaged: false, reason: "pointerup", dx: 0, dy: 0 }));
  });

  it("越过阈值：起会话 + 挂起编辑会话（拖拽挂命中采集）→ 逐帧回调布局位移", () => {
    document.documentElement.style.setProperty("--ui-zoom", "1.25");
    const { gesture, onEngage, onFrame } = dragSpec();
    gesture.move({ clientX: 130, clientY: 100, pointerId: 1 });
    expect(gesture.engaged).toBe(true);
    expect(onEngage).toHaveBeenCalledTimes(1);
    expect(beginEditSession).toHaveBeenCalledWith({ suspendHitRects: true });
    /* 一帧多次 move 只回调一次，取最新指针。 */
    gesture.move({ clientX: 150, clientY: 125, pointerId: 1 });
    flush();
    expect(onFrame).toHaveBeenCalledTimes(1);
    expect(onFrame).toHaveBeenCalledWith({
      clientX: 150,
      clientY: 125,
      altKey: false,
      dx: 50 / 1.25,
      dy: 25 / 1.25
    });
    gesture.end("pointerup");
  });

  it("缩放会话按下即起（阈值 0）且不挂起命中采集", () => {
    const onEngage = vi.fn();
    const gesture = beginCanvasGesture({
      kind: "resize",
      start: { clientX: 10, clientY: 10 },
      suspendHitRects: false,
      onEngage,
      onFrame: vi.fn(),
      onEnd: vi.fn()
    });
    expect(gesture.engaged).toBe(true);
    expect(onEngage).toHaveBeenCalledTimes(1);
    expect(beginEditSession).toHaveBeenCalledWith({ suspendHitRects: false });
    gesture.end("pointerup");
    expect(endSession).toHaveBeenCalledTimes(1);
  });

  it("收尾取消挂起的帧：提交用最后一次**已落帧**的位移与最后指针", () => {
    const { gesture, onFrame, onEnd } = dragSpec();
    gesture.move({ clientX: 140, clientY: 100, pointerId: 1 });
    flush();
    onFrame.mockClear();
    /* 松手前又移了一下（帧未落）+ Alt：位移仍取已落帧，指针取松手处。 */
    gesture.move({ clientX: 260, clientY: 100, pointerId: 1 });
    gesture.end("pointerup", { clientX: 260, clientY: 100, altKey: true });
    expect(onFrame).not.toHaveBeenCalled();
    expect(onEnd).toHaveBeenCalledWith({
      reason: "pointerup",
      engaged: true,
      dx: 40,
      dy: 0,
      pointer: { clientX: 260, clientY: 100, altKey: true }
    });
    expect(endSession).toHaveBeenCalledTimes(1);
    /* end 幂等：重复调用不再触发回调 / 二次解挂。 */
    gesture.end("pointerup");
    expect(onEnd).toHaveBeenCalledTimes(1);
    expect(endSession).toHaveBeenCalledTimes(1);
  });

  it("Esc 取消（capture）→ 走丢弃路径；IME 组合期放行", () => {
    const { gesture, onEnd } = dragSpec();
    gesture.move({ clientX: 140, clientY: 100, pointerId: 1 });
    flush();
    /* FE-2：组合期 Esc 是「取消候选」，不得终止手势。 */
    const composing = new KeyboardEvent("keydown", { key: "Escape", bubbles: true });
    Object.defineProperty(composing, "isComposing", { value: true });
    window.dispatchEvent(composing);
    expect(onEnd).not.toHaveBeenCalled();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(onEnd).toHaveBeenCalledWith(expect.objectContaining({ reason: "escape", engaged: true }));
    expect(endSession).toHaveBeenCalledTimes(1);
    /* 结束后的 Esc 不再回调。 */
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it("多指：非本会话 pointerId 的 move / 结束前的事件被忽略", () => {
    const { gesture, onFrame } = dragSpec();
    gesture.move({ clientX: 400, clientY: 400, pointerId: 2 });
    expect(gesture.engaged).toBe(false);
    gesture.move({ clientX: 140, clientY: 100, pointerId: 1 });
    gesture.move({ clientX: 900, clientY: 900, pointerId: 2 });
    flush();
    expect(onFrame).toHaveBeenCalledWith(expect.objectContaining({ clientX: 140, clientY: 100, dx: 40, dy: 0 }));
    gesture.end("pointerup");
  });
});

describe("useCanvasGesture（会话持有 + 全局终结）", () => {
  const endSession = vi.fn();

  beforeEach(() => {
    endSession.mockReset();
    beginEditSession.mockReset();
    beginEditSession.mockImplementation(() => ({ active: true, end: endSession }));
  });

  const spec = (onEnd = vi.fn()) => ({
    kind: "drag" as const,
    start: { clientX: 100, clientY: 100 },
    threshold: 3,
    onFrame: vi.fn(),
    onEnd
  });

  it("editMode 翻假即丢弃在途会话（T-10 / Q-2）", () => {
    const { result, rerender } = renderHook(({ editMode }: { editMode: boolean }) => useCanvasGesture(editMode), {
      initialProps: { editMode: true }
    });
    const onEnd = vi.fn();
    act(() => result.current.begin(spec(onEnd)));
    act(() => result.current.current()?.move({ clientX: 140, clientY: 100 }));
    expect(result.current.current()).not.toBeNull();
    rerender({ editMode: false });
    expect(onEnd).toHaveBeenCalledWith(expect.objectContaining({ reason: "edit-mode", engaged: true }));
    expect(result.current.current()).toBeNull();
  });

  it("卸载即丢弃在途会话，并把编辑会话解挂", () => {
    const onEnd = vi.fn();
    const { result, unmount } = renderHook(() => useCanvasGesture(true));
    act(() => result.current.begin(spec(onEnd)));
    act(() => result.current.current()?.move({ clientX: 140, clientY: 100 }));
    unmount();
    expect(onEnd).toHaveBeenCalledWith(expect.objectContaining({ reason: "unmount" }));
    expect(endSession).toHaveBeenCalledTimes(1);
  });

  it("新手势取代旧手势：旧会话按丢弃收尾（不提交半截位移）", () => {
    const { result } = renderHook(() => useCanvasGesture(true));
    const first = vi.fn();
    act(() => result.current.begin(spec(first)));
    act(() => result.current.current()?.move({ clientX: 140, clientY: 100 }));
    const second = vi.fn();
    act(() => result.current.begin(spec(second)));
    expect(first).toHaveBeenCalledWith(expect.objectContaining({ reason: "escape" }));
    expect(second).not.toHaveBeenCalled();
    act(() => result.current.cancel("escape"));
    expect(second).toHaveBeenCalledWith(expect.objectContaining({ reason: "escape" }));
  });
});
