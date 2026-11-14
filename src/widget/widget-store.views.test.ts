/**
 * 视图管理回归（2026-10 审查修复批）：
 *  - A2/A3：删视图 / 清空视图 = 组件进回收站（30 天可恢复），实例数据不再
 *    当场物理销毁、也不再看不见回收站（两个「清空」语义统一）；
 *  - P0：彻底删除 / 清空回收站的跨屏引用防线——复制布局保留实例 id 后，
 *    其它屏布局仍引用的 id 数据桶不销毁；无引用才真正清理；
 *  - C3：duplicateView（实例重造 id + 数据桶搬家）/ reorderViews。
 * jsdom：isTauri 为 false，SQLite 镜像 / 对账 / 广播分支不触发，断言集中在
 * localStorage 权威源与 store 内存态。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useWidgetStore, hasPersistedLayout, loadViews, type WidgetInstance } from "./widget-store";
import { getTimelineEntries } from "./layout-timeline";
import { flushWidgetLayoutSync } from "./store/persist/layout";

const inst = (id: string, extra: Partial<WidgetInstance> = {}): WidgetInstance => ({
  id,
  type: "notes",
  x: 0,
  y: 0,
  w: 120,
  h: 120,
  z: 1,
  ...extra
});

const layoutKey = (view: string) => `focus-desk.screen.0.widgets.${view}.v1`;
const shelfKey = (view: string) => `focus-desk.screen.0.shelf.${view}.v1`;
const notesKey = (id: string) => `focus-desk.notes.${id}`;

describe("widget-store · 视图管理（删除/清空/跨屏防线/复制/排序）", () => {
  beforeEach(() => {
    localStorage.clear();
    useWidgetStore.setState({
      screenId: "0",
      views: [
        { id: "v1", name: "默认" },
        { id: "v2", name: "工作" }
      ],
      activeView: "v1",
      instances: [],
      groups: [],
      trash: []
    });
  });

  it("removeView：视图内组件进回收站，数据桶保留（不再当场销毁）", () => {
    const w1 = inst("w1");
    localStorage.setItem(layoutKey("v2"), JSON.stringify([w1]));
    localStorage.setItem(notesKey("w1"), "便签内容");
    useWidgetStore.getState().removeView("v2");
    const st = useWidgetStore.getState();
    expect(st.views.map((v) => v.id)).toEqual(["v1"]);
    expect(st.trash).toHaveLength(1);
    expect(st.trash[0]).toMatchObject({ id: "w1", view: "v2" });
    // 布局键清除、数据桶与回收站键保留。
    expect(localStorage.getItem(layoutKey("v2"))).toBeNull();
    expect(localStorage.getItem(notesKey("w1"))).toBe("便签内容");
    expect(JSON.parse(localStorage.getItem("focus-desk.screen.0.widgets.trash.v1") ?? "[]")).toHaveLength(1);
  });

  it("removeView 删除活动视图时回退到剩余视图", () => {
    localStorage.setItem(layoutKey("v1"), JSON.stringify([inst("w1")]));
    useWidgetStore.setState({ activeView: "v1" });
    useWidgetStore.getState().removeView("v1");
    const st = useWidgetStore.getState();
    expect(st.activeView).toBe("v2");
    expect(st.views.map((v) => v.id)).toEqual(["v2"]);
  });

  it("resetView：组件进回收站（此前不进回收站且数据永久滞留）", () => {
    const w1 = inst("w1");
    localStorage.setItem(layoutKey("v2"), JSON.stringify([w1]));
    localStorage.setItem(notesKey("w1"), "便签内容");
    useWidgetStore.getState().resetView("v2");
    const st = useWidgetStore.getState();
    expect(st.trash).toHaveLength(1);
    expect(st.trash[0]).toMatchObject({ id: "w1", view: "v2" });
    expect(JSON.parse(localStorage.getItem(layoutKey("v2")) ?? "[]")).toHaveLength(0);
    expect(localStorage.getItem(notesKey("w1"))).toBe("便签内容");
  });

  it("P0 防线：其它屏布局仍引用的实例，清空回收站不销毁其数据桶", () => {
    localStorage.setItem(notesKey("w1"), "共享便签");
    // 屏 1 的布局仍引用 w1（copyScreenLayout 保留实例 id 的共享语义）。
    localStorage.setItem("focus-desk.screen.1.widgets.vx.v1", JSON.stringify([inst("w1")]));
    useWidgetStore.setState({
      trash: [{ ...inst("w1"), view: "v1", deletedAt: new Date().toISOString() }]
    });
    useWidgetStore.getState().emptyWidgetTrash();
    expect(useWidgetStore.getState().trash).toHaveLength(0);
    // 数据桶必须存活——屏 1 的组件还在用它。
    expect(localStorage.getItem(notesKey("w1"))).toBe("共享便签");
  });

  it("P0 防线：无任何引用时，彻底删除照常清理数据桶", () => {
    localStorage.setItem(notesKey("w2"), "孤儿数据");
    useWidgetStore.setState({
      trash: [{ ...inst("w2"), view: "v1", deletedAt: new Date().toISOString() }]
    });
    useWidgetStore.getState().purgeWidget("w2");
    expect(useWidgetStore.getState().trash).toHaveLength(0);
    expect(localStorage.getItem(notesKey("w2"))).toBeNull();
  });

  it("P0 防线：同屏其它视图的布局同样算活引用（数据保留）", () => {
    localStorage.setItem(notesKey("w3"), "内容");
    useWidgetStore.setState({
      trash: [{ ...inst("w3"), view: "v1", deletedAt: new Date().toISOString() }]
    });
    // v2 视图的布局里仍引用 w3：无论引用来自哪块屏，活布局即活数据。
    localStorage.setItem(layoutKey("v2"), JSON.stringify([inst("w3")]));
    useWidgetStore.getState().emptyWidgetTrash();
    expect(localStorage.getItem(notesKey("w3"))).toBe("内容");
  });

  /* FS-10（全局审查修复）：引用扫描此前只匹配 `<key>`（`.v1$`），不扫 E18 轮换
     出的 `<key>.bak`。**主键缺失/损坏时 `.bak` 是唯一可用布局**，里面的引用照样
     算存活——只扫主键会让这种情形下仍被备份引用的数据桶（图库/涂鸦的磁盘副本）
     被永久删除。 */
  it("FS-10：主键缺失、仅 .bak 布局键仍引用时，清空回收站不销毁数据桶", () => {
    localStorage.setItem(notesKey("w4"), "备份里还有");
    // 主键缺失（初次轮换前被外部清掉 / 写失败），上一份好数据只剩 .bak。
    localStorage.setItem(`${layoutKey("v2")}.bak`, JSON.stringify([inst("w4")]));
    useWidgetStore.setState({
      trash: [{ ...inst("w4"), view: "v1", deletedAt: new Date().toISOString() }]
    });
    useWidgetStore.getState().emptyWidgetTrash();
    expect(localStorage.getItem(notesKey("w4"))).toBe("备份里还有");
  });

  it("FS-10：主键损坏时同样回退 .bak 判引用（数据保留）", () => {
    localStorage.setItem(notesKey("w4b"), "备份里还有");
    localStorage.setItem(layoutKey("v2"), "{corrupt!!");
    localStorage.setItem(`${layoutKey("v2")}.bak`, JSON.stringify([inst("w4b")]));
    useWidgetStore.setState({
      trash: [{ ...inst("w4b"), view: "v1", deletedAt: new Date().toISOString() }]
    });
    useWidgetStore.getState().emptyWidgetTrash();
    expect(localStorage.getItem(notesKey("w4b"))).toBe("备份里还有");
  });

  /* P1-02（FS-10 引入的回归）：`.bak` 曾被当成与主键等价的活引用，于是「永久删除」
     永不生效——removeWidget 落盘新布局（不含该实例）时，E18 把**仍含该实例**的
     上一份布局轮换进 `.bak`，随后的引用检查必然在 `.bak` 命中，removeInstanceData
     永不执行；30 天保留与清空回收站双双失效。判据必须与读取侧一致：主键可用时
     读取永远不看 `.bak`。 */
  it("P1-02：走完整落盘流程（removeWidget → 轮换 .bak）后，彻底删除销毁数据桶", () => {
    const w5 = inst("w5");
    // 主键里的上一份真实布局（上次落盘结果）。
    localStorage.setItem(layoutKey("v1"), JSON.stringify([w5]));
    useWidgetStore.setState({ activeView: "v1", instances: [w5], groups: [], trash: [] });
    localStorage.setItem(notesKey("w5"), "用户要删掉的便签");

    useWidgetStore.getState().removeWidget("w5");
    flushWidgetLayoutSync(); // 触发 E18：主键写 []，含 w5 的旧布局进 .bak
    expect(localStorage.getItem(layoutKey("v1"))).toBe("[]");
    expect(JSON.parse(localStorage.getItem(`${layoutKey("v1")}.bak`) ?? "[]")).toHaveLength(1);

    useWidgetStore.getState().purgeWidget("w5");
    expect(useWidgetStore.getState().trash).toHaveLength(0);
    expect(localStorage.getItem(notesKey("w5"))).toBeNull();
  });

  it("P1-02：主键可用的空数组 + .bak 有旧引用 → 仍按无引用销毁（不被旧快照挡住）", () => {
    localStorage.setItem(notesKey("w6"), "旧快照内容");
    localStorage.setItem(layoutKey("v2"), "[]");
    localStorage.setItem(`${layoutKey("v2")}.bak`, JSON.stringify([inst("w6")]));
    useWidgetStore.setState({
      trash: [{ ...inst("w6"), view: "v1", deletedAt: new Date().toISOString() }]
    });
    useWidgetStore.getState().emptyWidgetTrash();
    expect(localStorage.getItem(notesKey("w6"))).toBeNull();
  });

  /* FS-07（全局审查修复）：setActiveView 在 flush 之后无条件再整表写一次——
     无待落盘编辑时纯写放大（序列化 + .bak 轮换 + 镜像 IPC + Rust 对账）。 */
  it("FS-07：切视图时内存与 LS 已一致则不重复整表写", () => {
    const shape = [inst("w1")];
    localStorage.setItem(layoutKey("v1"), JSON.stringify(shape));
    useWidgetStore.setState({ activeView: "v1", instances: shape, groups: [] });
    const spy = vi.spyOn(Storage.prototype, "setItem");
    try {
      useWidgetStore.getState().setActiveView("v2");
      expect(spy.mock.calls.filter(([k]) => k === layoutKey("v1"))).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
    // 确有差异时仍照常补写（防内存/磁盘分叉）。
    useWidgetStore.setState({ activeView: "v2", instances: [inst("w9")] });
    localStorage.setItem(layoutKey("v2"), "[]");
    const spy2 = vi.spyOn(Storage.prototype, "setItem");
    try {
      useWidgetStore.getState().setActiveView("v1");
      expect(spy2.mock.calls.filter(([k]) => k === layoutKey("v2")).length).toBeGreaterThan(0);
    } finally {
      spy2.mockRestore();
    }
  });

  it("duplicateView：新视图 + 实例重造 id + 数据桶搬家 + 编组不随行", () => {
    localStorage.setItem(
      layoutKey("v1"),
      JSON.stringify([inst("w1", { groupId: "g1" }), inst("w2", { type: "clock" })])
    );
    localStorage.setItem(notesKey("w1"), "要带走的便签");
    const nid = useWidgetStore.getState().duplicateView("v1", "默认（副本）");
    expect(nid).toBeTruthy();
    const st = useWidgetStore.getState();
    expect(st.views).toHaveLength(3);
    expect(st.views.at(-1)).toMatchObject({ id: nid, name: "默认（副本）" });
    const cloned = JSON.parse(localStorage.getItem(layoutKey(nid)) ?? "[]") as WidgetInstance[];
    expect(cloned).toHaveLength(2);
    // id 全新、groupId 剥离。
    expect(cloned.map((c) => c.id).sort()).not.toContain("w1");
    expect(cloned.every((c) => c.groupId === undefined)).toBe(true);
    // 数据桶随 id 搬家。
    expect(localStorage.getItem(notesKey(cloned[0].id))).toBe("要带走的便签");
    // 源视图不动。
    expect(JSON.parse(localStorage.getItem(layoutKey("v1")) ?? "[]")).toHaveLength(2);
  });

  it("duplicateView：侧栏成员随副本重映射 id，容器配置一并带过去", () => {
    localStorage.setItem(layoutKey("v1"), JSON.stringify([inst("w1"), inst("w2", { type: "clock" })]));
    localStorage.setItem(
      shelfKey("v1"),
      JSON.stringify({
        version: 1,
        enabled: true,
        x: 0.2,
        y: 0.4,
        miniW: 180,
        members: [{ instanceId: "w1" }, { instanceId: "ghost" }]
      })
    );
    const nid = useWidgetStore.getState().duplicateView("v1", "副本");
    const cloned = JSON.parse(localStorage.getItem(layoutKey(nid)) ?? "[]") as WidgetInstance[];
    const shelf = JSON.parse(localStorage.getItem(shelfKey(nid)) ?? "{}") as {
      x?: number;
      y?: number;
      miniW?: number;
      members?: { instanceId: string }[];
    };
    /* 旧 id 已在副本里换新：不重映射就全是“组件缺失”，且 ghost 这类
       源视图里就已悬空的引用不该随行。 */
    expect(shelf.members).toHaveLength(1);
    expect(cloned.map((c) => c.id)).toContain(shelf.members![0].instanceId);
    expect(shelf.x).toBe(0.2);
    expect(shelf.y).toBe(0.4);
    expect(shelf.miniW).toBe(180);
  });

  it("duplicateView：源视图不存在返回空串", () => {
    expect(useWidgetStore.getState().duplicateView("ghost", "x")).toBe("");
  });

  it("exportLayout 带侧栏成员；importLayout 还原，老文件不动现有侧栏", () => {
    useWidgetStore.setState({
      instances: [inst("w1"), inst("w2")],
      shelf: { ...useWidgetStore.getState().shelf, enabled: true, members: [{ instanceId: "w2" }] }
    });
    const json = useWidgetStore.getState().exportLayout();
    expect((JSON.parse(json) as { shelf?: { members?: unknown } }).shelf?.members).toEqual([{ instanceId: "w2" }]);

    // 新机先清空：导入后成员表回到文件里的样子（实例 id 原样保留，引用对得上）。
    useWidgetStore.setState({ instances: [], shelf: { ...useWidgetStore.getState().shelf, members: [] } });
    expect(useWidgetStore.getState().importLayout(json)).toBe(true);
    expect(useWidgetStore.getState().shelf.members).toEqual([{ instanceId: "w2" }]);
    expect(
      useWidgetStore
        .getState()
        .instances.map((i) => i.id)
        .sort()
    ).toEqual(["w1", "w2"]);

    // 老格式（version 1 没有 shelf 字段）：不得把现有侧栏清空。
    const legacy = JSON.stringify({ version: 1, instances: [inst("w1"), inst("w2")] });
    expect(useWidgetStore.getState().importLayout(legacy)).toBe(true);
    expect(useWidgetStore.getState().shelf.members).toEqual([{ instanceId: "w2" }]);
  });

  it("setActiveView：新视图继承文件夹展示配置（成员清空），已落过盘的视图不继承", () => {
    useWidgetStore.setState({
      activeView: "v1",
      instances: [inst("w1")],
      shelf: {
        ...useWidgetStore.getState().shelf,
        enabled: true,
        x: 0.12,
        y: 0.3,
        miniW: 200,
        members: [{ instanceId: "w1" }]
      }
    });
    // v2 从未持久化过文件夹键 → 继承「开着 / 位置 / 400」，但成员从空开始。
    localStorage.removeItem(shelfKey("v2"));
    useWidgetStore.getState().setActiveView("v2");
    let st = useWidgetStore.getState();
    expect(st.shelf.enabled).toBe(true);
    expect(st.shelf.x).toBe(0.12);
    expect(st.shelf.y).toBe(0.3);
    expect(st.shelf.miniW).toBe(200);
    expect(st.shelf.members).toEqual([]);
    expect(localStorage.getItem(shelfKey("v2"))).not.toBeNull();

    // v2 现在有自己的一份（用户关掉文件夹 + 改了位置）：再切回来不得被继承逻辑覆盖。
    localStorage.setItem(
      shelfKey("v2"),
      JSON.stringify({ version: 1, enabled: false, x: 0.9, y: 0.7, miniW: 168, members: [] })
    );
    useWidgetStore.getState().setActiveView("v1");
    useWidgetStore.getState().setActiveView("v2");
    st = useWidgetStore.getState();
    expect(st.shelf.enabled).toBe(false);
    expect(st.shelf.x).toBe(0.9);
    expect(st.shelf.y).toBe(0.7);
    expect(st.shelf.miniW).toBe(168);
  });

  it("reorderViews：移动到目标位置并持久化", () => {
    useWidgetStore.getState().reorderViews("v2", "v1");
    const st = useWidgetStore.getState();
    expect(st.views.map((v) => v.id)).toEqual(["v2", "v1"]);
    expect(
      (JSON.parse(localStorage.getItem("focus-desk.screen.0.widgets.views.v1") ?? "[]") as { id: string }[]).map(
        (v) => v.id
      )
    ).toEqual(["v2", "v1"]);
    // 非法输入 no-op。
    useWidgetStore.getState().reorderViews("ghost", "v1");
    expect(useWidgetStore.getState().views.map((v) => v.id)).toEqual(["v2", "v1"]);
  });

  it("WD-11：from<to 的下向拖拽落点与契约一致（A 拖到 C 行上 → A 占 C 位）", () => {
    // 重置为 [v1, v2] 基础上扩为 [v1, v2, v3, v4]。
    useWidgetStore.setState({
      views: [
        { id: "v1", name: "一" },
        { id: "v2", name: "二" },
        { id: "v3", name: "三" },
        { id: "v4", name: "四" }
      ]
    });
    // 把 v1 拖到 v3 行上：契约（beforeId）预期 v1 落在 v3 的位置。
    useWidgetStore.getState().reorderViews("v1", "v3");
    expect(useWidgetStore.getState().views.map((v) => v.id)).toEqual(["v2", "v1", "v3", "v4"]);
    // 上向（from>to）不受影响：v4 移到 v2 行上 → v4 占 v2 的位置。
    useWidgetStore.getState().reorderViews("v4", "v2");
    expect(useWidgetStore.getState().views.map((v) => v.id)).toEqual(["v4", "v2", "v1", "v3"]);
  });
});

