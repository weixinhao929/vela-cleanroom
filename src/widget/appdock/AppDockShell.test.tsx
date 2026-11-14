/**
 * AppDockShell 组件测试。
 *
 * 这里最重要的一条是 **material-smoke**：`material=liquid` 但设备无快照能力时，
 * 必须回落磨砂、不出现双模糊、不抛错。它是「M1 的档 A 以后能升到档 B」的唯一
 * 真保险（见 docs/vela-appdock-plan.md §4.6）——档 B 上线时只要这条测试还绿，
 * 就说明回落链路没被改坏。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

/** jsdom 没有 PointerEvent：没有它 fireEvent.pointerDown 只发裸 Event，clientX 全丢。 */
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

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

const defaultImpl = async (cmd: string) => {
  if (cmd === "appdock_capabilities") return { snapshot: false, reason: "test" };
  if (cmd === "appdock_running") return [];
  if (cmd === "appdock_icon") return null;
  return null;
};

vi.mock("@tauri-apps/api/event", () => ({
  emit: vi.fn(async () => {}),
  listen: vi.fn(async () => () => {})
}));

vi.mock("../../lib/tauri", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../lib/tauri")>();
  return {
    ...mod,
    isTauri: () => true,
    invoke: invokeMock,
    /* `invokeWithTimeout` 是包装器，模块内引用的是**原始** invoke（vi.mock 替不掉），
       所以单独改道到同一个桩，否则图标用例会拿真 IPC 在 jsdom 里抛错。 */
    invokeWithTimeout: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args)
  };
});

/* toast 是模块级队列 + 定时器：真挂会在用例结束后留下待触发的 setTimeout，
   这里替换成可断言的双向桩（移除/撤销用例要取 action）。 */
const toastMock = vi.hoisted(() => ({ push: vi.fn(), show: vi.fn() }));
vi.mock("../../components/ToastHost", () => ({ showToast: toastMock.show, pushAppToast: toastMock.push }));

import { AppDockShell } from "./AppDockShell";
import { useAppDockStore } from "./appdock-store";
import { appDockDefaults } from "./appdock-model";
import { DEFAULT_DOCK, useWidgetStore } from "../widget-store";

function seed(patch: Record<string, unknown> = {}) {
  useAppDockStore.setState({
    config: {
      ...appDockDefaults(),
      enabled: true,
      ...patch,
      items: (patch.items as never) ?? [
        {
          id: "ad-1",
          label: "Chrome",
          path: "C:\\Apps\\chrome.exe",
          kind: "app" as const,
          pinned: true,
          addedAt: 1
        }
      ]
    }
  });
}

