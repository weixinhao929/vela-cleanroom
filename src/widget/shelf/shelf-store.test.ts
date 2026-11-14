import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 组件侧栏的 store 侧契约（走真实 action，不 mock store）：
 *  - 成员表是唯一真值：搬入不改几何、移回天然回原位；
 *  - 关掉侧栏 ≠ 解散收纳（enabled=false 时成员表保留）；
 *  - 实例被永久删除后对账剔除成员（幂等）；
 *  - 成员表按 (屏, 视图) 落盘。
 *
 * 沿用 widget-store.groups.test 的加载模式：非 Tauri 环境 + 每次重建模块态。
 */

vi.mock("../lib/tauri", async () => (await import("../../test/tauri-mock")).tauriModuleMock());

const SHELF_KEY = "focus-desk.screen.0.shelf.home.v1";
const GLOBAL_SHELF_KEY = "focus-desk.screen.0.shelf.__global__.v1";

async function loadStore() {
  vi.resetModules();
  return await import("../widget-store");
}

const inst = (id: string, x = 100, y = 100) => ({
  id,
  type: "notes",
  x,
  y,
  w: 240,
  h: 180,
  z: 1
});

describe("shelf store actions", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("收进侧栏：成员入表、实例几何不变、按视图落盘", async () => {
    const { useWidgetStore } = await loadStore();
    useWidgetStore.setState({ instances: [inst("w1")], shelf: { ...useWidgetStore.getState().shelf } });
    useWidgetStore.getState().addShelfMember("w1");

    expect(useWidgetStore.getState().shelf.members).toEqual([{ instanceId: "w1" }]);
    const before = useWidgetStore.getState().instances.find((i) => i.id === "w1");
    expect(before?.x).toBe(100);
    const raw = localStorage.getItem(SHELF_KEY);
    expect(raw).toContain("w1");
  });

  it("重复收进同一实例是幂等的", async () => {
    const { useWidgetStore } = await loadStore();
    useWidgetStore.setState({ instances: [inst("w1")] });
    useWidgetStore.getState().addShelfMember("w1");
    useWidgetStore.getState().addShelfMember("w1");
    expect(useWidgetStore.getState().shelf.members).toHaveLength(1);
  });

  it("关掉侧栏不解散收纳（成员表保留）", async () => {
    const { useWidgetStore } = await loadStore();
    useWidgetStore.setState({ instances: [inst("w1")] });
    useWidgetStore.getState().setShelf({ enabled: true });
    useWidgetStore.getState().addShelfMember("w1");
    useWidgetStore.getState().setShelf({ enabled: false });
    expect(useWidgetStore.getState().shelf.enabled).toBe(false);
    expect(useWidgetStore.getState().shelf.members).toEqual([{ instanceId: "w1" }]);
  });

  it("移回画布：原位空闲时几何不变", async () => {
    const { useWidgetStore } = await loadStore();
    useWidgetStore.setState({ instances: [inst("w1")] });
    useWidgetStore.getState().addShelfMember("w1");
    useWidgetStore.getState().moveShelfMemberToCanvas("w1");
    const after = useWidgetStore.getState().instances.find((i) => i.id === "w1");
    expect(after).toMatchObject({ x: 100, y: 100 });
    expect(useWidgetStore.getState().shelf.members).toEqual([]);
  });

  it("移回画布：原位被占时改到空位", async () => {
    const { useWidgetStore } = await loadStore();
    useWidgetStore.setState({ instances: [inst("w1"), inst("w2")] });
    useWidgetStore.getState().addShelfMember("w1");
    useWidgetStore.getState().moveShelfMemberToCanvas("w1");
    const after = useWidgetStore.getState().instances.find((i) => i.id === "w1");
    expect(after?.x === 100 && after?.y === 100).toBe(false);
  });

  /* P2-24：落点视口曾是本文件自建的 `window.innerWidth/innerHeight`——实例坐标
     是布局 px，缩放 ≠100% 时上界被算大 1/zoom 倍，`resolveReturnSpot` 会把卡片
     放到可视区外并写盘（用户点「移回画布」得到一张拖不到也看不见的卡）。 */
  it.each([
    // 屏 1920×1080；实例 240×180 的原位坐标是 x=1500、y=900。
    ["0.6", "0.6", { x: 1500, y: 900 }], // 布局视口 3200×1800：远在屏内，不钳
    ["1.25", "1.25", { x: 1496, y: 824 }], // 1536×864，留 40px 可抓条 → 1496 / 824
    ["1.6", "1.6", { x: 1160, y: 635 }] // 1200×675 → 1160 / 635
  ])("P2-24：缩放 %s 时移回画布的落点上限取布局视口", async (_label, zoom, expect_xy) => {
    const { useWidgetStore } = await loadStore();
    Object.defineProperty(window, "innerWidth", { value: 1920, configurable: true, writable: true });
    Object.defineProperty(window, "innerHeight", { value: 1080, configurable: true, writable: true });
    document.documentElement.style.setProperty("--ui-zoom", zoom);
    try {
      useWidgetStore.setState({ instances: [inst("w1", 1500, 900)] });
      useWidgetStore.getState().addShelfMember("w1");
      useWidgetStore.getState().moveShelfMemberToCanvas("w1");
      const after = useWidgetStore.getState().instances.find((i) => i.id === "w1");
      expect(after).toMatchObject(expect_xy);
    } finally {
      document.documentElement.style.removeProperty("--ui-zoom");
      Object.defineProperty(window, "innerWidth", { value: 1024, configurable: true, writable: true });
      Object.defineProperty(window, "innerHeight", { value: 768, configurable: true, writable: true });
    }
  });

  it("实例消失后对账剔除成员，且重复执行不再变化", async () => {
    const { useWidgetStore, reconcileDockTiles } = await loadStore();
    useWidgetStore.setState({ instances: [inst("w1"), inst("w2")] });
    useWidgetStore.getState().addShelfMember("w1");
    useWidgetStore.getState().addShelfMember("w2");
    useWidgetStore.setState({ instances: [inst("w2")] });
    reconcileDockTiles();
    expect(useWidgetStore.getState().shelf.members).toEqual([{ instanceId: "w2" }]);
    reconcileDockTiles();
    expect(useWidgetStore.getState().shelf.members).toEqual([{ instanceId: "w2" }]);
  });

  /* FS-02（全局审查修复）：对账此前只看内存 instances，而 resetView/删视图/整表
     导入都把实例移进**可恢复**的回收站——清空视图即把侧栏成员当永久删除剔除并
     立即 saveShelf，从回收站恢复后成员身份与顺序再也回不来。存活判据改为
     「仍在作用域布局或回收站中」，与 reconcileDockTiles 对磁贴「不因回收站降级」
     的口径对齐；真正的剔除发生在 purge（彻底删除/清空回收站）。 */
  it("FS-02：清空视图（进回收站）保留成员；清空回收站后才剔除", async () => {
    const { useWidgetStore, reconcileDockTiles } = await loadStore();
    useWidgetStore.setState({
      views: [{ id: "home", name: "首页" }],
      activeView: "home",
      instances: [inst("w1")],
      trash: []
    });
    useWidgetStore.getState().addShelfMember("w1");

    // resetView 按 LS 权威布局清空（收集要进回收站的实例）。
    localStorage.setItem("focus-desk.screen.0.widgets.home.v1", JSON.stringify([inst("w1")]));
    useWidgetStore.getState().resetView("home");
    expect(useWidgetStore.getState().trash.map((t) => t.id)).toEqual(["w1"]);
    expect(useWidgetStore.getState().shelf.members).toEqual([{ instanceId: "w1" }]);
    // 落盘侧同样保留（对账没有 saveShelf 掉成员）。
    expect(localStorage.getItem(SHELF_KEY) ?? "").toContain("w1");

    // 从回收站恢复：成员身份原样还在（顺序也不变）。
    useWidgetStore.getState().restoreWidget("w1");
    reconcileDockTiles();
    expect(useWidgetStore.getState().shelf.members).toEqual([{ instanceId: "w1" }]);

    // 彻底删除 + 清空回收站 → 才是真正的永久删除，成员随之剔除。
    useWidgetStore.getState().removeWidget("w1");
    reconcileDockTiles();
    expect(useWidgetStore.getState().shelf.members).toEqual([{ instanceId: "w1" }]);
    useWidgetStore.getState().emptyWidgetTrash();
    expect(useWidgetStore.getState().shelf.members).toEqual([]);
    expect(localStorage.getItem(SHELF_KEY) ?? "").not.toContain("w1");
  });

  /* P1-01（FS-02 修复不完整）：中央 reconcile 并了回收站，但 setActiveView /
     hydrate / switchScreen / removeView 四条路径仍只传内存实例——默认
     scope="view" 下「清空视图 → 切走 → 切回」或重启，成员会被当永久删除剔除
     并立刻 saveShelf 落盘。这里覆盖两条此前没有用例的路径。 */
  it("P1-01：清空视图 → 切走 → 切回 → 恢复，成员身份与顺序都在", async () => {
    const { useWidgetStore } = await loadStore();
    const views = [
      { id: "home", name: "首页" },
      { id: "work", name: "工作" }
    ];
    useWidgetStore.setState({ views, activeView: "home", instances: [inst("w1"), inst("w2")], trash: [] });
    useWidgetStore.getState().addShelfMember("w1");
    useWidgetStore.getState().addShelfMember("w2");

    localStorage.setItem("focus-desk.screen.0.widgets.home.v1", JSON.stringify([inst("w1"), inst("w2")]));
    useWidgetStore.getState().resetView("home");
    expect(useWidgetStore.getState().trash.map((t) => t.id)).toEqual(["w1", "w2"]);
    // 落盘侧：成员表仍在（setActiveView 若剔除并 saveShelf，这里就空了）。
    expect(localStorage.getItem(SHELF_KEY) ?? "").toContain("w1");

    // 切走再切回：目标视图加载会按 shelfLiveIds 重新对账。
    useWidgetStore.getState().setActiveView("work");
    useWidgetStore.getState().setActiveView("home");
    expect(useWidgetStore.getState().shelf.members.map((m) => m.instanceId)).toEqual(["w1", "w2"]);
    expect(JSON.parse(localStorage.getItem(SHELF_KEY) ?? "{}")).toMatchObject({
      members: [{ instanceId: "w1" }, { instanceId: "w2" }]
    });

    // 恢复：成员身份与顺序回得来。
    useWidgetStore.getState().restoreWidget("w2");
    expect(useWidgetStore.getState().shelf.members.map((m) => m.instanceId)).toEqual(["w1", "w2"]);
  });

  it("P1-01：重启（hydrate）后回收站里的成员仍算存活，恢复后成员不丢", async () => {
    {
      const { useWidgetStore } = await loadStore();
      useWidgetStore.setState({
        views: [{ id: "home", name: "首页" }],
        activeView: "home",
        instances: [inst("w1")],
        trash: []
      });
      useWidgetStore.getState().addShelfMember("w1");
      localStorage.setItem("focus-desk.screen.0.widgets.home.v1", JSON.stringify([inst("w1")]));
      useWidgetStore.getState().resetView("home");
      expect(useWidgetStore.getState().trash.map((t) => t.id)).toEqual(["w1"]);
    }
    // 重启：模块态重建，全部状态从 localStorage 恢复。
    const { useWidgetStore } = await loadStore();
    await useWidgetStore.getState().hydrate();
    expect(useWidgetStore.getState().trash.map((t) => t.id)).toEqual(["w1"]);
    expect(useWidgetStore.getState().shelf.members).toEqual([{ instanceId: "w1" }]);

    useWidgetStore.getState().restoreWidget("w1");
    expect(useWidgetStore.getState().instances.map((i) => i.id)).toEqual(["w1"]);
    expect(useWidgetStore.getState().shelf.members).toEqual([{ instanceId: "w1" }]);
  });

  it("切换视图换一整套成员（成员表按视图分区）", async () => {
    const { useWidgetStore } = await loadStore();
    const views = [
      { id: "home", name: "首页" },
      { id: "work", name: "工作" }
    ];
    useWidgetStore.setState({ views, activeView: "home", instances: [inst("w1")] });
    useWidgetStore.getState().addShelfMember("w1");
    useWidgetStore.getState().setActiveView("work");
    expect(useWidgetStore.getState().shelf.members).toEqual([]);
    useWidgetStore.getState().setActiveView("home");
    expect(useWidgetStore.getState().shelf.members).toEqual([{ instanceId: "w1" }]);
  });

  it("全局作用域：切视图不换成员，可累积多个视图的组件", async () => {
    const { useWidgetStore } = await loadStore();
    const views = [
      { id: "home", name: "首页" },
      { id: "work", name: "工作" }
    ];
    useWidgetStore.setState({ views, activeView: "home", instances: [inst("w1")] });
    useWidgetStore.getState().setShelf({ scope: "global" });
    useWidgetStore.getState().addShelfMember("w1");
    expect(useWidgetStore.getState().shelf.members).toEqual([{ instanceId: "w1", view: "home" }]);

    /* 切到工作视图，再收一个该视图的组件。 */
    useWidgetStore.getState().setActiveView("work");
    expect(useWidgetStore.getState().shelf.members).toEqual([{ instanceId: "w1", view: "home" }]);
    useWidgetStore.setState({ instances: [inst("w2")] });
    useWidgetStore.getState().addShelfMember("w2");
    expect(useWidgetStore.getState().shelf.members).toEqual([
      { instanceId: "w1", view: "home" },
      { instanceId: "w2", view: "work" }
    ]);

    /* 整份配置写在全局键里，视图键不承载全局成员。 */
    const globalRaw = localStorage.getItem(GLOBAL_SHELF_KEY) ?? "";
    expect(globalRaw).toContain("w1");
    expect(globalRaw).toContain("w2");
    expect(localStorage.getItem(SHELF_KEY) ?? "").not.toContain("w2");

    /* 切回首页：成员表保持整份，跨视图成员不被对账剔除。 */
    useWidgetStore.getState().setActiveView("home");
    expect(useWidgetStore.getState().shelf.members).toHaveLength(2);

    /* 退出全局：只保留当前视图的成员，全局键删除。 */
    useWidgetStore.getState().setShelf({ scope: "view" });
    expect(useWidgetStore.getState().shelf.members).toEqual([{ instanceId: "w1" }]);
    expect(localStorage.getItem(GLOBAL_SHELF_KEY)).toBeNull();
    expect(localStorage.getItem(SHELF_KEY) ?? "").toContain("w1");
  });

  /* 全局环绕的成员可来自别的视图：拖到当前桌面时既要能「回原视图」，
     也要能把实例真正搬到当前视图（原视图布局同步摘除，不重复渲染）。 */
  it("全局作用域：target=active 把别的视图的成员搬到当前视图", async () => {
    const { useWidgetStore } = await loadStore();
    const views = [
      { id: "home", name: "首页" },
      { id: "work", name: "工作" }
    ];
    localStorage.setItem("focus-desk.screen.0.widgets.work.v1", JSON.stringify([inst("w2", 420, 360)]));
    useWidgetStore.setState({
      views,
      activeView: "home",
      instances: [inst("w1")],
      shelf: {
        ...useWidgetStore.getState().shelf,
        scope: "global",
        members: [
          { instanceId: "w1", view: "home" },
          { instanceId: "w2", view: "work" }
        ]
      }
    });

    useWidgetStore.getState().moveShelfMemberToCanvas("w2", { target: "active", at: { x: 300, y: 260 } });

    const st = useWidgetStore.getState();
    /* 实例进了当前视图内存布局，落点取松手处（网格吸附后仍是 300/260）。 */
    expect(st.instances.find((i) => i.id === "w2")).toMatchObject({ x: 300, y: 260 });
    /* 原视图持久化布局被摘除，成员表也只剩 w1。 */
    expect(JSON.parse(localStorage.getItem("focus-desk.screen.0.widgets.work.v1") ?? "[]")).toEqual([]);
    expect(st.shelf.members).toEqual([{ instanceId: "w1", view: "home" }]);
  });

  it("全局作用域：跨视图搬迁会解除原视图的编组关系", async () => {
    const { useWidgetStore } = await loadStore();
    const views = [
      { id: "home", name: "首页" },
      { id: "work", name: "工作" }
    ];
    localStorage.setItem(
      "focus-desk.screen.0.widgets.work.v1",
      JSON.stringify([
        { ...inst("w2"), groupId: "g1" },
        { ...inst("w3"), groupId: "g1" }
      ])
    );
    localStorage.setItem(
      "focus-desk.screen.0.groups.work.v1",
      JSON.stringify([{ id: "g1", x: 40, y: 40, w: 320, h: 240, z: 1, memberIds: ["w2", "w3"], activeId: "w2" }])
    );
    useWidgetStore.setState({
      views,
      activeView: "home",
      instances: [inst("w1")],
      shelf: {
        ...useWidgetStore.getState().shelf,
        scope: "global",
        members: [
          { instanceId: "w1", view: "home" },
          { instanceId: "w2", view: "work" }
        ]
      }
    });

    useWidgetStore.getState().moveShelfMemberToCanvas("w2", { target: "active" });

    /* 组只剩 1 人 → 整组解散，幸存者解绑并留在原视图。 */
    expect(JSON.parse(localStorage.getItem("focus-desk.screen.0.groups.work.v1") ?? "[]")).toEqual([]);
    const survivor = JSON.parse(localStorage.getItem("focus-desk.screen.0.widgets.work.v1") ?? "[]")[0];
    expect(survivor).toMatchObject({ id: "w3" });
    expect(survivor.groupId).toBeUndefined();
    /* 搬过来的实例不带原视图的组 id。 */
    expect(useWidgetStore.getState().instances.find((i) => i.id === "w2")?.groupId).toBeUndefined();
  });

  it("全局作用域：对账按所有视图的实例并集，不误删别的视图成员", async () => {
    const { useWidgetStore, reconcileDockTiles } = await loadStore();
    const views = [
      { id: "home", name: "首页" },
      { id: "work", name: "工作" }
    ];
    useWidgetStore.setState({ views, activeView: "home", instances: [inst("w1")] });
    useWidgetStore.getState().setShelf({ scope: "global" });
    useWidgetStore.getState().addShelfMember("w1");
    useWidgetStore.getState().setActiveView("work");
    useWidgetStore.setState({ instances: [inst("w2")] });
    useWidgetStore.getState().addShelfMember("w2");
    useWidgetStore.getState().setActiveView("home");

    reconcileDockTiles();
    expect(useWidgetStore.getState().shelf.members).toHaveLength(2);

    /* 工作视图的实例被删光（持久化布局也没有了）→ 只剔除 work 成员。 */
    localStorage.setItem("focus-desk.screen.0.widgets.work.v1", "[]");
    reconcileDockTiles();
    expect(useWidgetStore.getState().shelf.members).toEqual([{ instanceId: "w1", view: "home" }]);
  });
});
