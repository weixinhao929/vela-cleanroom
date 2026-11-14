/**
 * FC-07 回归：编组的键盘入口。
 *
 * 背景（docs/issues-2026-10-24-global-review.md · FC-07）：组的主选中单元
 * （selectedId = 组 id）此前只能由指针路径写入——组根节点既无 tabIndex 也无
 * onFocus，而方向键 / Shift+方向键 / Delete / F2 又都以 primarySelected 为前提，
 * 于是纯键盘用户永远无法移动 / 缩放 / 删除 / 重命名编组。现在对齐 WidgetCard：
 * 编辑模式组根进 Tab 序（tabIndex=0），聚焦壳层即选中该组。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("@tauri-apps/api/event", () => ({
  emit: vi.fn(async () => {}),
  listen: vi.fn(async () => () => {})
}));

vi.mock("../lib/tauri", async (importOriginal) =>
  (await import("../test/tauri-mock")).tauriModuleMock(importOriginal, {
    isTauri: false,
    invoke: vi.fn(async () => null)
  })
);

import { GroupCard } from "./GroupCard";
import { PromptDialogHost } from "../components/PromptDialog";
import { useWidgetStore, type WidgetGroup, type WidgetInstance } from "./widget-store";

const mkInst = (id: string): WidgetInstance => ({
  id,
  type: "clock",
  x: 0,
  y: 0,
  w: 200,
  h: 120,
  z: 1,
  groupId: "g1"
});
const mkGroup = (): WidgetGroup => ({
  id: "g1",
  x: 100,
  y: 100,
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
  selectedIds: useWidgetStore.getState().selectedIds,
  enteringIds: useWidgetStore.getState().enteringIds,
  pulseIds: useWidgetStore.getState().pulseIds
};

const mount = () => {
  const rendered = render(
    <>
      <PromptDialogHost />
      <GroupCard group={mkGroup()} />
    </>
  );
  const root = rendered.container.querySelector<HTMLElement>("[data-group-id='g1']")!;
  return { ...rendered, root };
};

describe("FC-07：编组根的键盘入口", () => {
  beforeEach(() => {
    useWidgetStore.setState({
      instances: [mkInst("a"), mkInst("b")],
      groups: [mkGroup()],
      editMode: false,
      selectedId: null,
      selectedIds: [],
      enteringIds: [],
      pulseIds: []
    });
  });

  afterEach(() => {
    useWidgetStore.setState(prev);
  });

  it("只有编辑模式进 Tab 序（非编辑模式不占停靠点）", () => {
    const nonEdit = mount();
    expect(nonEdit.root.getAttribute("tabindex")).toBeNull();
    expect(nonEdit.root.getAttribute("role")).toBeNull();
    nonEdit.unmount();

    useWidgetStore.setState({ editMode: true });
    const { root } = mount();
    expect(root.getAttribute("tabindex")).toBe("0");
    expect(root.getAttribute("role")).toBe("group");
  });

  it("聚焦组壳层即选中该组（primarySelected 由键盘可达）", () => {
    useWidgetStore.setState({ editMode: true });
    const { root } = mount();
    expect(useWidgetStore.getState().selectedId).toBeNull();

    act(() => root.focus());
    expect(useWidgetStore.getState().selectedId).toBe("g1");
    expect(useWidgetStore.getState().selectedIds).toContain("g1");
  });

  it("聚焦内部标签按钮不劫持选中（target 校验）", () => {
    useWidgetStore.setState({ editMode: true });
    const { root } = mount();
    const tab = root.querySelector<HTMLElement>(".widget-group-tab")!;
    act(() => tab.focus());
    expect(useWidgetStore.getState().selectedId).toBeNull();
  });

  it("聚焦后方向键移动整组、Delete 删除整组（撤销可复原）", async () => {
    useWidgetStore.setState({ editMode: true });
    const { root } = mount();
    act(() => root.focus());
    const before = useWidgetStore.getState().groups[0];

    fireEvent.keyDown(root, { key: "ArrowRight" });
    const moved = useWidgetStore.getState().groups[0];
    expect(moved.x).toBeGreaterThan(before.x);
    /* 成员坐标不动（编组是渲染态）。 */
    expect(useWidgetStore.getState().instances.find((i) => i.id === "a")!.x).toBe(0);

    /* 删除走 removeSelectionAnimated：先挂 .is-exiting 播退场，延迟窗口后才真正
       从组表摘除（给撤销留位）。 */
    fireEvent.keyDown(root, { key: "Delete" });
    expect(useWidgetStore.getState().exitingIds).toContain("g1");
    await waitFor(() => expect(useWidgetStore.getState().groups.some((g) => g.id === "g1")).toBe(false));
    /* 删除路径带撤销：成员回到画布而非一起消失。 */
    expect(useWidgetStore.getState().instances).toHaveLength(2);
  });

  it("聚焦后 F2 打开重命名弹窗（键盘可达）", async () => {
    useWidgetStore.setState({ editMode: true });
    const { root } = mount();
    act(() => root.focus());

    fireEvent.keyDown(root, { key: "F2" });
    expect(await screen.findByRole("dialog")).toBeTruthy();
  });
});
