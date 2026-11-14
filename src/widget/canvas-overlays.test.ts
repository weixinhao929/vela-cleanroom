import { describe, expect, it } from "vitest";
import {
  canvasOverlayReducer,
  initialCanvasOverlayState,
  OVERLAY_ESCAPE_ORDER,
  topCanvasOverlay,
  type CanvasOverlayState
} from "./canvas-overlays";

describe("canvas-overlays reducer", () => {
  const open = (id: CanvasOverlayState["open"]): CanvasOverlayState => ({ open: id });

  it("open 覆盖上一个浮层（同锚位互斥由单一 open 状态保证）", () => {
    const a = canvasOverlayReducer(initialCanvasOverlayState, { type: "open", id: "templates" });
    expect(a).toEqual(open("templates"));
    const b = canvasOverlayReducer(a, { type: "open", id: "history" });
    expect(b).toEqual(open("history"));
    const c = canvasOverlayReducer(b, { type: "open", id: "gallery" });
    expect(c).toEqual(open("gallery"));
  });

  it("open 同一项返回原状态（避免无谓重渲）", () => {
    const s = open("templates");
    expect(canvasOverlayReducer(s, { type: "open", id: "templates" })).toBe(s);
  });

  it("close 只关闭匹配项；关闭未打开项不动", () => {
    expect(canvasOverlayReducer(open("templates"), { type: "close", id: "templates" })).toEqual(open(null));
    const s = open("history");
    expect(canvasOverlayReducer(s, { type: "close", id: "templates" })).toBe(s);
  });

  it("toggle 往返：关闭态打开、打开态关闭", () => {
    const s1 = canvasOverlayReducer(initialCanvasOverlayState, { type: "toggle", id: "dockPanel" });
    expect(s1).toEqual(open("dockPanel"));
    const s2 = canvasOverlayReducer(s1, { type: "toggle", id: "dockPanel" });
    expect(s2).toEqual(open(null));
  });

  it("toggle 另一项等价于直接打开（自动收起当前项）", () => {
    const s = canvasOverlayReducer(open("templates"), { type: "toggle", id: "history" });
    expect(s).toEqual(open("history"));
  });

  it("dismiss-top 一次只退一层；空栈为空操作", () => {
    const s = open("dockPanel");
    expect(canvasOverlayReducer(s, { type: "dismiss-top" })).toEqual(open(null));
    expect(canvasOverlayReducer(initialCanvasOverlayState, { type: "dismiss-top" })).toBe(initialCanvasOverlayState);
  });

  it("close-all 清空当前浮层；已空时返回原状态", () => {
    expect(canvasOverlayReducer(open("gallery"), { type: "close-all" })).toEqual(open(null));
    expect(canvasOverlayReducer(initialCanvasOverlayState, { type: "close-all" })).toBe(initialCanvasOverlayState);
  });

  it("topCanvasOverlay 按退层表取栈顶", () => {
    for (const id of OVERLAY_ESCAPE_ORDER) expect(topCanvasOverlay(open(id))).toBe(id);
    expect(topCanvasOverlay(open(null))).toBeNull();
  });
});
