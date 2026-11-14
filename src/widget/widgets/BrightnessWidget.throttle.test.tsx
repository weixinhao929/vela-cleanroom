/**
 * F4-09：亮度拖动期的 IPC / OSD 节流。
 *
 * 旧行为：滑条每帧回调 → 每帧一次 `set_brightness` invoke + 一次 `notifyOsd`。
 * Rust 只对硬件写做 300ms 重启式防抖，前端完全没节流，外接屏 DDC/CI 的一次写
 * 要几十毫秒，逐帧排队会让拖动越来越滞后。现在本地乐观值仍逐帧更新（跟手），
 * 只把真正发出去的 IPC/OSD 合并到 ~120ms 一次并尾随补发最后值。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  notifyOsd: vi.fn()
}));

vi.mock("../../lib/tauri", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../lib/tauri")>();
  return { ...mod, isTauri: () => true, invoke: (cmd: string, args?: unknown) => mocks.invoke(cmd, args) };
});

vi.mock("../../lib/osd-events", () => ({
  notifyOsd: (...args: unknown[]) => mocks.notifyOsd(...args)
}));

/* WakeSlider 是 motion + 指针驱动的手势组件，jsdom 里拖不动；这里换成原生
   range 输入，只验证「每帧回调 → IPC/OSD 被合并」这一层。 */
vi.mock("../../components/ui/M3Slider", () => ({
  M3Slider: ({ value, label, onChange }: { value: number; label?: string; onChange: (v: number) => void }) => (
    <input type="range" aria-label={label} value={value} onChange={(e) => onChange(Number(e.target.value))} />
  )
}));

import { BrightnessWidget } from "./BrightnessWidget";
import { __resetBrightnessForTest } from "../../lib/brightness";

const monitor = {
  key: "wmi:0",
  slot: 0,
  label: "内置屏",
  kind: "internal" as const,
  supported: true,
  current: 50
};

const setBrightnessCalls = () => mocks.invoke.mock.calls.filter(([cmd]) => cmd === "set_brightness");

beforeEach(() => {
  __resetBrightnessForTest();
  vi.useFakeTimers();
  mocks.invoke.mockReset();
  mocks.notifyOsd.mockReset();
  mocks.invoke.mockImplementation(async (cmd: string) => {
    if (cmd === "list_brightness_monitors") return [monitor];
    return null;
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("BrightnessWidget 拖动节流（F4-09）", () => {
  it("连续多帧拖动只发一次 IPC/OSD，停手后补发最后值", async () => {
    render(<BrightnessWidget />);
    await act(async () => {});

    const slider = screen.getByLabelText("内置屏");
    // 一帧内连续 4 次回调（模拟拖动采样）。
    for (const v of [51, 52, 53, 54]) {
      fireEvent.change(slider, { target: { value: String(v) } });
    }
    // 首帧立即发出，其余合并在窗口内等待。
    expect(setBrightnessCalls()).toHaveLength(1);
    expect(setBrightnessCalls()[0]?.[1]).toEqual({ key: "wmi:0", value: 51 });
    expect(mocks.notifyOsd).toHaveBeenCalledTimes(1);

    // 尾随补发：窗口到期后只补最后落点，不是中间每一帧。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(130);
    });
    expect(setBrightnessCalls()).toHaveLength(2);
    expect(setBrightnessCalls()[1]?.[1]).toEqual({ key: "wmi:0", value: 54 });
    expect(mocks.notifyOsd).toHaveBeenCalledTimes(2);
  });

  it("慢速拖动（每次间隔 > 窗口）逐次发送，不被过度合并", async () => {
    render(<BrightnessWidget />);
    await act(async () => {});
    const slider = screen.getByLabelText("内置屏");

    for (const v of [60, 70, 80]) {
      await act(async () => {
        fireEvent.change(slider, { target: { value: String(v) } });
        await vi.advanceTimersByTimeAsync(200);
      });
    }
    expect(setBrightnessCalls().map((c) => (c[1] as { value: number }).value)).toEqual([60, 70, 80]);
  });
});
