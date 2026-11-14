import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onPomodoroEvent } from "../../domain/automation";
import {
  DEFAULT_CONFIG,
  createInitialState,
  type PomodoroConfig,
  type PomodoroInterruption,
  type PomodoroSessionRecord,
  type PomodoroState
} from "../../domain/pomodoro";
import type { PomodoroMode, Task } from "../../domain/schemas";
import { focusSegment } from "../../store/focus-segment";
import { createPomodoroActions } from "./pomodoro-actions";

/**
 * 番茄控制态（`lib/focus/pomodoro-actions`）的模块级测试。
 *
 * 这层抽出来的两个理由，各由一组用例钉住：
 *  1. **达标口径只有一处**：中断 / 暂停段被切换 / 暂停超时过期 / 正计手动结束
 *     四条「放弃进行段」的路径必须给出同一结论（倒计时 75%、正计 60s）；
 *  2. **不依赖 zustand**：动作只经注入的 ctx 读写，假 store 就能跑通——store
 *     侧的装配不再是被测行为的一部分。
 */

const HOST_KEYS = [
  "pomodoro",
  "pomodoroConfig",
  "tasks",
  "sessions",
  "interruptions",
  "pomodoroCompletedSeq",
  "pomodoroLastCompletedMode",
  "pomodoroCompletedKey"
] as const;

interface HostState {
  pomodoro: PomodoroState;
  pomodoroConfig: PomodoroConfig;
  tasks: Task[];
  sessions: PomodoroSessionRecord[];
  interruptions: PomodoroInterruption[];
  pomodoroCompletedSeq: number;
  pomodoroLastCompletedMode: PomodoroMode | null;
  pomodoroCompletedKey: string;
  tickPomodoro(beatMs?: number): void;
  togglePomodoro(): boolean;
  clearAwaitingActivity(): void;
}

function makeRig(config: Partial<PomodoroConfig> = {}, presence: "active" | "idle" = "idle") {
  const merged: PomodoroConfig = { ...DEFAULT_CONFIG, ...config };
  const rows: string[] = [];
  let snapshots = 0;
  const events: string[] = [];
  const rig: { state: HostState } = {
    state: {
      pomodoro: createInitialState(merged),
      pomodoroConfig: merged,
      tasks: [],
      sessions: [],
      interruptions: [],
      pomodoroCompletedSeq: 0,
      pomodoroLastCompletedMode: null,
      pomodoroCompletedKey: "",
      tickPomodoro: () => {},
      togglePomodoro: () => false,
      clearAwaitingActivity: () => {}
    }
  };
  const actions = createPomodoroActions({
    get: () => rig.state,
    set: (update) => {
      const patch = typeof update === "function" ? update(rig.state) : update;
      rig.state = { ...rig.state, ...patch };
    },
    persistRow: (op) => {
      rows.push(op);
    },
    persistSnapshot: () => {
      snapshots += 1;
    },
    readPresence: () => Promise.resolve({ state: presence })
  });
  // 把回调式方法接回真实实现（暂停落最后一秒、回座自动开始两条路径会回调）。
  rig.state.tickPomodoro = () => actions.tick();
  rig.state.togglePomodoro = () => actions.toggle();
  rig.state.clearAwaitingActivity = () => actions.clearAwaiting();
  const off = onPomodoroEvent((name) => events.push(name));
  return { actions, rig, rows, events, snapshots: () => snapshots, off };
}

/** 开始一段专注（必须先选事件，否则 toggle 被规则拒绝）。 */
function startFocus(rig: ReturnType<typeof makeRig>): void {
  rig.actions.selectEvent(null, "测试专注");
  expect(rig.actions.toggle()).toBe(true);
  expect(rig.rig.state.pomodoro.isRunning).toBe(true);
}

