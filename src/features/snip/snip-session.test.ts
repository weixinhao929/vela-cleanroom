import { describe, expect, it, vi } from "vitest";
import { createSnipSession, type SnipExit, type SnipExitPorts, type SnipSession } from "./snip-session";
import type { Shape } from "./snip-logic";

/**
 * 截图会话状态机：历史栈边界、工具状态、三出口编排。
 * 全部用注入的假出口，不触真 IPC / 窗口。
 */

const pen = (x: number): Shape => ({ tool: "pen", color: "#fff", size: 4, points: [[x, x]] });
const rect = (x: number): Shape => ({ tool: "rect", color: "#fff", size: 4, x0: x, y0: x, x1: x + 10, y1: x + 10 });

/** 只关心编排顺序的假出口：compose 给一个哑 dataURL。 */
function fakePorts(overrides?: Partial<SnipExitPorts>): {
  ports: SnipExitPorts;
  done: ReturnType<typeof vi.fn>;
  notify: ReturnType<typeof vi.fn>;
  calls: SnipExit[];
} {
  const done = vi.fn();
  const notify = vi.fn();
  const calls: SnipExit[] = [];
  const exits = {
    copy: vi.fn(async () => {
      calls.push("copy");
      return "done" as const;
    }),
    save: vi.fn(async () => {
      calls.push("save");
      return "done" as const;
    }),
    pin: vi.fn(async () => {
      calls.push("pin");
      return "done" as const;
    })
  };
  return {
    done,
    notify,
    calls,
    ports: { compose: () => "data:image/png;base64,AA", exits, onDone: done, notifyFailure: notify, ...overrides }
  };
}

describe("历史栈：入栈 / 撤销 / 重做", () => {
  it("撤销与重做往返保持图元顺序", () => {
    const s = createSnipSession();
    s.pushStroke(pen(1));
    s.pushStroke(rect(2));
    expect(s.getState().strokes).toEqual([pen(1), rect(2)]);
    expect([s.getState().canUndo, s.getState().canRedo]).toEqual([true, false]);

    s.undo();
    expect(s.getState().strokes).toEqual([pen(1)]);
    expect([s.getState().canUndo, s.getState().canRedo]).toEqual([true, true]);

    s.undo();
    expect(s.getState().strokes).toEqual([]);
    expect([s.getState().canUndo, s.getState().canRedo]).toEqual([false, true]);

    s.redo();
    s.redo();
    expect(s.getState().strokes).toEqual([pen(1), rect(2)]);
    expect([s.getState().canUndo, s.getState().canRedo]).toEqual([true, false]);
  });

  it("空栈边界：撤销 / 重做都是空操作，且不产生新快照（不触发重渲）", () => {
    const s = createSnipSession();
    const before = s.getState();
    s.undo();
    s.redo();
    expect(s.getState()).toBe(before);
    expect(s.getState().strokes).toEqual([]);
  });

  it("撤销后提交新图元清空重做栈（历史不连续）", () => {
    const s = createSnipSession();
    s.pushStroke(pen(1));
    s.pushStroke(rect(2));
    s.undo();
    expect(s.getState().canRedo).toBe(true);
    s.pushStroke(pen(3));
    expect(s.getState().canRedo).toBe(false);
    expect(s.getState().strokes).toEqual([pen(1), pen(3)]);
    s.redo(); // 重做栈已空，不应把 rect(2) 放回来
    expect(s.getState().strokes).toEqual([pen(1), pen(3)]);
  });
});

describe("清空", () => {
  it("清空标注同时清掉重做栈，重做无法复活已清图元", () => {
    const s = createSnipSession();
    s.pushStroke(pen(1));
    s.pushStroke(rect(2));
    s.undo();
    s.clear();
    expect(s.getState().strokes).toEqual([]);
    expect([s.getState().canUndo, s.getState().canRedo]).toEqual([false, false]);
    s.redo();
    expect(s.getState().strokes).toEqual([]);
  });

  it("空会话重复清空是空操作（快照引用不变）", () => {
    const s = createSnipSession();
    const before = s.getState();
    s.clear();
    s.clear();
    expect(s.getState()).toBe(before);
  });
});