describe("P2-23 整表替换前把被替换实例写入回收站", () => {
  beforeEach(() => {
    localStorage.clear();
    useWidgetStore.setState({
      screenId: "0",
      views: [
        { id: "v1", name: "默认" },
        { id: "v2", name: "工作" }
      ],
      activeView: "v1",
      instances: [],
      groups: [],
      trash: [],
      templates: []
    });
  });

  it("applyTemplate：被替换实例进回收站（view=活动视图），数据桶可被 purge 清理且磁贴不降级", () => {
    useWidgetStore.setState({
      instances: [inst("w1")],
      templates: [{ id: "tp1", name: "模板", createdAt: Date.now(), instances: [inst("tx")] }]
    });
    useWidgetStore.getState().setDock({ enabled: true, tiles: [{ id: "tile1", type: "notes", instanceId: "w1" }] });
    localStorage.setItem(notesKey("w1"), "旧便签");

    expect(useWidgetStore.getState().applyTemplate("tp1")).toBe(true);
    const st = useWidgetStore.getState();
    expect(st.trash.find((t) => t.id === "w1")).toMatchObject({ view: "v1" });
    expect(st.instances.map((i) => i.id)).not.toContain("w1");
    // 进回收站 = 可恢复：磁贴保持绑定（此前会被对账摘掉 instanceId）。
    expect(st.dock.tiles[0]).toMatchObject({ id: "tile1", instanceId: "w1" });
    // 数据桶随回收站条目可被彻底删除清理（此前永久滞留）。
    useWidgetStore.getState().purgeWidget("w1");
    expect(useWidgetStore.getState().trash.find((t) => t.id === "w1")).toBeUndefined();
    expect(localStorage.getItem(notesKey("w1"))).toBeNull();
  });

  it("importLayout：被替换实例进回收站；新布局沿用同 id 时不进回收站（不制造重复条目）", () => {
    useWidgetStore.setState({ instances: [inst("w1"), inst("w2")], trash: [] });
    localStorage.setItem(notesKey("w1"), "旧便签");

    expect(useWidgetStore.getState().importLayout(JSON.stringify({ version: 1, instances: [inst("n1")] }))).toBe(true);
    let st = useWidgetStore.getState();
    expect(st.trash.map((t) => t.id).sort()).toEqual(["w1", "w2"]);
    expect(st.trash.every((t) => t.view === "v1")).toBe(true);
    expect(st.instances.map((i) => i.id)).toEqual(["n1"]);

    // 导入自身快照（实例 id 仍在画布上）不该把当前实例也塞进回收站。
    expect(useWidgetStore.getState().importLayout(JSON.stringify({ version: 1, instances: [inst("n1")] }))).toBe(true);
    st = useWidgetStore.getState();
    expect(st.trash.map((t) => t.id).sort()).toEqual(["w1", "w2"]);
    expect(st.instances.map((i) => i.id)).toEqual(["n1"]);
  });
});

