/**
 * 字体可用性探测（2026-10-19）。
 *
 * 场景：样式页的字体下拉提供「苹方 / 思源黑体 / Outfit / JetBrains Mono」等
 * 跨平台字体栈，Windows 上多数场景并未安装这些字体——选中后静默回落到系统
 * 字体，用户看到的是「改了没反应」。
 *
 * 为什么不用 `document.fonts.check()`：它只检查**已注册的 WebFont**，对系统
 * 字体在没有 @font-face 时恒返回 true，无法区分装没装。
 *
 * 采用 canvas 宽度比对（经典做法）：同一串混合宽度文本在「目标字体, monospace」
 * 与「monospace」下测量，宽度一致说明目标字体未命中（完全走了 fallback）。
 * 误判风险：某字体恰好与基准宽度逐字符相同——用足够长且宽窄混合的探针降低概率，
 * 且判定只用于**提示**，不改变用户已保存的值。
 */

/** 探针：宽窄字符 + 中文混排，几乎不可能与任意 fallback 完全等宽。 */
const PROBE_TEXT = "mmmmmmmmmmwwwwwwwwwwiiiiiiiiii中文字体测试AVAWA";

/** 单元素缓存：字体可用性在一个会话内不会变（安装字体会重启应用）。 */
const cache = new Map<string, boolean>();

/**
 * 判定某个字体族是否可用（本机已安装）。
 *
 * @param family - 单个字体族名（如 `"PingFang SC"`），**不要**传完整 font-family 栈。
 * @returns true = 可用；false = 未安装（会回落到系统字体）。
 *          无 canvas（SSR / jsdom）/ 测量异常时返回 true——宁可漏标，不可误标。
 */
export function isFontAvailable(family: string): boolean {
  const cached = cache.get(family);
  if (cached !== undefined) return cached;

  let available = true;
  // P1-8：先判环境再碰 canvas。jsdom（未装 canvas 包）下
  // `getContext("2d")` 会**打日志并返回 null**，此前靠 try/catch 兜住，
  // 但每次调用都会往测试输出里刷 `HTMLCanvasElement.getContext not
  // implemented`（一个用例里几次就淹没真实告警）。显式挡掉更干净。
  if (typeof document === "undefined" || typeof document.createElement !== "function") {
    cache.set(family, true);
    return true;
  }
  try {
    const canvas = document.createElement("canvas");
    // jsdom 的 canvas 元素存在但 getContext 直接返回 null（或抛错），
    // 显式判空后按「判定不了 → 当作可用」处理。
    const ctx = typeof canvas.getContext === "function" ? canvas.getContext("2d") : null;
    if (!ctx || typeof ctx.measureText !== "function") {
      cache.set(family, true);
      return true;
    }

    const size = "32px";
    ctx.font = `${size} monospace`;
    const base = ctx.measureText(PROBE_TEXT).width;
    ctx.font = `${size} "${family}", monospace`;
    const probe = ctx.measureText(PROBE_TEXT).width;
    // 宽度一致（±0.5px）说明 `family` 没有命中，全部回落到 monospace。
    available = Math.abs(probe - base) > 0.5;
  } catch {
    available = true;
  }

  cache.set(family, available);
  return available;
}

/** 测试/热重载用：清空缓存（生产路径不需要调用）。 */
export function resetFontAvailabilityCache(): void {
  cache.clear();
}
