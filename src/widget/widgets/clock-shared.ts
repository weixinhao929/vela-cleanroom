/**
 * 时钟格式化与时区校验的单一实现（§1.5）：完整卡片（ClockWidget）与迷你磁贴
 * （ClockMini）此前各写一份 `Intl.DateTimeFormat` 缓存与时区预检，细节已分叉
 * （卡片缓存上限 64 条整体清空、迷你卡无上限；卡片返回布尔、迷你卡返回规范化
 * 时区串）。
 *
 * 统一为：缓存有上限 + 命中即返回；时区预检返回规范化后的 IANA 串（非法 /
 * "auto" / 空 → undefined，由 Intl 回落本地时区）。
 */
const tzCache = new Map<string, string | undefined>();
const tzCacheLimit = 64;

/** 时区标识符预检：非法 / "auto" / 空 → undefined（调用方交给 Intl 回落本地）。 */
export function safeTimeZone(tz: string | undefined): string | undefined {
  if (!tz || tz === "auto") return undefined;
  if (tzCache.has(tz)) return tzCache.get(tz);
  let ok: string | undefined;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    ok = tz;
  } catch {
    ok = undefined;
  }
  /* P-perf：长会话里配置组合有限，正常用不满；满则整体重建（与卡片原策略一致）。 */
  if (tzCache.size >= tzCacheLimit) tzCache.clear();
  tzCache.set(tz, ok);
  return ok;
}

/** 时区是否合法（布尔入口，供世界时钟城市列表过滤）。 */
export function isValidTimeZone(tz: string): boolean {
  return safeTimeZone(tz) !== undefined;
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
const fmtCacheLimit = 64;

/**
 * 按 (locale | tz | options) 记忆化 `Intl.DateTimeFormat`。
 *
 * `toLocaleTimeString/Date` 每次调用都会按 options 重新构造 formatter，时钟每
 * 秒重渲 × 多时区行 × 世界时钟城市数会放大这一开销。
 */
export function getTimeFormatter(locale: string, opts: Intl.DateTimeFormatOptions, tz?: string): Intl.DateTimeFormat {
  const key = `${locale}|${tz ?? ""}|${JSON.stringify(opts)}`;
  const hit = fmtCache.get(key);
  if (hit) return hit;
  const f = new Intl.DateTimeFormat(locale, { ...opts, timeZone: tz });
  if (fmtCache.size >= fmtCacheLimit) fmtCache.clear();
  fmtCache.set(key, f);
  return f;
}
