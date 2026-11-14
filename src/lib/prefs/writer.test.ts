import { beforeEach, describe, expect, it, vi } from "vitest";
import { applyPrefsPatch } from "./patch";
import { PREFS_PENDING_KEY } from "../storage-keys";
import type { PrefsPatch, PrefsSnapshot } from "./types";
import { createPrefsWriter } from "./writer";

/**
 * 设置复制状态机（`lib/prefs/writer`）的专项测试。
 *
 * 它是设置落盘的唯一写路径：漏接一处就是「设置静默不落盘」——UI 正常、重启
 * 回档、没有报错。所以这里不测投影细节（那些由 settings-store 的用例覆盖），
 * 只钉死四条协议：
 *  1. 只发叶子补丁（首写走 migrate，此后是 `基线 → 当前` 的 diff）；
 *  2. 未水合 / 权威未知时一律不写（不猜权威）；
 *  3. 迁移被拒 → 等权威；等待期编辑不丢，权威到达后补发；
 *  4. 写失败上报但基线不推进 → 下一次编辑把失败叶子一并带上；
 *  5. pagehide 落下的补丁在下一次水合重放并补发。
 */

const h = vi.hoisted(() => ({
  dbSettings: null as Record<string, unknown> | null,
  revision: 0,
  snapshotError: null as Error | null,
  migrateError: null as Error | null,
  applyError: null as Error | null,
  migrateCalls: [] as Record<string, unknown>[],
  applyCalls: [] as PrefsPatch[],
  listeners: [] as ((snap: PrefsSnapshot) => void)[],
  reported: [] as { context: string; err: unknown }[],
  /** 运行模式：Tauri 走叶子补丁 + migrate 判空，浏览器 dev 走整包写。 */
  tauri: true
}));

vi.mock("./port", async () => {
  const { applyPrefsPatch: apply } = await import("./patch");
  return {
    getPrefsPort: () => ({
      kind: "ipc" as const,
      async snapshot() {
        if (h.snapshotError) throw h.snapshotError;
        return { revision: h.revision, settings: h.dbSettings };
      },
      async apply(patch: PrefsPatch) {
        h.applyCalls.push(patch);
        if (h.applyError) throw h.applyError;
        h.dbSettings = apply(h.dbSettings ?? {}, patch);
        h.revision += 1;
        return { revision: h.revision, settings: h.dbSettings };
      },
      async migrate(settings: Record<string, unknown>) {
        h.migrateCalls.push(settings);
        if (h.migrateError) throw h.migrateError;
        if (!h.dbSettings) {
          h.dbSettings = settings;
          h.revision += 1;
        }
        return { revision: h.revision, settings: h.dbSettings };
      },
      subscribe(listener: (snap: PrefsSnapshot) => void) {
        h.listeners.push(listener);
        return () => {
          const i = h.listeners.indexOf(listener);
          if (i >= 0) h.listeners.splice(i, 1);
        };
      },
      async whenReady() {
        /* 监听就绪 */
      }
    })
  };
});

vi.mock("../tauri", () => ({ isTauri: () => h.tauri }));

vi.mock("../persist-error", () => ({
  reportPersistError: (context: string) => (err: unknown) => {
    h.reported.push({ context, err });
  }
}));

/** 记录投影调用的假设置域（只认快照数据，不认 SettingsState）。 */
function makeHost(initial: Record<string, unknown>) {
  const store = {
    snapshot: { ...initial } as Record<string, unknown>,
    adopts: [] as { settings: Record<string, unknown>; overlays: PrefsPatch[] }[],
    afterAdopt: 0,
    legacy: false
  };
  return {
    store,
    host: {
      currentSnapshot: () => ({ ...store.snapshot }),
      adopt(settings: Record<string, unknown>, overlays: PrefsPatch[]) {
        store.adopts.push({ settings: { ...settings }, overlays });
        let merged = { ...settings };
        for (const patch of overlays) merged = applyPrefsPatch(merged, patch);
        store.snapshot = merged;
        return { ...settings };
      },
      applyLocal(patch: PrefsPatch) {
        store.snapshot = applyPrefsPatch(store.snapshot, patch);
      },
      hasLegacyCache: () => store.legacy,
      afterAdopt() {
        store.afterAdopt += 1;
      }
    }
  };
}

