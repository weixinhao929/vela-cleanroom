/**
 * 视图（views）与持久化启动流程域 action（R1 第 3 步）。
 *
 * hydrate 是五路并发（layout / groups / trash / dock / views）+ 顺序 hydrateSeq
 * 守卫；switchScreen 换屏前必须先把在途布局/编组按旧屏键冲入后端。
 */

import type { ActionContext, WidgetState } from "../state";

import { isTauri } from "../../../lib/tauri";
import { layoutSnapshotStable } from "../../../lib/layout/client";
import { copyInstanceData } from "../../instance-data";
import { isValidGroup, sanitizeGroups, stripGroupId } from "../../widget-groups";
import type { WidgetGroup } from "../../widget-groups";
import type { ShelfConfig } from "../../shelf/shelf-config";
import { parseShelfConfig, sanitizeShelfMembers } from "../../shelf/shelf-config";
import { isValidTrash, uid } from "../codec";
import { resetTransientState } from "../ui-store";
import { loadDock, parseDockConfig } from "../persist/dock";
import { hasGlobalShelf, hasPersistedShelf, loadShelf, saveShelf } from "../persist/shelf";
import { reconcileShelfAgainst, shelfLiveIds } from "./shelf-actions";
import { SETTINGS_SCREEN_KEY, SHELF_GLOBAL_VIEW, isReservedViewId } from "../persist/keys";
import { groupsKey, layoutKey, shelfKey, viewKey, currentScreenId, setCurrentScreen } from "../persist/screen";
import {
  flushGroupsSave,
  flushWidgetLayoutSync,
  isLayoutPersisted,
  isLiveInstance,
  loadGroups,
  loadInstances,
  sanitizeInstances,
  saveGroups,
  saveInstances,
  scheduleWidgetWindowReconcileOnContentEdge,
  writeInstancesNow
} from "../persist/layout";
import {
  adoptLayoutSnapshot,
  migrateLocalLayout,
  startLayoutEventProjection,
  writeGroups,
  writeInstances
} from "../persist/backend";
import { loadView, loadViews, saveActiveView, saveViews } from "../persist/views";
import { loadTemplates, loadTrash, purgeExpiredTrash, saveTrash } from "../persist/views-trash";
import { clearTimelineForView } from "../../layout-timeline";
import { loadWidgetConfig, type WidgetConfig } from "../../widget-config";
import { useAppDockStore } from "../../appdock/appdock-store";
import { parseAppDockConfig } from "../../appdock/appdock-model";
import type { LayoutTemplate, TrashWidget, ViewDef, WidgetInstance } from "../types";
import {
  currentHydrateSeq,
  ensureCounterAbove,
  nextHydrateSeq,
  nextZ,
  reconcileDockTiles,
  syncZCounter
} from "./shared";

/* R1 第 3 步：视图命名工具（VIEW_NAME_MAX_CHARS / truncateViewName /
   uniqueViewName）与 hydrate 顺序号随本域一起迁出——它们只服务这里的
   addView / renameView / duplicateView / hydrate。 */

/** 视图名长度上限（按 Unicode 码点计）。与 rename.ts 的 LABEL_MAX_CHARS 同值
 *  同语义（UI 弹窗 maxLength / truncateLabel 是第一道闸，这里是对直调与持久
 *  化载荷的硬防线）——不复用其导出：import ./rename 会把 display-name →
 *  registry(.tsx) → app-store → use-covered 整条链拽进本模块的求值图，
 *  以最小 mock 起测的用例（widget-store.hydrate.test）会因缺
 *  currentWindowLabel 导出而在模块求值期崩溃。 */
const VIEW_NAME_MAX_CHARS = 24;

/** 外部来源视图表元素校验（与 widget-store 的 isViewDefLike 同口径）。 */
function asViewDefs(value: unknown): ViewDef[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (v): v is ViewDef =>
      !!v &&
      typeof v === "object" &&
      typeof (v as Record<string, unknown>).id === "string" &&
      typeof (v as Record<string, unknown>).name === "string" &&
      !isReservedViewId((v as Record<string, unknown>).id)
  );
}

