import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";
import { useVisibleInterval } from "./use-visible-interval";

/**
 * useVisibleInterval —— 周期采样族共用的定时器壳：
 *  - active 时立即补一拍，之后按周期回调；
 *  - document.hidden / coveredTickGate() 时停表，恢复时补一拍再继续；
 *  - active=false 或卸载清定时器并摘监听。
 */
const covered = vi.hoisted(() => {
  const listeners = new Set<(occluded: boolean) => void>();
  const state = { occluded: false };
  return {
    state,
    listenerCount: () => listeners.size,
    flip(occluded: boolean) {
      state.occluded = occluded;
      for (const fn of [...listeners]) fn(occluded);
    },
    subscribe(fn: (occluded: boolean) => void) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    }
  };
});
vi.mock("./use-covered", () => ({
  coveredTickGate: () => covered.state.occluded,
  subscribeCoveredChange: (fn: (occluded: boolean) => void) => covered.subscribe(fn)
}));

let hidden = false;

function Probe({ active, onTick }: { active: boolean; onTick: () => void }) {
  useVisibleInterval(active, 1000, onTick);
  return null;
}

function fireVisibilityChange() {
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

beforeEach(() => {
  hidden = false;
  covered.state.occluded = false;
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  delete (document as unknown as Record<string, unknown>).hidden;
});

describe("useVisibleInterval", () => {
  it("active=true 立即补一拍，之后按周期回调", () => {
    const ticks = vi.fn();
    render(<Probe active onTick={ticks} />);
    expect(ticks).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(1000));
    expect(ticks).toHaveBeenCalledTimes(2);
    act(() => vi.advanceTimersByTime(2000));
    expect(ticks).toHaveBeenCalledTimes(4);
  });

  it("active=false 不回调也不排定时器", () => {
    const ticks = vi.fn();
    render(<Probe active={false} onTick={ticks} />);
    act(() => vi.advanceTimersByTime(5000));
    expect(ticks).not.toHaveBeenCalled();
  });

  it("document.hidden 时停表，恢复可见补一拍并继续", () => {
    hidden = true;
    const ticks = vi.fn();
    render(<Probe active onTick={ticks} />);
    expect(ticks).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(3000));
    expect(ticks).not.toHaveBeenCalled();

    hidden = false;
    fireVisibilityChange();
    expect(ticks).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(1000));
    expect(ticks).toHaveBeenCalledTimes(2);
  });

  it("covered 时停表，解除遮挡补一拍并继续", () => {
    const ticks = vi.fn();
    render(<Probe active onTick={ticks} />);
    expect(ticks).toHaveBeenCalledTimes(1);

    act(() => covered.flip(true));
    act(() => vi.advanceTimersByTime(3000));
    expect(ticks).toHaveBeenCalledTimes(1);

    act(() => covered.flip(false));
    expect(ticks).toHaveBeenCalledTimes(2);
    act(() => vi.advanceTimersByTime(1000));
    expect(ticks).toHaveBeenCalledTimes(3);
  });

  it("卸载清定时器并摘监听", () => {
    const ticks = vi.fn();
    const view = render(<Probe active onTick={ticks} />);
    expect(ticks).toHaveBeenCalledTimes(1);
    const listeners = covered.listenerCount();

    view.unmount();
    act(() => vi.advanceTimersByTime(5000));
    expect(ticks).toHaveBeenCalledTimes(1);
    expect(covered.listenerCount()).toBe(listeners - 1);
  });

  it("换 onTick 引用不重启定时器：最新闭包生效", () => {
    const stale = vi.fn();
    const fresh = vi.fn();
    const view = render(<Probe active onTick={stale} />);
    expect(stale).toHaveBeenCalledTimes(1);
    view.rerender(<Probe active onTick={fresh} />);
    act(() => vi.advanceTimersByTime(1000));
    expect(stale).toHaveBeenCalledTimes(1);
    expect(fresh).toHaveBeenCalledTimes(1);
  });
});
