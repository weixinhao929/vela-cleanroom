import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  cursor: [30, 30],
  state: { instances: [{ id: "test", hideOnHover: true }], groups: [], dock: { hideOnHover: false } },
  invoke: vi.fn(),
  unsubscribe: vi.fn()
}));
vi.mock("../lib/tauri", () => ({
  isTauri: () => true,
  currentWindowLabel: () => "widget-0",
  invoke: mocks.invoke
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async () => () => {}
}));
vi.mock("./widget-store", () => ({
  useWidgetStore: { getState: () => mocks.state, subscribe: () => mocks.unsubscribe }
}));
/* FC-05：只钉住 uiZoom 的读数（免得每个用例都要写 --ui-zoom），
   visualViewport / layoutViewport 走真实现——全视口命中矩形的口径正是被测项。 */
const zoomRead = vi.hoisted(() => ({ z: 1 }));
vi.mock("../lib/ui-zoom", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../lib/ui-zoom")>();
  return { ...mod, uiZoom: () => zoomRead.z };
});
import { useClickThrough, resumeHitRects, suspendHitRects } from "./useClickThrough";

describe("global cursor avoidance", () => {
  beforeEach(() => {
    zoomRead.z = 1;
    mocks.cursor = [30, 30];
    mocks.state.instances[0].hideOnHover = true;
    mocks.invoke
      .mockReset()
      .mockImplementation((command: string) =>
        Promise.resolve(command === "widget_cursor_position" ? mocks.cursor : undefined)
      );
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      }
    );
  });
  afterEach(() => {
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
  });

  it("上报 WebView 实际视口；尺寸变化时即使矩形不变也重报", async () => {
    const oldW = window.innerWidth;
    const oldH = window.innerHeight;
    const lastViewport = () => {
      const calls = mocks.invoke.mock.calls.filter(([command]) => command === "set_interactive_regions");
      return calls.length ? calls[calls.length - 1][1].viewport : null;
    };
    const { unmount } = renderHook(() => useClickThrough(true));
    try {
      await waitFor(() => expect(lastViewport()).toEqual({ w: oldW, h: oldH }));
      Object.defineProperty(window, "innerWidth", { value: oldW + 100, configurable: true });
      Object.defineProperty(window, "innerHeight", { value: oldH + 50, configurable: true });
      act(() => window.dispatchEvent(new Event("resize")));
      await waitFor(() => expect(lastViewport()).toEqual({ w: oldW + 100, h: oldH + 50 }));
    } finally {
      unmount();
      Object.defineProperty(window, "innerWidth", { value: oldW, configurable: true });
      Object.defineProperty(window, "innerHeight", { value: oldH, configurable: true });
    }
  });

  it("retains geometry while hidden, restores on global exit, and clears on unmount", async () => {
    const card = document.createElement("div");
    card.className = "widget-card";
    card.dataset.widgetId = "test";
    card.getBoundingClientRect = () => new DOMRect(20, 20, 100, 80);
    document.body.append(card);
    const { unmount } = renderHook(() => useClickThrough(true));
    await waitFor(() => expect(card.style.visibility).toBe("hidden"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(card.style.visibility).toBe("hidden");
    expect(
      mocks.invoke.mock.calls.some(
        ([command, args]) => command === "set_interactive_regions" && args.regions.length === 0
      )
    ).toBe(true);
    mocks.cursor = [150, 150];
    await waitFor(() => expect(card.style.visibility).toBe(""));
    mocks.cursor = [30, 30];
    await waitFor(() => expect(card.style.visibility).toBe("hidden"));
    act(() => unmount());
    expect(card.style.visibility).toBe("");
    expect(card.dataset.hoverAvoided).toBeUndefined();
    expect(mocks.unsubscribe).toHaveBeenCalled();
  });

  it("supports island-only avoidance and restores immediately for editing", async () => {
    const island = document.createElement("div");
    island.className = "dock";
    island.getBoundingClientRect = () => new DOMRect(20, 20, 100, 80);
    document.body.append(island);
    mocks.state.dock.hideOnHover = true;
    const { rerender, unmount } = renderHook(({ active }) => useClickThrough(active), {
      initialProps: { active: true }
    });
    await waitFor(() => expect(island.style.visibility).toBe("hidden"));
    rerender({ active: false });
    expect(island.style.visibility).toBe("");
    mocks.state.dock.hideOnHover = false;
    unmount();
  });

  it("restores when disabled even if cursor remains inside", async () => {
    const card = document.createElement("div");
    card.dataset.widgetId = "test";
    card.getBoundingClientRect = () => new DOMRect(20, 20, 100, 80);
    document.body.append(card);
    const { unmount } = renderHook(() => useClickThrough(true));
    await waitFor(() => expect(card.style.visibility).toBe("hidden"));
    mocks.state.instances[0].hideOnHover = false;
    await waitFor(() => expect(card.style.visibility).toBe(""));
    unmount();
  });
});

