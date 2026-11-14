import { loadDock, saveDock, sweepDockTileDataRemovals } from "./store/persist/dock";
export {
  DEFAULT_DOCK,
  cancelDockTileDataRemoval,
  finalizeDockTileDataRemoval,
  hasPersistedDock,
  parseDockConfig,
  sweepDockTileDataRemovals
} from "./store/persist/dock";
import { loadTemplates, loadTrash, purgeExpiredTrash, saveTrash } from "./store/persist/views-trash";
export { loadTrash, loadTemplates, purgeExpiredTrash } from "./store/persist/views-trash";
import { loadShelf, saveShelf } from "./store/persist/shelf";
export { loadShelf, saveShelf } from "./store/persist/shelf";
export type { ShelfConfig, ShelfMember } from "./shelf/shelf-config";
import { create } from "zustand";
import { subscribeWithSelector } from "zustand/middleware";
import { isTauri } from "../lib/tauri";
import { isValidGroup, sanitizeGroups, type WidgetGroup } from "./widget-groups";
export type { WidgetGroup, MergeTarget } from "./widget-groups";
import { isPersistSuspended } from "../lib/persist-gate";
import { useSettingsStore } from "../store/settings-store";
import { loadWidgetConfig } from "./widget-config";
import { dockTileInstanceId } from "./dock/dock-logic";
import { createDockTile, findDockTileConflict, timetableDataInConfig } from "./store/codec";

/* R1 拆分第 1 步：纯类型迁往 ./store/types、纯 codec 迁往 ./store/codec，
 * 此处 re-export 保持既有 import 路径（"./widget-store"）不变。 */
export type {
  ViewId,
  WidgetInstance,
  ViewDef,
  LayoutTemplate,
  TrashWidget,
  DockEdge,
  DockSnap,
  DockTile,
  DockMouseActions,
  DockTakeoverConfig,
  DockConfig,
  DockDrag
} from "./store/types";
export { TRASH_RETENTION_DAYS } from "./store/types";
export {
  LABEL_LENGTH_LIMIT,
  createDockTile,
  findDockTileConflict,
  isValidInstance,
  isValidTrash,
  timetableDataInConfig
} from "./store/codec";
import type { WidgetInstance, ViewDef, DockTile, DockConfig } from "./store/types";
import {
  SHELF_GLOBAL_VIEW,
  groupsKeyFor,
  isReservedViewId,
  layoutKeyFor,
  shelfKeyFor,
  viewsKeyFor
} from "./store/persist/keys";
import { currentScreenId } from "./store/persist/screen";
import { replaceGroups, replaceInstances, writeShelf, writeViews } from "./store/persist/backend";
import { loadView, loadViews } from "./store/persist/views";
/* R1 第 3 步：状态契约迁往 ./store/state，领域共享件（几何 / z 序 / 组墓碑 /
   动画标记 / 退场窗口定向删除）迁往 ./store/domain/shared。下方单条 export
   保持既有 import 路径（"./widget-store"）不变。 */
import { createDockActions } from "./store/domain/dock-actions";
import { createShelfActions, defaultShelf, reconcileShelfAgainst } from "./store/domain/shelf-actions";
/* 「实例还活着吗」的单一判据（磁贴 / 侧栏 / 编组共用；作用域显式传入）。 */
import { ALL_VIEWS, liveInstanceIds, shelfLiveScope } from "./store/live-instances";
import { createGroupActions } from "./store/domain/group-actions";
import { createWidgetActions } from "./store/domain/widget-actions";
import { createSelectionActions } from "./store/domain/selection-actions";
import { createTemplateActions } from "./store/domain/template-actions";
import { createViewActions } from "./store/domain/view-actions";
import { registerWidgetStoreApi } from "./store/domain/api";
import {
  ARROW_DELTA,
  GRID,
  MAX_Z,
  clampFree,
  ensureCounterAbove,
  markEntering,
  markPulse,
  snapToGrid,
  syncZCounter
} from "./store/domain/shared";
/* FC-03：clampFree 一并外露——WidgetCanvas 的 reclamp 需要「这个坐标会不会
   被夹」的判定（与 alignMoveWidget / updateGroup 的夹取是同一个实现），
   在组件里手写 `innerWidth - 40` 会是第二个事实源。 */
