// 找 t()/tr() 之外含中文的模板串（反引号）：i18n 漏网的启发式扫描（手动运行，不挂门禁）。
// 与 scan-i18n.mjs 同一套预处理：注释剥离与目录遍历走 scripts/lib/source.mjs 的
// stripComments / walk（唯一 lexer），排除测试文件与词典数据。退出码保持 0。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isDictionaryPath } from "../lib/i18n-dict.cjs";
import { rel, stripComments, walk } from "../lib/source.mjs";

/* 归档后位于 scripts/archive：仓库根上移两级。 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SRC = path.join(ROOT, "src");
const CJK = /[\u4e00-\u9fff]/;

const files = walk(SRC, {
  ext: [".ts", ".tsx"],
  skip: (p) => isDictionaryPath(p) || path.basename(p) === "test" || /\.(test|spec)\.tsx?$/.test(path.basename(p))
});

let hits = 0;
for (const f of files) {
  const raw = fs.readFileSync(f, "utf8");
  const rawLines = raw.split(/\r?\n/);
  // 按 \r?\n 切行：CRLF 文件行尾残留的 \r 会让 `.*$` 失配（旧脚本误报主因之一）。
  const codeLines = stripComments(raw, f.endsWith(".tsx") ? "tsx" : "ts").split(/\r?\n/);
  codeLines.forEach((line, i) => {
    // 整行仍是注释形态：lexer 把模板串整体当字符串（`${}` 里的 /* */ 不剥），
    // 这种行按注释跳过——否则会报出一条「注释里有中文」的假命中。
    if (/^\s*(?:\/\*|\*|\/\/)/.test(rawLines[i] ?? "")) return;
    if (!CJK.test(line)) return;
    // remove tr(`...`) / t(`...`) containing Chinese, and tr("...") embedded in `${}` interpolations
    const stripped = line
      .replace(/\b(?:tr|t)\(\s*`[^`]*[\u4e00-\u9fff][^`]*`\s*[,)]/g, "")
      .replace(/\b(?:tr|t)\(\s*"[^"]*"\s*[,)]/g, "");
    if (CJK.test(stripped) && /`/.test(stripped)) {
      hits++;
      console.log(rel(ROOT, f) + ":" + (i + 1) + ": " + rawLines[i].trim());
    }
  });
}
console.error(`scan-tpl: ${hits} 处疑似裸中文模板串（${files.length} 个文件）`);
