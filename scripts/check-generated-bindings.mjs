#!/usr/bin/env node
/**
 * ts-rs 生成绑定的消费门禁（§3.5 / §6.4 收尾）。
 *
 * `src/types/bindings/*.ts` 由 Rust 的 `#[derive(TS)]` + `#[ts(export)]` 生成，
 * 是「Rust 类型 → TS 契约」的单源。前端若为同一形状再手写一份内联类型，字段
 * 改名时不会编译报错（§3.5 的 8 个零导入）。本门禁按「是否有 import 或
 * 动态 import() 引用」检查每个生成文件：
 *
 *  1. 零导入且不在 ALLOWLIST → 红：要么前端消费生成类型，要么从 Rust 去掉
 *     `#[derive(TS)]` / `#[ts(export)]` 后跑 `npm run gen:types` 让文件消失；
 *  2. ALLOWLIST 条目必须写理由（空理由 = 违规，防「先加名字再说」）；
 *  3. allowlist 条目重新有消费方时给 advisory，提示从清单删掉（不阻塞）。
 *
 * 注释里的名字不算引用（先剥注释再匹配）；`import()` 内联类型算引用（
 * `UpdateInfo` 就是这种用法，§3.5 复核注）。
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot, mainGate } from "./lib/gate.mjs";
import { rel, stripComments, walk } from "./lib/source.mjs";

/**
 * 暂不消费的生成类型（键 = 文件名去扩展名）。每条必须写理由；消费方出现后
 * 从这里删除（门禁会给 advisory 提醒）。
 */
const ALLOWLIST = {
  ImportResult:
    "Rust 导入命令（import_settings 等）的返回载荷 { tasks, deadlines }；前端仅按成功/失败处理、不读字段。待前端消费计数或去掉 Rust derive 后删除本条目",
  MediaBehavior:
    "get_media_behavior 的返回载荷；设置页自己的 MediaBehaviorSettings 形状不同、未接入生成类型。待统一或去掉 Rust derive 后删除本条目",
  TaskbarPartialAppearance:
    "任务栏命令的 overrides 参数类型，只被 Rust 内部与单测使用；前端用 TaskbarOverride 等其它类型表达。待确认无外部消费后去掉 Rust derive"
};

const BINDINGS_DIR = "src/types/bindings";
const BINDINGS_RE =
  /(?:from\s*["'][^"']*\/bindings\/([A-Za-z0-9_]+)["']|import\(\s*["'][^"']*\/bindings\/([A-Za-z0-9_]+)["']\s*\))/g;
/** 生成文件之间的相对引用（ts-rs 输出 `from "./TaskbarPhase"`）。 */
const SIBLING_RE = /from\s*["']\.\/([A-Za-z0-9_]+)["']/g;

/** 从一段源码里取引用的绑定名（注释先被剥掉）。 */
export function referencedBindings(src) {
  const code = stripComments(src, "ts");
  const names = new Set();
  for (const m of code.matchAll(BINDINGS_RE)) {
    names.add(m[1] ?? m[2]);
  }
  return names;
}

function bindingFiles(root) {
  return readdirSync(join(root, BINDINGS_DIR))
    .filter((f) => f.endsWith(".ts"))
    .map((f) => f.slice(0, -3))
    .sort();
}

function referencedFromSources(root) {
  const refs = new Map();
  const add = (name) => refs.set(name, (refs.get(name) ?? 0) + 1);
  for (const file of walk(join(root, "src"), { ext: [".ts", ".tsx"] })) {
    const src = readFileSync(file, "utf8");
    for (const name of referencedBindings(src)) add(name);
    /* 生成文件之间的 `from "./X"` 也算消费：X 是某个被应用消费的契约的一部分
       （如 TaskbarStatus → TaskbarPhase），不能因「没有应用代码直接 import」
       就要求删 derive。 */
    if (rel(root, file).startsWith(`${BINDINGS_DIR}/`)) {
      for (const m of stripComments(src, "ts").matchAll(SIBLING_RE)) add(m[1]);
    }
  }
  return refs;
}

export function scan(root) {
  const names = bindingFiles(root);
  const refs = referencedFromSources(root);
  const violations = [];
  const advisories = [];

  for (const name of names) {
    if (refs.has(name)) continue;
    const reason = ALLOWLIST[name];
    if (reason === undefined) {
      violations.push(
        `${BINDINGS_DIR}/${name}.ts 零导入：请让前端改用生成类型，或从 Rust 去掉 #[derive(TS)]/#[ts(export)] 后跑 npm run gen:types；确无消费者则在 check-generated-bindings.mjs 的 ALLOWLIST 登记理由`
      );
    } else if (!reason.trim()) {
      violations.push(`${BINDINGS_DIR}/${name}.ts 的 ALLOWLIST 条目缺理由（每条豁免必须写明原因）`);
    }
  }

  for (const [name, reason] of Object.entries(ALLOWLIST)) {
    if (!names.includes(name)) {
      violations.push(`ALLOWLIST 的 ${name} 已不在 ${BINDINGS_DIR}（生成类型已删？）——请清理该条目`);
    } else if (refs.has(name)) {
      advisories.push(`${name} 已被前端消费（${refs.get(name)} 处）——可从 ALLOWLIST 删除（理由曾记为：${reason}）`);
    }
  }

  const allowed = Object.keys(ALLOWLIST).filter((n) => names.includes(n) && !refs.has(n));
  return {
    violations,
    advisories,
    okMessage: `lint:bindings: OK（生成类型 ${names.length} 个：${names.length - allowed.length} 个有消费 / ${allowed.length} 个 allowlist）`
  };
}

/** 自测：import 声明、动态 import()、注释与字符串内名字的判定。 */
export function selfTest() {
  const problems = [];
  const cases = [
    ['import type { X } from "../types/bindings/PathKind";', "PathKind", true],
    ['const r = await invoke<X>("x") as import("../types/bindings/UpdateInfo").UpdateInfo;', "UpdateInfo", true],
    ['export type { Y } from "../../types/bindings/CloseAllSummary";', "CloseAllSummary", true],
    ['// import type { Z } from "../types/bindings/ImportResult";', "ImportResult", false],
    ['/* import("../types/bindings/MediaBehavior") */', "MediaBehavior", false],
    ['import type { W } from "../types/bindings/MediaSessionInfo";', "PathKind", false]
  ];
  for (const [src, name, expected] of cases) {
    if (referencedBindings(src).has(name) !== expected) {
      problems.push(`引用判定不符预期：${JSON.stringify(src)} 应${expected ? "" : "不"}命中 ${name}`);
    }
  }
  return problems;
}

mainGate({ id: "lint:bindings", root: repoRoot(import.meta.url), scan, selfTest }, import.meta.url);