export { ARROW_DELTA, GRID, MAX_Z, clampFree, markEntering, markPulse, snapToGrid };
import type { WidgetState } from "./store/state";
import { registerPersistRuntime } from "./store/persist/runtime";
import { applyAppDockFromBackend } from "./appdock/appdock-store";
import {
  flushWidgetLayoutSync,
  hasStoredLayout,
  isLiveInstance,
  loadGroups,
  loadInstances,
  saveGroups,
  saveInstances,
  sanitizeInstances
} from "./store/persist/layout";
export {
  flushWidgetLayoutSync,
  isLayoutWritesSuppressed,
  isLiveInstance,
  isZOnlyChange,
  loadGroups,
  loadInstances,
  saveInstances,
  withLayoutWritesSuppressed
} from "./store/persist/layout";
export { DEFAULT_VIEWS, loadViews } from "./store/persist/views";
export { getScreenId, currentScreenId, readPersistedSettingsScreen } from "./store/persist/screen";
export { useWidgetUIStore } from "./store/ui-store";
import { localStorageWriteWithBackup, notifySaveFailure, readScreenArray } from "./store/persist/ls";
export { localStorageWriteWithBackup } from "./store/persist/ls";
import { scheduleWidgetWindowReconcile } from "./window-reconcile";

/**
 * 小组件布局 store（zustand + subscribeWithSelector）。
 *
 * 职责：多视图（home/work/focus + 用户自建）下小组件实例的布局、z 序、
 * 回收站与编辑会话状态的唯一事实来源。持久化为双后端镜像（localStorage
 * 权威 + SQLite setSetting 镜像，300ms 尾随防抖、单次 stringify 复用）；
 * 拖拽/缩放期间挂起跨窗口广播（见 cross-window），pointerup 一次性提交；
 * hydrate 以 localStorage 为权威源，DB 落后时回写自愈（B-2）。
 */

/** 显示名/组名的持久化长度上限、实例/回收站结构校验、ViewId 等纯类型
 *  已迁往 ./store/codec 与 ./store/types（R1 拆分第 1 步），本文件 re-export。 */

/**
 * 岛上「+」（类型选择器 / 配置面板 / 图库）加磁贴的工厂。课程表这类全应用
 * 只有一份数据的类型：画布已有同类型实例时直接绑定该实例——磁贴与画布卡片
 * 读写同一份 widget-config，画布导入的课表即刻在岛上可见，磁贴里导入/编辑
 * 也会同步回画布并持久化。其余类型维持无实例磁贴语义（天气/快捷方式等允许
 * 磁贴私有数据）。绑定后由入岛去重规则兜底：同一实例不会被重复添加。
 */
export function createDockTileAutoBound(type: string): DockTile {
  if (type === "timetable") {
    const candidates = useWidgetStore.getState().instances.filter((i) => i.type === "timetable");
    const withData = candidates.find((i) => timetableDataInConfig(loadWidgetConfig(i.id)));
    const pick = withData ?? candidates[0];
    if (pick) return createDockTile(type, pick.id);
  }
  return createDockTile(type);
}

/* ---- P0-3：removeDockTile 的磁贴私有数据延迟清理（撤销窗口内可恢复） ---- */

/** 屏号模块态（getScreenId / currentScreenId / setCurrentScreen /
 *  readPersistedSettingsScreen）已迁往 ./store/persist/screen（R1 第 2 步），
 *  本文件 re-export 保持既有 import 路径不变。 */

/**
 * True when a layout has ever been persisted for `view` (including an empty
 * `[]`). `loadInstances` can't distinguish "no layout yet" from "user deleted
 * every widget", so seeding defaults must be gated on key presence, not on the
 * loaded array being empty.
 *
 * P3-16（全局审查修复）：判定放在读取侧旁边（`hasStoredLayout`）并与它同口径
 * ——主键缺失/损坏时 `loadInstances` 回退 `<key>.bak`，`.bak` 同样是「落过盘」
 * 的证据。只认主键时，只剩备份的视图会「布局恢复了，却又多播种一排默认组件」。
 */
export function hasPersistedLayout(view: string): boolean {
  return hasStoredLayout(view);
}

/**
 * 已下线的小组件类型（如「应用启动器」，功能并入快捷方式）见 ./store/codec
 * 的 RETIRED_TYPES（R1 迁移）。读取布局时剔除对应实例：注册表里已无该类型，
 * 留着只会渲染成空白卡/报错。
 */

// 页面卸载/退出前强制落盘，避免防抖窗口内的最后几次编辑被浏览器关闭丢弃。
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", flushWidgetLayoutSync);
  window.addEventListener("beforeunload", flushWidgetLayoutSync);
}

/* ── 设置导出/导入：跨屏布局快照（GeneralPage「导出/导入设置」专用） ──
   此前的导出只带当前管理屏的实例表（无编组），导入又借 importLayout 逐视图
   写回——saveInstances/saveGroups 是单槽防抖，多视图循环里后者顶掉前者，只
   有最后一个视图真正落盘；且 importLayout 内 sanitizeGroups 拿「上一个活动
   视图」的内存组污染导入视图，编组全灭。这里改为整屏快照：立即落盘（绕开
   防抖）+ 后端 layout 写命令 + 逐视图 state:layout 投影（接收端自带屏号过滤
   与落盘对账），编组随实例同进同出。 */

