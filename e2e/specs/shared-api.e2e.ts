import { expect } from "@wdio/globals";

/**
 * 共享能力真实窗口烟测（P3）。
 *
 * 2026-11-03 接口收敛把图标/Shell/媒体/剪贴板/显示器/网络收敛到 `src/lib/*`；
 * 单元测试用 mock 覆盖分支，但「真实 WebView + Rust command + 系统 API」这条
 * 链路只有实机能证明。这里在设置窗（Cap::Settings，覆盖全部受信面）直接经
 * `__TAURI_INTERNALS__.invoke` 调底层命令，做最小真实链路断言。
 *
 * 边界：
 *  - 不打开资源管理器 / 浏览器（`open_path` 用「不存在的路径」验证拒绝路径，
 *    无系统副作用）；
 *  - 媒体允许 null（E2E 环境无播放会话是合法状态）；
 *  - 只读断言，不改任何持久化数据。
 */

type TauriInternals = {
  __TAURI_INTERNALS__?: { invoke: (cmd: string, args?: unknown) => Promise<unknown> };
};

async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  await browser.switchWindow(/settings/);
  const result = await browser.execute(
    (c: string, a: Record<string, unknown> | null) => {
      const g = globalThis as unknown as TauriInternals;
      if (!g.__TAURI_INTERNALS__) return Promise.reject(new Error("__TAURI_INTERNALS__ missing"));
      return g.__TAURI_INTERNALS__.invoke(c, a ?? undefined);
    },
    cmd,
    args ?? null
  );
  return result as T;
}

describe("共享能力真实窗口烟测", () => {
  it("打开：缺失路径在 Rust 侧拒绝（open_path 无副作用失败）", async () => {
    const message = await invoke("open_path", { path: "C:\\__vela_e2e_missing__" }).then(
      () => "",
      (err: unknown) => String(err)
    );
    expect(message).toContain("路径不存在");
  });

  it("图标：系统 explorer.exe 可提取图标", async () => {
    const icon = await invoke<string | null>("get_app_icon", { path: "C:\\Windows\\explorer.exe" });
    expect(typeof icon).toBe("string");
    expect((icon ?? "").length).toBeGreaterThan(100);
  });

  it("剪贴板：历史列表可读（允许空表）", async () => {
    const list = await invoke<unknown[]>("list_clipboard_history", { limit: 1 });
    expect(Array.isArray(list)).toBe(true);
  });

  it("媒体：快照可读（无播放会话允许 null）", async () => {
    const media = await invoke<Record<string, unknown> | null>("get_system_media_info");
    expect(media === null || typeof media === "object").toBe(true);
  });

  it("显示器 / 网络：共享数据源可读", async () => {
    const monitors = await invoke<unknown[]>("list_monitors");
    expect(Array.isArray(monitors)).toBe(true);
    const adapters = await invoke<unknown[]>("get_network_details");
    expect(Array.isArray(adapters)).toBe(true);
  });
});