const pathsOf = (patch: PrefsPatch) => patch.set.map((op) => op.path.join("."));

beforeEach(() => {
  localStorage.clear();
  h.dbSettings = null;
  h.revision = 0;
  h.snapshotError = null;
  h.migrateError = null;
  h.applyError = null;
  h.migrateCalls = [];
  h.applyCalls = [];
  h.listeners = [];
  h.reported = [];
  h.tauri = true;
});

describe("prefs 写状态机：叶子补丁与基线", () => {
  it("有权威 → 整包采纳，零写；此后只发变化叶子", async () => {
    h.dbSettings = { zoom: 100, cornerRadius: 24 };
    const { store, host } = makeHost({ zoom: 90, cornerRadius: 24 });
    const writer = createPrefsWriter(host);

    await writer.hydrate();

    expect(store.snapshot.zoom).toBe(100); // 权威覆盖启动缓存
    expect(store.afterAdopt).toBe(1);
    expect(h.applyCalls).toEqual([]);
    expect(h.migrateCalls).toEqual([]);

    store.snapshot.zoom = 120;
    await writer.flushNow();

    expect(h.applyCalls).toHaveLength(1);
    expect(pathsOf(h.applyCalls[0])).toEqual(["zoom"]);
    expect(h.dbSettings).toEqual({ zoom: 120, cornerRadius: 24 });

    // 第二笔：基线已推进到 120，补丁里不能再带 zoom。
    store.snapshot.cornerRadius = 8;
    await writer.flushNow();
    expect(pathsOf(h.applyCalls[1])).toEqual(["cornerRadius"]);
  });

  it("未水合（首写前）不写库：不拿启动缓存猜权威", async () => {
    const { store, host } = makeHost({ zoom: 140 });
    const writer = createPrefsWriter(host);

    await writer.flushNow();

    expect(h.applyCalls).toEqual([]);
    expect(h.migrateCalls).toEqual([]);
    expect(store.snapshot.zoom).toBe(140);
  });

  it("空库 + 旧缓存 → 一次性整包迁移（不是逐叶写）", async () => {
    const { store, host } = makeHost({ zoom: 111, preset: "retro" });
    store.legacy = true;
    const writer = createPrefsWriter(host);

    await writer.hydrate();

    expect(h.migrateCalls).toHaveLength(1);
    expect(h.migrateCalls[0].zoom).toBe(111);
    expect(h.migrateCalls[0].preset).toBe("retro");
    expect(h.applyCalls).toEqual([]);
    expect(h.dbSettings).toEqual({ zoom: 111, preset: "retro" });
  });

  it("dev 基线：seedBaselineForDev 之前 synced 为空，之后首写直接 diff", async () => {
    h.tauri = false;
    const { store, host } = makeHost({ zoom: 100 });
    const writer = createPrefsWriter(host);
    store.snapshot.zoom = 130;

    writer.seedBaselineForDev();
    await writer.flushNow();

    expect(h.applyCalls).toHaveLength(1);
    expect(pathsOf(h.applyCalls[0])).toEqual(["zoom"]);
  });
});

