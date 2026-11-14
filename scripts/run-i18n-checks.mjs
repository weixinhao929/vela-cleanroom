#!/usr/bin/env node
/**
 * i18n 门禁聚合器（P1-8）。
 *
 * 来历：`package.json` 的 `lint:i18n` 曾是
 *   `node scripts/check-i18n.mjs && node scripts/check-i18n-attrs.mjs && node scripts/check-i18n.mjs --dead`
 * 第一条一旦非零退出，后面两条**永远不执行**——实测「缺失 13 条」是假的，
 * 属性检查另有 14 条、死键检查从未跑过。带 `&&` 串联的多步门禁都会犯这个错，
 * 所以这里改成「逐条跑、记退出码、汇总退出」，任何一条红都完整报告。
 *
 * FL-07（2026-10-24 全局审查）：补第 4 步**占位符契约**。此前占位符全无门禁，
 * 已出现中文占位符 `设置 {时长} 倒计时`——`fillParams` 只替换
 * `\{[a-zA-Z][a-zA-Z0-9_]*\}`，`{时长}` 永远不会被替换，调用点只能手写
 * `.replace("{时长}", …)` 兜住；任何把该键改回 `t(key, {时长})` 的重构都会
 * 静默渲染字面 `{时长}`。规则两条：
 *   ① 占位符名必须是 ASCII 标识符（与 fillParams 的替换语法同源）；
 *   ② 同一键的中文原文与英文译文的占位符集合必须相等（少写 = 英文里丢掉
 *      数据，多写 = 渲染出字面花括号）。
 * 本步只读词典，不扫调用点（调用点缺参数由 fillParams 原样保留占位符，
 * 属于运行时问题，静态判定不可靠）。
 */
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

/** 花括号内容就是 JSON 报文形状说明、不是插值占位符的键（精确登记）。
 *  这些文案在向用户解释「更新源应返回的 JSON 字段」，`fillParams` 不替换、
 *  也不该替换；改文案后本条自动失效（见下方 stale 校验），需重新评估。 */
const LITERAL_BRACES_KEYS = new Set([
  "返回 { version, notes, url } 的 JSON 链接，或直接填 GitHub 仓库地址",
  "未配置更新源：填写一个返回 { version, notes, url } 的 JSON 地址即可启用真实更新检查",
  "返回 { version, notes, url } 的 JSON 链接"
]);

const PLACEHOLDER_RE = /\{([^{}]*)\}/g;
const ASCII_IDENT_RE = /^[a-zA-Z][a-zA-Z0-9_]*$/;

/** 取一条文本里的花括号内容（含非法名，交由规则①判定）。 */
function braces(text) {
  const out = [];
  for (const m of text.matchAll(PLACEHOLDER_RE)) out.push(m[1]);
  return out;
}

/** 第 4 步：占位符契约（在进程内跑，无需子进程）。 */
function runPlaceholderCheck() {
  const { loadEntries } = require(path.join(HERE, "lib", "i18n-dict.cjs"));
  const entries = loadEntries();
  const problems = [];
  const seenLiteralKeys = new Set();
  let withPlaceholders = 0;

  for (const e of entries) {
    const rel = `${path.relative(path.join(HERE, ".."), e.file).replace(/\\/g, "/")}:${e.line}`;
    const keyNames = braces(e.key);
    const valNames = braces(e.value);
    if (keyNames.length === 0 && valNames.length === 0) continue;
    withPlaceholders += 1;
    if (LITERAL_BRACES_KEYS.has(e.key)) {
      seenLiteralKeys.add(e.key);
      continue;
    }
    // ① 名必须是 ASCII 标识符——否则 fillParams / 参数对象都碰不到它。
    for (const n of new Set([...keyNames, ...valNames])) {
      if (!ASCII_IDENT_RE.test(n)) {
        problems.push(
          `  ${rel}  占位符 {${n}} 不是 ASCII 标识符——fillParams 只替换 {a-zA-Z}{a-zA-Z0-9_}*，` +
            `它会原样渲染成字面花括号；改成 {dur}/{n} 这类英文名并同步调用点`
        );
      }
    }
    // ② 键/值占位符集合相等（中英模板共用同一组名字）。
    const ks = [...new Set(keyNames)].sort();
    const vs = [...new Set(valNames)].sort();
    const onlyKey = ks.filter((n) => !vs.includes(n));
    const onlyVal = vs.filter((n) => !ks.includes(n));
    if (onlyKey.length > 0 || onlyVal.length > 0) {
      problems.push(
        `  ${rel}  键/值占位符不一致：原文 [${ks.join(", ")}] vs 译文 [${vs.join(", ")}]` +
          `${onlyKey.length ? `（译文缺 {${onlyKey.join("} {")}}）` : ""}` +
          `${onlyVal.length ? `（译文多 {${onlyVal.join("} {")}}）` : ""}`
      );
    }
  }

  // 白名单自净：文案改了就失效，避免「登记一次豁免永久有效」。
  for (const k of LITERAL_BRACES_KEYS) {
    if (!seenLiteralKeys.has(k)) {
      problems.push(`  [白名单] 登记的字面花括号键已不存在（文案改过？）：${JSON.stringify(k)}——请从本脚本删除该条`);
    }
  }

  if (problems.length > 0) {
    process.stdout.write(`占位符契约未通过（${problems.length} 条）：\n`);
    for (const p of problems) process.stdout.write(`${p}\n`);
    return 1;
  }
  process.stdout.write(
    `占位符契约通过：${withPlaceholders} 条带花括号的键，占位符名全为 ASCII 标识符、键/值集合一致` +
      `（${LITERAL_BRACES_KEYS.size} 条 JSON 形状说明按白名单豁免）\n`
  );
  return 0;
}

const STEPS = [
  { name: "缺失翻译（调用串 / JSX 裸文本）", args: ["check-i18n.mjs"] },
  { name: "缺失翻译（属性字面量）", args: ["check-i18n-attrs.mjs"] },
  { name: "死键（词典有映射、全仓零出现）", args: ["check-i18n.mjs", "--dead"] },
  { name: "占位符契约（ASCII 名 + 键/值集合一致）", run: runPlaceholderCheck }
];

let failed = 0;
for (const step of STEPS) {
  process.stdout.write(`\n── ${step.name} ──\n`);
  if (step.run) {
    const status = step.run();
    if (status !== 0) {
      failed += 1;
      process.stdout.write(`✗ ${step.name} 未通过（exit ${status}）\n`);
    }
    continue;
  }
  const r = spawnSync(process.execPath, [path.join(HERE, step.args[0]), ...step.args.slice(1)], {
    stdio: "inherit",
    cwd: path.resolve(HERE, "..")
  });
  if (r.status !== 0) {
    failed += 1;
    process.stdout.write(`✗ ${step.name} 未通过（exit ${r.status ?? "signal"}）\n`);
  }
}

if (failed > 0) {
  process.stdout.write(`\nlint:i18n: ${failed}/${STEPS.length} 项未通过\n`);
  process.exit(1);
}
process.stdout.write("\nlint:i18n: 全部通过\n");
