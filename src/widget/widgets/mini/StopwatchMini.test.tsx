import { beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";

/**
 * StopwatchMini 回归（2026-10-17）：磁贴读配置——showCentis 决定是否显示百分秒。
 * 此前恒 `fmtStopwatch(elapsed, false)`，磁贴「配置」里的「显示百分秒」永远不生效。
 */
vi.mock("../../../lib/tauri", async (importOriginal) =>
  (await import("../../../test/tauri-mock")).tauriModuleMock(importOriginal, { isTauri: false })
);

import { StopwatchMini } from "./StopwatchMini";
import { saveWidgetConfig } from "../../widget-config";

const ID = "dock-tile-stopwatch";
const num = () => document.querySelector(".dock-mini-num")?.textContent;

beforeEach(() => {
  localStorage.clear();
  // 已暂停、累计 65 秒 → 01:05（.00）
  localStorage.setItem(
    `focus-desk.stopwatch.state.${ID}`,
    JSON.stringify({ running: false, startAt: 0, accumulated: 65_000, laps: [] })
  );
});

describe("StopwatchMini · 磁贴配置", () => {
  it("空配置回落 schema 默认 showCentis=true：显到百分秒", () => {
    render(<StopwatchMini instanceId={ID} active={false} />);
    expect(num()).toBe("01:05.00");
  });

  it("显式关掉 showCentis：只显 mm:ss", () => {
    saveWidgetConfig(ID, { showCentis: false });
    render(<StopwatchMini instanceId={ID} active={false} />);
    expect(num()).toBe("01:05");
  });

  it("showCentis=true：显到百分秒", () => {
    saveWidgetConfig(ID, { showCentis: true });
    render(<StopwatchMini instanceId={ID} active={false} />);
    expect(num()).toBe("01:05.00");
  });
});
