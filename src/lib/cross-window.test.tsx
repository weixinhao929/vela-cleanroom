import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";

/**
 * 跨窗口同步 hook 回归（mock 掉 Tauri 事件层，其余 store 真实参与）。
 *
 * M6 后本 hook 只剩：focus 投影启动、视图切换指令、番茄钟运行态通道与
 * 恢复/重置的 pause-ack 协议。任务 / 截止 / 专注记录 / 配置 / 习惯已在
 * SQLite，由 `state:focus` 驱动（投影单测见 lib/focus/projection.test.ts）。
 */

const handlers = new Map<string, (e: { payload: unknown }) => void>();
const emitMock = vi.fn(async (_name: string, _payload?: unknown) => {});

vi.mock("@tauri-apps/api/event", () => ({
  emit: (name: string, payload?: unknown) => emitMock(name, payload),
  listen: vi.fn(async (name: string, cb: (e: { payload: unknown }) => void) => {
    handlers.set(name, cb);
    return () => handlers.delete(name);
  })
}));

vi.mock("./tauri", async (importOriginal) => {
  const mod = await importOriginal<typeof import("./tauri")>();
  return {
    ...mod,
    isTauri: () => true,
    // focus 投影启动时会拉一次快照：返回空投影，避免把 mock 的 null 当载荷。
    invoke: vi.fn(async (cmd: string) =>
      cmd === "focus_snapshot"
        ? {
            revision: 0,
            tasks: [],
            deadlines: [],
            sessions: [],
            interruptions: [],
            pomodoroConfig: null,
            habits: null,
            pomodoroControl: null
          }
        : null
    )
  };
});

import { SYNC_EVENTS, useCrossWindowSync } from "./cross-window";
import * as tauriEvent from "@tauri-apps/api/event";
import { INSTANCE_ID } from "./sync/events";
import { currentScreenId, useWidgetStore, type WidgetInstance } from "../widget/widget-store";
import { isPersistSuspended, resetPersistGateForTests } from "./persist-gate";

const inst = (id: string): WidgetInstance => ({ id, type: "clock", x: 0, y: 0, w: 320, h: 200, z: 1 });

async function mountSync() {
  const r = renderHook(() => useCrossWindowSync());
  await vi.waitFor(() => expect(handlers.has(SYNC_EVENTS.viewSwitch)).toBe(true));
  return r;
}

describe("useCrossWindowSync", () => {
  beforeEach(() => {
    localStorage.clear();
    handlers.clear();
    emitMock.mockClear();
    resetPersistGateForTests();
    useWidgetStore.setState({ instances: [], selectedId: null, selectedIds: [] });
  });
  afterEach(() => {
    resetPersistGateForTests();
  });

  it("挂载后只注册本 hook 负责的通道与 pause-ack 协议", async () => {
    const r = await mountSync();
    /* M0 / M6 后的分工：notes / gallery / bookmarks / clipboard-preview /
       calendar-append 由各自模块监听；任务 / 截止 / 专注记录 / 习惯改走
       Rust 的 state:focus（focus 投影在 startFocusProjection 内注册）。 */
    const moduleLocal = new Set<string>([
      SYNC_EVENTS.gallery,
      SYNC_EVENTS.bookmarks,
      SYNC_EVENTS.clipboardHidePreview,
      SYNC_EVENTS.calendarAppend,
      SYNC_EVENTS.persistAcked
    ]);
    for (const name of Object.values(SYNC_EVENTS)) {
      expect(handlers.has(name), name).toBe(moduleLocal.has(name) ? false : true);
    }
    expect(handlers.has("sync:persist-pause")).toBe(true);
    expect(handlers.has("sync:persist-resume")).toBe(true);
    expect(handlers.has("state:focus")).toBe(true);
    r.unmount();
  });

  it("persist-pause 置位闸门并以字符串 instanceId 回 ack；resume 复位", async () => {
    const r = await mountSync();
    expect(isPersistSuspended()).toBe(false);
    act(() => handlers.get("sync:persist-pause")!({ payload: undefined }));
    expect(isPersistSuspended()).toBe(true);
    await vi.waitFor(() => expect(emitMock).toHaveBeenCalledWith("sync:persist-acked", expect.any(String)));

    act(() => handlers.get("sync:persist-resume")!({ payload: undefined }));
    expect(isPersistSuspended()).toBe(false);
    r.unmount();
  });
});

