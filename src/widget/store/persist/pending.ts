/**
 * 落盘防抖的单槽挂起态（R1 拆分第 2 步，零行为变化）。
 *
 * 布局与编组各有「一份待写快照 + 一个尾沿防抖定时器」的单槽状态（多视图
 * 循环里后者顶掉前者——这是既有语义，不是缺陷）。原先作为 widget-store.ts
 * 的模块级 `let` 分散维护；收进这两个可注入单例后，读侧（导出/恢复/导入的
 * 「在途数据优先」对账）与写侧（saveInstances / flush）共用同一事实，
 * 后续 ui-store 拆分可直接依赖而不必回连 widget-store。
 *
 * 语义要点（迁移时逐条保持）：
 *  - 同一时刻至多一份挂起快照；新快照顶掉旧快照（单槽防抖）。
 *  - timer 到期取走 save 并清 timer；flush 取走后立即落盘。
 *  - 远端包直写内存态时（applyRemoteWidgets 等）只清对应视图的挂起快照，
 *    防止 300ms 后旧快照把远端结果写回。
 */
import type { WidgetGroup } from "../../widget-groups";
import type { WidgetInstance } from "../types";

type PendingLayoutSave = { view: string; instances: WidgetInstance[] } | null;
type PendingGroupsSave = { view: string; groups: WidgetGroup[] } | null;

export const layoutPending: {
  save: PendingLayoutSave;
  timer: number | null;
} = { save: null, timer: null };

export const groupsPending: {
  save: PendingGroupsSave;
  timer: number | null;
} = { save: null, timer: null };
