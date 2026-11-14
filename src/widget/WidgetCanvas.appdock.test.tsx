/**
 * 应用 Dock 栏的**挂载口径**回归（层级改造后新增）。
 *
 * Dock 从置顶层搬到桌面小组件层（本画布所在的 bottom 窗口）后，
 * 「窗口是否被建出来」不再天然限制它只出现在主屏，所以必须显式判两件事：
 *  1. **仅主屏**：副屏窗口只要有一个小组件就会存在，漏判就会出现一屏一条；
 *  2. **编辑模式也要挂载**：那是 Dock 的摆放时机（拖把手改 `freePos`）；
 *     与编辑工具栏的避让改由 AppDockShell 自己做（编辑态自动上抬），
 *     不再靠卸载让位。
 *
 * 这里只测门控，Dock 组件本身被替换成一行 testid；重依赖（灵动岛 / 侧栏 /
 * 图库 / 穿透）一并 mock，避免为了断言一个布尔值去挂整套桌面。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, waitFor } from "@testing-library/react";

const h = vi.hoisted(() => ({ primary: true, listeners: new Map<string, unknown>() }));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, cb: unknown) => {
    h.listeners.set(name, cb);
    return () => h.listeners.delete(name);
  }),
  emit: vi.fn(async () => {})
}));

vi.mock("../lib/tauri", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../lib/tauri")>();
  return {
    ...mod,
    isTauri: () => false,
    invoke: vi.fn(async () => ({ edit_mode: false })),
    usePrimaryWidgetWindow: () => h.primary
  };
});

vi.mock("./useClickThrough", () => ({ useClickThrough: vi.fn(), HIT_RECTS_DIRTY_EVENT: "vela:hit-rects-dirty" }));
vi.mock("./appdock/AppDockShell", () => ({
  /* 把 editing 透出成属性：断言“编辑模式仍然挂载且确实告诉子组件在编辑”。 */
  AppDockShell: ({ editing }: { editing?: boolean }) => (
    <div data-testid="appdock" data-editing={editing ? "on" : "off"} />
  )
}));
vi.mock("./dock/DockShell", () => ({ DockShell: () => <div data-testid="island" /> }));
vi.mock("./dock/DockShortcuts", () => ({ DockShortcuts: () => null }));
vi.mock("./shelf/ShelfShell", () => ({ ShelfShell: () => null }));
vi.mock("./WidgetGallery", () => ({ WidgetGallery: () => null }));

import { WidgetCanvas } from "./WidgetCanvas";
import { useWidgetStore } from "./widget-store";

const pristine = useWidgetStore.getState();

beforeAll(() => {
  if (typeof window.requestAnimationFrame !== "function") {
    window.requestAnimationFrame = (cb: FrameRequestCallback) => window.setTimeout(() => cb(performance.now()), 16);
    window.cancelAnimationFrame = (id: number) => window.clearTimeout(id);
  }
});

beforeEach(() => {
  h.primary = true;
});

afterEach(() => {
  cleanup();
  useWidgetStore.setState(pristine, true);
});

describe("应用 Dock 栏挂载口径", () => {
  it("主屏始终挂载；编辑模式下把 editing 传给 Dock（不再卸载让位）", async () => {
    const { queryByTestId, getByTestId } = render(<WidgetCanvas />);
    await waitFor(() => expect(queryByTestId("appdock")).not.toBeNull());
    expect(getByTestId("appdock").getAttribute("data-editing")).toBe("off");

    act(() => useWidgetStore.getState().setEditMode(true));
    await waitFor(() => expect(getByTestId("appdock").getAttribute("data-editing")).toBe("on"));

    act(() => useWidgetStore.getState().setEditMode(false));
    await waitFor(() => expect(getByTestId("appdock").getAttribute("data-editing")).toBe("off"));
  });

  it("副屏（非 primary 窗口）不挂载——否则一屏一条", async () => {
    h.primary = false;
    const { queryByTestId } = render(<WidgetCanvas />);
    // 给首帧与 hydrate 一个落定窗口，再断言“始终没有”
    await waitFor(() => expect(queryByTestId("appdock")).toBeNull());
    expect(queryByTestId("appdock")).toBeNull();
  });
});