describe("useCrossWindowSync · sync:view-switch", () => {
  const viewEmits = () => emitMock.mock.calls.filter(([name]) => name === SYNC_EVENTS.viewSwitch);
  const layoutKey = (view: string) => `focus-desk.screen.0.widgets.${view}.v1`;
  const st = () => useWidgetStore.getState();

  beforeEach(() => {
    localStorage.clear();
    handlers.clear();
    emitMock.mockClear();
    resetPersistGateForTests();
    useWidgetStore.setState({ instances: [], selectedId: null, selectedIds: [], activeView: "home" });
  });
  afterEach(() => {
    resetPersistGateForTests();
    useWidgetStore.setState({ instances: [], activeView: "home" });
  });

  it("本地切换视图即时广播，载荷带 instanceId / screenId / 目标视图", async () => {
    const r = await mountSync();
    act(() => st().setActiveView("work"));
    await vi.waitFor(() => expect(viewEmits()).toHaveLength(1));
    const p = viewEmits()[0][1] as { instanceId: string; screenId: string; view: string };
    expect(typeof p.instanceId).toBe("string");
    expect(p.screenId).toBe(currentScreenId());
    expect(p.view).toBe("work");
    r.unmount();
  });

  it("接收端跟随远端切换：换成目标视图并载入其布局，切走前当前视图布局已落盘；回声 / 跨屏不采纳", async () => {
    const r = await mountSync();
    localStorage.setItem(layoutKey("work"), JSON.stringify([inst("w1")]));
    act(() => st().addWidget("clock", { w: 320, h: 200 }));
    const me = INSTANCE_ID;
    const onView = handlers.get(SYNC_EVENTS.viewSwitch)!;

    act(() => onView({ payload: { instanceId: me, screenId: currentScreenId(), view: "work" } }));
    expect(st().activeView).toBe("home");

    act(() => onView({ payload: { instanceId: "peer", screenId: "1", view: "work" } }));
    expect(st().activeView).toBe("home");

    act(() => onView({ payload: { instanceId: "peer", screenId: currentScreenId(), view: "work" } }));
    expect(st().activeView).toBe("work");
    expect(st().instances.map((i) => i.id)).toEqual(["w1"]);
    expect(JSON.parse(localStorage.getItem(layoutKey("home"))!)).toHaveLength(1);
    expect(localStorage.getItem("focus-desk.screen.0.widgets.view.v1")).toBe("work");
    r.unmount();
  });

  it("应用远端切换期间不回播（两窗口不会互切成环）", async () => {
    const r = await mountSync();
    const onView = handlers.get(SYNC_EVENTS.viewSwitch)!;
    act(() => onView({ payload: { instanceId: "peer", screenId: currentScreenId(), view: "focus" } }));
    expect(st().activeView).toBe("focus");
    await new Promise((res) => setTimeout(res, 150));
    expect(viewEmits()).toHaveLength(0);
    r.unmount();
  });
});

describe("useCrossWindowSync · T-13 监听链中途失败的自拆", () => {
  /** 包装 listen mock：指定事件名的注册直接 reject，其余走原实现。 */
  function rejectListenOn(badName: string): () => void {
    const listenMock = vi.mocked(tauriEvent.listen);
    const realImpl = listenMock.getMockImplementation()!;
    const wrapped = (async (name: string, cb: (e: { payload: unknown }) => void) => {
      if (name === badName) throw new Error("ipc down");
      return realImpl(name as never, cb as never);
    }) as unknown as typeof realImpl;
    listenMock.mockImplementation(wrapped);
    return () => listenMock.mockImplementation(realImpl);
  }

  beforeEach(() => {
    localStorage.clear();
    handlers.clear();
    emitMock.mockClear();
    resetPersistGateForTests();
  });

  it("主链注册失败：失败上报、无 unhandled rejection，监听不会残留", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const restore = rejectListenOn(SYNC_EVENTS.viewSwitch);
    try {
      const r = renderHook(() => useCrossWindowSync());
      await vi.waitFor(() =>
        expect(errSpy).toHaveBeenCalledWith("[sync] cross-window listen chain interrupted:", expect.any(Error))
      );
      expect(handlers.has(SYNC_EVENTS.viewSwitch)).toBe(false);
      r.unmount();
    } finally {
      restore();
      errSpy.mockRestore();
    }
  });

  it("persist-gate 的 resume 注册失败：已注册的 pause 监听被拆（不再半残泄漏）", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const restore = rejectListenOn("sync:persist-resume");
    try {
      const r = renderHook(() => useCrossWindowSync());
      await vi.waitFor(() =>
        expect(errSpy).toHaveBeenCalledWith("[sync] persist-gate listen failed", expect.any(Error))
      );
      expect(handlers.has("sync:persist-pause")).toBe(false);
      r.unmount();
    } finally {
      restore();
      errSpy.mockRestore();
    }
  });
});
