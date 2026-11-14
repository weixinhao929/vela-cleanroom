/**
 * 编辑会话（选择 / 拖拽预览 / 对齐排布）域 action（R1 第 3 步）。
 *
 * 这里的状态几乎全是瞬态（editMode / selectedIds / dragPreview / resizePreview
 * / opacityPreview / alignGuides），只有提交动作（commitResize / commitDragMove）
 * 与几何写入（alignMoveWidget / moveSelectedBy / alignSelected / arrangeSelected）
 * 才碰 instances 并落盘。R1 最后一步会把这些瞬态整体搬进 ui-store。
 */

import type { ActionContext, WidgetState } from "../state";

import { invoke, isTauri } from "../../../lib/tauri";
import { layoutViewport } from "../../../lib/ui-zoom";
import { computeArrangement } from "../../arrange";
import { saveGroups, saveInstances } from "../persist/layout";
import { RESET_TRANSIENT, useWidgetUIStore } from "../ui-store";
import { GRID, clampAxis, clampFree, sameNumbers } from "./shared";

/* I4 组一等公民：选中集合 = 实例 ∪ 组（id 同池），按同一套矩形数学对齐/
   分布/排布；组的几何走 groups 表（成员坐标不参与渲染语义），落位时按 id
   分别写回两张表。顺序固定「先实例后组」（对齐主单元回退取末项依赖它）。 */
type SelectionRect = { id: string; x: number; y: number; w: number; h: number };

function collectSelectionRects(
  instances: readonly SelectionRect[],
  groups: readonly SelectionRect[],
  selIds: ReadonlySet<string>
): SelectionRect[] {
  return [...instances.filter((i) => selIds.has(i.id)), ...groups.filter((g) => selIds.has(g.id))];
}

/**
 * 对齐/排布共用的写回骨架：按同一张 target 表分别写回 instances 与 groups
 * （顺序固定「先实例后组」——对齐主单元回退依赖它），只有组真被改动时才写
 * groups，随后一次性位置过渡 + 落盘。坐标钳制方式由调用方传入：对齐走网格
 * 吸附（clampAxis），排布走自由钳位（clampFree）。
 */
function writeSelectionTargets(
  { set, get }: ActionContext,
  selIds: ReadonlySet<string>,
  targets: ReadonlyMap<string, { x: number; y: number }>,
  clamp: (v: number, axis: "x" | "y") => number
): void {
  let anyGroupTouched = false;
  const nextInstances = get().instances.map((i) => {
    const t = targets.get(i.id);
    return t ? { ...i, x: clamp(t.x, "x"), y: clamp(t.y, "y") } : i;
  });
  const nextGroups = get().groups.map((g) => {
    const t = targets.get(g.id);
    if (!t) return g;
    anyGroupTouched = true;
    return { ...g, x: clamp(t.x, "x"), y: clamp(t.y, "y") };
  });
  set({ instances: nextInstances, ...(anyGroupTouched ? { groups: nextGroups } : {}) });
  get().setPosAnim([...selIds]);
  const activeView = get().activeView;
  saveInstances(activeView, get().instances);
  if (anyGroupTouched) saveGroups(activeView, nextGroups);
}

export function createSelectionActions({
  set,
  get
}: ActionContext): Pick<
  WidgetState,
  | "setEditMode"
  | "setAlignGuides"
  | "alignMoveWidget"
  | "setDragPreview"
  | "setMergeTargetId"
  | "setResizePreview"
  | "setOpacityPreview"
  | "commitResize"
  | "commitDragMove"
  | "selectWidget"
  | "toggleSelect"
  | "setSelected"
  | "clearSelection"
  | "moveSelectedBy"
  | "alignSelected"
  | "arrangeSelected"
