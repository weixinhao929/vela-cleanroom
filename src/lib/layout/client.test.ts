import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * M3 快照/事件竞态回归（2026-11-06 真机 E2E 发现）：
 * 空库首启的播种写入可能早于某窗口的布局快照；只订阅不追平会让该窗
 * 永远停在空布局。`layoutSnapshotStable` 必须先确认监听就绪，再在
 * 「读到快照 ↔ 事件 revision 更新」之间重读直到追平。
 */

const listenMock = vi.fn();
const invokeMock = vi.fn();

vi.mock("@tauri-apps/api/event", () => ({
  listen: (name: string, cb: (e: { payload: unknown }) => void) => listenMock(name, cb)
}));

vi.mock("../tauri", () => ({
  invoke: (...args: unknown[]) => invokeMock(...(args as [string]))
}));

async function loadClient() {
  vi.resetModules();
  return import("./client");
}

const internals = () => window as unknown as { __TAURI_INTERNALS__?: unknown };

beforeEach(() => {
  listenMock.mockReset();
  invokeMock.mockReset();
  internals().__TAURI_INTERNALS__ = {};
});

afterEach(() => {
  delete internals().__TAURI_INTERNALS__;
});

describe("layoutSnapshotStable", () => {
  it("监听先就绪；快照被事件 revision 超越时重读", async () => {
    let fire: ((e: { payload: unknown }) => void) | null = null;
    let resolveFirst: ((v: unknown) => void) | null = null;
    listenMock.mockImplementation(async (_name: string, cb: (e: { payload: unknown }) => void) => {
      fire = cb;
      return () => {};
    });
    invokeMock
      .mockImplementationOnce(() => new Promise((resolve) => (resolveFirst = resolve)))
      .mockResolvedValueOnce({ revision: 5, screen: "0" });

    const client = await loadClient();
    const pending = client.layoutSnapshotStable("0");
    await vi.waitFor(() => expect(invokeMock).toHaveBeenCalledTimes(1));
    expect(listenMock).toHaveBeenCalledTimes(1);

    // 第一次快照还在路上时，另一个窗口的写入事件先到（revision 5）。
    fire!({ payload: { revision: 5, kind: "views" } });
    resolveFirst!({ revision: 1, screen: "0" });

    await expect(pending).resolves.toMatchObject({ revision: 5 });
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });

  it("无事件超越时只读一次快照", async () => {
    listenMock.mockResolvedValue(() => {});
    invokeMock.mockResolvedValue({ revision: 3, screen: "0" });

    const client = await loadClient();
    await expect(client.layoutSnapshotStable("0")).resolves.toMatchObject({ revision: 3 });
    expect(invokeMock).toHaveBeenCalledTimes(1);
  });

  it("无 Tauri 运行时（浏览器 dev / 单测）不注册监听", async () => {
    delete internals().__TAURI_INTERNALS__;
    const client = await loadClient();
    await client.ensureLayoutListening();
    expect(listenMock).not.toHaveBeenCalled();
  });
});
