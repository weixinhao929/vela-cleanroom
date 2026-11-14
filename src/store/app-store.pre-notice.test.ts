/**
 * 番茄钟「还有 30 秒」预告（FF-09 回归）。
 *
 * 旧条件只有「上次 >30 && 本次 ≤30」，没有排除 `remaining === 0`：
 *  - 倒计时：0 由外层分支直接送去完成结算，不会误报；
 *  - 正计时 / 锚点被远端快照重排：本拍墙钟现值可以落到 0 而 store 里还是
 *    上一段的 >30，跨越判定把「越级落到 0」误当成「刚进入最后 30 秒」，于是
 *    弹一条明显错误的「还有 30 秒」（可带提示音）却什么也没发生。
 *
 * 补的 `remaining > 0` 让预告只属于真正的 (0, 30] 窗口，0 在两侧都只剩
 * 「完成 / 继续」一条路径；正常跨越 30 秒的单发语义不变。
 *
 * 单独成文件：这里要 mock `pomodoroNotification`，不影响 app-store.test.ts
 * 里其他行为用例的模块图。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { notifyMock } = vi.hoisted(() => ({ notifyMock: vi.fn<(opts: { kind: string }) => void>() }));

vi.mock("../lib/notifications", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/notifications")>()),
  pomodoroNotification: (opts: { kind: string }) => notifyMock(opts)
}));

import { applyRemotePomodoroSnapshot, getPomodoroSyncSnapshot, useAppStore } from "./app-store";
import { createInitialState } from "../domain/pomodoro";

/** 本组用例里「预告」的调用（不看完成/milestone 通知）。 */
const upcomingCalls = () => notifyMock.mock.calls.filter(([opts]) => opts.kind === "upcoming");

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 7, 18, 10, 0, 0));
  localStorage.clear();
  notifyMock.mockClear();
  useAppStore.setState({
    pomodoro: createInitialState(useAppStore.getState().pomodoroConfig),
    sessions: [],
    interruptions: [],
    pomodoroCompletedSeq: 0
  });
});

afterEach(() => {
  vi.useRealTimers();
});

const startFocus = () => {
  useAppStore.getState().selectPomodoroEvent(null, "测试专注");
  expect(useAppStore.getState().togglePomodoro()).toBe(true);
  expect(useAppStore.getState().pomodoro.remainingSeconds).toBe(25 * 60);
};

describe("tickPomodoro · FF-09 越级落到 0 不发 30 秒预告", () => {
  it("休眠跨过终点（倒计时 remaining 直接到 0）：只报完成，不报预告", () => {
    startFocus();
    // 睡眠 30 分钟：墙钟已越过终点，恢复后第一拍 remaining 钳到 0。
    vi.setSystemTime(new Date(2026, 7, 18, 10, 30, 0));
    useAppStore.getState().tickPomodoro();

    expect(upcomingCalls()).toHaveLength(0);
    expect(useAppStore.getState().pomodoroCompletedSeq).toBe(1);
    expect(useAppStore.getState().sessions).toHaveLength(1);
  });

  it("正计时退化态 remaining 落到 0：不发预告（剩余为 0 不构成「还有 30 秒」）", () => {
    /* 正计时下 wallRemaining = 锚点基准 + 已过秒数；远端快照把基准重排到 0
       且锚点刚建立时，本拍墙钟现值就是 0，而 store 里的 remainingSeconds
       仍是上一段的 40 秒——旧条件会误判「刚进入最后 30 秒」。 */
    const base = useAppStore.getState().pomodoro;
    applyRemotePomodoroSnapshot({
      pomodoro: {
        ...base,
        mode: "focus",
        timerMode: "countup",
        isRunning: true,
        remainingSeconds: 40
      },
      segmentAnchorMs: Date.now(),
      segmentBaseSeconds: 0,
      segmentStartedAt: new Date(2026, 7, 18, 10, 0, 0).toISOString(),
      segmentPlannedAtStart: 0,
      segmentAdjustSeconds: 0,
      pausedAtMs: null,
      controlEpoch: 0
    });
    useAppStore.getState().tickPomodoro();

    expect(upcomingCalls()).toHaveLength(0);
    expect(useAppStore.getState().pomodoro.remainingSeconds).toBe(0);
    // 正计时永不自动完成。
    expect(useAppStore.getState().pomodoroCompletedSeq).toBe(0);
  });

  it("正常跨越 30 秒：预告恰好一次（后续拍不重复）", () => {
    startFocus();
    // 走到剩余 45 秒（尚未跨越）。
    vi.setSystemTime(new Date(2026, 7, 18, 10, 24, 15));
    useAppStore.getState().tickPomodoro();
    expect(upcomingCalls()).toHaveLength(0);

    // 跨越到剩余 25 秒 → 预告一次。
    vi.setSystemTime(new Date(2026, 7, 18, 10, 24, 35));
    useAppStore.getState().tickPomodoro();
    expect(upcomingCalls()).toHaveLength(1);

    // 再走一拍仍 ≤30 秒：不重复预告。
    vi.setSystemTime(new Date(2026, 7, 18, 10, 24, 50));
    useAppStore.getState().tickPomodoro();
    expect(upcomingCalls()).toHaveLength(1);
    expect(useAppStore.getState().pomodoro.remainingSeconds).toBe(10);
  });

  it("P1-12：预告去重键跨窗一致（同一段起始时刻 → 同键，模式与 30 秒档并入）", () => {
    startFocus();
    const snap = getPomodoroSyncSnapshot();
    vi.setSystemTime(new Date(2026, 7, 18, 10, 24, 35));
    useAppStore.getState().tickPomodoro();
    const keyA = (upcomingCalls()[0][0] as { dedupeKey?: string }).dedupeKey;
    expect(keyA).toBe(`upcoming:focus:${snap.segmentStartedAt}:30`);

    /* 「第二窗口」：同一份运行态快照（段起始时刻已由 sync:pomodoro 同步），
       锚点按本窗墙钟重排到剩余 40 秒；12 秒后跨越 30 秒阈值再预告一次。 */
    notifyMock.mockClear();
    applyRemotePomodoroSnapshot({
      ...snap,
      pomodoro: { ...snap.pomodoro, remainingSeconds: 40, isRunning: true },
      segmentAnchorMs: Date.now(),
      segmentBaseSeconds: 40
    });
    vi.setSystemTime(new Date(2026, 7, 18, 10, 24, 47));
    useAppStore.getState().tickPomodoro();
    expect(upcomingCalls()).toHaveLength(1);
    expect((upcomingCalls()[0][0] as { dedupeKey?: string }).dedupeKey).toBe(keyA);
  });
});