const lastSession = (rig: ReturnType<typeof makeRig>) => rig.rig.state.sessions.at(-1);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 7, 18, 10, 0, 0));
  localStorage.clear();
  focusSegment.clear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("达标口径唯一：四条放弃路径同一结论", () => {
  it("倒计时 80%（≥75%）→ completed:true、计一轮、发 stop", () => {
    const rig = makeRig();
    startFocus(rig);
    vi.setSystemTime(new Date(2026, 7, 18, 10, 20, 0));
    rig.actions.interrupt("电话");

    const rec = lastSession(rig);
    expect(rec?.completed).toBe(true);
    expect(rec?.plannedSeconds).toBe(20 * 60);
    expect(rec?.mode).toBe("focus");
    expect(rig.rig.state.pomodoro.completedFocusSessions).toBe(1);
    expect(rig.rig.state.interruptions[0].elapsedSeconds).toBe(20 * 60);
    expect(rig.events).toContain("interrupt");
    rig.off();
  });

  it("倒计时 80%：暂停段被阶段切换放弃 → 同款 completed:true + stop", () => {
    const rig = makeRig();
    startFocus(rig);
    vi.setSystemTime(new Date(2026, 7, 18, 10, 20, 0));
    expect(rig.actions.toggle()).toBe(true); // 暂停
    expect(rig.rig.state.pomodoro.isRunning).toBe(false);

    rig.actions.setMode("shortBreak");

    const rec = lastSession(rig);
    expect(rec?.completed).toBe(true);
    expect(rec?.plannedSeconds).toBe(20 * 60);
    expect(rig.rig.state.pomodoro.completedFocusSessions).toBe(1);
    expect(rig.rig.state.pomodoro.mode).toBe("shortBreak");
    // 暂停段结算是 stop（达标），与运行中切换的 skip 语义区分。
    expect(rig.events).toContain("stop");
    rig.off();
  });

  it("倒计时 80%：暂停超 2h 过期 → 同款 completed:true", () => {
    const rig = makeRig();
    startFocus(rig);
    vi.setSystemTime(new Date(2026, 7, 18, 10, 20, 0));
    expect(rig.actions.toggle()).toBe(true); // 暂停在 80%
    vi.setSystemTime(new Date(2026, 7, 18, 13, 0, 0));
    expect(rig.actions.toggle()).toBe(true); // 过期结算后重新开始

    const rec = lastSession(rig);
    expect(rec?.completed).toBe(true);
    expect(rec?.plannedSeconds).toBe(20 * 60);
    expect(rig.rig.state.pomodoro.completedFocusSessions).toBeGreaterThanOrEqual(1);
    expect(rig.events).toContain("stop");
    rig.off();
  });

  it("倒计时 50%（<75%）→ completed:false、不计轮、发 interrupt", () => {
    const rig = makeRig();
    startFocus(rig);
    vi.setSystemTime(new Date(2026, 7, 18, 10, 12, 0)); // 25 分钟的 48%
    rig.actions.interrupt("消息");

    const rec = lastSession(rig);
    expect(rec?.completed).toBe(false);
    expect(rec?.plannedSeconds).toBe(12 * 60);
    expect(rig.rig.state.pomodoro.completedFocusSessions).toBe(0);
    expect(rig.events).toContain("interrupt");
    rig.off();
  });
});

describe("正计时口径：60s 下限", () => {
  it("59s 不计轮，60s 计一轮（结束即落一条会话）", () => {
    const rig = makeRig({ focusMinutes: 25 });
    rig.actions.setTimerMode("countup");
    rig.actions.selectEvent(null, "正计");
    expect(rig.actions.toggle()).toBe(true);

    vi.setSystemTime(new Date(2026, 7, 18, 10, 0, 59));
    rig.actions.stopCountup();
    expect(lastSession(rig)?.completed).toBe(false);
    expect(rig.rig.state.pomodoro.completedFocusSessions).toBe(0);
    expect(rig.rig.state.pomodoro.timerMode).toBe("countup");
    expect(rig.snapshots()).toBe(1); // 整包落盘（浏览器模式下会话日志只有这条出口）

    expect(rig.actions.toggle()).toBe(true);
    vi.setSystemTime(new Date(2026, 7, 18, 10, 2, 0));
    rig.actions.stopCountup();
    expect(lastSession(rig)?.completed).toBe(true);
    expect(rig.rig.state.pomodoro.completedFocusSessions).toBe(1);
    expect(rig.events.filter((e) => e === "stop").length).toBeGreaterThanOrEqual(2);
    rig.off();
  });
});

