import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NotificationRecord } from "../types/bindings/NotificationRecord";

/**
 * 通知派发门控链（DOCK 改造）：门控通过即留档（DOM 事件可观测），免打扰
 * 压制 toast/提示音但不压制留档，双重关闭（toast+sound 全关）不留档。
 * 浏览器模式下 recordHistory 走本地构造记录 + 本窗口广播。
 *
 * 本文件同时覆盖：
 *  - P1-06：隐藏/遮挡时应用内通知回落 OS 通知（三个事实源）；
 *  - P1-12：番茄通知的跨窗去重键（同键一次、不同键两次、写入失败仍发）。
 */

const settingsState: {
  notifications: Record<string, unknown>;
  extra: Record<string, unknown>;
} = {
  notifications: {},
  extra: {}
};

vi.mock("../store/settings-store", () => ({
  useSettingsStore: {
    getState: () => ({
      notifications: {
        pomodoroEnabled: true,
        pomodoroModeSwitch: true,
        pomodoroToast: true,
        pomodoroSound: true,
        todoEnabled: true,
        todoOverdue: true,
        todoToast: true,
        todoSound: true,
        ...settingsState.notifications
      },
      extra: { focusMode: "off", ...settingsState.extra }
    })
  }
}));

vi.mock("../components/ToastHost", () => ({ pushAppToast: vi.fn() }));

/* P1-06：两路「其实看不见」的事实源直接 mock；visibilityState 由用例改写。
   occlusion 其余导出（configureOcclusionGate 等）保留真实实现——use-covered
   在模块初始化时会用到。 */
const occ = { layerHidden: false, presence: false };
vi.mock("./occlusion", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./occlusion")>()),
  isLayerHidden: () => occ.layerHidden,
  isPresenceCovered: () => occ.presence
}));

/* presence 监听安装点：只关心「被惰性调用过」。其余导出供 use-now 消费。 */
const watching = { calls: 0 };
vi.mock("./use-covered", () => ({
  ensureCoveredWatching: () => {
    watching.calls += 1;
  },
  coveredTickGate: () => false,
  subscribeCoveredChange: () => () => {}
}));

/* 提示音通道：playEventSound 返回 false 时回落 playChime（jsdom 无 WebAudio，
   静默返回）。用它的调用次数代表「声音通道发了一次」。 */
vi.mock("./chimes", () => ({ playEventSound: vi.fn(() => false) }));

import { pomodoroNotification, sourceNotify, todoNotification, NOTIFICATION_RECORDED_EVENT } from "./notifications";
import { pushAppToast } from "../components/ToastHost";
import { playEventSound } from "./chimes";
import { setDnd } from "./dnd";

const toastMock = vi.mocked(pushAppToast);
const eventSoundMock = vi.mocked(playEventSound);

/** OS 通知通道的可观测替身：jsdom 没有 Notification，这里补一个。 */
const osNotifications: string[] = [];
class FakeNotification {
  static permission: NotificationPermission = "granted";
  constructor(title: string) {
    osNotifications.push(title);
  }
}

function setVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
}

describe("notifications 入史与免打扰门控", () => {
  const recorded: NotificationRecord[] = [];
  const onRecorded = (e: Event) => recorded.push((e as CustomEvent<NotificationRecord>).detail);

  beforeEach(() => {
    recorded.length = 0;
    settingsState.notifications = {};
    settingsState.extra = { focusMode: "off" };
    setDnd(false);
    window.addEventListener(NOTIFICATION_RECORDED_EVENT, onRecorded);
    return () => window.removeEventListener(NOTIFICATION_RECORDED_EVENT, onRecorded);
  });

  it("sourceNotify：门控通过即留档；来源关闭则完全无痕", () => {
    sourceNotify("habit", "打卡提醒", "今天还没打卡");
    expect(recorded).toHaveLength(1);
    expect(recorded[0].source).toBe("habit");
    expect(recorded[0].kind).toBe("info");

    settingsState.notifications = { sources: { habit: false } };
    sourceNotify("habit", "打卡提醒", "今天还没打卡");
    expect(recorded).toHaveLength(1);
  });

  it("免打扰：留档照常，toast/提示音被压制（响铃通道静默）", () => {
    setDnd(true);
    pomodoroNotification({ kind: "complete", title: "专注完成", body: "休息一下" });
    expect(recorded).toHaveLength(1);
    expect(recorded[0].kind).toBe("pomodoro");
    // dnd 下 playChime 静默不抛错（WebAudio 在 jsdom 缺失走 try 包裹）。
  });

  it("toast+sound 全关：无任何通道发射 → 不留档", () => {
    settingsState.notifications = { pomodoroToast: false, pomodoroSound: false };
    pomodoroNotification({ kind: "complete", title: "专注完成", body: "休息" });
    expect(recorded).toHaveLength(0);

    settingsState.notifications = { todoToast: false, todoSound: false };
    todoNotification({ title: "任务逾期", body: "交周报" });
    expect(recorded).toHaveLength(0);
  });

  it("仅响铃开启：仍留档（用户没看到弹窗更需要历史可回看）", () => {
    settingsState.notifications = { pomodoroToast: false, pomodoroSound: true };
    pomodoroNotification({ kind: "mode-switch", title: "进入休息", body: "" });
    expect(recorded).toHaveLength(1);
    expect(recorded[0].source).toBe("pomodoro");
  });

  it("专注沉浸静音：sourceNotify / todoNotification 不留档（既有语义不变）", () => {
    settingsState.extra = { focusMode: "deep" };
    sourceNotify("habit", "打卡提醒", "");
    todoNotification({ title: "任务逾期", body: "" });
    expect(recorded).toHaveLength(0);
  });
});

