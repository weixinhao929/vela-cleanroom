/**
 * widget-store 持久化键层（R1 拆分第 2 步，零行为变化）。
 *
 * 所有键构建函数一律**显式收 screen 参数**、纯字符串拼接、无模块态：
 * 与 currentScreen 的绑定发生在 widget-store.ts 的薄包装里，且在**调用时**
 * 取值（不是模块加载时）——分区 retarget 才能即刻对全部键生效，这是
 * widget-store.ts 顶部 `currentScreen` 注释里立下的不变量，别破坏。
 *
 * 导入/导出路径用 *For 变体直取任意分区（绕过 currentScreen）。
 */

import {
  SETTINGS_SCREEN_KEY,
  screenDockKey,
  screenGroupsKey,
  screenLayoutKey,
  screenShelfKeyPrefix,
  screenTemplatesKey,
  screenTrashKey,
  screenViewKey,
  screenViewsKey
} from "../../../lib/storage-keys";

/** 设置窗口最近一次管理的屏幕分区（跨重启恢复；桌面层窗口不读写）。 */
export { SETTINGS_SCREEN_KEY };

/** 当前视图键（哪个视图是活动视图）。 */
export function viewKeyFor(screen: string): string {
  return screenViewKey(screen);
}

/** 视图列表键。 */
export function viewsKeyFor(screen: string): string {
  return screenViewsKey(screen);
}

/** 回收站键。 */
export function trashKeyFor(screen: string): string {
  return screenTrashKey(screen);
}

/** 命名布局模板键。 */
export function templatesKeyFor(screen: string): string {
  return screenTemplatesKey(screen);
}

/**
 * FS-03（全局审查修复）：视图 id 与元数据键**共用同一命名空间**——
 * `layoutKeyFor(screen, "views") === viewsKeyFor(screen)`、
 * `view`/`trash`/`templates` 同理（布局键是 `...widgets.<viewId>.v1`，元数据键
 * 只是 `<viewId>` 恰好取到同名字）。导入 / 远端包一旦把 activeView 或视图表
 * 条目写成这些名字，实例数组就会被写进元数据键（反过来读视图表只得到实例、
 * 重启后视图表整空、侧栏无高亮）。这里给出保留字集合，所有「外部来源的视图
 * id」入口（导入、远端包、isViewDefLike、activeView 赋值）统一拒绝/回退。
 *
 * 注：`SHELF_GLOBAL_VIEW`（`__global__`）只是侧栏键内的保留视图名，用户视图
 * id 是 uuid，不会撞上，故不并入本集合。
 */
export const RESERVED_VIEW_IDS: ReadonlySet<string> = new Set(["view", "views", "trash", "templates"]);

/** 是否为与元数据键同名的保留视图 id（见 RESERVED_VIEW_IDS）。 */
export function isReservedViewId(id: unknown): boolean {
  return typeof id === "string" && RESERVED_VIEW_IDS.has(id);
}

/** DOCK 配置键（按屏分区，风格对齐 `focus-desk.screen.<N>.bar-pos.v1`）。 */
export function dockKeyFor(screen: string): string {
  return screenDockKey(screen);
}

/** 每个视图一条独立布局键（按屏分区）。 */
export function layoutKeyFor(screen: string, view: string): string {
  return screenLayoutKey(screen, view);
}

/**/
export function groupsKeyFor(screen: string, view: string): string {
  return screenGroupsKey(screen, view);
}

/**
 * 组件侧栏配置键（含成员表）：按 (屏, 视图) 分区，与布局键同构。
 * 侧栏成员本来就是该视图的实例（同一 instanceId 空间），所以必须按视图隔离
 * ——只按屏存会让切视图后的成员 id 全部悬空。
 *
 * 例外：`scope = "global"` 时用 `SHELF_GLOBAL_VIEW` 这个保留视图名存整屏一份
 * 配置（成员自带 `view` 字段）。它仍走同一前缀，存在性镜像（shelf-presence）
 * 扫前缀时天然覆盖。
 */
export const SHELF_GLOBAL_VIEW = "__global__";

export function shelfKeyPrefixFor(screen: string): string {
  return screenShelfKeyPrefix(screen);
}

export function shelfKeyFor(screen: string, view: string): string {
  return `${shelfKeyPrefixFor(screen)}${view}.v1`;
}

/** 全局环绕的配置键（同一前缀下的保留视图名；与视图 id 不会撞车）。 */
export function shelfGlobalKeyFor(screen: string): string {
  return shelfKeyFor(screen, SHELF_GLOBAL_VIEW);
}

/* ---- SQLite 镜像键（同样按屏分区：每台显示器的小组件窗口各持一份持久副本） ---- */

export function dbDockKeyFor(screen: string): string {
  return `widget:dock:${screen}`;
}

export function dbViewsKeyFor(screen: string): string {
  return `widget:views:${screen}`;
}

export function dbTrashKeyFor(screen: string): string {
  return `widget:trash:${screen}`;
}

export function dbGroupsKeyFor(screen: string, view: string): string {
  return `widget:groups:${screen}:${view}`;
}

export function dbLayoutKeyFor(screen: string, view: string): string {
  return `widget:layout:${screen}:${view}`;
}
