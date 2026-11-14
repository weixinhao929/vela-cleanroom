/**
 * 源码读取原语：walk / stripComments / block / lineOf / rel。
 *
 * 此前 33 个门禁脚本各写一遍「遍历目录 + 剥注释 + 找代码块」：28 个 walker、
 * 12 个 stripper、12 个 block scanner，排除集 7 套。最坏的一例是 api-docs 的
 * 裸 `/\/\/.*$/`——它把字符串里的 `//` 也当注释，190→184 的计数误差正是这么
 * 来的；最好的 lexer（window-gates 的 Rust 扫描器）却是私有的，兄弟脚本用不到。
 *
 * 这里提供唯一实现，注释/字符串等长抹成空格（换行保留），上层可继续用原文
 * 下标切片。语言：ts/js/tsx/jsx 与 rust。
 */
import fs from "node:fs";
import path from "node:path";

/** 默认跳过的目录（构建产物 / 依赖 / 仓库元数据）。 */
const DEFAULT_SKIP = new Set(["node_modules", "target", "dist", "coverage", ".git", ".mimosa", "__pycache__"]);

/**
 * 递归枚举源码文件。
 *
 * @param {string} root 起始目录（绝对路径）。
 * @param {{ext?: string[], skip?: string[]|((p:string)=>boolean)}} [opts]
 * @returns {string[]} 绝对路径（稳定排序）。
 */
export function walk(root, opts = {}) {
  const exts = (opts.ext ?? [".ts", ".tsx"]).map((e) => (e.startsWith(".") ? e : `.${e}`));
  const skip = opts.skip ?? [];
  const skipFn = typeof skip === "function" ? skip : null;
  /* skip 允许是「目录/文件名数组」或「谓词」：此前直接 skip.filter(...) 会在
     传谓词时抛 TypeError（walk(root, {skip: (p) => …}) 是文档写明的用法）。 */
  const skipNames = new Set([
    ...DEFAULT_SKIP,
    ...(Array.isArray(skip) ? skip.filter((s) => typeof s === "string") : [])
  ]);
  const out = [];
  const visit = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (skipFn?.(p)) continue;
      if (e.isDirectory()) {
        if (!skipNames.has(e.name)) visit(p);
      } else if (e.isFile() && exts.some((x) => e.name.endsWith(x))) {
        out.push(p);
      }
    }
  };
  visit(root);
  return out.sort();
}

/** 相对路径（统一正斜杠，便于跨平台比对与基线键稳定）。 */
export function rel(root, file) {
  return path.relative(root, file).replace(/\\/g, "/");
}

/** 1 基行号。 */
export function lineOf(src, index) {
  let line = 1;
  const stop = Math.max(0, Math.min(index, src.length));
  for (let i = 0; i < stop; i += 1) if (src[i] === "\n") line += 1;
  return line;
}

/** 等长抹白：注释字符换成空格，换行保留（行号与原文一一对应）。 */
function blank(src, from, to, out) {
  for (let k = from; k < to; k += 1) out.push(src[k] === "\n" ? "\n" : " ");
}

function isIdentChar(ch) {
  return !!ch && /[A-Za-z0-9_$]/.test(ch);
}

/** 正则字面量判定：前一个有效 token 处于「期待表达式」的位置。 */
function regexAllowed(prevCode) {
  let i = prevCode.length - 1;
  while (i >= 0 && /\s/.test(prevCode[i])) i -= 1;
  if (i < 0) return true;
  const ch = prevCode[i];
  if ("([{=,:;!&|?+-*%^~<>".includes(ch)) return true;
  const tail = prevCode.slice(Math.max(0, i - 10), i + 1);
  return /(?:^|\W)(?:return|typeof|case|in|of|new|delete|void|throw|else|do|instanceof|yield|await)$/.test(tail);
}

/**
 * 剥掉注释，字符串/正则字面量保持原样。
 *
 * @param {string} src 原文
 * @param {"ts"|"js"|"tsx"|"jsx"|"rust"} [lang]
 * @returns {string} 与原文等长的文本（注释处为空格）
 */
export function stripComments(src, lang = "ts") {
  if (lang === "rust" || lang === "rs") return stripRustComments(src);
  return stripJsComments(src);
}

