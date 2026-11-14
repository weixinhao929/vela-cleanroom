import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * F9-04 / R1-05：层隐藏态的自愈。
 *
 * 锁定三条路径：
 *  1. 安装即查询——新建/重载的 widget 文档没有 fade-out 记忆，必须向 Rust
 *     要一次权威可见性（`get_layer_visible`）；
 *  2. 隐藏期定时复核——丢失 `layer:fade-in` 后不再永久停摆；
 *  3. 查询命令缺失时的指针兜底——Win32 hide 的窗口收不到指针事件。
 */
const state = vi.hoisted(() => ({
  tauri: true,
  handlers: new Map<string, () => void>(),
  invoke: null as null | ((cmd: string) => Promise<unknown>)
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: (name: string, cb: () => void) => {
    state.handlers.set(name, cb);
    return Promise.resolve(() => {
      state.handlers.delete(name);
    });
  }
}));

vi.mock("./tauri", async (importOriginal) => {
  const mod = await importOriginal<typeof import("./tauri")>();
  return {
    ...mod,
    isTauri: () => state.tauri,
    invoke: (cmd: string) => (state.invoke ? state.invoke(cmd) : Promise.resolve(null))
  };
});

/** 每次取全新的模块图：occlusion / layer-fade 都是模块级单例。 */
async function load() {
  const fade = await import("./layer-fade");
  const occ = await import("./occlusion");
  return { fade, occ };
}

/** 推进微任务（含动态 import 链与 invoke 的 then）——假定时器下同时清队列。 */
const flush = async () => {
  for (let i = 0; i < 3; i++) await vi.advanceTimersByTimeAsync(0);
};

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  state.handlers.clear();
  state.invoke = vi.fn(async () => null);
  document.documentElement.className = "";
});

afterEach(() => {
  vi.useRealTimers();
});

