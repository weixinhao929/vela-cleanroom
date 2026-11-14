/**
 * 设置页「应用 Dock 栏」组件测试。
 *
 * 守的是三件事：
 *  1. 每个配置字段都有控件（历史坑：「schema 有、组件读、全项目零写入」）；
 *  2. 控件改动即时写入 appdock store 并落盘（`focus-desk.appdock.v1`）；
 *  3. 材质回落提示：liquid + 无快照能力 → 显示提示，但**不改写用户选中的值**。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const { invokeMock, confirmMock, toastMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(async (cmd: string, _args?: unknown) => {
    if (cmd === "appdock_capabilities") return { snapshot: false, reason: "M1 测试" };
    return null;
  }),
  /** 重置是破坏性操作，页内会先弹确认：测试里直接放行并断言调用过。 */
  confirmMock: vi.fn(async (_opts: { title?: string; message?: string; danger?: boolean }) => true),
  /** 系统动作失败（P2-41）就地 toast：失败不落盘，用户能看见原因。 */
  toastMock: vi.fn()
}));

vi.mock("../../../components/PromptDialog", () => ({ confirmDialog: confirmMock }));
vi.mock("../../../components/ToastHost", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../components/ToastHost")>();
  return { ...actual, showToast: (...args: unknown[]) => toastMock(...args) };
});

vi.mock("../../../lib/tauri", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../../lib/tauri")>();
  return { ...mod, isTauri: () => true, invoke: invokeMock };
});

/* `isTauri()` 被 mock 成 true 时，`emitWithRetry` 会真的去 import 事件模块并
   emit——jsdom 里没有 `__TAURI_INTERNALS__`，emit 必抛，于是 300ms×n 退避
   定时器活到用例之后，覆盖率模式（环境更拥挤）下被记成
   `EnvironmentTeardownError: Closing rpc while "onUserConsoleLog" was pending`，
   整轮判失败。**mock isTauri 必须同时 mock event**（与 AppDockShell.test 同款）。 */
vi.mock("@tauri-apps/api/event", () => ({
  emit: vi.fn(async () => {}),
  listen: vi.fn(async () => () => {})
}));

import { AppDockPage } from "./AppDockPage";
import { APPDOCK_STORAGE_KEY, appDockDefaults, parseAppDockConfig } from "../../../widget/appdock/appdock-model";
import { useAppDockStore } from "../../../widget/appdock/appdock-store";

const cfg = () => useAppDockStore.getState().config;
const stored = () => parseAppDockConfig(JSON.parse(localStorage.getItem(APPDOCK_STORAGE_KEY) ?? "null"));

