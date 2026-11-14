/**
 * W-067 速记窗 · 关闭即隐藏（P2-16 / P2-14）。
 *
 * 背景：`quick-note` 此前没有 CloseRequested 处理器，前端 `close()` 直接销毁
 * 窗口 → 每次热键都命中「窗不存在」分支、在主线程内联冷建 WebView2
 * （0.3–1s 全应用停摆），RW-06 的复用落位分支成为死代码；capability 撤掉
 * allow-show / allow-hide 后，显示/隐藏只能走 Rust 的 self_window_action。
 *
 * 这里钉两件事：
 *  ① 前端关闭改为 `self_window_action("hide")`，并就地清掉草稿（隐藏不销毁
 *    React 树，不清就会在下次呼出时「复活」上一次的正文）；
 *  ② Alt+F4（Rust 侧 CloseRequested → hide）通过 `quick-note:hidden` 通知本窗复位。
 */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  const handlers = new Map<string, () => void>();
  return { handlers, invoke: vi.fn(async () => undefined), saveNotes: vi.fn() };
});

vi.mock("../lib/tauri", () => ({ invoke: h.invoke }));

vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, cb: () => void) => {
    h.handlers.set(name, cb);
    return () => {};
  }
}));

vi.mock("../lib/layout/notes-store", () => ({
  pickQuickNoteTarget: () => "quicknote",
  loadNotes: () => [],
  saveNotes: h.saveNotes,
  flushNotesToBackend: vi.fn(async () => {})
}));

import { QuickNoteView } from "./QuickNoteView";

function typeDraft(text: string) {
  const box = screen.getByRole("textbox") as HTMLTextAreaElement;
  fireEvent.change(box, { target: { value: text } });
  return box;
}

describe("QuickNoteView · 关闭即隐藏（P2-16）", () => {
  beforeEach(() => {
    h.handlers.clear();
    h.invoke.mockClear();
    h.saveNotes.mockClear();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("Esc 关闭走 self_window_action(hide)，并清空草稿", () => {
    render(<QuickNoteView />);
    const box = typeDraft("半截草稿");
    fireEvent.keyDown(box, { key: "Escape" });
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(h.invoke).toHaveBeenCalledWith("self_window_action", { action: "hide" });
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
  });

  it("Rust 侧 Alt+F4（quick-note:hidden）同样复位草稿", async () => {
    vi.useRealTimers();
    render(<QuickNoteView />);
    await vi.waitFor(() => {
      if (!h.handlers.has("quick-note:hidden")) throw new Error("listener not ready");
    });
    const box = typeDraft("别丢");
    act(() => {
      h.handlers.get("quick-note:hidden")!();
    });
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
    expect(box).toBeTruthy();
  });

  it("Ctrl+Enter 保存后同样走 hide（不再销毁窗口）", async () => {
    render(<QuickNoteView />);
    const box = typeDraft("一条速记");
    fireEvent.keyDown(box, { key: "Enter", ctrlKey: true });
    /* emitNotesSync 是 promise：先让它落地（finish 才会排退场定时器），
       再用假定时器推进两段退场动画。 */
    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(h.saveNotes).toHaveBeenCalledTimes(1);
    expect(h.invoke).toHaveBeenCalledWith("self_window_action", { action: "hide" });
  });
});
