/**
 * 卡片实例（instances）与回收站域 action（R1 第 3 步：从 widget-store.ts 抽出）。
 *
 * 删除入口全部汇聚到 removeWidgetsAnimated（唯一发撤销 toast 的地方）；
 * 置顶/置底是最高频手势，纯 z 变化走 2s 合批落盘（P1-9）。
 */

import type { ActionContextWithApi, WidgetState } from "../state";

import { pushAppToast } from "../../../components/ToastHost";
import { t } from "../../../i18n-lite";
import { animDurations } from "../../../lib/durations";
import { layoutViewport } from "../../../lib/ui-zoom";
import { copyInstanceData } from "../../instance-data";
import { stripGroupId } from "../../widget-groups";
import type { WidgetGroup } from "../../widget-groups";
import { uid } from "../codec";
import {
  SAVE_DEBOUNCE_MS,
  Z_ONLY_SAVE_DELAY_MS,
  flushWidgetLayoutSync,
  loadInstances,
  saveGroups,
  saveInstances,
  writeInstancesNow
} from "../persist/layout";
import { layoutPending } from "../persist/pending";
import { destroyInstanceDataIfUnreferenced, purgeExpiredTrash, saveTrash } from "../persist/views-trash";
import type { TrashWidget, WidgetInstance } from "../types";
import {
  GRID,
  clampAxis,
  clampFree,
  ensureCounterAbove,
  liftZCounterAbove,
  markEntering,
  nextZ,
  reconcileDockTiles,
  removeInstancesInViewNow,
  renormalizeZ
} from "./shared";

export function createWidgetActions({
  set,
  get,
  api
}: ActionContextWithApi): Pick<
  WidgetState,
  | "removeWidgetsAnimated"
  | "removeSelectionAnimated"
  | "setPosAnim"
  | "addWidget"
  | "duplicateGroup"
  | "removeWidget"
  | "restoreWidget"
  | "purgeWidget"
  | "emptyWidgetTrash"
  | "duplicateWidget"
  | "updateWidget"
  | "bringToFront"
  | "sendToBack"
