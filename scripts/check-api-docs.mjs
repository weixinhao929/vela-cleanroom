#!/usr/bin/env node
/**
 * M1（文档对账门禁）：docs/API.md 与 lib.rs invoke_handler 注册表的机器 diff。
 *
 * 「生成物即契约」文化的文档侧补齐（同类：gen:types 的 ts-rs 绑定）：命令面
 * 是手写文档最容易漂移的地方——新增命令忘写、改名忘同步、返回类型与实现脱节，
 * 评审靠肉眼抓不全。本脚本做四件事：
 *   1. 从 lib.rs 的 generate_handler! 提取全部注册命令（支持 `module::name`
 *      与 lib.rs 本体定义的裸名两种书写；先剥注释，防注释里的 `]` 截断块）；
 *   2. 从 API.md 命令表（首格）提取文档化命令（纯 snake_case token）；
 *   3. 双向 diff + 文档头部声称的数量核对（硬门禁）。
 *   4. E-20 参数级对账（advisory）：解析各 `#[tauri::command]` 签名参数名，
 *      与文档「参数」列比对；不匹配仅告警。
 *
 * 注释剥离走 scripts/lib/source（唯一 lexer）：此前裸 `/\/\/.*$/` 会把字符串
 * 里的 `//` 也当注释，190 个命令只解析出 184 个。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot, mainGate } from "./lib/gate.mjs";
import { stripComments, walk } from "./lib/source.mjs";

/** E-20：参数级对账是否阻断（false = 告警）。稳定后置 true 转硬门禁。 */
const PARAM_GATE_ADVISORY = true;

