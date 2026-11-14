/**
 * 窗口对账触发器（window-reconcile）回归：
 * - 常规内容边沿走 1.2s 防抖（连续落盘只对账尾沿一次）；
 * - 「层级归属翻转」（immediate）**立即**对账——bottom 画布已按 alwaysOnTop
 *   过滤掉该组件、top 窗还没建出来，延后防抖期间组件在两层都不显示；
 * - 命令失败留痕，不再静默吞掉（现场要能区分「内容判定为无」与「命令被拒 /
 *   库读失败」）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), isTauri: true }));
vi.mock("../lib/tauri", () => ({
  isTauri: () => mocks.isTauri,
  invoke: mocks.invoke
}));

import { scheduleWidgetWindowReconcile } from "./window-reconcile";

describe("scheduleWidgetWindowReconcile", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.invoke.mockReset();
    mocks.invoke.mockResolvedValue(undefined);
    mocks.isTauri = true;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("默认走 1.2s 防抖：防抖窗口内不 invoke，到点只 invoke 一次", async () => {
    scheduleWidgetWindowReconcile();
    scheduleWidgetWindowReconcile();
    expect(mocks.invoke).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1199);
    expect(mocks.invoke).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
    expect(mocks.invoke).toHaveBeenCalledWith("reconcile_widget_windows");
  });

  it("immediate：跳过防抖立即对账，并取消在途的防抖定时器", async () => {
    scheduleWidgetWindowReconcile();
    scheduleWidgetWindowReconcile(true);
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
    // 在途的防抖定时器已被取消：再推进时间不会补发第二次。
    await vi.advanceTimersByTimeAsync(2000);
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
  });

  it("命令失败留痕（不再是静默 catch）", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.invoke.mockRejectedValue(new Error("untrusted window"));
    scheduleWidgetWindowReconcile(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("浏览器模式（非 Tauri）no-op", async () => {
    mocks.isTauri = false;
    scheduleWidgetWindowReconcile(true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(mocks.invoke).not.toHaveBeenCalled();
  });
});