describe("dispatchToast · P1-06 看不见时回落 OS 通知", () => {
  beforeEach(() => {
    occ.layerHidden = false;
    occ.presence = false;
    watching.calls = 0;
    toastMock.mockClear();
    eventSoundMock.mockClear();
    osNotifications.length = 0;
    settingsState.notifications = {};
    settingsState.extra = { focusMode: "off" };
    setDnd(false);
    setVisibility("visible");
    vi.stubGlobal("Notification", FakeNotification);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    occ.layerHidden = false;
    occ.presence = false;
    setVisibility("visible");
  });

  const fire = () => pomodoroNotification({ kind: "mode-switch", title: "阶段完成", body: "休息一下" });

  it("可见 + 未遮挡：应用内 toast 一次，OS 通知不发", async () => {
    fire();
    expect(toastMock).toHaveBeenCalledTimes(1);
    expect(osNotifications).toHaveLength(0);
    // 惰性安装 presence 监听（动态 import；幂等由 ensureCoveredWatching 保证）。
    await vi.waitFor(() => expect(watching.calls).toBeGreaterThan(0));
  });

  it("visibilityState=hidden（最小化）：toast 不发，回落 OS 通知", () => {
    setVisibility("hidden");
    fire();
    expect(toastMock).not.toHaveBeenCalled();
    expect(osNotifications).toEqual(["阶段完成"]);
  });

  it("layerHidden（热键/托盘隐藏小组件层，visibilityState 仍是 visible）：回落 OS 通知", () => {
    occ.layerHidden = true;
    fire();
    expect(document.visibilityState).toBe("visible");
    expect(toastMock).not.toHaveBeenCalled();
    expect(osNotifications).toEqual(["阶段完成"]);
  });

  it("presence 原始 covered（前台全屏盖住）：回落 OS 通知", () => {
    occ.presence = true;
    fire();
    expect(toastMock).not.toHaveBeenCalled();
    expect(osNotifications).toEqual(["阶段完成"]);
  });

  it("浏览器模式（无 Notification API）：回落路径不抛错", () => {
    vi.unstubAllGlobals();
    setVisibility("hidden");
    expect(() => fire()).not.toThrow();
    expect(toastMock).not.toHaveBeenCalled();
  });
});

describe("pomodoroNotification · P1-12 跨窗去重键", () => {
  const recorded: NotificationRecord[] = [];
  const onRecorded = (e: Event) => recorded.push((e as CustomEvent<NotificationRecord>).detail);

  beforeEach(() => {
    localStorage.clear();
    recorded.length = 0;
    settingsState.notifications = {};
    settingsState.extra = { focusMode: "off" };
    setDnd(false);
    setVisibility("visible");
    occ.layerHidden = false;
    occ.presence = false;
    toastMock.mockClear();
    eventSoundMock.mockClear();
    window.addEventListener(NOTIFICATION_RECORDED_EVENT, onRecorded);
    return () => window.removeEventListener(NOTIFICATION_RECORDED_EVENT, onRecorded);
  });

  afterEach(() => setVisibility("visible"));

  const focusOpts = (dedupeKey?: string) => ({
    kind: "mode-switch" as const,
    title: "阶段完成",
    body: "休息一下",
    sound: { event: "focus-end" as const },
    dedupeKey
  });

  it("同键两次 → toast / 留档 / 铃声各一次；不同键 → 再发一次", () => {
    const a = focusOpts("focus:2026-08-18T02:00:00.000Z:2026-08-18");
    pomodoroNotification(a);
    pomodoroNotification(a);
    expect(toastMock).toHaveBeenCalledTimes(1);
    expect(recorded).toHaveLength(1);
    expect(eventSoundMock).toHaveBeenCalledTimes(1);

    pomodoroNotification(focusOpts("focus:2026-08-18T03:00:00.000Z:2026-08-18"));
    expect(toastMock).toHaveBeenCalledTimes(2);
    expect(recorded).toHaveLength(2);
    expect(eventSoundMock).toHaveBeenCalledTimes(2);
  });

  it("本窗 toast/sound 全关时不得占键（键在通道判断之后才标记）", () => {
    settingsState.notifications = { pomodoroToast: false, pomodoroSound: false };
    const a = focusOpts("focus:2026-08-18T02:00:00.000Z:2026-08-18");
    pomodoroNotification(a);
    expect(toastMock).not.toHaveBeenCalled();
    expect(recorded).toHaveLength(0);

    // 另一窗（通道开着）随后发同一事件：必须真的发出去，而不是被前者占键吞掉。
    settingsState.notifications = {};
    pomodoroNotification(a);
    expect(toastMock).toHaveBeenCalledTimes(1);
    expect(recorded).toHaveLength(1);
  });

  it("localStorage.setItem 抛错（tryMarkOnce 返回 error）→ 仍发送", () => {
    const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    try {
      const a = focusOpts("focus:2026-08-18T02:00:00.000Z:2026-08-18");
      pomodoroNotification(a);
      pomodoroNotification(a);
      // 写不进键 = 无法判重：宁可重复（两次都发），不可丢失。
      expect(toastMock).toHaveBeenCalledTimes(2);
      expect(recorded).toHaveLength(2);
    } finally {
      spy.mockRestore();
    }
  });

  it("无 dedupeKey（调用方不知道段起始）：不判重，照常发", () => {
    pomodoroNotification(focusOpts(undefined));
    pomodoroNotification(focusOpts(undefined));
    expect(toastMock).toHaveBeenCalledTimes(2);
  });
});
