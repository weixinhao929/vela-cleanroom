#!/usr/bin/env node
/**
 * 动效门禁聚合器（P3-55）。
 *
 * 来历：`package.json` 的 `lint:anim` 曾是 `&&` 串联的五步
 *   `check-will-change && check-transitions && check-fx-gate && check-js-anim && check-layout-anim --strict`
 * 第一条失败，后面四条**永远不执行**——修完一处再跑又是下一个红，一轮只能看到
 * 一个问题，且后面几条形同不存在。与 `run-i18n-checks.mjs` 同款：逐条跑、
 * 记退出码、汇总退出，一次报全。
 *
 * 用法：node scripts/run-anim-checks.mjs [--strict]
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CWD = path.resolve(HERE, "..");

const STEPS = [
  { name: "will-change 滥用", args: ["check-will-change.mjs"] },
  { name: "transition 白名单（棘轮）", args: ["check-transitions.mjs"] },
  { name: "fx 门控（减少动效 / 关闭动效）", args: ["check-fx-gate.mjs"] },
  { name: "JS 动画走统一时长令牌", args: ["check-js-anim.mjs"] },
  { name: "布局动画（strict）", args: ["check-layout-anim.mjs", "--strict"] }
];

let failed = 0;
for (const step of STEPS) {
  process.stdout.write(`\n── ${step.name} ──\n`);
  const r = spawnSync(process.execPath, [path.join(HERE, step.args[0]), ...step.args.slice(1)], {
    stdio: "inherit",
    cwd: CWD
  });
  if (r.status !== 0) {
    failed += 1;
    process.stdout.write(`✗ ${step.name} 未通过（exit ${r.status ?? "signal"}）\n`);
  }
}

if (failed > 0) {
  process.stdout.write(`\nlint:anim: ${failed}/${STEPS.length} 项未通过\n`);
  process.exit(1);
}
process.stdout.write("\nlint:anim: 全部通过\n");
