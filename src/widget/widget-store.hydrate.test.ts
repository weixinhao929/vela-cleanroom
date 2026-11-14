import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * M3：widget-store.hydrate 的快照投影语义。
 *
 *  - 后端有该屏快照 → 整屏采纳（覆盖启动缓存），并把权威值写回 LS 缓存；
 *  - 后端没有该屏数据 → 把启动缓存一次性迁移上去（views / 各视图
 *    instances+groups / trash / templates / dock / shelf / appdock / configs）；
 *  - 只有全局 appdock / widget-config 时仍迁移整屏数据（hasScreenData=false）；
 *  - 读快照失败保留启动缓存，不阻塞首帧。
 */

let snapshot: Record<string, unknown> | null = null;
let snapshotFails = false;
const calls: [string, Record<string, unknown> | undefined][] = [];

const mockInvoke = vi.fn(async (cmd: string, args?: Record<string, unknown>): Promise<unknown> => {
  calls.push([cmd, args]);
  if (cmd === "layout_snapshot") {
    if (snapshotFails) throw new Error("ipc down");
    return snapshot;
  }
  if (cmd === "layout_apply_instances" || cmd === "layout_apply_groups") {
    return {
      revision: 1,
      instances: args?.upserts ?? [],
      groups: args?.upserts ?? []
    };
  }
  if (cmd === "layout_set_shelf") return { revision: 1, presence: { bottom: true, top: false } };
  return { revision: 1 };
});

vi.mock("../lib/tauri", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../lib/tauri")>();
  return {
    ...mod,
    isTauri: () => true,
    invoke: (...a: unknown[]) => (mockInvoke as unknown as (...x: unknown[]) => unknown)(...(a as [string]))
  };
});

const LAYOUT_KEY = "focus-desk.screen.0.widgets.home.v1";
const GROUPS_KEY = "focus-desk.screen.0.groups.home.v1";
const VIEWS_KEY = "focus-desk.screen.0.widgets.views.v1";
const inst = (id: string, z = 1) => ({ id, type: "clock", x: 0, y: 0, w: 200, h: 100, z });
const group = (id: string) => ({ id, x: 0, y: 0, w: 400, h: 200, z: 3, memberIds: ["w1", "w2"], activeId: "w1" });
const flush = () => new Promise<void>((r) => setTimeout(r, 0));

async function loadModule() {
  vi.resetModules();
  return await import("./widget-store");
}

beforeEach(() => {
  window.location.hash = "";
  localStorage.clear();
  snapshot = null;
  snapshotFails = false;
  calls.length = 0;
  mockInvoke.mockClear();
});

