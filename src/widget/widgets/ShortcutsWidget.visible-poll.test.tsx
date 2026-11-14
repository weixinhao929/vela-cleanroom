/**
 * LIFE-1：快捷方式小组件的两处 60s 周期轮询接入 `useVisibleInterval` 可见性门控。
 *
 * 观察面只有 IPC 边界（`lib/tauri` 的 `invoke`）：按命令与 payload 数调用次数，
 * 不读组件内部 ref / state。
 *
 *  - 回收站角标：`isTauri() && builtinShortcuts 含 recycle` 时挂载即查一次，
 *    之后每 60s 一次；隐藏 / 遮挡停表，恢复可见立即补一拍再继续。
 *  - 缺失目标复检：挂载立即跑一轮，每轮现读权威配置（分片 500 调用不变）；
 *    同样受可见性门控。
 *  - 卸载后不再有轮询调用（定时器已清）。
 *
 * 隐藏态用可控的 `document.hidden` getter + `visibilitychange` 模拟；遮挡用
 * `lib/use-covered` 的部分 mock（保留真实导出，只覆盖门与订阅），与
 * `use-visible-interval.test.tsx` 同款。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";

import { ShortcutsWidget } from "./ShortcutsWidget";
import { __resetMirrorSyncStateForTests } from "../../lib/local-backup";
import { __resetAppIconsForTest } from "../../lib/app-icon";
import { __resetShortcutsUndoForTest } from "../shortcuts-undo";
import type { CustomShortcut } from "../shortcuts-shared";

/* ---- 外部系统边界 mock：Tauri 门面 / 遮挡门 / Tauri 事件与拖放 API ---- */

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

/** 可控遮挡态：flip() 同步通知已订阅者（useVisibleInterval 的订阅）。 */
const covered = vi.hoisted(() => {
  const listeners = new Set<(occluded: boolean) => void>();
  const state = { occluded: false };
  return {
    state,
    flip(occluded: boolean) {
      state.occluded = occluded;
      for (const fn of [...listeners]) fn(occluded);
    },
    subscribe(fn: (occluded: boolean) => void) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    }
  };
});
vi.mock("../../lib/use-covered", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../lib/use-covered")>();
  return {
    ...mod,
    coveredTickGate: () => covered.state.occluded,
    subscribeCoveredChange: (fn: (occluded: boolean) => void) => covered.subscribe(fn)
  };
});

/** Tauri 事件总线：桩掉动态 import 的 listen/emit（jsdom 下无真实 IPC）。 */
vi.mock("@tauri-apps/api/event", () => ({
  listen: async () => () => {},
  emit: async () => {}
}));
/* useOsFileDrop 在 isTauri 下会取窗口几何并订阅拖放：给不拒绝的桩。 */
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: () => ({
    outerPosition: async () => ({ x: 0, y: 0 }),
    scaleFactor: async () => 1,
    onDragDropEvent: async () => () => {}
  })
}));

const ID = "w-sc-poll";
const POLL_MS = 60000;

/** 落配置：columns/layoutCols 固定为 2，避免列数回流 effect 在用例里写盘。 */
const seed = (config: Record<string, unknown>) => {
  localStorage.setItem(`focus-desk.widget-config.${ID}.v1`, JSON.stringify({ columns: 2, layoutCols: 2, ...config }));
};

const oneItem: CustomShortcut[] = [{ id: "a", label: "甲工具", path: "C:/a.exe", kind: "file" }];

/** 回收站角标轮询次数（只数该命令本身）。 */
const binCalls = () => invokeMock.mock.calls.filter(([cmd]) => cmd === "recycle_bin_count").length;

/** 存在性复检的 payload 列表（删除路径的 check_paths_exist 也走本命令，
    按 payload 与轮询条目对齐，避免把别的调用算进轮询）。 */
const existPayloads = () =>
  invokeMock.mock.calls
    .filter(([cmd]) => cmd === "check_paths_exist")
    .map(([, args]) => ((args as { paths?: unknown } | undefined)?.paths ?? []) as string[]);

const existCalls = () => existPayloads().length;

/** 刷新微任务（invoke 的 then 链 → setState / 写盘）。 */
const flush = async () => {
  await act(async () => {});
};

/** 推进假定时器并顺带冲掉由此产生的 promise 链。 */
const advance = async (ms: number) => {
  await act(async () => {
    vi.advanceTimersByTime(ms);
  });
  await flush();
};

let hidden = false;
const setHidden = (v: boolean) => {
  hidden = v;
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
};

beforeEach(() => {
  hidden = false;
  covered.state.occluded = false;
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  vi.useFakeTimers();
  invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
    if (cmd === "recycle_bin_count") return 3;
    if (cmd === "check_paths_exist") return ((args?.paths as string[] | undefined) ?? []).map(() => true);
    // 其它命令（图标提取 / watcher 注册 / classify…）挂起不回包：不产生
    // 测试外 setState，也不触发重试。
    return new Promise(() => {});
  });
});

afterEach(() => {
  // 先卸载（假计时器仍生效，卸载清理的 clearInterval 用的是同一套 id），
  // 再恢复真计时器，避免假 id 误清 jsdom 的真实定时器。
  cleanup();
  vi.useRealTimers();
  delete (document as unknown as Record<string, unknown>).hidden;
  invokeMock.mockClear();
  __resetMirrorSyncStateForTests();
  __resetAppIconsForTest();
  __resetShortcutsUndoForTest();
});

