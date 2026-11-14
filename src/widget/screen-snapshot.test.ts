/**
 * 设置导出/导入的跨屏布局快照（exportScreenLayoutSnapshots /
 * importScreenLayoutSnapshot）回归：
 *  - 导出覆盖全部屏幕分区，编组随布局同出（此前导出丢组、只带当前屏）；
 *  - 导入立即落盘（绕开 saveInstances/saveGroups 单槽防抖——多视图循环里
 *    只有最后一个视图真正落盘的既有缺陷），编组往返存活；
 *  - 视图表缺失/损坏 → 整屏拒绝，不做半吊子覆盖。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  exportScreenLayoutSnapshots,
  importScreenLayoutSnapshot,
  loadGroups,
  loadInstances,
  useWidgetStore
} from "./widget-store";

/* P2「导入后建窗」用例的 IPC / 镜像 mock：
   - @tauri-apps/api/core 的 invoke：断言 reconcile_widget_windows 被触发；
   - @tauri-apps/api/event 的 emit：吸收导入过程中的其它跨窗广播（不落真 IPC）；
   - sqliteRepo.setSetting/deleteSetting：可令其 reject，验证镜像失败仍对账；
   - reportPersistError：no-op（避免 reject 用例弹 toast 副作用）。 */
const { tauriMock, invokeSpy, emitSpy, setSettingSpy, deleteSettingSpy } = await vi.hoisted(async () => ({
  tauriMock: await import("../test/tauri-mock"),
  invokeSpy: vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>(async () => null),
  emitSpy: vi.fn<(event: string, payload?: unknown) => Promise<void>>(async () => {}),
  setSettingSpy: vi.fn<(key: string, value: string) => Promise<void>>(async () => {}),
  deleteSettingSpy: vi.fn<(key: string) => Promise<void>>(async () => {})
}));
/* 同步工厂：本文件在 fake timers 下断言 lib/tauri 的动态 import 已发出命令，
   async 工厂会把它排到超时之后（见 tauri-mock 文档块的时序陷阱）。 */
vi.mock("@tauri-apps/api/core", () => tauriMock.coreMock(invokeSpy));
vi.mock("@tauri-apps/api/event", () => ({ emit: emitSpy, listen: vi.fn(async () => () => {}) }));
vi.mock("../lib/persistence/sqlite", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../lib/persistence/sqlite")>();
  return {
    ...mod,
    sqliteRepo: { ...mod.sqliteRepo, setSetting: setSettingSpy, deleteSetting: deleteSettingSpy }
  };
});
vi.mock("../lib/persist-error", () => ({ reportPersistError: () => () => {} }));
import { resetPersistGateForTests, suspendPersistence } from "../lib/persist-gate";

const GROUP = { id: "g1", x: 0, y: 0, w: 100, h: 100, z: 3, memberIds: ["a", "b"], activeId: "a" };

function inst(id: string, z: number) {
  return { id, type: "clock", x: 0, y: 0, w: 200, h: 100, z, groupId: "g1" };
}

