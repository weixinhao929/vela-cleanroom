/**
 * 文件浏览组件行为测试（jsdom，本轮 F 轮审查回归锚点）：
 *  - F-01：错误态经静默重拉（live-folder:change）成功后自动清除（此前卡错误态）；
 *  - F-03：右键菜单两段删除确认——首击 morph「再次点击确认删除」，再击执行；
 *  - F-04：剪切粘贴部分失败时剪贴板只保留失败子集（全成功清空）；
 *  - F-25：list_directory 截断标志渲染「仅显示前 2000 项」提示行；
 *  - FW1-03：批量删除里「已成功但不可撤销」（ticket=null）仍算成功；
 *  - FW1-04：单条删除不可撤销时的明确提示；
 *  - FW1-06：open_path / reveal_in_explorer 失败不再静默；
 *  - FW1-07：预览缓存淘汰后同步摘除 attempted，回滚浏览可重新拉取。
 *  - P2-29：窗口长度不变时（滚到底再滚回顶部）按可见性补拉被淘汰的头部预览。
 *  - ERR-1：create_entry 以 `{ message }` 拒绝时新建失败弹窗显示 Rust 文案。
 *
 * 注：useTauriEvent 用同步 mock 注册 handler——真实 hook 走动态 import，
 * 在 vitest 下同一模块的多路动态 import 存在「首次 mock / 后续真实模块」
 * 的加载竞态（真实模块在 jsdom 缺 __TAURI_INTERNALS__ 会抛 transformCallback），
 * 测试无法稳定捕获订阅，故直接 mock hook（订阅链路本身非本轮改动面）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

import { FileBrowserWidget, setFileClipboard, getFileClipboard } from "./FileBrowserWidget";
import { ContextMenuHost, closeContextMenu } from "../../components/ContextMenu";
import { ToastHost } from "../../components/ToastHost";
import { PromptDialogHost } from "../../components/PromptDialog";
import { __resetMirrorSyncStateForTests } from "../../lib/local-backup";

const ID = "w1";

/* Tauri 门面 mock（同 ShortcutsWidget.test 口径）。 */
const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>()
}));
vi.mock("../../lib/tauri", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../lib/tauri")>();
  return { ...mod, isTauri: () => true, invoke: invokeMock };
});
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: () => ({
    outerPosition: async () => ({ x: 0, y: 0 }),
    scaleFactor: async () => 1,
    onDragDropEvent: async () => () => {}
  })
}));
/* 事件 mock：emit 供 widget-config 的跨窗广播静默通过。 */
vi.mock("@tauri-apps/api/event", () => ({
  listen: async () => () => {},
  emit: async () => {}
}));
/* useTauriEvent 同步注册（hoisted：工厂在任何模块加载前可用）。 */
const { eventHandlers } = vi.hoisted(() => ({
  eventHandlers: {} as Record<string, (payload: unknown) => void>
}));
vi.mock("../../lib/use-tauri-event", () => ({
  useTauriEvent: (event: string, handler: (payload: unknown) => void) => {
    eventHandlers[event] = handler;
  }
}));
/* FW1-07：增量窗口 mock 成「一次给出全部条目」——jsdom 无布局，真实 hook 会随
   maybeFill 逐级扩容（40→80→…），每次扩容都触发一轮预览拉取，拉取轮次与
   PREVIEW_CACHE_CAP / PREVIEW_LIMIT 的边界关系不再可预测；固定窗口让「每轮
   恰好 48 条」成立，回归锚点才稳定。窗口逻辑本身不在本用例范围。 */
vi.mock("../../lib/use-incremental-list", () => ({
  useIncrementalList: <T,>(source: T[]) => ({
    items: source,
    scrollRef: () => {},
    hasMore: false,
    remaining: 0,
    loadMore: () => {}
  })
}));

const FILE_ROWS = [
  { name: "a.txt", path: "C:\\stub\\a.txt", is_dir: false, size: 10, modified: null },
  { name: "b.txt", path: "C:\\stub\\b.txt", is_dir: false, size: 20, modified: null }
];

const seed = (config: Record<string, unknown>) => {
  localStorage.setItem(`focus-desk.widget-config.${ID}.v1`, JSON.stringify(config));
};

const rows = () => Array.from(document.querySelectorAll<HTMLElement>(".widget-file-row"));

