/**
 * P1-05 回归：`app:reload-all` 必须有单点实现且**每个入口**都装。
 *
 * 事故成因：监听原先只写在 `lib/tray-events.ts`，而 tray-events 仅由
 * `App.tsx` 的 `useTrayEvents()` 挂载；`snip` / `launcher` / `super-panel` /
 * `fullscreen` / `taskbar-net` 五个卫星入口不经过 `App`，于是恢复备份后：
 *  ① 它们从不 reload，继续用旧主题/语言/选项；
 *  ② 它们在 ack 协议里已被置位闸门，而解除只发生在 reload 之后——闸门一直
 *     挂到进程重启，期间所有落盘被静默丢弃。
 *
 * 本文件钉住两点：幂等（重复调用只注册一条）、以及真的会 reload。
 * 「每个入口都调用」由 `reload-all.entries.test.ts` 的源码扫描钉住。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  handlers: new Map<string, (e: { payload: unknown }) => void>(),
  listenMock: vi.fn(async (name: string, cb: (e: { payload: unknown }) => void) => {
    h.handlers.set(name, cb);
    return () => h.handlers.delete(name);
  }),
  tauri: true
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: (name: string, cb: (e: { payload: unknown }) => void) => h.listenMock(name, cb)
}));

vi.mock("./tauri", () => ({ isTauri: () => h.tauri }));

import { installReloadAllListener, resetReloadAllForTests, RELOAD_ALL_EVENT } from "./reload-all";

describe("P1-05 reload-all · 单点监听", () => {
  let reloadSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    h.handlers.clear();
    h.listenMock.mockClear();
    h.tauri = true;
    resetReloadAllForTests();
    reloadSpy = vi.fn();
    vi.stubGlobal("location", { reload: reloadSpy });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    resetReloadAllForTests();
  });

  it("重复调用只注册一条监听（幂等；重复 reload 会形成自激刷新）", async () => {
    installReloadAllListener();
    installReloadAllListener();
    installReloadAllListener();
    await vi.waitFor(() => expect(h.listenMock).toHaveBeenCalledTimes(1));
    expect(h.listenMock.mock.calls[0][0]).toBe(RELOAD_ALL_EVENT);
    expect(RELOAD_ALL_EVENT).toBe("app:reload-all");
  });

  it("收到 app:reload-all 即 reload 本窗", async () => {
    installReloadAllListener();
    await vi.waitFor(() => expect(h.handlers.has(RELOAD_ALL_EVENT)).toBe(true));
    h.handlers.get(RELOAD_ALL_EVENT)!({ payload: undefined });
    expect(reloadSpy).toHaveBeenCalledTimes(1);
  });

  it("浏览器模式不注册；随后在 Tauri 下安装仍生效", async () => {
    h.tauri = false;
    installReloadAllListener();
    await Promise.resolve();
    expect(h.listenMock).not.toHaveBeenCalled();

    // 幂等标记没有被浏览器分支吃掉：同模块再装一次必须真的装。
    h.tauri = true;
    installReloadAllListener();
    await vi.waitFor(() => expect(h.listenMock).toHaveBeenCalledTimes(1));
  });
});
