import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * P1-1 回归：便签投影的 revision 只由 notes 实体推进；自回声不覆盖本窗缓存。
 * 此前任意 layout 事件都会推进 lastRevision，启动快照随后被整体丢弃。
 */

const invokeMock = vi.fn();
let eventHandler: ((event: { payload: unknown }) => void) | null = null;

vi.mock("../tauri", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../tauri")>();
  return {
    ...mod,
    isTauri: () => true,
    currentWindowLabel: () => "widget-0",
    invoke: (...args: unknown[]) => invokeMock(...(args as [string]))
  };
});

vi.mock("@tauri-apps/api/event", () => ({
  listen: async (_name: string, cb: (event: { payload: unknown }) => void) => {
    eventHandler = cb;
    return () => {};
  }
}));

async function loadStore() {
  vi.resetModules();
  return import("./notes-store");
}

beforeEach(() => {
  localStorage.clear();
  invokeMock.mockReset();
  eventHandler = null;
});

describe("notes projection", () => {
  it("非 notes 事件不推进 notes revision，启动快照仍能补上其它实例", async () => {
    invokeMock.mockResolvedValue({
      revision: 5,
      notes: { n1: { notes: [{ id: "a", text: "来自快照", updatedAt: "2026-11-07T00:00:00Z" }] } }
    });
    const store = await loadStore();
    const stop = store.startNotesProjection();
    await vi.waitFor(() => expect(eventHandler).not.toBeNull());

    // 一条 views 事件先到（revision 10）：不能把 notes 快照（rev 5）否决。
    eventHandler!({ payload: { revision: 10, kind: "views", screen: "0" } });
    await vi.waitFor(() => expect(invokeMock).toHaveBeenCalledWith("layout_notes_all"));
    await vi.waitFor(() => expect(store.loadNotes("n1").map((n) => n.id)).toEqual(["a"]));
    stop();
  });

  it("本窗自回声不覆盖已提交的本地便签表", async () => {
    invokeMock.mockResolvedValue({ revision: 5, notes: { n1: { notes: [] } } });
    const store = await loadStore();
    const stop = store.startNotesProjection();
    await vi.waitFor(() => expect(eventHandler).not.toBeNull());
    await vi.waitFor(() => expect(invokeMock).toHaveBeenCalledWith("layout_notes_all"));

    store.saveNotes("n1", [{ id: "local", text: "本地动作", updatedAt: "2026-11-07T00:00:00Z" }]);
    eventHandler!({
      payload: { revision: 6, kind: "notes", source: "widget-0", instanceId: "n1", notes: [] }
    });
    expect(store.loadNotes("n1").map((n) => n.id)).toEqual(["local"]);
    stop();
  });
});
