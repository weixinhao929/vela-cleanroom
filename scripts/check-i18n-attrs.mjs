#!/usr/bin/env node
/**
 * i18n 属性字面量守护（lint:i18n 的补充）：check-i18n.mjs 只抓 t("…")/tr("…")
 * 调用；但 SettingToggleRow/SettingRow 的 title/desc、Segmented/Dropdown 选项的
 * label、Stepper 的 suffix、settings-search 的 title 都是「传字面量、组件内部再
 * tr()」——字典缺键时英文模式直接显示中文，静态调用扫描抓不到。
 *
 * 扫描范围：src/ 下 .ts/.tsx（不含测试与 src/i18n/** 词典数据）中
 *   - JSX 属性 title= / desc= / label= / suffix= / placeholder= / ariaLabel= 的中文字面量
 *   - 对象字面量属性 title: / label: / suffix: / desc: / placeholder: 的中文字面量
 *   - 对象字面量属性 name: 的中文字面量——仅当所在文件存在 tr(x.name) 形态的
 *     动态翻译时才检查。Segmented（controls.tsx 的 tr(o.label)）与设置侧栏
 *     （SettingsView 的 tr(item.name)）这类「选项数组先存字面量、渲染时再 tr()」
 *     是静态调用扫描的盲区；而 name 同时也是大量原始数据字段（书签名、课表
 *     方案名、节日表等渲染时不过 tr()），无条件扫描会把这些误报成缺翻译，
 *     故用「同文件出现 tr(*.name)」作为该文件 name 字面量确属用户可见的信号。
 * 缺失则列出 key 与位置并以非零退出。
 *
 * 扫描前剥离注释（JSDoc @example 里的 `name: "上海"` 之类会误报）；统一走
 * scripts/lib/source.mjs 的 lexer（注释等长抹白、换行保留，行号不受影响），
 * 目录遍历同样走该模块的 walk——本脚本此前各有一份私有实现。
 *
 * 用法：node scripts/check-i18n-attrs.mjs
 *
 * 退出码（全仓统一）：0 = 通过；1 = 有缺失。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/* R3：词典解析与 check-i18n 共用一份（scripts/lib/i18n-dict.cjs）。 */
import { isDictionaryPath, loadDefinedKeys } from "./lib/i18n-dict.cjs";
import { stripComments, walk } from "./lib/source.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC = path.join(ROOT, "src");

const defined = loadDefinedKeys();
const files = walk(SRC, {
  ext: [".ts", ".tsx"],
  skip: (p) => isDictionaryPath(p) || /\.test\.tsx?$/.test(path.basename(p))
});
/* EN-7（第七轮审查）：补 React DOM 惯用的连字符形态 aria-label=（此前只认
   camelCase 的 ariaLabel=，DOM 元素上的中文 aria-label 字面量完全在扫描面
   外）；对象分支同样补 ariaLabel 键。 */
const JSX_ATTR =
  /\b(title|desc|label|suffix|placeholder|ariaLabel|aria-label)=(?:"((?:[^"\\]|\\.)*)"|\{"((?:[^"\\]|\\.)*)"\})/g;
const OBJ_PROP = /\b(title|label|suffix|desc|placeholder|ariaLabel)\s*:\s*"((?:[^"\\]|\\.)*)"/g;
const NAME_PROP = /\bname\s*:\s*"((?:[^"\\]|\\.)*)"/g;
const DYNAMIC_NAME_TR = /\btr\(\s*[\w$]+(?:\.[\w$]+)*\.name\s*\)/;
const missing = new Map();

function record(s, f, index, src) {
  if (!/[\u4e00-\u9fff]/.test(s)) return;
  if (defined.has(s)) return;
  const line = src.slice(0, index).split("\n").length;
  const loc = path.relative(ROOT, f).replace(/\\/g, "/") + ":" + line;
  if (!missing.has(s)) missing.set(s, []);
  missing.get(s).push(loc);
}

/* 注释剥成等长空白（source.mjs 的 lexer）：JSDoc/行注释里的属性形态不算数，
   行号保持不变。 */
for (const f of files) {
  const src = stripComments(fs.readFileSync(f, "utf8"), "tsx");
  let mm;
  while ((mm = JSX_ATTR.exec(src))) record(mm[2] ?? mm[3], f, mm.index, src);
  while ((mm = OBJ_PROP.exec(src))) record(mm[2], f, mm.index, src);
  if (DYNAMIC_NAME_TR.test(src)) {
    while ((mm = NAME_PROP.exec(src))) record(mm[1], f, mm.index, src);
  }
}

if (missing.size === 0) {
  console.log("check-i18n-attrs: OK，属性字面量无缺失翻译");
  process.exit(0);
}
console.error(`check-i18n-attrs: 缺失翻译 ${missing.size} 个：`);
for (const [k, locs] of missing) console.error(`  MISSING: ${k}  <=  ${locs.slice(0, 3).join(", ")}`);
process.exit(1);