describe("AppDockPage", () => {
  beforeEach(() => {
    localStorage.clear();
    invokeMock.mockClear();
    toastMock.mockReset();
    useAppDockStore.setState({ config: appDockDefaults() });
  });

  afterEach(async () => {
    /* 先显式卸载再排空微任务：`appdock_capabilities` 是异步 IPC，若在
       promise 落地前就结束用例，RTL 的自动 cleanup 会撞上仍在队列里的
       console/日志投递 —— 覆盖率模式（环境更拥挤）下会升级成
       `EnvironmentTeardownError: Closing rpc while "onUserConsoleLog" was
       pending`，把整轮测试判失败。等待一轮宏任务让在途 promise 收尾。 */
    cleanup();
    await new Promise((r) => setTimeout(r, 0));
    useAppDockStore.setState({ config: appDockDefaults() });
  });

  it("启用开关写入 store 并落盘", async () => {
    const user = userEvent.setup();
    render(<AppDockPage />);
    await user.click(screen.getByRole("switch", { name: "启用应用 Dock 栏" }));
    expect(cfg().enabled).toBe(true);
    expect(stored().enabled).toBe(true);
  });

  it("栏体背景开关默认关闭，可打开并落盘", async () => {
    const user = userEvent.setup();
    render(<AppDockPage />);
    expect(cfg().showBackground).toBe(false);
    await user.click(screen.getByRole("switch", { name: "栏体背景" }));
    expect(cfg().showBackground).toBe(true);
    expect(stored().showBackground).toBe(true);
  });

  it("启动台按钮默认开启，可关闭并落盘", async () => {
    const user = userEvent.setup();
    render(<AppDockPage />);
    expect(cfg().showLauncher).toBe(true);
    await user.click(screen.getByRole("switch", { name: "启动台按钮" }));
    expect(cfg().showLauncher).toBe(false);
    expect(stored().showLauncher).toBe(false);
  });

  it("折叠 Windows 任务栏：系统调用成功后才落盘（P2-41 口径）", async () => {
    const user = userEvent.setup();
    render(<AppDockPage />);
    expect(cfg().collapseTaskbar).toBe(false);

    await user.click(screen.getByRole("switch", { name: "折叠 Windows 任务栏" }));
    await waitFor(() => expect(cfg().collapseTaskbar).toBe(true));
    expect(stored().collapseTaskbar).toBe(true);
    expect(
      invokeMock.mock.calls.some(
        ([cmd, args]) => cmd === "taskbar_set_autohide" && (args as { enabled?: boolean })?.enabled === true
      )
    ).toBe(true);
  });

  /* P2-41：此前先落盘再 invoke，失败只 console.warn —— 组策略 / 权限拒绝时
     「开关是开、系统任务栏没动」，用户只能反复点。 */
  it("折叠 Windows 任务栏：系统调用失败不落盘 + 报错提示", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "appdock_capabilities") return { snapshot: false, reason: "M1 测试" };
      if (cmd === "taskbar_set_autohide") throw new Error("Access denied");
      return null;
    });
    const user = userEvent.setup();
    render(<AppDockPage />);
    await user.click(screen.getByRole("switch", { name: "折叠 Windows 任务栏" }));

    await waitFor(() => expect(toastMock).toHaveBeenCalledWith("任务栏折叠失败", "error"));
    expect(cfg().collapseTaskbar).toBe(false);
    expect(stored().collapseTaskbar).toBe(false);
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "appdock_capabilities") return { snapshot: false, reason: "M1 测试" };
      return null;
    });
  });

  it("贴边分段把 edge 改成 top", async () => {
    const user = userEvent.setup();
    render(<AppDockPage />);
    await user.click(screen.getByRole("radio", { name: "顶边" }));
    expect(cfg().edge).toBe("top");
    expect(stored().edge).toBe("top");
  });

  it("图标大小是离散档位（默认 56；扩档后的 88 可用；非法值不会写入）", async () => {
    const user = userEvent.setup();
    render(<AppDockPage />);
    /* 默认尺寸本轮从 48 提到 56（48 在 1080p 上偏小）。 */
    expect(cfg().iconSize).toBe(56);
    await user.click(screen.getByRole("radio", { name: "88" }));
    expect(cfg().iconSize).toBe(88);
    expect(stored().iconSize).toBe(88);
    await user.click(screen.getByRole("radio", { name: "44" }));
    expect(cfg().iconSize).toBe(44);
  });

  it("自由摆放：未摆放时给拖动提示，摆过之后可一键恢复贴边", async () => {
    const user = userEvent.setup();
    useAppDockStore.setState({ config: { ...appDockDefaults(), freePos: { x: 240, y: 120 } } });
    render(<AppDockPage />);

    /* 摆过之后必须说清楚“贴边/对齐/偏移不再生效”，否则会以为是设置失灵。 */
    expect(screen.getByText(/已自由摆放/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "恢复默认贴边" }));
    expect(cfg().freePos).toBeNull();
    expect(stored().freePos).toBeNull();
    expect(screen.getByText(/拖动 Dock 左上角的把手/)).toBeTruthy();
  });

  it("材质选液态：store 保留 liquid，但页面提示已回落磨砂", async () => {
    /* 材质行在“无底板”时置灰（默认就无底板）：先打开背景再选材质。 */
    useAppDockStore.setState({ config: { ...appDockDefaults(), showBackground: true } });
    const user = userEvent.setup();
    render(<AppDockPage />);
    await user.click(screen.getByRole("radio", { name: "液态" }));
    // 用户选中的值必须保留（只提示、不改已存值）
    expect(cfg().material).toBe("liquid");
    expect(stored().material).toBe("liquid");
    // 能力协商未完成时也不崩；能力回来（snapshot=false）后给出回落提示
    expect(await screen.findByRole("status")).toBeTruthy();
  });

  it("滑条可键盘驱动并提交（悬停放大 → hoverAmp）", () => {
    render(<AppDockPage />);
    const slider = screen.getByRole("slider", { name: "悬停放大" });
    slider.focus();
    fireEvent.keyDown(slider, { key: "Home" });
    for (let i = 0; i < 5; i += 1) fireEvent.keyDown(slider, { key: "ArrowRight" });
    // 步进 2% × 5 → 10%
    expect(cfg().hoverAmp).toBeCloseTo(0.1, 5);
  });

  it("空列表给出拖入指引", () => {
    render(<AppDockPage />);
    expect(screen.getByText("还没有条目。把 exe / 快捷方式 / 文件夹 / 网址直接拖到栏上即可添加。")).toBeTruthy();
  });

  it("已添加列表可逐条移除", async () => {
    const user = userEvent.setup();
    useAppDockStore.setState({
      config: {
        ...appDockDefaults(),
        items: [
          { id: "a", label: "Chrome", path: "C:\\chrome.exe", kind: "app", pinned: true, addedAt: 1 },
          { id: "b", label: "Docs", path: "C:\\Docs", kind: "folder", pinned: true, addedAt: 2 }
        ]
      }
    });
    render(<AppDockPage />);
    expect(screen.getByText("Chrome")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "从栏中移除：Chrome" }));
    expect(cfg().items.map((i) => i.id)).toEqual(["b"]);
  });

  it("页底「相关设置：灵动岛」触发 navigate('dock')", async () => {
    const user = userEvent.setup();
    const onNavigate = vi.fn();
    render(<AppDockPage onNavigate={onNavigate} />);
    await user.click(screen.getByRole("button", { name: /相关设置：灵动岛/ }));
    expect(onNavigate).toHaveBeenCalledWith("dock");
  });

  it("重置为默认：先确认，再清空清单并关闭启用", async () => {
    const user = userEvent.setup();
    confirmMock.mockClear();
    useAppDockStore.setState({
      config: {
        ...appDockDefaults(),
        enabled: true,
        items: [{ id: "a", label: "X", path: "C:\\x.exe", kind: "app", pinned: true, addedAt: 1 }]
      }
    });
    render(<AppDockPage />);
    await user.click(screen.getByRole("button", { name: "重置为默认" }));
    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(confirmMock.mock.calls[0][0]).toMatchObject({ danger: true });
    expect(cfg().enabled).toBe(false);
    expect(cfg().items).toEqual([]);
  });

  it("重置确认取消时不动配置", async () => {
    const user = userEvent.setup();
    confirmMock.mockClear();
    confirmMock.mockResolvedValueOnce(false);
    useAppDockStore.setState({
      config: {
        ...appDockDefaults(),
        enabled: true,
        items: [{ id: "a", label: "X", path: "C:\\x.exe", kind: "app", pinned: true, addedAt: 1 }]
      }
    });
    render(<AppDockPage />);
    await user.click(screen.getByRole("button", { name: "重置为默认" }));
    expect(cfg().enabled).toBe(true);
    expect(cfg().items).toHaveLength(1);
  });

  /* FSet-01：`fieldset[disabled]` 只禁用原生表单控件——Segmented 是
     div[role=radio]、滑条是指针面 div。此前「已自由摆放」时灰掉的贴边/对齐
     仍可点并静默写盘，而 AppDockShell 完全忽略这些字段（典型「改了没反应」）。 */
  it("FSet-01：自由摆放时贴边 / 对齐 / 偏移既不响应也不写盘", () => {
    useAppDockStore.setState({ config: { ...appDockDefaults(), freePos: { x: 240, y: 120 } } });
    render(<AppDockPage />);
    const before = JSON.stringify(cfg());

    const top = screen.getByRole("radio", { name: "顶边" });
    const left = screen.getByRole("radio", { name: "左" });
    expect(top.getAttribute("aria-disabled")).toBe("true");
    expect(top.getAttribute("tabindex")).toBe("-1");
    fireEvent.click(top);
    fireEvent.click(left);
    expect(JSON.stringify(cfg())).toBe(before);
    /* 落盘侧同样不能变（曾出现界面对、存储被静默写的情况）。 */
    expect(localStorage.getItem(APPDOCK_STORAGE_KEY)).toBeNull();

    /* 偏移滑条：禁用后方向键也不提交（WakeSlider 的 disabled 早退）。 */
    const offset = screen.getByRole("slider", { name: "偏移" });
    expect(offset.getAttribute("tabindex")).toBe("-1");
    fireEvent.keyDown(offset, { key: "ArrowRight" });
    expect(JSON.stringify(cfg())).toBe(before);
  });

  it("FSet-01：居中时偏移滑条禁用，改回靠左后可再次拖动并落盘", () => {
    useAppDockStore.setState({ config: { ...appDockDefaults(), align: "center" } });
    render(<AppDockPage />);
    const offset = screen.getByRole("slider", { name: "偏移" });
    expect(offset.getAttribute("aria-disabled")).toBe("true");
    fireEvent.keyDown(offset, { key: "ArrowRight" });
    expect(cfg().offset).toBe(appDockDefaults().offset);

    fireEvent.click(screen.getByRole("radio", { name: "左" }));
    const enabled = screen.getByRole("slider", { name: "偏移" });
    expect(enabled.getAttribute("aria-disabled")).toBeNull();
    fireEvent.keyDown(enabled, { key: "ArrowRight" });
    expect(cfg().offset).toBeGreaterThan(appDockDefaults().offset);
  });

  it("FSet-01：无底板时材质分段禁用，不写盘", () => {
    useAppDockStore.setState({ config: { ...appDockDefaults(), showBackground: false } });
    render(<AppDockPage />);
    const liquid = screen.getByRole("radio", { name: "液态" });
    expect(liquid.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(liquid);
    expect(cfg().material).toBe(appDockDefaults().material);
    expect(localStorage.getItem(APPDOCK_STORAGE_KEY)).toBeNull();
  });
});
