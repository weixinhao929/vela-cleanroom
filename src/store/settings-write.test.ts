import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SETTINGS_WRITE_POLICY,
  defaultTaskbarSettings,
  resetPrefsWriterForTests,
  useSettingsStore,
  type SettingsSetterName,
  type SettingsWritePolicy,
  type ThemeMode,
  type ThemePreset
} from "./settings-store";
import type { PrefsPatch } from "../lib/prefs/types";
import { applyPrefsPatch } from "../lib/prefs/patch";
import { SHORTCUT_ACTIONS } from "../lib/shortcuts";

/**
 * R4-03「设置写入漏斗」契约回归（M2 改写）。
 *
 * 观测对象从 localStorage 换成 prefs 端口：setter 的唯一收口仍由
 * `commitSettings` 承担，但落盘语义变成「叶子补丁 → SQLite 权威」：
 *  - 首次写（权威为空）走 `prefs_migrate` 整包；
 *  - 后续写走 `prefs_apply` 叶子补丁；
 *  - transient setter 零 IPC；
 *  - immediate 同步发起、debounced 350ms 尾随。
 */

type WriteCall = { cmd: "prefs_apply" | "prefs_migrate"; patch?: PrefsPatch; settings?: Record<string, unknown> };

let dbSettings: Record<string, unknown> | null = null;
let revision = 0;
const writeCalls: WriteCall[] = [];
const ipcCalls: [string, unknown][] = [];

const invokeMock = vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
  ipcCalls.push([cmd, args]);
  if (cmd === "prefs_snapshot") return { revision, settings: dbSettings };
  if (cmd === "prefs_apply") {
    const patch = args?.patch as PrefsPatch;
    writeCalls.push({ cmd, patch });
    dbSettings = applyPrefsPatch(dbSettings ?? {}, patch);
    revision += 1;
    return { revision, settings: dbSettings };
  }
  if (cmd === "prefs_migrate") {
    const settings = args?.settings as Record<string, unknown>;
    writeCalls.push({ cmd, settings });
    if (!dbSettings) {
      dbSettings = settings;
      revision += 1;
    }
    return { revision, settings: dbSettings };
  }
  return undefined;
});

vi.mock("../lib/tauri", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../lib/tauri")>();
  return {
    ...mod,
    isTauri: () => true,
    invoke: (cmd: string, args?: unknown) => invokeMock(cmd, args as Record<string, unknown> | undefined)
  };
});

const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

/** 落盘写入次数（首写迁移 + 后续补丁）。 */
const writes = (): number => writeCalls.length;

/** 把一次写入还原成「写入后的权威快照」供断言。 */
function snapshotOf(call: WriteCall): Record<string, unknown> | null {
  if (call.cmd === "prefs_migrate") return call.settings ?? null;
  return applyPrefsPatch(dbSettings ?? {}, call.patch!);
}

beforeEach(() => {
  dbSettings = null;
  revision = 0;
  writeCalls.length = 0;
  ipcCalls.length = 0;
  invokeMock.mockClear();
  vi.useFakeTimers();
  resetPrefsWriterForTests();
  const st = useSettingsStore.getState();
  useSettingsStore.setState({
    preset: "default",
    themeMode: "system",
    floatingThemeMode: "follow",
    settingsOpen: false,
    settingsPage: "style",
    general: { ...st.general, taskbar: defaultTaskbarSettings() }
  });
});

