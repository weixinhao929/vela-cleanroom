/**
 * 通知中心列表的交互回归（jsdom）：
 *  - F5-09：滑动手势按**稳定 id** 认行——列表顶部插入一条新通知后，被拖行
 *    必须仍然带着 is-dragging 与跟手位移（此前按行下标认，手势会甩到邻行，
 *    直到下一次 pointermove 才回正）；
 *  - F5-03：读取历史失败时出「失败态 + 重试」，重试真的重发一次 list_notifications
 *    （而不是整会话一次性的 promise 缓存）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render } from "@testing-library/react";

/* 待确认草稿区与「定位来源组件」都要整棵画布树，这里只关心滑动与失败态。 */
vi.mock("../../features/ingest/PendingIngestSection", () => ({ PendingIngestSection: () => null }));
vi.mock("../locate-widget", () => ({
  SOURCE_TO_WIDGET: {},
  findInstanceIdByType: () => null,
  locateInstanceOnCanvas: () => {}
}));
vi.mock("@tauri-apps/api/event", () => ({
  emit: vi.fn(async () => {}),
  listen: vi.fn(async () => () => {})
}));

const invokeMock = vi.fn(async (cmd: string, _args?: unknown): Promise<unknown> => {
  if (cmd === "list_notifications") throw new Error("db locked");
  return null;
});

vi.mock("../../lib/tauri", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../lib/tauri")>();
  return {
    ...mod,
    isTauri: () => true,
    invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args),
    currentWindowLabel: () => "widget-0"
  };
});

import { NotificationCenterList } from "./NotificationCenterList";
import { useNotificationStore } from "./notification-store";
import type { NotificationRecord } from "../../types/bindings/NotificationRecord";

/** jsdom 没有 PointerEvent：没有它 fireEvent.pointerMove 只发裸 Event，clientX/Y 全丢。 */
class PointerEventPolyfill extends MouseEvent {
  readonly pointerId: number;
  readonly pointerType: string;
  readonly isPrimary: boolean;
  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 1;
    this.pointerType = init.pointerType ?? "mouse";
    this.isPrimary = init.isPrimary ?? true;
  }
}

const winWithPointer = window as unknown as { PointerEvent?: unknown };
if (!winWithPointer.PointerEvent) winWithPointer.PointerEvent = PointerEventPolyfill;

function rec(id: string, source: string, createdAt: string): NotificationRecord {
  return { id, source, title: id, body: "", kind: "info", read: true, created_at: createdAt };
}

/** 等一帧：滑动宿主把 pointermove 合并进 rAF 再 setState。 */
const nextFrame = () =>
  act(async () => {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  });

const layerCount = (cmd: string) => invokeMock.mock.calls.filter(([c]) => c === cmd).length;

describe("NotificationCenterList", () => {
  beforeEach(() => {
    invokeMock.mockClear();
    useNotificationStore.setState({ records: [], hydrated: true, hydrateError: null, undo: null });
  });

  it("顶部插入新通知后，被拖行仍跟着指针（手势按 id 认行，F5-09）", async () => {
    useNotificationStore.setState({
      records: [rec("n1", "note", "2026-10-01T12:00:00Z"), rec("s1", "system", "2026-10-01T11:00:00Z")]
    });
    const { container } = render(<NotificationCenterList active={false} />);
    const noteRow = () => container.querySelector<HTMLElement>('.nc-group[aria-label="便签"]')!;
    expect(noteRow()).not.toBeNull();

    fireEvent.pointerDown(noteRow(), { clientX: 200, clientY: 100, pointerId: 1, button: 0 });
    fireEvent.pointerMove(noteRow(), { clientX: 250, clientY: 100, pointerId: 1 });
    await nextFrame();
    expect(noteRow().className).toContain("is-dragging");
    expect(noteRow().style.transform).toBe("translate3d(50px, 0, 0)");

    /* 新通知到达并置顶：所有行下标后移一位。 */
    act(() => {
      useNotificationStore.getState().applyRecord(rec("a1", "app", "2026-10-01T13:00:00Z"));
    });
    await nextFrame();

    /* 手势仍绑在「便签」这一行上——不是老下标 0 指向的那一行。 */
    expect(noteRow().className).toContain("is-dragging");
    expect(noteRow().style.transform).toBe("translate3d(50px, 0, 0)");
    const appRow = container.querySelector<HTMLElement>('.nc-group[aria-label="应用"]')!;
    expect(appRow).not.toBeNull();
    expect(appRow.className).not.toContain("is-dragging");
    /* 邻卡衰减按「当下的下标差」重算：新行成了最近邻（0.3×50 = 15）。 */
    expect(appRow.style.transform).toBe("translate3d(15px, 0, 0)");

    /* 松手回到常态。 */
    fireEvent.pointerUp(noteRow(), { clientX: 250, clientY: 100, pointerId: 1 });
    await nextFrame();
    expect(container.querySelector(".nc-group.is-dragging")).toBeNull();
  });

  it("读取历史失败：出失败态 + 重试，重试真的重发一次拉库（F5-03）", async () => {
    useNotificationStore.setState({ records: [], hydrated: false, hydrateError: null });
    const { container, findByText } = render(<NotificationCenterList active={false} />);
    /* 挂载即尝试水合（本用例里 list_notifications 必定失败）。 */
    const retry = await findByText("重试");
    expect(useNotificationStore.getState().hydrated).toBe(false);
    expect(container.querySelector(".nc-empty")?.textContent).not.toContain("暂无通知");
    const before = layerCount("list_notifications");
    expect(before).toBeGreaterThan(0);

    await act(async () => {
      fireEvent.click(retry);
    });
    expect(layerCount("list_notifications")).toBe(before + 1);
  });
});