/* 编组成员命中面回归：组内成员没有 `.widget-card` 根节点，内容直接渲染在
   `.widget-group-body` 里。只上报内部 button 时，成员内容的空白/滚动条槽位/
   滚轮通道全落在穿透区——滚动条拖不动、滚轮时灵时不灵（用户反馈）。 */
describe("编组成员内容区的穿透命中面", () => {
  beforeEach(() => {
    zoomRead.z = 1;
    mocks.state.instances[0].hideOnHover = false;
    mocks.invoke
      .mockReset()
      .mockImplementation((command: string) =>
        Promise.resolve(command === "widget_cursor_position" ? mocks.cursor : undefined)
      );
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      }
    );
  });
  afterEach(() => {
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
  });

  const lastRegions = () => {
    const calls = mocks.invoke.mock.calls.filter(([command]) => command === "set_interactive_regions");
    return calls.length ? (calls[calls.length - 1][1].regions as { x: number; y: number; w: number; h: number }[]) : [];
  };

  it("组体整块上报（滚动条槽位与滚轮通道都在命中矩形内）", async () => {
    const body = document.createElement("div");
    body.className = "widget-group-body";
    body.getBoundingClientRect = () => new DOMRect(10, 40, 300, 220);
    const row = document.createElement("button");
    row.getBoundingClientRect = () => new DOMRect(20, 60, 40, 20);
    body.append(row);
    document.body.append(body);
    const { unmount } = renderHook(() => useClickThrough(true));
    await waitFor(() =>
      expect(lastRegions()).toEqual(expect.arrayContaining([expect.objectContaining({ x: 10, y: 40, w: 300, h: 220 })]))
    );
    unmount();
  });

  it("成员开启「鼠标穿透」：组体与内部控件都不再上报（点击直达桌面）", async () => {
    const body = document.createElement("div");
    body.className = "widget-group-body";
    body.dataset.clickThrough = "true";
    body.getBoundingClientRect = () => new DOMRect(10, 40, 300, 220);
    const row = document.createElement("button");
    row.getBoundingClientRect = () => new DOMRect(20, 60, 40, 20);
    body.append(row);
    document.body.append(body);
    const { unmount } = renderHook(() => useClickThrough(true));
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith(
        "set_interactive_regions",
        expect.objectContaining({ regions: [], viewport: expect.objectContaining({ w: expect.any(Number) }) })
      )
    );
    expect(lastRegions()).toEqual([]);
    unmount();
  });
});

/* P1-08（命中死区）：`checkVisibility` 只判 display / content-visibility /
   visibility——`opacity: 0` 与 `pointer-events: none` 的元素此前照旧上报矩形，
   Rust 在那块矩形里放行输入、DOM 侧却没有接收者，点击被吞成死区（专注沉浸把
   非番茄卡淡成透明是典型形态）。这里用内联 style 造出这两种元素，对照组保持
   可见可交互，断言命中表只收下对照组。 */
