/** 路径归一（去重与跨窗比较用）：Windows 路径大小写不敏感，尾部分隔符也算同一目标。 */
export function normalizePath(p: string): string {
  return p
    .replace(/[\\/]+$/, "")
    .replace(/\//g, "\\")
    .toLowerCase();
}
