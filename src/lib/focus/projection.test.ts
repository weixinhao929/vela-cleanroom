import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

/**
 * Focus 投影回归（M6）：单一权威下的全部一致性机制。
 *
 *  - 启动顺序：监听就绪后才拉快照（避免快照与监听之间漏事件）；
 *  - revision 连续才按切片采纳；重复 / 回退丢弃；
 *  - 缺号与 `reset` 都整量重拉快照。
 */

const state = vi.hoisted(() => ({
  handler: null as null | ((s: unknown) => void),
  unlisten: vi.fn(),
  snapshot: null as unknown,
  fetchCalls: 0
}));

vi.mock("../tauri", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../tauri")>();
  return { ...mod, isTauri: () => true, currentWindowLabel: () => "widget-0" };
});

vi.mock("./client", () => ({
  listenFocusState: async (handler: (s: unknown) => void) => {
    state.handler = handler;
    return state.unlisten;
  },
  fetchFocusSnapshot: async () => {
    state.fetchCalls += 1;
    return state.snapshot;
  },
  focusSetPomodoroControl: async () => {},
  focusSetPomodoroConfig: async () => {},
  focusSetHabits: async () => {}
}));

import { startFocusProjection } from "./projection";
import { useAppStore } from "../../store/app-store";
import type { FocusSnapshot } from "../../types/bindings/FocusSnapshot";

const task = (id: string, title = id) => ({
  id,
  title,
  completed: false,
  created_at: "2026-11-06T00:00:00.000Z",
  due_at: "",
  priority: 0,
  tags: "[]",
  sort_order: 0
});

function snapshot(revision: number, ids = ["t1"]): FocusSnapshot {
  return {
    revision,
    tasks: ids.map((id) => task(id)),
    deadlines: [],
    sessions: [],
    interruptions: [],
    pomodoroConfig: null,
    habits: null,
    pomodoroControl: null
  };
}

async function start() {
  const stop = startFocusProjection();
  // listenFocusState 是异步注册：等 handler 就绪后再等首轮快照真正落地
  // （只等 fetch 调用数会早一拍，resyncing 闸门仍关着）。
  await vi.waitFor(() => expect(state.handler).not.toBeNull());
  await vi.waitFor(() => expect(state.fetchCalls).toBeGreaterThan(0));
  await vi.waitFor(() => expect(useAppStore.getState().tasks.length).toBeGreaterThan(0));
  return stop;
}

describe("startFocusProjection", () => {
  beforeEach(() => {
    state.handler = null;
    state.unlisten.mockClear();
    state.fetchCalls = 0;
    state.snapshot = snapshot(10);
    useAppStore.setState({ tasks: [], deadlines: [] });
  });

  afterEach(() => {
    state.handler = null;
  });

  it("启动后以快照建立基线，revision 连续的事件按切片采纳", async () => {
    const stop = await start();
    expect(useAppStore.getState().tasks.map((t) => t.id)).toEqual(["t1"]);

    state.handler!({
      revision: 11,
      tasks: [task("t1"), task("t2")],
      deadlines: null,
      sessionsAppended: null,
      interruptionsAppended: null,
      pomodoroConfig: null,
      habits: null,
      reset: false
    });
    expect(useAppStore.getState().tasks.map((t) => t.id)).toEqual(["t1", "t2"]);
    stop();
  });

  it("重复 / 回退的 revision 丢弃；缺号触发整量重拉", async () => {
    const stop = await start();
    const event = (revision: number, ids: string[]) => ({
      revision,
      tasks: ids.map((id) => task(id)),
      deadlines: null,
      sessionsAppended: null,
      interruptionsAppended: null,
      pomodoroConfig: null,
      habits: null,
      reset: false
    });
    state.handler!(event(11, ["t1", "t2"]));
    expect(useAppStore.getState().tasks.map((t) => t.id)).toEqual(["t1", "t2"]);

    // 同一 revision 重放：丢弃。
    state.handler!(event(11, ["should-not-apply"]));
    expect(useAppStore.getState().tasks.map((t) => t.id)).toEqual(["t1", "t2"]);

    // 缺号（12 未到、直接 13）：整量重拉，不猜测中间态。
    const before = state.fetchCalls;
    state.snapshot = snapshot(13, ["s1", "s2"]);
    state.handler!(event(13, ["stale"]));
    await vi.waitFor(() => expect(state.fetchCalls).toBe(before + 1));
    await vi.waitFor(() => expect(useAppStore.getState().tasks.map((t) => t.id)).toEqual(["s1", "s2"]));
    stop();
  });

  it("reset 事件整量重拉快照（导入 / 工厂重置）", async () => {
    const stop = await start();
    const before = state.fetchCalls;
    state.snapshot = snapshot(20, []);
    state.handler!({
      revision: 20,
      tasks: null,
      deadlines: null,
      sessionsAppended: null,
      interruptionsAppended: null,
      pomodoroConfig: null,
      habits: null,
      reset: true
    });
    await vi.waitFor(() => expect(state.fetchCalls).toBe(before + 1));
    expect(useAppStore.getState().tasks).toEqual([]);
    stop();
  });

  it("自回声不覆盖本窗状态，但仍推进 revision", async () => {
    const stop = await start();
    const before = state.fetchCalls;
    state.handler!({
      revision: 11,
      source: "widget-0",
      tasks: [task("echo")],
      deadlines: null,
      sessionsAppended: null,
      interruptionsAppended: null,
      pomodoroConfig: null,
      habits: null,
      reset: false
    });
    expect(useAppStore.getState().tasks.map((t) => t.id)).toEqual(["t1"]);

    // 下一条远端事件 revision 连续，说明自回声已推进基线（未被误判缺号重拉）。
    state.handler!({
      revision: 12,
      source: "settings",
      tasks: [task("t1"), task("remote")],
      deadlines: null,
      sessionsAppended: null,
      interruptionsAppended: null,
      pomodoroConfig: null,
      habits: null,
      reset: false
    });
    expect(useAppStore.getState().tasks.map((t) => t.id)).toEqual(["t1", "remote"]);
    expect(state.fetchCalls).toBe(before);
    stop();
  });

  it("旧快照不覆盖已应用的新 revision", async () => {
    const stop = await start();
    state.handler!({
      revision: 11,
      source: "settings",
      tasks: [task("new")],
      deadlines: null,
      sessionsAppended: null,
      interruptionsAppended: null,
      pomodoroConfig: null,
      habits: null,
      reset: false
    });
    state.snapshot = snapshot(9, ["stale"]);
    state.handler!({
      revision: 13,
      source: "settings",
      tasks: null,
      deadlines: null,
      sessionsAppended: null,
      interruptionsAppended: null,
      pomodoroConfig: null,
      habits: null,
      reset: false
    });
    await vi.waitFor(() => expect(state.fetchCalls).toBeGreaterThan(1));
    expect(useAppStore.getState().tasks.map((t) => t.id)).toEqual(["new"]);
    stop();
  });

  it("注销后不再采纳事件也不再拉快照", async () => {
    const stop = await start();
    stop();
    expect(state.unlisten).toHaveBeenCalledTimes(1);
    const calls = state.fetchCalls;
    state.handler!({
      revision: 11,
      tasks: [task("late")],
      deadlines: null,
      sessionsAppended: null,
      interruptionsAppended: null,
      pomodoroConfig: null,
      habits: null,
      reset: false
    });
    expect(state.fetchCalls).toBe(calls);
  });
});
