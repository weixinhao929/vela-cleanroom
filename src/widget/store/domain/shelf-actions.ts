/**
 * 组件侧栏（收纳栏）域 action。
 *
 * 语义边界（规格 docs/specs/widget-shelf.md §5）：
 *  - **成员表是唯一真值**：实例上不加任何「位置」字段，避免双写漂移；
 *  - **搬入不改几何**：所以「移回画布」天然回原位，只有原位被占用/越界才找空位；
 *  - **关掉侧栏 ≠ 解散收纳**：`enabled=false` 只让成员渲染回画布，成员表保留；
 *  - 类型门控（`dockOnly` / `hidden` 不得进侧栏）在 UI 侧用 registry 判定
 *    （domain 不能 import registry：registry 反向 import widget-store，会成环）。
 */
import type { ActionContext, WidgetState } from "../state";

import { SHELF_DEFAULTS, normalizeShelfConfig, type ShelfConfig } from "../../shelf/shelf-config";
import {
  insertShelfMember,
  moveShelfMember as moveMemberInList,
  reconcileShelfMembers,
  removeShelfMember,
  resolveReturnSpot
} from "../../shelf/shelf-logic";
import { removeGlobalShelf, saveShelf } from "../persist/shelf";
import { liveInstanceIds, shelfLiveScope } from "../live-instances";
import { loadGroups, loadInstances, saveInstances, writeGroupsNow, writeInstancesNow } from "../persist/layout";
import { clampAxis, ensureCounterAbove, nextZ, reconcileDockTiles } from "./shared";
import { layoutViewport } from "../../../lib/ui-zoom";
import type { WidgetInstance } from "../types";

/**
 * 把实例从**非活动视图**的持久化布局里摘出来（跨视图搬迁专用）。
 *
 * 与 `removeInstancesInViewNow` 的区别：这里不写回收站——实例是「搬到别的
 * 视图」而不是被删除，几何与配置都随实例本身走。组关系按既有语义收尾：
 * 组仍 ≥2 人就摘掉成员（活动成员被摘时切到首位），剩 1 人整组解散并解绑
 * 幸存者，0 人直接删组。返回被摘出的实例（原视图几何），失败返回 null。
 */
function detachInstanceFromView(view: string, instanceId: string): WidgetInstance | null {
  const current = loadInstances(view);
  const inst = current.find((i) => i.id === instanceId);
  if (!inst) return null;
  let rest = current.filter((i) => i.id !== instanceId);
  const gid = typeof inst.groupId === "string" ? inst.groupId : "";
  if (gid) {
    const groups = loadGroups(view);
    const group = groups.find((g) => g.id === gid);
    if (group) {
      const memberIds = group.memberIds.filter((m) => m !== instanceId);
      if (memberIds.length >= 2) {
        writeGroupsNow(
          view,
          groups.map((g) =>
            g.id === gid ? { ...g, memberIds, activeId: g.activeId === instanceId ? memberIds[0] : g.activeId } : g
          )
        );
      } else {
        writeGroupsNow(
          view,
          groups.filter((g) => g.id !== gid)
        );
        if (memberIds.length === 1) {
          const survivor = memberIds[0];
          rest = rest.map((i) => (i.id === survivor ? { ...i, groupId: undefined } : i));
        }
      }
    }
  }
  /* F2-05：非活动视图的直写同样是一次本地提交——不记时刻的话，对端该视图的
     陈旧整包（搬迁前的布局）到达时会把这个实例又写回原视图（与搬迁后的副本
     同 id 并存）。 */
  writeInstancesNow(view, rest);
  return inst;
}

export function createShelfActions({
  set,
  get
}: ActionContext): Pick<
  WidgetState,
  "setShelf" | "addShelfMember" | "moveShelfMember" | "moveShelfMemberToCanvas" | "addWidgetToShelf"
