/**
 * WebView2 DPR 卡死补偿（待机/锁屏唤醒）：实测窗口 150%、CSS 视口 1280×720
 * 时，布局视口会缩成 1280，右侧组件被挤出。这里钉住纯换算与 CSS 变量落点。
 */
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.fn();
vi.mock("../lib/tauri", async () =>
  (await import("../test/tauri-mock")).tauriModuleMock({
    isTauri: true,
    label: "widget-1",
    invoke: (...args: unknown[]) => invokeMock(...args)
  })
);

import { computeDpiFit, useDpiFit } from "./use-dpi-fit";

const setViewport = (w: number, h: number) => {
  Object.defineProperty(window, "innerWidth", { value: w, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: h, configurable: true });
};

const fitVar = () => document.documentElement.style.getPropertyValue("--dpi-fit");

describe("computeDpiFit", () => {
  it("正常 150%（1707×960）不补偿", () => {
    expect(computeDpiFit(1707, 960, 1707, 960)).toBe(1);
  });

  it("DPR 卡成 200%（1280×720）补偿 0.75", () => {
    expect(computeDpiFit(1280, 720, 1707, 960)).toBe(0.75);
  });

  it("视口缺失/非有限值回退 1", () => {
    expect(computeDpiFit(0, 0, 1707, 960)).toBe(1);
    expect(computeDpiFit(Number.NaN, 720, 1707, 960)).toBe(1);
  });

  it("只补偿视口变小方向：actual > expected 不放大", () => {
    expect(computeDpiFit(1722, 975, 1280, 720)).toBe(1);
  });
});

describe("useDpiFit", () => {
  const oldW = window.innerWidth;
  const oldH = window.innerHeight;

  beforeEach(() => {
    window.location.hash = "#screen=1";
    document.documentElement.style.removeProperty("--dpi-fit");
    invokeMock
      .mockReset()
      .mockResolvedValue([{ id: 1, name: "DISPLAY1", width: 2560, height: 1440, scale: 1.5, is_primary: true }]);
  });

  afterEach(() => {
    setViewport(oldW, oldH);
    window.location.hash = "";
    document.documentElement.style.removeProperty("--dpi-fit");
    invokeMock.mockReset();
  });

  it("实际视口 1280×720 / 应有 1707×960 → 写入 --dpi-fit=0.75；恢复后移除", async () => {
    setViewport(1280, 720);
    const { unmount } = renderHook(() => useDpiFit());
    await waitFor(() => expect(fitVar()).toBe("0.75"), { timeout: 3000 });

    setViewport(1707, 960);
    act(() => window.dispatchEvent(new Event("resize")));
    await waitFor(() => expect(fitVar()).toBe(""), { timeout: 3000 });
    unmount();
  });
});