describe("layer-fade · 隐藏态自愈", () => {
  it("安装即查询：隐藏态新建的窗口立刻对齐（R1-05）", async () => {
    state.invoke = vi.fn(async (cmd: string) => {
      expect(cmd).toBe("get_layer_visible");
      return false;
    });
    const { fade, occ } = await load();
    fade.installLayerFade();
    await flush();

    expect(occ.isLayerHidden()).toBe(true);
    expect(occ.isOccluded()).toBe(true);
    expect(document.documentElement.classList.contains("layer-vanishing")).toBe(true);

    state.handlers.get("layer:fade-in")?.();
    expect(occ.isLayerHidden()).toBe(false);
    expect(document.documentElement.classList.contains("layer-vanishing")).toBe(false);
    fade.__resetLayerFadeForTest();
  });

  it("丢失 fade-in 后 15s 复核自愈，并补播淡入（F9-04）", async () => {
    // Rust 侧一直是「层可见」：只有前端丢了 fade-in。
    state.invoke = vi.fn(async () => true);
    const { fade, occ } = await load();
    fade.installLayerFade();
    await flush();
    expect(occ.isLayerHidden()).toBe(false);

    // 只收到 fade-out：门挂上，等待 fade-in（模拟该事件丢失）。
    state.handlers.get("layer:fade-out")?.();
    expect(occ.isLayerHidden()).toBe(true);

    // 下一拍复核拿到「其实可见」→ 摘门 + 还原透明末帧。
    await vi.advanceTimersByTimeAsync(fade.RESYNC_INTERVAL_MS);
    await flush();
    expect(occ.isLayerHidden()).toBe(false);
    expect(occ.isOccluded()).toBe(false);
    expect(document.documentElement.classList.contains("layer-vanishing")).toBe(false);
    expect(document.documentElement.classList.contains("layer-revealing")).toBe(true);
    fade.__resetLayerFadeForTest();
  });

  it("可见期不复核（不产生空转 IPC）", async () => {
    const spy = vi.fn(async () => true);
    state.invoke = spy;
    const { fade } = await load();
    fade.installLayerFade();
    await flush();
    expect(spy).toHaveBeenCalledTimes(1); // 仅安装时那一次

    await vi.advanceTimersByTimeAsync(fade.RESYNC_INTERVAL_MS * 3);
    await flush();
    expect(spy).toHaveBeenCalledTimes(1);
    fade.__resetLayerFadeForTest();
  });

  it("查询命令未注册时退化为指针兜底（含淡出编排宽限）", async () => {
    state.invoke = vi.fn(async () => {
      throw new Error("Command get_layer_visible not found");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { fade, occ } = await load();
    fade.installLayerFade();
    await flush();
    expect(warn).toHaveBeenCalledTimes(1);

    state.handlers.get("layer:fade-out")?.();
    expect(occ.isLayerHidden()).toBe(true);

    // 宽限期内（Rust 还没 hide）的点击不算「层其实可见」。
    window.dispatchEvent(new Event("pointerdown"));
    expect(occ.isLayerHidden()).toBe(true);

    await vi.advanceTimersByTimeAsync(fade.POINTER_GRACE_MS + 100);
    window.dispatchEvent(new Event("pointerdown"));
    expect(occ.isLayerHidden()).toBe(false);
    expect(document.documentElement.classList.contains("layer-vanishing")).toBe(false);

    // 命令不可用后不再轮询（避免每次复核一条 IPC 失败）。
    const calls = (state.invoke as unknown as { mock: { calls: unknown[] } }).mock.calls.length;
    await vi.advanceTimersByTimeAsync(fade.RESYNC_INTERVAL_MS * 2);
    expect((state.invoke as unknown as { mock: { calls: unknown[] } }).mock.calls.length).toBe(calls);
    warn.mockRestore();
    fade.__resetLayerFadeForTest();
  });

  it("代际闸：查询在飞期间 fade-in 后到达的旧「隐藏」响应被丢弃（P3）", async () => {
    // 安装期查询：Rust 侧就报「可见」，本窗对齐为可见态。
    let resolveQuery!: (v: boolean | null) => void;
    let calls = 0;
    state.invoke = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return true;
      // 第二次（15s 复核）挂起，由测试显式 resolve —— 模拟查询"在飞"。
      return new Promise<boolean | null>((res) => {
        resolveQuery = res;
      });
    });
    const { fade, occ } = await load();
    fade.installLayerFade();
    await flush();
    expect(occ.isLayerHidden()).toBe(false);

    // 隐藏：fade-out 落地（代际推进）。
    state.handlers.get("layer:fade-out")?.();
    expect(occ.isLayerHidden()).toBe(true);
    expect(document.documentElement.classList.contains("layer-vanishing")).toBe(true);

    // 隐藏期复核发起查询（响应此刻还在飞）。
    await vi.advanceTimersByTimeAsync(fade.RESYNC_INTERVAL_MS);
    await flush();
    expect(calls).toBe(2);

    // 查询在飞期间窗口被重新 show：fade-in 落地，层恢复可见。
    state.handlers.get("layer:fade-in")?.();
    expect(occ.isLayerHidden()).toBe(false);
    expect(document.documentElement.classList.contains("layer-vanishing")).toBe(false);

    // 旧响应此刻才到达（它描述的是 show 之前的隐藏态）：必须被代际闸丢弃，
    // 否则会把刚 show 的层重新挂上冻结类、隐形但可交互直到下一次复核。
    resolveQuery(false);
    await flush();
    expect(occ.isLayerHidden()).toBe(false);
    expect(occ.isOccluded()).toBe(false);
    expect(document.documentElement.classList.contains("layer-vanishing")).toBe(false);
    fade.__resetLayerFadeForTest();
  });

  it("代际闸不误伤：无显隐事件时在飞查询的响应照常落地", async () => {
    let resolveQuery!: (v: boolean | null) => void;
    let calls = 0;
    state.invoke = vi.fn(async () => {
      calls += 1;
      if (calls === 1) return true; // 安装期：可见
      return new Promise<boolean | null>((res) => {
        resolveQuery = res;
      });
    });
    const { fade, occ } = await load();
    fade.installLayerFade();
    await flush();

    // 隐藏后发起复核，期间没有任何显隐事件：响应必须生效（自愈路径不能哑火）。
    state.handlers.get("layer:fade-out")?.();
    await vi.advanceTimersByTimeAsync(fade.RESYNC_INTERVAL_MS);
    await flush();
    resolveQuery(true);
    await flush();
    expect(occ.isLayerHidden()).toBe(false);
    expect(document.documentElement.classList.contains("layer-vanishing")).toBe(false);
    fade.__resetLayerFadeForTest();
  });
});