describe("工具状态", () => {
  it("换工具 / 换色不动历史，也不清重做栈", () => {
    const s = createSnipSession({ color: "#e5484d" });
    s.pushStroke(pen(1));
    s.undo();
    const strokes = s.getState().strokes;
    s.setTool("mosaic");
    s.setColor("#3b82f6");
    expect(s.getState().tool).toBe("mosaic");
    expect(s.getState().color).toBe("#3b82f6");
    expect(s.getState().strokes).toEqual(strokes);
    expect(s.getState().canRedo).toBe(true);
  });

  it("同值设置不产生新快照", () => {
    const s = createSnipSession({ tool: "pen", color: "#fff" });
    const before = s.getState();
    s.setTool("pen");
    s.setColor("#fff");
    expect(s.getState()).toBe(before);
  });
});

describe("快照与订阅", () => {
  it("无变化时返回同一引用，变化后引用变新", () => {
    const s = createSnipSession();
    expect(s.getState()).toBe(s.getState());
    const before = s.getState();
    s.pushStroke(pen(1));
    expect(s.getState()).not.toBe(before);
    // 旧快照不被后续操作改写（不可变替换）
    expect(before.strokes).toEqual([]);
  });

  it("订阅收到变更，退订后不再收到", () => {
    const s = createSnipSession();
    const seen = vi.fn();
    const off = s.subscribe(seen);
    s.pushStroke(pen(1));
    expect(seen).toHaveBeenCalledTimes(1);
    off();
    s.pushStroke(pen(2));
    expect(seen).toHaveBeenCalledTimes(1);
  });
});

describe("导出编排", () => {
  it("成功：合成 → 出口 → onDone；busy 保持置位（关窗期防二次提交）", async () => {
    const s: SnipSession = createSnipSession();
    const { ports, done, notify, calls } = fakePorts();
    const composer = vi.spyOn(ports, "compose");
    await s.export("copy", ports);
    expect(composer).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(["copy"]);
    expect(done).toHaveBeenCalledTimes(1);
    expect(notify).not.toHaveBeenCalled();
    expect(s.getState().busy).toBe(true);
  });

  it("保存被用户取消：不关窗、不报错，busy 复位", async () => {
    const s = createSnipSession();
    const { ports, done, notify } = fakePorts();
    (ports.exits.save as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce("cancelled");
    await s.export("save", ports);
    expect(done).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(s.getState().busy).toBe(false);
  });

  it("失败：提示带出口与异常文本，留在覆盖窗可换出口重试", async () => {
    const s = createSnipSession();
    const { ports, done, notify } = fakePorts();
    (ports.exits.pin as unknown as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("权限不足"));
    await s.export("pin", ports);
    expect(done).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith("pin", "权限不足");
    expect(s.getState().busy).toBe(false);
    // 失败后仍可换出口重试
    await s.export("copy", ports);
    expect(done).toHaveBeenCalledTimes(1);
  });

  it("合成不出来（无帧 / 无选区）：不调出口、不置忙、不提示", async () => {
    const s = createSnipSession();
    const { ports, done, notify, calls } = fakePorts({ compose: () => null });
    await s.export("copy", ports);
    expect(calls).toEqual([]);
    expect(done).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(s.getState().busy).toBe(false);
  });

  it("导出中重复触发被拦下：出口只跑一次", async () => {
    const s = createSnipSession();
    const { ports, done } = fakePorts();
    let release: (() => void) | null = null;
    (ports.exits.copy as unknown as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () =>
        new Promise<"done">((resolve) => {
          release = () => resolve("done");
        })
    );
    const first = s.export("copy", ports);
    const second = s.export("save", ports); // 并发重入：直接返回
    release!();
    await Promise.all([first, second]);
    expect(ports.exits.copy).toHaveBeenCalledTimes(1);
    expect(ports.exits.save).not.toHaveBeenCalled();
    expect(done).toHaveBeenCalledTimes(1);
  });
});
