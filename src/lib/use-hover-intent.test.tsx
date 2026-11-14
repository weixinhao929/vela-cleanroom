import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useHoverContainment, useHoverIntent, type HoverIntentOptions } from "./use-hover-intent";

const base = (over: Partial<HoverIntentOptions> = {}): HoverIntentOptions => ({
  openAfterMs: 300,
  graceMs: 1200,
  onOpen: vi.fn(),
  onClose: vi.fn(),
  ...over
});

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("useHoverIntent", () => {
  it("停留到点才打开；提前取消则不打开", () => {
    const onOpen = vi.fn();
    const { result } = renderHook(() => useHoverIntent(base({ onOpen })));
    act(() => result.current.armOpen());
    act(() => vi.advanceTimersByTime(299));
    expect(onOpen).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(onOpen).toHaveBeenCalledTimes(1);

    act(() => result.current.armOpen());
    act(() => result.current.cancelOpen());
    act(() => vi.advanceTimersByTime(500));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it("离开挂起收起；grace 内回到面上则取消", () => {
    const onClose = vi.fn();
    const { result } = renderHook(() => useHoverIntent(base({ onClose })));
    act(() => result.current.armClose());
    act(() => vi.advanceTimersByTime(1199));
    expect(onClose).not.toHaveBeenCalled();
    act(() => result.current.cancelClose());
    act(() => vi.advanceTimersByTime(1));
    expect(onClose).not.toHaveBeenCalled();
  });

  it("canClose 复核过期目标：目标已换则不收，且不进入冷却", () => {
    const onClose = vi.fn();
    let live: string | null = "a";
    const { result } = renderHook(() =>
      useHoverIntent(
        base({
          onClose,
          captureTarget: () => "a",
          canClose: (t) => t === live,
          rearmMs: 1500
        })
      )
    );
    act(() => result.current.armClose());
    live = "b";
    act(() => vi.advanceTimersByTime(1200));
    expect(onClose).not.toHaveBeenCalled();
    expect(result.current.isCoolingDown()).toBe(false);
  });

  it("收起成功后进入再武装冷却；冷却窗内不打开，冷却后重新挂起可打开", () => {
    const onOpen = vi.fn();
    const onClose = vi.fn();
    const { result } = renderHook(() => useHoverIntent(base({ onOpen, onClose, rearmMs: 1500 })));

    act(() => result.current.armClose());
    act(() => vi.advanceTimersByTime(1200));
    expect(onClose).toHaveBeenCalledTimes(1);

    act(() => result.current.armOpen());
    act(() => vi.advanceTimersByTime(300));
    expect(onOpen).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(1500));
    act(() => result.current.armOpen());
    act(() => vi.advanceTimersByTime(300));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it("canOpen 到点复核；holdOpen 在收起前拦下一轮", () => {
    const onOpen = vi.fn();
    const onClose = vi.fn();
    let ready = false;
    let holding = true;
    const { result } = renderHook(() =>
      useHoverIntent(base({ onOpen, onClose, canOpen: () => ready, holdOpen: () => holding }))
    );
    act(() => result.current.armOpen());
    act(() => vi.advanceTimersByTime(300));
    expect(onOpen).not.toHaveBeenCalled();
    ready = true;
    act(() => result.current.armOpen());
    act(() => vi.advanceTimersByTime(300));
    expect(onOpen).toHaveBeenCalledTimes(1);

    act(() => result.current.armClose());
    act(() => vi.advanceTimersByTime(1200));
    expect(onClose).not.toHaveBeenCalled();
    holding = false;
    act(() => result.current.armClose());
    act(() => vi.advanceTimersByTime(1200));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("captureTarget 为空时不挂收起计时器", () => {
    const onClose = vi.fn();
    const { result } = renderHook(() => useHoverIntent(base({ onClose, captureTarget: () => null })));
    act(() => result.current.armClose());
    act(() => vi.advanceTimersByTime(5000));
    expect(onClose).not.toHaveBeenCalled();
  });

  it("卸载撤销全部计时器", () => {
    const onOpen = vi.fn();
    const onClose = vi.fn();
    const { result, unmount } = renderHook(() => useHoverIntent(base({ onOpen, onClose })));
    act(() => {
      result.current.armOpen();
      result.current.armClose();
    });
    unmount();
    act(() => vi.advanceTimersByTime(5000));
    expect(onOpen).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("useHoverContainment", () => {
  it("面内移动撤销收起，面外移动重新挂起；holdOpen 时忽略外移", () => {
    const intent = { armClose: vi.fn(), cancelClose: vi.fn() };
    let holding = false;
    const inside = document.createElement("div");
    inside.setAttribute("data-surface", "");
    document.body.appendChild(inside);
    const outside = document.createElement("div");
    document.body.appendChild(outside);

    const { rerender } = renderHook(
      ({ enabled }) =>
        useHoverContainment(intent, {
          enabled,
          contains: (t) => !!(t as Element | null)?.closest?.("[data-surface]"),
          holdOpen: () => holding
        }),
      { initialProps: { enabled: true } }
    );

    act(() => {
      inside.dispatchEvent(new MouseEvent("pointermove", { bubbles: true }));
    });
    expect(intent.cancelClose).toHaveBeenCalledTimes(1);
    expect(intent.armClose).not.toHaveBeenCalled();

    act(() => {
      outside.dispatchEvent(new MouseEvent("pointermove", { bubbles: true }));
    });
    expect(intent.armClose).toHaveBeenCalledTimes(1);

    holding = true;
    act(() => {
      outside.dispatchEvent(new MouseEvent("pointermove", { bubbles: true }));
    });
    expect(intent.cancelClose).toHaveBeenCalledTimes(2);
    expect(intent.armClose).toHaveBeenCalledTimes(1);

    rerender({ enabled: false });
    inside.remove();
    outside.remove();
  });
});