> {
  /**
   * 洗白 → 写内存 → 落盘（成员表变化与配置项变化共用一条出口）。
   *
   * 两个作用域切换在这里收口：
   *  - 进入全局：当前视图的成员补上 `view` 标记，整份配置写进全局键；
   *  - 退出全局：只保留属于当前视图的成员，写回当前视图的键，并删除全局键
   *    （其它视图保留各自切换前的配置，不会被全局状态污染）。
   */
  const commit = (next: ShelfConfig) => {
    const cur = get().shelf;
    const activeView = get().activeView;
    if (cur.scope === "global" && next.scope !== "global") {
      const localMembers = next.members
        .filter((m) => (m.view ?? activeView) === activeView)
        .map((m) => ({ instanceId: m.instanceId }));
      const cfg = normalizeShelfConfig({ ...next, scope: "view", members: localMembers });
      set({ shelf: cfg });
      saveShelf(activeView, cfg);
      removeGlobalShelf();
      return;
    }
    const cfg = normalizeShelfConfig({
      ...next,
      members:
        next.scope === "global"
          ? next.members.map((m) => ({ instanceId: m.instanceId, view: m.view ?? activeView }))
          : next.members
    });
    set({ shelf: cfg });
    saveShelf(activeView, cfg);
  };

  return {
    setShelf: (patch) => {
      const cur = get().shelf;
      // members 走 sanitize（normalizeShelfConfig 内），标量逐项钳制——与
      // parseShelfConfig 同口径，两条路径永不漂移。
      commit(normalizeShelfConfig({ ...cur, ...patch }));
    },

    addShelfMember: (instanceId, index) => {
      const inst = get().instances.find((i) => i.id === instanceId);
      if (!inst) return;
      if (get().shelf.members.some((m) => m.instanceId === instanceId)) return;
      /* 编组成员先离组（规格 §4.3）：组容器只渲染 activeId，成员被收走后
         留下的组会少一个「看不见但还在」的成员。离组走既有 action，剩余
         人数不足时它自己会解散组。
         ⚠ 离组会写 store，所以之后的 shelf 必须重新 `get()`——用离组前的
         快照拼 `{ ...st.shelf }` 会把离组那一笔（若它也动了侧栏表）抹掉。 */
      if (inst.groupId) {
        const gid = inst.groupId;
        get().removeGroupMember(gid, instanceId, { feedback: false });
      }
      /* 收走后不能留在多选集合里：实例不再渲染，后续「对齐 / 排布 / 批量删除」
         会作用到一个看不见的组件上。 */
      if (get().selectedId === instanceId || get().selectedIds.includes(instanceId)) {
        set({ selectedId: null, selectedIds: get().selectedIds.filter((x) => x !== instanceId) });
      }
      const cur = get().shelf;
      if (cur.members.some((m) => m.instanceId === instanceId)) return;
      /* 全局作用域：成员记住自己来自哪个视图（渲染 / 移回画布 / 对账都要用）。 */
      const view = cur.scope === "global" ? get().activeView : undefined;
      commit({ ...cur, members: insertShelfMember(cur.members, instanceId, index, view) });
    },

    moveShelfMember: (instanceId, toIndex) => {
      const cur = get().shelf;
      const next = moveMemberInList(cur.members, instanceId, toIndex);
      if (next === cur.members) return;
      commit({ ...cur, members: next });
    },

    moveShelfMemberToCanvas: (instanceId, options) => {
      const st = get();
      const cur = st.shelf;
      const member = cur.members.find((m) => m.instanceId === instanceId);
      if (!member) return;
      /* 全局作用域下成员可能属于别的视图：落点、空闲判定与写盘都以**成员
         所属视图**为准，不能拿当前视图的内存态凑数。 */
      const memberView = member.view ?? st.activeView;
      const sameView = memberView === st.activeView;

      /* 「放到当前视图」：把实例从原视图布局搬到当前视图，几何落在松手处
         （没有落点就沿用原视图坐标并钳进当前视口）。跨视图搬运没有可撤销
         的内存态换算，调用方按「已移到当前视图」提示即可。 */
      if (!sameView && options?.target === "active") {
        const inst = detachInstanceFromView(memberView, instanceId);
        if (!inst) {
          commit({ ...cur, members: removeShelfMember(cur.members, instanceId) });
          return;
        }
        const at = options?.at;
        ensureCounterAbove(get().instances, get().groups);
        const moved: WidgetInstance = {
          ...inst,
          groupId: undefined,
          x: clampAxis(at ? at.x : inst.x, "x"),
          y: clampAxis(at ? at.y : inst.y, "y"),
          z: nextZ()
        };
        commit({ ...cur, members: removeShelfMember(cur.members, instanceId) });
        const instances = [...get().instances, moved];
        set({ instances });
        saveInstances(st.activeView, instances);
        reconcileDockTiles();
        return;
      }

      const viewInstances = sameView ? st.instances : loadInstances(memberView);
      const inst = viewInstances.find((i) => i.id === instanceId);
      if (!inst) {
        // 实例已不存在（永久删除）：只剔成员，不做几何处理。
        commit({ ...cur, members: removeShelfMember(cur.members, instanceId) });
        return;
      }
      /* 落点：参与碰撞的只有「该视图画布上真能看见」的实例——其余成员在
         环绕里、编组成员在组容器里，都不占画布视觉空间。
         视口走 `layoutViewport()`（FC-05 单一事实源）：实例坐标是布局 px，
         此前自建的 `innerWidth` 视口在缩放 ≠100% 时把上界算大 1/zoom 倍，
         `resolveReturnSpot` 会把卡片放到可视区外并写盘。 */
      const occupied = viewInstances.filter(
        (i) =>
          i.id !== instanceId &&
          !i.groupId &&
          !cur.members.some((m) => m.instanceId === i.id && (m.view ?? st.activeView) === memberView)
      );
      const spot = resolveReturnSpot(inst, occupied, layoutViewport());
      const moved = inst.x !== spot.x || inst.y !== spot.y;
      commit({ ...cur, members: removeShelfMember(cur.members, instanceId) });
      if (!moved) return;
      const instances: WidgetInstance[] = viewInstances.map((i) => (i.id === instanceId ? { ...i, ...spot } : i));
      if (sameView) {
        set({ instances });
        saveInstances(st.activeView, instances);
      } else {
        /* 非活动视图没有内存缓冲可走防抖单槽（那会被当前视图的在途保存顶掉），
           直接落盘；该视图在别的窗口打开时由下次布局同步收敛。
           F2-05：直写要记该视图的本地提交时刻——否则对端该视图的陈旧整包
           到达时仲裁没有基准，会把这次移回画布的几何改回原位。 */
        writeInstancesNow(memberView, instances);
      }
    },

    addWidgetToShelf: (type, size) => {
      // addWidget 负责 z 计数、级联坐标（移回画布时的合法落点）与入场脉冲。
      const id = get().addWidget(type, size);
      get().addShelfMember(id);
      return id;
    }
  };
}

