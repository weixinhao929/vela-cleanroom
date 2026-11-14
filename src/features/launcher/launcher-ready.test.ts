/**
 * 就绪握手重试的单测（FF-04）：只守「有限重试 + 最终落日志 + 可取消」。
 *
 * 全部注入假时钟与假发送器——真实路径里 `launcher_ready` 失败意味着 Rust
 * READY 停在 false，实机上表现为「点开始按钮毫无反应」，回归代价很高。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { LAUNCHER_READY_RETRY_MS, sendLauncherReady } from "./launcher-ready";

afterEach(() => {
  vi.useRealTimers();
});

describe("sendLauncherReady", () => {
  it("首次就成功：只发一次，不重试、不报错", async () => {
    const send = vi.fn(async () => null);
    const onGiveUp = vi.fn();
    sendLauncherReady({ send, onGiveUp });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send).toHaveBeenCalledWith();
    expect(onGiveUp).not.toHaveBeenCalled();
  });

  it("连续失败：按 300/1000ms 补发两次，用尽后落一次失败回调", async () => {
    vi.useFakeTimers();
    const send = vi.fn(async () => {
      throw new Error("handshake lost");
    });
    const onGiveUp = vi.fn();
    sendLauncherReady({ send, onGiveUp });

    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(1); // 首帧立刻发一次
    expect(onGiveUp).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(LAUNCHER_READY_RETRY_MS[0]);
    expect(send).toHaveBeenCalledTimes(2);
    expect(onGiveUp).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(LAUNCHER_READY_RETRY_MS[1]);
    expect(send).toHaveBeenCalledTimes(3);
    expect(onGiveUp).toHaveBeenCalledTimes(1);
    expect((onGiveUp.mock.calls[0][0] as Error).message).toBe("handshake lost");

    // 用尽后不再无限重试。
    await vi.advanceTimersByTimeAsync(10_000);
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("第二次成功即停止重试", async () => {
    vi.useFakeTimers();
    const send = vi.fn<() => Promise<unknown>>().mockRejectedValueOnce(new Error("rw lock")).mockResolvedValue(null);
    const onGiveUp = vi.fn();
    sendLauncherReady({ send, onGiveUp });

    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(LAUNCHER_READY_RETRY_MS[0]);
    expect(send).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(send).toHaveBeenCalledTimes(2);
    expect(onGiveUp).not.toHaveBeenCalled();
  });

  it("取消后不再补发（卸载 / 重开不残留定时器）", async () => {
    vi.useFakeTimers();
    const send = vi.fn(async () => {
      throw new Error("boom");
    });
    const onGiveUp = vi.fn();
    const cancel = sendLauncherReady({ send, onGiveUp });

    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(1);
    cancel();

    await vi.advanceTimersByTimeAsync(10_000);
    expect(send).toHaveBeenCalledTimes(1);
    expect(onGiveUp).not.toHaveBeenCalled();
  });
});
