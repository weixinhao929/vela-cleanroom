/**
 * 屏幕取色采样回归（F3-06）：
 * 桌面层是点穿窗口——指针离开本卡交互矩形后 WebView 收不到 `pointermove`，
 * 纯事件驱动采样会让预览冻结、Enter 确认取到陈旧色。取色会话内必须保留
 * 低频兜底采样（pointermove 只作加速信号）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render } from "@testing-library/react";

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(async (cmd: string) =>
    cmd === "pick_screen_color" ? { x: 12, y: 34, hex: "#123456" } : null
  )
}));
vi.mock("../../lib/tauri", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../lib/tauri")>();
  return { ...mod, isTauri: () => true, invoke: invokeMock };
});
/* 组件的配置读入走 useWidgetConfigValues（schema 清洗）：mock 里用真 schema
   清洗空配置，等价于「新装实例」的默认值。 */
vi.mock("../widget-config", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../widget-config")>();
  const { sanitizeWidgetConfig } = await import("../config-schemas");
  return {
    ...mod,
    useWidgetConfigValues: (_id: string, type: string) => ({
      config: sanitizeWidgetConfig(type, {}),
      raw: {},
      update: vi.fn()
    })
  };
});

import { ColorPickerWidget } from "./ColorPickerWidget";

const ID = "color-picker-ut";

beforeEach(() => {
  localStorage.clear();
  invokeMock.mockClear();
});
afterEach(() => vi.useRealTimers());

describe("F3-06：取色会话不依赖 pointermove", () => {
  it("没有任何 pointermove 也持续采样，预览跟着走", async () => {
    vi.useFakeTimers();
    const { container } = render(<ColorPickerWidget instanceId={ID} />);
    const pickBtn = container.querySelector<HTMLButtonElement>(".cp-pick-btn")!;
    expect(pickBtn).not.toBeNull();

    fireEvent.click(pickBtn);
    // 只推进时间，不派发任何指针事件（= 指针已经移到别的应用上）。
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });

    const samples = invokeMock.mock.calls.filter(([cmd]) => cmd === "pick_screen_color");
    expect(samples.length).toBeGreaterThan(1);
    expect(container.querySelector(".cp-pick-text")?.textContent).toContain("#123456");
  });
});
