import { getWidgetMeta } from "./registry";

/** 命名只需要这三个字段：实例身份、类型（同类型才编号）、自定义标签。 */
type NamedInstance = { id: string; type: string; label?: string };

/**
 * 同类型实例的创建序号（key = 实例 id）。
 *
 * 单次扫表算出「总数 + 本实例在同类型里的序号」：`widgetAutoName` 每调一次
 * 都重新扫一遍全表是 O(实例)，批量取名时会被放大成 O(成员×实例)——侧栏成员
 * 列表、组标签这类成批场景先算一次这张表。
 */
function typeSeqOf(instances: readonly NamedInstance[]): Map<string, { index: number; total: number }> {
  const totals = new Map<string, number>();
  for (const i of instances) totals.set(i.type, (totals.get(i.type) ?? 0) + 1);
  const seen = new Map<string, number>();
  const out = new Map<string, { index: number; total: number }>();
  for (const i of instances) {
    const n = seen.get(i.type) ?? 0;
    seen.set(i.type, n + 1);
    out.set(i.id, { index: n, total: totals.get(i.type) ?? 1 });
  }
  return out;
}

/**
 * 自动名（忽略 label）：类型译名 + 同类型 ≥2 个实例时追加创建序号
 * （时钟、时钟2…）。重命名弹窗的 placeholder 用它——widgetDisplayName 会
 * 优先返回 label，已命名的成员 placeholder 会与预填值相同，用户看不到
 * 「留空会恢复成什么」（S1）。
 */
export function widgetAutoName(
  type: string,
  id: string,
  instances: readonly NamedInstance[],
  tr: (s: string) => string
): string {
  const meta = getWidgetMeta(type);
  const base = meta ? tr(String(meta.name)) : type;
  const seq = typeSeqOf(instances).get(id);
  return seq && seq.total > 1 ? `${base}${seq.index + 1}` : base;
}

/**
 * 实例显示名：重命名标签（instance.label）优先——卡片标题 / 组标签 / 花瓣 /
 * 配置面板 / 设置页全走这一份，改名一处、处处同步；未设置时回落自动名
 * （widgetAutoName）。
 */
export function widgetDisplayName(
  type: string,
  id: string,
  instances: readonly NamedInstance[],
  tr: (s: string) => string
): string {
  const named = instances.find((i) => i.id === id)?.label;
  if (typeof named === "string" && named.trim()) return named;
  return widgetAutoName(type, id, instances, tr);
}

/**
 * 批量版显示名：一次建表算出整批 id 的名字，语义与逐条调 `widgetDisplayName`
 * 完全一致（label 优先，否则回落自动名）。
 *
 * 侧栏成员列表 / 图标轨用它——那里每个成员原本各扫一遍 `instances`（找自己
 * 的 label、数同类型实例），成员与实例都多时是 O(成员×实例)；拖动排序期间
 * 父级会反复重算这份表。
 *
 * @param ids - 需要取名的实例 id（顺序无关；不存在的 id 直接跳过）。
 * @returns id → 显示名。缺失实例不出现在结果里（调用方回落到 id）。
 */
export function widgetDisplayNameMap(
  ids: readonly string[],
  instances: readonly NamedInstance[],
  tr: (s: string) => string
): Map<string, string> {
  const byId = new Map(instances.map((i) => [i.id, i] as const));
  const seq = typeSeqOf(instances);
  const out = new Map<string, string>();
  for (const id of ids) {
    const inst = byId.get(id);
    if (!inst) continue;
    const named = inst.label;
    if (typeof named === "string" && named.trim()) {
      out.set(id, named);
      continue;
    }
    const meta = getWidgetMeta(inst.type);
    const base = meta ? tr(String(meta.name)) : inst.type;
    const s = seq.get(id);
    out.set(id, s && s.total > 1 ? `${base}${s.index + 1}` : base);
  }
  return out;
}