describe("AppDockShell", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockImplementation(defaultImpl);
    localStorage.clear();
    /* 灵动岛默认启用会让“贴顶”自动下移；这里显式关掉，让位置断言只测 Dock 自己。 */
    useWidgetStore.setState({ dock: { ...DEFAULT_DOCK, enabled: false } });
  });

  afterEach(async () => {
    /* 同 AppDockPage 测试：能力协商与图标拉取都是异步 IPC，先显式卸载再排空
       微任务，避免 teardown 撞上在途的日志投递（覆盖率模式下会升级为
       EnvironmentTeardownError 把整轮判失败）。 */
    cleanup();
    await new Promise((r) => setTimeout(r, 0));
    useAppDockStore.setState({ config: appDockDefaults() });
  });

  it("未启用时不渲染任何东西（零成本）", () => {
    useAppDockStore.setState({ config: { ...appDockDefaults(), enabled: false } });
    const { container } = render(<AppDockShell bottomInset={60} />);
    expect(container.querySelector(".appdock")).toBeNull();
  });

  /* 回归（真机事故）：曾经用 `isPrimaryWidgetWindow()` 做渲染门控，而它的
     取值源 `windows.rs::primary_widget_label` 只收 `widget-<n>`——对置顶层
     窗口（`widget-top-<n>`）恒返回 false，于是**栏永远不渲染**。
     本组件只该受 cfg.enabled 控制；跨屏由每屏各自的顶层窗承担。 */
  it("渲染门控只看 enabled，不受任何「是否主窗」判定影响", () => {
    // 模拟一个会返回 false 的环境：若实现重新引入该判据，本用例会红。
    const { container } = render(<AppDockShell bottomInset={60} />);
    expect(container.querySelector(".appdock")).toBeNull();

    seed();
    const on = render(<AppDockShell bottomInset={60} />);
    expect(on.container.querySelector(".appdock")).not.toBeNull();
  });

  it("启用后渲染栏体、五层结构与工具栏语义", () => {
    seed();
    const { container } = render(<AppDockShell bottomInset={60} />);
    const root = container.querySelector(".appdock");
    expect(root).not.toBeNull();
    expect(root?.getAttribute("role")).toBe("toolbar");
    // 整条一个交互区（逐图标上报会退化成每帧全文档采集）
    expect(root?.hasAttribute("data-interactive")).toBe(true);
    expect(container.querySelector(".appdock-glass")).not.toBeNull();
    expect(container.querySelector(".appdock-refraction")).not.toBeNull();
    expect(container.querySelector(".appdock-tint")).not.toBeNull();
    // 标题走自绘气泡（原生 title 的 1s 延迟与 Win 风格气泡都不合栏体调性），
    // 可达名仍在 aria-label 上。
    expect(screen.getByRole("button", { name: "Chrome" })).toBeTruthy();
  });

  it("material-smoke：liquid + 无快照能力 → 回落 frosted 且不双模糊", () => {
    seed({ material: "liquid" });
    const { container } = render(<AppDockShell bottomInset={60} />);
    const root = container.querySelector(".appdock");
    // 回落：DOM 上必须报 frosted（CSS 据此关掉 liquid 分支）
    expect(root?.getAttribute("data-material")).toBe("frosted");
    // 第 3 层（折射）此时不应被 CSS 显示——组件层面它保持占位
    expect(container.querySelector(".appdock-refraction")).not.toBeNull();
  });

  /* 无底板是默认（图标直接浮在桌面）；开关必须落到 data-background 供 CSS 分支。 */
  it("栏体背景开关落到 data-background", () => {
    seed({ showBackground: false });
    const { container, unmount } = render(<AppDockShell bottomInset={60} />);
    expect(container.querySelector(".appdock")?.getAttribute("data-background")).toBe("off");
    unmount();

    seed({ showBackground: true });
    const second = render(<AppDockShell bottomInset={60} />);
    expect(second.container.querySelector(".appdock")?.getAttribute("data-background")).toBe("on");
  });

  it("材质为 solid / frosted 时 data-material 原样透传", () => {
    seed({ material: "solid" });
    const { container, unmount } = render(<AppDockShell bottomInset={60} />);
    expect(container.querySelector(".appdock")?.getAttribute("data-material")).toBe("solid");
    unmount();

    seed({ material: "frosted" });
    const second = render(<AppDockShell bottomInset={60} />);
    expect(second.container.querySelector(".appdock")?.getAttribute("data-material")).toBe("frosted");
  });

  it("底边/顶边与对齐落到内联样式", () => {
    seed({ edge: "bottom", align: "center" });
    const { container, unmount } = render(<AppDockShell bottomInset={72} />);
    const root = container.querySelector<HTMLElement>(".appdock");
    expect(root?.style.bottom).toBe("72px");
    expect(root?.style.left).toBe("50%");
    unmount();

    seed({ edge: "top", align: "right" });
    const top = render(<AppDockShell bottomInset={72} />);
    const t = top.container.querySelector<HTMLElement>(".appdock");
    expect(t?.style.top).toBe("8px");
    expect(t?.dataset.edge).toBe("top");
  });

  /* 灵动岛固定在顶边：Dock 也贴顶时必须下移，否则两条叠在一起
     （跨窗时谁盖谁还取决于哪层窗口在上，行为不一致）。 */
  it("贴顶且灵动岛启用时自动让位", () => {
    useWidgetStore.setState({ dock: { ...DEFAULT_DOCK, enabled: true } });
    seed({ edge: "top", align: "left" });
    const { container } = render(<AppDockShell bottomInset={72} />);
    expect(container.querySelector<HTMLElement>(".appdock")?.style.top).toBe("72px");
  });

  it("空列表：有启动台按钮时给“打开启动台”入口，没有时退回拖入提示", () => {
    seed({ items: [] });
    const first = render(<AppDockShell bottomInset={60} />);
    expect(screen.getByText("打开启动台选择应用")).toBeTruthy();
    first.unmount();

    seed({ items: [], showLauncher: false });
    render(<AppDockShell bottomInset={60} />);
    expect(screen.getByText("把应用或快捷方式拖到这里")).toBeTruthy();
  });

  it("自动收起打开且未悬停时带 is-hidden", () => {
    seed({ autoHide: true });
    const { container } = render(<AppDockShell bottomInset={60} />);
    expect(container.querySelector(".appdock")?.classList.contains("is-hidden")).toBe(true);
  });

  /* 回归：收起延迟滑条曾经完全没有消费者（离开即收），拖 200→3000ms 毫无效果。 */
  it("自动收起按 hideDelayMs 延时，到点才收起", () => {
    vi.useFakeTimers();
    try {
      seed({ autoHide: true, hideDelayMs: 500 });
      const { container } = render(<AppDockShell bottomInset={60} />);
      const root = container.querySelector<HTMLElement>(".appdock")!;
      expect(root.classList.contains("is-hidden")).toBe(true);

      fireEvent.pointerEnter(root);
      expect(root.classList.contains("is-hidden")).toBe(false);

      fireEvent.pointerLeave(root);
      act(() => vi.advanceTimersByTime(499));
      expect(root.classList.contains("is-hidden")).toBe(false);

      act(() => vi.advanceTimersByTime(1));
      expect(root.classList.contains("is-hidden")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("悬停标题气泡：悬停 420ms 才挂载，离开栏体立即消失", () => {
    vi.useFakeTimers();
    try {
      seed();
      const { container } = render(<AppDockShell bottomInset={60} />);
      const root = container.querySelector<HTMLElement>(".appdock")!;
      const tile = container.querySelector<HTMLElement>(".appdock-tile")!;

      fireEvent.pointerEnter(tile);
      // 只是滑过：延迟未到不该挂载气泡
      act(() => vi.advanceTimersByTime(419));
      expect(container.querySelector(".appdock-tip")).toBeNull();

      act(() => vi.advanceTimersByTime(1));
      expect(container.querySelector(".appdock-tip")?.textContent).toBe("Chrome");

      fireEvent.pointerLeave(root);
      expect(container.querySelector(".appdock-tip")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  /* 真机回归：后端返回**裸 base64**（无 data: 前缀），旧实现直接当 <img src>，
     浏览器按相对路径请求 → 404 → 图标位置一片空白。这条同时守住倒影与 src 规范化。 */
  const RAW_ICON = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

  it("倒影开关：有图标且开启时渲染镜像带，关掉即不渲染", async () => {
    invokeMock.mockImplementation(async (cmd: string) => (cmd === "appdock_icon" ? RAW_ICON : defaultImpl(cmd)));
    /* 用一条**本用例独有**的路径：图标缓存是模块级的（key = path|px），
       前面用例已经把 Chrome 那条缓存成 null，复用它永远不会再发请求。 */
    const items = [
      { id: "r1", label: "Reflect", path: "C:\\Apps\\reflect-only.exe", kind: "app" as const, pinned: true, addedAt: 1 }
    ];
    seed({ reflect: true, items });
    const first = render(<AppDockShell bottomInset={60} />);
    await waitFor(() => expect(first.container.querySelector(".appdock-tile-reflect")).not.toBeNull());
    // src 必须是 data URL（裸 base64 会被当成相对路径然后请求 404）
    expect(first.container.querySelector(".appdock-tile-icon img")?.getAttribute("src")).toMatch(
      /^data:image\/png;base64,/
    );
    first.unmount();

    /* 同一条目、图标已在缓存里：此时关掉倒影必须真的不渲染镜像带
       （否则“开关只影响首次加载”这类 bug 会漏网）。 */
    seed({ reflect: false, items });
    const second = render(<AppDockShell bottomInset={60} />);
    expect(second.container.querySelector(".appdock-tile-icon img")).not.toBeNull();
    expect(second.container.querySelector(".appdock-tile-reflect")).toBeNull();
  });

  it("Alt + → 键盘排序", () => {
    seed({
      items: [
        { id: "a1", label: "A", path: "C:\\Apps\\a.exe", kind: "app", pinned: true, addedAt: 1 },
        { id: "a2", label: "B", path: "C:\\Apps\\b.exe", kind: "app", pinned: true, addedAt: 2 }
      ]
    });
    const { container } = render(<AppDockShell bottomInset={60} />);
    fireEvent.keyDown(container.querySelectorAll(".appdock-tile")[0], { key: "ArrowRight", altKey: true });
    expect(useAppDockStore.getState().config.items.map((i) => i.id)).toEqual(["a2", "a1"]);
  });

  /* 并发池（3 条 lane）比图标数少时，队列领取必须不重不漏：
     丢一个就会静默少一张图，而单图标用例发现不了。 */
  it("多个图标并发拉取：全部到位", async () => {
    invokeMock.mockImplementation(async (cmd: string) => (cmd === "appdock_icon" ? RAW_ICON : defaultImpl(cmd)));
    seed({
      reflect: false,
      items: ["a", "b", "c", "d", "e"].map((n, i) => ({
        id: `c${i}`,
        label: `Conc ${n}`,
        path: `C:\\Apps\\conc-${n}.exe`,
        kind: "app" as const,
        pinned: true,
        addedAt: i + 1
      }))
    });
    const { container } = render(<AppDockShell bottomInset={60} />);
    await waitFor(() => expect(container.querySelectorAll(".appdock-tile-icon img")).toHaveLength(5));
  });

  /* 冷启动时图标是异步取的：未返回前必须是骨架，否则会先闪一排线性图标
     再跳成真图标（两种占位的语义要区分：未返回 = 骨架，失败 = 线性）。 */
  it("图标未返回时显示骨架，返回后切成真图标", async () => {
    let resolveIcon: ((v: string | null) => void) | null = null;
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "appdock_icon") {
        return new Promise<string | null>((resolve) => {
          resolveIcon = resolve;
        });
      }
      return defaultImpl(cmd);
    });
    seed({
      items: [{ id: "s1", label: "Slow", path: "C:\\Apps\\skeleton-only.exe", kind: "app", pinned: true, addedAt: 1 }]
    });
    const { container } = render(<AppDockShell bottomInset={60} />);
    await waitFor(() => expect(container.querySelector(".appdock-tile-skeleton")).not.toBeNull());

    await act(async () => {
      resolveIcon?.(RAW_ICON);
      await new Promise((r) => setTimeout(r, 0));
    });
    await waitFor(() => expect(container.querySelector(".appdock-tile-icon img")).not.toBeNull());
    expect(container.querySelector(".appdock-tile-skeleton")).toBeNull();
  });

  it("图标解码失败时回退线性图标，不留破图", async () => {
    invokeMock.mockImplementation(async (cmd: string) => (cmd === "appdock_icon" ? RAW_ICON : defaultImpl(cmd)));
    seed({
      items: [{ id: "b1", label: "Broken", path: "C:\\Apps\\broken-only.exe", kind: "app", pinned: true, addedAt: 1 }]
    });
    const { container } = render(<AppDockShell bottomInset={60} />);
    await waitFor(() => expect(container.querySelector(".appdock-tile-icon img")).not.toBeNull());

    const brokenImg = container.querySelector(".appdock-tile-icon img");
    expect(brokenImg).not.toBeNull();
    /* onError 的 setState 提交时机在 act 之外：先在同一帧里取节点再派发，
       否则重渲染后可能点到已分离的旧节点。 */
    await act(async () => {
      fireEvent.error(brokenImg!);
    });
    /* onError → setState 是异步提交：并行跑全量时同步断言会偶尔读到上一帧；
       2 路并发 + jsdom 下提交可能晚于默认 1s 预算，这里放宽等待（断言不变）。 */
    await waitFor(() => expect(container.querySelector(".appdock-tile-icon img")).toBeNull(), { timeout: 3000 });
    // 回退成 lucide 线性图标（svg）
    expect(container.querySelector(".appdock-tile-icon svg")).not.toBeNull();
  });

  /* 拖出栏体 120px = 移除（方案 §6.1），并且必须带「撤销」：
     Dock 上误拖一下就把条目删掉而不给回头路，是数据丢失级体验。 */
  it("拖出栏体即移除，撤销可原位恢复", () => {
    seed({
      items: [
        { id: "a1", label: "A", path: "C:\\Apps\\a.exe", kind: "app", pinned: true, addedAt: 1 },
        { id: "a2", label: "B", path: "C:\\Apps\\b.exe", kind: "app", pinned: true, addedAt: 2 },
        { id: "a3", label: "C", path: "C:\\Apps\\c.exe", kind: "app", pinned: true, addedAt: 3 }
      ]
    });
    const { container } = render(<AppDockShell bottomInset={60} />);
    const tiles = container.querySelectorAll<HTMLElement>(".appdock-tile");
    const ids = () => useAppDockStore.getState().config.items.map((i) => i.id);

    fireEvent.pointerDown(tiles[1], { button: 0, pointerId: 1, clientX: 150, clientY: 400 });
    fireEvent.pointerMove(tiles[1], { pointerId: 1, clientX: 260, clientY: 400 });
    expect(container.querySelector(".appdock")?.classList.contains("is-reordering")).toBe(true);

    /* jsdom 里栏体 rect 全 0：clientY 只要 < -120 就落在“拖出”区 */
    fireEvent.pointerMove(tiles[1], { pointerId: 1, clientX: 260, clientY: -200 });
    expect(container.querySelector(".appdock")?.classList.contains("is-removing")).toBe(true);

    fireEvent.pointerUp(window, { pointerId: 1 });
    expect(ids()).toEqual(["a1", "a3"]);

    const opts = toastMock.push.mock.calls.at(-1)?.[3] as { action?: { run: () => void } } | undefined;
    expect(opts?.action).toBeTruthy();
    act(() => opts!.action!.run());
    expect(ids()).toEqual(["a1", "a2", "a3"]);
  });

  it("普通点击照常启动，之后移动不会误入排序态", () => {
    seed();
    const { container } = render(<AppDockShell bottomInset={60} />);
    const tile = container.querySelector<HTMLElement>(".appdock-tile")!;

    fireEvent.pointerDown(tile, { button: 0, pointerId: 1, clientX: 10 });
    fireEvent.pointerUp(window, { pointerId: 1 });
    fireEvent.click(tile);
    expect(invokeMock.mock.calls.some(([cmd]) => cmd === "appdock_launch")).toBe(true);

    /* 回归：按下记录没在松手时清掉的话，鼠标下一次移动会直接进入排序态。 */
    fireEvent.pointerMove(tile, { clientX: 200 });
    expect(container.querySelector(".appdock")?.classList.contains("is-reordering")).toBe(false);
  });

  it("拖动超过阈值即排序，且随后那次 click 不会启动应用", () => {
    seed({
      items: [
        { id: "a1", label: "A", path: "C:\\Apps\\a.exe", kind: "app", pinned: true, addedAt: 1 },
        { id: "a2", label: "B", path: "C:\\Apps\\b.exe", kind: "app", pinned: true, addedAt: 2 }
      ]
    });
    const { container } = render(<AppDockShell bottomInset={60} />);
    const row = container.querySelectorAll<HTMLElement>(".appdock-tile");
    fireEvent.pointerDown(row[0], { button: 0, pointerId: 1, clientX: 10 });
    fireEvent.pointerMove(row[0], { pointerId: 1, clientX: 200 });

    /* 拖动中：栏体进入排序态；被拖项带 is-dragging（跟手位移），
       邻居让出一个槽位（默认 iconSize 56 + gap 8 = 64）。拖动时不再画插入竖线
       （让位空隙本身就是指示，两份叠加会互相干扰）。 */
    expect(container.querySelector(".appdock")?.classList.contains("is-reordering")).toBe(true);
    expect(row[0].classList.contains("is-dragging")).toBe(true);
    expect(row[1].style.getPropertyValue("--drag-shift")).toBe("-64px");
    expect(container.querySelector(".appdock-drop-line")).toBeNull();

    fireEvent.pointerUp(window, { pointerId: 1 });
    expect(useAppDockStore.getState().config.items.map((i) => i.id)).toEqual(["a2", "a1"]);
    expect(container.querySelector(".appdock")?.classList.contains("is-reordering")).toBe(false);

    // 松手后紧跟的 click 必须被吞掉（否则“排个序把应用打开了”）
    fireEvent.click(container.querySelectorAll(".appdock-tile")[0]);
    expect(invokeMock.mock.calls.some(([cmd]) => cmd === "appdock_launch")).toBe(false);
    /* F5-10：被吞掉的那次点击不再播「启动压弹」——图标侧只在栏体确认真的去启动
       之后才置 is-launching，否则用户看到弹了一下却没打开任何应用。 */
    expect(container.querySelector(".appdock-tile.is-launching")).toBeNull();
  });

  /* 启动台按钮：Win 键降位的鼠标入口。它刻意不是 `.appdock-tile`——拖拽排序、
     插入位与放大全部按 `.appdock-tile` 下标工作，多一个同类元素会把下标整列错位。 */
  it("「开始」按钮唤起启动台，且不进入图标下标序列", () => {
    seed({
      items: [
        { id: "a1", label: "A", path: "C:\\Apps\\a.exe", kind: "app", pinned: true, addedAt: 1 },
        { id: "a2", label: "B", path: "C:\\Apps\\b.exe", kind: "app", pinned: true, addedAt: 2 }
      ]
    });
    const { container } = render(<AppDockShell bottomInset={60} />);
    const btn = container.querySelector<HTMLElement>(".appdock-launcher");
    expect(btn).not.toBeNull();
    expect(container.querySelectorAll(".appdock-tile")).toHaveLength(2);

    fireEvent.click(btn!);
    expect(invokeMock.mock.calls.some(([cmd]) => cmd === "show_launcher_window")).toBe(true);
  });

  it("关闭启动台按钮后不渲染（快捷键与右键菜单仍是入口）", () => {
    seed({ showLauncher: false });
    const { container } = render(<AppDockShell bottomInset={60} />);
    expect(container.querySelector(".appdock-launcher")).toBeNull();
    expect(container.querySelector(".appdock-launcher-sep")).toBeNull();
  });

  it("点「开始」后按钮进入 active 态（关闭信号复位）", () => {
    seed();
    const { container } = render(<AppDockShell bottomInset={60} />);
    const btn = container.querySelector<HTMLElement>(".appdock-launcher")!;
    expect(btn.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(btn);
    expect(btn.classList.contains("is-active")).toBe(true);
    expect(btn.getAttribute("aria-expanded")).toBe("true");
  });

  /* F5-11：复位唯一的通道是 Rust 的 `launcher:closed` 事件，而 WindowEvent::Destroyed
     （渲染进程崩溃 / 强杀）不发它——事件一丢按钮就常亮。本窗重新获得焦点时启动台
     必然已不在前台（Rust 的 launcher 一失焦就 hide），据此兜底复位。 */
  it("启动台 active 态：本窗重新获得焦点即复位（事件丢失兜底，F5-11）", () => {
    seed();
    const { container } = render(<AppDockShell bottomInset={60} />);
    const btn = container.querySelector<HTMLElement>(".appdock-launcher")!;
    fireEvent.click(btn);
    expect(btn.classList.contains("is-active")).toBe(true);

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(btn.classList.contains("is-active")).toBe(false);
    expect(btn.getAttribute("aria-expanded")).toBe("false");
  });

  it("空栏 + 启动台按钮：提示可直接打开启动台", () => {
    seed({ items: [] });
    const { container } = render(<AppDockShell bottomInset={60} />);
    const hint = container.querySelector<HTMLButtonElement>(".appdock-empty-hint.is-action");
    expect(hint?.textContent).toBe("打开启动台选择应用");

    fireEvent.click(hint!);
    expect(invokeMock.mock.calls.some(([cmd]) => cmd === "show_launcher_window")).toBe(true);
  });

  /* 任务栏折叠：贴底时 Dock 直接贴到 8px，并确保系统处于自动隐藏。 */
  it("折叠任务栏：Dock 贴到 8px，并同步系统自动隐藏", async () => {
    seed({ collapseTaskbar: true });
    const { container } = render(<AppDockShell bottomInset={68} />);
    expect(container.querySelector<HTMLElement>(".appdock")!.style.bottom).toBe("8px");
    await waitFor(() =>
      expect(
        invokeMock.mock.calls.some(
          ([cmd, args]) => cmd === "taskbar_set_autohide" && (args as { enabled?: boolean })?.enabled === true
        )
      ).toBe(true)
    );
  });

  it("默认不碰系统任务栏（保留原本的 bottomInset）", () => {
    seed();
    const { container } = render(<AppDockShell bottomInset={68} />);
    expect(container.querySelector<HTMLElement>(".appdock")!.style.bottom).toBe("68px");
    expect(invokeMock.mock.calls.some(([cmd]) => cmd === "taskbar_set_autohide")).toBe(false);
  });

  /* ── 编辑模式：自由摆放 ──────────────────────────────────────── */
  it("非编辑态没有拖动把手；编辑态出现并抬高身体让开工具栏", () => {
    seed();
    const off = render(<AppDockShell bottomInset={68} editing={false} />);
    expect(off.container.querySelector(".appdock-move")).toBeNull();
    expect(off.container.querySelector(".appdock")!.getAttribute("data-editing")).toBe("off");
    off.unmount();

    const on = render(<AppDockShell bottomInset={68} editing />);
    const bar = on.container.querySelector<HTMLElement>(".appdock")!;
    expect(on.container.querySelector(".appdock-move")).not.toBeNull();
    expect(bar.getAttribute("data-editing")).toBe("on");
    /* 抬升走 CSS 变量（translate），底边位置本身不能变：
       改了 bottom 就是布局动画，且会和贴边语义打架。 */
    expect(bar.style.bottom).toBe("68px");
    expect(bar.style.getPropertyValue("--appdock-lift")).toBe("96px");
  });

  it("拖把手落盘 freePos，并接管 left/top（贴边配置不再生效）", async () => {
    seed();
    const { container } = render(<AppDockShell bottomInset={68} editing />);
    const handle = container.querySelector<HTMLElement>(".appdock-move")!;

    /* jsdom 里 gBCR 全 0：拖动起点的视觉位置就是 (0,0)，位移即最终坐标。 */
    fireEvent.pointerDown(handle, { button: 0, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(window, { clientX: 180, clientY: 40 });
    fireEvent.pointerUp(window, {});

    await waitFor(() => expect(useAppDockStore.getState().config.freePos).not.toBeNull());
    expect(useAppDockStore.getState().config.freePos).toEqual({ x: 80, y: 0 });
  });

  it("双击把手清掉 freePos，回到贴边", async () => {
    seed({ freePos: { x: 120, y: 60 } });
    const { container } = render(<AppDockShell bottomInset={68} editing />);
    /* 自由坐标优先于贴边：直接用 left/top，且不留 bottom/transform。 */
    const bar = container.querySelector<HTMLElement>(".appdock")!;
    expect(bar.style.left).toBe("120px");
    expect(bar.style.top).toBe("60px");
    expect(bar.style.bottom).toBe("");

    fireEvent.doubleClick(container.querySelector<HTMLElement>(".appdock-move")!);
    await waitFor(() => expect(useAppDockStore.getState().config.freePos).toBeNull());
  });
});
