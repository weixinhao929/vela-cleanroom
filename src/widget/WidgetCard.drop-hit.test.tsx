/**
 * 投放命中表（R4-04）组件级回归：松手时「岛 → 环绕球 → 合并编组 → 画布」的
 * 级联由 drop-target 的优先级表决定，不再是 onEnd 里一串手写 if。
 *
 * 三块目标同时压在同一个松手点上，只允许最高优先级的那一个产生副作用：
 * 旧实现里「球 + 卡片重叠」会**先合并**（建组 + 弹「已合并编组」）**再**收进
 * 悬浮球（弹「已收进悬浮球」）——两次副作用、两条 toast；岛命中时也会白跑
 * 一次合并扫描。现在这三条都由 resolveDropHit 的返回值唯一决定。
 *
 * 断言只看 store 副作用（岛磁贴 / 侧栏成员 / 编组），不看 toast 文案：toast
 * 队列是模块级单例，跨用例会粘连，「另一条没弹」这种断言在这里不可靠；而两条
 * toast 是两份副作用的直接投影，副作用没了文案不可能单独出现。
 *
 * 环绕球的命中容差按**布局** px 计（gBCR 与指针先 toLayout 折回），所以
 * zoom=1 与 zoom=1.25 下「同样 22 个视觉 px 之外」的结论不同——最后一组用例
 * 把这条语义钉死（旧实现在视觉空间里比，1.25 档实得 22.5 视觉 px 容差）。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

import { DockDropZone } from "./dock/DockDropZone";
import { DEFAULT_DOCK, useWidgetStore, useWidgetUIStore } from "./widget-store";
import { WidgetCard } from "./WidgetCard";

/* jsdom 没有 PointerEvent（丢了 clientX/Y 就谈不上投放判定）与指针捕获 API。 */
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

beforeAll(() => {
  const w = window as unknown as { PointerEvent?: unknown };
  if (!w.PointerEvent) w.PointerEvent = PointerEventPolyfill;
  if (typeof window.requestAnimationFrame !== "function") {
    window.requestAnimationFrame = (cb: FrameRequestCallback) => window.setTimeout(() => cb(performance.now()), 16);
    window.cancelAnimationFrame = (id: number) => window.clearTimeout(id);
  }
  const proto = Element.prototype as unknown as Record<string, unknown>;
  proto.setPointerCapture ??= () => {};
  proto.releasePointerCapture ??= () => {};
  proto.hasPointerCapture ??= () => false;
});

type Rect = { left: number; top: number; width: number; height: number };

function stubRect(el: Element, r: Rect) {
  (el as HTMLElement).getBoundingClientRect = () =>
    ({
      x: r.left,
      y: r.top,
      left: r.left,
      top: r.top,
      width: r.width,
      height: r.height,
      right: r.left + r.width,
      bottom: r.top + r.height,
      toJSON: () => ({})
    }) as DOMRect;
}

/* 被拖卡片（todo，可进侧栏）与合并目标卡片（clock，几何覆盖松手点）。 */
const CARD1 = { id: "card-1", type: "todo", x: 100, y: 400, w: 300, h: 200, z: 1 };
const CARD2 = { id: "card-2", type: "clock", x: 800, y: 0, w: 300, h: 300, z: 1 };
/** 抓起位置与松手位置（视觉 px）。 */
const FROM = { x: 150, y: 450 };
const DROP = { x: 950, y: 30 };

/** 岛压在松手点上（岛命中）。 */
const ISLAND_NEAR: Rect = { left: 900, top: 0, width: 300, height: 40 };
/** 岛在屏幕下方（岛不命中，dockDrag.overIsland 恒 false）。 */
const ISLAND_FAR: Rect = { left: 0, top: 700, width: 300, height: 40 };
const TILE_RECT: Rect = { left: 906, top: 4, width: 100, height: 32 };
/** 环绕球压在松手点上（球命中）。 */
const BALL_ON_DROP: Rect = { left: 900, top: 0, width: 100, height: 100 };

type SceneOptions = {
  island: Rect;
  /** 挂 `[data-shelf-ball]`（null = 环绕球未启用）。 */
  ball?: Rect | null;
  /** 画布上多一张卡片作为合并目标。 */
  mergeTarget?: boolean;
};

