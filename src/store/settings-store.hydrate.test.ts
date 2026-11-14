import { beforeEach, describe, expect, it, vi } from "vitest";
import { applyPrefsPatch } from "../lib/prefs/patch";
import type { PrefsPatch } from "../lib/prefs/types";
import { SETTINGS_PERSIST_FIELDS } from "../domain/settings-schema";
import { PREFS_PENDING_KEY } from "../lib/storage-keys";

/**
 * M2：设置权威在 SQLite，`hydrateSettingsFromBackend` 拉快照并投影。
 *
 * 覆盖：
 *  - 有权威 → 整包采纳（覆盖启动缓存），零写；
 *  - 无权威 + 旧 localStorage 缓存 → 一次性整包迁移（prefs_migrate）；
 *  - 无权威 + 无缓存 → 保持默认值、不写库；
 *  - 水合等待期间的本地编辑不丢：重放到权威之上并补发补丁；
 *  - 恢复/重置闸门挂起期间不写；
 *  - 损坏的启动缓存被隔离，DB 好副本不被默认值反杀；
 *  - `state:prefs` 事件到达后只应用更新的 revision。
 */

let dbSettings: Record<string, unknown> | null = null;
let revision = 0;
let applyCalls: PrefsPatch[] = [];
let migrateCalls: Record<string, unknown>[] = [];
let snapshotGate: Promise<void> | null = null;
/** 模拟空库 + 非空 updateEndpoint：迁移闸门只放行设置窗 / primary widget。 */
let migrateDenied = false;
let prefsListeners: ((event: { payload: { revision: number; settings: Record<string, unknown> | null } }) => void)[] =
  [];

const mockInvoke = vi.fn(async (cmd: string, args?: Record<string, unknown>): Promise<unknown> => {
  if (cmd === "prefs_snapshot") {
    if (snapshotGate) await snapshotGate;
    return { revision, settings: dbSettings };
  }
  if (cmd === "prefs_apply") {
    const patch = args?.patch as PrefsPatch;
    applyCalls.push(patch);
    dbSettings = applyPrefsPatch(dbSettings ?? {}, patch);
    revision += 1;
    return { revision, settings: dbSettings };
  }
  if (cmd === "prefs_migrate") {
    const incoming = args?.settings as Record<string, unknown>;
    migrateCalls.push(incoming);
    if (migrateDenied) throw new Error("untrusted window");
    if (!dbSettings) {
      dbSettings = incoming;
      revision += 1;
    }
    return { revision, settings: dbSettings };
  }
  return null;
});

vi.mock("../lib/tauri", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../lib/tauri")>();
  return {
    ...mod,
    isTauri: () => true,
    invoke: (...a: unknown[]) => (mockInvoke as unknown as (...x: unknown[]) => unknown)(...(a as [string]))
  };
});

vi.mock("@tauri-apps/api/event", () => ({
  listen: async (_event: string, handler: (e: { payload: unknown }) => void) => {
    prefsListeners.push(handler as never);
    return () => {
      prefsListeners = [];
    };
  }
}));

