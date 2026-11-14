import { canonicalJson } from "../canonical-json";
import type { PrefsPatch } from "./types";
import { isPlainObject } from "../shared/object";

/**
 * 原子叶子：这些映射表整体作为一个叶子提交（数组 / 标量本来就整体替换）。
 *
 * 与旧跨窗合并的 ATOMIC_LEAF_PATHS 同口径：`fxToggles = {}` 表示「全部开启」，
 * 若摊平成逐键叶子，「删掉键」这个动作不可表达；monitorOverrides 的删槽位
 * 同理。补丁在叶子级发送时整表替换即可。
 */
const ATOMIC_PREF_PATHS: ReadonlySet<string> = new Set([
  "extra.fxToggles",
  "notifications.sources",
  "general.taskbar.monitorOverrides"
]);

export function isEmptyPrefsPatch(patch: PrefsPatch): boolean {
  return patch.set.length === 0 && patch.delete.length === 0;
}

function diffInto(before: unknown, after: unknown, path: string[], out: PrefsPatch): void {
  const atomic = ATOMIC_PREF_PATHS.has(path.join("."));
  if (!atomic && isPlainObject(before) && isPlainObject(after)) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    for (const key of keys) diffInto(before[key], after[key], [...path, key], out);
    return;
  }
  if (canonicalJson(before) === canonicalJson(after)) return;
  if (after === undefined) out.delete.push(path);
  else out.set.push({ path, value: after });
}

/**
 * 计算 from → to 的叶子补丁。只发送变化叶子：并发窗口各改不同字段时，
 * 后端按到达顺序逐叶应用，不会互相整包覆盖。
 */
export function diffPrefs(from: unknown, to: unknown): PrefsPatch {
  const out: PrefsPatch = { set: [], delete: [] };
  diffInto(from, to, [], out);
  return out;
}

function assertPath(path: string[]): void {
  if (path.length === 0 || path.some((seg) => seg === "")) {
    throw new Error(`invalid prefs path: ${JSON.stringify(path)}`);
  }
}

/** dev 端口用：在 JSON 形态的对象上应用补丁（语义与 Rust 实现一致）。 */
export function applyPrefsPatch(base: unknown, patch: PrefsPatch): Record<string, unknown> {
  const root = isPlainObject(base) ? (JSON.parse(JSON.stringify(base)) as Record<string, unknown>) : {};
  for (const op of patch.set) {
    assertPath(op.path);
    let cursor: Record<string, unknown> = root;
    for (const seg of op.path.slice(0, -1)) {
      const next = cursor[seg];
      if (!isPlainObject(next)) cursor[seg] = {};
      cursor = cursor[seg] as Record<string, unknown>;
    }
    cursor[op.path[op.path.length - 1]] = op.value;
  }
  for (const path of patch.delete) {
    assertPath(path);
    let cursor: Record<string, unknown> = root;
    for (const seg of path.slice(0, -1)) {
      const next = cursor[seg];
      if (!isPlainObject(next)) {
        cursor = {};
        break;
      }
      cursor = next;
    }
    delete cursor[path[path.length - 1]];
  }
  return root;
}