describe("透明 / 收不到指针的元素不进命中表（P1-08）", () => {
  beforeEach(() => {
    zoomRead.z = 1;
    mocks.state.instances[0].hideOnHover = false;
    mocks.invoke
      .mockReset()
      .mockImplementation((command: string) =>
        Promise.resolve(command === "widget_cursor_position" ? mocks.cursor : undefined)
      );
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      }
    );
  });
  afterEach(() => {
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
  });

  const lastRegions = () => {
    const calls = mocks.invoke.mock.calls.filter(([command]) => command === "set_interactive_regions");
    return calls.length ? (calls[calls.length - 1][1].regions as { x: number; y: number; w: number; h: number }[]) : [];
  };

  /** 造一张卡片（可带内部按钮）并钉死它的矩形。 */
  const cardAt = (id: string, box: [number, number, number, number], style: Record<string, string> = {}) => {
    const card = document.createElement("div");
    card.className = "widget-card";
    card.dataset.widgetId = id;
    Object.assign(card.style, style);
    card.getBoundingClientRect = () => new DOMRect(box[0], box[1], box[2], box[3]);
    const btn = document.createElement("button");
    btn.getBoundingClientRect = () => new DOMRect(box[0] + 6, box[1] + 6, 40, 20);
    card.append(btn);
    document.body.append(card);
    return { card, btn };
  };

  it("opacity:0 的卡片及其内部控件都不上报，可见卡片照常上报", async () => {
    const ghost = cardAt("ghost", [100, 100, 200, 120], { opacity: "0" });
    cardAt("live", [400, 100, 200, 120], { opacity: "1" });
    /* 前置确认：测试环境的 getComputedStyle 能读到内联 opacity（否则本用例无意义）。 */
    expect(getComputedStyle(ghost.card).opacity).toBe("0");

    const { unmount } = renderHook(() => useClickThrough(true));
    await waitFor(() =>
      expect(lastRegions()).toEqual(
        expect.arrayContaining([expect.objectContaining({ x: 400, y: 100, w: 200, h: 120 })])
      )
    );
    const regions = lastRegions();
    /* 透明卡片本体与按钮都不在表里 = 没有死区。 */
    expect(regions).not.toEqual(expect.arrayContaining([expect.objectContaining({ x: 100, y: 100, w: 200, h: 120 })]));
    expect(regions).not.toEqual(expect.arrayContaining([expect.objectContaining({ x: 106, y: 106 })]));
    /* 对照组：不透明卡片本体照旧上报（过滤只认「看不见」，不误伤卡片）。
       P0-A 去冗余后，卡内按钮不再单独上报——卡片矩形已经覆盖它。 */
    expect(regions).toEqual(expect.arrayContaining([expect.objectContaining({ x: 400, y: 100, w: 200, h: 120 })]));
    expect(regions).not.toEqual(expect.arrayContaining([expect.objectContaining({ x: 406, y: 106, w: 40, h: 20 })]));
    unmount();
  });

  it("pointer-events:none 的卡片不上报（子元素继承 none）", async () => {
    const inert = cardAt("inert", [100, 300, 200, 120], { pointerEvents: "none" });
    cardAt("live2", [400, 300, 200, 120], {});
    expect(getComputedStyle(inert.card).pointerEvents).toBe("none");
    /* 继承口径：内部按钮的 computed 值同样是 none（子元素未显式改回 auto）。 */
    const btnPointer = getComputedStyle(inert.btn).pointerEvents;
    expect(btnPointer === "none" || btnPointer === "").toBe(true);

    const { unmount } = renderHook(() => useClickThrough(true));
    await waitFor(() =>
      expect(lastRegions()).toEqual(
        expect.arrayContaining([expect.objectContaining({ x: 400, y: 300, w: 200, h: 120 })])
      )
    );
    expect(lastRegions()).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ x: 100, y: 300, w: 200, h: 120 })])
    );
    unmount();
  });
});

/* FC-05 回归：覆盖层全视口命中矩形必须是**视觉**视口（与 gBCR 同空间）。
   此前按「布局 → 视觉」又乘了一次 uiZoom，缩放 ≠100% 时上报的矩形比屏幕大
   1/zoom（与卡片矩形不同源）。 */
