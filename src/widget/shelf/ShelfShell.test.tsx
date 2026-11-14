/*
 * 悬浮球组件测试：
 *  - 合上时只渲染一颗球（卡片与组件体都不挂载）；
 *  - 悬停弹开 / 单击开合 / 悬停模式下单击 = 钉住；
 *  - 弹开后卡片位置各不相同（回归：引擎停摆时全部叠在球心）；
 *  - 落位后静止：位置不再逐帧变化（扇排静止，替代旧的自转断言）；
 *  - 单击卡片就地展开成正常组件，常驻直到用户收起（✕ / Esc / 合上环绕）；
 *  - 左键拖出去 = 移回画布（可撤销），松手在球上/原位 = 放回扇面；
 *  - 右键 = 卡片 / 球菜单（转环手势随自转一起移除）；
 *  - 穿透契约：is-modal 只在「弹开且未固定」时出现；
 *  - 球可以停在整个屏幕：拖动只改本地草稿，松手才落盘。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

/* 弹窗挡在渲染主流程外：这里只关心「什么时候弹 / 不弹」，不关心弹成什么样。 */
vi.mock("../../components/PromptDialog", () => ({ choiceDialog: vi.fn(async () => null) }));

/* toast 只断言「弹了什么 / 撤销能不能跑」，不渲染。 */
vi.mock("../../components/ToastHost", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../components/ToastHost")>();
  return { ...mod, pushAppToast: vi.fn() };
});

/* 右键菜单由 App 级的 Host 渲染，单测不挂 Host——直接盯 openContextMenu 的调用。 */
vi.mock("../../components/ContextMenu", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../components/ContextMenu")>();
  return { ...mod, openContextMenu: vi.fn() };
});

/* P2-33：配置弹层的锚点契约是布局单位——把 Inner 换成探针，直接读渲染时拿到的
   anchor 数值（真实弹层按 placePopover 摆位，位置会随视口钳制，读不回输入）。 */
vi.mock("../WidgetConfigPopover", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../WidgetConfigPopover")>();
  return {
    ...mod,
    WidgetConfigPopover: (p: { open: boolean; anchor: { x: number; y: number } }) =>
      p.open ? <div data-testid="cfg-anchor">{`${p.anchor.x},${p.anchor.y}`}</div> : null
  };
});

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

const winWithPointer = window as unknown as { PointerEvent?: unknown };
if (!winWithPointer.PointerEvent) winWithPointer.PointerEvent = PointerEventPolyfill;

const counters = vi.hoisted(() => ({ mounts: 0 }));

vi.mock("../registry", () => {
  const Fake = () => {
    counters.mounts += 1;
    return <div data-testid="fake-widget" />;
  };
  const meta = {
    type: "notes",
    name: "便签",
    desc: "便签",
    category: "tools",
    icon: () => null,
    defaultSize: { w: 240, h: 180 },
    minSize: { w: 160, h: 120 },
    component: Fake
  };
  return {
    getWidgetMeta: (type: string) => ({ ...meta, type }),
    WIDGET_REGISTRY: [meta]
  };
});

vi.mock("@tauri-apps/api/event", () => ({
  emit: vi.fn(async () => {}),
  listen: vi.fn(async () => () => {})
}));

vi.mock("../../lib/tauri", async (importOriginal) =>
  (await import("../../test/tauri-mock")).tauriModuleMock(importOriginal, {
    isTauri: false,
    invoke: vi.fn(async () => null)
  })
);

/* P1-09：拖动泄漏的判据之一是「命中矩形挂起计数」有没有归零——把 suspend /
   resume 包一层记账后照旧转发给原实现，teardown 少配一对就会残留 > 0。 */
const hitHolds = vi.hoisted(() => ({ count: 0 }));
vi.mock("../useClickThrough", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../useClickThrough")>();
  return {
    ...mod,
    suspendHitRects: () => {
      hitHolds.count += 1;
      mod.suspendHitRects();
    },
    resumeHitRects: () => {
      if (hitHolds.count > 0) hitHolds.count -= 1;
      mod.resumeHitRects();
    }
  };
});

import { ShelfShell } from "./ShelfShell";
import { openContextMenu } from "../../components/ContextMenu";
import { choiceDialog } from "../../components/PromptDialog";
import { pushAppToast } from "../../components/ToastHost";
import { useWidgetStore } from "../widget-store";
import { collapseShelfOnEscape, resetTransientState, useWidgetUIStore } from "../store/ui-store";

const member = (id: string) => ({ id, type: "notes", x: 100, y: 100, w: 240, h: 180, z: 1 });

/** 等一帧：引擎逐帧写 transform 都在 rAF 里落。 */
const nextFrame = () =>
  act(async () => {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  });

/** 等一段真实时间（悬停弹开 / 离开合上 / 面板自动收回都是真定时器）。 */
const wait = (ms: number) =>
  act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, ms));
  });

function seed() {
  useWidgetStore.setState({
    instances: [member("w1"), member("w2")],
    shelf: {
      ...useWidgetStore.getState().shelf,
      enabled: true,
      pinnedOpen: false,
      trigger: "click",
      members: [{ instanceId: "w1" }, { instanceId: "w2" }]
    }
  });
}

/** 展开面板的目标尺寸：统一的完整视图尺寸（min(720,90vw) × min(600,86vh)）与实例取大。 */
const wantPanel = (instW = 240, instH = 180) => ({
  w: Math.max(instW, Math.min(720, Math.round(window.innerWidth * 0.9))),
  h: Math.max(instH, Math.min(600, Math.round(window.innerHeight * 0.86)))
});

const ball = (c: HTMLElement) => c.querySelector<HTMLElement>("[data-shelf-ball]")!;
const cards = (c: HTMLElement) => c.querySelectorAll<HTMLElement>(".widget-shelf-card");
const cardOf = (c: HTMLElement, id: string) => c.querySelector<HTMLElement>(`[data-shelf-id="${id}"]`)!;