describe("prefs 写状态机：权威等待与失败", () => {
  it("迁移被拒（untrusted window）→ 等权威；等待期编辑在权威到达后补发", async () => {
    h.migrateError = new Error("untrusted window");
    const { store, host } = makeHost({ zoom: 100, extra: { updateEndpoint: "https://u.example" } });
    store.legacy = true;
    const writer = createPrefsWriter(host);

    await writer.hydrate();
    expect(h.migrateCalls).toHaveLength(1);
    expect(store.snapshot.zoom).toBe(100); // 启动缓存继续投影

    // 等待权威期间的编辑：暂停写入，但不丢。
    store.snapshot.zoom = 140;
    await writer.flushNow();
    expect(h.applyCalls).toEqual([]);

    // primary 完成迁移后广播整包权威。
    h.dbSettings = { zoom: 100, preset: "default" };
    h.revision = 1;
    for (const listener of h.listeners) listener({ revision: 1, settings: h.dbSettings });

    expect(store.snapshot.zoom).toBe(140); // 等待期编辑叠在权威之上
    await vi.waitFor(() => expect(h.dbSettings?.zoom).toBe(140));
    expect(h.applyCalls.some((p) => pathsOf(p).includes("zoom"))).toBe(true);
  });

  it("写失败：上报但不推进基线，下一次编辑把失败叶子一并带上", async () => {
    h.dbSettings = { zoom: 100, cornerRadius: 24 };
    const { store, host } = makeHost({ zoom: 100, cornerRadius: 24 });
    const writer = createPrefsWriter(host);
    await writer.hydrate();

    h.applyError = new Error("ipc boom");
    store.snapshot.zoom = 120;
    await writer.flushNow();
    expect(h.reported).toHaveLength(1);
    expect(h.reported[0].context).toBe("settingsPrefs");
    expect(h.dbSettings?.zoom).toBe(100);

    h.applyError = null;
    store.snapshot.cornerRadius = 8;
    await writer.flushNow();

    // 基线没推进：两处改动一起补发，不留「改了一直没落盘」的叶子。
    expect(pathsOf(h.applyCalls.at(-1)!).sort()).toEqual(["cornerRadius", "zoom"]);
    expect(h.dbSettings).toEqual({ zoom: 120, cornerRadius: 8 });
  });

  it("快照读失败 → 禁止回写启动缓存；退避后重试成功即恢复写入", async () => {
    vi.useFakeTimers();
    try {
      h.snapshotError = new Error("db locked");
      h.dbSettings = { zoom: 100 };
      const { store, host } = makeHost({ zoom: 90 });
      const writer = createPrefsWriter(host);

      await writer.hydrate();
      expect(h.snapshotError).not.toBeNull();

      // N3：读失败期间绝不整包 diff 回写（否则陈旧启动缓存盖掉权威）。
      store.snapshot.zoom = 150;
      await writer.flushNow();
      expect(h.applyCalls).toEqual([]);

      // 第一次退避 = 2000ms。
      h.snapshotError = null;
      await vi.advanceTimersByTimeAsync(2000);

      // 重试水合采纳权威（100 > 启动缓存的 90），随后本窗编辑作为叶子补发。
      expect(store.snapshot.zoom).toBe(100);
      store.snapshot.zoom = 150;
      await writer.flushNow();
      expect(h.dbSettings?.zoom).toBe(150);
    } finally {
      vi.useRealTimers();
    }
  });

  it("pagehide 落下未同步补丁 → 下一次水合重放并补发", async () => {
    h.dbSettings = { zoom: 100 };
    const first = makeHost({ zoom: 100 });
    const writerA = createPrefsWriter(first.host);
    await writerA.hydrate();

    // 编辑后写库失败（WebView 销毁前 IPC 没落地），pagehide 把补丁暂存。
    h.applyError = new Error("not delivered");
    first.store.snapshot.zoom = 140;
    await writerA.flushNow();
    expect(h.reported).toHaveLength(1);
    // 失败后 dirty 已复位（基线未推进），pagehide 靠「相对基线的 diff」兜底，
    // 不再重发一次：补丁先同步落 LS，下次水合重放。
    writerA.flushBeforeUnload();
    const pending = localStorage.getItem(PREFS_PENDING_KEY);
    expect(pending).not.toBeNull();
    expect(JSON.parse(pending!).patch.set[0].path).toEqual(["zoom"]);

    // 「重启」：新窗口水合读到暂存补丁，重放到权威之上再补发。
    h.applyError = null;
    const second = makeHost({ zoom: 100 });
    const writerB = createPrefsWriter(second.host);
    await writerB.hydrate();

    expect(second.store.snapshot.zoom).toBe(140);
    await vi.waitFor(() => expect(h.dbSettings?.zoom).toBe(140));
    expect(localStorage.getItem(PREFS_PENDING_KEY)).toBeNull();
  });
});
