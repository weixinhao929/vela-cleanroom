/**
 * 编组（groups）域 action（R1 第 3 步：从 widget-store.ts 抽出）。
 *
 * 组与卡片共享同一 z 序空间；退场（disband/remove/merge）一律「捕获视图 +
 * 捕获历史纪元」，到期视图/纪元不符即改走持久层定向生效（Q-19 / V2）。
 */

import type { ActionContextWithApi, WidgetState } from "../state";

import { pushAppToast } from "../../../components/ToastHost";
import { t } from "../../../i18n-lite";
import { animDurations } from "../../../lib/durations";
import { GROUP_MIN_SIZE, buildGroupFromAnchor, buildGroupFromMembers } from "../../widget-groups";
import type { WidgetGroup } from "../../widget-groups";
import { uid } from "../codec";
import {
  loadGroups,
  loadInstances,
  saveGroups,
  saveInstances,
  writeGroupsNow,
  writeInstancesNow
} from "../persist/layout";
import {
  applyMemberPatches,
  clampFree,
  ensureCounterAbove,
  liftZCounterAbove,
  markEntering,
  markPulse,
  nextZ,
  removeInstancesInViewNow,
  renormalizeZ
} from "./shared";

export function createGroupActions({
  set,
  get,
  api
}: ActionContextWithApi): Pick<
  WidgetState,
  | "groupSelected"
  | "mergeIntoGroup"
  | "disbandGroup"
  | "restoreGroup"
  | "switchGroupTab"
  | "reorderGroupMembers"
  | "removeGroupMember"
  | "updateGroup"
  | "bringGroupToFront"
  | "sendGroupToBack"
  | "removeGroup"
  | "mergeGroups"
