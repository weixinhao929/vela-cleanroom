import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  invokeMock: vi.fn(async (_cmd: string, _args?: unknown): Promise<unknown> => null),
  toastMock: vi.fn((_text: string, _kind?: string) => undefined)
}));

vi.mock("./tauri", async (importOriginal) => {
  const mod = await importOriginal<typeof import("./tauri")>();
  return {
    ...mod,
    isTauri: vi.fn(() => true),
    invoke: (cmd: string, args?: unknown) => h.invokeMock(cmd, args)
  };
});

vi.mock("../components/ToastHost", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../components/ToastHost")>();
  return { ...mod, showToast: (text: string, kind?: string) => h.toastMock(text, kind) };
});

import {
  flushPreference,
  resetPreferenceChainsForTests,
  usePreferenceActuator,
  type PreferenceTarget
} from "./preference-actuator";
import { AUTOSTART_TARGET, DESKTOP_ICONS_TARGET, applySystemPreferences } from "./system-prefs";
import { isTauri } from "./tauri";
import { useSettingsStore } from "../store/settings-store";

/** invoke 调用里筛选某条命令（参数原样返回）。 */
const callsOf = (cmd: string) => h.invokeMock.mock.calls.filter(([c]) => c === cmd);
const setGeneral = (patch: { launchOnStartup?: boolean; showDesktopIcons?: boolean }) =>
  act(() => {
    useSettingsStore.setState((s) => ({ general: { ...s.general, ...patch } }));
  });

const presetTarget = (apply: PreferenceTarget<string>["apply"], over: Partial<PreferenceTarget<string>> = {}) =>
  ({
    id: "test-preset",
    select: (s) => s.preset,
    apply,
    ...over
  }) satisfies PreferenceTarget<string>;

describe("preference-actuator", () => {
  beforeEach(() => {
    resetPreferenceChainsForTests();
    vi.mocked(isTauri).mockReturnValue(true);
    useSettingsStore.setState({ preset: "default" });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("挂载即下发，值变化再下发", async () => {
    const apply = vi.fn(async () => {});
    renderHook(() => usePreferenceActuator(presetTarget(apply)));
    await waitFor(() => expect(apply).toHaveBeenCalledWith("default", expect.anything()));

    useSettingsStore.setState({ preset: "retro" });
    await waitFor(() => expect(apply).toHaveBeenLastCalledWith("retro", expect.anything()));
  });

  it("debounce：窗口内连续变化只发末值", async () => {
    vi.useFakeTimers();
    const apply = vi.fn(async () => {});
    renderHook(() => usePreferenceActuator(presetTarget(apply, { debounceMs: 300 })));
    expect(apply).not.toHaveBeenCalled();

    vi.advanceTimersByTime(200);
    useSettingsStore.setState({ preset: "retro" });
    await vi.advanceTimersByTimeAsync(299);
    expect(apply).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenLastCalledWith("retro", expect.anything());
  });

  it("同一目标的在途下发串行排队", async () => {
    const resolvers: Array<() => void> = [];
    const apply = vi.fn(
      (_v: string, _ctx: import("./preference-actuator").PreferenceApplyContext) =>
        new Promise<void>((resolve) => {
          resolvers.push(resolve);
        })
    );
    renderHook(() => usePreferenceActuator(presetTarget(apply)));
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));

    useSettingsStore.setState({ preset: "retro" });
    useSettingsStore.setState({ preset: "custom" });
    await new Promise((r) => setTimeout(r, 0));
    expect(apply).toHaveBeenCalledTimes(1);

    resolvers[0]();
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(2));
    expect(apply.mock.calls[1][0]).toBe("custom");
  });

  it("值变化后在途任务的 isCurrent 变为 false", async () => {
    const contexts: Array<{ isCurrent: () => boolean }> = [];
    const apply = vi.fn(async (_v: string, ctx: { isCurrent: () => boolean }) => {
      contexts.push(ctx);
    });
    renderHook(() => usePreferenceActuator(presetTarget(apply)));
    await waitFor(() => expect(contexts).toHaveLength(1));
    expect(contexts[0].isCurrent()).toBe(true);

    useSettingsStore.setState({ preset: "retro" });
    await waitFor(() => expect(contexts).toHaveLength(2));
    expect(contexts[0].isCurrent()).toBe(false);
  });

  it("shouldRun 为假时不下发", async () => {
    const apply = vi.fn(async () => {});
    renderHook(() => usePreferenceActuator(presetTarget(apply, { shouldRun: () => false })));
    await new Promise((r) => setTimeout(r, 0));
    expect(apply).not.toHaveBeenCalled();
  });

  it("非 Tauri 环境不下发", async () => {
    vi.mocked(isTauri).mockReturnValue(false);
    const apply = vi.fn(async () => {});
    renderHook(() => usePreferenceActuator(presetTarget(apply)));
    await new Promise((r) => setTimeout(r, 0));
    expect(apply).not.toHaveBeenCalled();
  });

  it("失败交给 onFailure；未提供时 console.warn", async () => {
    const onFailure = vi.fn();
    const apply = vi.fn(async () => {
      throw new Error("boom");
    });
    renderHook(() => usePreferenceActuator(presetTarget(apply, { onFailure })));
    await waitFor(() => expect(onFailure).toHaveBeenCalledTimes(1));

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    renderHook(() => usePreferenceActuator(presetTarget(apply)));
    await waitFor(() => expect(warn).toHaveBeenCalled());
    warn.mockRestore();
  });

  it("命令式 flushPreference 在非 Tauri 环境直接返回", async () => {
    vi.mocked(isTauri).mockReturnValue(false);
    const apply = vi.fn(async () => {});
    await flushPreference(presetTarget(apply));
    expect(apply).not.toHaveBeenCalled();
  });
});

