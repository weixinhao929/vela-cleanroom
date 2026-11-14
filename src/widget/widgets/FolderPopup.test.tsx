/**
 * 文件夹预览小窗测试（jsdom）：
 *  - placeFolderPopup 纯函数：右展开优先 / 右缘放不下翻左 / 底部越界贴底钳制；
 *  - 目录条目渲染：目录排前、按名称序；点击子文件夹就地下钻（list_directory
 *    换路径重拉，标题换新目录名）；点击文件 invoke open_path；
 *  - 关闭路径：Esc 与外点都在 160ms 关闭动画后回调 onClose（世代守卫语义）；
 *  - 加载失败：显示错误态与「重试」按钮，重试重拉目录。
 */
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { FolderPopup, breadcrumbSegments, placeFolderPopup } from "./FolderPopup";
import { __resetAppIconsForTest } from "../../lib/app-icon";

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>()
}));
vi.mock("../../lib/tauri", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../lib/tauri")>();
  return {
    ...mod,
    isTauri: () => true,
    invoke: invokeMock,
    invokeWithTimeout: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args)
  };
});

const DOCS = [
  { name: "报告.docx", path: "C:/docs/报告.docx", is_dir: false, size: 10, modified: null },
  { name: "子文件夹", path: "C:/docs/子文件夹", is_dir: true, size: null, modified: null },
  { name: "阿图片.png", path: "C:/docs/阿图片.png", is_dir: false, size: 5, modified: null }
];

beforeEach(() => {
  invokeMock.mockReset();
  invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "list_directory")
      return { entries: (args?.path as string) === "C:/docs" ? DOCS : [], truncated: false };
    if (cmd === "get_app_icon") return null;
    return null;
  });
});

afterEach(() => {
  // 图标共享缓存是模块单例：用例间清空，防跨用例串扰。
  __resetAppIconsForTest();
});

const anchor = { x: 100, y: 100, w: 60, h: 80 };
const renderPopup = (onClose = vi.fn()) => {
  const utils = render(<FolderPopup path="C:/docs" anchor={anchor} onClose={onClose} />);
  return { ...utils, onClose };
};

describe("placeFolderPopup 纯函数", () => {
  it("右缘充足：向右展开、顶对齐锚点", () => {
    const p = placeFolderPopup(anchor, { w: 300, h: 200 }, { w: 1920, h: 1080 });
    expect(p).toEqual({ left: 168, top: 100, side: "right" });
  });

  it("右缘放不下：翻到锚点左侧，side=left", () => {
    const p = placeFolderPopup({ x: 1800, y: 100, w: 60, h: 80 }, { w: 300, h: 200 }, { w: 1920, h: 1080 });
    expect(p.side).toBe("left");
    expect(p.left).toBe(1800 - 300 - 8);
  });

  it("底部越界：贴底钳制不越出视口", () => {
    const p = placeFolderPopup({ x: 100, y: 1000, w: 60, h: 80 }, { w: 300, h: 400 }, { w: 1920, h: 1080 });
    expect(p.top).toBe(1080 - 400 - 10);
  });

  it("左侧也放不下（极小视口）：钳回左留白", () => {
    const p = placeFolderPopup({ x: 0, y: 0, w: 50, h: 50 }, { w: 400, h: 300 }, { w: 420, h: 400 });
    expect(p.left).toBe(10);
  });
});

describe("breadcrumbSegments 面包屑纯函数", () => {
  it("浅路径（≤keep 段）：全保留，末段标记 current", () => {
    const { items, truncated } = breadcrumbSegments("C:/docs/子文件夹", 3);
    expect(truncated).toBe(false);
    expect(items).toEqual([
      { name: "C:", path: "C:", current: false },
      { name: "docs", path: "C:/docs", current: false },
      { name: "子文件夹", path: "C:/docs/子文件夹", current: true }
    ]);
  });

  it("深路径：默认只保留最后 2 段并标记 truncated（W-080 与卡片态一致）", () => {
    const { items, truncated } = breadcrumbSegments("C:/a/b/c/docs");
    expect(truncated).toBe(true);
    expect(items.map((i) => i.name)).toEqual(["c", "docs"]);
    expect(items[0].path).toBe("C:/a/b/c");
    expect(items[1].current).toBe(true);
  });

  it("显式放宽 keep=3：保留最后 3 段", () => {
    const { items } = breadcrumbSegments("C:/a/b/c/docs", 3);
    expect(items.map((i) => i.name)).toEqual(["b", "c", "docs"]);
    expect(items[0].path).toBe("C:/a/b");
  });

  it("反斜杠路径同样切段", () => {
    const { items } = breadcrumbSegments("D:\\work\\子目录");
    expect(items.map((i) => i.name)).toEqual(["work", "子目录"]);
    expect(items[0].path).toBe("D:/work");
  });
});

