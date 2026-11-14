/**
 * 布局模板域 action（R1 第 3 步：从 widget-store.ts 抽出）。
 *
 * 模板不携带编组（保存时 stripGroupId）：套用到任意视图都不会产生孤儿引用。
 * 套用会重造实例 id 并搬数据桶（便签/书签/日历/涂鸦随模板带回内容）。
 */

import { copyInstanceData } from "../../instance-data";
import { stripGroupId } from "../../widget-groups";
import type { WidgetInstance } from "../types";
import { uid } from "../codec";
import { saveGroups, saveInstances } from "../persist/layout";
import { purgeExpiredTrash, saveTemplates, saveTrash } from "../persist/views-trash";
import type { ActionContext, WidgetState } from "../state";
import { ensureCounterAbove, nextZ, reconcileDockTiles } from "./shared";

export function createTemplateActions({
  set,
  get
}: ActionContext): Pick<WidgetState, "saveTemplate" | "applyTemplate" | "deleteTemplate"> {
  return {
    saveTemplate: (name) => {
      const trimmed = name.trim();
      if (!trimmed) return false;
      const { templates, instances } = get();
      if (templates.some((t) => t.name === trimmed)) return false;
      // 新模板插在最前（与布局历史面板的「最新在前」同口径）：保存后立即可见，
      // 不必在 220px 的滚动列表里翻到底部找刚存的那条。
      const next = [
        // 模板不携带编组（groupId 剥离）：套用到任意视图不会产生孤儿引用。
        { id: uid(), name: trimmed, createdAt: Date.now(), instances: stripGroupId(instances) },
        ...templates
      ];
      saveTemplates(next);
      set({ templates: next });
      return true;
    },

    applyTemplate: (id) => {
      const t = get().templates.find((x) => x.id === id);
      if (!t) return false;
      // 深拷贝并重新分配实例 id，避免套用后与另一窗口的同步回环冲突；
      // 便签/书签/日历/涂鸦等按实例 id 寻址的数据桶随之搬家，模板带回内容。
      const instances: WidgetInstance[] = t.instances.map((i) => {
        const nid = uid();
        copyInstanceData(i.id, nid);
        return { ...i, id: nid, z: nextZ() };
      });
      const { activeView, instances: replaced } = get();
      ensureCounterAbove(instances, get().groups);
      // 旧模板存量可能仍带 groupId（stripGroupId 只保证新存的模板干净），
      // 套用时统一剥离并清空本视图编组——实例 id 全部换新，旧组员必然悬空。
      const stripped = stripGroupId(instances);
      /* P2-23（全局审查修复）：整表替换 = 被替换实例的删除，必须按 removeWidget
         同口径进回收站（凭证 view=活动视图）。此前直接从布局抹掉：
         ① 便签/书签/日历/涂鸦/图库的数据桶与磁盘副本永久滞留——purgeWidget /
            30 天过期清理都只看回收站，永远触不到（与 P1-02 同类泄漏）；
         ② reconcileDockTiles 把它们判为永久删除并摘掉磁贴的 instanceId，Ctrl+Z
            恢复实例后磁贴已无绑定（非课程表类型没有重绑路径）。
         模板实例 id 全新，理论上不会与旧 id 撞车；仍按存活集过滤，防脏数据
         制造「回收站条目与画布实例同 id」的重复。 */
      const liveIds = new Set(stripped.map((i) => i.id));
      const replacedOnly = replaced.filter((i) => !liveIds.has(i.id));
      const trash = purgeExpiredTrash([
        ...replacedOnly.map((inst) => ({
          ...stripGroupId([inst])[0],
          view: activeView,
          deletedAt: new Date().toISOString()
        })),
        ...get().trash
      ]);
      set({ instances: stripped, groups: [], trash, selectedId: null, selectedIds: [] });
      saveInstances(activeView, stripped);
      saveGroups(activeView, []);
      if (replacedOnly.length > 0) saveTrash(trash);
      reconcileDockTiles();
      return true;
    },

    deleteTemplate: (id) => {
      const next = get().templates.filter((t) => t.id !== id);
      saveTemplates(next);
      set({ templates: next });
    }
  };
}