/**
 * 侧栏「存活集合」：`store/live-instances` 的**薄封装**（本函数不含任何判定逻辑）。
 *
 * 判据只有一处（`liveInstanceIds`）：作用域内的布局实例 ∪ 回收站，`layoutPending.save`
 * 命中的视图以缓冲为准。作用域由 `shelfLiveScope` 从侧栏配置翻译——全局作用域跨
 * 视图取并集，跟随视图只取目标视图。为什么必须恒并 `trash`：`resetView` /
 * `removeView` / 整表导入都把实例移进**可恢复**的回收站，只有 purge 才是永久删除；
 * FS-02 的第一版只把 `trash` 并进了中央 `reconcileShelf`，其余四条路径各拼各的集合，
 * 清空视图后切一次视图或重启，成员就被剔除并落盘，再也回不来。
 *
 * 保留这个签名是为了让四条 view-actions 调用点（本次改动不在授权范围内）不必改动；
 * 新代码请直接用 `liveInstanceIds(state, scope)` + `shelfLiveScope(...)`。
 *
 * @param shelf - 被对账的那份侧栏配置（决定作用域；切视图时是**目标视图**的配置）。
 * @param st - 提供 views / trash / activeView / instances 的 store 快照。
 * @param view - 目标视图 id；缺省 = `st.activeView`。
 * @param instances - 目标视图的权威实例表；缺省 = `st.instances`。
 */
export function shelfLiveIds(
  shelf: Pick<ShelfConfig, "scope">,
  st: Pick<WidgetState, "views" | "trash" | "activeView" | "instances">,
  view: string = st.activeView,
  instances: readonly WidgetInstance[] = st.instances
): ReadonlySet<string> {
  return liveInstanceIds(st, shelfLiveScope(shelf, view, instances));
}

/**
 * 侧栏「存活集合」的判据只有一处：`store/live-instances`（作用域由
 * `shelfLiveScope` 翻译，跟随视图只取目标视图、全局作用域跨视图并集，两层都恒并
 * 回收站与 `layoutPending.save` 在途缓冲）。这里的对账只做「按给定集合剔成员」，
 * 不再自带第二套谓词——FS-02 的第一版正是五个调用点各拼各的集合而漏掉回收站。
 *
 * 调用点：hydrate 后、切视图后、以及每次 `reconcileDockTiles`（增删实例的
 * 统一收尾口）。返回是否发生了剔除，供调用方决定要不要提示。
 */
export function reconcileShelfAgainst(shelf: ShelfConfig, live: ReadonlySet<string>): ShelfConfig | null {
  const next = reconcileShelfMembers(shelf.members, live);
  return next === shelf.members ? null : { ...shelf, members: next };
}

/** 默认值的单一入口（store 初始化与测试共用）。 */
export function defaultShelf(): ShelfConfig {
  return normalizeShelfConfig(SHELF_DEFAULTS);
}