describe("FolderPopup 组件", () => {
  it("渲染目录条目：目录在前，点击子文件夹就地下钻、标题跟随", async () => {
    renderPopup();
    await screen.findByRole("dialog");
    await waitFor(() => expect(screen.getByText("子文件夹")).toBeTruthy());
    // 目录排前：子文件夹先于两个文件。
    const names = Array.from(document.querySelectorAll(".folder-popup-name")).map((n) => n.textContent);
    expect(names[0]).toBe("子文件夹");

    fireEvent.click(screen.getByText("子文件夹"));
    await waitFor(() =>
      expect(
        invokeMock.mock.calls.some(
          ([c, a]) => c === "list_directory" && (a as { path: string }).path === "C:/docs/子文件夹"
        )
      ).toBe(true)
    );
    await waitFor(() => expect(screen.getByTitle("C:/docs/子文件夹")).toBeTruthy());
    expect(screen.getByTitle("C:/docs/子文件夹").textContent).toContain("子文件夹");
  });

  it("点击文件条目：invoke open_path 打开，不发生下钻", async () => {
    renderPopup();
    await waitFor(() => expect(screen.getByText("报告.docx")).toBeTruthy());
    fireEvent.click(screen.getByText("报告.docx"));
    await waitFor(() =>
      expect(
        invokeMock.mock.calls.some(
          ([c, a]) => c === "open_path" && (a as { path: string }).path === "C:/docs/报告.docx"
        )
      ).toBe(true)
    );
  });

  it("点击面包屑祖先段：就地下钻到该目录（B4）", async () => {
    render(<FolderPopup path="C:/docs/子文件夹" anchor={anchor} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByText("子文件夹")).toBeTruthy());
    // 面包屑：C: / docs / 子文件夹（当前段）——点「docs」回到 C:/docs。
    fireEvent.click(screen.getByRole("button", { name: "docs" }));
    await waitFor(() =>
      expect(
        invokeMock.mock.calls.some(([c, a]) => c === "list_directory" && (a as { path: string }).path === "C:/docs")
      ).toBe(true)
    );
  });

  it("Esc 关闭：160ms 关闭动画后回调 onClose", async () => {
    const { onClose } = renderPopup();
    await waitFor(() => expect(screen.getByText("报告.docx")).toBeTruthy());
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.querySelector(".folder-popup.is-closing")).toBeTruthy();
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1), { timeout: 1000 });
  });

  it("外点关闭：弹层外的 pointerdown 同样走关闭动画后回调", async () => {
    const { onClose } = renderPopup();
    await waitFor(() => expect(screen.getByText("报告.docx")).toBeTruthy());
    fireEvent.pointerDown(document.body);
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1), { timeout: 1000 });
  });

  it("目录读取失败：错误态 + 重试重拉", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "list_directory") throw new Error("denied");
      return null;
    });
    renderPopup();
    await screen.findByText("目录读取失败");
    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === "list_directory" ? { entries: DOCS, truncated: false } : null
    );
    // 头部还有一个同名的「重试」（刷新）按钮：错误态里的那个在网格之后。
    const retries = screen.getAllByRole("button", { name: "重试" });
    fireEvent.click(retries[retries.length - 1]);
    await waitFor(() => expect(screen.getByText("子文件夹")).toBeTruthy());
  });

  /* F3-07：换目录时先清空旧条目——加载期不得再渲染/可点上一目录的条目。 */
  it("下钻到新目录的加载期：上一目录的条目已清空", async () => {
    let release: (() => void) | null = null;
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      if (cmd !== "list_directory") return null;
      if ((args?.path as string) === "C:/docs") return { entries: DOCS, truncated: false };
      // 子目录永不返回：卡在加载态，正好看加载期渲染了什么。
      return new Promise((resolve) => {
        release = () => resolve({ entries: [], truncated: false });
      });
    });
    renderPopup();
    await waitFor(() => expect(screen.getByText("报告.docx")).toBeTruthy());

    fireEvent.click(screen.getByText("子文件夹"));
    await waitFor(() => expect(screen.queryByText("报告.docx")).toBeNull());
    // 点击旧条目也不会再打开上一目录的文件。
    expect(invokeMock.mock.calls.some(([c]) => c === "open_path")).toBe(false);
    expect(screen.getByText("加载中…")).toBeTruthy();
    // 收尾：让挂起的请求落地，避免卸载后的状态更新漏到下一个用例。
    await act(async () => release!());
  });

  /* F3-08：盘根上一级不能落成驱动器相对路径 "C:"（那是进程 CWD）。 */
  it("上一级：C:/docs → C:/（不是 C:）", async () => {
    renderPopup();
    await waitFor(() => expect(screen.getByText("报告.docx")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "上一级" }));
    await waitFor(() =>
      expect(
        invokeMock.mock.calls.some(([c, a]) => c === "list_directory" && (a as { path: string }).path === "C:/")
      ).toBe(true)
    );
    expect(
      invokeMock.mock.calls.some(([c, a]) => c === "list_directory" && (a as { path: string }).path === "C:")
    ).toBe(false);
  });

  /* F3-14：两层浮层同时开着时，一次 Esc 只关最上面那层。 */
  it("Esc 分层：更上层的浮层开着时，本层不响应 Esc", async () => {
    const { onClose } = renderPopup();
    await waitFor(() => expect(screen.getByText("报告.docx")).toBeTruthy());

    // 模拟后挂载的快捷方式文件夹弹层（同一 window capture 上另挂一个监听）。
    const upper = document.createElement("div");
    upper.className = "sfolder-popup";
    document.body.appendChild(upper);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.querySelector(".folder-popup.is-closing")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // 上层收起后，Esc 回到本层。
    upper.remove();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.querySelector(".folder-popup.is-closing")).toBeTruthy();
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1), { timeout: 1000 });
  });
});
