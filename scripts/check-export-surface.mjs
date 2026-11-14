#!/usr/bin/env node
/**
 * 导出面门禁（R2-3，2026-11-07 架构审查 #2）：一个模块对外承诺的，必须真的
 * 有人在用。
 *
 * 缺陷形态：接口与实现一样宽。全仓 2,823 个导出名里有 471 个没有任何跨文件
 * 消费者、另有 300 个只有自己的测试在引用——读者判断「这个模块承诺什么」时，
 * 看到的是实现细节的目录，而不是契约。这类腐化零成本发生：写代码时把 helper
 * 顺手 `export` 出去，删调用点时忘了收回，没有任何门禁看得见。
 *
 * 现有工具对这件事结构性失明：`scripts/archive/scan-unused.mjs` 测的是
 * 「import 了但没用」（`no-unused-vars` 的另一侧），对「导出了但没人 import」
 * 完全不报。
 *
 * 口径：
 *  1. 扫描 `src/**` 的非测试源码，收集每个 `export` 声明的名字；
 *  2. 「消费者」= **其他生产文件**里出现过该标识符。测试文件单独统计——
 *     只有测试在用的导出同样计入基线（测自己的私有 helper 不构成对外契约）；
 *  3. `export default` 不计（`React.lazy(() => import(...))` 靠它）；
 *  4. 出现 `export *` 直接失败：本门禁的「零提及 = 零消费者」前提依赖
 *     「没有桶文件转手」，一旦有 `export *` 就变成假阴性。全仓当前 0 条。
 *
 * 棘轮：基线 = 当前所有零消费者导出的冻结清单，只许变小。新写一个没人用的
 * 导出会立刻红——要么去掉 `export`，要么真的接线。清理掉一条，基线自动提示
 * 可删该条（stale 键），手工收缩即可。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mainGate, repoRoot } from "./lib/gate.mjs";
import { rel, stripComments, walk } from "./lib/source.mjs";

/** `export <decl> NAME` 形式的导出。 */
const EXPORT_DECL =
  /^[ \t]*export[ \t]+(?:declare[ \t]+)?(?:abstract[ \t]+)?(const|let|var|function|class|type|interface|enum)[ \t]+([A-Za-z_$][\w$]*)/gm;

/** `export function*` 与 `export async function` 也要认（前者星号在名字后，后者靠上面的 `function` 分支）。 */
const EXPORT_ASYNC = /^[ \t]*export[ \t]+(?:declare[ \t]+)?async[ \t]+function[ \t]+([A-Za-z_$][\w$]*)/gm;

/** `export { A, B as C, type D }` 形式的导出（唯一需要解析成员列表的地方）。 */
const EXPORT_LIST = /^[ \t]*export[ \t]+(?:type[ \t]+)?\{([^}]*)\}/gm;

/** 桶文件转手：会让「零提及 = 零消费者」失真。 */
const EXPORT_STAR = /^[ \t]*export[ \t]+\*(?:[ \t]+as[ \t]+[\w$]+)?[ \t]+from/gm;

const IDENT = /[A-Za-z_$][\w$]*/g;

/** 收集一个文件的导出名（已去注释；返回 `{name, line}`）。 */
export function exportsOf(source) {
  const code = stripComments(source, "ts");
  const out = [];
  const push = (name, index) => {
    if (name) out.push({ name, line: code.slice(0, index).split("\n").length });
  };
  for (const m of code.matchAll(EXPORT_DECL)) push(m[2], m.index ?? 0);
  for (const m of code.matchAll(EXPORT_ASYNC)) push(m[1], m.index ?? 0);
  for (const m of code.matchAll(EXPORT_LIST)) {
    const body = m[1];
    const start = (m.index ?? 0) + m[0].indexOf("{") + 1;
    for (const part of body.split(",")) {
      const raw = part.trim();
      if (!raw) continue;
      // `type A` / `A as B` / `A`
      const alias = raw.match(/\bas[ \t]+([A-Za-z_$][\w$]*)/);
      const bare = raw
        .replace(/^type[ \t]+/, "")
        .split(/\s+as\s+/)[0]
        .trim();
      const name = alias ? alias[1] : bare;
      if (name && /^[A-Za-z_$][\w$]*$/.test(name)) push(name, start + body.indexOf(part));
    }
  }
  return out;
}

/** 一个文件里出现过的全部标识符。 */
function identsOf(source) {
  return new Set(stripComments(source, "ts").match(IDENT) ?? []);
}

/**
 * 扫描全库，返回零生产消费者的导出（稳定 key = `文件::名字`）。
 *
 * @param root - 仓库根。
 */
