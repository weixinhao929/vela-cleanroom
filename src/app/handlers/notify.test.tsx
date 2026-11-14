/**/
import { describe, expect, it, vi, beforeEach } from "vitest";
import { act, render } from "@testing-library/react";
import { WINDOW_HOSTS } from "../window-plan";

vi.mock("@tauri-apps/api/core", async () => (await import("../../test/tauri-mock")).coreMock());
vi.mock("@tauri-apps/api/event", async () => (await import("../../test/tauri-mock")).eventMock());

const notificationMock = vi.fn();
vi.mock("../../lib/notifications", () => ({
  pomodoroNotification: (...args: unknown[]) => notificationMock(...args)
}));

/** 事件订阅改成登记表：钉图 handler 的载荷由测试直接投递。 */
const tauriHandlers = vi.hoisted(() => new Map<string, (p: unknown) => void>());
vi.mock("../../lib/use-tauri-event", () => ({
  useTauriEvent: (name: string, cb: (p: unknown) => void) => {
    tauriHandlers.set(name, cb);
  }
}));

import { PinOnSnipHandler, PomodoroNotifier } from "./notify";
import { applyRemotePomodoroSnapshot, useAppStore } from "../../store/app-store";
import { useWidgetStore } from "../../widget/widget-store";

describe("PomodoroNotifier · P0-2 完成通知门控", () => {
  beforeEach(() => {
    notificationMock.mockClear();
    useAppStore.setState({
      pomodoro: {
        ...useAppStore.getState().pomodoro,
        mode: "focus",
        // 复现事故现场：休息段刚结束，reducer 已把 timerMode 切到下一段专注
        // 的用户偏好 countup。
        timerMode: "countup",
        focusTimerMode: "countup",
        isRunning: true,
        remainingSeconds: 0
      },
      pomodoroCompletedSeq: 0,
      pomodoroLastCompletedMode: null
    });
    render(<PomodoroNotifier />);
  });

  it("正计时偏好的用户在休息结束（seq 自增）时必须收到通知", () => {
    // 模拟 tickPomodoro 的完成分支：seq+1，刚结束的是短休。
    act(() => {
      useAppStore.setState((s) => ({
        pomodoroCompletedSeq: s.pomodoroCompletedSeq + 1,
        pomodoroLastCompletedMode: "shortBreak"
      }));
    });
    expect(notificationMock).toHaveBeenCalledTimes(1);
    const call = notificationMock.mock.calls[0][0] as { kind: string; sound?: { event: string } };
    expect(call.kind).toBe("mode-switch");
    expect(call.sound?.event).toBe("break-end");
  });

  it("专注结束且 autoCycle 关闭时文案不再说「休息一下」", () => {
    act(() => {
      useAppStore.setState({ pomodoroConfig: { ...useAppStore.getState().pomodoroConfig, autoCycle: false } });
      useAppStore.setState((s) => ({
        pomodoroCompletedSeq: s.pomodoroCompletedSeq + 1,
        pomodoroLastCompletedMode: "focus"
      }));
    });
    expect(notificationMock).toHaveBeenCalledTimes(1);
    const call = notificationMock.mock.calls[0][0] as { body: string };
    expect(call.body).toContain("本段专注已完成");
  });

  it("P1-12：完成通知带跨窗去重键（取 store 的 pomodoroCompletedKey）", () => {
    const key = "focus:2026-08-18T02:00:00.000Z:2026-08-18";
    act(() => {
      useAppStore.setState({ pomodoroCompletedKey: key });
      useAppStore.setState((s) => ({
        pomodoroCompletedSeq: s.pomodoroCompletedSeq + 1,
        pomodoroLastCompletedMode: "focus"
      }));
    });
    expect(notificationMock).toHaveBeenCalledTimes(1);
    expect((notificationMock.mock.calls[0][0] as { dedupeKey?: string }).dedupeKey).toBe(key);
  });
});

/* P1-12：里程碑每段重置——键必须并入**本段**起始时刻，否则新一段的
   milestone 1 会被上一段同号键在跨窗去重里压掉。 */
