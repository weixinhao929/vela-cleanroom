/**
 * 基线棘轮协议（唯一实现）：读取 / 初始化 / 收缩更新 / 比较。
 *
 * 此前两处各写一套：`check-transitions.mjs`（文件×类型计数基线）与
 * `check-css-tokens.mjs`（死声明键集合基线），`gate.mjs` 里还有第三份精简版
 * （只认字符串数组）。三条实现的核心口径相同、边界却各漏一点：
 *   - `--init-baseline` 是唯一允许「无中生有」的入口（基线**文件**存在即拒绝，
 *     损坏也算存在，`--force` 不开口子）；
 *   - `--update-baseline` 只写 **current ∩ baseline**（收缩），任何新增一律拒写，
 *     否则「跑一条命令转绿」就能把棘轮掏空（FL-03 的成因）；
 *   - 基线缺失/损坏时 update 必须失败——静默重建等于棘轮失效。
 *
 * 统一表示：`Map<稳定键, 计数>`。集合语义（键在不在）用计数 1 表达；计数语义
 * （文件×类型各多少处）直接用数值，于是「新增」在两个形状下都是
 * `current > baseline`（baseline 缺键按 0 算），一份比较逻辑同时覆盖两种基线。
 * 序列化形状由 codec 决定（`listCodec` = JSON 数组 / `countCodec` = 嵌套对象），
 * 提示文案仍留在各脚本里——本模块只负责判定与读写。
 */
import fs from "node:fs";

/** 棘轮配置/数据错误（调用方决定是 exit 1 还是 exit 2）。 */
export class RatchetError extends Error {}

/** 计数基线的组合键分隔符（`文件\u0000类型`，不会出现在路径或属性名里）。 */
const COUNT_SEP = "\u0000";

/** 计数基线的组合键。 */
export function countKey(file, kind) {
  return `${file}${COUNT_SEP}${kind}`;
}

/** 拆分计数基线的组合键。 */
export function splitCountKey(key) {
  const at = key.indexOf(COUNT_SEP);
  return at < 0 ? [key, ""] : [key.slice(0, at), key.slice(at + 1)];
}

/** 键集合 → 计数 Map（集合语义，值恒为 1）。 */
export function presenceMap(keys) {
  return new Map([...keys].map((k) => [k, 1]));
}

/** 集合基线：JSON 字符串数组，写盘排序去重。 */
export const listCodec = {
  parse(raw) {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new RatchetError("基线不是数组");
    return presenceMap(parsed.filter((k) => typeof k === "string"));
  },
  serialize(map) {
    return JSON.stringify([...map.keys()].sort(), null, 2);
  }
};

/**
 * 计数基线：`{ <键>: { <类型>: 计数 } }`。
 *
 * @param {string[]} kinds 类型字段（按此顺序输出，缺省补 0）
 * @param {{normalizeKey?: (k: string) => string}} [opts] normalizeKey 用于历史
 *   基线里的反斜杠路径（Windows 遍历产物）与 POSIX 键对齐
 */
export function countCodec(kinds, opts = {}) {
  const normalize = opts.normalizeKey ?? ((k) => k);
  return {
    parse(raw) {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new RatchetError("基线不是对象");
      }
      const map = new Map();
      for (const [file, rec] of Object.entries(parsed)) {
        if (!rec || typeof rec !== "object") continue;
        for (const kind of kinds) {
          const n = Number(rec[kind] ?? 0);
          if (Number.isFinite(n) && n > 0) map.set(countKey(normalize(file), kind), n);
        }
      }
      return map;
    },
    serialize(map) {
      const grouped = new Map();
      for (const [key, value] of map) {
        const [file, kind] = splitCountKey(key);
        let rec = grouped.get(file);
        if (!rec) grouped.set(file, (rec = Object.fromEntries(kinds.map((k) => [k, 0]))));
        if (kind in rec) rec[kind] = value;
      }
      const snapshot = Object.fromEntries([...grouped.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
      return JSON.stringify(snapshot, null, 2);
    }
  };
}

/**
 * 读基线。
 *
 * @param {string} file 基线绝对路径
 * @param {{parse: (raw: string) => Map<string, number>}} codec
 * @param {{strict?: boolean}} [opts] strict=true 时损坏抛错（调用方要区分
 *   「没有基线」与「基线坏了」）；默认两者都返回 null
 * @returns {Map<string, number>|null}
 */
export function readBaseline(file, codec, opts = {}) {
  if (!fs.existsSync(file)) return null;
  try {
    return codec.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    if (opts.strict) throw err instanceof RatchetError ? err : new RatchetError(err.message);
    return null;
  }
}

/** 写基线（codec 决定版式，统一以换行收尾）。 */
export function writeBaseline(file, map, codec) {
  fs.writeFileSync(file, `${codec.serialize(map)}\n`);
}

/**
 * 比较当前项与基线。
 *
 * @param {Map<string, number>} current
 * @param {Map<string, number>} baseline
 * @returns {{fresh: {key: string, base: number, current: number}[], stale: string[], kept: Map<string, number>}}
 *   fresh = 超出基线（新增违规）；stale = 基线里已消失的键（可收缩）；
 *   kept = 允许写入的收缩结果（current ∩ baseline，值取 current）
 */
export function diffRatchet(current, baseline) {
  const fresh = [];
  const kept = new Map();
  for (const [key, value] of current) {
    const base = baseline.get(key) ?? 0;
    if (value > base) fresh.push({ key, base, current: value });
    else kept.set(key, value);
  }
  const stale = [...baseline.keys()].filter((k) => !current.has(k));
  return { fresh, stale, kept };
}

/**
 * 初始化基线：只有「文件不存在」才写，写入全部当前项。
 *
 * @returns {{ok: true, count: number}
 *   | {ok: false, reason: "exists", count: number, parsed: boolean}}
 *   count/parsed 描述既有基线（文件损坏/不可解析时 parsed=false、count=0）
 */
export function initRatchet(file, current, codec) {
  const existing = readBaseline(file, codec);
  if (fs.existsSync(file)) {
    return { ok: false, reason: "exists", count: existing?.size ?? 0, parsed: existing !== null };
  }
  writeBaseline(file, current, codec);
  return { ok: true, count: current.size };
}

/**
 * 收缩更新：只写 current ∩ baseline；有新增或基线缺失则**不写**并报告原因。
 *
 * @returns {{ok: true, baseline: Map, kept: Map, dropped: string[], written: number}
 *   | {ok: false, reason: "missing", baseline: null}
 *   | {ok: false, reason: "grow", baseline: Map, fresh: {key,base,current}[]}}
 */
export function updateRatchet(file, current, codec) {
  const baseline = readBaseline(file, codec);
  if (!baseline) return { ok: false, reason: "missing", baseline: null };
  const { fresh, stale, kept } = diffRatchet(current, baseline);
  if (fresh.length > 0) return { ok: false, reason: "grow", baseline, fresh };
  writeBaseline(file, kept, codec);
  return { ok: true, baseline, kept, dropped: stale, written: kept.size };
}
