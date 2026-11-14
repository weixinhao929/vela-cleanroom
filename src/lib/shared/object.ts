/** 顶层必须是普通对象（不是数组、不是 null）——不可信 JSON 的形状守卫。 */
export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