describe("PomodoroNotifier · P1-12 里程碑去重键按段隔离", () => {
  const seg = (iso: string, remainingSeconds: number) => ({
    pomodoro: {
      ...useAppStore.getState().pomodoro,
      mode: "focus" as const,
      timerMode: "countup" as const,
      focusTimerMode: "countup" as const,
      isRunning: true,
      remainingSeconds
    },
    segmentAnchorMs: null,
    segmentBaseSeconds: 0,
    segmentStartedAt: iso,
    segmentPlannedAtStart: 0,
    segmentAdjustSeconds: 0,
    pausedAtMs: null,
    controlEpoch: 0
  });

  beforeEach(() => {
    notificationMock.mockClear();
    // 目标 1 分钟：remainingSeconds=60 即 milestone 1。
    useAppStore.setState({
      pomodoroConfig: { ...useAppStore.getState().pomodoroConfig, countupGoalMinutes: 1 }
    });
  });

  it("新一段的 milestone 1 与上一段键不同", () => {
    const segA = "2026-08-18T02:00:00.000Z";
    const segB = "2026-08-18T03:00:00.000Z";
    applyRemotePomodoroSnapshot(seg(segA, 60));
    render(<PomodoroNotifier />);

    expect(notificationMock).toHaveBeenCalledTimes(1);
    const first = (notificationMock.mock.calls[0][0] as { kind: string; dedupeKey?: string }).dedupeKey;
    expect(first).toBe(`milestone:focus:${segA}:1`);

    // 下一段：remaining 归零（里程碑计数复位）→ 再次到达 milestone 1。
    act(() => {
      applyRemotePomodoroSnapshot(seg(segB, 0));
    });
    act(() => {
      useAppStore.setState({ pomodoro: { ...useAppStore.getState().pomodoro, remainingSeconds: 60 } });
    });

    const second = (notificationMock.mock.calls[1]?.[0] as { dedupeKey?: string } | undefined)?.dedupeKey;
    expect(notificationMock).toHaveBeenCalledTimes(2);
    expect(second).toBe(`milestone:focus:${segB}:1`);
    expect(second).not.toBe(first);
  });
});

/* P1-12：设置窗在 failover 时也会 tick（StandbyPomodoroTicker），必须同样挂
   通知器，否则它赢得的那一拍完成既不 toast 也不响铃。窗口能力表现在是
   声明式数据，直接断言表，不再 readFileSync 扫 App.tsx。 */
describe("App 窗口分派 · P1-12 设置窗挂载 PomodoroNotifier", () => {
  it("设置窗与桌面层能力表都包含 pomodoro-notifier", () => {
    expect(WINDOW_HOSTS.settings.map((h) => h.id)).toContain("pomodoro-notifier");
    expect(WINDOW_HOSTS.widget.map((h) => h.id)).toContain("pomodoro-notifier");
    // 置顶层只放浮在应用之上的内容，不挂番茄钟通知器。
    expect(WINDOW_HOSTS["widget-top"].map((h) => h.id)).not.toContain("pomodoro-notifier");
  });
});

/* P2-42：钉图尺寸（pin 组件的 w/h）是布局 px——视口必须走 layoutViewport()，
   此前用视觉 px 的 innerWidth，缩放 125%/160% 时钉出的图比屏幕还宽。 */
describe("PinOnSnipHandler · P2-42 钉图尺寸按布局视口钳制", () => {
  it("160% 下等比缩到布局视口的 80% 内，且尺寸折回布局 px", () => {
    document.documentElement.style.setProperty("--ui-zoom", "1.6");
    Object.defineProperty(window, "innerWidth", { value: 1920, configurable: true, writable: true });
    Object.defineProperty(window, "innerHeight", { value: 1080, configurable: true, writable: true });
    useWidgetStore.setState({ instances: [] });
    try {
      render(<PinOnSnipHandler />);
      act(() => tauriHandlers.get("snip:pin")?.({ path: "C:/shots/a.png", w: 1200, h: 800 }));
      /* 布局视口 1200×675 → maxW=960、maxH=540 → ratio=min(1, 0.8, 0.675)=0.675。 */
      const pinned = useWidgetStore.getState().instances.find((i) => i.type === "pin");
      expect(pinned).toMatchObject({ w: 810, h: 540 });
    } finally {
      document.documentElement.style.removeProperty("--ui-zoom");
      Object.defineProperty(window, "innerWidth", { value: 1024, configurable: true, writable: true });
      Object.defineProperty(window, "innerHeight", { value: 768, configurable: true, writable: true });
    }
  });
});