/* P3-15（全局审查修复）：删除视图此前只清布局 / 编组 / 侧栏键，时间线快照
   （每视图 ≤20 条**全量**快照）永久留在 LS 与 SQLite 镜像里挤占配额。 */
describe("P3-15 删除视图清理该视图的时间线快照", () => {
  beforeEach(() => {
    localStorage.clear();
    useWidgetStore.setState({
      screenId: "0",
      views: [
        { id: "v1", name: "默认" },
        { id: "v2", name: "工作" }
      ],
      activeView: "v1",
      instances: [],
      groups: [],
      trash: []
    });
  });

  it("removeView 清掉 LS 时间线主键与内存缓存（镜像走同一函数，Tauri 侧写 []）", () => {
    const tlKey = "focus-desk.screen.0.timeline.v2.v1";
    localStorage.setItem(
      tlKey,
      JSON.stringify([{ id: "s1", view: "v2", capturedAt: Date.now(), instances: [], groups: [] }])
    );
    expect(getTimelineEntries("v2")).toHaveLength(1);

    useWidgetStore.getState().removeView("v2");

    expect(localStorage.getItem(tlKey)).toBeNull();
    expect(getTimelineEntries("v2")).toEqual([]);
  });
});

/* P3-16（全局审查修复）：hasPersistedLayout 只认主键，而读取侧 loadInstances
   在主键缺失/损坏时回退 `<key>.bak`——只剩备份时会「布局回来了，却又多播种
   一排默认组件」。首播判定必须与读取侧同口径。 */