/* S4：系统副作用（开机启动 / 桌面图标显隐）接入执行器后的三条策略——
   挂载对账（先读系统真值，一致不写）、变更串行（hook 与导入路径的
   命令式下发共用同一条链）、失败回标（系统拒绝时 store 回到真值 + 提示）。 */
describe("preference-actuator · 系统副作用项（S4）", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.mocked(isTauri).mockReturnValue(true);
    resetPreferenceChainsForTests();
    h.invokeMock.mockReset();
    h.toastMock.mockReset();
    h.invokeMock.mockImplementation(async () => null);
    useSettingsStore.setState((s) => ({ general: { ...s.general, launchOnStartup: false, showDesktopIcons: true } }));
  });

  it("开机启动：挂载对账——系统与 store 一致时不写注册表，不一致才下发", async () => {
    // 有状态的「注册表」替身：set 之后 get 读到新值（否则回读校正会把 store 回标）。
    let osAutostart = false;
    h.invokeMock.mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === "get_autostart") return osAutostart;
      if (cmd === "set_autostart") {
        osAutostart = (args as { enabled: boolean }).enabled;
        return null;
      }
      return null;
    });

    renderHook(() => usePreferenceActuator(AUTOSTART_TARGET));
    await waitFor(() => expect(callsOf("get_autostart")).toHaveLength(1));
    // store=false / 注册表=false：已一致，不发写（挂载不产生多余注册表写）。
    expect(callsOf("set_autostart")).toHaveLength(0);

    setGeneral({ launchOnStartup: true });
    await waitFor(() => expect(callsOf("set_autostart")).toHaveLength(1));
    expect(callsOf("set_autostart")[0][1]).toEqual({ enabled: true });
    expect(osAutostart).toBe(true);
    // 写入生效（回读一致）→ 不回标、不提示。
    expect(useSettingsStore.getState().general.launchOnStartup).toBe(true);
    expect(h.toastMock).not.toHaveBeenCalled();
  });

  it("开机启动：系统拒绝写入时失败回标（store 回到真值）+ 提示", async () => {
    // 注册表始终为关，且 set 被组策略拒绝。
    h.invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "get_autostart") return false;
      if (cmd === "set_autostart") throw new Error("denied by policy");
      return null;
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      renderHook(() => usePreferenceActuator(AUTOSTART_TARGET));
      await waitFor(() => expect(callsOf("get_autostart").length).toBeGreaterThan(0));

      setGeneral({ launchOnStartup: true });
      // 回标：界面不能停在「已开」（store 回到注册表真值 false）。
      await waitFor(() => expect(useSettingsStore.getState().general.launchOnStartup).toBe(false));
      expect(h.toastMock).toHaveBeenCalledWith("开机启动设置失败", "error");
    } finally {
      warn.mockRestore();
    }
  });

  it("桌面图标：先读后写——已一致时绝不调用切换命令（0x7402 是 toggle）", async () => {
    // 有状态的「explorer」替身：set_desktop_icons 是**切换**语义，不是赋值。
    let osIconsShown = true;
    h.invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "get_desktop_icons") return osIconsShown;
      if (cmd === "set_desktop_icons") {
        osIconsShown = !osIconsShown;
        return null;
      }
      return null;
    });
    renderHook(() => usePreferenceActuator(DESKTOP_ICONS_TARGET));
    await waitFor(() => expect(callsOf("get_desktop_icons")).toHaveLength(1));
    // store 默认 true、系统也「已显示」→ 一致，不得调用切换命令。
    expect(callsOf("set_desktop_icons")).toHaveLength(0);

    // 用户隐藏图标（store false）→ 只有这时才发一次切换。
    setGeneral({ showDesktopIcons: false });
    await waitFor(() => expect(callsOf("set_desktop_icons")).toHaveLength(1));
    expect(callsOf("set_desktop_icons")[0][1]).toEqual({ show: false });
    expect(osIconsShown).toBe(false);
    expect(useSettingsStore.getState().general.showDesktopIcons).toBe(false);
    expect(h.toastMock).not.toHaveBeenCalled();
  });

  it("变更串行：hook 的在途下发与导入路径的命令式下发排在同一条链上", async () => {
    let openFirstWrite = () => {};
    const firstWrite = new Promise<void>((resolve) => {
      openFirstWrite = resolve;
    });
    let osAutostart = false;
    let writes = 0;
    let reads = 0;
    h.invokeMock.mockImplementation(async (cmd: string, args?: unknown) => {
      if (cmd === "get_autostart") {
        reads += 1;
        return osAutostart;
      }
      if (cmd === "get_desktop_icons") return true;
      if (cmd === "set_autostart") {
        writes += 1;
        if (writes === 1) await firstWrite; // 第一条链路卡在写入上
        osAutostart = (args as { enabled: boolean }).enabled;
        return null;
      }
      return null;
    });

    renderHook(() => usePreferenceActuator(AUTOSTART_TARGET));
    await waitFor(() => expect(reads).toBe(1)); // 挂载对账

    // 钩子的下发卡在 write 上（读到真值 false → 需要写）。
    setGeneral({ launchOnStartup: true });
    await waitFor(() => expect(writes).toBe(1));
    expect(reads).toBe(2);

    // 导入路径此刻命令式下发：必须排在同一条链上，读都不许发车。
    const flushed = applySystemPreferences();
    await new Promise((r) => setTimeout(r, 0));
    expect(reads).toBe(2);

    openFirstWrite();
    await flushed;
    // 排队的那次才读到真值：已是 true → 不再重复写（对账的意义）。
    expect(reads).toBe(4);
    expect(writes).toBe(1);
    expect(useSettingsStore.getState().general.launchOnStartup).toBe(true);
    expect(h.toastMock).not.toHaveBeenCalled();
  });

  it("applySystemPreferences 在浏览器预览下不下发", async () => {
    vi.mocked(isTauri).mockReturnValue(false);
    await applySystemPreferences();
    expect(h.invokeMock).not.toHaveBeenCalled();
  });
});