beforeEach(() => {
  localStorage.clear();
  invokeMock.mockReset();
  for (const k of Object.keys(eventHandlers)) delete eventHandlers[k];
  invokeMock.mockImplementation(async (cmd: string) => {
    if (cmd === "list_directory") return { entries: FILE_ROWS, truncated: false };
    if (cmd === "known_dirs") return {};
    return new Promise(() => {});
  });
});

afterEach(() => {
  // mockClear 而非 mockReset（同 ShortcutsWidget.test：reset 会摘掉挂起实现，
  // 滞后 effect 再调 invoke 会拿到 undefined → .then 抛错）。
  invokeMock.mockClear();
  __resetMirrorSyncStateForTests();
  closeContextMenu();
});

const renderWidget = () =>
  render(
    <>
      <FileBrowserWidget instanceId={ID} />
      <ContextMenuHost />
      <ToastHost />
    </>
  );

/** toast 栈里的文本（title + body 拼在 textContent 里）；取末 n 条便于在
 *  模块级 toast 队列跨用例残留的情况下只断言本用例新推的条目。 */
const toastTexts = () =>
  Array.from(document.querySelectorAll<HTMLElement>(".app-toast")).map((t) => t.textContent ?? "");
const lastToasts = (n: number) => toastTexts().slice(-n);

/** 批量删除走两段确认：进选择模式 → 勾选全部行 → 连点两次删除。 */
const batchDeleteAll = async () => {
  fireEvent.click(document.querySelector<HTMLElement>('button[aria-label="批量选择"]')!);
  for (const row of rows()) fireEvent.click(row);
  fireEvent.click(screen.getByText("删除所选"));
  fireEvent.click(await screen.findByText("再次点击确认删除"));
};

describe("F-01 静默重拉成功后清除旧错误", () => {
  it("错误 → live-folder:change 静默重拉成功 → 错误块消失、条目渲染", async () => {
    let fail = true;
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "list_directory") {
        if (fail) throw new Error("读取被拒");
        return { entries: FILE_ROWS, truncated: false };
      }
      if (cmd === "known_dirs") return {};
      return new Promise(() => {});
    });
    seed({ root: "C:\\stub" });
    renderWidget();
    await screen.findByText(/读取被拒/);
    expect(rows()).toHaveLength(0);
    fail = false;
    act(() => {
      eventHandlers["live-folder:change"]?.({ instanceId: ID, path: "C:\\stub" });
    });
    await waitFor(() => expect(rows()).toHaveLength(2));
    // F-01 修复点：静默成功也清 error（此前必须手动刷新）。
    expect(screen.queryByText(/读取被拒/)).toBeNull();
  });
});

describe("F-03 两段删除确认（morph + 再击执行）", () => {
  it("右键 →「删除到回收站」→ 菜单 morph →「再次点击确认删除」→ 执行 delete_with_undo", async () => {
    seed({ root: "C:\\stub" });
    renderWidget();
    await waitFor(() => expect(rows()).toHaveLength(2));
    fireEvent.contextMenu(rows()[0]);
    const first = await screen.findByText("删除到回收站");
    fireEvent.click(first);
    const second = await screen.findByText("再次点击确认删除");
    fireEvent.click(second);
    await waitFor(() => expect(invokeMock.mock.calls.some(([c]) => c === "delete_with_undo")).toBe(true));
  });

  it("首击不执行删除（仅进入确认态）", async () => {
    seed({ root: "C:\\stub" });
    renderWidget();
    await waitFor(() => expect(rows()).toHaveLength(2));
    fireEvent.contextMenu(rows()[0]);
    fireEvent.click(await screen.findByText("删除到回收站"));
    await screen.findByText("再次点击确认删除");
    expect(invokeMock.mock.calls.some(([c]) => c === "delete_with_undo")).toBe(false);
  });
});

describe("F-04 粘贴部分失败保留失败子集", () => {
  it("cut 剪贴板部分失败：剪贴板只留失败项；随后全成功则清空", async () => {
    seed({ root: "C:\\stub" });
    renderWidget();
    await waitFor(() => expect(rows()).toHaveLength(2));
    const container = document.querySelector<HTMLElement>(".widget-files-list")!;
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "list_directory") return { entries: FILE_ROWS, truncated: false };
      if (cmd === "known_dirs") return {};
      if (cmd === "transfer_into_dir")
        return [
          { source: "C:\\src\\a.exe", dest: "C:\\stub\\a.exe", error: null },
          { source: "C:\\src\\b.exe", dest: null, error: "被占用" }
        ];
      return new Promise(() => {});
    });
    setFileClipboard("cut", ["C:\\src\\a.exe", "C:\\src\\b.exe"]);
    act(() => {
      fireEvent.keyDown(container, { key: "v", ctrlKey: true });
    });
    await waitFor(() => expect(getFileClipboard().paths).toEqual(["C:\\src\\b.exe"]));

    // 全成功：剪贴板清空。
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "list_directory") return { entries: FILE_ROWS, truncated: false };
      if (cmd === "known_dirs") return {};
      if (cmd === "transfer_into_dir") return [{ source: "C:\\src\\c.exe", dest: "C:\\stub\\c.exe", error: null }];
      return new Promise(() => {});
    });
    setFileClipboard("copy", ["C:\\src\\c.exe"]);
    act(() => {
      fireEvent.keyDown(container, { key: "v", ctrlKey: true });
    });
    await waitFor(() => expect(getFileClipboard().paths).toEqual([]));
  });
});