describe("ShortcutsWidget 回收站角标可见性门控", () => {
  it("挂载立即查一次、之后每 60s 一次（角标显示条目数）", async () => {
    seed({ builtinShortcuts: ["recycle"] });
    render(<ShortcutsWidget instanceId={ID} />);
    await flush();
    expect(binCalls()).toBe(1);
    expect(document.querySelector(".widget-shortcut-badge")?.textContent).toBe("3");

    await advance(POLL_MS);
    expect(binCalls()).toBe(2);
    await advance(POLL_MS);
    expect(binCalls()).toBe(3);
  });

  it("document.hidden 时停表，恢复可见立即补一拍并继续", async () => {
    seed({ builtinShortcuts: ["recycle"] });
    render(<ShortcutsWidget instanceId={ID} />);
    await flush();
    expect(binCalls()).toBe(1);

    setHidden(true);
    await advance(POLL_MS * 3);
    expect(binCalls()).toBe(1); // 隐藏 3 分钟内一次都不该查

    setHidden(false);
    await flush();
    expect(binCalls()).toBe(2); // 恢复可见立即补一拍，不等下个周期

    await advance(POLL_MS);
    expect(binCalls()).toBe(3);
  });

  it("遮挡（coveredTickGate）时停表，解除遮挡立即补一拍并继续", async () => {
    seed({ builtinShortcuts: ["recycle"] });
    render(<ShortcutsWidget instanceId={ID} />);
    await flush();
    expect(binCalls()).toBe(1);

    act(() => covered.flip(true));
    await advance(POLL_MS * 3);
    expect(binCalls()).toBe(1);

    act(() => covered.flip(false));
    await flush();
    expect(binCalls()).toBe(2);

    await advance(POLL_MS);
    expect(binCalls()).toBe(3);
  });

  it("挂载时已隐藏：不立即轮询，恢复可见才补第一拍", async () => {
    hidden = true;
    seed({ builtinShortcuts: ["recycle"] });
    render(<ShortcutsWidget instanceId={ID} />);
    await flush();
    expect(binCalls()).toBe(0);

    await advance(POLL_MS * 2);
    expect(binCalls()).toBe(0);

    setHidden(false);
    await flush();
    expect(binCalls()).toBe(1);
  });

  it("未勾选回收站磁贴时不轮询（勾选才有角标话题）", async () => {
    seed({ customShortcuts: oneItem, positions: { a: { x: 0, y: 0 } } });
    render(<ShortcutsWidget instanceId={ID} />);
    await flush();
    await advance(POLL_MS * 3);
    expect(binCalls()).toBe(0);
  });
});

describe("ShortcutsWidget 缺失目标复检可见性门控", () => {
  it("挂载立即跑一轮，之后每 60s 一轮", async () => {
    seed({ customShortcuts: oneItem, positions: { a: { x: 0, y: 0 } } });
    render(<ShortcutsWidget instanceId={ID} />);
    await flush();
    expect(existPayloads()).toEqual([["C:/a.exe"]]);

    await advance(POLL_MS);
    expect(existCalls()).toBe(2);
  });

  it("document.hidden 时停表，恢复可见立即补一拍", async () => {
    seed({ customShortcuts: oneItem, positions: { a: { x: 0, y: 0 } } });
    render(<ShortcutsWidget instanceId={ID} />);
    await flush();
    expect(existCalls()).toBe(1);

    setHidden(true);
    await advance(POLL_MS * 3);
    expect(existCalls()).toBe(1);

    setHidden(false);
    await flush();
    expect(existCalls()).toBe(2);

    await advance(POLL_MS);
    expect(existCalls()).toBe(3);
  });

  it("每轮现读权威配置：挂载后新增的条目在下一轮即纳入探测", async () => {
    seed({ customShortcuts: oneItem, positions: { a: { x: 0, y: 0 } } });
    render(<ShortcutsWidget instanceId={ID} />);
    await flush();
    expect(existPayloads()).toEqual([["C:/a.exe"]]);

    // 另一处（watch / 拖入 / 撤销）写盘新增一条：轮询不得读渲染期旧闭包。
    seed({
      customShortcuts: [...oneItem, { id: "b", label: "乙工具", path: "C:/b.exe", kind: "file" }],
      positions: { a: { x: 0, y: 0 }, b: { x: 1, y: 0 } }
    });
    await advance(POLL_MS);
    expect(existPayloads()[1]).toEqual(["C:/a.exe", "C:/b.exe"]);
  });

  it("卸载后不再有新的轮询调用", async () => {
    seed({ builtinShortcuts: ["recycle"], customShortcuts: oneItem, positions: { a: { x: 0, y: 0 } } });
    const view = render(<ShortcutsWidget instanceId={ID} />);
    await flush();
    expect(binCalls()).toBe(1);
    expect(existCalls()).toBe(1);

    view.unmount();
    await advance(POLL_MS * 3);
    expect(binCalls()).toBe(1);
    expect(existCalls()).toBe(1);
  });
});
