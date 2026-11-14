/**
 * 超级面板（SuperPanelView）· 键盘激活回归（P2-36 / P3-51）+ 入口宿主与
 * 未水合动作面（P1-13 / P1-14）。
 *
 * P3-51 把打开时的初始焦点从 `role=dialog` 根移到了 `role=listbox` 列表
 * （`aria-activedescendant` 只有挂在 listbox 上才是合法组合），但 keydown
 * 仍由面板根处理，且守卫写的是 `e.target !== e.currentTarget` → 焦点落在
 * 列表上的 Enter 被直接丢弃：「↑↓ 选中 + Enter 执行」——面板里最常见的
 * 键盘路径——完全没有响应，用户只能先 Tab 到某个动作按钮。
 *
 * 这里守的是：面板打开（补拉载荷即 accept）后焦点在列表上，直接按 Enter
 * 会执行第 0 项动作；↑↓ 移动后执行的是移动后的那一项。
 *
 * 注意：每次取词 `accept` 都会 `setEpoch(e => e + 1)` 且根节点 `key={epoch}`
 * ——整棵子树重挂，先拿到手的 DOM 引用会失效（指向已卸载的旧列表）。所以
 * 每个断言 / 事件前都按角色**现查**节点。
 *
 * P1-13 / P1-14（2026-10-26 全局审查）追加两组：
 *  - 入口级：真正 import `super-panel-main.tsx`（独立入口），断言 Root 挂了
 *    ToastHost 与 PromptDialogHost——toast 能显示、confirmDialog 能 resolve；
 *  - 动作级：未水合窗（精简入口传 `localStoresReady={false}`）不再静默失败，
 *    而是给一条可见提示。
 *
 * P1-14 续修（Wave 2）：追加「未水合窗也能加入快捷方式」一组——目标实例改由
 * palette-payload 扫跨屏共享布局键解析（零水合、无整表回填），并断言「确实
 * 没有实例」时才提示「未找到」。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const h = vi.hoisted(() => ({
  /* 就绪握手补拉的载荷，按用例改写。 */
  payload: { kind: "text", text: "https://example.com", x: 10, y: 20 } as unknown,
  invokeMock: vi.fn(async (cmd: string, _args?: unknown) => {
    if (cmd === "get_super_panel_payload") return h.payload;
    return null;
  })
}));
const appStore = vi.hoisted(() => ({
  hydrate: vi.fn(async () => {}),
  addTask: vi.fn()
}));
vi.mock("../../store/app-store", () => ({
  hydrateApp: appStore.hydrate,
  useAppStore: { getState: () => ({ addTask: appStore.addTask }) }
}));

vi.mock("../../lib/tauri", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../lib/tauri")>();
  return { ...mod, isTauri: () => true, invoke: h.invokeMock };
});

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ onFocusChanged: async () => () => {} })
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
  emit: vi.fn(async () => {})
}));

/* 入口级用例会真正执行 Root 的跨窗设置同步链（动态 import 的 listen 在本
   仓的 junction 路径下不总被上面的 mock 接住，jsdom 里必然失败并刷 stderr）。
   本文件要验的是「入口挂了哪些宿主」，跨窗同步与之正交——直接替换成空实现。 */
vi.mock("../../lib/cross-window", () => ({
  useCrossWindowSettingsSync: () => {}
}));

import { PromptDialogHost } from "../../components/PromptDialog";
import { ToastHost } from "../../components/ToastHost";
import { SuperPanelView } from "./SuperPanelView";

const listNow = () => screen.getByRole("listbox");
const optionsNow = () => screen.getAllByRole("option");