afterEach(async () => {
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(1_000);
  await settle();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("三类写策略的可观测行为", () => {
  it("immediate：setter 返回前已发起写，补丁来自 apply 之后的状态", async () => {
    useSettingsStore.getState().setThemeMode("dark");
    expect(writes()).toBe(1);
    await settle();
    expect(snapshotOf(writeCalls[0])?.themeMode).toBe("dark");
    expect(writes()).toBe(1);
  });

  it("debounced：拖动期间零写，窗口末尾合并成一次且落末值", async () => {
    const s = useSettingsStore.getState();
    s.setZoom(110);
    await vi.advanceTimersByTimeAsync(100);
    s.setZoom(120);
    await vi.advanceTimersByTimeAsync(100);
    s.setZoom(130);

    expect(writes()).toBe(0);
    await vi.advanceTimersByTimeAsync(349);
    expect(writes()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(writes()).toBe(1);
    expect(snapshotOf(writeCalls[0])?.zoom).toBe(130);
  });

  it("transient：只改内存，零 IPC、也不进快照", async () => {
    const s = useSettingsStore.getState();
    s.setSettingsOpen(true);
    s.setSettingsPage("general");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(writes()).toBe(0);
    expect(useSettingsStore.getState().settingsOpen).toBe(true);
    expect(useSettingsStore.getState().settingsPage).toBe("general");

    useSettingsStore.getState().setThemeMode("light");
    await settle();
    const snap = snapshotOf(writeCalls[0]);
    expect(snap).not.toHaveProperty("settingsOpen");
    expect(snap).not.toHaveProperty("settingsPage");
  });
});

describe("漏斗不吞掉各 setter 原有的前置语义", () => {
  it("非法入参仍在漏斗之前早退：零写", async () => {
    const s = useSettingsStore.getState();
    s.setPreset("bogus" as unknown as ThemePreset);
    s.setThemeMode("sepia" as unknown as ThemeMode);
    s.setPrimaryColor("not-a-color");
    s.setWidgetBackground("url(x)");
    s.setFont("");
    s.pushRecentWallpaper("");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(writes()).toBe(0);
  });

  it("清洗仍在漏斗之前生效：状态里落的是归一后的值", async () => {
    const s = useSettingsStore.getState();
    s.setPrimaryColor("#ABC");
    s.setZoom(999);
    await vi.advanceTimersByTimeAsync(1_000);
    await settle();

    expect(useSettingsStore.getState().primaryColor).toBe("#aabbcc");
    expect(useSettingsStore.getState().zoom).toBe(160);
    expect(writes()).toBe(1);
  });

  it("setExtra 的 after 仍然「先落盘、后推 Rust」", async () => {
    useSettingsStore.getState().setExtra({ netSpeedAlertMbps: 12 });
    vi.useRealTimers();
    for (let i = 0; i < 100 && !ipcCalls.some(([cmd]) => cmd === "set_net_alerts"); i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const push = ipcCalls.find(([cmd]) => cmd === "set_net_alerts");
    expect(push?.[1]).toMatchObject({ speedMbps: 12 });
    const writeIndex = ipcCalls.findIndex(([cmd]) => cmd.startsWith("prefs_"));
    const pushIndex = ipcCalls.findIndex(([cmd]) => cmd === "set_net_alerts");
    expect(writeIndex).toBeGreaterThanOrEqual(0);
    expect(pushIndex).toBeGreaterThan(writeIndex);
  });
});

/* ------------------------------------------------------------------ */
/* 契约表：键集穷举 + 逐 setter 实跑                                     */
/* ------------------------------------------------------------------ */

/** 每个 setter 的一次「有效调用」：入参必须真能改到值（早退的 setter 不落盘）。 */
const DRIVERS: { [K in SettingsSetterName]: () => void } = {
  setPreset: () => useSettingsStore.getState().setPreset("retro"),
  setThemeMode: () => useSettingsStore.getState().setThemeMode("dark"),
  setFloatingThemeMode: () => useSettingsStore.getState().setFloatingThemeMode("light"),
  setCustomColors: () => useSettingsStore.getState().setCustomColors({ dark: { bg: "#0a0b0c" } }),
  setWallpaperFolder: () => useSettingsStore.getState().setWallpaperFolder("C:/wallpapers"),
  pushRecentWallpaper: () => useSettingsStore.getState().pushRecentWallpaper("C:/wallpapers/a.png"),
  setPrimaryColor: () => useSettingsStore.getState().setPrimaryColor("#336699"),
  setZoom: () => useSettingsStore.getState().setZoom(120),
  setFont: () => useSettingsStore.getState().setFont("Serif"),
  setFontSize: () => useSettingsStore.getState().setFontSize(110),
  setWidgetBackground: () => useSettingsStore.getState().setWidgetBackground("#123456"),
  setWidgetOpacity: () => useSettingsStore.getState().setWidgetOpacity(70),
  setCornerRadius: () => useSettingsStore.getState().setCornerRadius(18),
  setSpacing: () => useSettingsStore.getState().setSpacing(20),
  setBlur: () => useSettingsStore.getState().setBlur(40),
  setSettingsWindowOpacity: () => useSettingsStore.getState().setSettingsWindowOpacity(90),
  setSettingsOpen: () => useSettingsStore.getState().setSettingsOpen(true),
  setSettingsPage: () => useSettingsStore.getState().setSettingsPage("general"),
  setGeneral: () => useSettingsStore.getState().setGeneral({ language: "English" }),
  setGeneralDebounced: () =>
    useSettingsStore.getState().setGeneralDebounced({ superPanel: { enabled: true, durationMs: 700 } }),
  setTaskbar: () => useSettingsStore.getState().setTaskbar({ enabled: true }),
  setTaskbarOverride: () => useSettingsStore.getState().setTaskbarOverride("DISPLAY#1", { enabled: true }),
  setExtra: () => useSettingsStore.getState().setExtra({ recycleRetentionDays: 40 }),
  setExtraDebounced: () => useSettingsStore.getState().setExtraDebounced({ recycleRetentionDays: 41 }),
  setNotifications: () => useSettingsStore.getState().setNotifications({ pomodoroEnabled: false }),
  setShortcut: () => useSettingsStore.getState().setShortcut(SHORTCUT_ACTIONS[0], "Ctrl+Shift+F9"),
  setShortcuts: () => useSettingsStore.getState().setShortcuts({ [SHORTCUT_ACTIONS[0]]: "Ctrl+Shift+F10" }),
  setAppShortcut: () => useSettingsStore.getState().setAppShortcut("view-1", { enabled: false }),
  resetPrimaryColor: () => useSettingsStore.getState().resetPrimaryColor(),
  resetWidgetBackground: () => useSettingsStore.getState().resetWidgetBackground()
};

/** 按声明的策略断言写入次数（immediate / debounced / transient）。 */
async function expectPolicyWrites(policy: SettingsWritePolicy): Promise<void> {
  if (policy === "immediate") {
    expect(writes()).toBe(1);
    await settle();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(writes()).toBe(1);
    return;
  }
  if (policy === "debounced") {
    expect(writes()).toBe(0);
    await vi.advanceTimersByTimeAsync(349);
    expect(writes()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(writes()).toBe(1);
    return;
  }
  expect(writes()).toBe(0);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(writes()).toBe(0);
}

describe("SETTINGS_WRITE_POLICY 契约表", () => {
  it("表键与 store 上的 setter 全等（新增 setter 忘登记策略即红）", () => {
    const state = useSettingsStore.getState() as unknown as Record<string, unknown>;
    const setterKeys = Object.keys(state)
      .filter((k) => typeof state[k] === "function")
      .sort();

    expect(setterKeys).toEqual(Object.keys(SETTINGS_WRITE_POLICY).sort());
  });

  it("驱动表覆盖全部 setter（新增 setter 必须补一次有效调用）", () => {
    expect(Object.keys(DRIVERS).sort()).toEqual(Object.keys(SETTINGS_WRITE_POLICY).sort());
  });

  it("表键类型由 SettingsState 的函数叶推导（双向包含，编译期即穷举）", () => {
    type TableKey = keyof typeof SETTINGS_WRITE_POLICY;
    const sameSet: [TableKey] extends [SettingsSetterName]
      ? [SettingsSetterName] extends [TableKey]
        ? true
        : false
      : false = true;
    expect(sameSet).toBe(true);
  });

  it("新增 setter 的接入范式（示例，不新增真实字段）", () => {
    const policyOf = (name: SettingsSetterName): SettingsWritePolicy => SETTINGS_WRITE_POLICY[name];
    expect(policyOf("setZoom")).toBe("debounced");
    expect(policyOf("setThemeMode")).toBe("immediate");
    expect(policyOf("setSettingsOpen")).toBe("transient");
  });
});

describe("逐 setter：实际写入行为 = 声明策略", () => {
  for (const name of Object.keys(SETTINGS_WRITE_POLICY) as SettingsSetterName[]) {
    it(`${name} → ${SETTINGS_WRITE_POLICY[name]}`, async () => {
      DRIVERS[name]();
      await expectPolicyWrites(SETTINGS_WRITE_POLICY[name]);
    });
  }
});
