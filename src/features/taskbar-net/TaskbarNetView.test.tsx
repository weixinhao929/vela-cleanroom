/**
 * 任务栏网速条视图（审计修复回归）：
 * - P1-5：内容宽度实测上报（set_taskbar_net_width，宽度变化才发 IPC）；
 * - FF-08：宽度在 `max-content` 的内层上量（不再用 `inset:0` 根元素的
 *   scrollWidth → 宽度棘轮），且只在可见文本/箭头变化时重量；
 * - P2-12：订阅走 netOnly 档（不把全系统遥测钉在 1Hz）；
 * - P2-13：广播停帧超 2.5s 视为陈旧，回落 "—" 而不是冻结旧数字；
 * - P0-2：hudGiveWay 悬停退役——点击穿透后 pointer 事件不再到达，无避让类。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";

type Frame = { networks: { rx: number; tx: number }[] } | null;
let frame: Frame = null;
let capturedIntervalSec = 0;
let capturedNetOnly: boolean | undefined;
/** 实测内层宽度（jsdom 无布局，用桩值模拟「内容有多宽」）。 */
let contentWidth = 187;
const invokeMock = vi.fn(async (_cmd: string, _args?: unknown): Promise<unknown> => null);

vi.mock("../../lib/system-stats", () => ({
  useSystemBroadcast: (intervalSec: number, opts?: { netOnly?: boolean }) => {
    capturedIntervalSec = intervalSec;
    capturedNetOnly = opts?.netOnly;
    return frame;
  },
  useNetRate: () => ({ fmt: (bps: number) => `${Math.round(bps / 1024)}K`, swap: false }),
  selectNetworkRows: (networks: { rx: number; tx: number }[]) =>
    networks.length ? [{ rx: networks[0].rx, tx: networks[0].tx }] : []
}));

vi.mock("../../lib/tauri", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../lib/tauri")>();
  return { ...mod, isTauri: () => true, invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args) };
});

import { TaskbarNetView, measureContentWidth, shouldReportWidth } from "./TaskbarNetView";

const widthCalls = () =>
  invokeMock.mock.calls
    .filter(([cmd]) => cmd === "set_taskbar_net_width")
    .map(([, args]) => (args as { width: number }).width);

describe("TaskbarNetView · 审计修复回归", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    frame = null;
    contentWidth = 187;
    capturedNetOnly = undefined;
    invokeMock.mockReset();
    /* jsdom 无布局：只给宽度实测层（.taskbar-net-content）非零 offsetWidth，
       其余元素保持 0——顺带证明测量对象确实是内层而非 `inset:0` 根元素。 */
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
      configurable: true,
      get(this: HTMLElement) {
        return this.classList.contains("taskbar-net-content") ? contentWidth : 0;
      }
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("P2-12/P1-5：1s + netOnly 订阅；首帧后按实测宽度上报一次", () => {
    const view = render(<TaskbarNetView />);
    expect(capturedIntervalSec).toBe(1);
    expect(capturedNetOnly).toBe(true);

    frame = { networks: [{ rx: 2048, tx: 4096 }] };
    act(() => {
      view.rerender(<TaskbarNetView />);
    });
    /* P3-21（第三轮审查修复）：容器不再挂 role="status"、数字区 aria-hidden
       （1Hz live region 会轰炸读屏）——查询改走容器类名而非语义角色。 */
    const root = view.container.querySelector(".taskbar-net") as HTMLElement;
    expect(root).toHaveTextContent("2K");
    expect(root).toHaveTextContent("4K");
    expect(widthCalls()).toEqual([187]);
  });

  it("FF-08：内容变窄后上报更窄的宽度（不再棘轮），同宽不重复发 IPC", () => {
    const view = render(<TaskbarNetView />);
    frame = { networks: [{ rx: 2048, tx: 4096 }] };
    act(() => {
      view.rerender(<TaskbarNetView />);
    });
    expect(widthCalls()).toEqual([187]);

    // 换到更窄的格式档位（数字变短）：实测宽度下降 → 必须上报新宽度。
    contentWidth = 120;
    frame = { networks: [{ rx: 1024, tx: 2048 }] };
    act(() => {
      view.rerender(<TaskbarNetView />);
    });
    expect(widthCalls()).toEqual([187, 120]);

    // 宽度与文本都没变的重复重渲：不发 IPC（1Hz 心跳不再是每秒一次测量）。
    act(() => {
      view.rerender(<TaskbarNetView />);
    });
    expect(widthCalls()).toEqual([187, 120]);
  });

  it("P2-13：停帧超 2.5s 回落「—」，恢复供帧后回到数字", () => {
    const view = render(<TaskbarNetView />);
    frame = { networks: [{ rx: 2048, tx: 4096 }] };
    act(() => {
      view.rerender(<TaskbarNetView />);
    });
    const root = view.container.querySelector(".taskbar-net") as HTMLElement;
    expect(root).toHaveTextContent("2K");

    // presence 暂停等场景：帧停更。3s 后判定陈旧。
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(root).toHaveTextContent("—");
    expect(root).not.toHaveTextContent("2K");

    // 供帧恢复：立即回到数字（该拍先标新鲜）。
    frame = { networks: [{ rx: 3072, tx: 6144 }] };
    act(() => {
      view.rerender(<TaskbarNetView />);
    });
    expect(root).toHaveTextContent("3K");
  });

  it("P0-2/P3-21：无 pointer 交互残留、无 role=status 读屏轰炸；数字区 aria-hidden", () => {
    const view = render(<TaskbarNetView />);
    const root = view.container.querySelector(".taskbar-net") as HTMLElement;
    expect(root.className).toBe("taskbar-net");
    // P3-21：纯展示 HUD 移出可访问性树——不再是 live region，数字区隐藏。
    expect(root.getAttribute("role")).toBeNull();
    const items = root.querySelectorAll(".taskbar-net-item");
    expect(items).toHaveLength(2);
    for (const item of Array.from(items)) {
      expect(item.getAttribute("aria-hidden")).toBe("true");
    }
  });

  it("FF-08：纯函数——不可测宽度不上报，宽度变化（含变窄）才上报", () => {
    expect(shouldReportWidth(0, 0)).toBe(false);
    expect(shouldReportWidth(0, 187)).toBe(true);
    expect(shouldReportWidth(187, 187)).toBe(false);
    expect(shouldReportWidth(187, 120)).toBe(true);

    expect(measureContentWidth(null)).toBe(0);
    contentWidth = 0;
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(0);
    expect(measureContentWidth(document.createElement("div"))).toBe(0);
  });
});