describe("SuperPanelView · Enter 执行高亮项（P2-36）", () => {
  beforeEach(() => {
    localStorage.clear();
    /* jsdom 不实现 scrollIntoView（高亮项滚入视野会调用）。 */
    Element.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    cleanup();
    h.invokeMock.mockClear();
  });

  it("打开后焦点落在列表上，直接 Enter 执行第 0 项", async () => {
    h.payload = { kind: "text", text: "https://example.com", x: 10, y: 20 };
    render(<SuperPanelView />);
    await waitFor(() => expect(optionsNow().length).toBeGreaterThan(0));

    /* 初始焦点必须已经移进列表（P3-51 的落点，也就是 P2-36 的失效场景）。 */
    await waitFor(() => expect(document.activeElement).toBe(listNow()));

    fireEvent.keyDown(listNow(), { key: "Enter" });

    await waitFor(() =>
      expect(
        h.invokeMock.mock.calls.some(
          ([cmd, args]) => cmd === "open_path" && (args as { path?: string })?.path === "https://example.com"
        )
      ).toBe(true)
    );
  });

  it("↑↓ 移动高亮后 Enter 执行当前高亮项（不是恒第 0 项）", async () => {
    h.payload = { kind: "text", text: "https://example.com", x: 10, y: 20 };
    render(<SuperPanelView />);
    await waitFor(() => expect(optionsNow().length).toBeGreaterThan(1));

    fireEvent.keyDown(listNow(), { key: "ArrowDown" });
    await waitFor(() => expect(optionsNow()[1]).toHaveAttribute("aria-selected", "true"));

    fireEvent.keyDown(listNow(), { key: "Enter" });
    /* 第 1 项是「存为便签」：动作落一条便签，不再走第 0 项的「打开网址」。 */
    await waitFor(() =>
      expect(
        Object.keys(localStorage).some(
          (k) => k.startsWith("focus-desk.notes.") && (localStorage.getItem(k) ?? "").includes("https://example.com")
        )
      ).toBe(true)
    );
    expect(h.invokeMock.mock.calls.some(([cmd]) => cmd === "open_path")).toBe(false);
  });
});

describe("SuperPanelView · 动作面宿主与结果提示（P1-13）", () => {
  beforeEach(() => {
    localStorage.clear();
    Element.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    cleanup();
    h.invokeMock.mockClear();
  });

  it("「移入回收站」的确认框能 resolve，结果 toast 可见", async () => {
    h.payload = { kind: "files", files: ["C:\\tmp\\a.txt"], x: 10, y: 20 };
    /* 宿主由入口挂载（super-panel-main.tsx），这里按入口口径同款组合。 */
    render(
      <>
        <ToastHost />
        <PromptDialogHost />
        <SuperPanelView localStoresReady={false} />
      </>
    );
    await waitFor(() => expect(optionsNow().length).toBeGreaterThan(0));

    fireEvent.click(screen.getByText("移入回收站"));
    /* 无 PromptDialogHost 时 confirmDialog 的 Promise 永不 settle（P1-13）。 */
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toBeInTheDocument();

    fireEvent.click(screen.getByText("确定"));

    await waitFor(() =>
      expect(
        h.invokeMock.mock.calls.some(
          ([cmd, args]) => cmd === "delete_to_recycle_bin" && (args as { path?: string })?.path === "C:\\tmp\\a.txt"
        )
      ).toBe(true)
    );
    expect(await screen.findByText("已移入回收站")).toBeInTheDocument();
  });

  it("未水合窗的「创建任务」按需 hydrate 后写入，不再静默失败", async () => {
    h.payload = { kind: "text", text: "买牛奶", x: 10, y: 20 };
    render(
      <>
        <ToastHost />
        <PromptDialogHost />
        <SuperPanelView localStoresReady={false} />
      </>
    );
    await waitFor(() => expect(optionsNow().length).toBeGreaterThan(0));

    fireEvent.click(screen.getByText("创建任务"));

    await waitFor(() => expect(appStore.hydrate).toHaveBeenCalled());
    expect(appStore.addTask).toHaveBeenCalledWith("买牛奶");
    expect(await screen.findByText("已创建任务")).toBeInTheDocument();
    expect(screen.queryByText("无法创建任务")).toBeNull();
  });
});

/**
 * P1-14 续修（Wave 2）：「加入快捷方式组件」不再依赖 widget-store 水合。
 *
 * 此前 `firstShortcutsInstance()` 只读 `useWidgetStore.getState().instances`，
 * 精简入口从不 hydrate() → 恒 null → 动作只会弹「未找到快捷方式组件」，用户
 * 明明有实例。现在改为扫跨屏共享的布局键（localStorage 权威源，只读、零水合、
 * 无整表回填风险）。这里预置一份真实形状的布局键，断言：
 *  - 实例被找到、条目写进该实例自己的 widget-config 键、toast 报成功；
 *  - 全程没有水合 widget-store（内存态 instances 仍为空），也没有把布局整表写回。
 */
