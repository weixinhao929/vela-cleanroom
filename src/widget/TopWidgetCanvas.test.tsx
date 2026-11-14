import { act, render, screen, cleanup } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
const native = vi.hoisted(() => ({ listeners: new Map<string, (event: { payload: unknown }) => void>() }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name, cb) => {
    native.listeners.set(name, cb);
    return () => native.listeners.delete(name);
  })
}));
vi.mock("../lib/tauri", async () =>
  (await import("../test/tauri-mock")).tauriModuleMock({
    isTauri: false,
    label: "widget-1",
    invoke: vi.fn(async () => ({ edit_mode: false }))
  })
);
vi.mock("./WidgetCard", () => ({ WidgetCard: ({ id }: { id: string }) => <div data-testid={`card-${id}`} /> }));
vi.mock("./GroupCard", () => ({
  GroupCard: ({ group }: { group: { id: string } }) => <div data-testid={`group-${group.id}`} />
}));
vi.mock("./dock/DockShell", () => ({ DockShell: () => <div data-testid="island" /> }));
vi.mock("./shelf/ShelfShell", () => ({ ShelfShell: () => <div data-testid="shelf" /> }));
vi.mock("./useClickThrough", () => ({ useClickThrough: vi.fn() }));
import { useWidgetStore, DEFAULT_DOCK } from "./widget-store";
import { TopWidgetCanvas } from "./TopWidgetCanvas";

afterEach(() => {
  cleanup();
  native.listeners.clear();
  vi.restoreAllMocks();
});
describe("top overlay rendering", () => {
  it("only renders selected items, follows group tabs and empties during editing", async () => {
    vi.spyOn(useWidgetStore.getState(), "hydrate").mockResolvedValue(undefined);
    const base = { type: "clock", x: 0, y: 0, w: 100, h: 100, z: 1 };
    useWidgetStore.setState({
      editMode: false,
      instances: [
        { ...base, id: "top", alwaysOnTop: true },
        { ...base, id: "bottom" },
        { ...base, id: "member-top", groupId: "group", alwaysOnTop: true },
        { ...base, id: "member-bottom", groupId: "group" }
      ],
      groups: [
        {
          id: "group",
          x: 0,
          y: 0,
          w: 100,
          h: 100,
          z: 1,
          memberIds: ["member-top", "member-bottom"],
          activeId: "member-top"
        }
      ],
      dock: { ...DEFAULT_DOCK, enabled: true, alwaysOnTop: true }
    });
    await act(async () => {
      render(<TopWidgetCanvas />);
    });
    expect(screen.getByTestId("card-top")).toBeInTheDocument();
    expect(screen.queryByTestId("card-bottom")).toBeNull();
    expect(screen.queryByTestId("card-member-top")).toBeNull();
    expect(screen.getByTestId("group-group")).toBeInTheDocument();
    expect(screen.getByTestId("island")).toBeInTheDocument();
    /* 环绕球默认在桌面层：置顶层不渲染；开了「悬浮最上方」才搬上来。 */
    expect(screen.queryByTestId("shelf")).toBeNull();
    act(() => {
      useWidgetStore.setState({
        shelf: { ...useWidgetStore.getState().shelf, enabled: true, float: true }
      });
    });
    expect(screen.getByTestId("shelf")).toBeInTheDocument();
    act(() => {
      useWidgetStore.setState({
        shelf: { ...useWidgetStore.getState().shelf, float: false }
      });
    });
    expect(screen.queryByTestId("shelf")).toBeNull();
    act(() => {
      useWidgetStore.setState({
        shelf: { ...useWidgetStore.getState().shelf, float: true }
      });
    });
    act(() => {
      useWidgetStore.setState({
        groups: useWidgetStore.getState().groups.map((g) => ({ ...g, activeId: "member-bottom" })),
        dock: { ...DEFAULT_DOCK, alwaysOnTop: false }
      });
    });
    expect(screen.queryByTestId("group-group")).toBeNull();
    expect(screen.queryByTestId("island")).toBeNull();
    act(() => {
      native.listeners.get("widget:edit-mode")!({ payload: true });
    });
    expect(screen.queryByTestId("card-top")).toBeNull();
    expect(screen.queryByTestId("shelf")).toBeNull();
    act(() => {
      native.listeners.get("widget:edit-mode")!({ payload: false });
    });
    expect(screen.getByTestId("card-top")).toBeInTheDocument();
    expect(screen.getByTestId("shelf")).toBeInTheDocument();
    act(() => {
      useWidgetStore.setState({ instances: [] });
    });
    expect(screen.queryByTestId("card-top")).toBeNull();
  });
});
