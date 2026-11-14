import { beforeEach, describe, expect, it, vi } from "vitest";
import { copyScreenLayout } from "./screen-layout-copy";
import { useWidgetStore } from "./widget-store";
import { scheduleWidgetWindowReconcile } from "./window-reconcile";
import {
  isPersistSuspended,
  resetPersistGateForTests,
  resumePersistence,
  suspendPersistence
} from "../lib/persist-gate";

vi.mock("./window-reconcile", () => ({
  scheduleWidgetWindowReconcile: vi.fn()
}));

/* T-15/P3-18 测试需要走到 isTauri 分支（emit / SQLite 镜像）：默认关闭保持
   原有各用例的浏览器模式语义，单个用例内打开并在 finally 复位。 */
const env = vi.hoisted(() => ({
  tauriLike: false,
  invokeMock: vi.fn(async (_cmd: string, _args?: unknown): Promise<unknown> => ({ revision: 1 }))
}));
vi.mock("../lib/tauri", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../lib/tauri")>();
  return { ...mod, isTauri: () => env.tauriLike, invoke: (cmd: string, args?: unknown) => env.invokeMock(cmd, args) };
});

/**
 * 跨屏布局复制：视图列表 / 每视图实例与编组 / 活动视图整体搬家；
 * dock / 模板 / 回收站不随行；源空 / 同屏返回 null。
 * 后端 layout 写命令走 isTauri 分支（jsdom 下不触发）。
 */