describe("SuperPanelView · 未水合窗也能加入快捷方式（P1-14 续修）", () => {
  const LAYOUT_KEY = "focus-desk.screen.0.widgets.view-a.v1";
  const SHORTCUTS_ID = "sc-instance-1";

  beforeEach(() => {
    localStorage.clear();
    Element.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    cleanup();
    h.invokeMock.mockClear();
  });

  it("从共享布局键解析出快捷方式实例并写入条目", async () => {
    /* 真实布局桶形状：只取组件判定用到的字段（id/type）。 */
    localStorage.setItem(
      LAYOUT_KEY,
      JSON.stringify([
        { id: "note-1", type: "note", x: 0, y: 0, w: 200, h: 200 },
        { id: SHORTCUTS_ID, type: "shortcuts", x: 10, y: 10, w: 320, h: 320 }
      ])
    );
    h.payload = { kind: "files", files: ["C:\\tmp\\a.txt"], x: 10, y: 20 };

    const { useWidgetStore } = await import("../../widget/widget-store");
    const before = useWidgetStore.getState().instances.length;

    render(
      <>
        <ToastHost />
        <PromptDialogHost />
        <SuperPanelView localStoresReady={false} />
      </>
    );
    await waitFor(() => expect(optionsNow().length).toBeGreaterThan(0));

    fireEvent.click(screen.getByText("加入快捷方式组件"));

    /* 条目落在该实例自己的配置键里（saveWidgetConfig 的键口径）。 */
    await waitFor(() => {
      const raw = localStorage.getItem(`focus-desk.widget-config.${SHORTCUTS_ID}.v1`);
      expect(raw).toBeTruthy();
      expect(raw ?? "").toContain("C:\\\\tmp\\\\a.txt");
    });
    expect(await screen.findByText("已加入快捷方式")).toBeInTheDocument();
    /* 不再弹「未找到 / 无法加入」这类误导提示。 */
    expect(screen.queryByText("未找到快捷方式组件")).toBeNull();
    expect(screen.queryByText("无法加入快捷方式组件")).toBeNull();

    /* 关键：没有水合 widget-store（内存态条目数不变），布局也没有被整表回填。 */
    expect(useWidgetStore.getState().instances.length).toBe(before);
    expect(localStorage.getItem(LAYOUT_KEY)).toContain("note-1");
  });

  it("画布上确实没有快捷方式实例时才提示「未找到」", async () => {
    /* 只有便签实例的布局：不应把 note 误认成快捷方式目标。 */
    localStorage.setItem(LAYOUT_KEY, JSON.stringify([{ id: "note-1", type: "note" }]));
    h.payload = { kind: "files", files: ["C:\\tmp\\b.txt"], x: 10, y: 20 };

    render(
      <>
        <ToastHost />
        <PromptDialogHost />
        <SuperPanelView localStoresReady={false} />
      </>
    );
    await waitFor(() => expect(optionsNow().length).toBeGreaterThan(0));

    fireEvent.click(screen.getByText("加入快捷方式组件"));

    expect(await screen.findByText("未找到快捷方式组件")).toBeInTheDocument();
    expect(Object.keys(localStorage).some((k) => k.startsWith("focus-desk.widget-config."))).toBe(false);
  });
});

/**
 * 入口级：真的把独立入口跑起来（`super-panel-main.tsx` 末尾自己 createRoot
 * 到 #root）。断言 Root 同时挂了 ToastHost 与 PromptDialogHost——两者在无
 * 内容时都返回 null，所以按「行为可观测」验：toast 能显示、confirmDialog
 * 能 resolve。
 *
 * ⚠ 本用例必须在文件最后：它创建的 React root 不受 testing-library 的
 * cleanup() 管辖（入口自己 createRoot），会影响其它用例的 role 查询。
 */
describe("super-panel 入口 · Root 同时渲染 ToastHost / PromptDialogHost（P1-13）", () => {
  it("toast 有宿主、confirmDialog 能 settle", async () => {
    document.body.innerHTML = '<div id="root"></div>';
    /* 入口模块顶层就 createRoot + render，只能动态 import 一次。 */
    await act(async () => {
      await import("../../super-panel-main");
    });
    const container = document.getElementById("root")!;
    await waitFor(() => expect(container.querySelector(".super-panel")).toBeTruthy());

    const { pushAppToast } = await import("../../components/ToastHost");
    await act(async () => {
      pushAppToast("入口 toast 可见", "", "info");
    });
    expect(await screen.findByText("入口 toast 可见")).toBeInTheDocument();

    const { confirmDialog } = await import("../../components/PromptDialog");
    let resolved: boolean | null = null;
    let pending: Promise<void> | null = null;
    await act(async () => {
      pending = confirmDialog({ title: "入口确认框" }).then((v) => {
        resolved = v;
      });
    });
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveAccessibleName("入口确认框");

    await act(async () => {
      fireEvent.click(screen.getByText("确定"));
      await pending;
    });
    expect(resolved).toBe(true);

    /* 摘掉入口自建的 root，避免残留 DOM 影响后续（本文件内已无后续用例）。 */
    document.body.innerHTML = "";
  });
});
