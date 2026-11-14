import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";

const hoisted = vi.hoisted(() => ({
  tauri: true,
  invoke: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>()
}));

vi.mock("./tauri", () => ({
  isTauri: () => hoisted.tauri,
  invokeWithTimeout: hoisted.invoke
}));

import {
  __appIconCacheKeysForTest,
  __resetAppIconsForTest,
  clearAppIconFailures,
  getAppIcon,
  getAppIcons,
  invalidateAppIcons,
  toIconSrc,
  useAppIcons
} from "./app-icon";

const PNG = "A".repeat(64);

beforeEach(() => {
  hoisted.tauri = true;
  hoisted.invoke.mockReset();
  __resetAppIconsForTest();
});

describe("app-icon · 缓存与命令链", () => {
  it("缓存命中不重复 IPC；toIconSrc 补 data URL 头", async () => {
    hoisted.invoke.mockResolvedValue(PNG);
    const first = await getAppIcon("C:/Apps/Chrome.exe", { size: 64 });
    const second = await getAppIcon("C:\\Apps\\Chrome.exe", { size: 64 });
    expect(first).toBe(`data:image/png;base64,${PNG}`);
    expect(second).toBe(first);
    expect(hoisted.invoke).toHaveBeenCalledTimes(1);
    expect(toIconSrc("data:image/png;base64,x")).toBe("data:image/png;base64,x");
  });

  it("缓存键包含尺寸", async () => {
    hoisted.invoke.mockResolvedValue(PNG);
    await getAppIcon("C:/Apps/a.exe", { size: 32 });
    await getAppIcon("C:/Apps/a.exe", { size: 96 });
    expect(hoisted.invoke).toHaveBeenCalledTimes(2);
  });

  it("LRU 512：溢出逐出最久未用，近期命中保留", async () => {
    hoisted.invoke.mockResolvedValue(PNG);
    const cap = 512;
    await getAppIcon("C:/Apps/first.exe", { size: 64 });
    await getAppIcon("C:/Apps/second.exe", { size: 64 });
    for (let i = 0; i < cap - 2; i += 1) {
      await getAppIcon(`C:/Apps/fill${i}.exe`, { size: 64 });
    }
    /* 再命中一次 first：把它从「第二旧」提到最新，验证命中会刷新 LRU 序位。 */
    const hitCount = hoisted.invoke.mock.calls.length;
    await getAppIcon("C:/Apps/first.exe", { size: 64 });
    expect(hoisted.invoke.mock.calls.length).toBe(hitCount);
    await getAppIcon("C:/Apps/newest.exe", { size: 64 });
    expect(__appIconCacheKeysForTest()[0]).not.toContain("second");
    const before = hoisted.invoke.mock.calls.length;
    await getAppIcon("C:/Apps/second.exe", { size: 64 }); // 被逐出 → 重新取
    await getAppIcon("C:/Apps/first.exe", { size: 64 }); // 仍在 → 命中
    expect(hoisted.invoke.mock.calls.length).toBe(before + 1);
  });

  it("同一 key 并发请求共享一次 IPC（单飞）", async () => {
    let resolve!: (v: string) => void;
    hoisted.invoke.mockReturnValue(new Promise<string>((r) => (resolve = r)));
    const a = getAppIcon("C:/Apps/a.exe", { size: 64 });
    const b = getAppIcon("C:/Apps/a.exe", { size: 64 });
    await Promise.resolve(); // 并发池 acquire 让出一次微任务后才真正发 IPC
    expect(hoisted.invoke).toHaveBeenCalledTimes(1);
    resolve(PNG);
    await expect(a).resolves.toContain("base64");
    await expect(b).resolves.toContain("base64");
  });

  it("appdock_icon 失败回退 get_app_icon（默认 auto）", async () => {
    hoisted.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "appdock_icon") throw new Error("no shell item");
      return PNG;
    });
    await expect(getAppIcon("C:/Apps/a.exe", { size: 64 })).resolves.toContain("base64");
    expect(hoisted.invoke.mock.calls.map(([cmd]) => cmd)).toEqual(["appdock_icon", "get_app_icon"]);
  });

  it("shell-first 顺序相反", async () => {
    hoisted.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "get_app_icon") throw new Error("no shell info");
      return PNG;
    });
    await expect(getAppIcon("C:/Apps/a.exe", { size: 64, strategy: "shell-first" })).resolves.toContain("base64");
    expect(hoisted.invoke.mock.calls.map(([cmd]) => cmd)).toEqual(["get_app_icon", "appdock_icon"]);
  });

  it("两条链都失败 → null + 负缓存；clear 后可重试", async () => {
    hoisted.invoke.mockRejectedValue(new Error("nope"));
    await expect(getAppIcon("C:/Apps/gone.exe", { size: 64 })).resolves.toBeNull();
    expect(hoisted.invoke).toHaveBeenCalledTimes(2);
    await expect(getAppIcon("C:/Apps/gone.exe", { size: 64 })).resolves.toBeNull();
    expect(hoisted.invoke).toHaveBeenCalledTimes(2);
    clearAppIconFailures(["C:\\Apps\\gone.exe"]);
    await expect(getAppIcon("C:/Apps/gone.exe", { size: 64 })).resolves.toBeNull();
    expect(hoisted.invoke).toHaveBeenCalledTimes(4);
  });

  it("失效后重新取（invalidateAppIcons 不区分尺寸）", async () => {
    hoisted.invoke.mockResolvedValue(PNG);
    await getAppIcon("C:/Apps/a.exe", { size: 32 });
    await getAppIcon("C:/Apps/a.exe", { size: 64 });
    invalidateAppIcons(["C:\\APPS\\A.EXE"]);
    await getAppIcon("C:/Apps/a.exe", { size: 32 });
    await getAppIcon("C:/Apps/a.exe", { size: 64 });
    expect(hoisted.invoke).toHaveBeenCalledTimes(4);
  });

  it("浏览器模式返回 null，不调用 IPC、不写负缓存", async () => {
    hoisted.tauri = false;
    await expect(getAppIcon("C:/Apps/a.exe")).resolves.toBeNull();
    expect(hoisted.invoke).not.toHaveBeenCalled();
    hoisted.tauri = true;
    hoisted.invoke.mockResolvedValue(PNG);
    await expect(getAppIcon("C:/Apps/a.exe")).resolves.toContain("base64");
  });

  it("批量去重并返回 path → dataURL | null", async () => {
    hoisted.invoke.mockImplementation(async (_cmd, args) =>
      (args as { path: string }).path.includes("bad") ? null : PNG
    );
    const out = await getAppIcons(["a.exe", "bad.exe", "a.exe", ""], { size: 64 });
    expect(out.size).toBe(2);
    expect(out.get("a.exe")).toContain("base64");
    expect(out.get("bad.exe")).toBeNull();
  });
});

describe("app-icon · useAppIcons", () => {
  it("request 后把图标写回 state，缓存命中不重复 IPC", async () => {
    hoisted.invoke.mockResolvedValue(PNG);
    const { result } = renderHook(() => useAppIcons({ size: 64 }));
    act(() => result.current.request(["C:/Apps/a.exe", "C:/Apps/a.exe"]));
    await waitFor(() => expect(result.current.icons["C:/Apps/a.exe"]).toContain("base64"));
    const calls = hoisted.invoke.mock.calls.length;
    act(() => result.current.request(["C:/Apps/a.exe"]));
    await Promise.resolve();
    expect(hoisted.invoke.mock.calls.length).toBe(calls);
  });
});
