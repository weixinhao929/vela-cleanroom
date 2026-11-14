/**
 * P1-6 回归：阈值滑条（走 `setExtraDebounced` 防抖路径）改完必须推到 Rust。
 *
 * 背景：`setExtra` 会调 `pushNetAlertsIfTouched`，而 `setExtraDebounced`
 * 只 `set` + `scheduleSave()`。ConnectionPage 的两个阈值滑条恰好走防抖路径，
 * 于是**界面数值与持久化都变了，Rust `TrafficRecorder` 仍用旧阈值**，要等
 * 重启水合才生效；开关（`netSpeedAlert`）走 `setExtra` 时推的还是旧阈值。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.fn(async (_cmd: string, _args?: unknown) => undefined);

vi.mock("../lib/tauri", () => ({
  isTauri: () => true,
  invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args)
}));

/** 动态导入：mock 必须先注册（模块级 import 会先于 vi.mock 的执行顺序）。 */
async function loadStore() {
  return await import("./settings-store");
}

describe("P1-6 网速/流量阈值推送", () => {
  afterEach(() => {
    vi.useRealTimers();
    invokeMock.mockClear();
  });

  it("setExtraDebounced 改阈值后推一次 set_net_alerts（且带新值）", async () => {
    vi.useFakeTimers();
    const { useSettingsStore } = await loadStore();
    invokeMock.mockClear();

    useSettingsStore.getState().setExtraDebounced({ netSpeedAlertMbps: 12 });
    // 尾随防抖：未到 300ms 不应发（拖动期间不刷 IPC）。
    expect(invokeMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(320);

    const calls = invokeMock.mock.calls.filter(([cmd]) => cmd === "set_net_alerts");
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toMatchObject({ speedMbps: 12 });
  });

  it("连续拖动只在末值推一次", async () => {
    vi.useFakeTimers();
    const { useSettingsStore } = await loadStore();
    invokeMock.mockClear();

    for (const v of [1, 5, 9, 20]) {
      useSettingsStore.getState().setExtraDebounced({ netSpeedAlertMbps: v });
      await vi.advanceTimersByTimeAsync(50);
    }
    await vi.advanceTimersByTimeAsync(320);

    const calls = invokeMock.mock.calls.filter(([cmd]) => cmd === "set_net_alerts");
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toMatchObject({ speedMbps: 20 });
  });

  it("与网速无关的 extra 字段不触发推送", async () => {
    vi.useFakeTimers();
    const { useSettingsStore } = await loadStore();
    invokeMock.mockClear();

    useSettingsStore.getState().setExtraDebounced({ recycleRetentionDays: 45 });
    await vi.advanceTimersByTimeAsync(400);
    expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "set_net_alerts")).toHaveLength(0);
  });
});

/**
 * P1-01：Rust 侧命令恒失败（`manage(Arc<..>)` 与 `State<NetAlertConfig>` 类型
 * 不一致）时，此前被空 `.catch(() => {})` 完全吞掉——用户看到「已保存」、
 * 实际零告警、日志里什么都没有。现在每会话首次失败必须 `console.warn` +
 * 落一条崩溃日志（诊断区可查）；后续失败保持静默，避免阈值滑条拖动时
 * 逐格刷屏。
 */
describe("P1-01 告警推送失败可见（每会话一次）", () => {
  /** 等动态 import + invoke reject + catch 全部落地（宏任务一拍）。 */
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it("invoke 拒绝：首失败 warn + logCrash 各一次，后续失败静默", async () => {
    // 失败锁存是模块级状态：刷新模块拿到一个干净「会话」。
    vi.resetModules();
    localStorage.clear();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "set_net_alerts") throw new Error("state not managed");
      return undefined;
    });
    try {
      const { pushNetAlerts, useSettingsStore } = await loadStore();
      const { getCrashLog } = await import("../lib/crash-log");
      const extra = useSettingsStore.getState().extra;

      pushNetAlerts(extra);
      await flush();
      await flush();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain("set_net_alerts");
      const crashes = () => getCrashLog().filter((e) => e.source === "settings:net-alerts");
      expect(crashes()).toHaveLength(1);
      expect(crashes()[0].message).toContain("state not managed");

      // 第二次失败（滑条下一格）：IPC 照发，但不再 warn / 不再写崩溃日志。
      pushNetAlerts(extra);
      await flush();
      await flush();
      expect(invokeMock.mock.calls.filter(([cmd]) => cmd === "set_net_alerts")).toHaveLength(2);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(crashes()).toHaveLength(1);
    } finally {
      warn.mockRestore();
      invokeMock.mockImplementation(async () => undefined);
    }
  });
});
