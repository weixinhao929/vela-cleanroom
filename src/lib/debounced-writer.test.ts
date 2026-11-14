import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDebouncedWriter } from "./debounced-writer";
import { resetPersistGateForTests, suspendPersistence } from "./persist-gate";

beforeEach(() => {
  vi.useFakeTimers();
  resetPersistGateForTests();
});

afterEach(() => {
  resetPersistGateForTests();
  vi.useRealTimers();
});

describe("createDebouncedWriter", () => {
  it("窗口内多次 schedule 只执行最后一次", async () => {
    const run = vi.fn();
    const writer = createDebouncedWriter({ delayMs: 400, run, gate: () => false });

    writer.schedule();
    writer.schedule();
    writer.schedule();
    expect(run).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(399);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("flush 立即执行并取消定时器", async () => {
    const run = vi.fn();
    const writer = createDebouncedWriter({ delayMs: 400, run, gate: () => false });

    writer.schedule();
    await writer.flush();
    expect(run).toHaveBeenCalledTimes(1);
    expect(writer.hasPending()).toBe(false);

    await vi.advanceTimersByTimeAsync(1000);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("闸门挂起时 schedule 与 flush 都丢弃，不排队", async () => {
    const run = vi.fn();
    const writer = createDebouncedWriter({ delayMs: 400, run, gate: () => true });

    writer.schedule();
    await vi.advanceTimersByTimeAsync(400);
    expect(run).not.toHaveBeenCalled();

    writer.schedule();
    await writer.flush();
    expect(run).not.toHaveBeenCalled();
    expect(writer.hasPending()).toBe(false);
  });

  it("默认闸门读取 persist-gate", async () => {
    const run = vi.fn();
    const writer = createDebouncedWriter({ delayMs: 400, run });

    suspendPersistence("test");
    writer.schedule();
    await writer.flush();
    expect(run).not.toHaveBeenCalled();
  });

  it("cancel 丢弃待写", async () => {
    const run = vi.fn();
    const writer = createDebouncedWriter({ delayMs: 400, run, gate: () => false });

    writer.schedule();
    writer.cancel();
    await vi.advanceTimersByTimeAsync(1000);
    expect(run).not.toHaveBeenCalled();
  });

  it("异步 run 失败交给 onError，不产生未处理 rejection", async () => {
    const onError = vi.fn();
    const writer = createDebouncedWriter({
      delayMs: 10,
      gate: () => false,
      run: () => Promise.reject(new Error("ipc down")),
      onError
    });

    writer.schedule();
    await vi.advanceTimersByTimeAsync(10);
    expect(onError).toHaveBeenCalledTimes(1);
  });
});
