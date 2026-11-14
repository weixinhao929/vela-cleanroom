import { describe, expect, it, vi } from "vitest";
import { coreMock, eventMock, noopCoreMock, tauriModuleMock } from "./tauri-mock";

describe("tauri-mock 工厂", () => {
  it("coreMock：默认 invoke 返回 null，可覆盖实现", async () => {
    const core = coreMock();
    await expect(core.invoke("anything")).resolves.toBeNull();

    const custom = coreMock(async (cmd) => (cmd === "ping" ? "pong" : null));
    await expect(custom.invoke("ping")).resolves.toBe("pong");
    expect(custom.invoke).toHaveBeenCalledWith("ping");
  });

  it("noopCoreMock：与 coreMock() 等价，invoke 仍是可断言的 spy", async () => {
    const core = noopCoreMock();
    await expect(core.invoke("noop_cmd", { a: 1 })).resolves.toBeNull();
    expect(vi.isMockFunction(core.invoke)).toBe(true);
    expect(core.invoke).toHaveBeenCalledWith("noop_cmd", { a: 1 });
  });

  it("eventMock：listen 登记后 emit 回放载荷，退订后不再收到", async () => {
    const events = eventMock();
    const seen: unknown[] = [];
    const off = await events.listen("demo:event", (e) => seen.push(e.payload));

    await events.emit("demo:event", { n: 1 });
    expect(seen).toEqual([{ n: 1 }]);

    off();
    await events.emit("demo:event", { n: 2 });
    expect(seen).toEqual([{ n: 1 }]);
  });

  it("eventMock：once 只回放一次", async () => {
    const events = eventMock();
    let count = 0;
    await events.once("demo:once", () => {
      count += 1;
    });
    await events.emit("demo:once");
    await events.emit("demo:once");
    expect(count).toBe(1);
  });
});

describe("tauriModuleMock：最小替身（无 importOriginal）", () => {
  it("默认：isTauri=false、invoke 返回 null、currentWindowLabel 为 null", async () => {
    const mod = (await tauriModuleMock()) as {
      isTauri: () => boolean;
      invoke: ReturnType<typeof coreMock>["invoke"];
      currentWindowLabel: () => string | null;
    };

    expect(mod.isTauri()).toBe(false);
    await expect(mod.invoke("whatever")).resolves.toBeNull();
    expect(mod.currentWindowLabel()).toBeNull();
  });

  it("isTauri / label / invoke 均可注入，且 invoke 原样透传（保留 spy 身份）", async () => {
    const invoke = vi.fn(async (cmd: string) => (cmd === "x" ? 42 : null));
    const mod = (await tauriModuleMock({
      isTauri: true,
      label: "widget-1",
      invoke
    })) as {
      isTauri: () => boolean;
      invoke: typeof invoke;
      currentWindowLabel: () => string | null;
    };

    expect(mod.isTauri()).toBe(true);
    expect(mod.currentWindowLabel()).toBe("widget-1");
    await expect(mod.invoke("x")).resolves.toBe(42);
    expect(invoke).toHaveBeenCalledWith("x");
  });

  it("不导出非约定成员（最小替身不假装有 resolvePrimaryWidget）", async () => {
    const mod = await tauriModuleMock({ isTauri: true });
    expect("resolvePrimaryWidget" in mod).toBe(false);
    expect(Object.keys(mod).sort()).toEqual(["currentWindowLabel", "invoke", "isTauri"]);
  });

  it("extra 覆盖追加导出（如 invokeWithTimeout 改道）", async () => {
    const invokeWithTimeout = vi.fn(async () => "wrapped");
    const mod = (await tauriModuleMock({ isTauri: true, extra: { invokeWithTimeout } })) as {
      invokeWithTimeout: typeof invokeWithTimeout;
    };
    await expect(mod.invokeWithTimeout()).resolves.toBe("wrapped");
  });
});

describe("tauriModuleMock：合并原模块（等价 `{ ...mod, … }`）", () => {
  const fakeOriginal = () => ({
    isTauri: () => false,
    currentWindowLabel: () => null,
    invoke: async () => "real",
    resolvePrimaryWidget: async () => {},
    usePrimaryWidgetWindow: () => false
  });

  it("保留其余真实导出，仅覆盖 isTauri", async () => {
    const mod = (await tauriModuleMock(fakeOriginal, { isTauri: true })) as Record<string, unknown> & {
      isTauri: () => boolean;
      invoke: () => Promise<unknown>;
    };

    expect(mod.isTauri()).toBe(true);
    expect(typeof (mod as { resolvePrimaryWidget?: unknown }).resolvePrimaryWidget).toBe("function");
    // 未注入 invoke 时保留原实现（不偷偷换成 noop）
    await expect(mod.invoke()).resolves.toBe("real");
    // 未给 label 时不覆盖 currentWindowLabel
    expect((mod as unknown as { currentWindowLabel: () => unknown }).currentWindowLabel()).toBeNull();
  });

  it("合并模式下给 label / invoke 才覆盖", async () => {
    const invoke = vi.fn(async () => "overridden");
    const mod = (await tauriModuleMock(fakeOriginal, {
      isTauri: false,
      label: "settings",
      invoke
    })) as { currentWindowLabel: () => string | null; invoke: typeof invoke };

    expect(mod.currentWindowLabel()).toBe("settings");
    await expect(mod.invoke()).resolves.toBe("overridden");
  });

  it("合并模式不导出原模块没有的成员", async () => {
    const mod = await tauriModuleMock(fakeOriginal, { isTauri: false });
    expect("somethingElse" in mod).toBe(false);
  });
});
