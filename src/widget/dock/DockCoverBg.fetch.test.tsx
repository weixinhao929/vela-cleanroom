/**
 * 灵动岛封面背景层的取图门（F5-07）：封面开关（`extra.dockCoverBg`）关掉时
 * 整层背景都不渲染，专注会话开始时就不该再发 `list_directory` +
 * `read_image_thumbnails` 两次 IPC。此前只有 src 求值处判开关，取图 effect
 * 照样每个会话都跑一遍。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@tauri-apps/api/event", () => ({
  emit: vi.fn(async () => {}),
  listen: vi.fn(async () => () => {})
}));

vi.mock("../../lib/tauri", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../lib/tauri")>();
  return { ...mod, isTauri: () => true, invoke: invokeMock };
});

/* 媒体侧与本用例无关：恒定「没在播」，把背景源固定在专注背景上。 */
vi.mock("../../lib/use-now-playing", () => ({
  useNowPlaying: () => ({ media: null, pos: 0, seekTo: () => {} })
}));

import { DockCoverBg } from "./DockCoverBg";
import { useAppStore } from "../../store/app-store";
import { useSettingsStore } from "../../store/settings-store";

const flush = async () => {
  await act(async () => {
    await new Promise<void>((r) => setTimeout(r, 0));
  });
};

describe("DockCoverBg（专注背景取图门）", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "list_directory")
        return { entries: [{ name: "a.jpg", path: "C:\\covers\\a.jpg", is_dir: false }], truncated: false };
      if (cmd === "read_image_thumbnails") return ["data:image/png;base64,AAA"];
      return null;
    });
    useSettingsStore.setState((s) => ({
      extra: { ...s.extra, dockCoverBg: false, dockFocusBgPath: "C:\\covers" }
    }));
    useAppStore.setState((s) => ({ pomodoro: { ...s.pomodoro, isRunning: false } }));
  });

  it("封面开关关闭：专注开始不取图（不发 IPC）", async () => {
    render(<DockCoverBg />);
    act(() => {
      useAppStore.setState((s) => ({ pomodoro: { ...s.pomodoro, isRunning: true } }));
    });
    await flush();
    expect(invokeMock.mock.calls.map(([cmd]) => cmd)).not.toContain("list_directory");
  });

  it("封面开关打开：专注开始照常取一张（行为不回归）", async () => {
    useSettingsStore.setState((s) => ({ extra: { ...s.extra, dockCoverBg: true } }));
    render(<DockCoverBg />);
    act(() => {
      useAppStore.setState((s) => ({ pomodoro: { ...s.pomodoro, isRunning: true } }));
    });
    await flush();
    await flush();
    const cmds = invokeMock.mock.calls.map(([cmd]) => cmd);
    expect(cmds).toContain("list_directory");
    expect(cmds).toContain("read_image_thumbnails");
  });
});