describe("F-25 截断提示", () => {
  it("truncated=true 时渲染「仅显示前 2000 项」提示行", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "list_directory") return { entries: FILE_ROWS, truncated: true };
      if (cmd === "known_dirs") return {};
      return new Promise(() => {});
    });
    seed({ root: "C:\\stub" });
    renderWidget();
    expect(await screen.findByText(/仅显示前 2000 项/)).toBeTruthy();
  });
});

/* ---- FW1-03 / FW1-04：删除成功 ≠ 可撤销（Rust ticket=null 语义） ---- */
describe("FW1-03 批量删除：不可撤销的成功项也算成功", () => {
  it("整批都是大文件（ticket=null,error=null,cancelled=false）：报「删除完成 2」，不报删除失败", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "list_directory") return { entries: FILE_ROWS, truncated: false };
      if (cmd === "known_dirs") return {};
      if (cmd === "delete_batch_with_undo")
        return FILE_ROWS.map((r) => ({ path: r.path, ticket: null, error: null, cancelled: false }));
      return new Promise(() => {});
    });
    seed({ root: "C:\\stub" });
    renderWidget();
    await waitFor(() => expect(rows()).toHaveLength(2));
    await batchDeleteAll();
    await waitFor(() => expect(lastToasts(2)).toHaveLength(2));
    const [done, noUndo] = lastToasts(2);
    expect(done).toContain("删除完成");
    expect(done).toContain("2");
    // ticket=null 单独标注不可撤销（此前这类成功项整批被丢弃）。
    expect(noUndo).toContain("已删除到回收站（文件过大，无法撤销）");
    expect(noUndo).toContain("2");
    expect(toastTexts().some((t) => t.includes("没有文件被删除"))).toBe(false);
  });

  it("混合结果：成功计数含不可撤销项（2），失败单列（1）", async () => {
    const rows3 = [...FILE_ROWS, { name: "c.txt", path: "C:\\stub\\c.txt", is_dir: false, size: 30, modified: null }];
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "list_directory") return { entries: rows3, truncated: false };
      if (cmd === "known_dirs") return {};
      if (cmd === "delete_batch_with_undo")
        return [
          { path: "C:\\stub\\a.txt", ticket: "t-1", error: null, cancelled: false },
          { path: "C:\\stub\\b.txt", ticket: null, error: null, cancelled: false },
          { path: "C:\\stub\\c.txt", ticket: null, error: "被占用", cancelled: false }
        ];
      return new Promise(() => {});
    });
    seed({ root: "C:\\stub" });
    renderWidget();
    await waitFor(() => expect(rows()).toHaveLength(3));
    await batchDeleteAll();
    await waitFor(() => expect(lastToasts(3)).toHaveLength(3));
    const [done, noUndo, failed] = lastToasts(3);
    expect(done).toContain("删除完成");
    expect(done).toContain("2"); // a（可撤销）+ b（不可撤销）都算成功
    expect(noUndo).toContain("已删除到回收站（文件过大，无法撤销）");
    expect(noUndo).toContain("1");
    expect(failed).toContain("删除失败");
    expect(failed).toContain("1");
  });
});

describe("FW1-04 单条删除不可撤销时的提示", () => {
  it("delete_with_undo 返回 undoable=false：提示「已删除到回收站（文件过大，无法撤销）」且无撤销按钮", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "list_directory") return { entries: FILE_ROWS, truncated: false };
      if (cmd === "known_dirs") return {};
      if (cmd === "delete_with_undo") return { ticket: null, undoable: false };
      return new Promise(() => {});
    });
    seed({ root: "C:\\stub" });
    renderWidget();
    await waitFor(() => expect(rows()).toHaveLength(2));
    fireEvent.contextMenu(rows()[0]);
    fireEvent.click(await screen.findByText("删除到回收站"));
    fireEvent.click(await screen.findByText("再次点击确认删除"));
    await waitFor(() => expect(lastToasts(1)[0]).toContain("已删除到回收站（文件过大，无法撤销）"));
    const toast = Array.from(document.querySelectorAll<HTMLElement>(".app-toast")).at(-1)!;
    expect(toast.textContent).toContain("a.txt");
    expect(toast.querySelector(".app-toast-action")).toBeNull();
  });
});

