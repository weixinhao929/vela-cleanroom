/**
 * 灵动岛展开面的归属与清理。
 *
 * `startsWith("dock:")` 的清理此前写了 4 份，条件各不同：关岛时 collapse +
 * forget 全部、卸载时同款、中键只 collapse、磁贴表变化时 forget 过期项但保留
 * 全岛面板。归属规则（哪些 id 属于岛、哪些该保留）散在四个组件里，新增一种
 * 岛的展开面就要四处补判断。
 *
 * 这里只认「id 前缀 + 全岛面板例外」两条规则，其余组件描述「什么时候清」。
 */
import { DOCK_EXPAND_PREFIX, DOCK_PANEL_EXPAND_ID } from "./dock-logic";
import { useWidgetExpand } from "../expand-store";

/** 该展开 id 是否属于灵动岛。 */
export function isDockFaceId(id: string | null | undefined): id is string {
  return !!id && id.startsWith(DOCK_EXPAND_PREFIX);
}

/** 收起当前展开面（若属于岛）；返回是否真的收起。 */
export function collapseDockFace(): boolean {
  const ex = useWidgetExpand.getState();
  if (!isDockFaceId(ex.expandedId)) return false;
  ex.collapse();
  return true;
}

/**
 * 清理岛内残留的展开挂载。
 *
 * @param opts.except 仍需保留的 id（例如磁贴表里仍存在的磁贴）。
 * @param opts.keepPanel 是否保留全岛面板（磁贴表变化时面板不属于磁贴集合，
 *        不能被当作过期项清掉；关岛 / 卸载时必须一起清）。
 */
export function forgetDockFaces(opts: { except?: ReadonlySet<string>; keepPanel?: boolean } = {}): void {
  const ex = useWidgetExpand.getState();
  for (const id of ex.mountedIds) {
    if (!isDockFaceId(id)) continue;
    if (opts.keepPanel && id === DOCK_PANEL_EXPAND_ID) continue;
    if (opts.except?.has(id)) continue;
    ex.forget(id);
  }
}

/** 关岛 / 卸载：收起当前面并清掉全部岛内挂载。 */
export function releaseDockFaces(): void {
  collapseDockFace();
  forgetDockFaces();
}