/** 屏幕分区的持久化键（导入/导出需直取任意分区，绕过 currentScreen）
 *  见 ./store/persist/keys 的 *For 变体（R1 第 2 步迁移）；
 *  主/备两段读取见 ./store/persist/ls 的 readScreenArray。 */

function isViewDefLike(v: unknown): v is ViewDef {
  return (
    !!v &&
    typeof v === "object" &&
    typeof (v as Record<string, unknown>).id === "string" &&
    typeof (v as Record<string, unknown>).name === "string" &&
    /* FS-03（全局审查修复）：与元数据键同名的保留视图 id 一律不算合法视图
       ——放行会让 layoutKey(view) 撞上 viewsKey/trashKey，实例数组被写进
       元数据键（重启后视图表整空）。导入、导出与远端包三条路径共用本判据。 */
    !isReservedViewId((v as Record<string, unknown>).id)
  );
}

/** 单个屏幕分区的布局快照（设置导出载荷的 `screens[<id>]`）。 */
type ScreenLayoutSnapshot = {
  views: ViewDef[];
  layouts: Record<string, unknown[]>;
  groups: Record<string, unknown[]>;
};

/**
 * 导出全部屏幕分区（含当前屏与无显示器在线的历史屏）的视图表 / 布局 / 编组。
 * 视图表读不出来的屏整屏跳过：宁可少备一个屏，也不能导出空视图表——恢复端
 * 会把空表当真，把该屏视图清光。
 */
export function exportScreenLayoutSnapshots(): Record<string, ScreenLayoutSnapshot> {
  const screens = new Set<string>([currentScreenId()]);
  const keyRe = /^focus-desk\.screen\.(\d+)\./;
  for (let i = 0; i < localStorage.length; i++) {
    const m = (localStorage.key(i) ?? "").match(keyRe);
    if (m) screens.add(m[1]);
  }
  const out: Record<string, ScreenLayoutSnapshot> = {};
  for (const sid of screens) {
    const viewsRaw = readScreenArray(viewsKeyFor(sid));
    if (viewsRaw === null) continue;
    const views = viewsRaw.filter(isViewDefLike);
    const layouts: Record<string, unknown[]> = {};
    const groups: Record<string, unknown[]> = {};
    for (const v of views) {
      const inst = readScreenArray(layoutKeyFor(sid, v.id));
      if (inst !== null) layouts[v.id] = inst;
      const gr = readScreenArray(groupsKeyFor(sid, v.id));
      if (gr !== null) groups[v.id] = gr;
    }
    out[sid] = { views, layouts, groups };
  }
  return out;
}

/**
 * 整屏写入视图表 / 布局 / 编组（设置导入专用）：元素级校验 + 立即落盘
 * （localStorage 写前备份轮换 + 后端权威写命令，绕开单槽防抖）+ 逐视图
 * state:layout 投影，让该屏在线的桌面窗口即时应用。回收站不在设置导出
 * 范围内：载荷原样带回该屏现有数据。视图表缺失/损坏 → 整屏拒绝（返回
 * false），不做半吊子覆盖。
 */
