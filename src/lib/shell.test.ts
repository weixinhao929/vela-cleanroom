import { beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  tauri: true,
  invoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(),
  pickFolderPath: vi.fn<(opts?: { title?: string; defaultPath?: string }) => Promise<string | null>>()
}));

vi.mock("./tauri", () => ({
  isTauri: () => hoisted.tauri,
  invoke: hoisted.invoke
}));
vi.mock("./file-dialog", () => ({
  pickFolderPath: hoisted.pickFolderPath
}));

import {
  isSafeHttpUrl,
  openHttpUrl,
  openPath,
  openPaths,
  openSystemLocation,
  pickFolder,
  revealInExplorer
} from "./shell";
import { openMsSettingsPage } from "./ms-settings";

beforeEach(() => {
  hoisted.tauri = true;
  hoisted.invoke.mockReset();
  hoisted.pickFolderPath.mockReset();
  hoisted.invoke.mockResolvedValue(undefined);
  vi.unstubAllGlobals();
});

describe("shell · URL 白名单", () => {
  it("只放行 http(s)", () => {
    expect(isSafeHttpUrl("https://example.com")).toBe(true);
    expect(isSafeHttpUrl("http://example.com/a?b=1")).toBe(true);
    expect(isSafeHttpUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeHttpUrl("data:text/html,x")).toBe(false);
    expect(isSafeHttpUrl("file:///C:/a")).toBe(false);
    expect(isSafeHttpUrl("not a url")).toBe(false);
  });
});

describe("shell · Tauri 分支", () => {
  it("openPath 走 open_path，不做协议校验", async () => {
    await openPath("shell:AppsFolder\\foo");
    expect(hoisted.invoke).toHaveBeenCalledWith("open_path", { path: "shell:AppsFolder\\foo" });
  });

  it("openHttpUrl 走 open_path", async () => {
    await openHttpUrl("https://example.com");
    expect(hoisted.invoke).toHaveBeenCalledWith("open_path", { path: "https://example.com" });
  });

  it("openHttpUrl 拒绝非 http(s)", async () => {
    await expect(openHttpUrl("javascript:alert(1)")).rejects.toThrow();
    expect(hoisted.invoke).not.toHaveBeenCalled();
  });

  it("openPaths / revealInExplorer / openSystemLocation 映射到各自命令", async () => {
    hoisted.invoke.mockResolvedValueOnce([null, "bad"]);
    await expect(openPaths(["a", "b"])).resolves.toEqual([null, "bad"]);
    await revealInExplorer("C:/a.exe");
    await openSystemLocation("recycle");
    expect(hoisted.invoke.mock.calls).toEqual([
      ["open_paths", { paths: ["a", "b"] }],
      ["reveal_in_explorer", { path: "C:/a.exe" }],
      ["open_system_location", { kind: "recycle" }]
    ]);
  });

  it("pickFolder 委托 plugin-dialog（不调用 pick_folder）", async () => {
    hoisted.pickFolderPath.mockResolvedValue("C:/picked");
    await expect(pickFolder({ title: "选择", defaultPath: "C:/" })).resolves.toBe("C:/picked");
    expect(hoisted.pickFolderPath).toHaveBeenCalledWith({ title: "选择", defaultPath: "C:/" });
    expect(hoisted.invoke).not.toHaveBeenCalled();
  });

  it("openMsSettingsPage 统一拼 ms-settings: 深链", async () => {
    await openMsSettingsPage("display");
    expect(hoisted.invoke).toHaveBeenCalledWith("open_path", { path: "ms-settings:display" });
  });
});

describe("shell · 浏览器分支", () => {
  beforeEach(() => {
    hoisted.tauri = false;
  });

  it("openHttpUrl 走 window.open（noopener）", async () => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    await openHttpUrl("https://example.com");
    expect(open).toHaveBeenCalledWith("https://example.com", "_blank", "noopener,noreferrer");
    expect(hoisted.invoke).not.toHaveBeenCalled();
    open.mockRestore();
  });

  it("桌面命令在浏览器模式 reject", async () => {
    await expect(openPath("C:/a")).rejects.toThrow("需要桌面版");
    await expect(openPaths(["a"])).rejects.toThrow("需要桌面版");
    await expect(revealInExplorer("C:/a")).rejects.toThrow("需要桌面版");
    await expect(openSystemLocation("desktop")).rejects.toThrow("需要桌面版");
    expect(hoisted.invoke).not.toHaveBeenCalled();
  });
});
