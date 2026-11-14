/**
 * 启动台视图测试：搜索过滤、键盘启动、Esc 收起、透明度落盘、图标回退、
 * 读屏语义（FF-11）与启动失败反馈（FF-13）。
 *
 * `loadAppIndex` 被替换成同步回放（真实实现带 6 小时模块级缓存，跨用例会串味）；
 * `searchApps` / `launchApp` 保持真实实现——本组用例要守的正是「面板显示什么」
 * 与「Enter 启动谁」之间的对应关系。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const { invokeMock, appList, listenMock, toastMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  appList: { current: [] as { name: string; path: string }[] },
  listenMock: vi.fn(async () => () => {}),
  toastMock: vi.fn()
}));

vi.mock("@tauri-apps/api/event", () => ({ listen: listenMock }));

/* FF-13：精简入口挂的是真 Host（launcher-main），视图侧只关心「是否提示」。 */
vi.mock("../../components/ToastHost", () => ({ pushAppToast: toastMock }));

vi.mock("../../lib/tauri", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../lib/tauri")>();
  return {
    ...mod,
    isTauri: () => true,
    invoke: invokeMock,
    /* 图标提取走的是带超时的包装器：它内部引用模块内原始 invoke，mock 替不掉，
       所以单独改道到同一个桩。 */
    invokeWithTimeout: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args)
  };
});

vi.mock("../../lib/spotlight", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../lib/spotlight")>();
  return {
    ...mod,
    loadAppIndex: (cb: (apps: { name: string; path: string }[]) => void) => cb(appList.current)
  };
});

import { LauncherView } from "./LauncherView";
import { LAUNCHER_STORAGE_KEY } from "./launcher-model";

const APPS = [
  { name: "微信", path: "C:\\Apps\\WeChat.exe" },
  { name: "Chrome", path: "C:\\Apps\\chrome.exe" }
];

beforeEach(() => {
  cleanup();
  invokeMock.mockReset();
  invokeMock.mockImplementation(async (cmd: string) => {
    if (cmd === "appdock_icon" || cmd === "get_app_icon") return null;
    return null;
  });
  toastMock.mockReset();
  localStorage.clear();
  appList.current = [...APPS];
  /* jsdom 没有 scrollIntoView；键盘选中项会把条目滚进视口（FF-11 用例会触发）。 */
  Element.prototype.scrollIntoView = vi.fn();
});