export function importScreenLayoutSnapshot(
  screenId: string,
  snap: { views?: unknown; layouts?: unknown; groups?: unknown }
): boolean {
  if (!Array.isArray(snap.views)) return false;
  const views = (snap.views as unknown[]).filter(isViewDefLike);
  if (views.length === 0) return false;
  const layouts = (snap.layouts ?? {}) as Record<string, unknown>;
  const groups = (snap.groups ?? {}) as Record<string, unknown>;
  /* P3-18（第三轮审查修复）：整表写是并发未挂闸门的低概率漏点——恢复备份
     进行中（N-13 口径），迟到的导入写不得把恢复前的旧布局/视图表盖回共享
     LS 与权威库；内存 setState 照常（内存态短暂跟进无害，恢复以 reload 收尾）。 */
  const persistAllowed = !isPersistSuspended();
  /* F2-10：导入是整表替换——快照里没有、目标屏原先有的视图会被这次导入删掉。
     先拍下它们的 id，写完全部新数据后清理这些视图的孤儿键（见函数尾部）。
     内存 views 只对「本窗管理的屏」可信，其它屏退回 localStorage 权威。 */
  const prevViews: ViewDef[] =
    screenId === currentScreenId()
      ? useWidgetStore.getState().views
      : ((readScreenArray(viewsKeyFor(screenId)) ?? []).filter(isViewDefLike) as ViewDef[]);
  if (persistAllowed) {
    try {
      localStorageWriteWithBackup(viewsKeyFor(screenId), JSON.stringify(views));
    } catch {
      notifySaveFailure();
    }
  }
  for (const v of views) {
    const rawList = Array.isArray(layouts[v.id]) ? (layouts[v.id] as unknown[]) : [];
    // isLiveInstance 与读取路径同口径（含几何/z 的有限性校验）：导入侧不
    // 复活读取侧会丢弃的损坏条目。
    const instances = sanitizeInstances(rawList.filter(isLiveInstance));
    const rawGroups = Array.isArray(groups[v.id]) ? (groups[v.id] as unknown[]).filter(isValidGroup) : [];
    const pair = sanitizeGroups(rawGroups, instances);
    const layoutJson = JSON.stringify(pair.instances);
    const groupsJson = JSON.stringify(pair.groups);
    if (persistAllowed) {
      try {
        localStorageWriteWithBackup(layoutKeyFor(screenId, v.id), layoutJson);
        localStorageWriteWithBackup(groupsKeyFor(screenId, v.id), groupsJson);
      } catch {
        notifySaveFailure();
      }
      if (isTauri()) {
        // M3：整表替换（replace=true）——导入是「这份就是全部」，未出现的旧
        // 条目必须消失；快照缺失/损坏也由后端校验拒绝，不会半吊子覆盖。
        replaceInstances(screenId, v.id, pair.instances);
        replaceGroups(screenId, v.id, pair.groups);
      }
    }
  }
  if (isTauri() && persistAllowed) {
    writeViews(screenId, views);
  }
  /* F2-10②：被这次导入删掉的视图——布局 / 编组 / 侧栏成员键（含 `.bak`）与
     SQLite 镜像一并清理。此前导入只写不删：目标屏原有而快照缺的视图其
     layout/groups/shelf 键成不可达孤儿（读路径永远走不到、配额永久占用，
     备份恢复到别的机器时又被整键带过去）。视图 id 是 uuid，不复用。 */
  const liveViewIds = new Set(views.map((v) => v.id));
  for (const gone of prevViews) {
    if (liveViewIds.has(gone.id)) continue;
    const keys = [layoutKeyFor(screenId, gone.id), groupsKeyFor(screenId, gone.id), shelfKeyFor(screenId, gone.id)];
    try {
      for (const key of keys) {
        localStorage.removeItem(key);
        localStorage.removeItem(`${key}.bak`);
      }
    } catch {
      // best-effort：LS 不可用时镜像清理照常（读取侧也不会看到孤儿键）
    }
    if (isTauri() && persistAllowed) {
      replaceInstances(screenId, gone.id, []);
      replaceGroups(screenId, gone.id, []);
      writeShelf(screenId, gone.id, null);
    }
  }
  // 本窗管理的屏：同步刷新内存（活动视图若在被导入之列，重读刚落盘的数据），
  // 并把 z 计数器抬到导入后极值之上，避免新组件被压底。
  if (screenId === currentScreenId()) {
    const st = useWidgetStore.getState();
    const active = st.activeView;
    if (views.some((v) => v.id === active)) {
      const loaded = loadInstances(active);
      const pair = sanitizeGroups(loadGroups(active), loaded);
      useWidgetStore.setState({ views, instances: pair.instances, groups: pair.groups });
      syncZCounter(pair.instances, pair.groups);
    } else {
      useWidgetStore.setState({ views });
      syncZCounter(st.instances, st.groups);
    }
  }
  /* P2：后端写入（或失败）后触发一次窗口对账——目标屏原本可能没有任何
     widget 窗口（空屏 / 重置 / 新插显示器），此前导入只写 LS + 后端 +
     state:layout 投影，没有窗口接收时导入的组件在桌面上看不见，要等重启或
     下一次布局落盘才建窗。与 writeInstancesNow 同口径：写失败也照样对账
     （LS 权威已是新值，让 Rust 按镜像现状收敛一次）；persistAllowed=false
     （备份恢复进行中）不落库也就不对账。防抖合并连续多屏导入。 */
  if (isTauri() && persistAllowed) {
    /* 后端命令是异步的：给写链一个短窗口再对账（连续多屏导入由 reconcile
       自身合并）。导入的目标屏可能原本没有任何 widget 窗，漏这一拍会让导入
       的组件在桌面上不可见。 */
    window.setTimeout(() => scheduleWidgetWindowReconcile(), 600);
  }
  return true;
}

/* ---- P1：窗口对账边沿门控 ----
   reconcile_widget_windows 的语义只关心「该屏有无内容」的翻转——加首枚 / 删
   末枚磁贴或小组件才需要建 / 销该屏窗口。此前每次布局 / dock 落盘（拖动小组件
   的 300ms 防抖尾沿、设置页滑条提交）都排一次对账，Rust 主线程每次要跑一轮
   显示器枚举 + 槽位表读库 + 逐屏内容查询。这里维护与 Rust screen_has_content
   同口径的「本屏有内容」快照，仅边沿翻转（或快照未知）时才 schedule；两次
   落盘之间经旁路（如 removeView 直删布局键）改动内容的极端情况，由下一次
   落盘时的全量快照比对自愈，removeView 自身也走本门控。 */