describe("不依赖 zustand：动作只经注入的 ctx", () => {
  it("倒计时走完：完成序号 +1、完成键带段起始、会话落库、自动进入休息", () => {
    const rig = makeRig();
    startFocus(rig);
    const segmentStart = focusSegment.read().startedAt;
    vi.setSystemTime(new Date(2026, 7, 18, 10, 25, 0));
    rig.actions.tick();

    const state = rig.rig.state;
    expect(state.pomodoroCompletedSeq).toBe(1);
    expect(state.pomodoroLastCompletedMode).toBe("focus");
    expect(state.pomodoroCompletedKey.startsWith("focus:")).toBe(true);
    expect(state.pomodoroCompletedKey).toContain(segmentStart!);
    expect(state.sessions).toHaveLength(1);
    expect(state.sessions[0].completed).toBe(true);
    // autoStartNext 默认开：下一段直接跑起来，并重建段锚点。
    expect(state.pomodoro.isRunning).toBe(true);
    expect(state.pomodoro.mode).toBe("shortBreak");
    expect(focusSegment.read().startedAt).not.toBe(segmentStart);
    rig.off();
  });

  it("wait-activity 推进门：回座（presence=active）即自动开始下一段专注", async () => {
    /* 推进门是唯一需要外部服务（presence）的路径：注入的 readPresence 让这条
       链在无 Tauri 环境下也能钉住——回座后必须真的开始，而不是永远等事件。 */
    const rig = makeRig({ autoCycle: true, autoStartNext: true, advanceGate: "wait-activity" }, "active");
    startFocus(rig);
    vi.setSystemTime(new Date(2026, 7, 18, 10, 25, 0));
    rig.actions.tick(); // 专注完成 → 休息自动开始
    expect(rig.rig.state.pomodoro.mode).toBe("shortBreak");
    expect(rig.rig.state.pomodoro.isRunning).toBe(true);

    vi.setSystemTime(new Date(2026, 7, 18, 10, 30, 0));
    rig.actions.tick(); // 休息完成 → 下一段专注就位，等待回座
    expect(rig.rig.state.pomodoro.isRunning).toBe(false);
    expect(rig.rig.state.pomodoro.awaitingActivity).toBe(true);

    await Promise.resolve(); // readPresence().then(...) 在本轮微任务里落地
    await Promise.resolve();
    expect(rig.rig.state.pomodoro.awaitingActivity).toBe(false);
    expect(rig.rig.state.pomodoro.isRunning).toBe(true);
    expect(rig.rig.state.pomodoro.mode).toBe("focus");
    rig.off();
  });

  it("未选事件时拒绝开始（规则在所有入口一致）", () => {
    const rig = makeRig();
    expect(rig.actions.toggle()).toBe(false);
    expect(rig.rig.state.pomodoro.isRunning).toBe(false);
    rig.off();
  });

  it("HOST_KEYS 之外的字段不被动作层改写（ctx 只暴露这些写口）", () => {
    const rig = makeRig();
    const before = new Set(Object.keys(rig.rig.state));
    startFocus(rig);
    vi.setSystemTime(new Date(2026, 7, 18, 10, 25, 0));
    rig.actions.tick();
    const after = new Set(Object.keys(rig.rig.state));
    expect([...after].sort()).toEqual([...before].sort());
    // 写口清单与 PomodoroHostPatch 一致：只允许这些键出现在 patch 里。
    for (const key of HOST_KEYS) expect(after.has(key)).toBe(true);
    rig.off();
  });
});