function stripJsComments(src) {
  const out = [];
  const n = src.length;
  let i = 0;
  let prevCode = "";
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === "/" && d === "/") {
      const start = i;
      while (i < n && src[i] !== "\n") i += 1;
      blank(src, start, i, out);
      continue;
    }
    if (c === "/" && d === "*") {
      const start = i;
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) i += 1;
      i = Math.min(n, i + 2);
      blank(src, start, i, out);
      continue;
    }
    if (c === "'" || c === '"') {
      const start = i;
      i += 1;
      while (i < n) {
        if (src[i] === "\\") {
          i += 2;
          continue;
        }
        if (src[i] === c) {
          i += 1;
          break;
        }
        if (src[i] === "\n") break;
        i += 1;
      }
      out.push(src.slice(start, i));
      prevCode = "x";
      continue;
    }
    if (c === "`") {
      const start = i;
      i += 1;
      while (i < n) {
        if (src[i] === "\\") {
          i += 2;
          continue;
        }
        if (src[i] === "`") {
          i += 1;
          break;
        }
        i += 1;
      }
      out.push(src.slice(start, i));
      prevCode = "x";
      continue;
    }
    if (c === "/" && regexAllowed(prevCode)) {
      const start = i;
      i += 1;
      let inClass = false;
      while (i < n) {
        const ch = src[i];
        if (ch === "\\") {
          i += 2;
          continue;
        }
        if (ch === "[") inClass = true;
        else if (ch === "]") inClass = false;
        else if (ch === "/" && !inClass) {
          i += 1;
          while (i < n && /[a-z]/i.test(src[i])) i += 1;
          break;
        } else if (ch === "\n") break;
        i += 1;
      }
      out.push(src.slice(start, i));
      prevCode = "x";
      continue;
    }
    out.push(c);
    prevCode = (prevCode + c).slice(-24);
    i += 1;
  }
  return out.join("");
}