> {
  return {
    setEditMode: (mode) => {
      set({ editMode: mode, selectedId: mode ? get().selectedId : null, selectedIds: mode ? get().selectedIds : [] });
      if (isTauri()) {
        invoke("set_edit_mode", { enabled: mode }).catch(console.error);
      }
    },

    /* R1 第 4 步：以下五个 setter 写 store/ui-store 的瞬态，不碰持久布局
       store——拖拽/缩放/滑条是逐帧写入，混在一起会让整画布的订阅者逐帧重跑
       选择器。 */
    setAlignGuides: (xs, ys) => {
      const cur = useWidgetUIStore.getState().alignGuides;
      // 拖拽的 rAF 回调每帧调用；值未变时跳过写入，避免无谓的画布重渲染。
      if (sameNumbers(cur.xs, xs) && sameNumbers(cur.ys, ys)) return;
      useWidgetUIStore.setState({ alignGuides: { xs, ys } });
    },

    alignMoveWidget: (id, x, y) => {
      const { activeView, instances } = get();
      const cur = instances.find((i) => i.id === id);
      if (!cur) return;
      const nx = clampFree(x, "x");
      const ny = clampFree(y, "y");
      /* FC-03：等值短路。reclampLayoutToViewport（启动 / 切视图 / resize）对
         每个实例调本 action「提交它当前的位置」，坐标没越界时（常态）此前也
         会重建实例对象 + 整个数组，让全画布 selector 重跑、落盘 + 80ms 整包
         跨窗广播 + 所有卡片挂 .pos-anim。真位移才写。 */
      if (cur.x === nx && cur.y === ny) return;
      set({ instances: instances.map((i) => (i.id === id ? { ...i, x: nx, y: ny } : i)) });
      saveInstances(activeView, get().instances);
    },

    setDragPreview: (preview) => useWidgetUIStore.setState({ dragPreview: preview }),

    setMergeTargetId: (id) => {
      // 拖拽的 rAF 回调每帧调用；目标未变时跳过写入，避免无谓的重渲染。
      if (useWidgetUIStore.getState().mergeTargetId === id) return;
      useWidgetUIStore.setState({ mergeTargetId: id });
    },

    setResizePreview: (preview) => useWidgetUIStore.setState({ resizePreview: preview }),

    setOpacityPreview: (preview) => useWidgetUIStore.setState({ opacityPreview: preview }),

    commitResize: () => {
      const { resizePreview } = useWidgetUIStore.getState();
      if (!resizePreview) return;
      const { id, x, y, w, h } = resizePreview;
      useWidgetUIStore.setState({ resizePreview: null });
      get().updateWidget(id, { x, y, w, h });
    },

    commitDragMove: () => {
      const { instances, activeView } = get();
      const { dragPreview } = useWidgetUIStore.getState();
      if (Object.keys(dragPreview).length === 0) {
        /* FC-08：空预览走 setAlignGuides（等值短路），不再无条件写一个新
           `{xs: [], ys: []}` 对象——每次单击都会换引用，让画布重渲一次。 */
        get().setAlignGuides([], []);
        return;
      }
      // 提交帧 left/top 跳到终值且 transform 预览同帧归零；若 .widget-card 的
      // transform 过渡（.3s）仍生效，卡片会先冲出 (dx,dy) 再滑回——即"松手
      // 后滑一小段才归位"。挂 drag-commit 类抑制所有卡片过渡两帧后恢复。
      document.documentElement.classList.add("drag-commit");
      requestAnimationFrame(() =>
        requestAnimationFrame(() => document.documentElement.classList.remove("drag-commit"))
      );
      const next = instances.map((i) => {
        const off = dragPreview[i.id];
        if (!off) return i;
        // 与拖拽预览同一坐标系：只夹取、不二次网格化（见 clampFree 注释）。
        return { ...i, x: clampFree(i.x + off.dx, "x"), y: clampFree(i.y + off.dy, "y") };
      });
      /* I4 混合拖动：卡片的拖拽会话可携带选中的组（dragPreview 的 id 键同池），
         组位移同样只夹取、不二次网格化，与实例提交同一坐标系。 */
      let anyGroupTouched = false;
      const nextGroups = get().groups.map((g) => {
        const off = dragPreview[g.id];
        if (!off) return g;
        anyGroupTouched = true;
        return { ...g, x: clampFree(g.x + off.dx, "x"), y: clampFree(g.y + off.dy, "y") };
      });
      set({ instances: next, groups: anyGroupTouched ? nextGroups : get().groups });
      /* 提交帧只清预览与参考线（瞬态 store），持久布局的写入走上面的 set。 */
      useWidgetUIStore.setState({ ...RESET_TRANSIENT });
      saveInstances(activeView, next);
      if (anyGroupTouched) saveGroups(activeView, nextGroups);
    },

    selectWidget: (id) => set({ selectedIds: id ? [id] : [], selectedId: id }),

    toggleSelect: (id) => {
      const cur = get().selectedIds;
      const has = cur.includes(id);
      const next = has ? cur.filter((x) => x !== id) : [...cur, id];
      set({ selectedIds: next, selectedId: next.length ? next[next.length - 1] : null });
    },

    setSelected: (ids) => set({ selectedIds: ids, selectedId: ids.length ? ids[ids.length - 1] : null }),

    clearSelection: () => set({ selectedIds: [], selectedId: null }),

    moveSelectedBy: (dx, dy) => {
      const { activeView } = get();
      if (get().selectedIds.length === 0) return;
      const selectedSet = new Set(get().selectedIds);
      const next = get().instances.map((i) => {
        if (!selectedSet.has(i.id)) return i;
        return {
          ...i,
          x: clampAxis(Math.round((i.x + dx) / GRID) * GRID, "x"),
          y: clampAxis(Math.round((i.y + dy) / GRID) * GRID, "y")
        };
      });
      /* I4：键盘微移同样覆盖选中的组（吸附网格 + 40px 抓边钳位，与实例同式）。 */
      let anyGroupTouched = false;
      const nextGroups = get().groups.map((g) => {
        if (!selectedSet.has(g.id)) return g;
        anyGroupTouched = true;
        return {
          ...g,
          x: clampAxis(Math.round((g.x + dx) / GRID) * GRID, "x"),
          y: clampAxis(Math.round((g.y + dy) / GRID) * GRID, "y")
        };
      });
      set({ instances: next, ...(anyGroupTouched ? { groups: nextGroups } : {}) });
      saveInstances(activeView, get().instances);
      if (anyGroupTouched) saveGroups(activeView, nextGroups);
    },

    /* BA-5（第八轮审查）：removeSelected（无调用方的旧批量删除入口，且缺
       stripGroupId/removeGroupMember 处理——若被复活会复发「trash 条目带
       groupId + 组表幽灵成员」）已删除；现行删除入口全部走
       removeSelectionAnimated（组快照透传 + 两分支凭证等价，见其注释）。 */

    alignSelected: (mode) => {
      const selIds = new Set(get().selectedIds);
      const items = collectSelectionRects(get().instances, get().groups, selIds);
      if (items.length < 2) return;
      const primary = items.find((it) => it.id === get().selectedId) ?? items[items.length - 1];
      if (!primary) return;
      const targets = new Map<string, { x: number; y: number }>();
      for (const i of items) {
        let x = i.x;
        let y = i.y;
        switch (mode) {
          case "left":
            x = primary.x;
            break;
          case "center":
            x = primary.x + Math.round((primary.w - i.w) / 2);
            break;
          case "right":
            x = primary.x + primary.w - i.w;
            break;
          case "top":
            y = primary.y;
            break;
          case "middle":
            y = primary.y + Math.round((primary.h - i.h) / 2);
            break;
          case "bottom":
            y = primary.y + primary.h - i.h;
            break;
        }
        targets.set(i.id, { x, y });
      }
      // 等距分布：按中心点把选中的小组件均匀铺满包围盒（水平/垂直）。
      if (mode === "hspace") {
        const sorted = [...items].sort((a, b) => a.x + a.w / 2 - (b.x + b.w / 2));
        const n = items.length;
        const minC = sorted[0].x + sorted[0].w / 2;
        const maxC = sorted[n - 1].x + sorted[n - 1].w / 2;
        const step = n > 1 ? (maxC - minC) / (n - 1) : 0;
        sorted.forEach((s, idx) => {
          const cx = minC + step * idx;
          targets.set(s.id, { x: Math.round(cx - s.w / 2), y: s.y });
        });
      }
      if (mode === "vspace") {
        const sorted = [...items].sort((a, b) => a.y + a.h / 2 - (b.y + b.h / 2));
        const n = items.length;
        const minC = sorted[0].y + sorted[0].h / 2;
        const maxC = sorted[n - 1].y + sorted[n - 1].h / 2;
        const step = n > 1 ? (maxC - minC) / (n - 1) : 0;
        sorted.forEach((s, idx) => {
          const cy = minC + step * idx;
          targets.set(s.id, { x: s.x, y: Math.round(cy - s.h / 2) });
        });
      }
      /* #65 批量对齐：标记选中卡做一次性 left/top 过渡（拖拽路径不受影响）。 */
      writeSelectionTargets({ set, get }, selIds, targets, clampAxis);
    },

    arrangeSelected: (mode) => {
      const selIds = new Set(get().selectedIds);
      const items = collectSelectionRects(get().instances, get().groups, selIds);
      if (items.length < 2) return;
      /* P1-05（FC-05 写几何侧）：排布区域是**布局单位**（实例/组坐标同空间），
         而 `window.innerWidth/innerHeight` 是视觉 px——缩放 160% 时排布按 1.6×
         的视口铺开，卡片被铺到可视区之外；缩放到 <100% 时又留下右侧/底部的
         空带。统一经 layoutViewport() 取布局视口。 */
      const targets = computeArrangement(items, mode, layoutViewport());
      if (targets.size === 0) return;
      /* 排布结果同样要钳回视口（computeArrangement 只按矩形排，不保证留边）；
         与批量对齐同款：一次性位置过渡 + 落盘。 */
      writeSelectionTargets({ set, get }, selIds, targets, clampFree);
    }
  };
}
