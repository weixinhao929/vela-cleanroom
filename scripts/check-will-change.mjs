// 审计 will-change 使用方向：禁止「常驻」 will-change。
//
// will-change 会让 WebView2 为元素长期保留合成层（显存/内存开销），
// 正确用法只有两种：
//   1. 交互作用域内：选择器带 :hover / :focus / :focus-within / :active，
//      浏览器只在交互期间提升合成层（如 .widget-note:hover）；
//   2. 持续动画：元素有 infinite 动画（如 36s 旋转的刻度环），
//      必须在声明同一行或紧邻上方两行内注释 `keep-will-change: <原因>` 显式豁免。
//
// 其余常驻声明一律视为违规，CI 以非零退出码拦截。
// 历史教训：本仓库曾用相反方向的脚本（给基础规则"补" will-change），
// 导致 54 处常驻声明，26 个桌面小组件常年占用合成层。
//
// 扫描单位是 CSS（不是 ts/rust）：注释剥离沿用 CSS 的 `/* … *\/` 口径，
// 只把目录遍历交给 scripts/lib/source.mjs 的 walk（排除集统一）。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mainGate, repoRoot } from "./lib/gate.mjs";
import { rel, walk } from "./lib/source.mjs";

function parseRules(css) {
  const rules = [];
  css = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const re = /([^{}]+)\{([^{}]*)}/g;
  let m;
  while ((m = re.exec(css)) !== null) {
    const selector = m[1].trim();
    const body = m[2].trim();
    if (selector && body) rules.push({ selector, body });
  }
  return rules;
}

/**
 * 在原文中定位「以该选择器开头的规则块」里 will-change 声明所在行（0 基）。
 * 旧实现要求选择器与声明在**同一行**（findIndex 同时 includes 两者），多行规则
 * 必得 -1 → 豁免注释永远找不到（假违规）；重复选择器时又可能吃到别处的豁免。
 * 这里按块定位：逐个选择器出现位置 → 其 `{…}` 块 → 块内首个 will-change。
 */
function locateDeclarationLine(raw, selector) {
  let from = 0;
  for (;;) {
    const s = raw.indexOf(selector, from);
    if (s < 0) return -1;
    const open = raw.indexOf("{", s + selector.length);
    const close = open < 0 ? -1 : raw.indexOf("}", open);
    if (open < 0 || close < 0) return -1;
    const wc = raw.indexOf("will-change", open);
    if (wc >= 0 && wc < close) return raw.slice(0, wc).split("\n").length - 1;
    from = s + selector.length;
  }
}

export function scan(root) {
  const violations = [];
  const files = walk(join(root, "src"), { ext: [".css"] });
  for (const file of files) {
    const raw = readFileSync(file, "utf8");
    // 保留原始行用于 keep-will-change 行内注释豁免。
    const lines = raw.split("\n");
    const rules = parseRules(raw);
    for (const r of rules) {
      if (!/will-change\s*:/.test(r.body)) continue;
      // 交互作用域（hover/focus/active）是正确用法。
      if (/:hover|:focus|:focus-within|:active/.test(r.selector)) continue;
      // 定位声明行，检查同一行或紧邻上方两行内的豁免注释。
      const idx = locateDeclarationLine(raw, r.selector);
      const window = idx >= 0 ? lines.slice(Math.max(0, idx - 2), idx + 1) : [];
      if (window.some((l) => /keep-will-change/.test(l))) continue;
      // @keyframes 块不会出现 will-change；其余视为常驻违规。
      const where = idx >= 0 ? `:${idx + 1}` : "";
      violations.push(
        `${rel(root, file)}${where}: ${r.selector} -> 常驻 ${r.body.match(/will-change\s*:[^;]+/)[0].trim()}（违规）`
      );
    }
  }
  if (violations.length > 0) {
    return {
      violations: [
        `${violations.length} 处常驻 will-change（要么删除，要么交互作用域化，要么加 keep-will-change 注释豁免）：\n` +
          violations.join("\n")
      ]
    };
  }
  return { violations, okMessage: "will-change 审计通过：无常驻声明。" };
}

mainGate({ id: "check-will-change", root: repoRoot(import.meta.url), scan }, import.meta.url);
