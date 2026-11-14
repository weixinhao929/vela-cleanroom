import { beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  tauri: true,
  invoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>()
}));

vi.mock("./tauri", () => ({
  isTauri: () => hoisted.tauri,
  invoke: hoisted.invoke
}));

import { adjustMediaAppVolume, controlMedia, openMediaPlayer, seekMedia } from "./media-controls";

beforeEach(() => {
  hoisted.tauri = true;
  hoisted.invoke.mockReset();
});

describe("media-controls", () => {
  it("controlMedia 映射动作；seek 明确携带 position", async () => {
    hoisted.invoke.mockResolvedValue(true);
    await expect(controlMedia("toggle")).resolves.toBe(true);
    await expect(seekMedia(42.5)).resolves.toBe(true);
    expect(hoisted.invoke.mock.calls).toEqual([
      ["control_system_media", { action: "toggle" }],
      ["control_system_media", { action: "seek", position: 42.5 }]
    ]);
  });

  it("openMediaPlayer 缺 aumid 直接 false，不发 IPC", async () => {
    hoisted.invoke.mockResolvedValue(true);
    await expect(openMediaPlayer({ title: "歌" })).resolves.toBe(false);
    expect(hoisted.invoke).not.toHaveBeenCalled();
    await expect(openMediaPlayer({ aumid: "app!id", title: "歌" })).resolves.toBe(true);
    expect(hoisted.invoke).toHaveBeenCalledWith("open_media_player", { aumid: "app!id", title: "歌" });
  });

  it("adjustMediaAppVolume 无会话 / 失败 → null", async () => {
    hoisted.invoke.mockResolvedValue(null);
    await expect(adjustMediaAppVolume("app!id", 0.05)).resolves.toBeNull();
    hoisted.invoke.mockRejectedValue(new Error("boom"));
    await expect(adjustMediaAppVolume("app!id", 0.05)).resolves.toBeNull();
  });

  it("浏览器模式一律 false/null，不发 IPC", async () => {
    hoisted.tauri = false;
    await expect(controlMedia("play")).resolves.toBe(false);
    await expect(seekMedia(1)).resolves.toBe(false);
    await expect(openMediaPlayer({ aumid: "x", title: "t" })).resolves.toBe(false);
    await expect(adjustMediaAppVolume("x", 0.1)).resolves.toBeNull();
    expect(hoisted.invoke).not.toHaveBeenCalled();
  });
});
