/**
 * `useOsFileDrop` 的窗口级单例订阅。
 *
 * 守四件事：
 *  1. 多个订阅者只装**一个** `onDragDropEvent`（此前按实例各挂一份，OS 拖动的
 *     几十 Hz `over` 会被处理 N 次，且每实例各取一份窗口几何）；
 *  2. 事件 fan-out 给全部订阅者，坐标只换算一次（两人拿到同一份值）；
 *  3. 最后一个订阅者卸载后拆掉底层监听器（不让空窗背着常驻 IPC 订阅）；
 *  4. `enabled=false` 完全不订阅。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";

const h = vi.hoisted(() => ({
  onDragDropEvent: vi.fn(),
  unlisten: vi.fn(),
  outerPosition: vi.fn(async () => ({ x: 0, y: 0 })),
  scaleFactor: vi.fn(async () => 1),
  handler: { current: null as ((ev: { payload: unknown }) => void) | null }
}));

vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: () => ({
    outerPosition: h.outerPosition,
    scaleFactor: h.scaleFactor,
    onDragDropEvent: (cb: (ev: { payload: unknown }) => void) => {
      h.onDragDropEvent();
      h.handler.current = cb;
      return Promise.resolve(h.unlisten);
    }
  })
}));

vi.mock("../lib/tauri", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../lib/tauri")>();
  return { ...mod, isTauri: () => true };
});

import { __resetOsFileDropForTest, useOsFileDrop, type OsFileDropEvent } from "./use-os-file-drop";

function Probe({ onEvent, enabled = true }: { onEvent: (e: OsFileDropEvent) => void; enabled?: boolean }) {
  useOsFileDrop(onEvent, enabled);
  return null;
}

/** 触发一次底层拖放事件（enter / over 的坐标换算走异步路径）。 */
function emit(type: string, x = 0, y = 0, paths: string[] = []) {
  act(() => {
    h.handler.current?.({ payload: { type, position: { x, y }, paths } });
  });
}

beforeEach(() => {
  __resetOsFileDropForTest();
  h.onDragDropEvent.mockClear();
  h.unlisten.mockClear();
  h.outerPosition.mockClear();
  h.scaleFactor.mockClear();
  h.handler.current = null;
});

describe("useOsFileDrop · 窗口级单例订阅", () => {
  it("多个订阅者只安装一个底层监听器，且几何只取一份", async () => {
    const a = vi.fn();
    const b = vi.fn();
    const c = vi.fn();
    render(
      <>
        <Probe onEvent={a} />
        <Probe onEvent={b} />
        <Probe onEvent={c} />
      </>
    );

    await vi.waitFor(() => expect(h.onDragDropEvent).toHaveBeenCalledTimes(1));
    /* 三个实例、一次几何：旧实现是 3 次 outerPosition + 3 次 scaleFactor。 */
    await vi.waitFor(() => expect(h.outerPosition).toHaveBeenCalledTimes(1));
    expect(h.scaleFactor).toHaveBeenCalledTimes(1);
  });

  it("事件 fan-out 给全部订阅者，坐标只换算一次", async () => {
    const a = vi.fn();
    const b = vi.fn();
    render(
      <>
        <Probe onEvent={a} />
        <Probe onEvent={b} />
      </>
    );
    await vi.waitFor(() => expect(h.handler.current).not.toBeNull());

    emit("over", 120, 40, ["C:\\a.txt"]);

    await vi.waitFor(() => expect(a).toHaveBeenCalledTimes(1));
    expect(b).toHaveBeenCalledTimes(1);
    expect(a.mock.calls[0][0]).toMatchObject({ type: "over", x: 120, y: 40, paths: ["C:\\a.txt"] });
    /* 同一份换算结果，不是各自重算。 */
    expect(b.mock.calls[0][0]).toEqual(a.mock.calls[0][0]);
  });

  it("leave 不带坐标也要转发（拖出窗口时组件侧高亮要复位）", async () => {
    const a = vi.fn();
    render(<Probe onEvent={a} />);
    await vi.waitFor(() => expect(h.handler.current).not.toBeNull());

    emit("leave");

    await vi.waitFor(() => expect(a).toHaveBeenCalledTimes(1));
    expect(a.mock.calls[0][0]).toEqual({ type: "leave", paths: [], x: 0, y: 0 });
  });

  it("最后一个订阅者卸载后拆掉底层监听器", async () => {
    const a = vi.fn();
    const first = render(<Probe onEvent={a} />);
    const second = render(<Probe onEvent={vi.fn()} />);
    await vi.waitFor(() => expect(h.onDragDropEvent).toHaveBeenCalledTimes(1));

    /* 只卸一个：监听器必须留着（还有人订阅）。 */
    first.unmount();
    await new Promise((r) => setTimeout(r, 5));
    expect(h.unlisten).not.toHaveBeenCalled();

    second.unmount();
    await vi.waitFor(() => expect(h.unlisten).toHaveBeenCalledTimes(1));
  });

  it("安装期订阅者归零又重新订阅：监听器必须保留（StrictMode 双挂载）", async () => {
    const a = vi.fn();
    const first = render(<Probe onEvent={a} />);
    /* 安装是异步的（动态 import）：此时 unmount 只能把“想卸载”记下来。 */
    first.unmount();
    const second = render(<Probe onEvent={a} />);

    await vi.waitFor(() => expect(h.onDragDropEvent).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 5));
    /* 旧缺陷：装好就按“曾经想卸”把监听器拆了，且之后不再重建——
       拖放从此静默失效。 */
    expect(h.unlisten).not.toHaveBeenCalled();

    emit("over", 7, 7);
    await vi.waitFor(() => expect(a).toHaveBeenCalled());
    second.unmount();
  });

  it("enabled=false 完全不订阅", async () => {
    render(<Probe onEvent={vi.fn()} enabled={false} />);
    await new Promise((r) => setTimeout(r, 10));
    expect(h.onDragDropEvent).not.toHaveBeenCalled();
    expect(h.outerPosition).not.toHaveBeenCalled();
  });

  it("单个订阅者抛错不影响其它订阅者", async () => {
    const bad = vi.fn(() => {
      throw new Error("boom");
    });
    const good = vi.fn();
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    render(
      <>
        <Probe onEvent={bad} />
        <Probe onEvent={good} />
      </>
    );
    await vi.waitFor(() => expect(h.handler.current).not.toBeNull());

    emit("over", 10, 10);

    await vi.waitFor(() => expect(good).toHaveBeenCalledTimes(1));
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});