> {
  return {
    groupSelected: () => {
      const st = get();
      const members = st.instances.filter((i) => st.selectedIds.includes(i.id));
      const built = buildGroupFromMembers(members, uid, nextZ);
      if (!built) return;
      const instances = applyMemberPatches(st.instances, built.members);
      ensureCounterAbove(instances, st.groups);
      set({ instances, groups: [...st.groups, built.group], selectedId: null, selectedIds: [] });
      saveInstances(st.activeView, instances);
      saveGroups(st.activeView, get().groups);
      /* 新组容器入场（卡片新建同款 fly-in + 脉冲）。 */
      markEntering([built.group.id]);
      /* 创建反馈闭环（U1）：合并/解散/删除都有 toast + 撤销，编组本身此前没有
         ——一键编组 ↔ 一键撤销（disbandGroup 成员原位还原，快照可再撤销）。 */
      pushAppToast(t("已编组"), "", "info", {
        action: {
          label: t("撤销"),
          run: () => api.getState().disbandGroup(built.group.id)
        }
      });
    },

    mergeIntoGroup: (draggedIds, target) => {
      const st = get();
      if (draggedIds.includes(target.id)) return null;
      const dragged = st.instances.filter((i) => draggedIds.includes(i.id) && !i.groupId);
      if (!dragged.length) return null;
      const appendedIds = dragged.map((d) => d.id);
      /* 目标已是编组 → 并入。kind=widget 目标按 findMergeTargetAt 的口径恒为
         未编组卡片（编组成员不渲染、存储坐标不代表视觉位置，命中测试早已
         skip）——下方对其 groupId 的解析只是对本 API 其它调用方的防御，
         画布拖拽路径走不到。 */
      const groupIdOfTarget =
        target.kind === "group" ? target.id : (st.instances.find((i) => i.id === target.id)?.groupId ?? null);
      if (groupIdOfTarget) {
        const group = st.groups.find((g) => g.id === groupIdOfTarget);
        if (!group) return null;
        const appended = new Set(appendedIds);
        const groups = st.groups.map((g) =>
          g.id === group.id ? { ...g, memberIds: [...g.memberIds, ...appendedIds], activeId: appendedIds[0] } : g
        );
        const instances = st.instances.map((i) => (appended.has(i.id) ? { ...i, groupId: group.id } : i));
        set({ instances, groups, selectedId: null, selectedIds: [] });
        saveInstances(st.activeView, instances);
        saveGroups(st.activeView, groups);
        /* 并入反馈：既有组壳播一次 accent 脉冲（新成员在组内、不单独入场）。
           activeId 切到被拖成员（U4 拖入即所见）：并入前组壳显示的还是旧标签，
           用户刚拖进来的卡若不亮出来，视觉上等于「消失」进组里。 */
        markPulse([group.id]);
        /* P2-18（FC-02 只修了标签摘出入口）：画布上把卡片拖到组上走
           `WidgetCard.onDragEnd → mergeIntoGroup`，而拖拽开始时被拖卡已被抬到
           `maxZ+1`——并入后它不再单独渲染，z 留在组上，于是「拖进去就看不见」
           （组被更高 z 的卡片/组压住）。并入即把组整体抬到最上，与标签摘出的
           入口保持同一语义；覆盖所有调用方，不靠 UI 侧各写一遍。 */
        get().bringGroupToFront(group.id);
        return { groupId: group.id, appendedIds };
      }
      const anchor = st.instances.find((i) => i.id === target.id);
      if (!anchor) return null;
      const built = buildGroupFromAnchor(anchor, dragged, uid, nextZ);
      if (!built) return null;
      /* 同 U4：拖 A 放到 B 上建组时亮 A（被拖者），不是 B（落点锚）——与并入
         分支同一「拖入即所见」语义。 */
      const group: WidgetGroup = { ...built.group, activeId: dragged[0].id };
      const instances = applyMemberPatches(st.instances, built.members);
      ensureCounterAbove(instances, st.groups);
      set({ instances, groups: [...st.groups, group], selectedId: null, selectedIds: [] });
      saveInstances(st.activeView, instances);
      saveGroups(st.activeView, get().groups);
      markEntering([group.id]);
      return { groupId: group.id, appendedIds };
    },

    disbandGroup: (groupId) => {
      const st = get();
      const group = st.groups.find((g) => g.id === groupId);
      if (!group) return null;
      /* 重复触发（退场窗口内连点）只保留首个。 */
      if (st.exitingIds.includes(groupId)) return null;
      /* W5：源组壳先播 .is-exiting 快速淡出（fx-fast 档）再卸载，成员
         fly-in 随后错峰回场——此前壳是瞬消（对比 removeGroup 有退场）。
         快照同步返回，撤销 toast 即刻可用；淡出窗口（≈150ms）内的撤销
         会因组仍在而 no-op、随后仍被卸载——窗口远小于人类点 toast 的
         反应时，接受（removeGroup 的两级串联同款时序语义）。 */
      set({ exitingIds: [...st.exitingIds, groupId] });
      /* Q-19（第四轮审查修复）：闭包捕获解散发生时的视图——淡出窗口
         （≈170ms）内用户 Ctrl+数字切走后，下方回调在内存里 find 的已是
         新视图的组表，旧组「解散了又复活」。到期时视图不符则对捕获视图的
         持久层定向生效（loadGroups/loadInstances 过滤后 writeGroupsNow/
         writeInstancesNow 立即落盘）；markEntering 是屏上回场动画，切走后
         成员不在当前视图渲染，定向分支不播。 */
      const viewAtDisband = st.activeView;
      /* V2：捕获调度纪元——窗口内 undo/redo 已把旧状态套回来时，本次解散
         放弃（撤销赢过在途变更），只清自己的退场标记与选中残留。 */
      const epochAtDisband = st.historyEpoch;
      window.setTimeout(() => {
        const cur = get();
        /* V6：解散即摘选中（对齐 removeWidgetsAnimated 的到期清理）——
           selectedId 残留死 id 让选中语义变脏。 */
        set({
          exitingIds: cur.exitingIds.filter((x) => x !== groupId),
          selectedIds: cur.selectedIds.filter((x) => x !== groupId),
          selectedId: cur.selectedId === groupId ? null : cur.selectedId
        });
        if (get().historyEpoch !== epochAtDisband) return;
        if (get().activeView !== viewAtDisband) {
          const persisted = loadGroups(viewAtDisband);
          if (!persisted.some((x) => x.id === groupId)) return;
          /* F2-05：跨视图直写（解散回调落在已切走的视图）——记该视图的本地
             提交时刻，否则对端该视图的陈旧整包会把刚解散的组复活。 */
          writeGroupsNow(
            viewAtDisband,
            persisted.filter((x) => x.id !== groupId)
          );
          writeInstancesNow(
            viewAtDisband,
            loadInstances(viewAtDisband).map((i) => (i.groupId === groupId ? { ...i, groupId: undefined } : i))
          );
          return;
        }
        const g = cur.groups.find((x) => x.id === groupId);
        if (!g) return;
        const instances = cur.instances.map((i) => (i.groupId === groupId ? { ...i, groupId: undefined } : i));
        set({ instances, groups: cur.groups.filter((x) => x.id !== groupId) });
        saveInstances(cur.activeView, instances);
        saveGroups(cur.activeView, get().groups);
        /* 解散可见化：成员回到原位时按卡片入场语言错落回场（fly-in + 脉冲），
           此前成员是原地瞬现。组快照原样返回（含几何/层级/激活标签/组名）供撤销重建。 */
        markEntering([...g.memberIds]);
      }, animDurations().fxFastMs + 20);
      return group;
    },

    restoreGroup: (group) => {
      const st = get();
      if (st.groups.some((g) => g.id === group.id)) return;
      const ids = new Set(group.memberIds);
      /* 只回收仍自由的成员：解散后被编入其它组的成员不抢回——直接改写其
         groupId 会让旧组的 memberIds 残留幽灵条目（渲染层按 groupId 过滤
         后不可见，却随持久化长期留存，sanitize 也不清洗跨组重复）。 */
      const alive = st.instances.filter((i) => ids.has(i.id) && !i.groupId);
      if (alive.length < 2) return;
      ensureCounterAbove(st.instances, st.groups);
      const rebuilt: WidgetGroup = { ...group, memberIds: alive.map((m) => m.id), z: nextZ() };
      const revived = new Set(rebuilt.memberIds);
      const instances = st.instances.map((i) => (revived.has(i.id) ? { ...i, groupId: group.id } : i));
      set({ instances, groups: [...st.groups, rebuilt] });
      saveInstances(st.activeView, instances);
      saveGroups(st.activeView, get().groups);
      markEntering([rebuilt.id]);
    },

    switchGroupTab: (groupId, memberId) => {
      const st = get();
      const group = st.groups.find((g) => g.id === groupId);
      if (!group || !group.memberIds.includes(memberId) || group.activeId === memberId) return;
      const groups = st.groups.map((g) => (g.id === groupId ? { ...g, activeId: memberId } : g));
      set({ groups });
      saveGroups(st.activeView, groups);
    },

    reorderGroupMembers: (groupId, memberIds) => {
      const st = get();
      const group = st.groups.find((g) => g.id === groupId);
      if (!group) return;
      // 只接受既有成员的完整重排：长度一致且无未知 id（拖拽会话期间的过期
      // 提交——成员被另一窗口摘除等——直接丢弃）。
      if (memberIds.length !== group.memberIds.length) return;
      const known = new Set(group.memberIds);
      if (!memberIds.every((id) => known.has(id))) return;
      if (memberIds.every((id, i) => id === group.memberIds[i])) return;
      const groups = st.groups.map((g) =>
        g.id === groupId ? { ...g, memberIds, activeId: memberIds.includes(g.activeId) ? g.activeId : memberIds[0] } : g
      );
      set({ groups });
      saveGroups(st.activeView, groups);
    },

    removeGroupMember: (groupId, memberId, options) => {
      const st = get();
      const group = st.groups.find((g) => g.id === groupId);
      if (!group || !group.memberIds.includes(memberId)) return;
      const feedback = options?.feedback !== false;
      const remaining = group.memberIds.filter((x) => x !== memberId);
      const instances = st.instances.map((i) => (i.id === memberId ? { ...i, groupId: undefined } : i));
      if (remaining.length < 2) {
        // 只剩一人：整组解散（最后一个成员也原位恢复）。
        const finalInstances = instances.map((i) => (i.groupId === groupId ? { ...i, groupId: undefined } : i));
        set({ instances: finalInstances, groups: st.groups.filter((g) => g.id !== groupId) });
        saveInstances(st.activeView, finalInstances);
        saveGroups(st.activeView, get().groups);
        /* U3 反馈对齐：菜单/面板摘成员与显式解散同语言（成员 fly-in 回场 +
           撤销 toast）；内部路径（删除成员 / 撤销合并）经 feedback=false 静默。 */
        if (feedback) {
          markEntering([...group.memberIds]);
          pushAppToast(t("已解散编组"), "", "info", {
            action: {
              label: t("撤销"),
              run: () => api.getState().restoreGroup(group)
            }
          });
        }
        return;
      }
      const groups = st.groups.map((g) =>
        g.id === groupId
          ? { ...g, memberIds: remaining, activeId: g.activeId === memberId ? remaining[0] : g.activeId }
          : g
      );
      set({ instances, groups });
      saveInstances(st.activeView, instances);
      saveGroups(st.activeView, groups);
      if (feedback) {
        /* 被摘成员在其原位 fly-in 回场（此前原地瞬现、无撤销）——与 disbandGroup
           的成员回场同一语言；拖标签摘出路径自带落位脉冲，走静默。 */
        markEntering([memberId]);
        pushAppToast(t("已移出编组"), "", "info", {
          action: {
            label: t("撤销"),
            run: () => {
              const s = api.getState();
              if (s.groups.some((g) => g.id === groupId)) {
                s.mergeIntoGroup([memberId], { kind: "group", id: groupId });
              } else {
                s.restoreGroup(group);
              }
            }
          }
        });
      }
    },

    updateGroup: (id, patch) => {
      const st = get();
      const group = st.groups.find((g) => g.id === id);
      if (!group) return;
      const next = { ...patch };
      /* P1：x/y 只夹取、不网格化（clampFree）——智能对齐（computeAlignAdjust）
         给出 ≤8px 的离网格落点，提交若再走 clampAxis 的 20px 网格吸附，松手
         瞬间组会被拉回网格，对齐参考线「说谎」（卡片侧同款问题当年经
         alignMoveWidget 修过，组侧对齐照跟）。调用方只剩拖拽（对齐/钳位后的
         终值）与缩放（预吸附值）提交，都不依赖这里的二次吸附；40px 抓边条
         钳制语义不变。 */
      if (typeof next.x === "number") next.x = clampFree(next.x, "x");
      if (typeof next.y === "number") next.y = clampFree(next.y, "y");
      /* w/h 防御：非有限数丢弃（防旁路写入毒化几何与 CSS），低于容器最小
         尺寸夹起——缩放手柄的提交值本就 ≥ GROUP_MIN_SIZE，这里挡的是本
         API 的其它调用方（对齐 isValidGroup 在入口的有限性收口）。 */
      if (typeof next.w === "number") {
        if (!Number.isFinite(next.w)) delete next.w;
        else next.w = Math.max(next.w, GROUP_MIN_SIZE.w);
      }
      if (typeof next.h === "number") {
        if (!Number.isFinite(next.h)) delete next.h;
        else next.h = Math.max(next.h, GROUP_MIN_SIZE.h);
      }
      /* R9：组名与几何同走本 API——字符串（含空串）放行，undefined 恢复默认；
         非字符串丢弃（对齐 isValidGroup 的入口收口）。 */
      if (next.name !== undefined && typeof next.name !== "string") delete next.name;
      /* FC-03：等值短路——reclampLayoutToViewport 用 `{x: g.x, y: g.y}` 走本
         API 提交组的当前位置，坐标没越界时（常态）此前也会重建组对象与整张
         groups 表，触发落盘 + 跨窗广播 + 全组重渲。补丁里每个字段都等于现值
         即无变化，直接返回原状态（含 patch 全被上面丢弃的情形）。 */
      const keys = Object.keys(next) as (keyof typeof next)[];
      if (keys.every((k) => group[k] === next[k])) return;
      const groups = st.groups.map((g) => (g.id === id ? { ...g, ...next } : g));
      set({ groups });
      saveGroups(st.activeView, groups);
    },

    bringGroupToFront: (id) => {
      const st = get();
      const group = st.groups.find((g) => g.id === id);
      if (!group) return;
      /* 已是实例∪组的唯一顶层 → no-op（对齐 bringToFront 的写放大守卫：标签
         点击 / 配置面板行点击都会走这里，不能每次都整包落盘 + 跨窗广播）。 */
      const maxZ = Math.max(
        st.instances.reduce((m, i) => Math.max(m, i.z), 0),
        st.groups.reduce((m, g) => Math.max(m, g.z), 0)
      );
      if (maxZ <= group.z) return;
      const z = maxZ + 1;
      liftZCounterAbove(z);
      const groups = st.groups.map((g) => (g.id === id ? { ...g, z } : g));
      set({ groups });
      saveGroups(st.activeView, groups);
    },

    sendGroupToBack: (id) => {
      const st = get();
      const group = st.groups.find((g) => g.id === id);
      if (!group) return;
      const minZ = Math.min(
        st.instances.reduce((m, i) => Math.min(m, i.z), 0),
        st.groups.reduce((m, g) => Math.min(m, g.z), 0)
      );
      const z = minZ - 1;
      let groups = st.groups.map((g) => (g.id === id ? { ...g, z } : g));
      const norm = renormalizeZ(st.instances, groups);
      groups = norm.groups;
      set({ groups });
      if (norm.instances !== st.instances) {
        set({ instances: norm.instances });
        saveInstances(st.activeView, norm.instances);
      }
      saveGroups(st.activeView, groups);
    },

    removeGroup: (id) => {
      const st = get();
      const group = st.groups.find((g) => g.id === id);
      if (!group) return;
      /* 重复触发（连点删除）只保留首个退场会话。 */
      if (st.exitingIds.includes(id)) return;
      /* 组壳先播 .is-exiting（成员在编组期间没有卡片 DOM，
         removeWidgetsAnimated 标记成员是无效的——退场动画必须打在组容器上），
         到点再删组，成员逐一走既有删除路径（进回收站 + 撤销 toast）。时长随
         动效速度档（fx 档 + 尾帧余量）：此前硬编码 220ms 只在标准档（200ms）
         吻合，慢速档 --dur-fx 可达 400ms，组会在淡出中段被移除（A1）。 */
      set({ exitingIds: [...st.exitingIds, id] });
      /* Q-19（第四轮审查修复）：闭包捕获删除发生时的视图——退场窗口内用户
         Ctrl+数字切走后，回调在新视图组表 find 不到 → 旧组连同成员「删了又
         复活」。到期视图不符时对捕获视图定向生效：组从 loadGroups(view)
         摘除，成员经 removeInstancesInViewNow 删除并入回收站（凭证 view=
         捕获视图，与内存路径 removeWidget 写入的 view 等价）；撤销 toast
         照常给出（undo 走 trash 凭证，跨视图恢复由 Q-1 路径承接）。 */
      const viewAtDelete = st.activeView;
      /* V2：同 disbandGroup——窗口内历史跳转后放弃本次删除（撤销赢）。 */
      const epochAtDelete = st.historyEpoch;
      window.setTimeout(() => {
        const cur = get();
        /* V6：删除即摘选中（对齐 removeWidgetsAnimated）。 */
        set({
          exitingIds: cur.exitingIds.filter((x) => x !== id),
          selectedIds: cur.selectedIds.filter((x) => x !== id),
          selectedId: cur.selectedId === id ? null : cur.selectedId
        });
        if (get().historyEpoch !== epochAtDelete) return;
        if (get().activeView !== viewAtDelete) {
          const persisted = loadGroups(viewAtDelete);
          const g = persisted.find((x) => x.id === id);
          if (!g) return;
          writeGroupsNow(
            viewAtDelete,
            persisted.filter((x) => x.id !== id)
          );
          removeInstancesInViewNow(viewAtDelete, [...g.memberIds]);
          pushAppToast(t("已删除 {n} 个小组件", { n: g.memberIds.length }), t("已进入回收站可撤销或稍后恢复"), "info", {
            action: {
              label: t("撤销"),
              run: () => {
                const s = api.getState();
                for (const mid of g.memberIds) s.restoreWidget(mid);
                /* V1：跨视图撤销同样尝试重建组——restoreGroup 只回收当前内存
                   表里仍自由的成员，恢复落在异视图时自然 no-op（不误伤）。 */
                s.restoreGroup(g);
              }
            }
          });
          return;
        }
        const g = cur.groups.find((x) => x.id === id);
        if (!g) return;
        set({ groups: cur.groups.filter((x) => x.id !== id) });
        saveGroups(cur.activeView, get().groups);
        /* V1：把组快照传给成员删除——其撤销 toast 在逐个恢复成员后追加
           restoreGroup，编组身份（组名/几何/激活标签）不再随删除蒸发。 */
        get().removeWidgetsAnimated([...g.memberIds], g);
      }, animDurations().fxMs + 20);
    },

    mergeGroups: (sourceId, targetId) => {
      const st = get();
      if (sourceId === targetId) return null;
      const source = st.groups.find((g) => g.id === sourceId);
      const target = st.groups.find((g) => g.id === targetId);
      if (!source || !target) return null;
      /* 重复触发（退场窗口内）只保留首个。 */
      if (st.exitingIds.includes(sourceId)) return null;
      /* W5：源组壳先播 .is-exiting 快速淡出（fx-fast 档）再真正改表——此前
         目标有脉冲、成员有归并，唯独消失的源壳是瞬消。淡出窗口（≈150ms）
         内源组保持旧渲染，到点执行归并 + 目标脉冲；快照同步返回供撤销
         toast（窗口内撤销会因组仍在而 no-op，同 disbandGroup 的时序语义）。 */
      set({ exitingIds: [...st.exitingIds, sourceId] });
      /* V2：窗口内历史跳转后放弃归并（源组已被撤销保回时不再吞并）。 */
      const epochAtMerge = st.historyEpoch;
      window.setTimeout(() => {
        const cur = get();
        set({ exitingIds: cur.exitingIds.filter((x) => x !== sourceId) });
        if (get().historyEpoch !== epochAtMerge) return;
        const src = cur.groups.find((g) => g.id === sourceId);
        const tgt = cur.groups.find((g) => g.id === targetId);
        if (!src || !tgt) return;
        const moved = new Set(src.memberIds);
        const groups = cur.groups
          .filter((g) => g.id !== sourceId)
          .map((g) => {
            if (g.id !== targetId) return g;
            /* S5：目标未命名时采纳源组名——命名组并入匿名组后只剩「编组 · N」，
               用户起的名字随源组蒸发；目标有自己的名字则保留（并入不改名）。
               撤销路径不受影响（快照原样重建源组）。 */
            const name = typeof g.name === "string" && g.name.trim() ? g.name : src.name;
            return { ...g, memberIds: [...g.memberIds, ...src.memberIds], name };
          });
        const instances = cur.instances.map((i) => (moved.has(i.id) ? { ...i, groupId: targetId } : i));
        set({ instances, groups, selectedId: null, selectedIds: [] });
        saveInstances(cur.activeView, instances);
        saveGroups(cur.activeView, groups);
        /* 目标组壳脉冲确认吞并（源组 DOM 淡出后由本回调移除）。 */
        markPulse([targetId]);
      }, animDurations().fxFastMs + 20);
      /* 源组快照供撤销：摘回成员后 restoreGroup 原样重建（几何/层级/激活标签/组名）。 */
      return source;
    }
  };
}
