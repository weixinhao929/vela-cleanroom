/**
 * 编组成员操作的共享写语义（§2.2）：设置页（group-config-page）与就地编组
 * 面板（GroupConfigPanel）此前各写一份 moveMember（成员上移/下移，jscpd 报
 * 跨文件克隆）。写回仍走 store 的 `reorderGroupMembers`（桌面拖标签同一写入，
 * FLIP 让位），这里只统一「取当前成员表 → 交换 → 提交」的骨架。
 */
import { useWidgetStore } from "../../widget-store";

/** 成员上移（dir=-1）/ 下移（dir=1）；越界时 no-op。 */
export function moveGroupMember(groupId: string, idx: number, dir: -1 | 1): void {
  const st = useWidgetStore.getState();
  const g = st.groups.find((x) => x.id === groupId);
  if (!g) return;
  const j = idx + dir;
  if (j < 0 || j >= g.memberIds.length) return;
  const next = [...g.memberIds];
  [next[idx], next[j]] = [next[j], next[idx]];
  st.reorderGroupMembers(groupId, next);
}

/** 把未编组实例并入本组（与两页原写法同一条 store 动作）。 */
export function addGroupMember(groupId: string, instanceId: string): void {
  useWidgetStore.getState().mergeIntoGroup([instanceId], { kind: "group", id: groupId });
}

/** 把成员移出本组（store 负责成员守住「组 ≥2 人」的下限语义）。 */
export function removeGroupMember(groupId: string, instanceId: string): void {
  useWidgetStore.getState().removeGroupMember(groupId, instanceId);
}
