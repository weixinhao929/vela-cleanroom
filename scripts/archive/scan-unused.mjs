// 找「import 了从未在代码里用到」的符号（手动运行，不挂门禁）。
// 目录遍历走 scripts/lib/source.mjs 的 walk（唯一 walker）；本脚本自带单遍 lexer：
// 注释抹白、字符串/正则字面量抹白，但模板串 `${…}` 里的表达式与 JSX `{}`
// 内容按代码保留——此前用 stripComments + 行内 `quote` 清空，模板串里的真实
// 使用被当成「只出现在字符串里」，11 条 comment-only 全是假阳性；若先剥注释
// 再剥字符串，注释里的反引号会破坏模板配对（StylePage 实测 32→24），故合并成
// 一遍扫描。退出码保持 0（诊断工具，命中数在末行汇总）。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { rel, walk } from "../lib/source.mjs";

/* 归档后位于 scripts/archive：仓库根上移两级。 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SRC = path.join(ROOT, "src");

/**
 * 单遍扫描源码：注释、字符串字面量、正则字面量抹成空格；模板串里的 `${…}`
 * 表达式保留为代码。保持字符数不变（换行原样保留），便于按行号回溯。
 */
function stripLiterals(src) {
  let out = "";
  let i = 0;
  const n = src.length;
  /** 上一个非空白的输出字符：用来判断 `/` 是正则/注释还是除号。 */
  let lastSig = "";

  const emit = (s) => {
    out += s;
    for (let k = s.length - 1; k >= 0; k -= 1) {
      if (!/\s/.test(s[k])) {
        lastSig = s[k];
        return;
      }
    }
  };

  /** 读取「代码区」；stopAtBrace 为真时读到模板表达式配平的 `}` 为止。 */
  function code(stopAtBrace) {
    let depth = 0;
    while (i < n) {
      const ch = src[i];
      const next = src[i + 1];
      if (ch === "{") {
        depth += 1;
        emit(ch);
        i += 1;
        continue;
      }
      if (ch === "}") {
        if (depth === 0 && stopAtBrace) return;
        depth -= 1;
        emit(ch);
        i += 1;
        continue;
      }
      if (ch === "/" && next === "/") {
        while (i < n && src[i] !== "\n") {
          emit(" ");
          i += 1;
        }
        continue;
      }
      if (ch === "/" && next === "*") {
        emit("  ");
        i += 2;
        while (i < n && !(src[i] === "*" && src[i + 1] === "/")) {
          emit(src[i] === "\n" ? "\n" : " ");
          i += 1;
        }
        if (i < n) {
          emit("  ");
          i += 2;
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote(ch);
        continue;
      }
      if (ch === "`") {
        template();
        continue;
      }
      if (ch === "/" && regexAllowed(lastSig)) {
        regex();
        continue;
      }
      emit(ch);
      i += 1;
    }
  }

  /** 除号 vs 正则：前一有效字符是运算符/开括号时才可能是正则。
      JSX 闭合标签 `</div>` 的前一字符是 `<`，因此 `<` / `>` 不能算「可能起正则」，
      否则会从每个闭合标签开始吞掉整段源码。 */
  function regexAllowed(prev) {
    if (prev === "") return true;
    return "(,=:[!&|?;~+-*%^".includes(prev);
  }

  function regex() {
    emit("/");
    i += 1;
    let inClass = false;
    while (i < n) {
      const ch = src[i];
      if (ch === "\\") {
        emit("  ");
        i += 2;
        continue;
      }
      if (ch === "\n") {
        emit("\n");
        i += 1;
        return;
      }
      if (ch === "[") inClass = true;
      else if (ch === "]") inClass = false;
      else if (ch === "/" && !inClass) {
        emit("/");
        i += 1;
        while (i < n && /[a-z]/i.test(src[i])) {
          emit(src[i]);
          i += 1;
        }
        return;
      }
      emit(ch);
      i += 1;
    }
  }

  function quote(q) {
    emit(q);
    i += 1;
    while (i < n) {
      const ch = src[i];
      if (ch === "\\") {
        emit("  ");
        i += 2;
        continue;
      }
      if (ch === q) {
        emit(q);
        i += 1;
        return;
      }
      // 单行引号串不会跨行：JSX 文本里的孤立撇号（`don't`）若一路吞到文件尾，
      // 后面的代码就被当成字符串而全部漏报，故遇换行即收口。
      if (ch === "\n") {
        emit("\n");
        i += 1;
        return;
      }
      emit(" ");
      i += 1;
    }
  }

  function template() {
    emit("`");
    i += 1;
    while (i < n) {
      const ch = src[i];
      if (ch === "\\") {
        emit("  ");
        i += 2;
        continue;
      }
      if (ch === "`") {
        emit("`");
        i += 1;
        return;
      }
      if (ch === "$" && src[i + 1] === "{") {
        emit("${");
        i += 2;
        code(true);
        emit("}");
        i += 1;
        continue;
      }
      emit(ch === "\n" ? "\n" : " ");
      i += 1;
    }
  }

  code(false);
  return out;
}

let total = 0;
for (const file of walk(SRC, { ext: [".ts", ".tsx"] })) {
  const raw = fs.readFileSync(file, "utf8");
  const rawLines = raw.split("\n");
  // collect import specifiers with their line indices
  const importLines = [];
  rawLines.forEach((line, i) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("import ")) return;
    // extract names after { ... } or default
    const m = trimmed.match(/^import\s+(?:type\s+)?(?:\{([^}]*)\}|([A-Za-z0-9_$]+))(?:\s*,\s*\{([^}]*)\})?\s+from/);
    if (!m) return;
    const names = [];
    const clean = (s) =>
      s
        .trim()
        .replace(/^type\s+/, "")
        .split(/\s+as\s+/)
        .pop();
    if (m[1]) names.push(...m[1].split(",").map(clean).filter(Boolean));
    if (m[2]) names.push(clean(m[2]));
    if (m[3]) names.push(...m[3].split(",").map(clean).filter(Boolean));
    importLines.push({ line: i, names });
  });
  // 注释 + 字面量抹白后，字符串里出现的名字不算使用
  const codeOnly = stripLiterals(raw).split("\n");
  // import 语句自身必然出现该名字，逐条置空后再计数
  for (const imp of importLines) codeOnly[imp.line] = "";
  const codeText = codeOnly.join("\n");
  for (const imp of importLines) {
    for (const n of imp.names) {
      if (n === "default" || n === "*") continue;
      const esc = n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp("\\b" + esc + "\\b", "g");
      const hits = codeText.match(re) ?? [];
      if (hits.length === 0) {
        console.log(rel(ROOT, file) + ":" + (imp.line + 1) + " : " + n);
        total++;
      }
    }
  }
}
console.log("TOTAL potentially unused: " + total);