describe("copyScreenLayout", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.mocked(scheduleWidgetWindowReconcile).mockClear();
    env.tauriLike = false;
    env.invokeMock.mockClear();
    resetPersistGateForTests();
  });

  const seedScreen = (screen: string) => {
    localStorage.setItem(
      `focus-desk.screen.${screen}.widgets.views.v1`,
      JSON.stringify([
        { id: "v1", name: "默认" },
        { id: "v2", name: "工作" }
      ])
    );
    localStorage.setItem(`focus-desk.screen.${screen}.widgets.view.v1`, "v2");
    localStorage.setItem(
      `focus-desk.screen.${screen}.widgets.v1.v1`,
      JSON.stringify([{ id: "a", type: "notes", x: 0, y: 0, w: 100, h: 100, z: 1 }])
    );
    localStorage.setItem(
      `focus-desk.screen.${screen}.widgets.v2.v1`,
      JSON.stringify([
        { id: "b", type: "todo", x: 10, y: 10, w: 100, h: 100, z: 1 },
        { id: "c", type: "clock", x: 20, y: 20, w: 100, h: 100, z: 2 }
      ])
    );
    localStorage.setItem(`focus-desk.screen.${screen}.groups.v2.v1`, JSON.stringify([]));
  };

  it("整组键搬家：视图列表 / 活动视图 / 每视图实例与编组", () => {
    seedScreen("0");
    const result = copyScreenLayout("0", "1");
    expect(result).toEqual({ views: 2, instances: 3 });
    expect(localStorage.getItem("focus-desk.screen.1.widgets.views.v1")).toBe(
      localStorage.getItem("focus-desk.screen.0.widgets.views.v1")
    );
    expect(localStorage.getItem("focus-desk.screen.1.widgets.view.v1")).toBe("v2");
    expect(localStorage.getItem("focus-desk.screen.1.widgets.v1.v1")).toBe(
      localStorage.getItem("focus-desk.screen.0.widgets.v1.v1")
    );
    expect(localStorage.getItem("focus-desk.screen.1.widgets.v2.v1")).toBe(
      localStorage.getItem("focus-desk.screen.0.widgets.v2.v1")
    );
    expect(localStorage.getItem("focus-desk.screen.1.groups.v2.v1")).toBe("[]");
  });

  it("dock / 模板 / 回收站键不随行", () => {
    seedScreen("0");
    localStorage.setItem("focus-desk.screen.0.dock.v1", '{"enabled":true}');
    localStorage.setItem("focus-desk.screen.0.widgets.trash.v1", "[]");
    copyScreenLayout("0", "1");
    expect(localStorage.getItem("focus-desk.screen.1.dock.v1")).toBeNull();
    expect(localStorage.getItem("focus-desk.screen.1.widgets.trash.v1")).toBeNull();
  });

  it("源屏无视图 / 同屏 / 空 id 返回 null", () => {
    seedScreen("0");
    localStorage.removeItem("focus-desk.screen.0.widgets.views.v1");
    expect(copyScreenLayout("0", "1")).toBeNull();
    expect(copyScreenLayout("0", "0")).toBeNull();
    expect(copyScreenLayout("", "1")).toBeNull();
    // 没有发生复制时不排窗口对账（无谓的 Rust 枚举轮）。
    expect(scheduleWidgetWindowReconcile).not.toHaveBeenCalled();
  });

  it("复制成功后排一次窗口对账（P1：空屏目标此前要等重启才建窗）", () => {
    seedScreen("0");
    copyScreenLayout("0", "1");
    expect(scheduleWidgetWindowReconcile).toHaveBeenCalledTimes(1);
  });

  it("设置窗正管理目标屏时刷新内存态（views/activeView/instances）", () => {
    seedScreen("0");
    useWidgetStore.setState({ screenId: "1", views: [], activeView: "x", instances: [] });
    copyScreenLayout("0", "1");
    const st = useWidgetStore.getState();
    expect(st.views).toHaveLength(2);
    expect(st.activeView).toBe("v2");
    expect(st.instances).toHaveLength(2);
  });

  /* M3：复制走 layout 权威命令（replace 语义），不再发 sync:widgets；
     目标屏的回收站/模板/岛配置不随行。 */
  it("整屏复制通过 layout 命令整表替换目标屏，且不搬 trash / dock", async () => {
    env.tauriLike = true;
    try {
      seedScreen("0");
      copyScreenLayout("0", "1");
      await vi.waitFor(() =>
        expect(env.invokeMock.mock.calls.some(([cmd]) => cmd === "layout_apply_instances")).toBe(true)
      );
      const calls = env.invokeMock.mock.calls;
      const views = calls.find(([cmd]) => cmd === "layout_set_views")!;
      expect(views[1]).toMatchObject({ screen: "1" });
      expect((views[1] as { views: { id: string }[] }).views.map((v) => v.id)).toEqual(["v1", "v2"]);
      const layoutCalls = calls.filter(([cmd]) => cmd === "layout_apply_instances");
      expect(layoutCalls.every(([, args]) => (args as { replace?: boolean }).replace === true)).toBe(true);
      expect(layoutCalls.some(([, args]) => (args as { view?: string }).view === "v2")).toBe(true);
      expect(calls.some(([cmd]) => cmd === "layout_set_trash")).toBe(false);
      expect(calls.some(([cmd]) => cmd === "layout_set_dock")).toBe(false);
    } finally {
      env.tauriLike = false;
    }
  });

  /* P3-18（第三轮审查修复）：整表写挂持久化闸门（N-13 口径）——恢复备份
     进行中，迟到的跨屏复制不得把恢复前的布局盖回共享 LS 与权威库。 */
  it("P3-18：持久化暂停期间整表写被闸门挡下", () => {
    env.tauriLike = true;
    try {
      suspendPersistence("self");
      seedScreen("0");
      const result = copyScreenLayout("0", "1");
      expect(result).toEqual({ views: 2, instances: 3 });
      expect(isPersistSuspended()).toBe(true);
      expect(localStorage.getItem("focus-desk.screen.1.widgets.views.v1")).toBeNull();
      expect(localStorage.getItem("focus-desk.screen.1.widgets.view.v1")).toBeNull();
      expect(localStorage.getItem("focus-desk.screen.1.widgets.v2.v1")).toBeNull();
      expect(env.invokeMock.mock.calls.some(([cmd]) => cmd === "layout_set_views")).toBe(false);
    } finally {
      resumePersistence("self");
      env.tauriLike = false;
    }
  });
});