/* ---- P0：实例数据的跨屏引用防线 ----
   copyScreenLayout 保留实例 id（两屏共用同一数据桶，「同一块便签放两块屏」
   是该特性的预期语义）。此前的销毁点（删视图 / 彻底删除 / 清空回收站 /
   逾期自动清除）一律无条件 removeInstanceData——在任意一屏触发都会把其它屏
   仍在使用的数据桶连根拔掉（便签/书签/日历/涂鸦/图库 + 磁盘副本立即丢失）。
   销毁前先扫所有屏的布局键：仍被任何布局引用的 id 只删几何条目、数据保留；
   没有任何引用才真正销毁。回收站条目不算引用（恢复后内容为空属可接受降级，
   跨屏活动引用才是要防的立即丢失）。 */

/** 扫描 localStorage 中所有屏的布局键，判断实例 id 是否仍被引用。
    excludeLayoutKeys 跳过指定键（调用方正要删除的那份布局）。
    扫描本身失败（存储不可用）时宁可误报「有引用」——多留一份数据无害，
    误销毁正在使用的数据才是事故。布局键形如
    `focus-desk.screen.<N>.widgets.<viewId>.v1`（viewId 为 uuid，不含点），
    views/view/trash 是同前缀的视图清单/活动视图/回收站键（值同样是「带 id
    的对象数组」，不排除会误判成引用）。 */

const initialViews = loadViews();
const initialView = loadView();

/* R1 注入缝接线：persist 落盘机器经 runtime 读内存态 / 推 layoutRev / 收尾对账。
   必须早于 create()——初始状态求值期就会调 purgeExpiredTrash（见下方 trash:
   purgeExpiredTrash(loadTrash())），届时 runtime 尚未注册会抛。
   访问器一律是惰性闭包：useWidgetStore 是下方 const，只有被调用时才求值
   （TDZ 风险因此不成立）；初始化期唯一被调用的 getRecycleRetentionDays 指向
   settings-store，与 widget-store 无循环。 */
registerPersistRuntime({
  getActiveView: () => useWidgetStore.getState().activeView,
  getInstances: () => useWidgetStore.getState().instances,
  getGroups: () => useWidgetStore.getState().groups,
  getDock: () => useWidgetStore.getState().dock,
  getTrash: () => useWidgetStore.getState().trash,
  setTrash: (trash) => useWidgetStore.setState({ trash }),
  bumpLayoutRev: () => useWidgetStore.setState((s) => ({ layoutRev: s.layoutRev + 1 })),
  reconcileDockTiles: () => reconcileDockTiles(),
  getRecycleRetentionDays: () => useSettingsStore.getState().extra.recycleRetentionDays,
  /* M3：`state:layout` 事件投影。只改内存（缓存/基线由 persist/backend 维护），
     不回调任何 save* 写路径。 */
  applyRemoteInstances: (view, instances) => {
    const st = useWidgetStore.getState();
    if (view !== st.activeView) return;
    // 事件仍是线上数据：与读取路径同口径过 isLiveInstance（毒坐标/毒 label
    // 不得进入 marquee / 置顶 / 渲染）。
    const clean = instances.filter(isLiveInstance);
    const pair = sanitizeGroups(st.groups, clean);
    syncZCounter(pair.instances, pair.groups);
    useWidgetStore.setState({
      instances: pair.instances,
      groups: pair.groups,
      layoutRev: st.layoutRev + 1
    });
    reconcileDockTiles();
  },
  applyRemoteGroups: (view, groups) => {
    const st = useWidgetStore.getState();
    if (view !== st.activeView) return;
    const pair = sanitizeGroups(groups.filter(isValidGroup), st.instances);
    syncZCounter(pair.instances, pair.groups);
    useWidgetStore.setState({
      instances: pair.instances,
      groups: pair.groups,
      layoutRev: st.layoutRev + 1
    });
  },
  applyRemoteViews: (views, activeView) => {
    const st = useWidgetStore.getState();
    const next = activeView && views.some((v) => v.id === activeView) ? activeView : st.activeView;
    useWidgetStore.setState({ views });
    if (next !== st.activeView || !views.some((v) => v.id === next)) {
      if (views.length > 0) st.setActiveView(views.some((v) => v.id === next) ? next : views[0].id);
    }
  },
  applyRemoteActiveView: (view) => {
    const st = useWidgetStore.getState();
    if (view !== st.activeView) st.setActiveView(view);
  },
  applyRemoteTrash: (trash) => {
    const st = useWidgetStore.getState();
    useWidgetStore.setState({ trash, layoutRev: st.layoutRev + 1 });
    reconcileDockTiles();
  },
  applyRemoteTemplates: (templates) => useWidgetStore.setState({ templates }),
  applyRemoteDock: (dock) => {
    const st = useWidgetStore.getState();
    useWidgetStore.setState({ dock, layoutRev: st.layoutRev + 1 });
  },
  applyRemoteShelf: (view, shelf) => {
    const st = useWidgetStore.getState();
    // null = 服务端删除了该视图的侧栏配置（关闭全局侧栏）：本窗必须回落到
    // 默认值，否则后续任意 saveShelf 都会把已删除的配置复活（P1-6）。
    if (shelf === null) {
      if (view !== SHELF_GLOBAL_VIEW && view !== st.activeView) return;
      useWidgetStore.setState({ shelf: defaultShelf(), layoutRev: st.layoutRev + 1 });
      return;
    }
    if (shelf.scope !== "global" && view !== st.activeView) return;
    useWidgetStore.setState({ shelf, layoutRev: st.layoutRev + 1 });
  },
  applyRemoteAppDock: (config) => {
    applyAppDockFromBackend(config);
  }
});