describe("ShelfShell（悬浮球）", () => {
  beforeEach(() => {
    counters.mounts = 0;
    resetTransientState();
    localStorage.clear();
    /* 环绕配置是普通 store 字段，不随 localStorage.clear 复位——用例之间显式合上，
       否则前一条留下的 pinnedOpen / trigger 会让下一条以别的形态渲染。 */
    useWidgetStore.setState({
      shelf: {
        ...useWidgetStore.getState().shelf,
        enabled: false,
        pinnedOpen: false,
        trigger: "hover",
        /* 作用范围与球径也是跨用例残留项：全局环绕 / 88px 球会让后续用例
           （如「球心贴边 = 半个球」）按上一轮的形态取值。球面数字 / 玻璃
           参数同理——关掉数字的用例会连累后面所有读计数的断言。 */
        scope: "view",
        ballSize: 64,
        ballShowCount: true,
        members: []
      }
    });
  });

  it("合上时只有一颗球：不挂卡片，也不挂组件体", () => {
    seed();
    const { container } = render(<ShelfShell bottomInset={10} />);
    const root = container.querySelector(".widget-shelf");
    expect(root).not.toBeNull();
    expect(root!.className).toContain("is-collapsed");
    expect(cards(container)).toHaveLength(0);
    expect(screen.queryByTestId("fake-widget")).toBeNull();
    expect(counters.mounts).toBe(0);
    /* 数量直接显示在球心（气泡），不再有右下角角标。 */
    expect(ball(container).querySelector(".widget-shelf-ball-count")?.textContent).toBe("2");
    expect(container.querySelector(".widget-shelf-count")).toBeNull();
  });

  it("没有成员时球心仍是轨道图标（不显示 0）", () => {
    useWidgetStore.setState({
      instances: [],
      shelf: { ...useWidgetStore.getState().shelf, enabled: true, members: [] }
    });
    const { container } = render(<ShelfShell bottomInset={10} />);
    expect(container.querySelector(".widget-shelf-ball-count")).toBeNull();
    expect(container.querySelector(".widget-shelf-ball-icon")).not.toBeNull();
  });

  it("关掉球面数字后：有成员也不显示计数，回落轨道图标", () => {
    seed();
    useWidgetStore.setState({
      shelf: { ...useWidgetStore.getState().shelf, enabled: true, ballShowCount: false }
    });
    const { container } = render(<ShelfShell bottomInset={10} />);
    expect(container.querySelector(".widget-shelf-ball-count")).toBeNull();
    expect(container.querySelector(".widget-shelf-ball-icon")).not.toBeNull();
  });

  it("玻璃参数写进根节点 CSS 变量（球面着色 / 磨砂 / 饱和）", () => {
    seed();
    useWidgetStore.setState({
      shelf: {
        ...useWidgetStore.getState().shelf,
        enabled: true,
        ballAlpha: 0.3,
        ballBlur: 12,
        ballSat: 1.5
      }
    });
    const { container } = render(<ShelfShell bottomInset={10} />);
    const root = container.querySelector<HTMLElement>(".widget-shelf")!;
    expect(root.style.getPropertyValue("--shelf-ball-alpha")).toBe("0.3");
    expect(root.style.getPropertyValue("--shelf-ball-blur")).toBe("12px");
    expect(root.style.getPropertyValue("--shelf-ball-sat")).toBe("1.5");
  });

  it("全局环绕：其它视图的成员也上轨（读该视图的持久化布局）", async () => {
    const views = [
      { id: "home", name: "首页" },
      { id: "work", name: "工作" }
    ];
    const screenId = useWidgetStore.getState().screenId;
    localStorage.setItem(`focus-desk.screen.${screenId}.widgets.work.v1`, JSON.stringify([member("w2")]));
    useWidgetStore.setState({
      views,
      activeView: "home",
      instances: [member("w1")],
      shelf: {
        ...useWidgetStore.getState().shelf,
        scope: "global",
        enabled: true,
        trigger: "click",
        pinnedOpen: false,
        members: [
          { instanceId: "w1", view: "home" },
          { instanceId: "w2", view: "work" }
        ]
      }
    });
    const { container } = render(<ShelfShell bottomInset={10} />);
    fireEvent.click(ball(container));
    await nextFrame();

    expect(cards(container)).toHaveLength(2);
    expect(cardOf(container, "w2")).not.toBeNull();
    expect(ball(container).textContent).toContain("2");
  });

  it("悬停球就弹开（hover 模式）：卡片挂出来，但仍不挂完整组件", async () => {
    seed();
    useWidgetStore.getState().setShelf({ trigger: "hover" });
    const { container } = render(<ShelfShell bottomInset={10} />);
    fireEvent.pointerOver(ball(container));
    await wait(120);
    await nextFrame();

    expect(useWidgetUIStore.getState().shelfOpen).toBe(true);
    expect(container.querySelector(".widget-shelf")!.className).toContain("is-open");
    expect(cards(container)).toHaveLength(2);
    expect(counters.mounts).toBe(0);
  });

  it("指针离开环绕面就合上（不再用 enter/leave 计数，剖不到就会卡住）", async () => {
    seed();
    useWidgetStore.getState().setShelf({ trigger: "hover" });
    const { container } = render(<ShelfShell bottomInset={10} />);
    fireEvent.pointerOver(ball(container));
    await wait(120);
    expect(useWidgetUIStore.getState().shelfOpen).toBe(true);

    /* 指针移到桌面（不是任何环绕面）：300ms 后合上。 */
    fireEvent.pointerMove(document.body, { clientX: 5, clientY: 700 });
    await wait(360);
    expect(useWidgetUIStore.getState().shelfOpen).toBe(false);
  });

  it("单击模式：点球开合，点第二次合上", async () => {
    seed();
    const { container } = render(<ShelfShell bottomInset={10} />);

    fireEvent.click(ball(container));
    await nextFrame();
    expect(useWidgetUIStore.getState().shelfOpen).toBe(true);

    fireEvent.click(ball(container));
    await nextFrame();
    expect(useWidgetUIStore.getState().shelfOpen).toBe(false);
  });

  it("悬停模式下单击 = 钉住（悬停已经负责开合，单击只用来常驻）", () => {
    seed();
    useWidgetStore.getState().setShelf({ trigger: "hover", pinnedOpen: false });
    const { container } = render(<ShelfShell bottomInset={10} />);

    fireEvent.pointerOver(ball(container));
    fireEvent.click(ball(container));
    expect(useWidgetStore.getState().shelf.pinnedOpen).toBe(true);
    expect(useWidgetUIStore.getState().shelfOpen).toBe(true);
    expect(vi.mocked(pushAppToast).mock.calls.at(-1)?.[0]).toBe("已钉住：环绕常驻展开");

    fireEvent.click(ball(container));
    expect(useWidgetStore.getState().shelf.pinnedOpen).toBe(false);
    /* 取消钉住的瞬间不能把环绕抽走（指针还在球上），否则手感像“点坏了”。 */
    expect(useWidgetUIStore.getState().shelfOpen).toBe(true);
  });

  /* 穿透契约：`is-modal` 是 useClickThrough.OVERLAY_SELECTOR 的匹配类，
     带它 = 整个视口都上报可交互矩形。固定态 / 合上态都不能带——
     否则桌面图标与其它小组件全部点不动（实机表现为“整个桌面卡死”）。 */
  it("穿透契约：只有「弹开且未固定」才带 is-modal", async () => {
    seed();
    const { container, unmount } = render(<ShelfShell bottomInset={10} />);
    const collapsed = container.querySelector(".widget-shelf")!;
    expect(collapsed.className).toContain("is-collapsed");
    expect(collapsed.className).not.toContain("is-modal");

    fireEvent.click(ball(container));
    await nextFrame();
    const opened = container.querySelector(".widget-shelf")!;
    expect(opened.className).toContain("is-modal");
    expect(opened.className).not.toContain("is-pinned");
    unmount();

    useWidgetUIStore.setState({ shelfOpen: false, shelfExpandedMember: null });
    useWidgetStore.getState().setShelf({ pinnedOpen: true });
    const second = render(<ShelfShell bottomInset={10} />);
    const pinned = second.container.querySelector(".widget-shelf")!;
    expect(pinned.className).toContain("is-pinned");
    expect(pinned.className).not.toContain("is-modal");
  });

  it("固定弹开是持久配置：启动即展开，取消固定不把环绕抽走", () => {
    seed();
    useWidgetStore.getState().setShelf({ pinnedOpen: true });
    const { container } = render(<ShelfShell bottomInset={10} />);
    expect(container.querySelector(".widget-shelf")!.className).toContain("is-open");
    expect(cards(container)).toHaveLength(2);
    /* 不再有那排小按钮：固定只能从右键菜单或设置页改。 */
    expect(container.querySelector(".widget-shelf-tools")).toBeNull();
  });

  it("弹开后每张卡位置各不相同（回归：引擎停摆时全叠在球心）", async () => {
    seed();
    const { container } = render(<ShelfShell bottomInset={10} />);
    fireEvent.click(ball(container));
    /* 出场动画（480ms + 错峰）在 jsdom 的 rAF 下偏慢，整表并行跑时更慢——
       此前固定 `wait(1500)` 在慢机/并行负载下会偶发读到「还叠在球心」的中间
       态（flaky）。改为轮询真正的判据：两张卡的 transform 互不相同（上限 5s，
       远宽于动画时长，正常几百毫秒即收敛），等不到才失败。 */
    await waitFor(
      () => {
        const at = [...cards(container)].map((c) => c.style.transform);
        expect(new Set(at).size).toBe(2);
      },
      { timeout: 5000 }
    );

    const at = [...cards(container)].map((c) => c.style.transform);
    expect(at).toHaveLength(2);
    expect(new Set(at).size).toBe(2);
    for (const t of at) expect(t).toContain("translate3d");
    /* 也不能是空 transform（= 还停在 (0,0) 的左上角）。 */
    expect(at.every((t) => !t.includes("NaN"))).toBe(true);
  });

  it("落位后静止：出场动画跑完，位置不再逐帧变化（扇排静止替代旧自转）", async () => {
    seed();
    const { container } = render(<ShelfShell bottomInset={10} />);
    fireEvent.click(ball(container));
    /* 出场动画 ≤ 480ms + 错峰；jsdom 的 rAF 偏慢（整表并行跑时更慢）。 */
    await wait(2600);
    const before = cardOf(container, "w1").style.transform;
    await wait(500);
    expect(cardOf(container, "w1").style.transform).toBe(before);
  });

  it("单击卡片就地展开成正常大小的组件，常驻到点 ✕ 才收（不再指针离开即收）", async () => {
    seed();
    const { container } = render(<ShelfShell bottomInset={10} />);
    fireEvent.click(ball(container));
    await nextFrame();

    fireEvent.pointerDown(cardOf(container, "w1"), { clientX: 400, clientY: 300, pointerId: 1, button: 0 });
    fireEvent.pointerUp(cardOf(container, "w1"), { clientX: 400, clientY: 300, pointerId: 1 });

    expect(useWidgetUIStore.getState().shelfExpandedMember).toBe("w1");
    expect(counters.mounts).toBe(1);
    const panel = container.querySelector<HTMLElement>(".widget-shelf-expanded")!;
    expect(panel).not.toBeNull();
    /* 统一完整视图尺寸，不是迷你卡也不是画布默认尺寸。 */
    const want = wantPanel();
    expect(panel.style.width).toBe(`${want.w}px`);
    expect(panel.style.height).toBe(`${want.h}px`);
    /* 常驻详情的出口在右上角操作条：钉住 / 移回画布 / 收起。 */
    const actions = panel.querySelector(".widget-shelf-expanded-actions")!;
    expect(actions).not.toBeNull();
    expect([...actions.querySelectorAll("button")].length).toBe(3);

    /* 指针离开不再收回（旧「260ms 自动收」已随窥视形态移除）。 */
    fireEvent.pointerLeave(panel);
    await wait(400);
    expect(useWidgetUIStore.getState().shelfExpandedMember).toBe("w1");

    /* 点 ✕ 收起。 */
    act(() => {
      fireEvent.click(actions.querySelector("button.is-close")!);
    });
    expect(useWidgetUIStore.getState().shelfExpandedMember).toBeNull();
    expect(container.querySelector(".widget-shelf-expanded")).toBeNull();
  });

  it("展开面板标题跟随实例自定义名（不是类型名 / 内容名）", async () => {
    seed();
    useWidgetStore.setState({
      instances: useWidgetStore.getState().instances.map((i) => (i.id === "w1" ? { ...i, label: "我的便签" } : i))
    });
    const { container } = render(<ShelfShell bottomInset={10} />);
    fireEvent.click(ball(container));
    await nextFrame();
    fireEvent.pointerDown(cardOf(container, "w1"), { clientX: 400, clientY: 300, pointerId: 1, button: 0 });
    fireEvent.pointerUp(cardOf(container, "w1"), { clientX: 400, clientY: 300, pointerId: 1 });
    const title = container.querySelector<HTMLElement>(".widget-shelf-expanded-name");
    expect(title?.textContent).toBe("我的便签");
    expect(container.querySelector(".widget-shelf-expanded")?.getAttribute("aria-label")).toBe("我的便签");
  });

  it("展开面板：钉住后合上环绕仍保留，取消钉住则一并收起", async () => {
    seed();
    const { container } = render(<ShelfShell bottomInset={10} />);
    fireEvent.click(ball(container));
    await nextFrame();

    fireEvent.pointerDown(cardOf(container, "w1"), { clientX: 400, clientY: 300, pointerId: 1, button: 0 });
    fireEvent.pointerUp(cardOf(container, "w1"), { clientX: 400, clientY: 300, pointerId: 1 });

    /* 未钉住：合上环绕时面板一并收起。 */
    fireEvent.click(ball(container));
    await wait(600);
    expect(useWidgetUIStore.getState().shelfExpandedMember).toBeNull();

    /* 钉住：合上环绕后面板独自常驻，再点 ✕ 收掉。 */
    fireEvent.click(ball(container));
    await nextFrame();
    fireEvent.pointerDown(cardOf(container, "w1"), { clientX: 400, clientY: 300, pointerId: 2, button: 0 });
    fireEvent.pointerUp(cardOf(container, "w1"), { clientX: 400, clientY: 300, pointerId: 2 });
    act(() => {
      fireEvent.click(container.querySelector(".widget-shelf-expanded-actions button")!);
    });
    fireEvent.click(ball(container));
    await wait(600);
    expect(useWidgetUIStore.getState().shelfExpandedMember).toBe("w1");
    act(() => {
      fireEvent.click(container.querySelector(".widget-shelf-expanded-actions button.is-close")!);
    });
    expect(useWidgetUIStore.getState().shelfExpandedMember).toBeNull();
  });

  it("展开面板用统一完整视图尺寸：实例被缩小也完整显示（含尺寸档宿主）", async () => {
    seed();
    /* 把实例缩到 120×90：直接拿 inst.w/h 展开的话内容会被裁掉。 */
    useWidgetStore.setState({
      instances: useWidgetStore.getState().instances.map((i) => (i.id === "w1" ? { ...i, w: 120, h: 90 } : i))
    });
    const { container } = render(<ShelfShell bottomInset={10} />);
    fireEvent.click(ball(container));
    await nextFrame();

    fireEvent.pointerDown(cardOf(container, "w1"), { clientX: 400, clientY: 300, pointerId: 1, button: 0 });
    fireEvent.pointerUp(cardOf(container, "w1"), { clientX: 400, clientY: 300, pointerId: 1 });

    const panel = container.querySelector<HTMLElement>(".widget-shelf-expanded")!;
    const want = wantPanel(120, 90);
    expect(panel.style.width).toBe(`${want.w}px`);
    expect(panel.style.height).toBe(`${want.h}px`);
    /* 尺寸档宿主：组件 CSS 的紧凑内边距 / 显隐规则全挂在这组属性上。 */
    const body = panel.querySelector<HTMLElement>(".widget-shelf-expanded-body")!;
    expect(body.className).toContain("widget-group-body");
    expect(body.getAttribute("data-wsize")).toBeTruthy();
    expect(body.getAttribute("data-waxis")).toBeTruthy();
  });

  it("展开面板的来源卡高亮：其余卡退到背景（has-expanded / is-source）", async () => {
    seed();
    const { container } = render(<ShelfShell bottomInset={10} />);
    fireEvent.click(ball(container));
    await nextFrame();

    expect(container.querySelector(".widget-shelf")!.className).not.toContain("has-expanded");
    fireEvent.pointerDown(cardOf(container, "w1"), { clientX: 400, clientY: 300, pointerId: 1, button: 0 });
    fireEvent.pointerUp(cardOf(container, "w1"), { clientX: 400, clientY: 300, pointerId: 1 });

    expect(container.querySelector(".widget-shelf")!.className).toContain("has-expanded");
    expect(cardOf(container, "w1").className).toContain("is-source");
    expect(cardOf(container, "w2").className).not.toContain("is-source");
  });

  it("左键把卡片拖出去 = 移回画布，并给可撤销的 toast", async () => {
    seed();
    vi.mocked(pushAppToast).mockClear();
    const { container } = render(<ShelfShell bottomInset={10} />);
    fireEvent.click(ball(container));
    await nextFrame();

    const card = cardOf(container, "w1");
    fireEvent.pointerDown(card, { clientX: 400, clientY: 300, pointerId: 1, button: 0 });
    fireEvent.pointerMove(card, { clientX: 900, clientY: 700, pointerId: 1 });
    await nextFrame();
    expect(container.querySelector(".widget-shelf-pulled")).not.toBeNull();

    fireEvent.pointerUp(card, { clientX: 900, clientY: 700, pointerId: 1 });
    expect(useWidgetStore.getState().shelf.members.map((m) => m.instanceId)).toEqual(["w2"]);
    expect(vi.mocked(pushAppToast).mock.calls.at(-1)?.[0]).toBe("已移回画布");

    const call = vi.mocked(pushAppToast).mock.calls.at(-1);
    act(() => call?.[3]?.action?.run());
    expect(useWidgetStore.getState().shelf.members.map((m) => m.instanceId)).toEqual(["w1", "w2"]);
  });

  it("左键只抖了一下就松手：不算拖出去（不把组件扔到桌面）", async () => {
    seed();
    const { container } = render(<ShelfShell bottomInset={10} />);
    fireEvent.click(ball(container));
    await nextFrame();

    const card = cardOf(container, "w2");
    fireEvent.pointerDown(card, { clientX: 400, clientY: 300, pointerId: 1, button: 0 });
    fireEvent.pointerMove(card, { clientX: 408, clientY: 305, pointerId: 1 });
    await nextFrame();
    fireEvent.pointerUp(card, { clientX: 408, clientY: 305, pointerId: 1 });

    expect(useWidgetStore.getState().shelf.members.map((m) => m.instanceId)).toEqual(["w1", "w2"]);
  });

  /* 全局环绕下成员可能属于别的视图：拖到桌面时不能默默送回看不见的视图，
     要先让用户选「当前视图 / 原视图」。 */
  it("全局环绕：别的视图的卡片拖出去先询问落点，选当前视图就把实例搬过来", async () => {
    const views = [
      { id: "home", name: "首页" },
      { id: "work", name: "工作" }
    ];
    const screenId = useWidgetStore.getState().screenId;
    const workKey = `focus-desk.screen.${screenId}.widgets.work.v1`;
    localStorage.setItem(workKey, JSON.stringify([member("w2")]));
    useWidgetStore.setState({
      views,
      activeView: "home",
      instances: [member("w1")],
      shelf: {
        ...useWidgetStore.getState().shelf,
        scope: "global",
        enabled: true,
        trigger: "click",
        pinnedOpen: false,
        members: [
          { instanceId: "w1", view: "home" },
          { instanceId: "w2", view: "work" }
        ]
      }
    });
    vi.mocked(choiceDialog).mockClear();
    vi.mocked(choiceDialog).mockResolvedValueOnce("active");
    vi.mocked(pushAppToast).mockClear();
    const { container } = render(<ShelfShell bottomInset={10} />);
    fireEvent.click(ball(container));
    await nextFrame();

    const card = cardOf(container, "w2");
    fireEvent.pointerDown(card, { clientX: 400, clientY: 300, pointerId: 1, button: 0 });
    fireEvent.pointerMove(card, { clientX: 900, clientY: 700, pointerId: 1 });
    await nextFrame();
    fireEvent.pointerUp(card, { clientX: 900, clientY: 700, pointerId: 1 });
    await act(async () => {
      await Promise.resolve();
    });

    expect(choiceDialog).toHaveBeenCalledTimes(1);
    /* 选「当前视图」：实例出现在当前视图内存布局里，原视图落盘被摘除。 */
    expect(useWidgetStore.getState().instances.map((i) => i.id)).toEqual(["w1", "w2"]);
    expect(JSON.parse(localStorage.getItem(workKey) ?? "[]")).toEqual([]);
    expect(useWidgetStore.getState().shelf.members.map((m) => m.instanceId)).toEqual(["w1"]);
    expect(vi.mocked(pushAppToast).mock.calls.at(-1)?.[0]).toBe("已移到当前视图");
  });

  it("球直径来自配置：球按钮的宽高与命中边界一起跟随", () => {
    seed();
    useWidgetStore.getState().setShelf({ ballSize: 88 });
    const { container } = render(<ShelfShell bottomInset={10} />);
    const el = ball(container);
    expect(el.style.width).toBe("88px");
    expect(el.style.height).toBe("88px");
    /* 球心仍居中：left/top 各减半个球。 */
    const root = container.querySelector<HTMLElement>(".widget-shelf")!;
    expect(root.style.getPropertyValue("--shelf-ball-scale")).toBe(String(88 / 64));
  });

  /* FC-04（docs/issues-2026-10-24-global-review.md）：pointercancel 不是单击。
     系统夺走指针（Alt-Tab / UAC / 触屏滑出取消）会走 onPointerCancel，此前与
     pointerup 共用分支，未拖动时无条件 openMember——凭空中出成员详情并把命中
     矩形/层级一起改掉。取消只收尾，不展开、不搬走。 */
  it("pointercancel 只收尾：不展开成员面板，也不把卡片搬回画布（FC-04）", async () => {
    seed();
    const { container } = render(<ShelfShell bottomInset={10} />);
    fireEvent.click(ball(container));
    await nextFrame();

    const card = cardOf(container, "w1");
    /* ① 按压后取消（没拖）：不得展开。 */
    fireEvent.pointerDown(card, { clientX: 400, clientY: 300, pointerId: 1, button: 0 });
    fireEvent.pointerCancel(card, { clientX: 400, clientY: 300, pointerId: 1 });
    expect(useWidgetUIStore.getState().shelfExpandedMember).toBeNull();
    expect(container.querySelector(".widget-shelf-expanded")).toBeNull();
    expect(counters.mounts).toBe(0);

    /* ② 拖动中取消：拖拽态与搬出都作废——成员名单不变、幽灵消失。 */
    fireEvent.pointerDown(card, { clientX: 400, clientY: 300, pointerId: 2, button: 0 });
    fireEvent.pointerMove(card, { clientX: 900, clientY: 700, pointerId: 2 });
    await nextFrame();
    expect(container.querySelector(".widget-shelf-pulled")).not.toBeNull();
    fireEvent.pointerCancel(card, { clientX: 900, clientY: 700, pointerId: 2 });
    await nextFrame();
    expect(container.querySelector(".widget-shelf-pulled")).toBeNull();
    expect(useWidgetStore.getState().shelf.members.map((m) => m.instanceId)).toEqual(["w1", "w2"]);
    expect(useWidgetUIStore.getState().shelfExpandedMember).toBeNull();

    /* 对照组：同样的按压以 pointerup 结束才算单击 → 展开。 */
    fireEvent.pointerDown(card, { clientX: 400, clientY: 300, pointerId: 3, button: 0 });
    fireEvent.pointerUp(card, { clientX: 400, clientY: 300, pointerId: 3 });
    expect(useWidgetUIStore.getState().shelfExpandedMember).toBe("w1");
  });

  /* P1-09（侧栏拖动泄漏）：指针被卡片 capture 着拖到中途按 Esc，环绕先收起、
     260ms 后卡片整批卸载——卡片的 pointerup 永远不来。此前 pull 会话与「命中
     矩形挂起」计数都留在原处：再打开时先见一张停在旧坐标的幽灵卡，命中表则
     因为计数 >0 一直不刷新（移动过的组件点不到、老位置吃点）。收尾必须挂在
     「环绕合上 / 开关关掉」上——卡片此时已脱离文档树，丢了 capture 也收不到。 */
  it("拖动中合上环绕：幽灵卡立刻消失、命中挂起计数归零（P1-09）", async () => {
    seed();
    hitHolds.count = 0;
    const { container } = render(<ShelfShell bottomInset={10} />);
    fireEvent.click(ball(container));
    await nextFrame();

    const card = cardOf(container, "w1");
    fireEvent.pointerDown(card, { clientX: 400, clientY: 300, pointerId: 7, button: 0 });
    fireEvent.pointerMove(card, { clientX: 900, clientY: 700, pointerId: 7 });
    await nextFrame();
    expect(container.querySelector(".widget-shelf-pulled")).not.toBeNull();
    /* 拖动会话已挂起命中采集。 */
    expect(hitHolds.count).toBe(1);

    /* Esc 的真实路径：窗级监听 → collapseShelfOnEscape → shelfOpen=false。 */
    act(() => {
      expect(collapseShelfOnEscape(false)).toBe(true);
    });
    /* 收起动画期间卡片仍挂载（260ms），幽灵卡必须当场消失——不能等卸载。 */
    expect(container.querySelector(".widget-shelf-pulled")).toBeNull();
    expect(hitHolds.count).toBe(0);

    await wait(320);
    expect(container.querySelector(".widget-shelf-pulled")).toBeNull();
    expect(hitHolds.count).toBe(0);
    /* 成员名单没被这次「半截拖动」改动（松手语义未发生）。 */
    expect(useWidgetStore.getState().shelf.members.map((m) => m.instanceId)).toEqual(["w1", "w2"]);

    /* 重新弹开：不得先把幽灵卡画在旧坐标，也不许把计数再挂上去。 */
    fireEvent.click(ball(container));
    await nextFrame();
    expect(container.querySelector(".widget-shelf-pulled")).toBeNull();
    expect(hitHolds.count).toBe(0);
  });

  it("右键卡片 = 弹卡片菜单（展开 / 配置 / 移回画布 / 重命名…）", async () => {
    seed();
    vi.mocked(openContextMenu).mockClear();
    const { container } = render(<ShelfShell bottomInset={10} />);
    fireEvent.click(ball(container));
    await nextFrame();

    const card = cardOf(container, "w1");
    fireEvent.contextMenu(card, { clientX: 500, clientY: 300 });
    expect(openContextMenu).toHaveBeenCalledTimes(1);
    const items = vi.mocked(openContextMenu).mock.calls[0][1] as { label?: string }[];
    const labels = items.map((i) => i.label).filter(Boolean);
    expect(labels).toContain("展开");
    expect(labels).toContain("组件配置");
    expect(labels).toContain("移回画布");
    expect(labels).toContain("重命名");
  });

  /* P2-33：右键「组件配置」的锚点是**布局**单位（clientX/Y ÷ uiZoom）。此前直接
     塞视觉坐标，125% 下弹层被摆到指针右下方约 1/4 屏处（或被 placePopover 钳到
     另一侧 / 贴边），与 DockTile 的同款入口不一致。 */
  it("P2-33：右键「组件配置」锚点除回 uiZoom（布局单位）", async () => {
    seed();
    document.documentElement.style.setProperty("--ui-zoom", "1.25");
    vi.mocked(openContextMenu).mockClear();
    const { container, unmount } = render(<ShelfShell bottomInset={10} />);
    fireEvent.click(ball(container));
    await nextFrame();

    fireEvent.contextMenu(cardOf(container, "w1"), { clientX: 500, clientY: 300 });
    const items = vi.mocked(openContextMenu).mock.calls[0][1] as { label?: string; onSelect?: () => void }[];
    const cfgItem = items.find((i) => i.label === "组件配置")!;
    await act(async () => {
      cfgItem.onSelect?.();
    });
    expect(screen.getByTestId("cfg-anchor").textContent).toBe("400,240");

    unmount();
    document.documentElement.style.removeProperty("--ui-zoom");
  });

  it("全局环绕：别的视图的卡片菜单不提供会静默失败的改名 / 删除", async () => {
    const views = [
      { id: "home", name: "首页" },
      { id: "work", name: "工作" }
    ];
    const screenId = useWidgetStore.getState().screenId;
    localStorage.setItem(`focus-desk.screen.${screenId}.widgets.work.v1`, JSON.stringify([member("w2")]));
    useWidgetStore.setState({
      views,
      activeView: "home",
      instances: [member("w1")],
      shelf: {
        ...useWidgetStore.getState().shelf,
        scope: "global",
        enabled: true,
        trigger: "click",
        pinnedOpen: false,
        members: [
          { instanceId: "w1", view: "home" },
          { instanceId: "w2", view: "work" }
        ]
      }
    });
    vi.mocked(openContextMenu).mockClear();
    const { container } = render(<ShelfShell bottomInset={10} />);
    fireEvent.click(ball(container));
    await nextFrame();

    const card = cardOf(container, "w2");
    fireEvent.contextMenu(card, { clientX: 500, clientY: 300 });
    const items = vi.mocked(openContextMenu).mock.calls[0][1] as { label?: string }[];
    const labels = items.map((i) => i.label).filter(Boolean);
    expect(labels).toContain("移到当前视图");
    expect(labels).toContain("移回原视图");
    expect(labels).not.toContain("移回画布");
    expect(labels).not.toContain("组件配置");
    expect(labels).not.toContain("重命名");
    expect(labels).not.toContain("删除小组件");
  });

  it("右键球 = 球自己的菜单（添加 / 设置 / 开合；转环手势已随自转移除）", async () => {
    seed();
    vi.mocked(openContextMenu).mockClear();
    const { container } = render(<ShelfShell bottomInset={10} />);
    fireEvent.click(ball(container));
    await nextFrame();

    fireEvent.contextMenu(ball(container), { clientX: 500, clientY: 300 });
    const labels = (vi.mocked(openContextMenu).mock.calls.at(-1)?.[1] as { label?: string }[])
      .map((i) => i.label)
      .filter(Boolean);
    expect(labels).toContain("添加小组件");
    expect(labels).toContain("悬浮球设置");
  });

  it("顺序：Alt+↑/↓ 在环绕里调整成员先后", async () => {
    seed();
    const { container } = render(<ShelfShell bottomInset={10} />);
    fireEvent.click(ball(container));
    await nextFrame();

    const hit = container.querySelector<HTMLElement>('[data-shelf-member="w2"]')!;
    fireEvent.keyDown(hit, { key: "ArrowUp", altKey: true });
    expect(useWidgetStore.getState().shelf.members.map((m) => m.instanceId)).toEqual(["w2", "w1"]);
  });

  it("空成员：只剩球，弹开后给一行提示（引导用右键菜单）", async () => {
    useWidgetStore.setState({
      instances: [],
      shelf: { ...useWidgetStore.getState().shelf, enabled: true, members: [] }
    });
    const { container } = render(<ShelfShell bottomInset={10} />);
    expect(container.querySelector(".widget-shelf-count")).toBeNull();

    fireEvent.click(ball(container));
    await nextFrame();
    expect(screen.getByText(/悬浮球里还是空的/)).toBeTruthy();
  });

  it("添加小组件走球右键菜单：选择器选完，球上计数与新卡片都出现", async () => {
    useWidgetStore.setState({
      instances: [],
      shelf: { ...useWidgetStore.getState().shelf, enabled: true, members: [] }
    });
    useWidgetUIStore.setState({ shelfOpen: true });
    vi.mocked(openContextMenu).mockClear();
    const { container } = render(<ShelfShell bottomInset={10} />);

    fireEvent.contextMenu(ball(container), { clientX: 500, clientY: 300 });
    const items = vi.mocked(openContextMenu).mock.calls[0][1] as {
      label?: string;
      onSelect?: () => void;
    }[];
    act(() => items.find((i) => i.label === "添加小组件")?.onSelect?.());
    fireEvent.click(screen.getByRole("option"));

    await nextFrame();
    expect(useWidgetStore.getState().shelf.members).toHaveLength(1);
  });

  it("关掉时把那一次弹开与展开一并收掉（否则下次一开就是弹着的）", () => {
    seed();
    useWidgetUIStore.setState({ shelfOpen: true, shelfExpandedMember: "w1" });
    render(<ShelfShell bottomInset={10} />);

    act(() => {
      useWidgetStore.getState().setShelf({ enabled: false });
    });
    expect(useWidgetUIStore.getState().shelfOpen).toBe(false);
    expect(useWidgetUIStore.getState().shelfExpandedMember).toBeNull();
  });

  it("关掉时不渲染（成员由画布接管）", () => {
    seed();
    useWidgetStore.getState().setShelf({ enabled: false });
    const { container } = render(<ShelfShell bottomInset={10} />);
    expect(container.querySelector(".widget-shelf")).toBeNull();
  });

  it("启动时已开着且为空：不弹收进提示；只在会话内关→开时提示一次", () => {
    vi.mocked(choiceDialog).mockClear();
    useWidgetStore.setState({
      instances: [member("w1")],
      shelf: { ...useWidgetStore.getState().shelf, enabled: true, members: [] }
    });
    render(<ShelfShell bottomInset={10} />);
    /* 挂载时 enabled 已经是 true：不属于本次会话的「开启」，不该拦一道模态。 */
    expect(choiceDialog).not.toHaveBeenCalled();

    act(() => {
      useWidgetStore.getState().setShelf({ enabled: false });
    });
    act(() => {
      useWidgetStore.getState().setShelf({ enabled: true });
    });
    expect(choiceDialog).toHaveBeenCalledTimes(1);
  });

  it("Esc 先收展开面板再合上；固定的不吃 Esc", () => {
    useWidgetUIStore.setState({ shelfOpen: true, shelfExpandedMember: "w1" });
    expect(collapseShelfOnEscape(false)).toBe(true);
    expect(useWidgetUIStore.getState().shelfExpandedMember).toBeNull();
    expect(useWidgetUIStore.getState().shelfOpen).toBe(true);
    expect(collapseShelfOnEscape(false)).toBe(true);
    expect(useWidgetUIStore.getState().shelfOpen).toBe(false);
    /* 已收：第三次不再消费（交给退出编辑模式）。 */
    expect(collapseShelfOnEscape(false)).toBe(false);

    useWidgetUIStore.setState({ shelfOpen: false, shelfExpandedMember: "w1" });
    expect(collapseShelfOnEscape(true)).toBe(true);
    expect(collapseShelfOnEscape(true)).toBe(false);
    expect(useWidgetUIStore.getState().shelfOpen).toBe(false);
  });

  it("球上的计数与卡片同口径：实例缺失的成员不撑大计数", () => {
    useWidgetStore.setState({
      instances: [member("w1"), member("w2")],
      shelf: {
        ...useWidgetStore.getState().shelf,
        enabled: true,
        members: ["w1", "w2", "gone"].map((instanceId) => ({ instanceId }))
      }
    });
    const { container } = render(<ShelfShell bottomInset={10} />);
    expect(container.querySelector(".widget-shelf-ball-count")?.textContent).toBe("2");
  });

  /* F5-12：扇排的 count 取成员表长度、渲染只用「有实例」的成员时，死成员会让
     扇面末尾留空槽、半径按多出来的卡放大。判据：成员表里多一个死成员，每张
     活卡的落位（transform）必须与「只有活卡」时逐字一致。
     断言走 reduce-motion 档（落位同步写入，不等 rAF 动画）：jsdom 的帧循环
     比真实时间慢数倍，按时间等出来的位置会带动画中间态。 */
  it("死成员不参与扇面计数：活卡落位与只有活卡时完全一致（F5-12）", async () => {
    const slots = (c: HTMLElement) => [...cards(c)].map((el) => `${el.dataset.shelfId}:${el.style.transform}`).sort();
    document.documentElement.setAttribute("data-reduce-motion", "1");
    try {
      seed();
      const control = render(<ShelfShell bottomInset={10} />);
      fireEvent.click(ball(control.container));
      await nextFrame();
      const wanted = slots(control.container);
      expect(wanted).toHaveLength(2);
      expect(wanted.every((s) => s.includes("translate3d"))).toBe(true);
      control.unmount();

      resetTransientState();
      useWidgetStore.setState({
        shelf: {
          ...useWidgetStore.getState().shelf,
          enabled: true,
          pinnedOpen: false,
          trigger: "click",
          members: [{ instanceId: "w1" }, { instanceId: "gone" }, { instanceId: "w2" }]
        }
      });
      const withDead = render(<ShelfShell bottomInset={10} />);
      fireEvent.click(ball(withDead.container));
      await nextFrame();
      expect(cards(withDead.container)).toHaveLength(2);
      expect(slots(withDead.container)).toEqual(wanted);
      withDead.unmount();
    } finally {
      document.documentElement.removeAttribute("data-reduce-motion");
    }
  });

  /* F5-02：钉住的面板在环绕合上后是唯一存活的表面——此时窗级 Esc 适配器
     （collapseShelfOnEscape）在首行就 return false，Esc 会直接落到「退编辑
     模式」，面板上的 Esc 出口失效。这里接管后：一次 Esc 只收面板。 */
  it("钉住的面板在环绕合上后仍吃 Esc（F5-02）", async () => {
    seed();
    const { container } = render(<ShelfShell bottomInset={10} />);
    fireEvent.click(ball(container));
    await nextFrame();

    fireEvent.pointerDown(cardOf(container, "w1"), { clientX: 400, clientY: 300, pointerId: 1, button: 0 });
    fireEvent.pointerUp(cardOf(container, "w1"), { clientX: 400, clientY: 300, pointerId: 1 });
    /* 操作条第一个按钮 = 钉住。 */
    act(() => {
      fireEvent.click(container.querySelector(".widget-shelf-expanded-actions button")!);
    });
    /* 合上环绕：钉住的面板独自留下（此时 open=false，是 Esc 失效的那一态）。 */
    fireEvent.click(ball(container));
    await wait(600);
    expect(useWidgetUIStore.getState().shelfOpen).toBe(false);
    expect(useWidgetUIStore.getState().shelfExpandedMember).toBe("w1");

    act(() => {
      fireEvent.keyDown(window, { key: "Escape" });
    });
    expect(useWidgetUIStore.getState().shelfExpandedMember).toBeNull();
    expect(container.querySelector(".widget-shelf-expanded")).toBeNull();
    /* 面板已收：再来一次 Esc 不再消费（幂等，不会误伤别的层）。 */
    act(() => {
      fireEvent.keyDown(window, { key: "Escape" });
    });
    expect(useWidgetUIStore.getState().shelfExpandedMember).toBeNull();
  });

  it("拖球：只改本地草稿，松手才落盘；球心可以拖到屏幕边上", () => {
    seed();
    const { container } = render(<ShelfShell bottomInset={10} />);
    const el = ball(container);
    const before = { x: useWidgetStore.getState().shelf.x, y: useWidgetStore.getState().shelf.y };

    fireEvent.pointerDown(el, { clientX: 400, clientY: 300, pointerId: 1, button: 0 });
    /* 往左上狠拖：球心直接顶到视口左上留白处。 */
    fireEvent.pointerMove(el, { clientX: -2000, clientY: -2000, pointerId: 1 });
    expect(useWidgetStore.getState().shelf.x).toBe(before.x);
    expect(useWidgetUIStore.getState().shelfOpen).toBe(false);

    fireEvent.pointerUp(el, { clientX: -2000, clientY: -2000, pointerId: 1 });
    /* 半个球：球边沿与屏边相切（0 留白），球心可以贴到屏幕角上。 */
    expect(useWidgetStore.getState().shelf.x).toBeCloseTo(32 / window.innerWidth, 3);
    expect(useWidgetStore.getState().shelf.y).toBeCloseTo(32 / window.innerHeight, 3);
  });

  it("界面缩放 <100%：右 / 下边仍能贴到渲染箱边缘（球只避让真实任务栏）", () => {
    document.documentElement.style.setProperty("--ui-zoom", "0.8");
    let unmount = () => {};
    try {
      seed();
      const rendered = render(<ShelfShell bottomInset={10} />);
      unmount = rendered.unmount;
      const el = ball(rendered.container);
      fireEvent.pointerDown(el, { clientX: 400, clientY: 300, pointerId: 1, button: 0 });
      fireEvent.pointerMove(el, { clientX: 1_000_000, clientY: 1_000_000, pointerId: 1 });
      fireEvent.pointerUp(el, { clientX: 1_000_000, clientY: 1_000_000, pointerId: 1 });

      /* innerWidth/innerHeight 是视觉 px；布局视口 = /zoom。
         jsdom 的 screen 没有任务栏（avail == size），球不被 bottomInset 的
         52px 兜底+呼吸拖住——底部同样能贴到渲染箱边缘。 */
      const vw = window.innerWidth / 0.8;
      const vh = window.innerHeight / 0.8;
      expect(useWidgetStore.getState().shelf.x).toBeCloseTo((vw - 32) / vw, 4);
      expect(useWidgetStore.getState().shelf.y).toBeCloseTo((vh - 32) / vh, 4);
    } finally {
      /* 先卸载再摘 --ui-zoom：MutationObserver 触发的 setState 必须在 act 外前断开。 */
      unmount();
      document.documentElement.style.removeProperty("--ui-zoom");
    }
  });

  it("没拖过就松手不动位置，单击照旧开合", () => {
    seed();
    const { container } = render(<ShelfShell bottomInset={10} />);
    const el = ball(container);
    const beforeX = useWidgetStore.getState().shelf.x;

    fireEvent.pointerDown(el, { clientX: 400, clientY: 300, pointerId: 1, button: 0 });
    fireEvent.pointerUp(el, { clientX: 400, clientY: 300, pointerId: 1 });
    expect(useWidgetStore.getState().shelf.x).toBe(beforeX);

    fireEvent.click(el);
    expect(useWidgetUIStore.getState().shelfOpen).toBe(true);
  });

  it("卡片大小可配：改了 miniW，卡片与拖拽幽灵都跟着变", async () => {
    seed();
    useWidgetStore.getState().setShelf({ miniW: 200 });
    const { container } = render(<ShelfShell bottomInset={10} />);
    fireEvent.click(ball(container));
    await nextFrame();

    const card = cardOf(container, "w1");
    expect(card.style.width).toBe("200px");
    /* 高度按 200 × 94/136 派生。 */
    expect(card.style.height).toBe(`${Math.round(200 * (94 / 136))}px`);
  });

  it("根节点铺满视口，但自身不接指针（否则整个桌面被盖死）", () => {
    seed();
    const { container } = render(<ShelfShell bottomInset={10} />);
    const root = container.querySelector<HTMLElement>(".widget-shelf")!;
    expect(root.hasAttribute("data-interactive")).toBe(false);
    expect(ball(container).hasAttribute("data-shelf-surface")).toBe(true);

    fireEvent.click(ball(container));
    const surfaces = container.querySelectorAll("[data-interactive]");
    expect(surfaces.length).toBeGreaterThan(0);
  });
});
