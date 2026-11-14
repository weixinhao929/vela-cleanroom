/**
 * 破坏性窗口操作闸门状态机（S6 共享模块）四条路径：
 *  - 成功：commit 送达 → 不 release（闸门保持到 reload）、不补发 resume、无提示；
 *  - 广播失败：commit 按策略重试后返回 false → abandon 补发 resume（带 label）
 *    + 提示 + 1.5s 等待 + release 本窗；
 *  - pause 握手返回 null（握手自身失败且被容忍）：resume 仍必须补发，release
 *    为空也不得抛错；
 *  - resume 也失败：best-effort 记日志，不得把调用方的收尾流程打断。
 *
 * 另外钉住恢复流程依赖的两点差异：单发/无超时的广播策略，以及
 * 「abandon 的补发广播成功时不再补 resume」。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  emitMock: vi.fn(async (_event: string, _payload?: unknown) => undefined),
  pauseMock: vi.fn((_timeoutMs?: number) => undefined),
  pauseFails: false,
  releaseSpy: vi.fn(),
  toastMock: vi.fn((_text: string, _kind?: string) => undefined)
}));

vi.mock("./tauri", () => ({
  isTauri: () => true,
  currentWindowLabel: () => "settings"
}));

vi.mock("./persist-gate", async (importOriginal) => {
  const mod = await importOriginal<typeof import("./persist-gate")>();
  return {
    ...mod,
    pauseOtherWindowsPersistence: (timeoutMs?: number) => {
      h.pauseMock(timeoutMs);
      if (h.pauseFails) return Promise.reject(new Error("handshake failed"));
      return Promise.resolve(() => h.releaseSpy());
    }
  };
});

vi.mock("../components/ToastHost", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../components/ToastHost")>();
  return { ...mod, showToast: (text: string, kind?: string) => h.toastMock(text, kind) };
});

vi.mock("@tauri-apps/api/event", () => ({
  emit: (event: string, payload?: unknown) => h.emitMock(event, payload)
}));

import { beginDestructiveWindowOp } from "./destructive-window-op";
import { RELOAD_ALL_EVENT } from "./reload-all";

const reloadCalls = () => h.emitMock.mock.calls.filter(([e]) => e === RELOAD_ALL_EVENT);
const resumeCalls = () => h.emitMock.mock.calls.filter(([e]) => e === "sync:persist-resume");

beforeEach(() => {
  h.emitMock.mockReset();
  h.pauseMock.mockReset();
  h.releaseSpy.mockReset();
  h.toastMock.mockReset();
  h.pauseFails = false;
  h.emitMock.mockImplementation(async () => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("destructive-window-op · 闸门状态机", () => {
  it("成功：广播一次 reload-all，不 release、不补发 resume、不提示", async () => {
    const op = await beginDestructiveWindowOp({ name: "reset" });
    await expect(op.commit({ attempts: 2 })).resolves.toBe(true);

    expect(reloadCalls()).toHaveLength(1);
    expect(resumeCalls()).toHaveLength(0);
    expect(h.releaseSpy).not.toHaveBeenCalled();
    expect(h.toastMock).not.toHaveBeenCalled();
  });

  it("广播失败：按策略重试 → 补发 resume（带发起方 label）+ 提示 + 1.5s 等待 + release 本窗", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    h.emitMock.mockImplementation(async (event: string) => {
      if (event === RELOAD_ALL_EVENT) throw new Error("event bus down");
      return undefined;
    });

    const op = await beginDestructiveWindowOp({ name: "reset" });
    await expect(op.commit({ attempts: 2 })).resolves.toBe(false);
    expect(reloadCalls()).toHaveLength(2); // 首发 + 1 次重试

    const abandoned = op.abandon({ failureMessage: "请手动重启", noticeMs: 1500, releaseOnFailure: true });
    await vi.advanceTimersByTimeAsync(0);
    // resume 只放其他窗口的停摆（本窗闸门保持到 1.5s 提示读完）。
    expect(resumeCalls()).toEqual([["sync:persist-resume", "settings"]]);
    expect(h.toastMock).toHaveBeenCalledWith("请手动重启", undefined);
    expect(h.releaseSpy).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1499);
    expect(h.releaseSpy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await abandoned;
    expect(h.releaseSpy).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("pause 握手失败（容忍）：release 为空时 abandon 仍补发 resume，且不抛错", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    h.pauseFails = true;
    h.emitMock.mockImplementation(async (event: string) => {
      if (event === RELOAD_ALL_EVENT) throw new Error("event bus down");
      return undefined;
    });

    const op = await beginDestructiveWindowOp({ name: "reset", tolerateHandshakeError: true });
    expect(warn).toHaveBeenCalled(); // 握手失败已被记录（不是静默吞掉）
    await expect(op.commit()).resolves.toBe(false);
    // 握手是「先广播 pause 再等 ack」：失败前 pause 可能已送达对端。
    await expect(op.abandon({ failureMessage: "提示", releaseOnFailure: true })).resolves.toBeUndefined();
    expect(resumeCalls()).toEqual([["sync:persist-resume", "settings"]]);
    expect(h.toastMock).toHaveBeenCalledWith("提示", undefined);
    expect(h.releaseSpy).not.toHaveBeenCalled(); // 没有 release 可调
    warn.mockRestore();
  });

  it("resume 也失败：best-effort 记日志，提示与收尾不受影响", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    h.emitMock.mockImplementation(async () => {
      throw new Error("bus down");
    });

    const op = await beginDestructiveWindowOp({ name: "reset" });
    await expect(op.abandon({ failureMessage: "提示", releaseOnFailure: true })).resolves.toBeUndefined();
    expect(warn.mock.calls.some(([msg]) => String(msg).includes("sync:persist-resume"))).toBe(true);
    expect(h.toastMock).toHaveBeenCalledWith("提示", undefined);
    expect(h.releaseSpy).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("恢复流程口径：单发无超时的 commit 失败后，abandon 的补发广播成功时不再补 resume", async () => {
    h.emitMock.mockImplementationOnce(async () => {
      throw new Error("first emit down");
    });

    const op = await beginDestructiveWindowOp({ name: "restore" });
    await expect(op.commit({ attempts: 1, timeoutMs: null })).resolves.toBe(false);
    await op.abandon({ rebroadcast: { attempts: 1, timeoutMs: null } });
    // 补发广播送达 → 其他窗口 reload 时自行解除闸门，无需 resume。
    expect(reloadCalls()).toHaveLength(2);
    expect(resumeCalls()).toHaveLength(0);
    // 恢复路径不 release 本窗（旧内存态会反噬已恢复的库）。
    expect(h.releaseSpy).not.toHaveBeenCalled();
  });

  it("恢复流程：releaseSelf 解除本窗闸门，且只解一次", async () => {
    const op = await beginDestructiveWindowOp({ name: "restore" });
    op.releaseSelf();
    op.releaseSelf();
    expect(h.releaseSpy).toHaveBeenCalledTimes(1);
  });

  it("握手失败且不容忍时上抛（恢复流程：库未被触碰，由外层兜底）", async () => {
    h.pauseFails = true;
    await expect(beginDestructiveWindowOp({ name: "restore" })).rejects.toThrow("handshake failed");
  });
});
