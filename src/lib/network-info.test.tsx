import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";

const hoisted = vi.hoisted(() => ({
  invoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>()
}));

vi.mock("./tauri", () => ({
  isTauri: () => true,
  invoke: hoisted.invoke
}));
vi.mock("./use-covered", () => ({
  coveredTickGate: () => false,
  subscribeCoveredChange: () => () => {}
}));

import { useNetworkAdapters, useTrafficDaily, useTrafficSummary } from "./network-info";

const ADAPTERS = [
  {
    name: "eth0",
    description: "Ethernet",
    if_type: "ethernet",
    oper_status: "up",
    link_mbps: 1000,
    mac: "aa",
    ips: ["10.0.0.2"],
    gateway: "10.0.0.1",
    dns: [],
    mtu: 1500,
    total_received: 1,
    total_transmitted: 2
  }
];
const SUMMARY = { day: "2026-11-03", today_rx: 10, today_tx: 20, month_rx: 30, month_tx: 40 };
const DAYS = [{ day: "2026-11-03", rx: 10, tx: 20 }];

type Resolve = (value: unknown) => void;

beforeEach(() => {
  hoisted.invoke.mockReset();
  hoisted.invoke.mockImplementation(async (cmd: string) => {
    if (cmd === "get_network_details") return ADAPTERS;
    if (cmd === "get_traffic_summary") return SUMMARY;
    if (cmd === "get_traffic_daily") return DAYS;
    return null;
  });
});

describe("network-info hooks", () => {
  it("useNetworkAdapters：active 后加载 + 手动 reload", async () => {
    const { result } = renderHook(() => useNetworkAdapters(true));
    await act(async () => {});
    expect(result.current.adapters).toHaveLength(1);
    act(() => result.current.reload());
    await act(async () => {});
    expect(hoisted.invoke.mock.calls.filter(([cmd]) => cmd === "get_network_details")).toHaveLength(2);
  });

  it("useTrafficSummary / useTrafficDaily：active 门控与轮询", async () => {
    vi.useFakeTimers();
    const summary = renderHook(() => useTrafficSummary(true, 20_000));
    const daily = renderHook(() => useTrafficDaily(true, 7, 20_000));
    await act(async () => {});
    expect(summary.result.current).toEqual(SUMMARY);
    expect(daily.result.current).toEqual(DAYS);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(hoisted.invoke.mock.calls.filter(([cmd]) => cmd === "get_traffic_summary").length).toBeGreaterThan(1);
    vi.useRealTimers();
  });

  it("inactive 不发起 IPC", async () => {
    renderHook(() => useTrafficSummary(false));
    renderHook(() => useNetworkAdapters(false));
    await act(async () => {});
    expect(hoisted.invoke).not.toHaveBeenCalled();
  });

  it("useNetworkAdapters：active 翻转后旧请求晚到不覆盖新数据", async () => {
    const pending: Resolve[] = [];
    hoisted.invoke.mockImplementation((cmd: string) => {
      if (cmd === "get_network_details") return new Promise<unknown>((resolve) => pending.push(resolve));
      return Promise.resolve(null);
    });
    const { result, rerender } = renderHook(({ active }: { active: boolean }) => useNetworkAdapters(active), {
      initialProps: { active: true }
    });
    expect(pending).toHaveLength(1);

    rerender({ active: false });
    rerender({ active: true });
    expect(pending).toHaveLength(2);

    // 第一次（旧代数）请求晚到：必须丢弃。
    await act(async () => pending[0](ADAPTERS.map((a) => ({ ...a, name: "stale" }))));
    expect(result.current.adapters).toBeNull();

    await act(async () => pending[1](ADAPTERS));
    expect(result.current.adapters).toEqual(ADAPTERS);
  });

  it("usePolled：active 翻转后旧请求晚到不覆盖新数据", async () => {
    const pending: Resolve[] = [];
    hoisted.invoke.mockImplementation((cmd: string) => {
      if (cmd === "get_traffic_summary") return new Promise<unknown>((resolve) => pending.push(resolve));
      return Promise.resolve(null);
    });
    const { result, rerender } = renderHook(({ active }: { active: boolean }) => useTrafficSummary(active), {
      initialProps: { active: true }
    });
    expect(pending).toHaveLength(1);

    rerender({ active: false });
    rerender({ active: true });
    expect(pending).toHaveLength(2);

    await act(async () => pending[0]({ ...SUMMARY, today_rx: 999 }));
    expect(result.current).toBeNull();

    await act(async () => pending[1](SUMMARY));
    expect(result.current).toEqual(SUMMARY);
  });
});