async function loadModule() {
  vi.resetModules();
  prefsListeners = [];
  return await import("./settings-store");
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const LS_KEY = "focus-desk.settings.v1";

const GOOD_DB_SNAPSHOT = {
  preset: "terminal",
  themeMode: "dark",
  primaryColor: "#123456",
  zoom: 125,
  cornerRadius: 8,
  spacing: 24,
  general: { language: "English", launchOnStartup: true },
  extra: { updateEndpoint: "https://updates.example.com" }
};

beforeEach(() => {
  localStorage.clear();
  dbSettings = null;
  revision = 0;
  applyCalls = [];
  migrateCalls = [];
  snapshotGate = null;
  migrateDenied = false;
  vi.clearAllMocks();
});

describe("hydrateSettingsFromBackend 权威方向", () => {
  it("有权威快照 → 整包采纳并覆盖陈旧的启动缓存，零写", async () => {
    localStorage.setItem(LS_KEY, JSON.stringify({ zoom: 90 }));
    dbSettings = { ...GOOD_DB_SNAPSHOT };
    const { hydrateSettingsFromBackend, useSettingsStore } = await loadModule();

    await hydrateSettingsFromBackend();
    await settle();

    const s = useSettingsStore.getState();
    expect(s.preset).toBe("retro"); // 旧 terminal 预设迁移为 retro
    expect(s.themeMode).toBe("dark");
    expect(s.primaryColor).toBe("#123456");
    expect(s.zoom).toBe(125); // DB 胜出，启动缓存 90 被覆盖
    expect(s.general.language).toBe("English");
    expect(s.extra.updateEndpoint).toBe("https://updates.example.com");
    expect(applyCalls).toEqual([]);
    expect(migrateCalls).toEqual([]);
    // 启动缓存被刷新为权威快照（下一窗首帧不再闪旧主题）。
    const cached = JSON.parse(localStorage.getItem(LS_KEY) ?? "null");
    expect(cached.zoom).toBe(125);
    expect(cached.primaryColor).toBe("#123456");
  });

  it("无权威 + 旧 localStorage 缓存 → 一次性整包迁移（prefs_migrate），不逐叶写", async () => {
    localStorage.setItem(LS_KEY, JSON.stringify({ zoom: 111, preset: "terminal" }));
    const { hydrateSettingsFromBackend, useSettingsStore } = await loadModule();

    await hydrateSettingsFromBackend();
    await settle();

    expect(useSettingsStore.getState().zoom).toBe(111);
    expect(migrateCalls).toHaveLength(1);
    expect(migrateCalls[0].zoom).toBe(111);
    expect(migrateCalls[0].preset).toBe("retro");
    expect(migrateCalls[0].general).toBeTypeOf("object"); // 整包，不是单叶
    expect(applyCalls).toEqual([]);
    expect(dbSettings?.zoom).toBe(111);
  });

  it("空库迁移被闸门拒绝（非空 updateEndpoint）→ 保留启动缓存，等 primary 权威事件再采纳", async () => {
    localStorage.setItem(LS_KEY, JSON.stringify({ zoom: 111, extra: { updateEndpoint: "https://u.example" } }));
    migrateDenied = true;
    const { hydrateSettingsFromBackend, useSettingsStore } = await loadModule();

    await hydrateSettingsFromBackend();
    await settle();
    // 迁移被拒不是持久化失败：启动缓存继续投影，库保持空。
    expect(useSettingsStore.getState().zoom).toBe(111);
    expect(dbSettings).toBeNull();

    // primary 完成迁移后广播整包权威：等待中的窗口采纳并清除挂起态。
    dbSettings = { zoom: 130, preset: "default", themeMode: "system" };
    revision += 1;
    await sleep(0);
    for (const listen of prefsListeners) listen({ payload: { revision, settings: dbSettings } });
    await settle();
    expect(useSettingsStore.getState().zoom).toBe(130);
  });

  it("全新安装（无权威、无缓存）→ 保持默认值，不写库", async () => {
    const { hydrateSettingsFromBackend, useSettingsStore } = await loadModule();
    await hydrateSettingsFromBackend();
    await settle();

    expect(useSettingsStore.getState().zoom).toBe(100);
    expect(migrateCalls).toEqual([]);
    expect(applyCalls).toEqual([]);
    expect(dbSettings).toBeNull();
  });

  it("水合等待期间的本地编辑不丢：重放到权威之上并补发补丁", async () => {
    dbSettings = { zoom: 100, preset: "default", themeMode: "system" };
    let release!: () => void;
    snapshotGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { hydrateSettingsFromBackend, useSettingsStore } = await loadModule();

    const pending = hydrateSettingsFromBackend();
    useSettingsStore.getState().setZoom(140); // 快照未到前的本地编辑（写被水合门挡住）
    release();
    await pending;
    await settle();

    expect(useSettingsStore.getState().zoom).toBe(140);
    await vi.waitFor(() => expect(dbSettings?.zoom).toBe(140));
    expect(applyCalls.some((p) => p.set.some((op) => op.path.join(".") === "zoom" && op.value === 140))).toBe(true);
  });

  it("pagehide 落下的未同步补丁在下一次水合重放并补发", async () => {
    dbSettings = { zoom: 100, preset: "default", themeMode: "system" };
    localStorage.setItem(
      PREFS_PENDING_KEY,
      JSON.stringify({
        baseRevision: 0,
        patch: { set: [{ path: ["zoom"], value: 140 }], delete: [] }
      })
    );
    const { hydrateSettingsFromBackend, useSettingsStore } = await loadModule();

    await hydrateSettingsFromBackend();
    await settle();

    expect(useSettingsStore.getState().zoom).toBe(140);
    await vi.waitFor(() => expect(dbSettings?.zoom).toBe(140));
    expect(applyCalls.some((p) => p.set.some((op) => op.path.join(".") === "zoom" && op.value === 140))).toBe(true);
    expect(localStorage.getItem(PREFS_PENDING_KEY)).toBeNull();
  });

  it("恢复/重置闸门挂起期间 → 不写库也不写启动缓存（reload 后对齐）", async () => {
    dbSettings = { zoom: 125 };
    const { hydrateSettingsFromBackend, useSettingsStore } = await loadModule();
    const gate = await import("../lib/persist-gate");
    gate.suspendPersistence();
    try {
      await hydrateSettingsFromBackend();
      await settle();
      expect(useSettingsStore.getState().zoom).toBe(125); // 读路径不受闸门影响
      useSettingsStore.getState().setZoom(130); // 挂起窗口内的编辑丢弃待写
      await settle();
      expect(applyCalls).toEqual([]);
      expect(dbSettings?.zoom).toBe(125);
      expect(localStorage.getItem(LS_KEY)).toBeNull();
    } finally {
      gate.resumePersistence();
    }
  });

  it("启动缓存损坏 + DB 完好 → 坏键被隔离，DB 采纳后修复缓存", async () => {
    localStorage.setItem(LS_KEY, "{corrupt-not-json");
    dbSettings = { ...GOOD_DB_SNAPSHOT };
    const { hydrateSettingsFromBackend, useSettingsStore } = await loadModule();

    await hydrateSettingsFromBackend();
    await settle();

    expect(useSettingsStore.getState().zoom).toBe(125);
    expect(localStorage.getItem(LS_KEY)).not.toBe("{corrupt-not-json");
    const quarantined: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(`${LS_KEY}.corrupt-`)) quarantined.push(k);
    }
    expect(quarantined).toHaveLength(1);
    expect(JSON.parse(localStorage.getItem(LS_KEY) ?? "null").zoom).toBe(125);
    expect(applyCalls).toEqual([]);
  });

  it("state:prefs 事件：只应用比已见更大的 revision", async () => {
    dbSettings = { zoom: 100 };
    const { hydrateSettingsFromBackend, useSettingsStore } = await loadModule();
    await hydrateSettingsFromBackend();
    await settle();
    await sleep(0); // 让动态 import 的 listen 注册完成
    expect(prefsListeners.length).toBe(1);

    revision += 1;
    prefsListeners[0]({ payload: { revision, settings: { zoom: 130 } } });
    expect(useSettingsStore.getState().zoom).toBe(130);

    // 旧 revision（乱序/回声）不得回滚。
    prefsListeners[0]({ payload: { revision: revision - 1, settings: { zoom: 90 } } });
    expect(useSettingsStore.getState().zoom).toBe(130);
  });
});

describe("持久化字段清单", () => {
  it("启动缓存包含全部 SETTINGS_PERSIST_FIELDS（含 floatingThemeMode），不含瞬态字段", async () => {
    dbSettings = { zoom: 100 };
    const { hydrateSettingsFromBackend } = await loadModule();
    await hydrateSettingsFromBackend();
    await settle();
    const snap = JSON.parse(localStorage.getItem(LS_KEY) ?? "null");
    expect(snap).not.toBeNull();
    for (const field of SETTINGS_PERSIST_FIELDS) expect(snap, field).toHaveProperty(field);
    expect(snap).not.toHaveProperty("settingsOpen");
    expect(snap).not.toHaveProperty("settingsPage");
  });
});
