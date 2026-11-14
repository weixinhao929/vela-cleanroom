/**
 * P2-5 收尾：`useWidgetConfigValues` 的默认值补齐 / 损坏值回退 / 增量更新。
 *
 * 组件读默认值的唯一来源是 config-schemas；这里锁住「桌面卡片与设置页同径」
 * 的三个不变量：缺字段补 schema 默认、非法值回退、update 只落用户改动的键。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";

vi.mock("./use-tauri-event", () => ({ useTauriEvent: () => {} }));
vi.mock("../lib/tauri", async (importOriginal) =>
  (await import("../test/tauri-mock")).tauriModuleMock(importOriginal, {
    isTauri: true,
    invoke: vi.fn(async () => null)
  })
);

import { loadWidgetConfig, saveWidgetConfig, useWidgetConfigValues } from "./widget-config";

beforeEach(() => {
  localStorage.clear();
});
describe("useWidgetConfigValues", () => {
  it("缺失字段补 schema 默认值，schema 未覆盖的键原样保留", () => {
    saveWidgetConfig("values-w1", { futureKey: "keep" });
    const { result } = renderHook(() => useWidgetConfigValues("values-w1", "clock"));
    expect(result.current.config.showSeconds).toBe(true);
    expect(result.current.config.hour12).toBe(false);
    expect(result.current.config.dateStyle).toBe("auto");
    expect(result.current.config.futureKey).toBe("keep");
    // raw 保持用户写入原样（不含补出来的默认值）。
    expect(result.current.raw).toEqual({ futureKey: "keep" });
  });

  it("非法字段值回退到 schema 默认值", () => {
    saveWidgetConfig("values-w2", { hour12: "yes", showSeconds: 0, dateStyle: "nope" });
    const { result } = renderHook(() => useWidgetConfigValues("values-w2", "clock"));
    expect(result.current.config.hour12).toBe(false);
    expect(result.current.config.showSeconds).toBe(true);
    expect(result.current.config.dateStyle).toBe("auto");
  });

  it("update 只落改动的键，不清洗整包写回", () => {
    const { result } = renderHook(() => useWidgetConfigValues("values-w3", "clock"));
    act(() => result.current.update({ hour12: true }));
    expect(loadWidgetConfig("values-w3")).toEqual({ hour12: true });
    expect(result.current.config.hour12).toBe(true);
    // 未改动字段仍是 schema 默认（不是被固化进用户配置）。
    expect(result.current.config.showSeconds).toBe(true);
    expect(Object.keys(loadWidgetConfig("values-w3"))).toEqual(["hour12"]);
  });

  it("无 schema 的类型退化为自由键值对，不加默认值", () => {
    saveWidgetConfig("values-w4", { anything: 1 });
    const { result } = renderHook(() => useWidgetConfigValues("values-w4", "brightness"));
    expect(result.current.config).toEqual({ anything: 1 });
    expect(result.current.raw).toEqual({ anything: 1 });
  });
});