describe("widget-store.hydrate · 后端快照投影", () => {
  it("有该屏快照 → 采纳 instances/groups/views/activeView 并写回 LS 缓存", async () => {
    snapshot = {
      revision: 4,
      screen: "0",
      hasData: true,
      hasScreenData: true,
      views: [
        { id: "home", name: "主页" },
        { id: "work", name: "工作" }
      ],
      activeView: "work",
      trash: [],
      templates: [],
      layouts: {
        work: [
          { ...inst("w1"), groupId: "g1" },
          { ...inst("w2", 2), groupId: "g1" }
        ]
      },
      groups: { work: [group("g1")] },
      dock: {
        version: 2,
        enabled: true,
        edge: "bottom",
        offset: 0.5,
        snap: "center",
        tiles: [],
        mouse: {},
        takeover: {},
        panel: {},
        alwaysOnTop: false
      },
      shelves: {},
      appDock: null,
      widgetConfigs: {}
    };
    const { useWidgetStore } = await loadModule();
    await useWidgetStore.getState().hydrate();
    await flush();

    const st = useWidgetStore.getState();
    expect(st.activeView).toBe("work");
    expect(st.instances.map((i) => i.id)).toEqual(["w1", "w2"]);
    expect(st.groups.map((g) => g.id)).toEqual(["g1"]);
    expect(st.dock.enabled).toBe(true);
    // 权威值写回启动缓存（下一窗首帧不再闪旧布局）。
    expect(JSON.parse(localStorage.getItem("focus-desk.screen.0.widgets.work.v1") ?? "null")).toHaveLength(2);
    expect(JSON.parse(localStorage.getItem(VIEWS_KEY) ?? "null")).toHaveLength(2);
    // 采纳路径不产生迁移写。
    expect(calls.some(([cmd]) => cmd === "layout_set_views")).toBe(false);
  });

  it("空权威 → 把启动缓存一次性迁移（整屏 + 全局）", async () => {
    localStorage.setItem(VIEWS_KEY, JSON.stringify([{ id: "home", name: "主页" }]));
    localStorage.setItem(
      LAYOUT_KEY,
      JSON.stringify([
        { ...inst("a"), groupId: "g1" },
        { ...inst("b"), groupId: "g1" }
      ])
    );
    localStorage.setItem(GROUPS_KEY, JSON.stringify([{ ...group("g1"), memberIds: ["a", "b"], activeId: "a" }]));
    snapshot = {
      revision: 0,
      screen: "0",
      hasData: false,
      hasScreenData: false,
      views: null,
      activeView: null,
      trash: null,
      templates: null,
      layouts: null,
      groups: null,
      dock: null,
      shelves: null,
      appDock: null,
      widgetConfigs: null
    };

    const { useWidgetStore } = await loadModule();
    await useWidgetStore.getState().hydrate();
    await flush();

    const setViews = calls.find(([cmd]) => cmd === "layout_set_views");
    expect(setViews).toBeTruthy();
    expect((setViews![1]!.views as { id: string }[]).map((v) => v.id)).toEqual(["home"]);
    const applyInstances = calls.filter(([cmd]) => cmd === "layout_apply_instances");
    expect(applyInstances).toHaveLength(1);
    expect((applyInstances[0][1]!.upserts as { id: string }[]).map((i) => i.id)).toEqual(["a", "b"]);
    expect(calls.some(([cmd]) => cmd === "layout_apply_groups")).toBe(true);
    // 无全局数据时也迁移 appdock（保证换机/清缓存后清单能回到权威库）。
    expect(calls.some(([cmd]) => cmd === "layout_set_appdock")).toBe(true);
  });

  it("只有全局 appdock → 仍迁移整屏数据，但不覆盖全局", async () => {
    localStorage.setItem(VIEWS_KEY, JSON.stringify([{ id: "home", name: "主页" }]));
    localStorage.setItem(LAYOUT_KEY, JSON.stringify([inst("a")]));
    snapshot = {
      revision: 2,
      screen: "0",
      hasData: true,
      hasScreenData: false,
      views: null,
      activeView: null,
      trash: null,
      templates: null,
      layouts: null,
      groups: null,
      dock: null,
      shelves: null,
      appDock: { version: 1, enabled: true, items: [] },
      widgetConfigs: {}
    };

    const { useWidgetStore } = await loadModule();
    await useWidgetStore.getState().hydrate();
    await flush();

    expect(calls.some(([cmd]) => cmd === "layout_set_views")).toBe(true);
    expect(calls.some(([cmd]) => cmd === "layout_apply_instances")).toBe(true);
    expect(calls.some(([cmd]) => cmd === "layout_set_appdock")).toBe(false);
  });

  it("读快照失败 → 保留启动缓存，hydrate resolve 不阻塞首帧", async () => {
    localStorage.setItem(LAYOUT_KEY, JSON.stringify([inst("boot")]));
    snapshotFails = true;
    const { useWidgetStore } = await loadModule();
    await expect(useWidgetStore.getState().hydrate()).resolves.toBeUndefined();
    expect(useWidgetStore.getState().instances.map((i) => i.id)).toEqual(["boot"]);
  });
});