export const useWidgetStore = create<WidgetState>()(
  subscribeWithSelector((set, get, api) => ({
    ...createTemplateActions({ set, get }),
    ...createViewActions({ set, get }),
    ...createSelectionActions({ set, get }),
    ...createWidgetActions({ set, get, api }),
    ...createGroupActions({ set, get, api }),
    ...createDockActions({ set, get }),
    ...createShelfActions({ set, get }),
    instances: [],
    // P2-5：布局修订号，任何布局写路径 +1（见 bumpLayoutRev）。
    layoutRev: 0,
    groups: [],
    screenId: currentScreenId(),
    editMode: false,
    selectedId: null,
    selectedIds: [],
    activeView: initialView,
    views: initialViews,
    trash: purgeExpiredTrash(loadTrash()),
    templates: loadTemplates(),
    dock: loadDock(),
    shelf: loadShelf(initialView),
    dockDrag: null,
    exitingIds: [],
    enteringIds: [],
    pulseIds: [],
    posAnimIds: [],
    historyEpoch: 0
  }))
);

/* R1 第 3 步：domain 共享件（markEntering / markPulse）的 store 访问缝。
   放在 create 之后——初始状态求值期不经过任何共享件回调。 */
registerWidgetStoreApi(useWidgetStore);

/* F2-09：磁贴私有数据的延迟清理定时器按窗口持有，窗口先关 / 应用先退会漏。
   启动时扫一遍中转登记表：已到期的立即清理，未到期的按剩余时长重新登记
   （详见 persist/dock 的 sweepDockTileDataRemovals）。 */
try {
  sweepDockTileDataRemovals();
} catch (err) {
  console.warn("[widgets] dock tile data sweep failed", err);
}