function parseCommandParams(sig) {
  const open = sig.indexOf("(");
  if (open < 0) return null;
  let depth = 0;
  let close = -1;
  for (let i = open; i < sig.length; i++) {
    const c = sig[i];
    if (c === "(" || c === "[" || c === "{" || c === "<") depth++;
    else if (c === ")" || c === "]" || c === "}" || c === ">") {
      depth--;
      if (depth === 0 && c === ")") {
        close = i;
        break;
      }
    }
  }
  if (close < 0) return null;
  const list = sig.slice(open + 1, close);
  const segs = [];
  let d = 0;
  let start = 0;
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    if (c === "(" || c === "[" || c === "{" || c === "<") d++;
    else if (c === ")" || c === "]" || c === "}" || c === ">") d--;
    else if (c === "," && d === 0) {
      segs.push(list.slice(start, i));
      start = i + 1;
    }
  }
  segs.push(list.slice(start));
  const INJECTED_NAMES = new Set(["window", "app", "app_handle", "state", "webview", "webview_window"]);
  const params = [];
  for (const raw of segs) {
    const seg = raw.trim();
    if (!seg) continue;
    const m = seg.match(/^(?:pub\s+)?(?:mut\s+)?(?:r#)?([a-z_][a-z_0-9]*)\s*:/);
    if (!m) continue;
    const name = m[1];
    if (INJECTED_NAMES.has(name)) continue;
    if (/:\s*(crate::)?(tauri::)?(Window|AppHandle|State)\s*(<|$)/.test(seg)) continue;
    params.push(name);
  }
  return params;
}

function buildParamIndex(root) {
  const idx = new Map();
  for (const file of walk(join(root, "src-tauri", "src"), { ext: [".rs"] })) {
    const src = stripComments(readFileSync(file, "utf8"), "rust");
    const parts = src.split("#[tauri::command]");
    for (let i = 1; i < parts.length; i++) {
      const chunk = parts[i];
      const m = chunk.match(/\bfn\s+([a-z_0-9]+)\s*\(/);
      if (!m) continue;
      const fromFn = chunk.slice(m.index);
      const params = parseCommandParams(fromFn);
      if (params && !idx.has(m[1])) idx.set(m[1], params);
    }
  }
  return idx;
}

/** 从返回类型判错误形状；`CommandResult` 再结合函数体扫描。 */
function classifyReturnShape(ret) {
  if (/^DbResult\s*</.test(ret)) return "db";
  if (/^CommandResult\s*</.test(ret)) return "command";
  if (/^Result\s*<[\s\S]*,\s*String\s*>$/.test(ret)) return "string";
  if (ret === "String") return "string";
  if (ret === "()" || ret === "void") return "none";
  return "other";
}

/**
 * 命令错误形状索引：db(`{message}`) / string(裸串) / mixed / none / other。
 *
 * `CommandResult<T>` 的线上形状取决于构造点，必须看函数体：
 *  - `blocking_msg` / `CommandError::Message` → 裸串；
 *  - `blocking` / `CommandError::Db` → `{message}`；
 *  - `require_cap` / `require_trusted` → 裸串（能力闸门返回 `Result<_, String>`）；
 *  - 两者都有 = mixed，前端必须用 `parseCommandError` 同时处理。
 *
 * 函数体取「签名后的 `{` 到下一个行首 `}`」：本项目 Tauri 命令都是模块顶层
 * 函数，嵌套块的 `}` 都有缩进，这个边界足够；先剥注释，避免文档里的
 * `blocking_msg` 示例把形状带偏。
 */
function buildErrorShapeIndex(root) {
  const idx = new Map();
  for (const file of walk(join(root, "src-tauri", "src"), { ext: [".rs"] })) {
    const src = stripComments(readFileSync(file, "utf8"), "rust");
    const re = /#\[tauri::command[^\]]*\]/g;
    let m;
    while ((m = re.exec(src)) !== null) {
      const tail = src.slice(m.index, m.index + 4000);
      const fm = tail.match(/\bfn\s+([A-Za-z0-9_]+)\s*\(/);
      if (!fm) continue;
      const fnStart = m.index + fm.index;
      const sig = src.slice(fnStart).match(/^fn\s+[A-Za-z0-9_]+\s*\(([\s\S]*?)\)\s*(?:->\s*([\s\S]*?))?\s*\{/);
      if (!sig) continue;
      const ret = (sig[2] ?? "()").replace(/\s+/g, " ").trim();
      const kind = classifyReturnShape(ret);
      const open = fnStart + sig[0].length - 1;
      const close = src.indexOf("\n}", open);
      const body = src.slice(open, close === -1 ? open + 4000 : close);
      const hasMsg = /\bblocking_msg\s*\(|CommandError::Message/.test(body);
      const hasDb = /\bblocking\s*\(|CommandError::Db/.test(body);
      const hasGate = /\brequire_cap\s*\(|\brequire_trusted\s*\(/.test(body);
      const hasDirectStr = /\bErr\s*\(\s*"[^"]*"\.into\s*\(\s*\)|\bErr\s*\(\s*format!/.test(body);
      const stringSignal = hasMsg || hasGate || hasDirectStr;
      let shape = "none";
      if (kind === "db") shape = "db";
      else if (kind === "string") shape = "string";
      else if (kind === "command") {
        if (stringSignal && hasDb) shape = "mixed";
        else if (stringSignal) shape = "string";
        else if (hasDb) shape = "db";
        else shape = "unknown";
      } else if (kind === "other") shape = "other";
      const rec = { name: fm[1], file, ret, shape };
      const prev = idx.get(fm[1]);
      if (prev && prev.shape !== shape) {
        prev.conflict = `${prev.file} (${prev.shape}) vs ${file} (${shape})`;
      } else if (!prev) {
        idx.set(fm[1], rec);
      }
    }
  }
  return idx;
}

const toCamel = (s) => s.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase());

function cellHasToken(cell, camel) {
  return new RegExp(`(^|[^A-Za-z0-9])${camel}([^A-Za-z0-9]|$)`).test(cell);
}

export function scan(root) {
  const problems = [];
  const advisories = [];

  const lib = stripComments(readFileSync(join(root, "src-tauri", "src", "lib.rs"), "utf8"), "rust");
  const handlerMatch = lib.match(/generate_handler!\[([\s\S]*?)\]\)/);
  if (!handlerMatch) throw new Error("lib.rs 中找不到 generate_handler! 块");
  const registered = [];
  for (const rawLine of handlerMatch[1].split("\n")) {
    const line = rawLine.trim().replace(/,+$/, "");
    if (!line) continue;
    const path = line.match(/^([a-z_0-9]+(?:::[a-z_0-9]+)*)$/);
    if (path) registered.push(path[1].split("::").pop());
  }

  const doc = readFileSync(join(root, "docs", "API.md"), "utf8");
  const documented = new Set();
  for (const line of doc.split("\n")) {
    if (!line.startsWith("| `")) continue;
    const firstCell = line.split("|")[1] ?? "";
    for (const t of firstCell.match(/`[a-z_][a-z0-9_]*`/g) ?? []) documented.add(t.slice(1, -1));
  }

  const regSet = new Set(registered);
  const dup = registered.filter((c, i) => registered.indexOf(c) !== i);
  if (dup.length) problems.push(`注册表重复命令: ${[...new Set(dup)].join(", ")}`);
  const undocumented = registered.filter((c) => !documented.has(c));
  if (undocumented.length) problems.push(`已注册但文档缺失(${undocumented.length}): ${undocumented.join(", ")}`);
  const phantom = [...documented].filter((c) => !regSet.has(c));
  if (phantom.length) problems.push(`文档有但未注册(${phantom.length}): ${phantom.join(", ")}`);

  const countClaim = doc.match(/IPC 命令\*\*（(\d+) 个/);
  if (!countClaim) problems.push("API.md 头部找不到「IPC 命令**（N 个」数量声明");
  else if (Number(countClaim[1]) !== regSet.size) {
    problems.push(`API.md 头部声称 ${countClaim[1]} 个命令，实际注册 ${regSet.size} 个`);
  }

  const docRows = new Map();
  for (const line of doc.split("\n")) {
    if (!line.startsWith("| `")) continue;
    const parts = line.split(/(?<!\\)\|/);
    const cmdCell = parts[1] ?? "";
    const paramCell = (parts[2] ?? "").replace(/\\\|/g, "|").trim();
    const cmds = (cmdCell.match(/`[a-z_][a-z0-9_]*`/g) ?? []).map((t) => t.slice(1, -1));
    if (!cmds.length) continue;
    const segments = paramCell.split("/").map((s) => s.trim());
    const aligned = cmds.length >= 2 && segments.length === cmds.length;
    cmds.forEach((c, i) => docRows.set(c, { paramCell: aligned ? segments[i] : paramCell }));
  }

  const paramIndex = buildParamIndex(root);
  const paramProblems = [];
  let paramChecked = 0;
  for (const cmd of registered) {
    const rustParams = paramIndex.get(cmd);
    const row = docRows.get(cmd);
    if (!rustParams || !row) continue;
    paramChecked++;
    const missing = rustParams.filter((p) => !cellHasToken(row.paramCell, toCamel(p)));
    if (missing.length) {
      paramProblems.push(
        `${cmd}: 参数列缺 ${missing.map(toCamel).join(", ")}（Rust 实际参数：${rustParams.map(toCamel).join(", ") || "无"}）`
      );
    }
  }
  if (paramProblems.length) {
    const head = `lint:api 参数级对账${PARAM_GATE_ADVISORY ? "（E-20，advisory）" : "（E-20 硬门禁）"}：${paramProblems.length} 处不一致`;
    if (PARAM_GATE_ADVISORY) {
      advisories.push(head, ...paramProblems.map((p) => `  - ${p}`));
    } else {
      problems.push(head, ...paramProblems.map((p) => `  - ${p}`));
    }
  }

  /* 错误形状：每条注册命令都必须可判定（unknown 硬失败）；mixed 是允许的
     真实形状（能力闸门裸串 + DB {message}），但必须被前端统一解析面覆盖。 */
  const errorShapes = buildErrorShapeIndex(root);
  const unknownShapes = [];
  const mixedShapes = [];
  const shapeCounts = {};
  for (const cmd of registered) {
    const rec = errorShapes.get(cmd);
    if (!rec) {
      unknownShapes.push(`${cmd}: 找不到命令定义`);
      continue;
    }
    if (rec.conflict) {
      problems.push(`${cmd}: cfg 变体的错误形状不一致（${rec.conflict}）`);
    }
    shapeCounts[rec.shape] = (shapeCounts[rec.shape] ?? 0) + 1;
    if (rec.shape === "unknown") unknownShapes.push(`${cmd}: 无法判定（返回 ${rec.ret}）`);
    if (rec.shape === "mixed") mixedShapes.push(cmd);
  }
  if (unknownShapes.length) {
    problems.push(`命令错误形状未判定(${unknownShapes.length}): ${unknownShapes.join("; ")}`);
  }
  if (mixedShapes.length) {
    advisories.push(
      `命令错误形状 mixed(${mixedShapes.length}): ${mixedShapes.join(", ")}` +
        "（能力闸门裸串 + DB {message}；前端必须走 parseCommandError）"
    );
  }
  const shapeSummary = Object.entries(shapeCounts)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join(" / ");

  return {
    violations: problems,
    advisories,
    okMessage:
      `lint:api OK：${regSet.size} 个注册命令全部文档对齐（无多余、无缺失、无重复）；` +
      `参数级对账覆盖 ${paramChecked} 个命令` +
      `${paramProblems.length ? `，${paramProblems.length} 处 advisory 告警（见上）` : "，无参数漂移"}；` +
      `错误形状 ${shapeSummary}` +
      `${mixedShapes.length ? `（mixed ${mixedShapes.length} 条，见 advisory）` : ""}。`
  };
}

mainGate({ id: "lint:api", root: repoRoot(import.meta.url), scan }, import.meta.url);
