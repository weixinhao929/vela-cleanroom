#!/usr/bin/env node
/**
 * 字号/圆角令牌门禁（严格）：src 下全部 CSS 里不允许再出现裸 px 的
 * font-size / border-radius（含 font: 简写内的字号分量）。
 *
 * 规则：
 *  - `font-size: <N>px` 与 `font:` 简写内的 `<N>px/` 分量必须走 var(--fs-*)；
 *  - border-radius 声明值里不允许裸 `<N>px` 分量（var()/calc() 包装内、
 *    50%/inherit/0 等非 px 分量不在此列）；
 *  - 额外校验：样式里引用的 --fs 系/--rad 系令牌必须在 global.css 有定义
 *    （防 codemod 手抖拼错令牌名导致整条字号失效回落继承）。
 *
 * 允许例外：ALLOWED 数组按「文件路径 → 行号」精确豁免并注明理由。
 *
 * 扫描单位是 CSS：注释剥离沿用 CSS 口径（scripts/lib/source.mjs 的 stripComments
 * 只覆盖 ts/rust）；目录遍历 / 相对路径 / 行号取 source.mjs 的 walk / rel /
 * lineOf，退出码与报告版式走 gate.mjs。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mainGate, repoRoot } from "./lib/gate.mjs";
import { lineOf, rel, stripWrapped, walk } from "./lib/source.mjs";

/** 精确豁免表：relative 路径 → { 行号: 理由 }。当前为空——保持零裸 px。 */
const ALLOWED = {};

/** 掩码 CSS 注释，避免注释中的示例 px 误报。 */
function stripCssComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
}

export function scan(root) {
  const TOKEN_DEF_FILE = join(root, "src", "styles", "global.css");
  const errors = [];

  // --fs-*/--rad-* 定义收集（global.css）。
  const defined = new Set();
  for (const m of stripCssComments(readFileSync(TOKEN_DEF_FILE, "utf8")).matchAll(/(--(?:fs|rad)-[\w-]+)\s*:/g)) {
    defined.add(m[1]);
  }

  for (const file of walk(join(root, "src"), { ext: [".css"] })) {
    const relPath = rel(root, file);
    const raw = readFileSync(file, "utf8");
    const text = stripCssComments(raw);
    /* ZE-1/ZC-1（第六轮终审）：三属性统一**声明级**扫描（属性名到 `;`，跨行）。
     *  此前 font-size/border-radius 只有按行正则（Prettier 折行的声明整条不可见），
     *  多行 font: 补扫的行号恒报 :1: 且与按行正则对单行形态双报；另补「裸
     *  令牌」检测——值位出现未包 var() 的 --fs-xx 或 --rad-xx 名不是合法长度，
     *  整条声明会在解析期被丢弃（ZV-1 的 9 处 font 简写失效即是此形态）。 */
    const declRe = /(^|[{;])(\s*)(font-size|border-radius|font)\s*:([^;]*);/g;
    for (const m of text.matchAll(declRe)) {
      const prop = m[3];
      const value = m[4];
      const ln = lineOf(text, m.index);
      const exempt = ALLOWED[relPath]?.[ln];
      if (exempt) continue;
      /* var()/calc()/clamp()/min()/max() 包装内的 px 视为有意计算（流式排版的
         clamp 界值、缩放乘数等），只拦**直接裸字面量**——与 border-radius 分支
         既有剥离口径一致（ZE-1 附带：旧按行正则只匹配 font-size: 紧随其后的
         字面量，calc/clamp 内的 px 本就不在拦截面）。
         R-工程-3（复审）：var 剥离用嵌套容错形态（同 check-transitions 的
         VAR_TOKEN_RE）——回退值含括号时（var(--fs-20, calc(14px+1vw))）单层
         剥离会失败，残留的 --fs-20 被裸令牌检测误伤。 */
      /* EN-5（第七轮审查）：剥离改括号深度配平——单层容错正则对两层嵌套回退
         （var(--fs-x, calc(max(14px, 1vw)))）剥离失败，残留 --fs-x 触发裸令牌
         假阳性阻断（R-工程-3 修的是单层，此处收口任意层数）。 */
      const stripped = stripWrapped(value, ["var", "calc", "clamp", "min", "max"]);
      if (prop === "font-size") {
        const hit = stripped.match(/\d+(?:\.\d+)?px/);
        if (hit) errors.push(`${relPath}:${ln}: 裸 px（${hit[0]}）— 应改用 var(--fs-*) 令牌`);
      } else if (prop === "font") {
        const hit = stripped.match(/\b\d+(?:\.\d+)?px\s*\//);
        if (hit) errors.push(`${relPath}:${ln}: font: 简写内裸 px（${hit[0].trim()}）— 应改用 var(--fs-*) 令牌`);
      } else {
        const hit = stripped.match(/\d+(?:\.\d+)?px/);
        if (hit) errors.push(`${relPath}:${ln}: border-radius 裸 px（${hit[0]}）— 应改用 var(--rad-*/--radius-*) 令牌`);
      }
      const bareTok = stripped.match(/--(?:fs|rad)-[\w-]+/);
      if (bareTok) {
        errors.push(`${relPath}:${ln}: 裸令牌 ${bareTok[0]}（未包 var()，整条声明会解析失效）`);
      }
    }
    // 引用的数值令牌必须有定义（跨行声明按全文扫，行号取匹配处）。
    text.split("\n").forEach((line, i) => {
      for (const m of line.matchAll(/var\((--(?:fs|rad)-[\w-]+)/g)) {
        if (!defined.has(m[1])) {
          errors.push(`${relPath}:${i + 1}: 引用了未定义令牌 ${m[1]}（需在 global.css :root 补定义）`);
        }
      }
    });
  }

  return { violations: errors, okMessage: "check-size-tokens: OK（字号/圆角零裸 px，令牌引用全部有定义）" };
}

mainGate({ id: "lint:sizes", root: repoRoot(import.meta.url), scan }, import.meta.url);