describe("P3-16 hasPersistedLayout 与读取侧同口径（认 .bak）", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("主键缺失但 .bak 存在 → 视为已落过盘；主键为合法空数组同样算", () => {
    expect(hasPersistedLayout("v9")).toBe(false);
    localStorage.setItem(`${layoutKey("v9")}.bak`, JSON.stringify([inst("w1")]));
    expect(hasPersistedLayout("v9")).toBe(true);
    localStorage.removeItem(`${layoutKey("v9")}.bak`);
    localStorage.setItem(layoutKey("v9"), "[]");
    expect(hasPersistedLayout("v9")).toBe(true);
  });
});

describe("X-1/X-9（第五轮审查修复）：views 持久化兜底 + 幽灵活动视图回落", () => {
  const viewsKeyOf = () => "focus-desk.screen.0.widgets.views.v1";

  beforeEach(() => {
    localStorage.clear();
    useWidgetStore.setState({
      screenId: "0",
      views: [
        { id: "v1", name: "默认" },
        { id: "v2", name: "工作" }
      ],
      activeView: "v1",
      instances: [],
      groups: [],
      trash: []
    });
  });

  it("X-1：saveViews 写前 .bak 轮换——内容变化才转存上一份好数据", () => {
    useWidgetStore.getState().addView("专注");
    // 首次保存：主键此前无值，不产生备份。
    expect(JSON.parse(localStorage.getItem(viewsKeyOf())!).length).toBe(3);
    expect(localStorage.getItem(`${viewsKeyOf()}.bak`)).toBeNull();
    useWidgetStore.getState().addView("临时");
    // 第二次保存：上一份（3 视图）转存 .bak，主键为 4 视图。
    const bak = JSON.parse(localStorage.getItem(`${viewsKeyOf()}.bak`)!) as { id: string }[];
    expect(bak.length).toBe(3);
    expect(JSON.parse(localStorage.getItem(viewsKeyOf())!).length).toBe(4);
  });

  it("X-1：主键损坏回退 .bak，并就地自愈主键", () => {
    const good = JSON.stringify([
      { id: "v1", name: "默认" },
      { id: "v2", name: "工作" }
    ]);
    localStorage.setItem(viewsKeyOf(), good);
    localStorage.setItem(`${viewsKeyOf()}.bak`, good);
    // 单键损坏（写一半断电形态）。
    localStorage.setItem(viewsKeyOf(), '{"views":[{"id":"v1","na');
    const views = loadViews();
    expect(views.map((v) => v.id)).toEqual(["v1", "v2"]);
    // 自愈：损坏的主键已被 .bak 好值回写，下一次 viewsHeal/保存即可收敛。
    expect(localStorage.getItem(viewsKeyOf())).toBe(good);
  });

  it("X-1：主备俱坏回落默认表（DB 采纳分支在 jsdom 非 Tauri 环境不触发）", () => {
    localStorage.setItem(viewsKeyOf(), "{corrupted!!");
    localStorage.setItem(`${viewsKeyOf()}.bak`, "]] not json");
    const views = loadViews();
    expect(views.length).toBeGreaterThan(0);
    expect(views.every((v) => typeof v.id === "string" && typeof v.name === "string")).toBe(true);
  });
});
