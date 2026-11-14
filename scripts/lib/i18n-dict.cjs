/**
 * i18n 词典读取（R3 按域拆分后的唯一加载器）。
 *
 * 为什么单独成模块：拆分前「怎么解析 ZH_TO_EN」这件事在
 * check-i18n.mjs / check-i18n-attrs.mjs / dedupe-i18n.cjs /
 * src/i18n.dictionary.test.ts（现 src/i18n/keys.test.ts）里各写了一遍（四份正则、
 * 四种注释处理），
 * 任何一处漏掉续行或块注释就会出现「检查通过、运行时缺键」。
 * 现在四个消费方共用本文件：脚本用 require，测试用 createRequire。
 *
 * 解析形态只认一种：`export const <name>: Record<string, string> = { … };`
 * （域文件与拆分前的单文件同形）。不做完整 JS 解析，只按逻辑行扫：
 * 跳过注释（含块注释续行）、把折到下一行的长译文接回、识别
 * `键: "值"` 与 `"键": "值"`。
 */
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..", "..");
const SRC = path.join(ROOT, "src");
const DOMAIN_DIR = path.join(SRC, "i18n");
const LEGACY = path.join(SRC, "i18n.ts");

/** 词典源文件清单（域目录优先；只为兼容老形态保留单文件回退）。 */
function dictionaryFiles() {
  const out = [];
  if (fs.existsSync(DOMAIN_DIR)) {
    for (const name of fs.readdirSync(DOMAIN_DIR).sort()) {
      if (!name.endsWith(".ts") || name.endsWith(".test.ts")) continue;
      const file = path.join(DOMAIN_DIR, name);
      const text = fs.readFileSync(file, "utf8");
      const m = /export const (\w+): Record<string, string> = \{/.exec(text);
      out.push({ file, name, exportName: m ? m[1] : null });
    }
  }
  if (out.length === 0) out.push({ file: LEGACY, name: "i18n.ts", exportName: "ZH_TO_EN" });
  return out;
}

/** 解析一个词典文件的键值对（含行号与来源文件）。 */
function parseDictText(text, file = "<inline>") {
  const anchor = /export const \w+: Record<string, string> = \{/.exec(text);
  if (!anchor) {
    throw new Error(`${path.basename(file)} 未找到 "export const X: Record<string, string> = {" 映射表`);
  }
  const start = text.indexOf("{", anchor.index);
  const end = text.indexOf("\n};", start);
  if (start < 0 || end < 0) throw new Error(`${path.basename(file)} 的映射表没有以 "\\n};" 收尾`);

  const lines = text.slice(start + 1, end).split("\n");
  const logical = [];
  let inBlock = false;
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (inBlock) {
      if (trimmed.includes("*/")) inBlock = false;
      continue;
    }
    if (trimmed.startsWith("/*")) {
      if (!trimmed.includes("*/")) inBlock = true;
      continue;
    }
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("*")) continue;
    const startsEntry = /^\s*(?:"(?:[^"\\]|\\.)*"|[^\s"'`/:][^:]*?)\s*:/.test(raw);
    if (!startsEntry) {
      if (logical.length > 0) logical[logical.length - 1].text += " " + trimmed;
      continue;
    }
    let text2 = trimmed;
    let j = i;
    while (!/,\s*$/.test(text2) && j + 1 < lines.length) {
      j += 1;
      const next = lines[j].trim();
      if (!next || next.startsWith("//")) continue;
      text2 += " " + next;
      if (/,\s*$/.test(next)) break;
    }
    i = j;
    logical.push({ text: text2, line: j + 2 });
  }

  const out = [];
  for (const l of logical) {
    const quoted = /^"((?:[^"\\]|\\.)*)"\s*:\s*([\s\S]*)$/.exec(l.text);
    const bare = /^([^\s"'`/:][^:]*?)\s*:\s*([\s\S]*)$/.exec(l.text);
    const m = quoted ?? bare;
    if (!m) continue;
    out.push({
      key: m[1].replace(/\\"/g, '"'),
      value: m[2].replace(/,\s*$/, "").trim(),
      line: l.line,
      file
    });
  }
  return out;
}

/** 全部域文件的条目（带 file 字段），按文件名顺序。 */
function loadEntries() {
  const out = [];
  for (const d of dictionaryFiles()) out.push(...parseDictText(fs.readFileSync(d.file, "utf8"), d.file));
  return out;
}

/** 定义键集合（检查脚本用）。 */
function loadDefinedKeys() {
  return new Set(loadEntries().map((e) => e.key));
}

/** 判断某个路径是否属于「词典数据」——扫描调用点时必须跳过，否则每个键
 *  都会在词典自身里「被使用」，死键检查永远绿。 */
function isDictionaryPath(p) {
  const abs = path.resolve(p);
  if (abs === LEGACY) return true;
  return abs.startsWith(DOMAIN_DIR + path.sep);
}

module.exports = {
  ROOT,
  SRC,
  DOMAIN_DIR,
  LEGACY,
  dictionaryFiles,
  parseDictText,
  loadEntries,
  loadDefinedKeys,
  isDictionaryPath
};
