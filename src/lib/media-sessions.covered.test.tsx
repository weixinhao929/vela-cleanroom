import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";

/**
 * F9-05：媒体会话的 30s 兜底复核必须并上遮挡门。
 *
 * 层被隐藏（Win32 hide，document 仍报 visible）与前台全屏遮挡期，每 30s 一次
 * 全量 get_media_sessions_page 是白跑；恢复可见后照常补拉。
 */
const invokeMock = vi.fn(async (_cmd: string, _args?: unknown): Promise<unknown> => ({
  sessions: [],
  selected_id: null
}));
const gate = { value: false };

vi.mock("./use-covered", () => ({
  coveredTickGate: () => gate.value
}));

vi.mock("./tauri", () => ({
  isTauri: () => true,
  invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args)
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: () => Promise.resolve(() => {})
}));

import { __resetMediaSessionsForTest, useMediaSessions } from "./media-sessions";

beforeEach(() => {
  vi.useFakeTimers();
  __resetMediaSessionsForTest();
  invokeMock.mockClear();
  gate.value = false;
});

describe("useMediaSessions · 遮挡门（F9-05）", () => {
  it("遮挡期 30s 复核不发 IPC，恢复可见后补拉一次", async () => {
    renderHook(() => useMediaSessions(true));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(invokeMock).toHaveBeenCalledTimes(1); // 首个订阅者的初值拉取

    gate.value = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000 * 3);
    });
    expect(invokeMock).toHaveBeenCalledTimes(1);

    gate.value = false;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(invokeMock).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });
});
