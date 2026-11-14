import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";

/**
 * FW2-05（P3）：蓝牙 `load(disposed)` 的 disposed 永远是调用方传的 false——
 * 卸载闭包里置 true 的那份从未被 load 看到。卸载后在途请求仍写 state，并在
 * 模块级断连基线上做 diff 与 sourceNotify（可能吞掉/误发系统通知）。
 * 改成 aliveRef 后：卸载即丢弃结果、不动基线。
 */
const mocks = vi.hoisted(() => ({
  invoke: vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>(),
  sourceNotify: vi.fn()
}));
vi.mock("../../lib/tauri", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../lib/tauri")>();
  return { ...mod, invoke: mocks.invoke, isTauri: () => true };
});
vi.mock("../../lib/notifications", () => ({ sourceNotify: mocks.sourceNotify }));

/* F4-10：遮挡门可控——coveredTickGate 读它，subscribeCoveredChange 在翻转时通知
   （组件据此立即补拉一次）。同时避免真实 use-covered 在 jsdom 下注册 Tauri 监听。 */
const covered = vi.hoisted(() => {
  const listeners = new Set<(occluded: boolean) => void>();
  return {
    state: { occluded: false },
    set(occluded: boolean) {
      this.state.occluded = occluded;
      for (const fn of [...listeners]) fn(occluded);
    },
    subscribe(fn: (occluded: boolean) => void) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    }
  };
});
vi.mock("../../lib/use-covered", () => ({
  coveredTickGate: () => covered.state.occluded,
  subscribeCoveredChange: (fn: (occluded: boolean) => void) => covered.subscribe(fn)
}));

import { BluetoothWidget } from "./BluetoothWidget";

type Device = { name: string; connected: boolean; device_type: string; battery: number | null };

function deferred<T>() {
  let resolve!: (v: T) => void;
  const p = new Promise<T>((res) => {
    resolve = res;
  });
  return { p, resolve };
}

const flush = () => act(async () => {});

/* jsdom 无 ResizeObserver（组件用它算环直径）：空实现即可。 */
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
globalThis.ResizeObserver = ResizeObserverStub as unknown as typeof ResizeObserver;

beforeEach(() => {
  localStorage.clear();
  mocks.invoke.mockReset();
  mocks.sourceNotify.mockClear();
  mocks.invoke.mockResolvedValue([]);
});

describe("BluetoothWidget 卸载存活标记（FW2-05）", () => {
  it("卸载后在途结果被丢弃：不更新断连基线、不误发通知", async () => {
    // 第一块：建立「Headset 已连接」的共享基线。
    mocks.invoke.mockResolvedValueOnce([{ name: "Headset", connected: true, device_type: "音频", battery: 80 }]);
    const first = render(<BluetoothWidget instanceId="bt-a" />);
    await flush();
    first.unmount();
    expect(mocks.sourceNotify).not.toHaveBeenCalled();

    // 第二块：请求在途时立刻卸载，随后结果回来（设备全没了）。
    const pending = deferred<Device[]>();
    mocks.invoke.mockReturnValueOnce(pending.p);
    const second = render(<BluetoothWidget instanceId="bt-b" />);
    second.unmount();
    await act(async () => {
      pending.resolve([]);
    });
    await flush();
    // 卸载后的响应不得参与 diff —— 否则会误推「蓝牙设备已断开 · Headset」。
    expect(mocks.sourceNotify).not.toHaveBeenCalled();

    // 对照：仍在挂载的实例拿到同样结果 → 正常推一次（证明基线未被伪装成空集）。
    mocks.invoke.mockResolvedValueOnce([]);
    const third = render(<BluetoothWidget instanceId="bt-c" />);
    await flush();
    expect(mocks.sourceNotify).toHaveBeenCalledTimes(1);
    expect(mocks.sourceNotify.mock.calls[0][2]).toBe("Headset");
    third.unmount();
  });
});

/* F4-10：轮询门并上 coveredTickGate()——层隐藏（Win32 hide，document 仍
   visible）与前台全屏遮挡时不该每 30s 枚举一次蓝牙设备；解除遮挡立即补拉。 */
describe("BluetoothWidget 遮挡门（F4-10）", () => {
  it("遮挡期间跳过轮询，解除遮挡补拉一次", async () => {
    vi.useFakeTimers();
    const view = render(<BluetoothWidget instanceId="bt-gate" />);
    await flush();
    const base = mocks.invoke.mock.calls.length;
    expect(base).toBeGreaterThan(0); // 挂载首拉不受门控

    covered.set(true);
    await act(async () => {
      vi.advanceTimersByTime(90_000); // 跨过 3 个 30s 周期
    });
    expect(mocks.invoke.mock.calls.length).toBe(base);

    covered.set(false);
    await flush();
    expect(mocks.invoke.mock.calls.length).toBe(base + 1);
    view.unmount();
    vi.useRealTimers();
  });
});
