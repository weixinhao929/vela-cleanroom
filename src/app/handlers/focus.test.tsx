/**
 * F8-03：空闲自动暂停（`GlobalIdlePause`）与用户「重置 / 停止」的竞态契约。
 *
 * 触发链：presence idle ≥ 5 分钟 → 自动暂停专注（`autoPaused = true`）→
 * 用户回来觉得这段不要了，点「重置」→ 下一拍 presence 翻 active。旧实现里
 * `autoPaused` 只是局部标记、用户动作清不掉它，于是 ≤1s 后就自动续跑把重置
 * 吞掉；空转超过 2h 时还会走 store 的「旧段过期放弃 + 自动开新段」。
 *
 * `@tauri-apps/api/event` 换成进程内注册表（与 presence.test.tsx 同款），
 * 按真实载荷形状派发 `presence:state`。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";

type Payload = { state: "active" | "idle" | "fullscreen"; idle_secs: number; fullscreen?: boolean };
const handlers = new Map<string, Array<(e: { payload: unknown }) => void>>();
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (event: string, cb: (e: { payload: unknown }) => void) => {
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

import { GlobalIdlePause } from "./focus";
import { useAppStore } from "../../store/app-store";
import { useSettingsStore } from "../../store/settings-store";
import { createInitialState } from "../../domain/pomodoro";

const snap = (state: Payload["state"], idle_secs: number): Payload => ({ state, idle_secs, fullscreen: false });

function emitPresence(p: Payload): void {
  act(() => {
    for (const fn of handlers.get("presence:state") ?? []) fn({ payload: p });
  });
}

/** 复现「专注段正在跑」：选了一个自定义事件（满足「开始前必须选事件」的闸）后开跑。 */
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
  useSettingsStore.setState((s) => ({ general: { ...s.general, pauseWhenIdle: true } }));
  useAppStore.setState({ pomodoro: createInitialState(), sessions: [] });
  const { unmount: u } = render(<GlobalIdlePause />);
  unmount = u;
});

afterEach(() => {
  unmount();
  cleanup();
  useSettingsStore.setState((s) => ({ general: { ...s.general, pauseWhenIdle: false } }));
});

describe("GlobalIdlePause · 空闲自动暂停 / 自动续跑", () => {
  it("idle ≥ 阈值自动暂停；用户没动过表时 active 自动续跑", () => {
    startFocus();
    emitPresence(snap("idle", 299));
    expect(isRunning()).toBe(true); // 未到阈值不暂停
    emitPresence(snap("idle", 300));
    expect(isRunning()).toBe(false);

    emitPresence(snap("active", 0));
    expect(isRunning()).toBe(true);
  });

  it("自动暂停期间用户「重置」：回到 active 不自动续跑（重置不被吞掉）", () => {
    startFocus();
    emitPresence(snap("idle", 300));
    expect(isRunning()).toBe(false);

    /* 用户回来点「重置」——这是打断自动续跑的意图。 */
    act(() => useAppStore.getState().resetPomodoro());
    emitPresence(snap("active", 0));
    expect(isRunning()).toBe(false);
    /* 反证：这段计时此刻确实「可以开跑」（否则上面的断言只是因为开不起来
       而侥幸通过，旧实现自动续跑时正是走这条路）。 */
    act(() => expect(useAppStore.getState().togglePomodoro()).toBe(true));
  });

  it("自动暂停期间用户「中断/停止」：回到 active 不自动续跑", () => {
    startFocus();
    act(() => useAppStore.getState().adjustPomodoro(60)); // 制造可结算的实际时长
    emitPresence(snap("idle", 300));
    expect(isRunning()).toBe(false);

    act(() => useAppStore.getState().interruptPomodoro("其他"));
    emitPresence(snap("active", 0));
    expect(isRunning()).toBe(false);
  });
});
