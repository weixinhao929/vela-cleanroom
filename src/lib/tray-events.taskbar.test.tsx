/**
 * [TB-TRAY] B1（审计修复）回归：`tray:taskbar-enabled` 的消费者从设置窗移到
 * widget-0（主小组件窗）。此前事件只在设置窗监听（isSettingsWindow 门控），而
 * 设置窗「关闭即销毁」——托盘/快捷键翻转总开关发生在设置窗不在时，localStorage
 * 权威源不更新，重启后还被 reconcile 用陈旧 LS 反向覆盖镜像（用户操作被静默
 * 撤销）。与 tray:anticapture 同款 widget-0 模式。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "@testing-library/react";

const listeners = new Map<string, (e: { payload: unknown }) => void>();
const invokeMock = vi.fn(async (_cmd: string, _args?: unknown): Promise<unknown> => null);
let primary = true;
/** T-13 测试用：指定事件名的 listen 注册直接 reject（其余照常）。 */
let rejectOn: string | null = null;
/** FL-01：主窗标记的订阅端（模拟 tauri.ts 的 useSyncExternalStore 通道）。 */
const primarySubs = new Set<() => void>();
/** FL-01：resolvePrimaryWidget 的返回值（未就绪时挂起的 promise）。 */
let primaryResolve: Promise<void> = Promise.resolve();
/** 写入「Rust 已取回真实标记」并通知订阅组件（等价 setPrimaryWidgetFlag）。 */
function setPrimary(next: boolean) {
  primary = next;
  for (const cb of primarySubs) cb();
}

vi.mock("@tauri-apps/api/event", () => ({
  listen: (event: string, handler: (e: { payload: unknown }) => void) => {
    if (event === rejectOn) return Promise.reject(new Error("ipc down"));
    listeners.set(event, handler);
    return Promise.resolve(() => listeners.delete(event));
  },
  // openSettingsPageTo 的「窗口已存在」通道：app:navigate-settings 走 emit。
  emit: () => Promise.resolve()
}));

vi.mock("./tauri", async (importOriginal) => {
  const mod = await importOriginal<typeof import("./tauri")>();
  const React = await import("react");
  return {
    ...mod,
    isTauri: () => true,
    isPrimaryWidgetWindow: () => primary,
    // FL-01：真实实现走 useSyncExternalStore(subscribePrimaryWidget, …)；
    // 这里保留同样的「订阅 → 值变化重渲」语义，只是把状态源换成测试可控的。
    usePrimaryWidgetWindow: () => React.useSyncExternalStore(subscribePrimary, () => primary),
    resolvePrimaryWidget: () => primaryResolve,
    openSettingsWindow: async () => {},
    invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args)
  };
});

function subscribePrimary(cb: () => void): () => void {
  primarySubs.add(cb);
  return () => {
    primarySubs.delete(cb);
  };
}

vi.mock("./notifications", () => ({ notifyUser: async () => {} }));
vi.mock("./local-backup", () => ({ flushMirrorSync: async () => {} }));
vi.mock("./persist-error", () => ({ reportPersistError: () => async () => {} }));
vi.mock("./persistence/sqlite", async (importOriginal) => {
  const mod = await importOriginal<typeof import("./persistence/sqlite")>();
  return {
    ...mod,
    sqliteRepo: {
      ...mod.sqliteRepo,
      getSetting: async () => null,
      setSetting: async () => {},
      createBackup: async () => {}
    }
  };
});
vi.mock("../components/ToastHost", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../components/ToastHost")>();
  return { ...mod, showToast: () => {} };
});

import { useTrayEvents } from "./tray-events";
import { useSettingsStore } from "../store/settings-store";

function Probe() {
  useTrayEvents();
  return null;
}

const emit = (event: string, payload: unknown) =>
  act(async () => {
    listeners.get(event)?.({ payload });
  });

beforeEach(() => {
  localStorage.clear();
  listeners.clear();
  invokeMock.mockReset();
  primary = true;
  primarySubs.clear();
  primaryResolve = Promise.resolve();
  rejectOn = null;
});

