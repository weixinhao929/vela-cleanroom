#!/usr/bin/env node
/**
 * P0-3：快捷键动作注册表跨语言门禁（TS ↔ Rust）。
 *
 * 两边各维护一份 23 个动作的表：
 *   - TS `src/lib/shortcut-catalog.ts`：SHORTCUT_DEFS（一条目一个动作：id +
 *     defaultAccel + label + scope，展示顺序即数组顺序）；其余八张逐键表都由它
 *     派生（见 `src/lib/shortcuts.ts`），因此只解析这一张；
 *   - Rust `src-tauri/src/shortcuts.rs`：ACTIONS（parse_config 的完备集合）+
 *     default_config（有默认键的子集）。
 *
 * 只解析这几块，先剥注释，避免被注释里的示例字符串误伤。断言：
 *   1. ID 集合完全相等；
 *   2. 每个动作的默认组合键完全相等（无默认键也必须一致为空）；
 *   3. 顺序完全相等（设置页展示顺序由 TS 决定，Rust ACTIONS 必须同步）；
 *   4. Rust default_config 的条目顺序与 ACTIONS 的子集顺序一致。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot, mainGate } from "./lib/gate.mjs";
import { block, stripComments } from "./lib/source.mjs";

const quoted = (text) => [...text.matchAll(/"([^"\n]+)"/g)].map((m) => m[1]);

function normalizeAccel(accel) {
  const parts = accel
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return "";
  const modMap = {
    CTRL: "CONTROL",
    CONTROL: "CONTROL",
    ALT: "ALT",
    OPTION: "ALT",
    SHIFT: "SHIFT",
    WIN: "WIN",
    SUPER: "SUPER",
    META: "SUPER"
  };
  const keyRaw = parts[parts.length - 1];
  const keyMatch = /^Key([A-Z])$/.exec(keyRaw) || /^Digit(\d)$/.exec(keyRaw);
  const key = (keyMatch ? keyMatch[1] : keyRaw).toUpperCase();
  const mods = parts
    .slice(0, -1)
    .map((p) => modMap[p.toUpperCase()] ?? p.toUpperCase())
    .sort();
  return [...mods, key].join("+");
}

const inner = (b) => (b ? b.text.slice(1, -1) : null);

export function scan(root) {
  /* 目录是唯一事实源：shortcut-catalog.ts 缺失时回落到 lib/shortcuts.ts
     （旧布局，便于分支/回滚期间仍能跑门禁）。 */
  const catalogPath = join(root, "src", "lib", "shortcut-catalog.ts");
  const tsPath = existsSync(catalogPath) ? catalogPath : join(root, "src", "lib", "shortcuts.ts");
  const ts = stripComments(readFileSync(tsPath, "utf8"), "ts");
  const rust = stripComments(readFileSync(join(root, "src-tauri", "src", "shortcuts.rs"), "utf8"), "rust");

  const tsDefsBlock = inner(block(ts, /export const SHORTCUT_DEFS\s*=/, { lang: "ts", open: "[", close: "]" }));
  if (!tsDefsBlock) throw new Error("shortcut-catalog.ts 中找不到 SHORTCUT_DEFS 数组");
  const tsActions = [];
  const tsDefaults = new Map();
  /* 一条目录项 = 一个 `{ … }` 对象（无嵌套对象），逐条切出来再取字段，
     避免「id 与别的条目的 defaultAccel 错配」。 */
  for (const entry of tsDefsBlock.match(/\{[^{}]*\}/g) ?? []) {
    const id = /id:\s*"([^"\n]+)"/.exec(entry)?.[1];
    if (!id) throw new Error(`SHORTCUT_DEFS 条目缺少 id：${entry.trim().slice(0, 80)}`);
    const accel = /defaultAccel:\s*"([^"\n]*)"|defaultAccel:\s*SHORTCUT_UNBOUND/.exec(entry);
    tsActions.push(id);
    tsDefaults.set(id, accel ? (accel[1] ?? "") : "");
  }

  /* 类型标注是 `[&str; 23]`：锚点必须跨过它到 `=`，否则会截到类型里的 `[`。 */
  const rustActionsBlock = inner(block(rust, /pub const ACTIONS\s*:[^=\n]*=/, { lang: "rust", open: "[", close: "]" }));
  if (!rustActionsBlock) throw new Error("shortcuts.rs 中找不到 ACTIONS 数组");
  const rustActions = quoted(rustActionsBlock);

  const rustDefaultsBlock = inner(block(rust, /pub fn default_config\(\)/, { lang: "rust" }));
  if (!rustDefaultsBlock) throw new Error("shortcuts.rs 中找不到 default_config() 函数体");
  const modifierVars = new Map();
  for (const m of rustDefaultsBlock.matchAll(/let\s+(\w+)\s*=\s*Some\(([^)]*)\)/g)) {
    modifierVars.set(m[1], m[2]);
  }
  const modsOf = (expr) => {
    const resolved = modifierVars.get(expr) ?? expr;
    const mods = [];
    if (/Modifiers::CONTROL/.test(resolved)) mods.push("Ctrl");
    if (/Modifiers::ALT/.test(resolved)) mods.push("Alt");
    if (/Modifiers::SHIFT/.test(resolved)) mods.push("Shift");
    if (/Modifiers::SUPER/.test(resolved)) mods.push("Win");
    return mods;
  };
  const rustDefaults = new Map();
  for (const line of rustDefaultsBlock.split("\n")) {
    const entry = line.match(/\(\s*"([^"\n]+)"\s*,\s*Shortcut::new\((.*?)\)\s*\)/);
    if (!entry) continue;
    const action = entry[1];
    const args = entry[2];
    const [modExpr = ""] = args.split(",");
    const mods = modsOf(modExpr.trim());
    const code = /Code::([A-Za-z0-9]+)/.exec(args)?.[1];
    if (!code) throw new Error(`default_config 条目 ${action} 缺少 Code::* 主键`);
    const key = /^Key([A-Z])$/.exec(code)?.[1] ?? /^Digit(\d)$/.exec(code)?.[1] ?? code;
    rustDefaults.set(action, [...mods, key].join("+"));
  }

  const problems = [];
  const tsSet = new Set(tsActions);
  const rustSet = new Set(rustActions);
  const tsOnly = tsActions.filter((a) => !rustSet.has(a));
  const rustOnly = rustActions.filter((a) => !tsSet.has(a));
  if (tsOnly.length) problems.push(`TS 独有动作: ${tsOnly.join(", ")}`);
  if (rustOnly.length) problems.push(`Rust 独有动作: ${rustOnly.join(", ")}`);
  if (tsActions.length !== tsSet.size) problems.push("TS SHORTCUT_DEFS 存在重复 id");
  if (rustActions.length !== rustSet.size) problems.push("Rust ACTIONS 存在重复项");

  const all = [...new Set([...tsActions, ...rustActions])];
  const keyDiffs = [];
  for (const action of all) {
    const a = normalizeAccel(tsDefaults.get(action) ?? "");
    const b = normalizeAccel(rustDefaults.get(action) ?? "");
    if (a !== b) keyDiffs.push(`${action}: TS=${a || "(无)"} / Rust=${b || "(无)"}`);
  }
  if (keyDiffs.length) problems.push(`默认键漂移:\n  ${keyDiffs.join("\n  ")}`);

  const orderDiffs = [];
  const common = Math.min(tsActions.length, rustActions.length);
  for (let i = 0; i < common; i += 1) {
    if (tsActions[i] !== rustActions[i]) orderDiffs.push(`#${i + 1}: TS=${tsActions[i]} / Rust=${rustActions[i]}`);
  }
  if (orderDiffs.length) problems.push(`顺序漂移:\n  ${orderDiffs.join("\n  ")}`);

  const rustSubsetOrder = rustActions.filter((a) => rustDefaults.has(a));
  const rustDefaultOrder = [...rustDefaults.keys()];
  const defaultOrderDiff = rustSubsetOrder.findIndex((a, i) => a !== rustDefaultOrder[i]);
  if (defaultOrderDiff >= 0) {
    problems.push(
      `Rust default_config 顺序与 ACTIONS 子集不一致: 期望 ${rustSubsetOrder[defaultOrderDiff]}，实际 ${rustDefaultOrder[defaultOrderDiff]}`
    );
  }

  return {
    violations: problems,
    okMessage: `lint:shortcuts: OK（${tsActions.length} 个动作，${tsDefaults.size} 个默认键，顺序一致）`
  };
}

mainGate({ id: "lint:shortcuts", root: repoRoot(import.meta.url), scan }, import.meta.url);
