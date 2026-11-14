/**
 * 覆盖层键盘 / IME 契约（K1）单测。
 *
 * 守四条：组合期 Enter/Esc 一律让位；Esc 只关最内层（可显式让位给外层）；
 * 高亮下标钳制（空集 -1 / 收边不回绕）；焦点归还（已卸载 / 不可聚焦不抛错）。
 */
import { describe, expect, it, vi } from "vitest";
import { renderHook } from "@testing-library/react";

import {
  captureFocus,
  clampActiveIndex,
  createEscLayerStack,
  escLayers,
  isComposingEvent,
  restoreFocus,
  useEscLayer
} from "./overlay-keyboard";

/** jsdom 的 KeyboardEvent 构造器忽略 keyCode，这里按键补上（原生事件同形）。 */
function keyEvent(init: KeyboardEventInit & { keyCode?: number; isComposing?: boolean }): KeyboardEvent {
  const e = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  if (init.keyCode !== undefined) Object.defineProperty(e, "keyCode", { value: init.keyCode });
  if (init.isComposing !== undefined) Object.defineProperty(e, "isComposing", { value: init.isComposing });
  return e;
}

describe("isComposingEvent · 组合期判定唯一口径", () => {
  it("原生事件读 isComposing", () => {
    expect(isComposingEvent(keyEvent({ key: "Enter", isComposing: true }))).toBe(true);
    expect(isComposingEvent(keyEvent({ key: "Enter", isComposing: false }))).toBe(false);
  });

  it("React 合成事件读 nativeEvent（两种形态都给答案）", () => {
    const native = keyEvent({ key: "Enter", isComposing: true });
    expect(isComposingEvent({ nativeEvent: native })).toBe(true);
    expect(isComposingEvent({ nativeEvent: keyEvent({ key: "Enter", isComposing: false }) })).toBe(false);
    /* 合成事件自身的 isComposing 也要算（部分入口直接透传）。 */
    expect(isComposingEvent({ isComposing: true, nativeEvent: null })).toBe(true);
  });

  it("keyCode 229（输入法吞键）同样算组合期", () => {
    expect(isComposingEvent(keyEvent({ key: "Enter", keyCode: 229 }))).toBe(true);
    expect(isComposingEvent({ keyCode: 229 })).toBe(true);
    expect(isComposingEvent({ nativeEvent: { keyCode: 229 } })).toBe(true);
    expect(isComposingEvent(keyEvent({ key: "Enter", keyCode: 13 }))).toBe(false);
  });

  it("空值不抛错", () => {
    expect(isComposingEvent(null)).toBe(false);
    expect(isComposingEvent(undefined)).toBe(false);
    expect(isComposingEvent({})).toBe(false);
  });
});

describe("createEscLayerStack · 只关最内层", () => {
  it("一次 Esc 只给最上层；出栈后交回外层", () => {
    const stack = createEscLayerStack({ target: null });
    const outer = vi.fn();
    const inner = vi.fn();
    const outerHandle = stack.push(outer);
    const innerHandle = stack.push(inner);

    expect(stack.depth()).toBe(2);
    const e1 = keyEvent({ key: "Escape" });
    expect(stack.handle(e1)).toBe(true);
    expect(inner).toHaveBeenCalledTimes(1);
    expect(outer).not.toHaveBeenCalled();
    expect(e1.defaultPrevented).toBe(true);

    innerHandle.release();
    innerHandle.release(); // 幂等
    expect(stack.depth()).toBe(1);
    stack.handle(keyEvent({ key: "Escape" }));
    expect(outer).toHaveBeenCalledTimes(1);
    outerHandle.release();
    expect(stack.depth()).toBe(0);
    expect(stack.handle(keyEvent({ key: "Escape" }))).toBe(false);
  });

  it("组合期 Esc 不关任何层（取消候选词）", () => {
    const stack = createEscLayerStack({ target: null });
    const onEscape = vi.fn();
    stack.push(onEscape);
    expect(stack.handle(keyEvent({ key: "Escape", isComposing: true }))).toBe(false);
    expect(stack.handle(keyEvent({ key: "Escape", keyCode: 229 }))).toBe(false);
    expect(onEscape).not.toHaveBeenCalled();
    stack.handle(keyEvent({ key: "Escape" }));
    expect(onEscape).toHaveBeenCalledTimes(1);
    stack.clear();
  });

  it("非 Esc 键不进入分层", () => {
    const stack = createEscLayerStack({ target: null });
    const onEscape = vi.fn();
    stack.push(onEscape);
    expect(stack.handle(keyEvent({ key: "Enter" }))).toBe(false);
    expect(onEscape).not.toHaveBeenCalled();
    stack.clear();
  });

  it("返回 false 显式让位给外层", () => {
    const stack = createEscLayerStack({ target: null });
    const outer = vi.fn();
    const inner = vi.fn(() => false as const);
    stack.push(outer);
    stack.push(inner);
    stack.handle(keyEvent({ key: "Escape" }));
    expect(inner).toHaveBeenCalledTimes(1);
    expect(outer).toHaveBeenCalledTimes(1);
    stack.clear();
  });

  it("真实 window 监听：有层才挂、空栈摘除", () => {
    const stack = createEscLayerStack();
    const onEscape = vi.fn();
    /* 空栈时 window 上的 Esc 无人认领。 */
    window.dispatchEvent(keyEvent({ key: "Escape" }));
    expect(onEscape).not.toHaveBeenCalled();

    const handle = stack.push(onEscape);
    window.dispatchEvent(keyEvent({ key: "Escape" }));
    expect(onEscape).toHaveBeenCalledTimes(1);

    handle.release();
    window.dispatchEvent(keyEvent({ key: "Escape" }));
    expect(onEscape).toHaveBeenCalledTimes(1);
  });
});

