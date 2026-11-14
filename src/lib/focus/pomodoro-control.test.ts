import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 番茄钟控制态同步（M6）回归：
 *  - 只有「控制」变化才写库（纯走秒不产生写入）；
 *  - 应用远端快照期间不回推（sync-gate 的 pomodoro 作用域）；
 *  - 注销后不再推送。
 */

const calls = vi.hoisted(() => ({ writes: [] as unknown[] }));

vi.mock("../tauri", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../tauri")>();
  return { ...mod, isTauri: () => true };
});

vi.mock("./client", () => ({
  focusSetPomodoroControl: async (control: unknown) => {
    calls.writes.push(control);
  }
}));

import { startPomodoroControlSync } from "./pomodoro-control";
import { applyRemotePomodoroSnapshot, getPomodoroSyncSnapshot, useAppStore } from "../../store/app-store";
import { focusSegment } from "../../store/focus-segment";

function smokeSnapshot(overrides: Partial<ReturnType<typeof getPomodoroSyncSnapshot>> = {}) {
  return { ...getPomodoroSyncSnapshot(), ...overrides };
}

describe("startPomodoroControlSync", () => {
  beforeEach(() => {
    calls.writes.length = 0;
    focusSegment.clear();
    useAppStore.setState((s) => ({
      pomodoro: { ...s.pomodoro, isRunning: false, remainingSeconds: 1500, mode: "focus" }
    }));
  });

  afterEach(() => {
    focusSegment.clear();
  });

  it("本地控制变化写库一次；纯走秒（remainingSeconds）不写", async () => {
    const stop = startPomodoroControlSync();
    expect(calls.writes).toHaveLength(0);

    useAppStore.setState((s) => ({ pomodoro: { ...s.pomodoro, isRunning: true } }));
    await vi.waitFor(() => expect(calls.writes).toHaveLength(1));
    const written = calls.writes[0] as { pomodoro: { isRunning: boolean } };
    expect(written.pomodoro.isRunning).toBe(true);

    // 走秒只改 remainingSeconds：控制签名不含该字段，不得产生写入。
    useAppStore.setState((s) => ({ pomodoro: { ...s.pomodoro, remainingSeconds: 1400 } }));
    await new Promise((res) => setTimeout(res, 50));
    expect(calls.writes).toHaveLength(1);
    stop();
  });

  it("应用远端快照期间不回推（门闩生效）", async () => {
    const stop = startPomodoroControlSync();
    const remote = smokeSnapshot({
      pomodoro: { ...useAppStore.getState().pomodoro, isRunning: false, remainingSeconds: 900 },
      pausedAtMs: 1000
    });
    applyRemotePomodoroSnapshot(remote);
    await new Promise((res) => setTimeout(res, 50));
    expect(calls.writes).toHaveLength(0);
    stop();
  });

  it("注销后不再推送，也不留走秒定时器", async () => {
    const stop = startPomodoroControlSync();
    stop();
    useAppStore.setState((s) => ({ pomodoro: { ...s.pomodoro, mode: "shortBreak" } }));
    await new Promise((res) => setTimeout(res, 50));
    expect(calls.writes).toHaveLength(0);
  });
});
