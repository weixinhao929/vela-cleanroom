/**
 * 编组内成员内容的穿透契约回归。
 *
 * 用户反馈「今日待办并入编组后滚动条拖不动、滚轮时灵时不灵」——根因是组内
 * 成员没有 `.widget-card` 根节点，内容直接渲染在 `.widget-group-body` 里，
 * 而穿透命中矩形只上报内部控件（button/[data-interactive]），成员内容区的
 * 空白与滚动条槽位全部落在穿透区。
 *
 * 本文件锁定组体上的三条契约：
 *  1) 组体是命中面（useClickThrough.SELECTOR 收 `.widget-group-body`）；
 *  2) 尺寸档换宿主（data-wsize/data-waxis/data-compact 落在组体，CSS 侧
 *     `:is(.widget-card, .widget-group-body)[data-…]` 才生效）；
 *  3) 成员级「鼠标穿透」开关在组内生效（卡片靠根节点属性，组内没有卡片根）。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, waitFor } from "@testing-library/react";

vi.mock("@tauri-apps/api/event", () => ({
  emit: vi.fn(async () => {}),
  listen: vi.fn(async () => () => {})
}));

vi.mock("../lib/tauri", async (importOriginal) =>
  (await import("../test/tauri-mock")).tauriModuleMock(importOriginal, {
    isTauri: true,
    invoke: vi.fn(async () => null)
  })
);

import { GroupCard } from "./GroupCard";
import { useWidgetStore, type WidgetGroup, type WidgetInstance } from "./widget-store";

const mkInst = (id: string, patch: Partial<WidgetInstance> = {}): WidgetInstance => ({
  id,
  type: "clock",
  x: 0,
  y: 0,
  w: 200,
  h: 120,
  z: 1,
  groupId: "g1",
  ...patch
});

const mkGroup = (): WidgetGroup => ({
  id: "g1",
  x: 0,
  y: 0,
  w: 400,
  h: 200,
  z: 2,
  memberIds: ["a", "b"],
  activeId: "a"
});

const prev = {
  instances: useWidgetStore.getState().instances,
  groups: useWidgetStore.getState().groups,
  editMode: useWidgetStore.getState().editMode,
  selectedId: useWidgetStore.getState().selectedId,
  selectedIds: useWidgetStore.getState().selectedIds
};

describe("编组成员内容的穿透契约", () => {
  beforeAll(() => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      }
    );
  });
  beforeEach(() => {
    useWidgetStore.setState({
      instances: [mkInst("a"), mkInst("b")],
      groups: [mkGroup()],
      editMode: false,
      selectedId: null,
      selectedIds: []
    });
  });
  afterEach(() => {
    useWidgetStore.setState(prev);
    vi.unstubAllGlobals();
  });

  it("组体承载成员内容的命中面与空间档（尺寸档换宿主）", async () => {
    const { container, unmount } = render(<GroupCard group={mkGroup()} />);
    const body = container.querySelector<HTMLElement>(".widget-group-body")!;
    expect(body).toBeTruthy();
    /* 400×200 的组：内容区 398×152 → short=152 落 sm 档（紧凑）、宽高比 2.6 落 wide。
       若这三条属性缺失，组内成员会按默认档留白排版（`data-*` 规则整族失效）。 */
    expect(body.dataset.wsize).toBe("sm");
    expect(body.dataset.waxis).toBe("wide");
    expect(body.dataset.compact).toBe("true");
    /* 组体自身不得被标成成员级穿透的默认态。 */
    expect(body.dataset.clickThrough).toBeUndefined();
    unmount();
  });

  it("成员级「鼠标穿透」开关在组内生效（契约挂到组体上）", async () => {
    useWidgetStore.setState({ instances: [mkInst("a", { clickThrough: true }), mkInst("b")] });
    const { container, unmount } = render(<GroupCard group={mkGroup()} />);
    const body = container.querySelector<HTMLElement>(".widget-group-body")!;
    expect(body.dataset.clickThrough).toBe("true");
    /* 切回关闭：属性必须撤掉（穿透态残留会把成员永久钉死在穿透区）。 */
    act(() => useWidgetStore.setState({ instances: [mkInst("a", { clickThrough: false }), mkInst("b")] }));
    await waitFor(() => expect(body.dataset.clickThrough).toBeUndefined());
    unmount();
  });
});