describe("useEscLayer · 组件接线", () => {
  it("后挂载的层在上：Esc 只关内层", () => {
    const outer = vi.fn();
    const inner = vi.fn();
    const { rerender } = renderHook(
      ({ inner: hasInner }: { inner: boolean }) => {
        useEscLayer(true, outer);
        useEscLayer(hasInner, inner);
      },
      { initialProps: { inner: false } }
    );
    window.dispatchEvent(keyEvent({ key: "Escape" }));
    expect(outer).toHaveBeenCalledTimes(1);
    expect(inner).not.toHaveBeenCalled();

    rerender({ inner: true });
    window.dispatchEvent(keyEvent({ key: "Escape" }));
    expect(inner).toHaveBeenCalledTimes(1);
    expect(outer).toHaveBeenCalledTimes(1); // 外层未再被触发
    escLayers.clear();
  });

  it("active=false 不占层；组合期 Esc 全程让位", () => {
    const onEscape = vi.fn();
    const { rerender } = renderHook(({ active }: { active: boolean }) => useEscLayer(active, onEscape), {
      initialProps: { active: false }
    });
    window.dispatchEvent(keyEvent({ key: "Escape" }));
    expect(onEscape).not.toHaveBeenCalled();

    rerender({ active: true });
    window.dispatchEvent(keyEvent({ key: "Escape", isComposing: true }));
    expect(onEscape).not.toHaveBeenCalled();
    window.dispatchEvent(keyEvent({ key: "Escape" }));
    expect(onEscape).toHaveBeenCalledTimes(1);
    escLayers.clear();
  });
});

describe("clampActiveIndex · 高亮下标钳制", () => {
  it("空集回 -1（没有有效下标）", () => {
    expect(clampActiveIndex(0, 0)).toBe(-1);
    expect(clampActiveIndex(3, -1)).toBe(-1);
    expect(clampActiveIndex(3, Number.NaN)).toBe(-1);
  });

  it("越界收边、不回绕", () => {
    expect(clampActiveIndex(-5, 4)).toBe(0);
    expect(clampActiveIndex(9, 4)).toBe(3);
    expect(clampActiveIndex(2, 4)).toBe(2);
  });

  it("非有限数与小数：NaN 视为无下标，小数截断", () => {
    expect(clampActiveIndex(Number.NaN, 4)).toBe(-1);
    expect(clampActiveIndex(Number.POSITIVE_INFINITY, 4)).toBe(-1);
    expect(clampActiveIndex(1.9, 4)).toBe(1);
  });
});

describe("restoreFocus / captureFocus · 归还焦点", () => {
  it("正常归还并回报是否拿到焦点", () => {
    const host = document.createElement("div");
    const a = document.createElement("button");
    const b = document.createElement("button");
    host.append(a, b);
    document.body.append(host);

    a.focus();
    expect(captureFocus()).toBe(a);

    b.focus();
    expect(restoreFocus(a)).toBe(true);
    expect(document.activeElement).toBe(a);
    host.remove();
  });

  it("已卸载元素退化为不动、不抛错", () => {
    const el = document.createElement("button");
    document.body.append(el);
    el.remove();
    expect(restoreFocus(el)).toBe(false);
  });

  it("非元素 / 不可聚焦元素不抛错", () => {
    expect(restoreFocus(null)).toBe(false);
    expect(restoreFocus(undefined)).toBe(false);
    expect(restoreFocus({ focus: () => {} })).toBe(false);

    /* focus() 抛错（浏览器对隐藏/禁用元素的实现差异）不得打断关闭流程。 */
    const boom = document.createElement("button");
    document.body.append(boom);
    boom.focus = () => {
      throw new Error("not focusable");
    };
    expect(() => restoreFocus(boom)).not.toThrow();
    expect(restoreFocus(boom)).toBe(false);
    boom.remove();
  });

  it("captureFocus 在焦点落在 body 时返回 body（可判空语义交给调用方）", () => {
    expect(captureFocus()).not.toBeNull();
  });
});