describe("LauncherView", () => {
  it("打开后列出全部应用，并显示总数", async () => {
    render(<LauncherView />);
    expect(await screen.findByRole("option", { name: "微信" })).toBeTruthy();
    expect(screen.getByRole("option", { name: "Chrome" })).toBeTruthy();
    expect(screen.getByText("共 2 个应用")).toBeTruthy();
  });

  it("输入拼音首字母即可过滤，无命中时给出空态", async () => {
    render(<LauncherView />);
    await screen.findByRole("option", { name: "微信" });
    const input = screen.getByRole("combobox", { name: "搜索应用" });

    fireEvent.change(input, { target: { value: "wx" } });
    await waitFor(() => expect(screen.queryByRole("option", { name: "Chrome" })).toBeNull());
    expect(screen.getByRole("option", { name: "微信" })).toBeTruthy();

    fireEvent.change(input, { target: { value: "zzz-nope" } });
    expect(await screen.findByText("没有找到与「zzz-nope」匹配的应用")).toBeTruthy();
  });

  it("Enter 启动选中项，随后收起启动台", async () => {
    render(<LauncherView />);
    await screen.findByRole("option", { name: "微信" });
    const input = screen.getByRole("combobox", { name: "搜索应用" });

    fireEvent.change(input, { target: { value: "chrome" } });
    await waitFor(() => expect(screen.queryByRole("option", { name: "微信" })).toBeNull());
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("launch_app", { path: "C:\\Apps\\chrome.exe", args: null })
    );
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("hide_launcher"), { timeout: 1200 });
  });

  /* FF-02：快速「打字 + 回车」是启动台主路径。不等待列表刷新就按 Enter，
     启动的必须是**当前查询**命中的应用（旧实现会拿上一轮 flat 的 flat[0]）。 */
  it("输入后立刻回车：启动当前查询命中的项，而不是上一轮列表第一项", async () => {
    render(<LauncherView />);
    await screen.findByRole("option", { name: "微信" });
    const input = screen.getByRole("combobox", { name: "搜索应用" });

    fireEvent.change(input, { target: { value: "chrome" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("launch_app", { path: "C:\\Apps\\chrome.exe", args: null })
    );
    expect(invokeMock).not.toHaveBeenCalledWith("launch_app", { path: "C:\\Apps\\WeChat.exe", args: null });
  });

  /* FF-11：方向键只改视觉高亮时，读屏要能从 combobox 的 aria-activedescendant
     找到选中项，并读到 aria-selected。 */
  it("键盘选中态对读屏可见（combobox + listbox + option）", async () => {
    render(<LauncherView />);
    await screen.findByRole("option", { name: "微信" });
    /* 分区按字母排序：Chrome(C) 在 微信(W) 之前。 */
    const [first, second] = screen.getAllByRole("option");

    const input = screen.getByRole("combobox", { name: "搜索应用" });
    expect(input.getAttribute("aria-expanded")).toBe("true");
    expect(input.getAttribute("aria-autocomplete")).toBe("list");
    expect(input.getAttribute("aria-activedescendant")).toBeNull(); // 尚未选中

    /* 网格是 listbox，且被 combobox 的 aria-controls 引用。 */
    const listboxId = input.getAttribute("aria-controls")?.split(" ")[0] ?? "";
    const listbox = document.getElementById(listboxId);
    expect(listbox?.getAttribute("role")).toBe("listbox");

    fireEvent.keyDown(input, { key: "ArrowDown" });
    await waitFor(() => expect(input.getAttribute("aria-activedescendant")).toBe(first.id));
    expect(first.id).toBe("launcher-opt-0");
    expect(first.getAttribute("role")).toBe("option");
    expect(first.getAttribute("aria-selected")).toBe("true");

    fireEvent.keyDown(input, { key: "ArrowDown" });
    await waitFor(() => expect(input.getAttribute("aria-activedescendant")).toBe(second.id));
    expect(first.getAttribute("aria-selected")).toBe("false");
    expect(second.getAttribute("aria-selected")).toBe("true");
  });

  it("Esc 收起面板（窗口级监听）", async () => {
    render(<LauncherView />);
    await screen.findByRole("option", { name: "微信" });
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("hide_launcher"), { timeout: 1200 });
  });

  it("拖动透明度滑条后落盘（防抖 200ms）", async () => {
    render(<LauncherView />);
    await screen.findByRole("option", { name: "微信" });
    const slider = screen.getByRole("slider", { name: "面板透明度" });
    fireEvent.change(slider, { target: { value: "60" } });
    await waitFor(() => expect(localStorage.getItem(LAUNCHER_STORAGE_KEY)).toContain("60"), {
      timeout: 1200
    });
  });

  it("图标提取失败时回退字母磁贴（而不是空白）", async () => {
    render(<LauncherView />);
    const tile = await screen.findByRole("option", { name: "微信" });
    await waitFor(() => expect(tile.querySelector(".launcher-tile-fallback.is-fallback")).toBeTruthy());
    expect(tile.textContent).toContain("微");
  });

  /* F8-04：双击磁贴 / 退场动画期再按 Enter 不能发两次 launch_app——
     目标应用没有单实例保护时就是两个窗口。 */
  it("双击磁贴只启动一次（启动在途去重）", async () => {
    render(<LauncherView />);
    const tile = await screen.findByRole("option", { name: "微信" });

    fireEvent.click(tile);
    fireEvent.click(tile);
    fireEvent.click(tile);

    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("hide_launcher"), { timeout: 1200 });
    const launches = invokeMock.mock.calls.filter((c) => c[0] === "launch_app");
    expect(launches).toHaveLength(1);
  });

  it("启动失败后放开在途闸：可以立刻改选另一项", async () => {
    let fail = true;
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "launch_app" && fail) {
        fail = false;
        throw new Error("系统找不到指定的文件");
      }
      return null;
    });
    render(<LauncherView />);
    const wechat = await screen.findByRole("option", { name: "微信" });
    const chrome = screen.getByRole("option", { name: "Chrome" });

    fireEvent.click(wechat);
    await waitFor(() => expect(toastMock).toHaveBeenCalled());
    fireEvent.click(chrome);

    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("launch_app", { path: "C:\\Apps\\chrome.exe", args: null })
    );
  });

  /* FF-13：IPC 失败（应用被卸载 / 权限不足）时不能静默收起——面板留着、给出
     错误提示，用户能立刻改选另一项。 */
  it("启动失败：保留面板并提示，不静默收起", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "launch_app") throw new Error("系统找不到指定的文件");
      return null;
    });
    render(<LauncherView />);
    const tile = await screen.findByRole("option", { name: "微信" });

    fireEvent.click(tile);

    await waitFor(() => expect(toastMock).toHaveBeenCalled());
    expect(toastMock.mock.calls[0][0]).toBe("启动失败");
    expect(String(toastMock.mock.calls[0][1])).toContain("微信");
    expect(String(toastMock.mock.calls[0][1])).toContain("系统找不到指定的文件");
    expect(toastMock.mock.calls[0][2]).toBe("error");

    /* 关闭动画时长（fxFast + 20ms）之后也不该收起。 */
    await new Promise((r) => setTimeout(r, 400));
    expect(invokeMock).not.toHaveBeenCalledWith("hide_launcher");
    expect(screen.getByRole("option", { name: "微信" })).toBeTruthy();
  });
});
