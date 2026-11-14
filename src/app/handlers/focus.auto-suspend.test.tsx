/**
 * C12 回归：游戏 / 空闲自动暂停共用一份仲裁器后的端到端契约。
 *
 * 此前 `GlobalGamePause` 自持一个 `autoPaused` 布尔且完全不看控制纪元：
 * 用户在全屏游戏期间点「重置 / 停止」，退出游戏时仍会凭空开一段新计时。
 * 现在两路都是薄适配器，只报告「理由进入 / 退出」，暂停、续跑与「是否允许
 * 续跑」（用户接管 / 2h 过期 / 来源叠加）由 domain/auto-suspend 仲裁。
 *
 * `@tauri-apps/api/event` 换成进程内注册表（与 focus.test.tsx 同款）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";

type PresencePayload = { state: "active" | "idle" | "fullscreen"; idle_secs: number; fullscreen?: boolean };
type EventHandler = (e: { payload: unknown }) => void;
const handlers = new Map<string, EventHandler[]>();
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (event: string, cb: EventHandler) => {
    const list = handlers.get(event) ?? [];
    list.push(cb);
    handlers.set(event, list);
    return () => {
      handlers.set(
        event,
        (handlers.get(event) ?? []).filter((f) => f !== cb)
      );
    };
  }),
  emit: vi.fn(async () => {})
}));
vi.mock("../../lib/tauri", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../lib/tauri")>();
  return { ...mod, isTauri: () => true };
});

import { GlobalGamePause, GlobalIdlePause, pomodoroAutoSuspend } from "./focus";
import { useAppStore } from "../../store/app-store";
import { useSettingsStore } from "../../store/settings-store";
import { createInitialState } from "../../domain/pomodoro";

/** 按事件名派发给当前注册的全部监听（与真实 Tauri 广播同形）。 */
function emit(event: string, payload: unknown): void {
  act(() => {
    for (const fn of handlers.get(event) ?? []) fn({ payload });
  });
}

const gameEnter = () => emit("focus:game-paused-entered", null);
const gameExit = () => emit("focus:game-paused-exited", null);
const presence = (state: PresencePayload["state"], idleSecs: number) =>
  emit("presence:state", { state, idle_secs: idleSecs, fullscreen: state === "fullscreen" });

/** 复现「专注段正在跑」：选了一个事件（满足「开始前必须选事件」的闸）后开跑。 */
function startFocus(): void {
  useAppStore.setState({ tasks: [] });
  useAppStore.setState((s) => ({
    pomodoro: { ...s.pomodoro, isRunning: false, currentTaskId: null, currentEventLabel: "写代码" }
  }));
  expect(useAppStore.getState().togglePomodoro()).toBe(true);
  expect(useAppStore.getState().pomodoro.isRunning).toBe(true);
}

const isRunning = () => useAppStore.getState().pomodoro.isRunning;

let unmount: () => void = () => {};

beforeEach(() => {
  handlers.clear();
  localStorage.clear();
  pomodoroAutoSuspend.resetAutoSuspend();
  useSettingsStore.setState((s) => ({ general: { ...s.general, pauseDuringGaming: true, pauseWhenIdle: true } }));
  useAppStore.setState({ pomodoro: createInitialState(), sessions: [] });
  const { unmount: u } = render(
    <>
      <GlobalGamePause />
      <GlobalIdlePause />
    </>
  );
  unmount = u;
});

afterEach(() => {
  unmount();
  cleanup();
  pomodoroAutoSuspend.resetAutoSuspend();
  useSettingsStore.setState((s) => ({ general: { ...s.general, pauseDuringGaming: false, pauseWhenIdle: false } }));
});