describe("覆盖层全视口命中矩形的坐标系（FC-05）", () => {
  beforeEach(() => {
    zoomRead.z = 1;
    mocks.state.instances[0].hideOnHover = false;
    mocks.invoke
      .mockReset()
      .mockImplementation((command: string) =>
        Promise.resolve(command === "widget_cursor_position" ? mocks.cursor : undefined)
      );
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      }
    );
  });
  afterEach(() => {
    zoomRead.z = 1;
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
  });

  const overlayRegion = () => {
    const calls = mocks.invoke.mock.calls.filter(([command]) => command === "set_interactive_regions");
    const regions = calls.length
      ? (calls[calls.length - 1][1].regions as { x: number; y: number; w: number; h: number }[])
      : [];
    return regions[0];
  };

  it.each([1, 1.25, 0.8])("界面缩放 %s：覆盖层矩形 = innerWidth × innerHeight（不乘 zoom）", async (z) => {
    zoomRead.z = z;
    const overlay = document.createElement("div");
    overlay.className = "ctx-menu";
    document.body.append(overlay);
    const { unmount } = renderHook(() => useClickThrough(true));
    await waitFor(() =>
      expect(overlayRegion()).toEqual({
        x: 0,
        y: 0,
        w: window.innerWidth,
        h: window.innerHeight
      })
    );
    unmount();
  });
});

/* FC-08 回归：拖拽挂起计数只在 1→0 的跳变点补采集。
   此前 `resumeHitRects` 先减后判、0 也走通知分支——非编辑模式的普通单击
   （没有拖拽会话）会把计数从 0「减」到 0 并广播一次全量重采
   （querySelectorAll + 逐元素 gBCR）。这里直接数全量采集入口的调用次数：
   `collect()` 是唯一对 SELECTOR（含 `.widget-group-body`）做全文档查询的地方，
   `maybeCollect` 的空转路径只查 `.widget-card:hover`。 */
describe("拖拽挂起计数的补采集时机（FC-08）", () => {
  beforeEach(() => {
    zoomRead.z = 1;
    mocks.state.instances[0].hideOnHover = false;
    mocks.invoke
      .mockReset()
      .mockImplementation((command: string) =>
        Promise.resolve(command === "widget_cursor_position" ? mocks.cursor : undefined)
      );
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      }
    );
  });
  afterEach(() => {
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** 等待若干帧（补采集走 rAF）。 */
  const frames = async (n = 3) => {
    for (let i = 0; i < n; i += 1) await new Promise<void>((r) => requestAnimationFrame(() => r()));
  };

  it("0→0 不补采、2→1 不补采、1→0 才补采", async () => {
    const card = document.createElement("div");
    card.className = "widget-card";
    card.getBoundingClientRect = () => new DOMRect(10, 10, 100, 80);
    document.body.append(card);

    const spy = vi.spyOn(Document.prototype, "querySelectorAll");
    /** 全量采集次数（collect 唯一会按 SELECTOR 全文档查询）。 */
    const collects = () => spy.mock.calls.filter(([sel]) => String(sel).includes(".widget-group-body")).length;

    const { unmount } = renderHook(() => useClickThrough(true));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("set_interactive_regions", expect.anything()));
    await frames();
    const base = collects();

    /* 0→0：无挂起时调 resume 不得补采（此前会白跑一次全量采集）。 */
    resumeHitRects();
    await frames();
    expect(collects()).toBe(base);

    /* 2→1：还有一层挂起，期间不得补采。 */
    suspendHitRects();
    suspendHitRects();
    resumeHitRects();
    await frames();
    expect(collects()).toBe(base);

    /* 1→0：跳变点补采一次（拖拽结束后命中矩形追平）。 */
    resumeHitRects();
    await waitFor(() => expect(collects()).toBeGreaterThan(base));
    unmount();
  });
});

