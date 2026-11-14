import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";

const hoisted = vi.hoisted(() => ({
  invoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(),
  handlers: new Map<string, (e: { payload: unknown }) => void>()
}));

vi.mock("./tauri", () => ({
  isTauri: () => true,
  invoke: hoisted.invoke
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: (event: string, handler: (e: { payload: unknown }) => void) => {
    hoisted.handlers.set(event, handler);
    return Promise.resolve(() => hoisted.handlers.delete(event));
  }
}));

import { __resetBrightnessForTest, subscribeBrightnessWrites, useBrightness } from "./brightness";

const MONITORS = [
  { key: "ddc:1", slot: 1, label: "外接屏", kind: "ddc", supported: false, current: null },
  { key: "wmi:0", slot: 0, label: "内置屏", kind: "internal", supported: true, current: 55 }
];

beforeEach(() => {
  __resetBrightnessForTest();
  hoisted.handlers.clear();
  hoisted.invoke.mockReset();
  hoisted.invoke.mockImplementation(async (cmd: string) => (cmd === "list_brightness_monitors" ? MONITORS : null));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("brightness store", () => {
  it("首个消费者枚举一次，多消费者共享同一份列表", async () => {
    const a = renderHook(() => useBrightness(true));
    const b = renderHook(() => useBrightness(true));
    await act(async () => {});
    expect(hoisted.invoke.mock.calls.filter(([cmd]) => cmd === "list_brightness_monitors")).toHaveLength(1);
    expect(a.result.current.monitors).toHaveLength(2);
    expect(b.result.current.monitors?.[1].key).toBe("wmi:0");
  });

  it("active=false 不安装、不拉取；翻 true 后加载", async () => {
    const { rerender, result } = renderHook(({ active }: { active: boolean }) => useBrightness(active), {
      initialProps: { active: false }
    });
    await act(async () => {});
    expect(hoisted.invoke).not.toHaveBeenCalled();
    expect(result.current.monitors).toBeNull();
    rerender({ active: true });
    await act(async () => {});
    expect(result.current.monitors).toHaveLength(2);
  });

  it("setValue 乐观值逐帧更新，IPC 120ms 合并 + 尾发，写入订阅同节拍", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const writes: [string, number][] = [];
    subscribeBrightnessWrites((key, value) => writes.push([key, value]));
    const { result } = renderHook(() => useBrightness(true));
    await act(async () => {});
    act(() => {
      result.current.setValue("wmi:0", 51);
      result.current.setValue("wmi:0", 52);
      result.current.setValue("wmi:0", 53);
      result.current.setValue("wmi:0", 54);
    });
    expect(result.current.values["wmi:0"]).toBe(54);
    const setCalls = () => hoisted.invoke.mock.calls.filter(([cmd]) => cmd === "set_brightness");
    expect(setCalls()).toHaveLength(1);
    expect(setCalls()[0]?.[1]).toEqual({ key: "wmi:0", value: 51 });
    expect(writes).toEqual([["wmi:0", 51]]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(130);
    });
    expect(setCalls()).toHaveLength(2);
    expect(setCalls()[1]?.[1]).toEqual({ key: "wmi:0", value: 54 });
    expect(writes).toEqual([
      ["wmi:0", 51],
      ["wmi:0", 54]
    ]);
  });

  it("写失败事件与 IPC reject 都进入 failed；reload 成功后清空", async () => {
    const { result } = renderHook(() => useBrightness(true));
    await act(async () => {});
    act(() => hoisted.handlers.get("brightness:write-failed")?.({ payload: { key: "ddc:1" } }));
    expect(result.current.failed.has("ddc:1")).toBe(true);

    hoisted.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "list_brightness_monitors") return MONITORS;
      throw new Error("write denied");
    });
    act(() => result.current.setValue("wmi:0", 40));
    await act(async () => {});
    expect(result.current.failed.has("wmi:0")).toBe(true);

    hoisted.invoke.mockImplementation(async (cmd: string) => (cmd === "list_brightness_monitors" ? MONITORS : null));
    act(() => result.current.reload());
    await act(async () => {});
    expect(result.current.failed.size).toBe(0);
    expect(result.current.values).toEqual({});
  });
});
