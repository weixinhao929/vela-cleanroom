/** 字符串 → 32 位无符号哈希（同名恒定）：字母磁贴 / 书签色对分配用。 */
export function hashName(name: string): number {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return h;
}