/* P0-A 去冗余：卡片根 / 组体 / Dock 根这些「顶层命中面」已经把整块内容区
   报成可交互，落在其中的 button/input/[data-interactive] 对「窗口是否可交互」
   的布尔判定不提供新信息。去掉它们把常态 region 数从数百压到几十——那是
   WH_MOUSE_LL 热路径与每轮 IPC 的主要成本。约束：只吞「已上报祖先」内的
   子元素（祖先自己被 inert/透明过滤时子元素照旧上报），且子元素溢出祖先
   矩形（fixed / absolute / portal）时必须继续上报。 */
describe("顶层命中面去冗余（P0-A）", () => {
  beforeEach(() => {
    zoomRead.z = 1;
    mocks.state.instances[0].hideOnHover = false;
    mocks.invoke
      .mockReset()
      .mockImplementation((command: string) =>
        Promise.resolve(command === "widget_cursor_position" ? mocks.cursor : undefined)
      );
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      }
    );
  });
  afterEach(() => {
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
  });

  type Box = [number, number, number, number];
  const lastRegions = () => {
    const calls = mocks.invoke.mock.calls.filter(([command]) => command === "set_interactive_regions");
    return calls.length
      ? (calls[calls.length - 1][1].regions as { x: number; y: number; w: number; h: number; id?: string }[])
      : [];
  };
  const el = (tag: string, cls: string, box: Box) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    node.getBoundingClientRect = () => new DOMRect(box[0], box[1], box[2], box[3]);
    return node;
  };

  it("卡片 + 内部按钮 → 只报卡片矩形", async () => {
    const card = el("div", "widget-card", [20, 20, 100, 80]);
    card.dataset.widgetId = "dedupe";
    const btn = el("button", "", [26, 26, 40, 20]);
    card.append(btn);
    document.body.append(card);

    const { unmount } = renderHook(() => useClickThrough(true));
    await waitFor(() => expect(lastRegions().length).toBeGreaterThan(0));
    expect(lastRegions()).toHaveLength(1);
    expect(lastRegions()[0]).toEqual(expect.objectContaining({ x: 20, y: 20, w: 100, h: 80, id: "dedupe" }));
    unmount();
  });

  it("卡片 inert 但子按钮显式 pointer-events:auto → 子按钮仍上报", async () => {
    const card = el("div", "widget-card", [100, 300, 200, 120]);
    card.dataset.widgetId = "inert-card";
    card.style.pointerEvents = "none";
    const btn = el("button", "", [126, 326, 40, 20]);
    btn.style.pointerEvents = "auto";
    card.append(btn);
    document.body.append(card);

    const { unmount } = renderHook(() => useClickThrough(true));
    await waitFor(() =>
      expect(lastRegions()).toEqual(expect.arrayContaining([expect.objectContaining({ x: 126, y: 326, w: 40, h: 20 })]))
    );
    /* 卡片自己收指针 → 不能作为「包含祖先」，子元素的上报不受牵连。 */
    expect(lastRegions()).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ x: 100, y: 300, w: 200, h: 120 })])
    );
    unmount();
  });

  it("卡片内溢出（fixed/absolute）子控件 → 仍单独上报", async () => {
    const card = el("div", "widget-card", [100, 500, 200, 120]);
    card.dataset.widgetId = "overflow-card";
    const menu = el("div", "", [350, 500, 50, 20]);
    menu.dataset.interactive = "true";
    card.append(menu);
    document.body.append(card);

    const { unmount } = renderHook(() => useClickThrough(true));
    await waitFor(() =>
      expect(lastRegions()).toEqual(expect.arrayContaining([expect.objectContaining({ x: 350, y: 500, w: 50, h: 20 })]))
    );
    expect(lastRegions()).toEqual(
      expect.arrayContaining([expect.objectContaining({ x: 100, y: 500, w: 200, h: 120 })])
    );
    unmount();
  });

  it("卡片 hover 向上扩展 34px 后的矩形参与包含判断", async () => {
    const card = el("div", "widget-card", [100, 200, 100, 80]);
    card.dataset.widgetId = "hover-card";
    /* jsdom 没有真实 hover：钉住 :hover 匹配，验证扩展矩形（y-34/h+34）是
       子元素包含判断的基准，否则快捷操作条首次出现时会被判成卡外。 */
    card.matches = (selector: string) => selector === ":hover";
    const action = el("button", "", [150, 180, 20, 20]);
    card.append(action);
    document.body.append(card);

    const { unmount } = renderHook(() => useClickThrough(true));
    await waitFor(() => expect(lastRegions().length).toBeGreaterThan(0));
    expect(lastRegions()).toHaveLength(1);
    expect(lastRegions()[0]).toEqual(expect.objectContaining({ x: 100, y: 166, w: 100, h: 114 }));
    unmount();
  });

  it("编组组体 + 内部控件 → 只报组体", async () => {
    const body = el("div", "widget-group-body", [10, 40, 300, 220]);
    const row = el("button", "", [20, 60, 40, 20]);
    body.append(row);
    document.body.append(body);

    const { unmount } = renderHook(() => useClickThrough(true));
    await waitFor(() => expect(lastRegions().length).toBeGreaterThan(0));
    expect(lastRegions()).toHaveLength(1);
    expect(lastRegions()[0]).toEqual(expect.objectContaining({ x: 10, y: 40, w: 300, h: 220 }));
    unmount();
  });

  it("Dock 根吞掉磁贴；超出根矩形的展开覆盖层仍上报", async () => {
    const dock = el("div", "dock", [0, 1000, 800, 60]);
    dock.dataset.interactive = "true";
    const tile = el("button", "", [10, 1010, 40, 40]);
    dock.append(tile);
    document.body.append(dock);
    const panel = el("div", "dock-panel", [100, 920, 200, 80]);
    panel.dataset.interactive = "true";
    document.body.append(panel);

    const { unmount } = renderHook(() => useClickThrough(true));
    await waitFor(() =>
      expect(lastRegions()).toEqual(
        expect.arrayContaining([expect.objectContaining({ x: 100, y: 920, w: 200, h: 80 })])
      )
    );
    const regions = lastRegions();
    expect(regions).toHaveLength(2);
    expect(regions).toEqual(expect.arrayContaining([expect.objectContaining({ x: 0, y: 1000, w: 800, h: 60 })]));
    expect(regions).not.toEqual(expect.arrayContaining([expect.objectContaining({ x: 10, y: 1010, w: 40, h: 40 })]));
    unmount();
  });

  it("组件侧栏命中面吞掉内部按钮", async () => {
    const shelf = el("div", "widget-shelf", [900, 100, 80, 300]);
    shelf.dataset.interactive = "true";
    const ball = el("button", "", [910, 110, 48, 48]);
    shelf.append(ball);
    document.body.append(shelf);

    const { unmount } = renderHook(() => useClickThrough(true));
    await waitFor(() => expect(lastRegions().length).toBeGreaterThan(0));
    expect(lastRegions()).toHaveLength(1);
    expect(lastRegions()[0]).toEqual(expect.objectContaining({ x: 900, y: 100, w: 80, h: 300 }));
    unmount();
  });

  it("遮罩打开 → 恰好一条全视口矩形；关闭后恢复元素矩形", async () => {
    const card = el("div", "widget-card", [20, 20, 100, 80]);
    card.dataset.widgetId = "overlay-card";
    const overlay = el("div", "ctx-menu", [0, 0, 10, 10]);
    document.body.append(card, overlay);

    const { unmount } = renderHook(() => useClickThrough(true));
    await waitFor(() => expect(lastRegions()).toEqual([{ x: 0, y: 0, w: window.innerWidth, h: window.innerHeight }]));
    act(() => overlay.remove());
    await waitFor(() =>
      expect(lastRegions()).toEqual(expect.arrayContaining([expect.objectContaining({ x: 20, y: 20, w: 100, h: 80 })]))
    );
    unmount();
  });
});