describe("GlobalGamePause · 与仲裁器接线", () => {
  it("进入全屏游戏自动暂停，退出后自动续跑", () => {
    startFocus();
    gameEnter();
    expect(isRunning()).toBe(false);
    gameExit();
    expect(isRunning()).toBe(true);
  });

  it("游戏暂停期间用户「重置」：退出游戏不自动续跑", () => {
    startFocus();
    gameEnter();
    expect(isRunning()).toBe(false);

    /* 用户回来觉得这段不要了，点「重置」——这段暂停已不是「进入游戏时的那个
       状态」，退出游戏不能替用户开新段。 */
    act(() => useAppStore.getState().resetPomodoro());
    gameExit();
    expect(isRunning()).toBe(false);
    /* 反证：计时此刻确实「可以开跑」（否则上面的断言只是开不起来而侥幸通过）。 */
    act(() => expect(useAppStore.getState().togglePomodoro()).toBe(true));
  });

  it("游戏暂停期间用户「中断/停止」：退出游戏不自动续跑", () => {
    startFocus();
    act(() => useAppStore.getState().adjustPomodoro(60)); // 制造可结算的实际时长
    gameEnter();
    expect(isRunning()).toBe(false);
    act(() => useAppStore.getState().interruptPomodoro("其他"));
    gameExit();
    expect(isRunning()).toBe(false);
  });

  it("设置关闭时进入游戏不暂停", () => {
    useSettingsStore.setState((s) => ({ general: { ...s.general, pauseDuringGaming: false } }));
    startFocus();
    gameEnter();
    expect(isRunning()).toBe(true);
    gameExit();
    expect(isRunning()).toBe(true);
  });

  it("游戏退出时没有挂起过（计时本来就停着）：不会被凭空开跑", () => {
    useAppStore.setState((s) => ({
      pomodoro: { ...s.pomodoro, isRunning: false, currentTaskId: null, currentEventLabel: "写代码" }
    }));
    gameExit();
    expect(isRunning()).toBe(false);
  });
});

describe("GlobalIdlePause · 与仲裁器接线", () => {
  it("空闲自动暂停；用户没动过表时回到 active 自动续跑", () => {
    startFocus();
    presence("idle", 299);
    expect(isRunning()).toBe(true); // 未到阈值
    presence("idle", 300);
    expect(isRunning()).toBe(false);
    presence("active", 0);
    expect(isRunning()).toBe(true);
  });

  it("空闲暂停期间用户「重置」：回到 active 不自动续跑（F8-03 语义不变）", () => {
    startFocus();
    presence("idle", 300);
    expect(isRunning()).toBe(false);
    act(() => useAppStore.getState().resetPomodoro());
    presence("active", 0);
    expect(isRunning()).toBe(false);
  });

  it("设置关闭时空闲不暂停", () => {
    useSettingsStore.setState((s) => ({ general: { ...s.general, pauseWhenIdle: false } }));
    startFocus();
    presence("idle", 600);
    expect(isRunning()).toBe(true);
  });
});

describe("游戏 + 空闲叠加", () => {
  it("只暂停一次；退出游戏时人还没回来则不续跑，回到 active 才续跑", () => {
    startFocus();
    gameEnter();
    expect(isRunning()).toBe(false);

    /* 全屏游戏期间用户当然也没动键鼠：空闲理由叠加，但绝不能把刚暂停的计时
       再 toggle 回运行。 */
    presence("idle", 400);
    expect(isRunning()).toBe(false);

    /* 退出游戏，presence 仍 idle：不许续跑。 */
    gameExit();
    expect(isRunning()).toBe(false);

    /* 人回到键鼠：最后一个理由退出，续跑一次。 */
    presence("active", 0);
    expect(isRunning()).toBe(true);
  });

  it("空闲期间进入游戏：退出游戏仍处于空闲则不续跑", () => {
    startFocus();
    presence("idle", 300);
    expect(isRunning()).toBe(false);
    gameEnter();
    expect(isRunning()).toBe(false);
    gameExit();
    expect(isRunning()).toBe(false);
    presence("active", 0);
    expect(isRunning()).toBe(true);
  });
});
