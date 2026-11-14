/**
 * 通知历史读取（hydrate）与恢复（restore）失败路径（Tauri 模式单测）。
 *
 * - F5-03：hydrate 失败**不再是整会话一次性**——失败置 hydrateError（不置
 *   hydrated，界面不能把「读不到」渲染成「暂无通知」），并作废模块级 promise
 *   缓存，下一次 hydrate() 会真正重发 IPC。
 * - F5-08：undo 窗口的判定下沉到 store（过期槽不回插）；回插 IPC 失败时回滚
 *   乐观插入并明确提示，而不是 console.warn 后界面仍显示「已恢复」。
 *
 * `hydrating` 是模块级缓存，所以每个用例都用 vi.resetModules() + 动态 import
 * 拿一份全新的 store 实例。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.fn(async (_cmd: string, _args?: unknown): Promise<unknown> => null);

vi.mock("@tauri-apps/api/event", () => ({
  emit: vi.fn(async () => {}),
  listen: vi.fn(async () => () => {})
}));

vi.mock("../../lib/tauri", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../lib/tauri")>();
  return {
    ...mod,
    isTauri: () => true,
    invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args),
    currentWindowLabel: () => "widget-0"
  };
});

vi.mock("../../components/ToastHost", () => ({ pushAppToast: vi.fn() }));

import type { NotificationRecord } from "../../types/bindings/NotificationRecord";

function rec(id: string, createdAt: string, source = "s"): NotificationRecord {
  return { id, source, title: id, body: "", kind: "info", read: false, created_at: createdAt };
}

/** 拿一份全新模块（模块级 hydrating 缓存随之复位）。 */
async function loadStore() {
  vi.resetModules();
  const store = await import("./notification-store");
  const toast = await import("../../components/ToastHost");
  return { store, pushAppToast: vi.mocked(toast.pushAppToast) };
}

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

describe("notification-store · hydrate / restore 失败路径", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockImplementation(async () => null);
  });

  it("hydrate 失败：置失败态且不置 hydrated，重试会真正重发 IPC（F5-03）", async () => {
    const { store } = await loadStore();
    invokeMock.mockRejectedValueOnce(new Error("db locked"));

    await store.useNotificationStore.getState().hydrate();
    let s = store.useNotificationStore.getState();
    expect(s.hydrated).toBe(false);
    expect(s.hydrateError).toContain("db locked");
    expect(invokeMock).toHaveBeenCalledTimes(1);

    /* 关键：缓存已作废——同一个模块实例再调一次会真的再发一次。 */
    invokeMock.mockResolvedValueOnce([rec("a", "2026-10-01T10:00:00Z")]);
    await store.useNotificationStore.getState().hydrate();
    s = store.useNotificationStore.getState();
    expect(invokeMock).toHaveBeenCalledTimes(2);
    expect(s.hydrated).toBe(true);
    expect(s.hydrateError).toBeNull();
    expect(s.records.map((r) => r.id)).toEqual(["a"]);
  });

  it("hydrate 成功后仍是一次性缓存（重挂载不重复拉库）", async () => {
    const { store } = await loadStore();
    invokeMock.mockResolvedValue([]);
    const p1 = store.useNotificationStore.getState().hydrate();
    const p2 = store.useNotificationStore.getState().hydrate();
    expect(p2).toBe(p1);
    await p1;
    await store.useNotificationStore.getState().hydrate();
    expect(invokeMock).toHaveBeenCalledTimes(1);
  });

  it("undo 槽过期后不再回插（窗口判定在 store 侧兜底）（F5-08）", async () => {
    const { store } = await loadStore();
    const s = store.useNotificationStore.getState();
    s.applyRecord(rec("a", "2026-10-01T10:00:00Z"));
    s.deleteRecord("a");
    expect(store.useNotificationStore.getState().undo).not.toBeNull();

    /* 把槽改成「早已过期」：UI 的撤销条已不可点，但 store 仍可能被直接调用。 */
    const stale = store.useNotificationStore.getState().undo!;
    store.useNotificationStore.setState({ undo: { ...stale, at: Date.now() - store.UNDO_WINDOW_MS - 1000 } });
    store.useNotificationStore.getState().restoreDeleted();

    const after = store.useNotificationStore.getState();
    expect(after.records.map((r) => r.id)).toEqual([]);
    expect(after.undo).toBeNull();
  });

  it("恢复回插失败：回滚乐观插入并明确提示（不再静默）（F5-08）", async () => {
    const { store, pushAppToast } = await loadStore();
    const s = store.useNotificationStore.getState();
    s.applyRecord(rec("a", "2026-10-01T10:00:00Z"));
    s.deleteRecord("a");

    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "restore_notification") throw new Error("db read-only");
      return null;
    });
    store.useNotificationStore.getState().restoreDeleted();
    /* 乐观回插先落地（界面瞬间可见），IPC 结果随后到。 */
    expect(store.useNotificationStore.getState().records.map((r) => r.id)).toEqual(["a"]);

    await flush();
    await flush();
    expect(store.useNotificationStore.getState().records).toEqual([]);
    expect(pushAppToast).toHaveBeenCalledTimes(1);
    expect(pushAppToast.mock.calls[0][0]).toBe("恢复失败");
  });
});
