#!/usr/bin/env node
/**
 * i18n 重复键检查（只读，绝不写文件）。
 *
 * 来历：更早的版本会直接**重写** src/i18n.ts，而它只认带引号的 `"键": "值"`，
 * 把不带引号的 `键: "值"`（Prettier quoteProps: as-needed 的默认产物，占词典
 * 3/4）全部丢掉——一次误运行删掉过 ~1700 条映射。现在只报告、非零退出。
 *
 * R3 之后词典按域拆到 src/i18n/ 的 6 个文件，"重复"有两种形态：
 *   1. 同一文件内同名键——后者静默覆盖前者；
 *   2. 跨域文件同名键——合并时按 import 顺序覆盖，更隐蔽。
 * 两者都让翻译静默出错，一起拦。解析器与 check-i18n / keys.test.ts 共用
 * scripts/lib/i18n-dict.cjs（四份正则各漏一种续行写法的历史不再重演）。
 *
 * 用法：node scripts/archive/dedupe-i18n.cjs
 */
const path = require("path");
const { dictionaryFiles, loadEntries } = require("../lib/i18n-dict.cjs");

const files = dictionaryFiles();
const entries = loadEntries();

const seen = new Map(); // key -> { file, line }
const dups = [];
for (const e of entries) {
  const first = seen.get(e.key);
  if (first) dups.push({ key: e.key, first, again: e });
  else seen.set(e.key, e);
}
const crossFile = dups.filter((d) => d.first.file !== d.again.file).length;

console.log(
  `dedupe-i18n: ${files.length} 个域文件（${files.map((f) => path.basename(f.file)).join(", ")}），` +
    `共 ${entries.length} 条映射，唯一键 ${seen.size} 个`
);
if (dups.length === 0) {
  console.log("dedupe-i18n: OK，无重复键（含跨域文件）");
  process.exit(0);
}

console.error(`dedupe-i18n: 重复键 ${dups.length} 个（其中跨文件 ${crossFile} 个）：`);
for (const d of dups) {
  console.error(
    `  DUP: ${JSON.stringify(d.key)}  首见 ${path.basename(d.first.file)}:${d.first.line}，` +
      `重复 ${path.basename(d.again.file)}:${d.again.line}`
  );
}
process.exit(1);
