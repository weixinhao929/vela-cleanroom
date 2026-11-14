import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";

const hoisted = vi.hoisted(() => ({
  invoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(),
  handler: null as ((e: { payload: unknown }) => void) | null
}));

vi.mock("./tauri", () => ({
  isTauri: () => true,
  invoke: hoisted.invoke
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: (_event: string, handler: (e: { payload: unknown }) => void) => {
    hoisted.handler = handler;
    return Promise.resolve(() => {});
  }
}));

import {
  clearClipboardHistory,
  deleteClipboardEntry,
  getClipboardEntry,
  getClipboardThumbnail,
  listClipboardHistory,
  restoreClipboardEntry,
  toggleClipboardPin,
  undoDeleteClipboardEntry,
  useClipboardChanged
} from "./clipboard-history";

beforeEach(() => {
  hoisted.invoke.mockReset();
  hoisted.invoke.mockResolvedValue([]);
  hoisted.handler = null;
});

afterEach(() => {
  vi.useRealTimers();
});

describe("clipboard-history · IPC", () => {
  it("列表参数：query/limit/latest 按需携带", async () => {
    await listClipboardHistory({ query: null, limit: 1, latest: true });
    await listClipboardHistory({ query: "abc" });
    expect(hoisted.invoke.mock.calls).toEqual([
      ["list_clipboard_history", { query: null, limit: 1, latest: true }],
      ["list_clipboard_history", { query: "abc" }]
    ]);
  });

  it("恢复/置顶/删除/撤销/清空映射到各自命令", async () => {
    await getClipboardEntry("e1");
    await restoreClipboardEntry("e1");
    await toggleClipboardPin("e1", true);
    await deleteClipboardEntry("e1");
    await undoDeleteClipboardEntry({ kind: "text", text: "hi", files: null });
    await clearClipboardHistory();
    expect(hoisted.invoke.mock.calls.map(([cmd]) => cmd)).toEqual([
      "get_clipboard_entry",
      "restore_clipboard_entry",
      "toggle_clipboard_pin",
      "delete_clipboard_entry",
      "undo_delete_clipboard_entry",
      "clear_clipboard_history"
    ]);
  });

  it("缩略图按 id 缓存，只取一次", async () => {
    hoisted.invoke.mockImplementation(async (cmd: string) =>
      cmd === "get_clipboard_thumbnail" ? "data:image/png;base64,AAA" : null
    );
    await expect(getClipboardThumbnail("e2")).resolves.toBe("data:image/png;base64,AAA");
    await expect(getClipboardThumbnail("e2")).resolves.toBe("data:image/png;base64,AAA");
    expect(hoisted.invoke.mock.calls.filter(([cmd]) => cmd === "get_clipboard_thumbnail")).toHaveLength(1);
  });
});

describe("clipboard-history · useClipboardChanged", () => {
  it("150ms 合并；pin 与 inactive 事件跳过", async () => {
    vi.useFakeTimers();
    const onChange = vi.fn();
    const { rerender } = renderHook(({ active }) => useClipboardChanged(active, onChange), {
      initialProps: { active: true }
    });
    await act(async () => {});
    act(() => {
      hoisted.handler?.({ payload: null });
      hoisted.handler?.({ payload: "text" });
    });
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(onChange).toHaveBeenCalledTimes(1);

    act(() => hoisted.handler?.({ payload: "pin" }));
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(onChange).toHaveBeenCalledTimes(1);

    rerender({ active: false });
    act(() => hoisted.handler?.({ payload: "files" }));
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(onChange).toHaveBeenCalledTimes(1);
  });
});
