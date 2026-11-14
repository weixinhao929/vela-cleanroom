import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render } from "@testing-library/react";

/**
 * FW2-08（P3）：硬件监控的两处 60s 轮询（网络明细 / 今日收发，后者还查 DB）
 * 只判 isTauri()——桌面层常态隐藏时也每分钟各打一次 IPC。现在 load() 内
 * document.hidden 早退，visibilitychange 恢复可见时补拉一次。
 */
const mocks = vi.hoisted(() => ({ invoke: vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>() }));
vi.mock("../../lib/tauri", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../lib/tauri")>();
  return { ...mod, invoke: mocks.invoke, isTauri: () => true };
});
/* 广播订阅与本用例无关：置空帧，避免 listen/IPC 噪音（其余导出保留真实实现）。 */
vi.mock("../../lib/system-stats", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../lib/system-stats")>();
  return { ...mod, useSystemBroadcast: () => null, useNetRate: () => ({ fmt: (v: number) => `${v} B/s` }) };
});

/* F4-10：遮挡门可控——coveredTickGate 读它，subscribeCoveredChange 在翻转时通知
   （组件据此补拉一次）。同时避免真实 use-covered 在 jsdom 下注册 Tauri 监听。 */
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

import { HardwareWidget } from "./HardwareWidget";

let hidden = false;

const setHidden = (v: boolean) => {
  hidden = v;
};

const callsOf = (cmd: string) => mocks.invoke.mock.calls.filter((c) => c[0] === cmd).length;

const flush = () => act(async () => {});

beforeEach(() => {
  localStorage.clear();
  hidden = false;
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  mocks.invoke.mockReset();
  mocks.invoke.mockResolvedValue([]);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("HardwareWidget 不可见即免（FW2-08）", () => {
  it("隐藏时跳过轮询，恢复可见立即补拉（今日收发 + 展开的网络明细）", async () => {
    vi.useFakeTimers();
    setHidden(true);
    const view = render(<HardwareWidget instanceId="hw-hidden" />);
    // 展开网络卡片：明细轮询 effect 就位（隐藏状态下首拉也应被跳过）。
    const netCell = Array.from(view.container.querySelectorAll<HTMLElement>('[role="button"]')).find((el) =>
      (el.textContent ?? "").includes("网络")
    );
    expect(netCell).not.toBeUndefined();
    fireEvent.click(netCell!);
    await flush();

    setHidden(false);
    // 回到可见：先确认两条轮询都在跑（补拉一次）。
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    const trafficAfterVisible = callsOf("get_traffic_summary");
    const detailsAfterVisible = callsOf("get_network_details");
    expect(trafficAfterVisible).toBeGreaterThan(0);
    expect(detailsAfterVisible).toBeGreaterThan(0);

    // 隐藏后走过 3 个轮询周期：不再新增 IPC。
    setHidden(true);
    await act(async () => {
      vi.advanceTimersByTime(180_000);
    });
    expect(callsOf("get_traffic_summary")).toBe(trafficAfterVisible);
    expect(callsOf("get_network_details")).toBe(detailsAfterVisible);

    // 恢复可见 → 立即补拉一次（不等下一个 60s）。
    setHidden(false);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(callsOf("get_traffic_summary")).toBe(trafficAfterVisible + 1);
    expect(callsOf("get_network_details")).toBe(detailsAfterVisible + 1);
    view.unmount();
  });
});

/* F4-10：门并上 coveredTickGate()——层隐藏（Win32 hide，document 仍 visible）
   与前台全屏遮挡同属「看不见」，解除遮挡立即补拉一次。 */
describe("HardwareWidget 遮挡门（F4-10）", () => {
  it("遮挡期间跳过两条 60s 轮询，解除遮挡补拉", async () => {
    vi.useFakeTimers();
    covered.set(true);
    const view = render(<HardwareWidget instanceId="hw-covered" />);
    const netCell = Array.from(view.container.querySelectorAll<HTMLElement>('[role="button"]')).find((el) =>
      (el.textContent ?? "").includes("网络")
    );
    fireEvent.click(netCell!);
    await flush();
    const trafficBase = callsOf("get_traffic_summary");
    const detailBase = callsOf("get_network_details");

    await act(async () => {
      vi.advanceTimersByTime(180_000); // 3 个周期
    });
    expect(callsOf("get_traffic_summary")).toBe(trafficBase);
    expect(callsOf("get_network_details")).toBe(detailBase);

    covered.set(false);
    await flush();
    expect(callsOf("get_traffic_summary")).toBe(trafficBase + 1);
    expect(callsOf("get_network_details")).toBe(detailBase + 1);
    view.unmount();
  });
});
