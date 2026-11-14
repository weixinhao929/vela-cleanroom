import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";

const hoisted = vi.hoisted(() => ({
  invoke: vi.fn<(cmd: string) => Promise<unknown>>(),
  handlers: new Map<string, () => void>(),
  tauri: true
}));

vi.mock("./tauri", () => ({ isTauri: () => hoisted.tauri, invoke: hoisted.invoke }));
vi.mock("./use-tauri-event", () => ({
  useTauriEvent: (name: string, cb: () => void) => {
    hoisted.handlers.set(name, cb);
  }
}));

import { listMonitors, useMonitors } from "./monitors";
import type { MonitorInfo } from "./monitors";

const MONITORS: MonitorInfo[] = [
  { id: 1, name: "内置", x: 0, y: 0, width: 1920, height: 1080, scale: 1, is_primary: true }
];

type Resolve = (value: unknown) => void;

beforeEach(() => {
  hoisted.invoke.mockReset();
  hoisted.invoke.mockImplementation(async (cmd: string) => {
    if (cmd === "list_monitors") return MONITORS;
    return null;
  });
  hoisted.handlers.clear();
  hoisted.tauri = true;
});

describe("monitors", () => {
  it("listMonitors：返回枚举结果；非数组归一为空列表", async () => {
    await expect(listMonitors()).resolves.toEqual(MONITORS);
    hoisted.invoke.mockResolvedValueOnce(null);
    await expect(listMonitors()).resolves.toEqual([]);
  });

  it("浏览器模式不发起 IPC", async () => {
    hoisted.tauri = false;
    await expect(listMonitors()).resolves.toEqual([]);
    expect(hoisted.invoke).not.toHaveBeenCalled();
  });

  it("useMonitors：active 时首拉，monitors-changed 触发重拉", async () => {
    const { result } = renderHook(() => useMonitors(true));
    await act(async () => {});
    expect(result.current.monitors).toEqual(MONITORS);
    expect(hoisted.invoke).toHaveBeenCalledTimes(1);

    act(() => hoisted.handlers.get("monitors-changed")?.());
    await act(async () => {});
    expect(hoisted.invoke).toHaveBeenCalledTimes(2);
  });

  it("useMonitors：inactive 不发起 IPC", async () => {
    renderHook(() => useMonitors(false));
    await act(async () => {});
    expect(hoisted.invoke).not.toHaveBeenCalled();
  });

  it("useMonitors：active 翻转后旧请求晚到不覆盖新数据", async () => {
    const pending: Resolve[] = [];
    hoisted.invoke.mockImplementation(() => new Promise<unknown>((resolve) => pending.push(resolve)));
    const { result, rerender } = renderHook(({ active }: { active: boolean }) => useMonitors(active), {
      initialProps: { active: true }
    });
    expect(pending).toHaveLength(1);

    rerender({ active: false });
    rerender({ active: true });
    expect(pending).toHaveLength(2);

    await act(async () => pending[0]([{ ...MONITORS[0], name: "stale" }]));
    expect(result.current.monitors).toEqual([]);

    await act(async () => pending[1](MONITORS));
    expect(result.current.monitors).toEqual(MONITORS);
  });
});