/** Rust 注释剥离：行注释、可嵌套块注释、字符串 / 原始字符串 / 字符字面量。 */
function stripRustComments(src) {
  const out = [];
  const n = src.length;
  let i = 0;
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === "/" && d === "/") {
      const start = i;
      while (i < n && src[i] !== "\n") i += 1;
      blank(src, start, i, out);
      continue;
    }
    if (c === "/" && d === "*") {
      const start = i;
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (src[i] === "/" && src[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (src[i] === "*" && src[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      blank(src, start, i, out);
      continue;
    }
    const raw = /^(?:b?r)(#*)"/.exec(src.slice(i, i + 8));
    if (raw && (i === 0 || !isIdentChar(src[i - 1]))) {
      const hashes = raw[1];
      const open = i + raw[0].length;
      const closeTok = `"${hashes}`;
      const end = src.indexOf(closeTok, open);
      const stop = end < 0 ? n : end + closeTok.length;
      out.push(src.slice(i, stop));
      i = stop;
      continue;
    }
    if (c === '"') {
      const start = i;
      i += 1;
      while (i < n) {
        if (src[i] === "\\") {
          i += 2;
          continue;
        }
        if (src[i] === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      out.push(src.slice(start, i));
      continue;
    }
    if (c === "'") {
      const ch = /^'(?:\\.|[^'\\\n])'/.exec(src.slice(i, i + 8));
      if (ch) {
        out.push(ch[0]);
        i += ch[0].length;
        continue;
      }
    }
    out.push(c);
    i += 1;
  }
  return out.join("");
}

/** 跳过字符串 / 原始字符串 / 字符字面量，返回新下标。 */
function skipLiteral(src, i, lang) {
  const c = src[i];
  if (lang === "rust" || lang === "rs") {
    const raw = /^(?:b?r)(#*)"/.exec(src.slice(i, i + 8));
    if (raw && (i === 0 || !isIdentChar(src[i - 1]))) {
      const closeTok = `"${raw[1]}`;
      const end = src.indexOf(closeTok, i + raw[0].length);
      return end < 0 ? src.length : end + closeTok.length;
    }
    if (c === '"') {
      let j = i + 1;
      while (j < src.length) {
        if (src[j] === "\\") {
          j += 2;
          continue;
        }
        if (src[j] === '"') return j + 1;
        j += 1;
      }
      return src.length;
    }
    if (c === "'") {
      const ch = /^'(?:\\.|[^'\\\n])'/.exec(src.slice(i, i + 8));
      if (ch) return i + ch[0].length;
    }
    return i;
  }
  if (c === "'" || c === '"' || c === "`") {
    let j = i + 1;
    while (j < src.length) {
      if (src[j] === "\\") {
        j += 2;
        continue;
      }
      if (src[j] === c) return j + 1;
      j += 1;
    }
    return src.length;
  }
  return i;
}

/** 跳过正则字面量（含 flags），返回结束下标。 */
function skipRegex(src, i) {
  let j = i + 1;
  let inClass = false;
  while (j < src.length) {
    const ch = src[j];
    if (ch === "\\") {
      j += 2;
      continue;
    }
    if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (ch === "/" && !inClass) {
      j += 1;
      while (j < src.length && /[a-z]/i.test(src[j])) j += 1;
      return j;
    } else if (ch === "\n") return j;
    j += 1;
  }
  return src.length;
}

export function matchDelimiter(code, openIndex, lang) {
  const openCh = code[openIndex];
  const closeCh = { "(": ")", "{": "}", "[": "]" }[openCh];
  if (!closeCh) return -1;
  const rust = lang === "rust" || lang === "rs";
  let depth = 0;
  let i = openIndex;
  while (i < code.length) {
    if (!rust && code[i] === "/" && regexAllowed(code.slice(Math.max(0, i - 24), i))) {
      i = skipRegex(code, i);
      continue;
    }
    i = skipLiteral(code, i, lang);
    const c = code[i];
    if (c === openCh) depth += 1;
    else if (c === closeCh) {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

/**
 * 按括号深度配平剥离函数包裹段（var/calc/clamp/min/max 任意嵌套），用于 CSS
 * 值里的「包裹内不算裸值」判定（EN-5：单层容错正则对两层嵌套回退会漏报）。
 * 名字前必须是边界（非 [-\w]），防 admin( 之类误命中；不配平的残缺段原样
 * 保留（交给调用方如实报告），不静默吞掉。
 *
 * @param {string} value CSS 值
 * @param {string[]} names 要剥离的函数名
 * @returns {string} 剥离后的值（长度可能变化，调用方不得据此取行号）
 */
export function stripWrapped(value, names) {
  let s = value;
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const name of names) {
      const needle = name + "(";
      let from = 0;
      let idx;
      while ((idx = s.indexOf(needle, from)) !== -1) {
        const prev = idx === 0 ? "" : s[idx - 1];
        if (/[-\w]/.test(prev)) {
          from = idx + needle.length;
          continue;
        }
        const end = matchDelimiter(s, idx + needle.length - 1, "ts");
        if (end === -1) {
          from = idx + needle.length;
          continue;
        }
        s = s.slice(0, idx) + " " + s.slice(end + 1);
        progressed = true;
        from = idx;
      }
    }
  }
  return s;
}

/**
 * 从锚点找一段配对的代码块（默认 `{}`）。
 *
 * @param {string} src 原文
 * @param {string|RegExp} anchor 锚点（字符串或正则）
 * @param {{lang?: string, open?: string, close?: string}} [opts]
 * @returns {{start:number,end:number,text:string}|null} start/end 为开/闭括号下标
 */
export function block(src, anchor, opts = {}) {
  const lang = opts.lang ?? "ts";
  const openCh = opts.open ?? "{";
  const closeCh = opts.close ?? { "{": "}", "(": ")", "[": "]" }[openCh];
  let at;
  if (anchor instanceof RegExp) {
    const m = anchor.exec(src);
    at = m ? m.index + m[0].length : -1;
  } else {
    at = src.indexOf(anchor);
    at = at < 0 ? -1 : at + anchor.length;
  }
  if (at < 0) return null;
  let open = src.indexOf(openCh, at);
  if (open < 0) return null;
  /* 锚点与开括号之间可能隔着注释：剥注释（等长）后再找，避免把注释里的
     括号当成结构括号。 */
  const code = stripComments(src, lang);
  open = code.indexOf(openCh, at);
  if (open < 0) return null;
  const end = matchDelimiter(code, open, lang);
  if (end < 0) return null;
  if (code[end] !== closeCh) return null;
  return { start: open, end, text: src.slice(open, end + 1) };
}

/** 读取文件并同时返回原文 / 去注释文本（门禁最常见的两件套）。 */
export function readSource(file, lang = "ts") {
  const src = fs.readFileSync(file, "utf8");
  return { src, code: stripComments(src, lang) };
}
