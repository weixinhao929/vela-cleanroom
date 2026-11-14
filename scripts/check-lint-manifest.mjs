#!/usr/bin/env node
/**
 * lint 门清单漂移锁：package.json / ci.yml 与 scripts/lib/lint-gates 对账。
 *
 * run-local-ci 已直接从清单生成步骤；package.json 与 YAML 无法 import，这里
 * 做静态对账——新增/删除/改名门禁而漏改任意一处时红灯。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot, mainGate } from "./lib/gate.mjs";
import { LINT_GATES, PIPELINE_STEPS } from "./lib/lint-gates.mjs";

/** 别名 / 被聚合门覆盖的脚本不是独立门（layout-anim 由 lint:anim --strict 驱动）。 */
const ALIASES = new Set([
  "lint:fix",
  "lint:manifest",
  "lint:anim:baseline",
  "lint:anim:init",
  "lint:tokens:baseline",
  "lint:tokens:init",
  "lint:tokens:dead-decls",
  "lint:layout-anim"
]);

/** 取 frontend job 的 `- run:` 行（到 backend job 为止）。 */
function frontendRunCommands(ci) {
  const start = ci.search(/^ {2}frontend:/m);
  const end = ci.search(/^ {2}backend:/m);
  if (start < 0 || end < 0) return null;
  return [...ci.slice(start, end).matchAll(/^\s+- run:\s*(.+)$/gm)].map((m) => m[1].trim());
}

/** 只看流水线命令，忽略 checkout / setup-node / npm ci 等前置步骤。 */
function pipelineCommands(commands) {
  return commands.filter(
    (cmd) =>
      cmd.startsWith("npm run ") ||
      cmd.startsWith("node scripts/") ||
      cmd.startsWith("node --test scripts/") ||
      cmd === "npm --prefix e2e ci --no-save"
  );
}

export function scan(root) {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const scripts = pkg.scripts ?? {};
  const ci = readFileSync(join(root, ".github", "workflows", "ci.yml"), "utf8");
  const violations = [];

  const expected = new Set(LINT_GATES.map((g) => g.npm));
  for (const gate of LINT_GATES) {
    const command = scripts[gate.npm];
    if (typeof command !== "string") {
      violations.push(`package.json 缺少脚本 ${gate.npm}`);
    } else if (!command.includes(gate.file)) {
      violations.push(`package.json ${gate.npm} 未指向 ${gate.file}（实际：${command}）`);
    }
    if (!ci.includes(`npm run ${gate.npm}`)) {
      violations.push(`ci.yml 未执行 ${gate.npm}`);
    }
  }

  for (const name of Object.keys(scripts)) {
    if (!name.startsWith("lint:") || ALIASES.has(name)) continue;
    if (!expected.has(name)) violations.push(`package.json 的 ${name} 未登记进 lint-gates 清单`);
  }

  for (const m of ci.matchAll(/npm run (lint:[a-z0-9:-]+)/g)) {
    const name = m[1];
    if (name === "lint:manifest" || ALIASES.has(name)) continue;
    if (!expected.has(name)) violations.push(`ci.yml 执行了未登记的 ${name}`);
  }

  /* 完整流水线顺序：ci.yml frontend job 的流水线命令必须与 PIPELINE_STEPS
     逐条同序同量。此前清单只做子串包含，e2e 依赖等非门禁
     步骤的顺序漂移无人发现。 */
  const runCommands = frontendRunCommands(ci);
  if (!runCommands) {
    violations.push("ci.yml 找不到 frontend / backend job 边界，无法校验流水线顺序");
  } else {
    const actual = pipelineCommands(runCommands);
    const expectedPipeline = PIPELINE_STEPS.map((step) => step.args.join(" "));
    const max = Math.max(actual.length, expectedPipeline.length);
    const mismatch = [];
    for (let i = 0; i < max; i++) {
      if (actual[i] !== expectedPipeline[i]) {
        mismatch.push(`  第 ${i + 1} 步：期望 ${expectedPipeline[i] ?? "(结束)"}，实际 ${actual[i] ?? "(结束)"}`);
      }
    }
    if (mismatch.length > 0) {
      violations.push(`ci.yml frontend 流水线顺序与 PIPELINE_STEPS 不一致：\n${mismatch.slice(0, 5).join("\n")}`);
    }
  }

  return {
    violations,
    okMessage: `lint:manifest: OK（${LINT_GATES.length} 道门 + ${PIPELINE_STEPS.length} 步流水线在 package.json / ci.yml / 清单三处一致）`
  };
}

mainGate({ id: "lint:manifest", root: repoRoot(import.meta.url), scan }, import.meta.url);