function isValidTemplate(t: unknown): t is LayoutTemplate {
  return (
    !!t &&
    typeof t === "object" &&
    typeof (t as Record<string, unknown>).id === "string" &&
    typeof (t as Record<string, unknown>).name === "string" &&
    Array.isArray((t as Record<string, unknown>).instances)
  );
}

/** 按码点截断视图名（Array.from 逐码点，emoji 代理对不劈半）。 */
function truncateViewName(name: string): string {
  return Array.from(name.trim()).slice(0, VIEW_NAME_MAX_CHARS).join("");
}

/** 视图名去重：与现有视图重名时追加「 2」「 3」…序号（新建/复制共用，
 *  重命名不走这里——用户明确输入的名字被悄悄改写比撞名更糟，由 UI 的
 *  promptViewName 校验）。 */
function uniqueViewName(views: ViewDef[], base: string): string {
  const trimmed = truncateViewName(base);
  if (!views.some((v) => v.name === trimmed)) return trimmed;
  for (let i = 2; i < 1000; i++) {
    const candidate = truncateViewName(`${trimmed} ${i}`);
    if (!views.some((v) => v.name === candidate)) return candidate;
  }
  return trimmed; // 理论不可达：防御性回落
}

export function createViewActions({
  set,
  get
}: ActionContext): Pick<
  WidgetState,
  | "setActiveView"
  | "addView"
  | "removeView"
  | "renameView"
  | "duplicateView"
  | "reorderViews"
  | "hydrate"
  | "switchScreen"
  | "exportLayout"
  | "importLayout"
  | "resetView"