describe("FW1-06 打开 / 显示失败不再静默", () => {
  it("open_path 失败（无关联程序 / 文件已删）→ toast「打开失败」", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "list_directory") return { entries: FILE_ROWS, truncated: false };
      if (cmd === "known_dirs") return {};
      if (cmd === "open_path") throw new Error("no associated program");
      return new Promise(() => {});
    });
    seed({ root: "C:\\stub" });
    renderWidget();
    await waitFor(() => expect(rows()).toHaveLength(2));
    fireEvent.click(rows()[0]);
    await waitFor(() => expect(lastToasts(1)[0]).toContain("打开失败"));
    expect(lastToasts(1)[0]).toContain("a.txt");
  });

  it("reveal_in_explorer 失败 → toast「在资源管理器中显示失败」", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "list_directory") return { entries: FILE_ROWS, truncated: false };
      if (cmd === "known_dirs") return {};
      if (cmd === "reveal_in_explorer") throw new Error("explorer unavailable");
      return new Promise(() => {});
    });
    seed({ root: "C:\\stub" });
    renderWidget();
    await waitFor(() => expect(rows()).toHaveLength(2));
    fireEvent.contextMenu(rows()[0]);
    fireEvent.click(await screen.findByText("在资源管理器中显示"));
    await waitFor(() => expect(lastToasts(1)[0]).toContain("在资源管理器中显示失败"));
    expect(lastToasts(1)[0]).toContain("a.txt");
  });
});

describe("FW1-07 预览缓存淘汰与 attempted 同步", () => {
  const IMG_ROWS = Array.from({ length: 150 }, (_, i) => ({
    name: `img${String(i).padStart(3, "0")}.png`,
    path: `C:\\stub\\img${String(i).padStart(3, "0")}.png`,
    is_dir: false,
    size: 10,
    modified: null
  }));

  it("缓存超 96 被淘汰后，下一轮仍会重新拉取被淘汰的缩略图（不再永久缺失）", async () => {
    const previewCalls = () => invokeMock.mock.calls.filter(([c]) => c === "read_image_data_url");
    const callsFor = (p: string) => previewCalls().filter(([, a]) => (a as { path: string }).path === p).length;
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "list_directory") return { entries: IMG_ROWS, truncated: false };
      if (cmd === "known_dirs") return {};
      if (cmd === "read_image_data_url") return "data:image/png;base64,AA==";
      return new Promise(() => {});
    });
    seed({ root: "C:\\stub", viewMode: "preview" });
    renderWidget();
    const first = IMG_ROWS[0].path;
    // 每轮最多拉 PREVIEW_LIMIT=48 条；窗口固定后轮次与条数一一对应。
    await waitFor(() => expect(previewCalls()).toHaveLength(48));
    const refreshBtn = document.querySelector<HTMLElement>('button[aria-label="刷新"]')!;
    fireEvent.click(refreshBtn);
    await waitFor(() => expect(previewCalls()).toHaveLength(96));
    // 第三轮把缓存顶到 144 > PREVIEW_CACHE_CAP(96)：最旧 48 条被淘汰。
    fireEvent.click(refreshBtn);
    await waitFor(() => expect(previewCalls()).toHaveLength(144));
    expect(callsFor(first)).toBe(1);
    // 淘汰项已从 attemptedRef 摘除 → 第四轮重新进入拉取目标（修复前永远为 1）。
    fireEvent.click(refreshBtn);
    await waitFor(() => expect(callsFor(first)).toBe(2));
  });
});

