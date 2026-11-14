/**
 * FC-02 回归：标签拖出（摘出）并并入另一编组后，置顶必须走**组级** action。
 *
 * 背景（docs/issues-2026-10-24-global-review.md · FC-02）：`endTabDrag` 里
 * `st.bringToFront(merged.groupId)` 是实例级 action——目标组 id 在 instances
 * 里找不到，于是空写一次整表 instances（落盘 + 80ms 整包广播）而目标组 z 没
 * 抬：被高 z 卡片压住时「拖进去看不见」。本文件从组件层走一遍真实手势，
 * 锁住「目标组被抬到最上层」与「不再调用实例级置顶」。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render } from "@testing-library/react";

vi.mock("../lib/tauri", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../lib/tauri")>();
  return { ...mod, isTauri: () => false, invoke: vi.fn(async () => null) };
});

vi.mock("@tauri-apps/api/event", () => ({
  emit: vi.fn(async () => {}),
  listen: vi.fn(async () => () => {})
}));

/* toast 只关心「解散反馈」有没有发，不渲染。 */
vi.mock("../components/ToastHost", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../components/ToastHost")>();
  return { ...mod, pushAppToast: vi.fn() };
});

import { pushAppToast } from "../components/ToastHost";
import { GroupCard } from "./GroupCard";
import { useWidgetStore, type WidgetGroup, type WidgetInstance } from "./widget-store";

/** jsdom 没有 PointerEvent：没有它 fireEvent.pointerDown 只发裸 Event，clientX/Y 全丢。 */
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

const mkInst = (id: string, groupId?: string, z = 1): WidgetInstance => ({
  id,
  type: "clock",
  x: 0,
  y: 0,
  w: 200,
  h: 120,
  z,
  ...(groupId ? { groupId } : {})
});
const mkGroup = (id: string, memberIds: string[], over: Partial<WidgetGroup> = {}): WidgetGroup => ({
  id,
  x: 0,
  y: 0,
  w: 400,
  h: 200,
  z: 2,
  memberIds,
  activeId: memberIds[0],
  ...over
});

const prev = {
  instances: useWidgetStore.getState().instances,
  groups: useWidgetStore.getState().groups,
  editMode: useWidgetStore.getState().editMode
};

/** 目标组（g2）铺满落点；源组（g1）在远处，标签条不覆盖落点。 */
function seed() {
  useWidgetStore.setState({
    instances: [
      mkInst("a", "g1"),
      mkInst("b", "g1"),
      mkInst("c", "g2"),
      mkInst("d", "g2"),
      /* 未编组的高层卡片：目标组不置顶就会被它压住（复现「拖进去看不见」）。 */
      mkInst("top", undefined, 9)
    ],
    groups: [
      mkGroup("g1", ["a", "b"], { x: 700, y: 0 }),
      mkGroup("g2", ["c", "d"], { x: 0, y: 0, w: 600, h: 400, z: 3 })
    ],
    editMode: false
  });
}

describe("GroupCard 标签摘出并入目标编组（FC-02）", () => {
  beforeAll(() => {
    const w = window as unknown as { PointerEvent?: unknown };
    if (!w.PointerEvent) w.PointerEvent = PointerEventPolyfill;
    const proto = Element.prototype as unknown as Record<string, unknown>;
    proto.setPointerCapture ??= () => {};
    proto.releasePointerCapture ??= () => {};
    proto.hasPointerCapture ??= () => false;
  });
  beforeEach(() => {
    vi.mocked(pushAppToast).mockClear();
    seed();
  });
  afterEach(() => {
    useWidgetStore.setState(prev);
  });

  it("并入后目标组被抬到最上层，且不再调用实例级置顶（无空写实例表）", () => {
    /* 动作探针：endTabDrag 在 pointerup 时取 getState()，这里换上计数包装。 */
    const calls: string[] = [];
    const bringToFront = useWidgetStore.getState().bringToFront;
    const bringGroupToFront = useWidgetStore.getState().bringGroupToFront;
    useWidgetStore.setState({
      bringToFront: (id: string) => {
        calls.push(`instance:${id}`);
        bringToFront(id);
      },
      bringGroupToFront: (id: string) => {
        calls.push(`group:${id}`);
        bringGroupToFront(id);
      }
    });

    const { container } = render(<GroupCard group={mkGroup("g1", ["a", "b"], { x: 700, y: 0 })} />);
    /* g1 的第二个标签（首标签是激活成员，拖它也行；用第二个避免切签语义混淆）。 */
    const tabs = container.querySelectorAll<HTMLElement>(".widget-group-tab");
    const tab = tabs[1];
    expect(tab).toBeTruthy();

    /* 按下 → 过阈值起拖 → 移出标签条（jsdom 里标签条矩形为 0×0，任何正坐标即条外）
       → 落在 g2 矩形内松手。 */
    fireEvent.pointerDown(tab, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(tab, { pointerId: 1, clientX: 140, clientY: 100 });
    fireEvent.pointerMove(tab, { pointerId: 1, clientX: 300, clientY: 200 });
    act(() => {
      fireEvent.pointerUp(tab, { pointerId: 1, clientX: 300, clientY: 200 });
    });

    const st = useWidgetStore.getState();
    const g2 = st.groups.find((g) => g.id === "g2")!;
    /* 成员并入成功（b 现在属于 g2）。 */
    expect(g2.memberIds).toContain("b");
    /* 目标组被抬到实例∪组的唯一顶层。 */
    const maxOther = Math.max(
      ...st.instances.filter((i) => i.id !== "b").map((i) => i.z),
      ...st.groups.filter((g) => g.id !== "g2").map((g) => g.z)
    );
    expect(g2.z).toBeGreaterThan(maxOther);
    /* 走的是组级 action；实例级置顶一次都没调（此前每次空写一次整表 + 落盘）。 */
    expect(calls).toContain("group:g2");
    expect(calls.filter((c) => c.startsWith("instance:"))).toEqual([]);
    /* 源组 2 人组被解散，给「已解散编组」反馈（与既有口径一致）。 */
    expect(vi.mocked(pushAppToast).mock.calls.some(([title]) => title === "已解散编组")).toBe(true);
  });
});