> {
  return {
    setActiveView: (view) => {
      const { activeView, instances } = get();
      /* FS-03（全局审查修复）：视图 id 与元数据键共用命名空间——把 activeView
         设成 "view"/"views"/"trash"/"templates" 会让 loadInstances/saveInstances
         直接读写元数据键（实例数组被写进视图表）。外部来源（跨窗切换事件 /
         导入后回退 / 直调）统一在此拒绝。 */
      if (isReservedViewId(view)) return;
      if (view === activeView) return;
      // Persist the current view's layout, then load the target view's. A debounced
      // drag save may still be in flight for the outgoing view — flush it first so
      // it can't be clobbered by the incoming view's own save buffer.
      flushWidgetLayoutSync();
      /* FS-07（全局审查修复）：flush 已确定性落盘在途编辑；没有待落盘快照、且
         内存与 LS 主键等价时再整表写一遍是纯写放大（序列化 + `.bak` 轮换 +
         镜像 IPC + Rust 对账）。仅在确有差异时补写。 */
      if (!isLayoutPersisted(activeView, instances)) writeInstancesNow(activeView, instances);
      flushGroupsSave();
      const loaded = loadInstances(view);
      const nextGroups = sanitizeGroups(loadGroups(view), loaded);
      /* 侧栏成员表按视图分区：切视图 = 换一整套成员与顺序。读出来先对账
         （目标视图可能缺了某些实例），避免侧栏出现「组件缺失」行。
         **从未持久化过侧栏键**的新视图（addView 刚建 / 老版本升上来）没有自己的
         展示配置，直接继承当前视图的「开没开 / 贴哪边 / 多宽 / 字号」，只把成员表
         清空——否则用户切到新视图会发现整条侧栏“不见了”。 */
      const persisted = hasPersistedShelf(view);
      const shelfRaw = persisted ? loadShelf(view) : { ...get().shelf, members: [] };
      /* 存活集合统一经 shelfLiveIds（作用域实例 ∪ 回收站）。清空视图把实例移进
         回收站后切走，成员仍是可恢复的成员——这里剔除并落盘会把它永久删掉。 */
      const nextShelf =
        reconcileShelfAgainst(shelfRaw, shelfLiveIds(shelfRaw, get(), view, nextGroups.instances)) ?? shelfRaw;
      if (!persisted || nextShelf !== shelfRaw) saveShelf(view, nextShelf);
      // H-审计：与 removeView 一致，切视图必须重置参考线，否则上一视图的
      // 对齐辅助线残留到新视图（拖拽时误导吸附判断）。
      set({
        activeView: view,
        instances: nextGroups.instances,
        groups: nextGroups.groups,
        shelf: nextShelf,
        selectedId: null,
        selectedIds: [],
        dockDrag: null
      });
      /* R1 第 4 步：拖拽/缩放/透明度预览与参考线在瞬态 store，切视图一并复位。 */
      resetTransientState();
      try {
        localStorage.setItem(viewKey(), view);
      } catch {
        // ignore
      }
      saveActiveView(view);
    },

    addView: (name) => {
      const trimmed = name.trim();
      if (!trimmed) return "";
      const id = uid();
      // 重名自动加序号：侧栏/命令面板/Dock 箭头 tooltip 都靠名字区分视图。
      const next = [...get().views, { id, name: uniqueViewName(get().views, trimmed) }];
      set({ views: next });
      saveViews(next);
      return id;
    },

    removeView: (id) => {
      const { views, activeView } = get();
      if (views.length <= 1) return;
      if (!views.some((v) => v.id === id)) return;
      const next = views.filter((v) => v.id !== id);
      // 删除的是当前活动视图时，先冲刷待落盘的防抖保存：防抖窗口内最后一次
      // 编辑仍指向这个即将删除的视图，若在清除其布局后定时器才触发，会把已
      // 删视图的布局重新写回 localStorage，留下孤儿数据。
      if (activeView === id) flushWidgetLayoutSync();
      /* 删视图 = 视图内全部小组件一并进回收站（与单个删除同契约，30 天内可
         恢复；恢复时目标视图已不存在，restoreWidget 自动回落当前活动视图）。
         实例数据不再当场销毁——彻底删除发生在回收站 purge，且经跨屏引用
         防线（destroyInstanceDataIfUnreferenced）保护共用数据桶的其它屏。
         此前 removeInstanceData 立即物理清桶，跨屏复制过布局的另一屏会当场
         丢内容（P0），单屏用户也失去了 30 天反悔窗口。 */
      const removed = loadInstances(id);
      set({ views: next });
      saveViews(next);
      // Clear the removed view's layout storage.
      // WD-6：E18 写前轮换会在主键旁留 `<key>.bak`——只删主键会把孤儿备份
      // 键永久留在 localStorage（新视图 uid 不同键，永不复用），一并清理。
      // （screen 变体键 layoutKeyFor/groupsKeyFor 属跨屏保护面，保留。）
      try {
        localStorage.removeItem(layoutKey(id));
        localStorage.removeItem(`${layoutKey(id)}.bak`);
        localStorage.removeItem(groupsKey(id));
        localStorage.removeItem(`${groupsKey(id)}.bak`);
        /* 侧栏成员表随视图一起删除（成员实例本就属于该视图，无需迁移）。 */
        localStorage.removeItem(shelfKey(id));
        localStorage.removeItem(`${shelfKey(id)}.bak`);
      } catch {
        // ignore
      }
      /* P3-15（全局审查修复）：视图的时间线快照（每视图 ≤20 条**全量**快照）
         随视图一起清理——内存缓存、LS 主键与 SQLite 镜像三处都清。视图没了，
         这些历史再也用不到，留着只会永久占用存储配额。 */
      clearTimelineForView(id);
      if (removed.length > 0) {
        const entries: TrashWidget[] = removed.map((inst) => ({
          ...stripGroupId([inst])[0],
          view: id,
          deletedAt: new Date().toISOString()
        }));
        const nextTrash = purgeExpiredTrash([...entries, ...get().trash]);
        set({ trash: nextTrash });
        saveTrash(nextTrash);
      }
      if (isTauri()) {
        writeInstances(currentScreenId(), id, []);
        writeGroups(currentScreenId(), id, []);
        /* P1：removeView 直删布局键、不经 writeInstancesNow——删除的视图若承载
           该屏唯一内容（其余视图皆空、岛已关），必须走一次内容边沿门控让对账
           销毁窗口（此前此路径从不排对账，空屏窗口要等重启才回收）。 */
        scheduleWidgetWindowReconcileOnContentEdge(get().dock);
      }
      // If the deleted view was active, switch to another view.
      if (activeView === id) {
        const fallback = next[0]?.id ?? "home";
        const loaded = loadInstances(fallback);
        const fbGroups = sanitizeGroups(loadGroups(fallback), loaded);
        const fbShelfRaw = loadShelf(fallback);
        /* 兜底视图对账同样恒并回收站：刚才被删视图的实例全在 trash 里，若只看
           内存实例，兜底视图自己的成员（若也在回收站）会被一并剔除。trash 已在
           上面 set 过，这里读的是最新快照。 */
        const fbLive = shelfLiveIds(fbShelfRaw, get(), fallback, fbGroups.instances);
        const fbShelf = reconcileShelfAgainst(fbShelfRaw, fbLive) ?? fbShelfRaw;
        // 视图切换必须重置瞬态选中/拖拽状态，否则旧视图的 selectedId 会残留，
        // 键盘删除/多选对齐可能误伤兜底视图里恰巧同 id 的小组件（或指向不存在
        // 的小组件使快捷键无响应）。
        set({
          activeView: fallback,
          instances: fbGroups.instances,
          groups: fbGroups.groups,
          shelf: fbShelf,
          selectedId: null,
          selectedIds: []
        });
        resetTransientState();
        try {
          localStorage.setItem(viewKey(), fallback);
        } catch {
          // ignore
        }
      }
      // 实例已随布局键移入回收站（可恢复）：绑定它们的磁贴**不**降级
      //（与单个删除进回收站同契约）；降级发生在清空/逾期回收站时。
      reconcileDockTiles();
    },

    renameView: (id, name) => {
      const trimmed = truncateViewName(name);
      if (!trimmed) return;
      // 撞名拒绝（不自动改名，理由见 uniqueViewName 注释）：UI 层已校验，
      // 这里是直调（跨窗同步/脚本）时的兜底。
      if (get().views.some((v) => v.id !== id && v.name === trimmed)) return;
      const next = get().views.map((v) => (v.id === id ? { ...v, name: trimmed } : v));
      set({ views: next });
      saveViews(next);
    },

    duplicateView: (id, name) => {
      const { views } = get();
      const src = views.find((v) => v.id === id);
      if (!src) return "";
      const nid = uid();
      /* 旧 id → 新 id：实例、侧栏成员、数据桶三处都要按它重映射。 */
      const idMap = new Map<string, string>();
      /* 同屏克隆必须重造实例 id（同屏两个视图共用 id 会把磁贴绑定 / 回收站 /
         数据桶语义全部打结），数据桶随拷贝搬家（applyTemplate 同契约）；
         编组不随行——成员 id 已全部换新，旧组引用必然悬空。
         名称经 uniqueViewName 去重：调用方给的「X 副本」撞名时自动加序号。 */
      /* X-28（第五轮·备案）：跨窗 80ms 陈旧窗口——对端（桌面窗）300ms 防抖
         在途时，本窗读 LS 拿到的是其最后一次落盘的布局，副本缺最后一笔拖拽
         落位。对端内存缓冲跨窗不可达，无低成本解法；widgets 广播（80ms）会
         直写 LS 把窗口收窄到 ≈80ms+IPC 时延，原视图自身不受影响。接受为
         既定取舍（第五轮报告 §四）。 */
      const cloned = loadInstances(id).map((inst) => {
        const freshId = uid();
        idMap.set(inst.id, freshId);
        copyInstanceData(inst.id, freshId);
        return { ...stripGroupId([inst])[0], id: freshId };
      });
      const next = [...views, { id: nid, name: uniqueViewName(views, name.trim() || src.name) }];
      set({ views: next });
      saveViews(next);
      // 立即落盘（绕开单槽防抖——防抖缓冲此刻属于活动视图）；落盘内含
      // SQLite 镜像与内容边沿对账（目标屏从空到有内容时借此建窗）。
      writeInstancesNow(nid, cloned);
      /* 侧栏成员同属布局：成员引用的是旧 id，不重映射就会在副本里全部
         “组件缺失”并被对账剔掉——用户要重新收一遍。容器配置（贴边/宽度/
         字号）一并带过去，副本看起来才跟原视图一样。
         全局作用域不按视图分区：克隆视图只是新增一批实例，不该改动共用
         成员表——副本里的实例正常落在画布上即可。 */
      const srcShelf = loadShelf(id);
      if (srcShelf.scope !== "global") {
        saveShelf(nid, {
          ...srcShelf,
          members: srcShelf.members
            .map((m) => ({ instanceId: idMap.get(m.instanceId) ?? "" }))
            .filter((m) => m.instanceId !== "")
        });
      }
      reconcileDockTiles();
      return nid;
    },

    reorderViews: (moveId, beforeId) => {
      const { views } = get();
      const from = views.findIndex((v) => v.id === moveId);
      const to = views.findIndex((v) => v.id === beforeId);
      if (from < 0 || to < 0 || from === to) return;
      const next = [...views];
      const [moved] = next.splice(from, 1);
      /* WD-11（第八轮审查）：移出后目标元素前移一位——from<to 时按原下标
         插入会落在 beforeId 之后（[A,B,C,D] 把 A 拖到 C 行上得 [B,C,A,D]），
         与「移动到 beforeId 所在位置」的契约差一格。上/下移按钮两方向因
         neighbor 取相邻项恰好不受影响，仅行拖拽 from<to 场景偏移。 */
      const at = from < to ? to - 1 : to;
      next.splice(at, 0, moved);
      set({ views: next });
      saveViews(next);
    },

    /**
     * Loads the persisted layout into the store. Returns a promise that
     * resolves once the durable SQLite copy (if any) has been applied, so the
     * caller can safely make "first run" decisions like seeding the default
     * layout AFTER knowing whether durable storage holds anything.
     */
    hydrate: (): Promise<void> => {
      const view = get().activeView;
      const screen = currentScreenId();
      const loaded = loadInstances(view);
      const bootGroups = sanitizeGroups(loadGroups(view), loaded);
      syncZCounter(loaded, bootGroups.groups);
      set({ instances: bootGroups.instances, groups: bootGroups.groups });
      const shelfBoot = loadShelf(view);
      const shelfReconciled = reconcileShelfAgainst(
        shelfBoot,
        shelfLiveIds(shelfBoot, get(), view, bootGroups.instances)
      );
      if (shelfReconciled) set({ shelf: shelfReconciled });
      if (!isTauri()) return Promise.resolve();

      const seq = nextHydrateSeq();
      /* 先起投影再取快照：空库播种/迁移可能发生在 App 层订阅之前，漏事件
         会让本窗永远停在空布局（E2E 实测）。 */
      startLayoutEventProjection();
      return layoutSnapshotStable(screen)
        .then((snap) => {
          if (seq !== currentHydrateSeq() || currentScreenId() !== screen) return;
          if (!snap || typeof snap !== "object") return;
          const cache = adoptLayoutSnapshot(screen, snap);
          // P1-A / P2-6：只有「读取成功且已追平事件 revision」的空快照才允许
          // 迁移启动缓存；追不平（持续写入）时保留本地缓存，等下一次水合。
          if (!snap.hasScreenData && snap.caughtUp !== false) {
            const views = get().views;
            const layouts: Record<string, WidgetInstance[]> = {};
            const groups: Record<string, WidgetGroup[]> = {};
            const shelves: Record<string, ShelfConfig> = {};
            for (const v of views) {
              const list = v.id === get().activeView ? get().instances : loadInstances(v.id);
              layouts[v.id] = list;
              groups[v.id] = v.id === get().activeView ? get().groups : loadGroups(v.id);
              if (hasPersistedShelf(v.id)) shelves[v.id] = loadShelf(v.id);
            }
            if (hasGlobalShelf()) shelves[SHELF_GLOBAL_VIEW] = loadShelf(get().activeView);
            const includeGlobals = !snap.hasData;
            const widgetConfigs: Record<string, WidgetConfig> = {};
            if (includeGlobals) {
              for (const v of views) {
                const list = layouts[v.id] ?? [];
                for (const inst of list) widgetConfigs[inst.id] = loadWidgetConfig(inst.id);
              }
            }
            migrateLocalLayout(screen, {
              views,
              activeView: get().activeView,
              layouts,
              groups,
              trash: get().trash,
              templates: get().templates,
              dock: get().dock,
              shelves,
              ...(includeGlobals ? { appDock: useAppDockStore.getState().config, widgetConfigs } : {})
            });
            if (!includeGlobals && cache.appDock) {
              useAppDockStore.setState({ config: parseAppDockConfig(cache.appDock) });
            }
            return;
          }

          const views = asViewDefs(cache.views);
          const nextViews = views.length > 0 ? views : get().views;
          const active =
            cache.activeView && nextViews.some((v) => v.id === cache.activeView)
              ? cache.activeView
              : (nextViews[0]?.id ?? get().activeView);
          const rawInstances = cache.layouts[active] ?? loadInstances(active);
          const instances = sanitizeInstances(rawInstances.filter(isLiveInstance));
          const rawGroups = (cache.groups[active] ?? loadGroups(active)).filter(isValidGroup);
          const pair = sanitizeGroups(rawGroups, instances);
          syncZCounter(pair.instances, pair.groups);
          const globalShelf = cache.shelves[SHELF_GLOBAL_VIEW];
          const shelfRaw =
            globalShelf && globalShelf.scope === "global"
              ? parseShelfConfig(JSON.stringify(globalShelf))
              : cache.shelves[active]
                ? parseShelfConfig(JSON.stringify(cache.shelves[active]))
                : loadShelf(active);
          const nextShelf =
            reconcileShelfAgainst(
              shelfRaw,
              shelfLiveIds(shelfRaw, { ...get(), views: nextViews, activeView: active, instances: pair.instances })
            ) ?? shelfRaw;
          const trash = purgeExpiredTrash((cache.trash ?? loadTrash()).filter(isValidTrash));
          const templates = (cache.templates ?? loadTemplates()).filter(isValidTemplate);
          const dock = cache.dock ? parseDockConfig(JSON.stringify(cache.dock)) : loadDock();
          set({
            views: nextViews,
            activeView: active,
            instances: pair.instances,
            groups: pair.groups,
            shelf: nextShelf,
            trash,
            templates,
            dock
          });
          if (cache.appDock) {
            useAppDockStore.setState({ config: parseAppDockConfig(cache.appDock) });
          }
        })
        .catch((err) => {
          // 读失败保留启动缓存投影（旧版行为），不阻塞首帧。
          console.warn("[widgets] layout snapshot failed; keeping boot cache", err);
        })
        .finally(() => {
          if (seq === currentHydrateSeq() && currentScreenId() === screen) reconcileDockTiles();
        });
    },

    switchScreen: (screen) => {
      if (screen === currentScreenId()) return;
      // 旧分区若有防抖窗口内的待落盘编辑，先按旧 key 冲刷（切换后 key 就
      // 指向目标屏了，迟到的落盘会把 A 屏布局写进 B 屏）。
      flushWidgetLayoutSync();
      /* M3：广播通道已删除；切屏只需把在途布局/编组按旧屏键冲入后端，
         然后重绑分区、拉目标屏快照（下方 hydrate）。 */
      setCurrentScreen(screen);
      try {
        localStorage.setItem(SETTINGS_SCREEN_KEY, screen);
      } catch {
        // best-effort
      }
      const views = loadViews();
      const persisted = loadView();
      // 目标屏持久化的活动视图可能已不存在（视图在别的窗口被删），回落首项。
      const activeView = views.some((v) => v.id === persisted) ? persisted : (views[0]?.id ?? "home");
      const loaded = loadInstances(activeView);
      const groupsRaw = loadGroups(activeView);
      const sanitized = sanitizeGroups(groupsRaw, loaded);
      syncZCounter(loaded, sanitized.groups);
      const shelfRaw = loadShelf(activeView);
      /* 存活集合经 shelfLiveIds 构造（回收站算存活）；shelfScopeInstances 返回的是实例数组。 */
      const nextShelf =
        reconcileShelfAgainst(
          shelfRaw,
          shelfLiveIds(shelfRaw, { views, trash: loadTrash(), activeView, instances: sanitized.instances })
        ) ?? shelfRaw;
      set({
        screenId: screen,
        views,
        activeView,
        instances: sanitized.instances,
        groups: sanitized.groups,
        shelf: nextShelf,
        trash: purgeExpiredTrash(loadTrash()),
        templates: loadTemplates(),
        dock: loadDock(),
        dockDrag: null,
        selectedId: null,
        selectedIds: []
      });
      resetTransientState();
      /* 活动视图按屏各记一份：切屏后旧屏的指针仍在 DB 里，回来时能恢复。 */
      saveActiveView(activeView);
      // 异步拉目标屏快照（首启 / localStorage 被清 / 仅在 DB 的屏），随后对账磁贴绑定。
      void get()
        .hydrate()
        .then(() => reconcileDockTiles());
    },

    exportLayout: () => {
      const st = get();
      /* 侧栏也属于布局（组件只是换了个摆放面）：带上成员表，否则导出→导入
         一趟回来侧栏会被对账清空。容器宽度 / 贴边 / 字号属本机偏好，
         不写进布局文件，避免换机器后被别人的观感覆盖。
         全局作用域只导出**当前视图的成员**（去掉 view 标记）：布局文件
         是「一个视图」的格式，导入端会把它挂到目标视图上。 */
      const members =
        st.shelf.scope === "global"
          ? st.shelf.members.filter((m) => (m.view ?? st.activeView) === st.activeView)
          : st.shelf.members;
      return JSON.stringify(
        {
          version: 1,
          view: st.activeView,
          exportedAt: new Date().toISOString(),
          shelf: { members: members.map((m) => ({ instanceId: m.instanceId })) },
          instances: stripGroupId(st.instances)
        },
        null,
        2
      );
    },

    importLayout: (json) => {
      try {
        const parsed = JSON.parse(json);
        if (!parsed || !Array.isArray(parsed.instances)) return false;
        const instances: WidgetInstance[] = (parsed.instances as unknown[])
          .filter((i): i is WidgetInstance => {
            if (!i || typeof i !== "object") return false;
            const o = i as Record<string, unknown>;
            return (
              typeof o.id === "string" &&
              typeof o.type === "string" &&
              typeof o.x === "number" &&
              typeof o.y === "number" &&
              typeof o.w === "number" &&
              typeof o.h === "number"
            );
          })
          .map((i) => ({ ...i, z: Number.isFinite(i.z) ? i.z : nextZ() }));
        const { activeView } = get();
        ensureCounterAbove(instances, get().groups);
        /* 整表替换后旧编组的成员引用全部悬空：就地清洗（成员不足 2 人的组自动
           解散），否则内存里的组会继续引用已不存在的实例。 */
        const replaced = sanitizeGroups(get().groups, instances);
        /* P2-23（全局审查修复）：整表替换 = 被替换实例的删除，按 removeWidget
           同口径进回收站（凭证 view=活动视图）。此前直接从布局抹掉：数据桶与
           磁盘副本永久滞留（purgeWidget / 30 天过期只看回收站，永远触不到），
           岛磁贴还会被 reconcileDockTiles 判为永久删除并摘掉 instanceId，
           Ctrl+Z 恢复实例后无路可重绑。导入自己的导出文件时新实例沿用原 id——
           这些 id 仍在画布上，不能进回收站（否则同 id 出现「画布 + 回收站」
           两份，恢复会把当前实例顶掉）。 */
        const liveIds = new Set(instances.map((i) => i.id));
        const displaced = get().instances.filter((i) => !liveIds.has(i.id));
        const nextTrash = purgeExpiredTrash([
          ...displaced.map((inst) => ({
            ...stripGroupId([inst])[0],
            view: activeView,
            deletedAt: new Date().toISOString()
          })),
          ...get().trash
        ]);
        set({ instances: replaced.instances, groups: replaced.groups, trash: nextTrash });
        /* F2-11：落盘必须用 sanitize 后的那份。`replaced.instances` 已被
           sanitizeGroups 剥掉孤儿 groupId（成员不足 2 人的组已解散），而此前
           这里落的是原始 `instances`——LS 留悬空 groupId，重启后内存自愈与盘
           上分叉（下一次 setActiveView 因 isLayoutPersisted 恒假再补写一次）。 */
        saveInstances(activeView, replaced.instances);
        saveGroups(activeView, replaced.groups);
        if (displaced.length > 0) saveTrash(nextTrash);
        /* 侧栏成员：实例 id 原样保留，所以引用天然对得上；仍走一次洗白（脏/
           重复项剔除）。老文件没有 shelf 字段时不动现有侧栏。
           全局作用域把导入的成员挂到当前视图后**并入**共用成员表，不能整表
           替换——否则其它视图收进来的组件会被一份布局文件抹掉。 */
        const rawShelf = (parsed as { shelf?: { members?: unknown } }).shelf;
        if (rawShelf && typeof rawShelf === "object") {
          const cur = get().shelf;
          const incoming = sanitizeShelfMembers(rawShelf.members);
          const members =
            cur.scope === "global"
              ? sanitizeShelfMembers([
                  ...cur.members,
                  ...incoming.map((m) => ({ instanceId: m.instanceId, view: activeView }))
                ])
              : incoming;
          const nextShelf = { ...cur, members };
          set({ shelf: nextShelf });
          saveShelf(activeView, nextShelf);
        }
        /* 整表替换：被替换实例已进回收站（P2-23），绑定它们的磁贴**不**降级
           ——与单个删除同契约，撤销/30 天内恢复实例后磁贴绑定仍在。真正的
           降级发生在回收站 purge（对账读防抖缓冲，不必先落盘）。 */
        reconcileDockTiles();
        return true;
      } catch {
        return false;
      }
    },

    resetView: (view) => {
      /* 清空 = 全部小组件进回收站（与删视图 / 单个删除同契约）。此前直接写
         空布局：组件不进回收站无法恢复，实例数据桶又永久滞留（清了布局却
         清不掉便签/图库的磁盘数据），两个「清空」语义互相矛盾。 */
      // 先冲刷在途的防抖编辑（单槽防抖会被下面的 saveInstances 顶掉）。
      flushWidgetLayoutSync();
      const removed = loadInstances(view);
      if (removed.length > 0) {
        const entries: TrashWidget[] = removed.map((inst) => ({
          ...stripGroupId([inst])[0],
          view,
          deletedAt: new Date().toISOString()
        }));
        const nextTrash = purgeExpiredTrash([...entries, ...get().trash]);
        set({ trash: nextTrash });
        saveTrash(nextTrash);
      }
      saveInstances(view, []);
      saveGroups(view, []);
      if (get().activeView === view) set({ instances: [], groups: [] });
      // 立即落盘（同 removeView 的直删语义）：破坏性操作不留防抖窗口，
      // 否则断电/崩溃会留下「内存已清、磁盘仍有布局」的错位。
      flushWidgetLayoutSync();
      reconcileDockTiles();
    }
  };
}