describe("P2-29 滚回顶部补拉被 LRU 淘汰的缩略图", () => {
  const IMG_ROWS = Array.from({ length: 150 }, (_, i) => ({
    name: `pic${String(i).padStart(3, "0")}.png`,
    path: `C:\\pic\\pic${String(i).padStart(3, "0")}.png`,
    is_dir: false,
    size: 10,
    modified: null
  }));

  it("滚到底再滚回顶部：窗口长度不变也会按可见性补拉头部缩略图", async () => {
    const previewCalls = () => invokeMock.mock.calls.filter(([c]) => c === "read_image_data_url");
    const callsFor = (p: string) => previewCalls().filter(([, a]) => (a as { path: string }).path === p).length;
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "list_directory") return { entries: IMG_ROWS, truncated: false };
      if (cmd === "known_dirs") return {};
      if (cmd === "read_image_data_url") return "data:image/png;base64,AA==";
      return new Promise(() => {});
    });
    seed({ root: "C:\\pic", viewMode: "preview" });
    renderWidget();
    const first = IMG_ROWS[0].path;
    const refreshBtn = document.querySelector<HTMLElement>('button[aria-label="刷新"]')!;
    await waitFor(() => expect(previewCalls()).toHaveLength(48));
    fireEvent.click(refreshBtn);
    await waitFor(() => expect(previewCalls()).toHaveLength(96));
    // 第三轮顶到 144 > PREVIEW_CACHE_CAP(96)：头部 48 条被 LRU 淘汰。
    fireEvent.click(refreshBtn);
    await waitFor(() => expect(previewCalls()).toHaveLength(144));
    const headTile = Array.from(document.querySelectorAll<HTMLElement>(".fb-tile")).find(
      (t) => t.dataset.fbPath === first
    )!;
    expect(headTile).toBeTruthy();
    expect(headTile.querySelector("img")).toBeNull();

    /* 滚回顶部：窗口（150 条）长度与尾项都没变，previewKey 不再变化——修复前
       这里没有任何重拉通道，头部磁贴永久停在通用图标。jsdom 无布局，所有磁贴
       都落在视口判定内（offsetTop/offsetHeight/clientHeight 均为 0）。 */
    fireEvent.scroll(document.querySelector<HTMLElement>(".widget-files-grid")!);
    await waitFor(() => expect(callsFor(first)).toBe(2));
    await waitFor(() => expect(headTile.querySelector("img")).not.toBeNull());
  });
});

/* ---- ERR-1：create_entry 的 db 形状拒绝（`{ message }`）不得渲染成 [object Object] ---- */
describe("ERR-1 新建失败弹窗显示命令错误文案", () => {
  const renderWithDialogs = () =>
    render(
      <>
        <FileBrowserWidget instanceId={ID} />
        <PromptDialogHost />
        <ContextMenuHost />
        <ToastHost />
      </>
    );

  it("create_entry 拒绝 { message: '磁盘只读' }：提示含「磁盘只读」，不含 [object Object]", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "list_directory") return { entries: FILE_ROWS, truncated: false };
      if (cmd === "known_dirs") return {};
      if (cmd === "create_entry") throw { message: "磁盘只读" };
      return new Promise(() => {});
    });
    seed({ root: "C:\\stub" });
    renderWithDialogs();
    await waitFor(() => expect(rows()).toHaveLength(2));

    // 真实新建路径：工具栏「新建文本文件」→ 输入框（默认名）→ 确定。
    fireEvent.click(document.querySelector<HTMLElement>('button[aria-label="新建文本文件"]')!);
    const prompt = await screen.findByRole("dialog", { name: "新建文本文件" });
    fireEvent.click(within(prompt).getByRole("button", { name: "确定" }));

    const alert = await screen.findByRole("alertdialog", { name: "创建失败" });
    const message = alert.querySelector(".fd-prompt-message")?.textContent ?? "";
    expect(message).toContain("磁盘只读");
    expect(message).not.toContain("[object Object]");
    expect(invokeMock.mock.calls.some(([c]) => c === "create_entry")).toBe(true);
  });

  it("前端 Error 拒绝时仍显示其 message（既有兜底不变）", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "list_directory") return { entries: FILE_ROWS, truncated: false };
      if (cmd === "known_dirs") return {};
      if (cmd === "create_entry") throw new Error("目标已存在");
      return new Promise(() => {});
    });
    seed({ root: "C:\\stub" });
    renderWithDialogs();
    await waitFor(() => expect(rows()).toHaveLength(2));

    fireEvent.click(document.querySelector<HTMLElement>('button[aria-label="新建文本文件"]')!);
    const prompt = await screen.findByRole("dialog", { name: "新建文本文件" });
    fireEvent.click(within(prompt).getByRole("button", { name: "确定" }));

    const alert = await screen.findByRole("alertdialog", { name: "创建失败" });
    expect(alert.querySelector(".fd-prompt-message")?.textContent).toContain("目标已存在");
  });
});