function mountScene(opts: SceneOptions) {
  /* 合并目标由**store 几何**决定（findMergeTargetAt 扫 instances/groups，不看
     DOM），所以这里连同实例表一起给，而不是只少渲染一张卡。 */
  useWidgetStore.setState({ instances: opts.mergeTarget ? [{ ...CARD1 }, { ...CARD2 }] : [{ ...CARD1 }] });
  const utils = render(
    <>
      <div className="dock" data-testid="island">
        <div className="dock-tiles">
          <button className="dock-tile dock-tile-clock" type="button" />
        </div>
      </div>
      <DockDropZone />
      {opts.ball ? <div data-testid="shelf-ball" data-shelf-ball="" /> : null}
      <WidgetCard id={CARD1.id} type={CARD1.type} x={CARD1.x} y={CARD1.y} w={CARD1.w} h={CARD1.h} z={CARD1.z} />
      {opts.mergeTarget ? (
        <WidgetCard id={CARD2.id} type={CARD2.type} x={CARD2.x} y={CARD2.y} w={CARD2.w} h={CARD2.h} z={CARD2.z} />
      ) : null}
    </>
  );
  const island = screen.getByTestId("island");
  stubRect(island, opts.island);
  island.querySelectorAll(".dock-tile").forEach((el) => stubRect(el, TILE_RECT));
  if (opts.ball) stubRect(screen.getByTestId("shelf-ball"), opts.ball);
  return utils;
}

const cardEl = () => document.querySelector<HTMLElement>('[data-widget-id="card-1"]')!;
/** 让 rAF 桩（16ms）跑完并冲刷 React 更新：起拖 → 落帧（dockDrag 就位）。 */
const frame = () => act(() => new Promise<void>((r) => setTimeout(r, 40)));

type PointerKind = "pointerDown" | "pointerMove" | "pointerUp";
function pointer(el: Element, type: PointerKind, at: { x: number; y: number }) {
  fireEvent[type](el, { pointerId: 1, button: 0, clientX: at.x, clientY: at.y });
}

/** 抓起 card-1 → 拖到 at → 落一帧（岛/合并高亮结算）→ 松手。 */
async function dragAndDrop(at: { x: number; y: number }) {
  const card = cardEl();
  pointer(card, "pointerDown", FROM);
  pointer(card, "pointerMove", at);
  await frame();
  pointer(card, "pointerUp", at);
}

function seedStore() {
  useWidgetUIStore.setState({ dragPreview: {}, resizePreview: null, alignGuides: { xs: [], ys: [] } });
  useWidgetStore.setState({
    editMode: true,
    instances: [{ ...CARD1 }, { ...CARD2 }],
    groups: [],
    trash: [],
    selectedId: null,
    selectedIds: [],
    dockDrag: null,
    exitingIds: [],
    enteringIds: [],
    pulseIds: [],
    shelf: { ...useWidgetStore.getState().shelf, enabled: true, members: [] },
    dock: { ...DEFAULT_DOCK, enabled: true, tiles: [{ id: "t-clock", type: "clock" }] }
  });
}

beforeEach(() => {
  localStorage.clear();
  seedStore();
});

afterEach(() => {
  cleanup();
  useWidgetStore.getState().clearDockDrag();
  document.documentElement.style.removeProperty("--ui-zoom");
});

/* ================================================================== */