describe("tray-events · tray:taskbar-enabled 消费者（B1）", () => {
  it("widget-0（primary）消费事件：setTaskbar 落 localStorage 权威源", async () => {
    useSettingsStore.setState((s) => ({
      general: { ...s.general, taskbar: { ...s.general.taskbar, enabled: false } }
    }));
    const { render } = await import("@testing-library/react");
    render(<Probe />);
    // 订阅是异步建立的。
    await act(async () => {
      await Promise.resolve();
    });
    expect(listeners.has("tray:taskbar-enabled")).toBe(true);

    await emit("tray:taskbar-enabled", true);
    expect(useSettingsStore.getState().general.taskbar.enabled).toBe(true);

    await emit("tray:taskbar-enabled", false);
    expect(useSettingsStore.getState().general.taskbar.enabled).toBe(false);

    // 非布尔载荷忽略。
    await emit("tray:taskbar-enabled", "yes");
    expect(useSettingsStore.getState().general.taskbar.enabled).toBe(false);
  });

  it("非 primary 窗口不注册任务栏开关监听（单消费者纪律，D-1/D-2）", async () => {
    primary = false;
    const { render } = await import("@testing-library/react");
    render(<Probe />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(listeners.has("tray:taskbar-enabled")).toBe(false);
    expect(listeners.has("tray:anticapture")).toBe(false);
  });

  /* T-13（第三轮审查修复）：旧实现 Promise.all(jobs) 任一 reject 时整组
     unlisten 丢失且 IIFE 无 .catch（unhandledrejection），已注册的托盘/快捷键
     监听泄漏到 reload。修复后逐个注册入列，失败先拆已注册者再上报。 */
  it("T-13：注册链中途 reject 时已注册监听被拆除并上报（不再泄漏）", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    rejectOn = "shortcut:toggle-pomodoro"; // 第 2 个注册：首个 tray:new-task 已入列
    try {
      const { render } = await import("@testing-library/react");
      render(<Probe />);
      // 以失败上报为完成信号（listeners 初始为空，「尚未注册」不能当拆除证据）。
      await vi.waitFor(() =>
        expect(errSpy).toHaveBeenCalledWith("[tray-events] listen chain interrupted:", expect.any(Error))
      );
      // 失败点之前已注册的 tray:new-task 已被 catch 拆除；失败点之后从未注册。
      expect(listeners.has("tray:new-task")).toBe(false);
      expect(listeners.has("tray:taskbar-enabled")).toBe(false);
    } finally {
      rejectOn = null;
      errSpy.mockRestore();
    }
  });
});

/* FL-01（P1）：主窗标记此前在 `[]` effect 里被**一次性**同步读取。启动期
   缓存未取回时读到的是乐观值（label === "widget-0"）；没有显示器落在 slot 0
   的机器上真实主窗返回 false 且 effect 永不重跑，于是 tray:new-task /
   shortcut:* / tray:anticapture / tray:taskbar-enabled 整族不注册。
   修复后：标记走响应式 usePrimaryWidgetWindow 并进依赖——未就绪（乐观 false）
   时不注册主窗专属监听，Rust 取回真实值（widget:primary-changed 或首次
   resolve）后 hook 重渲 → effect 以新值重跑 → 注册。 */
describe("tray-events · 主窗标记竞态（FL-01）", () => {
  it("标记未就绪（乐观 false）时不注册主窗专属监听；就绪后自动注册", async () => {
    // 乐观值：本窗 label 不是 widget-0（标记尚未从 Rust 取回，且无法用槽位猜）。
    primary = false;
    let release!: () => void;
    primaryResolve = new Promise<void>((resolve) => {
      release = () => {
        setPrimary(true);
        resolve();
      };
    });

    const { render } = await import("@testing-library/react");
    render(<Probe />);
    await act(async () => {
      await Promise.resolve();
    });
    // 未就绪：主窗专属的一整族都不注册（多注册会双写会话 / 通知 ×N）。
    expect(listeners.has("tray:new-task")).toBe(false);
    expect(listeners.has("shortcut:toggle-pomodoro")).toBe(false);
    expect(listeners.has("shortcut:toggle-edit-mode")).toBe(false);
    expect(listeners.has("tray:anticapture")).toBe(false);
    expect(listeners.has("tray:taskbar-enabled")).toBe(false);
    // 全窗口监听不受主窗标记影响：任何窗口都要能呼出设置。
    expect(listeners.has("tray:open-settings")).toBe(true);
    /* P1-05：整体 reload 不在这里注册——卫星窗不经过本 hook，由
       lib/reload-all.ts 在各入口 bootstrap 时安装（见 reload-all.test.ts）。 */
    expect(listeners.has("app:reload-all")).toBe(false);

    // Rust 返回真实标记为 true：订阅者重渲 → effect 以新值重跑。
    await act(async () => {
      release();
    });
    await vi.waitFor(() => expect(listeners.has("tray:new-task")).toBe(true));
    expect(listeners.has("shortcut:toggle-pomodoro")).toBe(true);
    expect(listeners.has("shortcut:toggle-edit-mode")).toBe(true);
    expect(listeners.has("tray:anticapture")).toBe(true);
    expect(listeners.has("tray:taskbar-enabled")).toBe(true);

    // 反过来：主窗易主（widget 窗集增减）时旧主窗撤销专属监听，只剩全窗监听。
    await act(async () => {
      setPrimary(false);
    });
    await vi.waitFor(() => {
      expect(listeners.has("tray:new-task")).toBe(false);
      expect(listeners.has("tray:taskbar-enabled")).toBe(false);
      // 全窗口监听在新效应里重排完成后仍在（cleanup 先撤、随即重挂）。
      expect(listeners.has("tray:open-settings")).toBe(true);
    });
  });
});
