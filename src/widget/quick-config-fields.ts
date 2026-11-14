/**
 * quick / 迷你字段的**派生出口**（M4）：手写表已删除，数据全部来自
 * `config-spec.ts` 的同一份字段声明。
 *
 * 保持本文件独立的意义：它是零 zod 依赖的路径。主 chunk 的 DockTile 只需要
 * 「该类型有没有迷你配置项」这一判定，不应为了它静态连带构建 34 份 zod
 * schema；config-spec 是纯数据声明，正好满足这一点。
 */

export type { QuickFieldDef } from "./config-spec";
export { MINI_HONORED_FIELDS, MINI_READ_FIELDS, QUICK_CONFIG_FIELDS, SHELF_MINI_FIELDS } from "./config-spec";

import { MINI_HONORED_FIELDS, QUICK_CONFIG_FIELDS, type QuickFieldDef } from "./config-spec";

/**
 * 某类型的磁贴私有配置字段（只含迷你形态真正生效的项）。
 *
 * @param type - 小组件类型 id。
 * @returns 字段定义数组；未登记/无快捷字段的类型返回空数组（= 无配置项）。
 */
export function miniConfigFields(type: string): QuickFieldDef[] {
  const keys = MINI_HONORED_FIELDS[type];
  if (!keys) return [];
  return (QUICK_CONFIG_FIELDS[type] ?? []).filter((f) => keys.includes(f.key));
}