describe("松手级联：岛 → 环绕球 → 合并 → 画布", () => {
  it("岛命中压过球与合并：只入岛（复制磁贴），不收球、不建组", async () => {
    mountScene({ island: ISLAND_NEAR, ball: BALL_ON_DROP, mergeTarget: true });
    await dragAndDrop(DROP);

    const st = useWidgetStore.getState();
    // 岛分支：新磁贴绑本实例，插在指针所在槽位（唯一磁贴左侧 → 0）
    expect(st.dock.tiles.map((t) => t.type)).toEqual(["todo", "clock"]);
    expect(st.dock.tiles[0].instanceId).toBe(CARD1.id);
    // 低优先级的两路一次都不许有副作用
    expect(st.shelf.members).toEqual([]);
    expect(st.groups).toEqual([]);
    expect(st.instances.find((i) => i.id === CARD2.id)?.groupId).toBeUndefined();
    // 投放语义不提交拖拽位移
    expect(st.instances.find((i) => i.id === CARD1.id)).toMatchObject({ x: CARD1.x, y: CARD1.y });
    expect(st.dockDrag).toBeNull();
  });

  it("球命中压过合并：只收进悬浮球，不建组", async () => {
    mountScene({ island: ISLAND_FAR, ball: BALL_ON_DROP, mergeTarget: true });
    await dragAndDrop(DROP);

    const st = useWidgetStore.getState();
    expect(st.shelf.members.map((m) => m.instanceId)).toEqual([CARD1.id]);
    // 旧实现在这里已经建组并入（+「已合并编组」）了：球命中必须把合并挡在外面
    expect(st.groups).toEqual([]);
    expect(st.instances.find((i) => i.id === CARD2.id)?.groupId).toBeUndefined();
    expect(st.dock.tiles.map((t) => t.id)).toEqual(["t-clock"]);
    // 同样不提交位移（实例几何原封不动，「移回画布」天然回原位）
    expect(st.instances.find((i) => i.id === CARD1.id)).toMatchObject({ x: CARD1.x, y: CARD1.y });
    expect(st.dockDrag).toBeNull();
  });

  it("只剩合并命中：照旧建组并入，不碰岛与球", async () => {
    mountScene({ island: ISLAND_FAR, ball: null, mergeTarget: true });
    await dragAndDrop(DROP);

    const st = useWidgetStore.getState();
    expect(st.groups).toHaveLength(1);
    expect(st.instances.find((i) => i.id === CARD1.id)?.groupId).toBe(st.groups[0].id);
    expect(st.instances.find((i) => i.id === CARD2.id)?.groupId).toBe(st.groups[0].id);
    expect(st.shelf.members).toEqual([]);
    expect(st.dock.tiles.map((t) => t.id)).toEqual(["t-clock"]);
  });

  it("全灭 → 画布兜底：提交拖拽位移，三块目标都不动", async () => {
    mountScene({ island: ISLAND_FAR, ball: null, mergeTarget: false });
    await dragAndDrop(DROP);

    const st = useWidgetStore.getState();
    const moved = st.instances.find((i) => i.id === CARD1.id)!;
    expect(moved.x).toBeGreaterThan(CARD1.x);
    expect(moved.y).toBeLessThan(CARD1.y);
    expect(st.groups).toEqual([]);
    expect(st.shelf.members).toEqual([]);
    expect(st.dock.tiles.map((t) => t.id)).toEqual(["t-clock"]);
    expect(st.dockDrag).toBeNull();
    expect(useWidgetUIStore.getState().dragPreview).toEqual({});
  });
});

describe("环绕球命中容差：按布局 px（zoom 折回）", () => {
  /** 球矩形在视觉 px 里的位置；zoom=1.25 时折回布局是 (1000,200) 80×80。 */
  const BALL_VISUAL_125: Rect = { left: 1250, top: 250, width: 100, height: 100 };

  it("zoom=1.25：球外 22 视觉 px（= 布局 17.6）仍算命中 → 收进悬浮球", async () => {
    document.documentElement.style.setProperty("--ui-zoom", "1.25");
    mountScene({ island: ISLAND_FAR, ball: BALL_VISUAL_125, mergeTarget: false });
    await dragAndDrop({ x: 1372, y: 300 });

    const st = useWidgetStore.getState();
    expect(st.shelf.members.map((m) => m.instanceId)).toEqual([CARD1.id]);
    expect(st.instances.find((i) => i.id === CARD1.id)).toMatchObject({ x: CARD1.x, y: CARD1.y });
  });

  it("zoom=1：同样的 22 px 就是布局 22 px（> 18）→ 不命中，回画布", async () => {
    document.documentElement.style.setProperty("--ui-zoom", "1");
    mountScene({
      island: ISLAND_FAR,
      ball: { left: 1250, top: 250, width: 100, height: 100 },
      mergeTarget: false
    });
    await dragAndDrop({ x: 1372, y: 300 });

    const st = useWidgetStore.getState();
    expect(st.shelf.members).toEqual([]);
    expect(st.instances.find((i) => i.id === CARD1.id)!.x).toBeGreaterThan(CARD1.x);
  });
});
