/**
 * P1-12：番茄通知的跨窗去重键（failover 双主时同一段在两个窗口各自完成）。
 *
 * 两个「窗口」= 同一段起始时刻（`sync:pomodoro` 同步的 `segmentStartedAt`）+
 * 各自独立的完成序号。这里用「完成一次 → 用运行态快照把 store 复位成对端
 * 窗口的视角 → 再完成一次」模拟双主：两次的 `pomodoroCompletedKey` 必须相同，
 * 而共享 localStorage 上的 dedupe 只放行一条通知（toast / 历史各一次）。
 *
 * 单独成文件：app-store.pre-notice.test.ts 把 `pomodoroNotification` 整个 mock
 * 掉了，观察不到去重；app-store.test.ts 不想引入 ToastHost mock。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../components/ToastHost", () => ({ pushAppToast: vi.fn() }));

import { applyRemotePomodoroSnapshot, getPomodoroSyncSnapshot, useAppStore } from "./app-store";
/* 类型归 lib/focus/pomodoro-actions（实现所在），store 只转发函数。 */
import type { PomodoroSyncSnapshot } from "../lib/focus/pomodoro-actions";
import { useSettingsStore } from "./settings-store";
import { NOTIFICATION_RECORDED_EVENT, pomodoroNotification } from "../lib/notifications";
import { pushAppToast } from "../components/ToastHost";
import { createInitialState } from "../domain/pomodoro";
import { dayKeyOf } from "../lib/use-now";
import type { NotificationRecord } from "../types/bindings/NotificationRecord";

const toastMock = vi.mocked(pushAppToast);

/** 起始专注段并返回「双主两窗共同持有」的运行态快照。 */
function startFocus(): PomodoroSyncSnapshot {
  const s = useAppStore.getState();
  s.selectPomodoroEvent(null, "测试专注");
  expect(s.togglePomodoro()).toBe(true);
  return getPomodoroSyncSnapshot();
}

/** 把 store 复位成「另一窗口刚收到同一份同步快照」的视角。 */
function asOtherWindow(snap: PomodoroSyncSnapshot) {
  useAppStore.setState({
    pomodoro: snap.pomodoro,
    sessions: [],
    interruptions: [],
    pomodoroCompletedSeq: 0,
    pomodoroCompletedKey: ""
  });
  applyRemotePomodoroSnapshot(snap);
}

describe("P1-12 番茄完成通知跨窗去重", () => {
  const recorded: NotificationRecord[] = [];
  const onRecorded = (e: Event) => recorded.push((e as CustomEvent<NotificationRecord>).detail);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 7, 18, 10, 0, 0));
    localStorage.clear();
    toastMock.mockClear();
    recorded.length = 0;
    useAppStore.setState({
      pomodoro: createInitialState(useAppStore.getState().pomodoroConfig),
      sessions: [],
      interruptions: [],
      pomodoroCompletedSeq: 0,
      pomodoroCompletedKey: ""
    });
    // 只开 toast 通道：断言两件事（通知一次、历史一次），不引入音频。
    useSettingsStore.setState({
      notifications: {
        ...useSettingsStore.getState().notifications,
        pomodoroEnabled: true,
        pomodoroModeSwitch: true,
        pomodoroToast: true,
        pomodoroSound: false
      }
    });
    window.addEventListener(NOTIFICATION_RECORDED_EVENT, onRecorded);
    return () => window.removeEventListener(NOTIFICATION_RECORDED_EVENT, onRecorded);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("同段在两窗完成 → completedKey 相同，通知与历史只一条", () => {
    const snapA = startFocus();
    // 「窗口 A」：墙钟走完整段（25 分钟）→ 完成。
    vi.setSystemTime(new Date(2026, 7, 18, 10, 25, 0));
    useAppStore.getState().tickPomodoro();
    const keyA = useAppStore.getState().pomodoroCompletedKey;
    expect(keyA).toBe(`focus:${snapA.segmentStartedAt}:${dayKeyOf(new Date(2026, 7, 18))}`);
    expect(useAppStore.getState().sessions).toHaveLength(1);

    // 「窗口 B」：同一份快照（同一段起始时刻），晚一拍也走完全程。
    asOtherWindow(snapA);
    vi.setSystemTime(new Date(2026, 7, 18, 10, 25, 1));
    useAppStore.getState().tickPomodoro();
    const keyB = useAppStore.getState().pomodoroCompletedKey;
    expect(keyB).toBe(keyA);
    // 完成序号照旧自增（各窗 UI 仍要更新），会话落库已被既有的段级去重压住。
    expect(useAppStore.getState().pomodoroCompletedSeq).toBe(1);
    expect(useAppStore.getState().sessions).toHaveLength(0);

    // 两窗各自的 PomodoroNotifier 各发一次（键相同）→ 通知与历史各一条。
    pomodoroNotification({ kind: "mode-switch", title: "阶段完成", body: "休息一下", dedupeKey: keyA });
    pomodoroNotification({ kind: "mode-switch", title: "阶段完成", body: "休息一下", dedupeKey: keyB });
    expect(toastMock).toHaveBeenCalledTimes(1);
    expect(recorded).toHaveLength(1);
  });

  it("不同段的完成键不同（同日两段各发一条）", () => {
    startFocus();
    vi.setSystemTime(new Date(2026, 7, 18, 10, 25, 0));
    useAppStore.getState().tickPomodoro();
    const first = useAppStore.getState().pomodoroCompletedKey;
    // autoStartNext 默认开：短休随即自动开始（新段起始时刻 = 完成时刻）。
    expect(useAppStore.getState().pomodoro.mode).toBe("shortBreak");

    vi.setSystemTime(new Date(2026, 7, 18, 10, 30, 0));
    useAppStore.getState().tickPomodoro();
    const second = useAppStore.getState().pomodoroCompletedKey;

    expect(second).not.toBe(first);
    expect(useAppStore.getState().pomodoroCompletedSeq).toBe(2);
  });

  it("正计时「结束并记录」也写同口径完成键（去重键可用）", () => {
    useAppStore.getState().setPomodoroTimerMode("countup");
    const s = useAppStore.getState();
    s.selectPomodoroEvent(null, "正计测试");
    s.togglePomodoro();
    const startedAt = getPomodoroSyncSnapshot().segmentStartedAt;
    vi.setSystemTime(new Date(2026, 7, 18, 10, 3, 0));
    useAppStore.getState().stopCountupFocus();
    expect(useAppStore.getState().pomodoroCompletedKey).toBe(`focus:${startedAt}:${dayKeyOf(new Date(2026, 7, 18))}`);
  });
});