export function scan(root) {
  const SRC = join(root, "src");
  const prod = new Map(); // relPath -> {exports, idents}
  const test = new Map();
  const stars = [];

  for (const file of walk(SRC, { ext: [".ts", ".tsx"] })) {
    const relPath = rel(root, file);
    if (relPath.endsWith(".d.ts")) continue;
    const source = readFileSync(file, "utf8");
    const isTest = /\.(test|spec|covered)\.(ts|tsx)$/.test(relPath);
    if (!isTest) {
      for (const m of stripComments(source, "ts").matchAll(EXPORT_STAR)) {
        stars.push({
          file: relPath,
          line: stripComments(source, "ts")
            .slice(0, m.index ?? 0)
            .split("\n").length
        });
      }
    }
    (isTest ? test : prod).set(relPath, { exports: exportsOf(source), idents: identsOf(source) });
  }

  /* name → 有该标识符的生产文件集合（含定义文件自身）。一次建索引，
     避免 O(导出数 × 全库) 的重复扫描。 */
  const owners = new Map();
  for (const [relPath, { idents }] of prod) {
    for (const id of idents) {
      const set = owners.get(id);
      if (set) set.add(relPath);
      else owners.set(id, new Set([relPath]));
    }
  }
  const testOwners = new Map();
  for (const [relPath, { idents }] of test) {
    for (const id of idents) {
      const set = testOwners.get(id);
      if (set) set.add(relPath);
      else testOwners.set(id, new Set([relPath]));
    }
  }

  const orphans = [];
  let total = 0;
  const seen = new Set();
  for (const [relPath, { exports }] of prod) {
    for (const { name, line } of exports) {
      /* 同一名字可能既在 `export const` 又在 `export { }` 里出现一次；
         对外只是一个名字，计数与基线 key 都按名字去重。 */
      const key = `${relPath}::${name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      total += 1;
      const consumers = owners.get(name);
      const hasProd = consumers && [...consumers].some((f) => f !== relPath);
      if (hasProd) continue;
      const onlyTest = (testOwners.get(name)?.size ?? 0) > 0;
      orphans.push({
        key: `${relPath}::${name}`,
        message: `${relPath}:${line}  ${name} —— 零生产消费者（${onlyTest ? "只有测试引用" : "全库零提及"}）`,
        onlyTest
      });
    }
  }

  const violations = stars.map((s) => ({
    file: s.file,
    line: s.line,
    message: "`export *` 会让「零提及 = 零消费者」失真，请显式列出导出名（门禁前提）"
  }));

  const testOnly = orphans.filter((o) => o.onlyTest).length;
  return {
    entries: orphans,
    violations,
    advisories: [
      `导出面 ${total} 个名字：零消费者 ${orphans.length}（其中只有测试引用 ${testOnly} / 全库零提及 ${orphans.length - testOnly}）`,
      ...(violations.length > 0 ? [] : [])
    ],
    summary: `${total} 个导出 / ${orphans.length} 条基线`,
    okMessage: `lint:exports: OK（${total} 个导出名，零消费者 ${orphans.length} 条与基线一致）`
  };
}

/**
 * 扫描器自测：判定语义必须钉死，否则门禁要么沉默、要么逼人加豁免。
 */
function selfTest() {
  const problems = [];
  const check = (cond, msg) => {
    if (!cond) problems.push(msg);
  };
  const names = (s) => exportsOf(s).map((e) => e.name);

  check(names("export const a = 1;").includes("a"), "export const 应被收集");
  check(names("export function f() {}").includes("f"), "export function 应被收集");
  check(names("export async function g() {}").includes("g"), "export async function 应被收集");
  check(names("export type T = 1;").includes("T"), "export type 应被收集");
  check(names("export interface I {}").includes("I"), "export interface 应被收集");
  check(names("export class C {}").includes("C"), "export class 应被收集");
  check(names("const x = 1;\nexport { x };").includes("x"), "export { } 列表应被收集");
  check(names("const x = 1;\nexport { x as y };").includes("y"), "别名导出应记别名");
  check(names("export type { A, B as C };").includes("A"), "export type {} 应记原名 A");
  check(names("export type { A, B as C };").includes("C"), "别名导出应记别名 C");
  check(!names("export type { A, B as C };").includes("B"), "被别名的原名不对外暴露，不该记 B");
  check(!names("export default function D() {}").includes("D"), "default 导出不计");
  check(!names("// export const fake = 1;").includes("fake"), "注释里的 export 不算");
  check(names("export declare const dc: number;").includes("dc"), "declare 导出应被收集");
  return problems;
}

mainGate(
  {
    id: "lint:exports",
    root: repoRoot(import.meta.url),
    scan,
    selfTest,
    baseline: { path: "scripts/export-surface-baseline.json", label: "导出面基线" }
  },
  import.meta.url
);
