/**
 * 规范化 JSON（键序无关的序列化）：对象键按字典序递归输出，数组保序。
 *
 * 为什么需要：同一份状态在两个窗口/两条时间线上可能持有**不同的键序**
 * （本地 sanitize 的字面量序 / 载荷线序 / 持久化序）。按原始
 * `JSON.stringify` 比较会永远「不相等」——每次交换都被当成变更、每次采纳
 * 又被上游重排，形成永不收敛的回播乒乓（设置快速切换后的无限翻转风暴就是
 * 这个根因）。凡是「两份值是不是同一份」的判定，口径都必须先与键序解耦。
 *
 * 单点定义（此前三处各写一份，语义并不一致）：
 *  - 跨窗同步的去重键 / 行基线 / 叶子基线 —— `lib/cross-window`；
 *  - 镜像基线（「用户动过吗」的比对串）—— `lib/mirror-baseline`；
 *  - 摄取落盘的「已一致、无需写」判定 —— `features/ingest/ingest-writer`。
 * mirror-baseline 那份旧实现只排了顶层键（`JSON.stringify(v, keys.sort())`：
 * replacer 数组对嵌套对象既**不排序**、又会把不在清单里的深层键整键丢掉），
 * 行形态一旦有嵌套字段就判不出相等。
 *
 * 语义（与 JSON 自身的序列化规则对齐）：
 *  - 对象：键按字典序输出，值递归规范化；
 *  - 数组：**保序**（顺序即语义：标签序、提醒档位序都是用户看得见的东西）；
 *  - `undefined`：按 JSON 规则丢弃——对象里的键整个消失，数组元素变 `null`，
 *    整个值就是 `undefined` 时 {@link canonicalJson} 落空串（见其注释）；
 *  - 原始值与 `null` 原样返回。
 *
 * 只用于 JSON 形态的数据（纯对象 / 数组 / 原始值）。`Date` 之类对象按「自有
 * 可枚举键」处理（`Date` 无自有键 → `{}`），需要比较时刻时由调用方先转 ISO 串。
 */

/**
 * 规范化一个 JSON 形态的值（深拷贝 + 对象键排序；数组保序）。
 *
 * @param v - 待规范化的值（对象 / 数组 / 原始值）。
 * @returns 键序规范化后的新值；原始值原样返回。
 */
export function canonicalize(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonicalize);
  if (v && typeof v === "object") {
    const src = v as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(src).sort()) out[key] = canonicalize(src[key]);
    return out;
  }
  return v;
}

/**
 * 规范化 JSON 串（{@link canonicalize} + `JSON.stringify`）。
 *
 * `?? ""`：`JSON.stringify(undefined)` 返回的是 `undefined`（不是字符串），
 * 而调用方都是「两个叶子串比相等」——统一落空串后，两个缺省叶子相等。
 *
 * @param v - 待序列化的值。
 * @returns 键序无关的 JSON 串；值为 `undefined` 时为空串。
 */
export function canonicalJson(v: unknown): string {
  return JSON.stringify(canonicalize(v)) ?? "";
}