> {
  return {
    removeWidgetsAnimated: (ids, groupSnapshot) => {
      const st = get();
      const valid = ids.filter((id) => st.instances.some((i) => i.id === id) && !st.exitingIds.includes(id));
      if (!valid.length) return;
      set({ exitingIds: [...st.exitingIds, ...valid] });
      /* Q-19（第四轮审查修复）：闭包捕获删除发生时的视图——退场动画窗口
         （≈220ms）内用户 Ctrl+数字切走后，到期回调经 removeWidget 在（新
         视图的）内存实例表 find 不到 → 静默 return → 旧视图组件「删了又
         复活」。到期时视图不符则对捕获视图的持久层定向删除
         （removeInstancesInViewNow：过滤 + 立即落盘 + trash 凭证 view=捕获
         视图，与内存路径 removeWidget 的凭证写入时机/字段完全等价）。 */
      const viewAtDelete = st.activeView;
      /* V2：窗口内历史跳转后放弃删除（撤销赢；被恢复的成员不再入回收站，
         也不发 toast——什么都没发生）。 */
      const epochAtDelete = st.historyEpoch;
      window.setTimeout(() => {
        const cur = get();
        set({
          exitingIds: cur.exitingIds.filter((x) => !valid.includes(x)),
          selectedIds: cur.selectedIds.filter((x) => !valid.includes(x)),
          selectedId: cur.selectedId && valid.includes(cur.selectedId) ? null : cur.selectedId
        });
        if (get().historyEpoch !== epochAtDelete) return;
        if (get().activeView !== viewAtDelete) {
          removeInstancesInViewNow(viewAtDelete, valid);
        } else {
          for (const id of valid) get().removeWidget(id);
        }
        // 删除可撤销：所有删除入口（快捷条/编辑栏/批量/Delete 键/入岛移动）都
        // 汇聚到本动作，在这里统一给一条带「撤销」的 toast（此前只有更轻量的
        // 编组合并/入岛有撤销，删除本身反而没有）。两个分支的 trash 凭证都带
        // 捕获视图，undo 的 restoreWidget 跨视图恢复（Q-1）路径等价承接。
        pushAppToast(
          /* U-8：整句模板 + {n} 占位符——拼接式（「已删除」+ n +「个小组件」）
             的语序在英文里不成立，占位符模板才能给出自然译文。 */
          valid.length === 1 ? t("已删除小组件") : t("已删除 {n} 个小组件", { n: valid.length }),
          t("已进入回收站可撤销或稍后恢复"),
          "info",
          {
            action: {
              label: t("撤销"),
              run: () => {
                const s = api.getState();
                for (const id of valid) s.restoreWidget(id);
                /* V1：带组快照删除（「删除整组」）时，成员恢复后原样重建编组
                   ——组名/几何/激活标签随撤销回来，而不是散落一地。 */
                if (groupSnapshot) s.restoreGroup(groupSnapshot);
              }
            }
          }
        );
      }, animDurations().fxMs + 20);
    },

    removeSelectionAnimated: () => {
      const st = get();
      if (st.selectedIds.length === 0) return;
      /* I4 组一等公民：选中集合混装实例与组（id 同池不冲突），按归属分流——
         组走 removeGroup（组壳退场 + 成员进回收站），实例走 removeWidgetsAnimated。 */
      const groupIds = st.selectedIds.filter((id) => st.groups.some((g) => g.id === id));
      const instIds = st.selectedIds.filter((id) => st.instances.some((i) => i.id === id));
      for (const gid of groupIds) get().removeGroup(gid);
      if (instIds.length) get().removeWidgetsAnimated(instIds);
    },

    setPosAnim: (ids) => {
      set({ posAnimIds: ids });
      window.setTimeout(() => {
        if (get().posAnimIds === ids) set({ posAnimIds: [] });
      }, 280);
    },

    addWidget: (type, size) => {
      const { instances, activeView } = get();
      ensureCounterAbove(instances, get().groups);
      const offset = instances.length * 24;
      /* P2-42：w/h 与画布几何同在**布局**坐标系，上限取布局视口——调用方
         （钉图 / 截图回溯）若按视觉 px 传尺寸，缩放 >100% 时卡片比屏幕还宽、
         x/y 钳制救不回，且几何已写盘。只夹上限，不改调用方的下限语义。 */
      const vp = layoutViewport();
      const inst: WidgetInstance = {
        id: uid(),
        type,
        // 级联偏移随实例数线性增长，clamp 到视口（与 move/import 同款 40px 可抓条），
        // 否则几十个实例后新卡落在屏幕外且无抓手可恢复。
        x: clampAxis(16 + offset, "x"),
        y: clampAxis(16 + offset, "y"),
        w: Math.min(size.w, vp.w),
        h: Math.min(size.h, vp.h),
        z: nextZ()
      };
      set({ instances: [...instances, inst] });
      saveInstances(activeView, get().instances);
      // 新实例落位后对账：岛上无数据课程表磁贴可以就此绑定到这个新实例。
      reconcileDockTiles();
      // 落位脉冲等入场动画播完再挂：pulse-in 与入场动画竞争 animation 属性，
      // 挂载首帧就带 pulse-in 会顶掉入场 scale/fade（一1 级联修复的配套时序）。
      // 禁用动画时 animMs=0，脉冲在下一拍即出现；750ms 从脉冲实际出现起算。
      window.setTimeout(() => {
        set({ pulseIds: [...get().pulseIds, inst.id] });
        window.setTimeout(() => {
          set({ pulseIds: get().pulseIds.filter((x) => x !== inst.id) });
        }, 750);
      }, animDurations().animMs + 20);
      // [SNIP] 返回新实例 id：钉图等跨窗口流程需要紧接着写入该实例的配置。
      return inst.id;
    },

    duplicateGroup: (id) => {
      const { activeView } = get();
      const src = get().groups.find((g) => g.id === id);
      if (!src) return;
      const members = src.memberIds
        .map((mid) => get().instances.find((i) => i.id === mid))
        .filter((i): i is WidgetInstance => !!i);
      if (members.length < 2) return;
      ensureCounterAbove(get().instances, get().groups);
      /* 与 duplicateWidget 同款 GRID 偏移；组壳 clampFree 只夹不吸附（与
         updateGroup 提交同语义）。成员几何随壳同移——成员坐标在组内是
         「摘出/解散时回哪」的落点语义，照抄原值会让两份组各自解散时
         叠回同一处。 */
      const idMap = new Map<string, string>();
      const copies: WidgetInstance[] = members.map((m) => {
        const nid = uid();
        idMap.set(m.id, nid);
        return {
          ...m,
          id: nid,
          x: m.x + GRID,
          y: m.y + GRID,
          /* R11 副本哲学：自定义名不带走（label/组名都回落默认，同类型 ≥2
             自动带序号天然可区分）。 */
          label: undefined
        };
      });
      const group: WidgetGroup = {
        id: uid(),
        x: clampFree(src.x + GRID, "x"),
        y: clampFree(src.y + GRID, "y"),
        w: src.w,
        h: src.h,
        z: nextZ(),
        opacity: src.opacity,
        memberIds: copies.map((c) => c.id),
        activeId: idMap.get(src.activeId) ?? copies[0].id
      };
      const instances = [...get().instances, ...copies.map((c) => ({ ...c, groupId: group.id }))];
      // 成员实例数据深拷贝（便签/书签/日历/涂鸦）：两份组各自编辑不共享，
      // 与 duplicateWidget 的边界一致。
      for (let i = 0; i < members.length; i++) copyInstanceData(members[i].id, copies[i].id);
      set({ instances, groups: [...get().groups, group] });
      saveInstances(activeView, get().instances);
      saveGroups(activeView, get().groups);
      reconcileDockTiles();
      markEntering([group.id]);
    },

    removeWidget: (id) => {
      const { activeView, instances, trash } = get();
      const inst = instances.find((i) => i.id === id);
      if (!inst) return;
      const entry: TrashWidget = {
        ...stripGroupId([inst])[0],
        view: activeView,
        deletedAt: new Date().toISOString()
      };
      const nextTrash = purgeExpiredTrash([entry, ...trash]);
      set({ instances: instances.filter((i) => i.id !== id), trash: nextTrash });
      // 编组成员被删：从组里摘除（剩 1 人即自动解散，见 removeGroupMember）。
      // 静默：删除本身有回收站 + 撤销 toast，回场动画/「已移出编组」对被删
      // 卡片没有意义（组件随后即进回收站）。
      if (inst.groupId) get().removeGroupMember(inst.groupId, id, { feedback: false });
      saveInstances(activeView, get().instances);
      saveTrash(nextTrash);
      // 本次删除进了回收站（可撤销，不降级）；purgeExpiredTrash 可能顺带清掉逾期项。
      reconcileDockTiles();
    },

    restoreWidget: (id) => {
      const { trash, activeView } = get();
      const entry = trash.find((t) => t.id === id);
      if (!entry) return;
      const nextTrash = trash.filter((t) => t.id !== id);
      set({ trash: nextTrash });
      saveTrash(nextTrash);
      // Restore into the view it was deleted from (fall back to the active view).
      const targetView = get().views.some((v) => v.id === entry.view) ? entry.view : activeView;
      const { deletedAt: _deletedAt, view: _view, ...inst } = entry;
      void _deletedAt;
      void _view;
      ensureCounterAbove(get().instances, get().groups);
      const restored = { ...inst, z: nextZ() };
      if (targetView === get().activeView) {
        set({
          instances: [...get().instances, restored],
          enteringIds: [...get().enteringIds, restored.id],
          pulseIds: [...get().pulseIds, restored.id]
        });
        saveInstances(targetView, get().instances);
        window.setTimeout(() => {
          set({
            enteringIds: get().enteringIds.filter((x) => x !== restored.id),
            pulseIds: get().pulseIds.filter((x) => x !== restored.id)
          });
        }, 550);
      } else {
        /* Q-1（第四轮审查修复）：跨视图恢复改立即落盘。此前走 saveInstances
           单槽防抖——批量恢复 N 条时背靠背调用互相顶掉唯一槽位，且
           loadInstances 只读 localStorage（不含 layoutPending.save 里尚未落盘的前
           几次恢复），300ms 后只有「LS 旧值 + 最后一条」落盘，其余条目随
           回收站凭证（trash 立即写删除）一并永久丢失。writeInstancesNow 对齐
           duplicateView 的立即写口径；若同视图还有未落盘的防抖快照，先冲刷，
           防止旧快照在恢复之后经定时器回写覆盖。 */
        if (layoutPending.save?.view === targetView) flushWidgetLayoutSync();
        /* F2-05：跨视图恢复同样是绕开 saveInstances 的直写——不记提交时刻的话，
           对端该视图的陈旧整包（恢复前的布局）到达时会把刚恢复的实例抹掉。 */
        writeInstancesNow(targetView, [...loadInstances(targetView), restored]);
      }
      // 实例回归（可能带着课表数据）后对账：无数据课程表磁贴可以就此绑定。
      reconcileDockTiles();
    },

    purgeWidget: (id) => {
      // P2：彻底删除 = 几何条目 + 实例数据（数据桶/配置/瞬态/磁盘副本）。
      // 跨屏引用防线（P0）：复制布局保留实例 id，其它屏仍引用时数据不动。
      destroyInstanceDataIfUnreferenced(id);
      const nextTrash = purgeExpiredTrash(get().trash.filter((t) => t.id !== id));
      set({ trash: nextTrash });
      saveTrash(nextTrash);
      reconcileDockTiles();
    },

    emptyWidgetTrash: () => {
      // P2：清空回收站 = 全部条目彻底删除，同 purgeWidget 口径（含跨屏防线）。
      for (const t of get().trash) destroyInstanceDataIfUnreferenced(t.id);
      set({ trash: [] });
      saveTrash([]);
      reconcileDockTiles();
    },

    duplicateWidget: (id) => {
      const { activeView } = get();
      const src = get().instances.find((i) => i.id === id);
      if (!src) return;
      ensureCounterAbove(get().instances, get().groups);
      const copy: WidgetInstance = {
        ...src,
        id: uid(),
        // Offset the copy so it doesn't overlap the original exactly.
        x: src.x + GRID,
        y: src.y + GRID,
        z: nextZ(),
        /* R11：副本不带走自定义名——保留 label 会与源卡/源标签完全同名
           （label 优先级高于自动序号），清空后回落自动名（同类型 ≥2 自动
           带序号，天然可区分）。 */
        label: undefined
      };
      // 副本带走实例数据的独立拷贝（便签/书签/日历/涂鸦）：此后两边各自编辑，
      // 不共享——与「复制待办 = 两块同步」的全局数据模型划清边界。
      copyInstanceData(src.id, copy.id);
      set({ instances: [...get().instances, copy] });
      saveInstances(activeView, get().instances);
      // 新实例落位后对账：无数据课程表磁贴可以就此绑定到这个副本。
      reconcileDockTiles();
      // 与 addWidget 同理：脉冲等入场动画播完再挂，避免顶掉入场 scale/fade。
      window.setTimeout(() => {
        set({ pulseIds: [...get().pulseIds, copy.id] });
        window.setTimeout(() => {
          set({ pulseIds: get().pulseIds.filter((x) => x !== copy.id) });
        }, 750);
      }, animDurations().animMs + 20);
    },

    updateWidget: (id, patch) => {
      const { activeView } = get();
      // Snap x/y to the grid for clean alignment, then clamp so the widget can
      // never be dragged/nudged fully off-screen (an off-screen card has no
      // grabbable pixels left — recovery would require resetting the view).
      const next = { ...patch };
      if (typeof next.x === "number") next.x = clampAxis(next.x, "x");
      if (typeof next.y === "number") next.y = clampAxis(next.y, "y");
      set({ instances: get().instances.map((i) => (i.id === id ? { ...i, ...next } : i)) });
      saveInstances(activeView, get().instances);
    },

    bringToFront: (id) => {
      const { activeView, instances, groups } = get();
      // Already the unique top card → nothing to change. Skipping here keeps
      // mouse-enter auto-raise from spamming store writes (and re-rendering the
      // whole canvas) when the pointer sweeps across the topmost card.
      // 「顶层」按实例∪组判定：组渲染在卡片之后，与组平级时 DOM 序组仍盖住卡片。
      const target = instances.find((i) => i.id === id);
      const maxZ = Math.max(
        instances.reduce((m, i) => Math.max(m, i.z), 0),
        groups.reduce((m, g) => Math.max(m, g.z), 0)
      );
      if (target && maxZ <= target.z) return;
      // Compute the new z directly from the current max (instances ∪ groups) so
      // the clicked widget is ALWAYS strictly above everything — independent of
      // any counter drift from imports / copies / legacy persisted values. This
      // is the bulletproof guarantee for "last clicked stays on top".
      const newZ = maxZ + 1;
      // Keep the counter ahead so add/duplicate still produce higher z values.
      liftZCounterAbove(newZ);
      let next = instances.map((i) => (i.id === id ? { ...i, z: newZ } : i));
      const norm = renormalizeZ(next, groups);
      next = norm.instances;
      set({ instances: next, groups: norm.groups });
      // P1-9：仅 z 变化时走 2s 合批（悬停自动置顶是最高频手势）；组序真变了
      // 仍按原节奏落盘，避免把「编组层级」也一起延迟。
      const groupsChanged = norm.groups !== groups;
      if (groupsChanged) saveGroups(activeView, norm.groups);
      saveInstances(activeView, get().instances, groupsChanged ? SAVE_DEBOUNCE_MS : Z_ONLY_SAVE_DELAY_MS);
    },

    sendToBack: (id) => {
      const { activeView } = get();
      // 最小 z 同样取实例∪组：只看实例会把卡片送到与组平级（组在后 → 仍盖住）。
      const minZ = Math.min(
        get().instances.reduce((m, i) => Math.min(m, i.z), 0),
        get().groups.reduce((m, g) => Math.min(m, g.z), 0)
      );
      let next = get().instances.map((i) => (i.id === id ? { ...i, z: minZ - 1 } : i));
      const norm = renormalizeZ(next, get().groups);
      next = norm.instances;
      set({ instances: next, groups: norm.groups });
      const groupsChanged = norm.groups !== get().groups;
      if (groupsChanged) saveGroups(activeView, norm.groups);
      // P1-9：同 bringToFront——纯 z 变化延迟落盘。
      saveInstances(activeView, get().instances, groupsChanged ? SAVE_DEBOUNCE_MS : Z_ONLY_SAVE_DELAY_MS);
    }
  };
}