/**/
export function applyTimelineState(view: string, rawInstances: WidgetInstance[], rawGroups: WidgetGroup[]) {
  const st = useWidgetStore.getState();
  /* V2：快照可能拍自退场两级串联的中间态（组表已删、成员 groupId 还挂着
     指向已不存在的组）——套用前先过 sanitizeGroups 剥孤儿 groupId / 治愈
     activeId，否则会恢复出既不渲染卡片（画布按 groupId 过滤）也不渲染组
     的「隐形组件」，要等切视图/重启才自愈。 */
  const healed = sanitizeGroups(rawGroups, rawInstances);
  const instances = healed.instances;
  const groups = healed.groups;
  const liveIds = new Set(instances.map((i) => i.id));
  const trash = st.trash.filter((w) => !liveIds.has(w.id));
  ensureCounterAbove(instances, groups);
  if (st.activeView === view) {
    /* 五.2 恢复可见化：存活卡几何变化走 pos-anim FLIP、复活卡走 fly-in + 落位
       脉冲——undo/快照套用不再是存活卡瞬跳硬切（机制与拖拽落位/回收站恢复
       同源）。编组容器几何变化同样入列（GroupCard 订阅 posAnimIds 播
       left/top 过渡）。窗口 560ms 覆盖 pos-anim 500ms 档 + 尾帧。 */
    const prev = new Map(st.instances.map((i) => [i.id, i]));
    const prevGroups = new Map(st.groups.map((g) => [g.id, g]));
    const movedIds: string[] = [];
    const revivedIds: string[] = [];
    for (const i of instances) {
      const before = prev.get(i.id);
      if (!before) revivedIds.push(i.id);
      else if (before.x !== i.x || before.y !== i.y || before.w !== i.w || before.h !== i.h) movedIds.push(i.id);
    }
    for (const g of groups) {
      const before = prevGroups.get(g.id);
      if (!before) revivedIds.push(g.id);
      else if (before.x !== g.x || before.y !== g.y || before.w !== g.w || before.h !== g.h) movedIds.push(g.id);
    }
    /* FC-10：并入而非替换。posAnimIds 是「谁正在播 left/top 过渡」的集合，
       恢复前可能已有别的卡片/组在播（连续撤销、拖拽落位后 560ms 窗口内跳
       历史）。整表替换会让那些在途过渡的声明凭空消失，表现为瞬移；这里
       合并去重，清理定时器仍只摘本次 movedIds。 */
    const nextPosAnim = movedIds.length ? [...new Set([...st.posAnimIds, ...movedIds])] : null;
    /* P3-25：entering/pulse 同款并入——恢复前可能已有别的卡片在播 750ms 入场/
       脉冲（连续撤销 / 拖入新卡后立刻跳历史），整表替换会把它们的声明清掉，
       动画当场截断成「突然出现」。 */
    const revivedAnim = revivedIds.length
      ? {
          enteringIds: [...new Set([...st.enteringIds, ...revivedIds])],
          pulseIds: [...new Set([...st.pulseIds, ...revivedIds])]
        }
      : null;
    useWidgetStore.setState({
      instances,
      groups,
      trash,
      selectedId: null,
      selectedIds: [],
      /* V2：历史跳转清空在途退场标记（被撤销救回的组/卡片不该再带
         .is-exiting 淡出样式渲染）并自增纪元——在途的延迟删除/解散/归并
         回调到点发现纪元不符即放弃，撤销赢过在途变更。 */
      exitingIds: [],
      historyEpoch: st.historyEpoch + 1,
      ...(nextPosAnim ? { posAnimIds: nextPosAnim } : {}),
      ...(revivedAnim ?? {})
    });
    if (movedIds.length > 0 || revivedIds.length > 0) {
      window.setTimeout(() => {
        const cur = useWidgetStore.getState();
        useWidgetStore.setState({
          posAnimIds: cur.posAnimIds.filter((x) => !movedIds.includes(x)),
          enteringIds: cur.enteringIds.filter((x) => !revivedIds.includes(x)),
          pulseIds: cur.pulseIds.filter((x) => !revivedIds.includes(x))
        });
      }, 560);
    }
    reconcileDockTiles();
  } else {
    useWidgetStore.setState({ trash });
  }
  saveTrash(trash);
  saveInstances(view, instances);
  saveGroups(view, groups);
}

/* ---- DOCK：后端权威投影与绑定实例失效对账 ---- */

/**
 * 绑定实例是否仍存在于本屏：判据统一在 `store/live-instances`（内存实例 ∪ 回收站
 * ∪ 各视图持久化布局，`layoutPending.save` 命中的视图以缓冲为准）。此前这里自己
 * 写了一份按屏循环，与侧栏的 `shelfLiveIds` 口径不一致过——**不要在调用点重建**。
 */

/**
 * 绑定实例已被**永久**删除（清空 / 逾期清理回收站、整表替换；删视图自本批
 * 起走回收站不再永久销毁）的磁贴降级为
 * 无实例磁贴：保留磁贴与位置、去掉 instanceId，此后按图库入口的无实例语义读写
 * （DockTile.config），不静默消失。降级后若与岛上既有的无实例同类磁贴同身份
 * （findDockTileConflict），则移除该枚而非保留两枚。移入回收站不触发（可撤销）。
 *
 * @returns 被降级（含因重复而移除）的磁贴；有变化时同时派发 DOCK_TILES_DEGRADED_EVENT。
 */
/**
 * 岛上磁贴绑定对账，两个方向：
 *  - 降级：绑定实例已被**永久**删除（清空 / 逾期清理回收站、整表替换；删视图
 *    自本批起走回收站不再永久销毁）
 *    的磁贴去掉 instanceId，保留磁贴与位置，不静默消失。降级后若与岛上既有的
 *    无实例同类磁贴同身份，直接移除（去重规则不允许并存）。
 *  - 升级（课程表）：无实例课程表磁贴自身没有课表数据（tile.config 与合成键
 *    都没有 data/profiles）而画布已有课程表实例 → 绑定到该实例，与画布卡片
 *    同源。已导入过私有数据的磁贴保持独立，不吞用户的既有数据。
 *
 * 调用点：启动 hydrate 后、画布增删实例、跨窗口 sync 事件。
 *
 * @returns 被降级的磁贴列表（DockShell 据此弹提示；升级不产生提示）。
 */
