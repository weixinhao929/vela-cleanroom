#!/usr/bin/env node
/**
 * P2-15：前端「静默失败」审计（持久化 / 文件路径上的空 catch）。
 *
 * 背景：全仓大量 `.catch(() => {})`，绝大多数是正确的 best-effort（心跳 ack、
 * 事件 emit、窗口操作），但落在**持久化 / 文件 / 备份 / 数据库**路径上时，
 * 就意味着「用户数据没写进去，而界面一片安静」。这里只做定点提醒：把空 catch
 * 所在行与上方 3 行上下文一起看，出现持久化关键词才列入。
 *
 * 退出码：存量 14 条由 scripts/check-silent-failures-baseline.json 锁定；新增即
 * exit 1。`--init-baseline` 仅基线文件不存在时可用（防「红灯跑一次初始化就
 * 永久转绿」）。try/catch 空吞仍为 advisory（持久化层普遍用「失败回落默认值」，
 * 一次性转硬会红几百处）。
 */
import fs from "node:fs";
import path from "node:path";
import { repoRoot, mainGate } from "./lib/gate.mjs";
import { rel, walk } from "./lib/source.mjs";

const RISKY = /localStorage|sessionStorage|persist|save|backup|restore|import|export|\bwrite\b|\bdelete\b|\bremove\b/i;
/* 判定在**整个文件文本**上跑（此前逐行 test，prettier 折行后的 `.catch(() => {\n})`
   永远匹配不到）。`\s*` 本身跨行，正则不变也能覆盖折行。 */
const EMPTY_CATCH = /\.catch\(\s*(?:\(\s*\)\s*=>\s*\{\s*\}|\(\s*_?\w*\s*\)\s*=>\s*(?:undefined|null|void 0))\s*\)/g;
const EMPTY_TRY = new RegExp(
  String.raw`\btry\s*\{[\s\S]*?\}\s*catch\s*(?:\([^()]*\))?\s*\{\s*(?:(?:\/\/[^\n]*|\/\*[\s\S]*?\*\/)\s*)*\}`,
  "g"
);

/** 扫描自测：判定语义是整个门禁的唯一依据，正则改坏只会「静默少报」。 */
function selfTest() {
  const problems = [];
  const probe = (text, kind) => new RegExp(kind === "catch" ? EMPTY_CATCH.source : EMPTY_TRY.source, "g").test(text);
  if (!probe("write().catch(() => {});", "catch")) problems.push("单行 `.catch(() => {})` 未命中");
  if (!probe("write().catch(() => {\n  });", "catch")) problems.push("prettier 折行的 `.catch(() => {\\n})` 未命中");
  if (!probe('try {\n  localStorage.setItem("k", "v");\n} catch {}', "try")) {
    problems.push("`try { localStorage.setItem } catch {}` 未命中");
  }
  if (!probe("try {\n  persist();\n} catch {\n  // best-effort\n}", "try")) {
    problems.push("catch 体只有注释的空吞未命中");
  }
  if (probe("try {\n  persist();\n} catch {\n  console.warn(e);\n}", "try")) {
    problems.push("catch 体有日志时被误判为空吞");
  }
  if (probe("promise.catch(() => void 0);", "catch") === false) problems.push("`.catch(() => void 0)` 未命中");
  return problems;
}

/** 基线键：文件 + 行文本（行号会随编辑漂移，不能当身份）。 */
const keyOf = (h) => `${h.file}|${h.text}`;

export function scan(root) {
  const hits = [];
  for (const file of walk(path.join(root, "src"), { ext: [".ts", ".tsx"], skip: ["types"] })) {
    if (/\.test\.(ts|tsx)$/.test(file)) continue;
    const text = fs.readFileSync(file, "utf8");
    const lines = text.split("\n");
    const relPath = rel(root, file);
    for (const [kind, re] of [
      ["catch", EMPTY_CATCH],
      ["try", EMPTY_TRY]
    ]) {
      for (const m of text.matchAll(re)) {
        const lineNo = text.slice(0, m.index).split("\n").length;
        const context = [...lines.slice(Math.max(0, lineNo - 4), lineNo - 1), m[0]].join(" ");
        if (!RISKY.test(context)) continue;
        hits.push({
          kind,
          file: relPath,
          line: lineNo,
          text: (lines[lineNo - 1] ?? "").trim().slice(0, 110)
        });
      }
    }
  }

  const catchHits = hits.filter((h) => h.kind === "catch");
  const tryHits = hits.filter((h) => h.kind === "try");
  const advisories = [];
  if (tryHits.length > 0) {
    advisories.push(
      `${tryHits.length} 处 \`try { 持久化/文件操作 } catch {}\` 空吞（advisory——不阻断；补日志后再转硬门禁）：`
    );
    const LIMIT = 60;
    for (const h of tryHits.slice(0, LIMIT)) advisories.push(`${h.file}:${h.line}`);
    if (tryHits.length > LIMIT) advisories.push(`… 另有 ${tryHits.length - LIMIT} 处（分批清理）`);
  }

  return {
    entries: catchHits.map((h) => ({ key: keyOf(h), message: `${h.file}:${h.line}  ${h.text}` })),
    advisories,
    okMessage:
      catchHits.length === 0
        ? "check-silent-failures: 持久化路径上没有空 `.catch`"
        : `check-silent-failures: ${catchHits.length} 处空 \`.catch\` 均在基线内`
  };
}

mainGate(
  {
    id: "check-silent-failures",
    root: repoRoot(import.meta.url),
    scan,
    selfTest,
    baseline: { path: "scripts/check-silent-failures-baseline.json", label: "空 catch 基线" }
  },
  import.meta.url
);