describe("screen layout snapshots (settings export/import)", () => {
  beforeEach(() => {
    localStorage.clear();
    useWidgetStore.setState({ views: [{ id: "home", name: "Home" }], instances: [], groups: [], trash: [] });
  });

  it("导出含全部屏幕与编组；清空后按快照恢复（立即落盘，编组存活）", () => {
    localStorage.setItem("focus-desk.screen.0.widgets.views.v1", JSON.stringify([{ id: "home", name: "Home" }]));
    localStorage.setItem("focus-desk.screen.0.widgets.home.v1", JSON.stringify([inst("a", 1), inst("b", 2)]));
    localStorage.setItem("focus-desk.screen.0.groups.home.v1", JSON.stringify([GROUP]));
    localStorage.setItem("focus-desk.screen.1.widgets.views.v1", JSON.stringify([{ id: "work", name: "Work" }]));
    localStorage.setItem("focus-desk.screen.1.widgets.work.v1", JSON.stringify([inst("c", 1)]));
    localStorage.setItem("focus-desk.screen.1.groups.work.v1", JSON.stringify([]));

    const snap = exportScreenLayoutSnapshots();
    expect(Object.keys(snap).sort()).toEqual(["0", "1"]);
    expect(snap["0"].layouts.home).toHaveLength(2);
    expect(snap["0"].groups.home).toHaveLength(1);
    expect(snap["1"].layouts.work).toHaveLength(1);

    localStorage.clear();
    expect(importScreenLayoutSnapshot("0", snap["0"])).toBe(true);
    expect(importScreenLayoutSnapshot("1", snap["1"])).toBe(true);
    expect(loadInstances("home").map((i) => i.id)).toEqual(["a", "b"]);
    expect(loadGroups("home")).toHaveLength(1);
    expect(
      JSON.parse(localStorage.getItem("focus-desk.screen.1.widgets.work.v1")!).map((i: { id: string }) => i.id)
    ).toEqual(["c"]);
    expect(JSON.parse(localStorage.getItem("focus-desk.screen.1.groups.work.v1")!)).toEqual([]);
  });

  it("多视图导入逐视图落盘（防止单槽防抖只剩最后一个视图）", async () => {
    const ok = importScreenLayoutSnapshot("0", {
      views: [
        { id: "home", name: "Home" },
        { id: "work", name: "Work" }
      ],
      layouts: { home: [inst("a", 1)], work: [inst("b", 1)] },
      groups: {}
    });
    expect(ok).toBe(true);
    // 不等防抖定时器：同步断言两个视图都已在盘上。
    expect(loadInstances("home").map((i) => i.id)).toEqual(["a"]);
    expect(loadInstances("work").map((i) => i.id)).toEqual(["b"]);
  });

  it("成员与组同时导入时编组不散（成员表与 groupId 对得上）", () => {
    const ok = importScreenLayoutSnapshot("0", {
      views: [{ id: "home", name: "Home" }],
      layouts: { home: [inst("a", 1), inst("b", 2)] },
      groups: { home: [GROUP] }
    });
    expect(ok).toBe(true);
    expect(loadGroups("home")).toHaveLength(1);
    expect(loadGroups("home")[0].memberIds).toEqual(["a", "b"]);
    // 成员 groupId 保留（sanitizeGroups 不再拿无关视图的组来剥）。
    expect(loadInstances("home").every((i) => i.groupId === "g1")).toBe(true);
  });

  it("视图表缺失/为空 → 整屏拒绝，现有数据不动", () => {
    localStorage.setItem("focus-desk.screen.0.widgets.views.v1", JSON.stringify([{ id: "home", name: "Home" }]));
    expect(importScreenLayoutSnapshot("0", { layouts: { home: [inst("a", 1)] } })).toBe(false);
    expect(importScreenLayoutSnapshot("0", { views: [], layouts: {} })).toBe(false);
    expect(localStorage.getItem("focus-desk.screen.0.widgets.views.v1")).toContain("home");
    expect(localStorage.getItem("focus-desk.screen.0.widgets.home.v1")).toBeNull();
  });

  it("导入数据过元素级校验：畸形实例/组被剔除（与读取侧同口径）", () => {
    const ok = importScreenLayoutSnapshot("0", {
      views: [{ id: "home", name: "Home" }],
      layouts: {
        home: [inst("a", 1), { id: "bad", type: "clock" }, { id: "z", type: "clock", x: 0, y: 0, w: 1, h: 1, z: "no" }]
      },
      groups: { home: [GROUP, { id: "broken" }] }
    });
    expect(ok).toBe(true);
    // z 非有限 = 损坏条目，整条剔除（不复活读取侧会丢弃的数据）。
    expect(loadInstances("home").map((i) => i.id)).toEqual(["a"]);
    expect(loadInstances("home").every((i) => Number.isFinite(i.z))).toBe(true);
    // broken 组无 memberIds 不入；g1 的成员 b 被剔除后仅剩 1 人 → 解散。
    expect(loadGroups("home")).toHaveLength(0);
  });
});

/* ------------------------------------------------------------------ */
/* P2：导入设置后触发窗口对账——目标屏原本可能没有任何 widget 窗口
   （空屏 / 重置 / 新插显示器），此前导入只写 LS + 镜像 + 广播，没有窗口
   接收时导入的组件在桌面看不见，要等重启或下一次布局落盘才建窗。        */
/* ------------------------------------------------------------------ */

describe("P2：导入后触发窗口对账（reconcile_widget_windows）", () => {
  const setTauri = (on: boolean) => {
    if (on) (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = { invoke: async () => null };
    else delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  };
  const snap = () => ({
    views: [{ id: "home", name: "Home" }],
    layouts: { home: [inst("a", 1)] },
    groups: {}
  });
  const reconciled = () => invokeSpy.mock.calls.some(([cmd]) => cmd === "reconcile_widget_windows");
  /** 对账挂在「导入写命令 → 600ms → reconcile 自身 1.2s 防抖 → invoke」链上。 */
  const settle = async () => {
    await vi.advanceTimersByTimeAsync(600);
    await vi.advanceTimersByTimeAsync(1200);
    await vi.advanceTimersByTimeAsync(0);
  };

  beforeEach(() => {
    vi.useFakeTimers();
    setTauri(true);
    invokeSpy.mockReset();
    invokeSpy.mockResolvedValue({ revision: 1 });
  });
  afterEach(() => {
    vi.useRealTimers();
    setTauri(false);
    resetPersistGateForTests();
  });

  it("导入写入 layout 命令后调用 reconcile_widget_windows", async () => {
    expect(importScreenLayoutSnapshot("0", snap())).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    // M3：布局镜像改由 layout 命令写（replace 语义），不再直接写 settings 表。
    expect(invokeSpy.mock.calls.some(([cmd]) => cmd === "layout_apply_instances")).toBe(true);
    expect(reconciled()).toBe(false); // 600ms 窗口未到不触发
    await settle();
    expect(reconciled()).toBe(true);
  });

  it("布局命令失败仍触发对账（内存/缓存已是新值，让 Rust 按现状收敛一次）", async () => {
    invokeSpy.mockImplementation(async (cmd: string) => {
      if (cmd.startsWith("layout_")) throw new Error("db locked");
      return null;
    });
    expect(importScreenLayoutSnapshot("0", snap())).toBe(true);
    await settle();
    expect(reconciled()).toBe(true);
  });

  it("持久化挂起（备份恢复进行中，persistAllowed=false）→ 不落库也不对账", async () => {
    suspendPersistence();
    expect(importScreenLayoutSnapshot("0", snap())).toBe(true);
    await settle();
    expect(invokeSpy.mock.calls.some(([cmd]) => cmd.startsWith("layout_"))).toBe(false);
    expect(reconciled()).toBe(false);
  });
});