/**
 * 侧栏成员表对账（幂等）：实例已**永久**不存在的成员才剔除。
 *
 * 与 `reconcileDockTiles` 分开导出是因为切视图 / hydrate 也要单独跑一次
 * （那两条路径不涉及磁贴）。
 *
 * FS-02（全局审查修复）：存活判据不能只看内存 `instances`——`resetView` /
 * `removeView` / 整表导入都把实例移进**可恢复**的回收站，只看 instances 会把
 * 成员当永久删除剔除并立即 `saveShelf`，从回收站恢复组件后成员身份与顺序再
 * 也回不来（`reconcileDockTiles` 对磁贴刻意不降级，侧栏却永久剔除，口径分叉）。
 * 与磁贴同口径：仍在作用域布局（全局作用域跨视图）或回收站中的实例都算存活；
 * 真正的剔除发生在 purge（彻底删除/清空回收站）。判据由 `store/live-instances`
 * 提供（`shelfLiveScope` 翻译侧栏作用域），调用点不再自带谓词。
 *
 * @returns 是否发生了剔除（调用方据此决定要不要提示）。
 */
function reconcileShelf(st: WidgetState = useWidgetStore.getState()): boolean {
  const next = reconcileShelfAgainst(st.shelf, liveInstanceIds(st, shelfLiveScope(st.shelf, st.activeView)));
  if (!next) return false;
  useWidgetStore.setState({ shelf: next });
  saveShelf(st.activeView, next);
  return true;
}

/** 磁贴降级事件（需求 §7 风险表）：detail 为被降级的磁贴数组，DockShell 据此弹一次性提示。 */
export const DOCK_TILES_DEGRADED_EVENT = "vela:dock-tiles-degraded";

export function reconcileDockTiles(): DockTile[] {
  const st = useWidgetStore.getState();
  // 侧栏成员表与磁贴同源对账：实例被永久删除后必须从成员表剔除，否则侧栏
  // 会留下一行「组件缺失」。这里挂一次（幂等、无变化不落盘），比在 20+ 个
  // 删除路径各加一行更不容易漏。
  reconcileShelf(st);
  /* 磁贴绑定按**本屏所有视图并集**判存活（同一入口，与侧栏同一套规则）。批量
     判定用集合：`isInstanceLive` 会逐枚重读各视图布局。 */
  const liveTiles = liveInstanceIds(st, ALL_VIEWS);
  const degraded = st.dock.tiles.filter((t) => !!t.instanceId && !liveTiles.has(t.instanceId));
  const gone = new Set(degraded.map((t) => t.id));
  const survivors = st.dock.tiles.filter((t) => !gone.has(t.id));
  const tiles: DockTile[] = [];
  for (const t of st.dock.tiles) {
    if (!gone.has(t.id)) {
      tiles.push(t);
      continue;
    }
    const { instanceId: _instanceId, ...rest } = t;
    void _instanceId;
    if (findDockTileConflict(survivors, rest) || findDockTileConflict(tiles, rest)) continue;
    tiles.push(rest);
  }

  // 升级：无实例课程表磁贴 → 绑定画布课程表实例（自身有数据则跳过）。
  let upgraded = false;
  const timetableCandidates = st.instances.filter((i) => i.type === "timetable");
  if (timetableCandidates.length > 0) {
    const withData = timetableCandidates.find((i) => timetableDataInConfig(loadWidgetConfig(i.id)));
    const target = withData ?? timetableCandidates[0];
    for (let i = 0; i < tiles.length; i++) {
      const t = tiles[i];
      if (t.instanceId || t.type !== "timetable") continue;
      // 自身已有课表数据（磁贴私有配置或合成键）：保持独立，不吞用户数据。
      if (timetableDataInConfig(t.config) || timetableDataInConfig(loadWidgetConfig(dockTileInstanceId(t)))) continue;
      // 目标实例已被其他磁贴绑定（或降级幸存者冲突）：不重复绑定。
      if (findDockTileConflict(tiles, { type: t.type, instanceId: target.id })) continue;
      tiles[i] = { ...t, instanceId: target.id };
      upgraded = true;
      break; // 一实例一磁贴：绑定一枚即可
    }
  }

  if (upgraded || degraded.length > 0) {
    const next: DockConfig = { ...st.dock, tiles };
    useWidgetStore.setState({ dock: next });
    saveDock(next);
  }
  /* P3：事件只装「真的降级保留下来」的磁贴——因与既有无实例同类磁贴同身份
     而被整体移除的那部分不是降级（磁贴没了），混进 toast 会出现「已降级」
     提示配上消失的磁贴。返回值维持文档口径（含因重复而移除）不变。 */
  const downgraded = degraded.filter((t) => tiles.some((x) => x.id === t.id && !x.instanceId));
  if (downgraded.length > 0) {
    try {
      window.dispatchEvent(new CustomEvent(DOCK_TILES_DEGRADED_EVENT, { detail: downgraded }));
    } catch {
      // best-effort
    }
  }
  return degraded;
}
