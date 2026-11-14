import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";
import { useVisibleRafLoop } from "./use-visible-raf";

/**
 * useVisibleRafLoop —— 秒表族共用的 rAF 生命周期壳（抽自 ClockWidget 内置
 * 秒表与 StopwatchWidget 各自手写的那一份）：
 *  - active 时入列，帧后自动续排；换 onFrame 引用不重启循环（ref 持最新闭包，
 *    不重复排帧）；
 *  - document.hidden / coveredTickGate() 时**不回调也不续排**，恢复可见由
 *    visibilitychange / covered 订阅重新入列；
 *  - active=false 或卸载取消挂起帧并摘监听。
 * jsdom 的 rAF 走 16ms interval，帧时机不可控——这里用队列桩自己驱动帧。
 */

/* 遮挡门可控：coveredTickGate 读 state，subscribeCoveredChange 在翻转时通知
   （hook 据此重新入列）。listenerCount 用于断言卸载摘监听。 */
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

/* rAF 桩：挂起帧进 queue，cancelAnimationFrame 记入 cancelled 并出队。 */
const raf = { queue: new Map<number, FrameRequestCallback>(), cancelled: [] as number[], nextId: 1 };
let hidden = false;

function Probe({ active, onFrame }: { active: boolean; onFrame: (now: number) => void }) {
  useVisibleRafLoop(active, onFrame);
  return null;
}

/** 取走当前挂起帧并执行（模拟浏览器一帧；回调内会续排下一帧）。 */
function runFrame(now: number) {
  const pending = [...raf.queue.values()];
  raf.queue.clear();
  for (const cb of pending) act(() => cb(now));
}

function fireVisibilityChange() {
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

beforeEach(() => {
  hidden = false;
  covered.state.occluded = false;
  raf.queue.clear();
  raf.cancelled.length = 0;
  raf.nextId = 1;
  /* jsdom 的 document.hidden 走 Document.prototype getter，这里用实例自有
     属性遮蔽（afterEach 删回原状）。 */
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    const id = raf.nextId++;
    raf.queue.set(id, cb);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    raf.cancelled.push(id);
    raf.queue.delete(id);
  });
});

afterEach(() => {
  delete (document as unknown as Record<string, unknown>).hidden;
  vi.unstubAllGlobals();
});

describe("useVisibleRafLoop", () => {
  it("active=true 排一帧并回调，帧后自动续排", () => {
    const frames: number[] = [];
    render(<Probe active onFrame={(now) => frames.push(now)} />);
    expect(raf.queue.size).toBe(1);
    runFrame(16);
    expect(frames).toEqual([16]);
    // 回调完续排下一帧（循环活着）。
    expect(raf.queue.size).toBe(1);
    runFrame(48);
    expect(frames).toEqual([16, 48]);
  });

  it("active=false 挂载不排帧", () => {
    render(<Probe active={false} onFrame={() => {}} />);
    expect(raf.queue.size).toBe(0);
  });

  it("换 onFrame 引用不重启循环：同一挂起帧，最新闭包生效", () => {
    const stale: number[] = [];
    const fresh: number[] = [];
    const view = render(<Probe active onFrame={(now) => stale.push(now)} />);
    const pending = [...raf.queue.keys()];
    expect(pending).toHaveLength(1);

    view.rerender(<Probe active onFrame={(now) => fresh.push(now)} />);
    // 未取消、未叠加：挂起帧还是同一个。
    expect([...raf.queue.keys()]).toEqual(pending);
    expect(raf.cancelled).toEqual([]);

    runFrame(16);
    expect(stale).toEqual([]);
    expect(fresh).toEqual([16]);
  });

  it("document.hidden 时不回调且不再排帧；恢复可见由 visibilitychange 续排", () => {
    hidden = true;
    const frames: number[] = [];
    render(<Probe active onFrame={(now) => frames.push(now)} />);
    // 挂载即入列（可见性在帧内判定，不在排帧时）。
    expect(raf.queue.size).toBe(1);

    runFrame(16);
    expect(frames).toEqual([]);
    // 被门拦下的一帧不再续排，队列清空即「停排」。
    expect(raf.queue.size).toBe(0);

    // 仍隐藏时的 visibilitychange 不算恢复。
    fireVisibilityChange();
    expect(raf.queue.size).toBe(0);

    hidden = false;
    fireVisibilityChange();
    expect(raf.queue.size).toBe(1);
    runFrame(32);
    expect(frames).toEqual([32]);
  });

  it("遮挡门开启时同样不回调、不续排；解除遮挡即续排（幂等，不重复排帧）", () => {
    covered.flip(true);
    const frames: number[] = [];
    render(<Probe active onFrame={(now) => frames.push(now)} />);

    runFrame(16);
    expect(frames).toEqual([]);
    expect(raf.queue.size).toBe(0);

    covered.flip(false);
    // covered 解封 + 可见：只排一帧（重复通知不叠加）。
    covered.flip(false);
    expect(raf.queue.size).toBe(1);
    runFrame(32);
    expect(frames).toEqual([32]);
    expect(raf.queue.size).toBe(1);
  });

  it("active 翻回 false：取消挂起帧并摘监听", () => {
    const frames: number[] = [];
    const view = render(<Probe active onFrame={(now) => frames.push(now)} />);
    const pending = [...raf.queue.keys()][0];
    expect(covered.listenerCount()).toBe(1);

    view.rerender(<Probe active={false} onFrame={(now) => frames.push(now)} />);
    expect(raf.cancelled).toContain(pending);
    expect(raf.queue.size).toBe(0);
    expect(covered.listenerCount()).toBe(0);

    // 监听已摘：后续可见性变化不再排帧。
    fireVisibilityChange();
    covered.flip(false);
    expect(raf.queue.size).toBe(0);
    expect(frames).toEqual([]);
  });

  it("卸载取消挂起帧并摘监听", () => {
    const frames: number[] = [];
    const view = render(<Probe active onFrame={(now) => frames.push(now)} />);
    const pending = [...raf.queue.keys()][0];

    view.unmount();
    expect(raf.cancelled).toContain(pending);
    expect(raf.queue.size).toBe(0);
    expect(covered.listenerCount()).toBe(0);
    expect(frames).toEqual([]);
  });
});
