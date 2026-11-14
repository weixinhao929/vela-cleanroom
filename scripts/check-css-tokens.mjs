#!/usr/bin/env node
/* 未定义 CSS 自定义属性引用门禁：扫描 src/（+ 根部 html）里全部 var(--x)
   引用，与定义处对账。定义来源四类：CSS `--x:` 声明、@property、TS 侧
   style.setProperty("--x")、TSX style 对象键 "--x":。
   引用未定义 token 会在明暗某档静默落到回退值或整条声明失效——
   --panel/--surface/--fg 三次白字白底事故（2026-09-27 审计 §1）都是这个
   模式，且平时全绿不可见。发现即非零退出；新增 token 请补定义而非回退。

   N-21（2026-10-07 审查第二轮）：全仓对账有「定义在别窗、引用在本窗」的
   盲区——vite 多入口不共享 CSS，fullscreen.css 的 var(--ease-out) 靠 main
   入口才加载的 feature-animations.css「被定义」，全仓门禁绿、运行时整条
   animation 简写 unset（N-6 实例）。新增第二段：按 vite 入口构建
   「TS import 闭包 → CSS 文件集」，逐入口对账本窗可达性——
     - 本窗不可达且无 fallback → 硬失败（N-6 形态，整条声明失效）；
     - 本窗不可达但有 fallback → 告警（降级到回退值，速度档等派生链失效，
       如 N-20 形态），不阻断。

   T-11（2026-10-07 审查第三轮）：index.html 一个入口在运行时按 hash /
   resolveWindowKind() 分叉成 settings / widget / quick-note 三个互不可达
   的样式加载面（main.tsx 的 windowCssReady 三元分支动态 import 窗口专属
   CSS），此前 entryClosure 把三个分支的动态 import 全部并进一个闭包——
   「定义在 A 分支、引用在 B 分支」的 token 级错位（T-1 类级错位的 N-6
   形态）在门禁全绿下漏过。现按 INDEX_WINDOW_BRANCHES 显式映射表把
   index.html 拆成三个子闭包分别对账；映射表与 main.tsx 分支一一对应，
   脚本自检「main.tsx 动态 CSS import 集 == 表格并集」（分支 CSS 增删/
   挪动时自检失败，指路回本表维护）。附带修复两处让 N-21 段实际空转的
   缺陷：① html 里 script src 是根绝对 URL（/src/main.tsx），直接 resolve
   在 Windows 上落到盘根、existsSync 恒 false，入口被静默跳过而末行仍数
   「5 个入口全部可达」；② 闭包 seen 集把 CSS 文件一并当 TS 节点收集，
   [css, ts] 拼接后 css 引用被重复对账、拆窗型时分支 CSS 经 ts 集泄回。

   归属判定口径：引用按「所在文件出现在哪些闭包」对账，而非全入口查。
   React 树在运行时按窗型分叉，静态 import 图无法判定懒 chunk 渲染在哪个
   窗——因此跨多闭包的共享文件（global.css 等）的引用对「包含它的全部
   闭包的定义并集」对账；只出现在单一闭包的文件（fullscreen.css /
   settings.css / feature-views.css 等）严格按本闭包对账。这样分支专属
   CSS 引用其他分支的定义仍会失败，而共享基础样式里「仅 widget 窗消费」
   的引用（如 global.css 的 w-item-out，消费类只在 widget 窗渲染）不误报。

   P3-24（2026-10-07 审查第三轮）：@keyframes 同口径对账——「animation:
   名字」引用的定义若在所在文件的闭包集内不可达，动画静默不播（keyframes
   名没有 fallback 概念），一律硬失败。

   扫描单位是 CSS / TSX / HTML：注释剥离沿用本脚本自己的 CSS/TS/HTML 口径
   （CSS 块注释 + TS 整行行注释 + HTML 注释）；目录遍历 / 相对路径 / 行号 /
   花括号配平走 scripts/lib/source.mjs 的 walk / rel / lineOf / matchDelimiter，
   退出码与报告版式走 gate.mjs（棘轮口径保持原样，见文末 CS-5 段）。 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { mainGate, repoRoot } from "./lib/gate.mjs";
import { diffRatchet, initRatchet, listCodec, presenceMap, readBaseline, updateRatchet } from "./lib/ratchet.mjs";
import { lineOf, matchDelimiter, rel, walk } from "./lib/source.mjs";

const definedByCssOrTs = /(--[a-zA-Z][\w-]*)\s*:/g;
const propRe = /@property\s+(--[\w-]+)/g;
const setPropRe = /setProperty\(\s*[`'"](--[\w-]+)/g;
/* TSX style 对象键两种形态：{ "--x": v } 与 { ["--x" as string]: v }（项目里
   这两种并存），以及 Record 赋值形态 record["--x"] = v（DockShell 岛内边距）。 */
const objKeyRe = /[`'"](--[\w-]+)[`'"](?:\s+as\s+[\w|]+)?\s*:/g;
const keyAssignRe = /\[[`'"](--[\w-]+)[`'"](?:\s+as\s+[\w|]+)?\]\s*[=:]/g;
const refRe = /var\(\s*(--[a-zA-Z][\w-]*)/g;
const defRe = definedByCssOrTs;

const importEdgeRe = /(?:from\s*|import\s*\(\s*|import\s+)["'](\.[^"']+)["']/g;
/* R4：CSS 聚合器（@import 链）。widget.css = 8 个组件分片的 @import 清单，
   widget-window.css = 窗口清单（再套一层）。CSS 文件也要入队才知道它
   @import 了谁——否则分片里的 token / @keyframes 引用从「按窗对账」里蒸发。 */
const cssImportEdgeRe = /@import\s+(?:url\(\s*)?["'](\.[^"']+)["']/g;

/** 注释剥离（CSS：块注释；TS：整行行注释；HTML：<!-- -->）。保持等长以便行号
    不漂移。**故意不剥 TS 的块注释之外的行内注释**（历史口径，收紧会改变
    判定边界，不在本次迁移范围内）。 */
function stripComments(src, isCss) {
  let s = src.replace(/\/\*[\s\S]*?\*\//g, " ");
  if (!isCss) {
    s = s.replace(/^[ \t]*\/\/[^\n]*$/gm, " ");
    s = s.replace(/<!--[\s\S]*?-->/g, " ");
  }
  return s;
}

/* T-11：index.html 窗型 → main.tsx windowCssReady 分支的显式映射表。
   维护口径：kind/条件描述与 main.tsx 三元分支一一对应；css 列表 = 该分支
   动态 import 的样式文件（写成 main.tsx 里的原始 specifier，脚本自检会
   校验「main.tsx 动态 CSS import 集 == 本表并集」——分支改动而不更新本表
   会直接失败，按报错指路回这里增删）。 */
const INDEX_WINDOW_BRANCHES = [
  {
    kind: "settings",
    cond: 'window.location.hash === "#/settings"',
    css: ["./styles/settings.css", "./styles/feature-views.css"] // T-1：feature-views 随设置窗加载
  },
  {
    kind: "widget",
    cond: 'resolveWindowKind() === "widget"',
    /* R4：桌面层样式改由窗口清单聚合——widget.css（组件分片）→
       widget-anim.css（effects）→ feature-*（分片/清单条数与顺序见
       check-css-layers.mjs 的 COMPONENT_PARTS / WINDOW_MANIFEST），顺序即层叠。
       分支 CSS 集合 = 本列表 @import 的传递闭包（见 branchStyleClosure）。 */
    css: ["./styles/widget-window.css"]
  },
  {
    kind: "quick-note",
    cond: 'window.location.hash === "#quick-note"——瞬时速记窗，单独取桌面层 panels 分片',
    css: ["./styles/widget/panels.css"]
  }
];

const kfDefRe = /@keyframes\s+([\w-]+)/g;

/* ── P3-24：@keyframes 引用可达性对账 ──
   animation 简写 / animation-name 的值按「括号深度 0 的逗号与空白」切词，
   滤掉时长/缓动/方向/次数/填充/状态关键字与含括号的 var()/calc() 片段
   （静态不可解析，视作无名引用跳过），剩下的自定义标识即动画名。TS 侧
   仅字符串字面量形态（style 对象 animation: "x 1s …"）可静态解析，同口径。 */
const ANIM_KEYWORDS = new Set([
  "none",
  "normal",
  "reverse",
  "alternate",
  "alternate-reverse",
  "infinite",
  "forwards",
  "backwards",
  "both",
  "running",
  "paused",
  "ease",
  "ease-in",
  "ease-out",
  "ease-in-out",
  "linear",
  "step-start",
  "step-end",
  "initial",
  "inherit",
  "unset",
  "revert"
]);
function animNames(value) {
  const names = [];
  let part = "";
  let depth = 0;
  for (const ch of value) {
    if (ch === "(") depth++;
    if (ch === ")") depth = Math.max(0, depth - 1);
    if (depth === 0 && (ch === "," || /\s/.test(ch))) {
      if (part) names.push(part);
      part = "";
    } else part += ch;
  }
  if (part) names.push(part);
  return names.filter((t) => /^[A-Za-z_][\w-]*$/.test(t) && !ANIM_KEYWORDS.has(t));
}

/* Q-26a：类名死代码 ALLOWLIST（确需豁免的类在此登记并写明理由）。 */
const CSS_CLASS_ALLOWLIST = {
  // "类名": "豁免理由（或：待查——何种疑似动态构造/外部消费）",
};

/* Q-26b：z-index ≥1000 的数值字面量必须走 var(--z-*) 令牌。 */
/* §3.7：dist-audit / out / tmp 是本机历史审查与构建产物（gitignored），此前
   只排 dist，死声明清单会混入旧构建的 CSS，再被源码里的动态类名构造器遮蔽。 */
const EXCLUDED_DIRS = new Set([
  "node_modules",
  "dist",
  "dist-audit",
  "out",
  "tmp",
  "coverage",
  "scripts",
  "target",
  ".git",
  ".mimosa"
]);

/* EN-N2（第九轮审查）：简写→长写集合展开。fa0971a 红项（EN-9）暴露的对账
   盲区：A 文件 `border: 0` 与 B 文件 `border-color: var(--x)` 是同一视觉属性
   族的两个写法，但属性名不同 → 棘轮视为互不相干的两个键，「简写压制长写」
   的死声明家族从此不可见。展开后两者落入同一键（简写侧以全文参与比较）即可
   对账；仅覆盖高频碰撞族，不做分量解析——棘轮只判「同键跨文件多值」。 */
const SHORTHAND_LONGS = {
  border: ["border-width", "border-style", "border-color"],
  "border-top": ["border-top-width", "border-top-style", "border-top-color"],
  "border-right": ["border-right-width", "border-right-style", "border-right-color"],
  "border-bottom": ["border-bottom-width", "border-bottom-style", "border-bottom-color"],
  "border-left": ["border-left-width", "border-left-style", "border-left-color"],
  background: ["background-color", "background-image"],
  margin: ["margin-top", "margin-right", "margin-bottom", "margin-left"],
  padding: ["padding-top", "padding-right", "padding-bottom", "padding-left"],
  inset: ["top", "right", "bottom", "left"],
  flex: ["flex-grow", "flex-shrink", "flex-basis"],
  gap: ["row-gap", "column-gap"]
};

/**
 * 属性 → 「记账组」：简写与它的长写归同一组。
 *
 * R2-4（2026-11-07 架构审查 #3）：死声明键此前是 `selector | property`，而
 * `padding` 会展开成 4 条长写，于是一处真实冲突（`padding` 对 `padding-top`）
 * 被记成 5 条基线键，194 条里 69 条是这种重复记账。键改成按组聚合后，一处
 * 冲突只欠一条债，基线的每条都能回答「该删哪一侧」。
 *
 * 组内签名保留全部 `prop=value`（排序后拼接），所以「同文件既有 padding 又有
 * padding-top」这类合法组合不会被误判为冲突——只有**跨文件签名不同**才算。
 */
const PROP_GROUP = new Map();
for (const [short, longs] of Object.entries(SHORTHAND_LONGS)) {
  PROP_GROUP.set(short, short);
  for (const long of longs) PROP_GROUP.set(long, short);
}
const groupOf = (prop) => PROP_GROUP.get(prop) ?? prop;

/**
 * 按**顶层**逗号切选择器列表。
 *
 * R2-4（2026-11-07 架构审查 #3）：此前用 `head.split(",")`，把
 * `:is(.a, .b, .c)` / `:where(...)` 内部的分隔符也当成了选择器边界，于是
 * 194 条死声明基线里有 57 条是切碎的残片（`:is(.a` / `.c)`），最极端一条
 * 背后是 74 个不同选择器。残片永远不可能与另一侧的选择器文本相等，等于
 * 让这批规则永久逃出对账——「一个规则一个家」的判据也就失效了。
 *
 * 括号与方括号都要配平（`:is()` / `:not()` / `[data-x="a,b"]`），引号内的
 * 逗号不算分隔符。
 */
export function splitSelectors(head) {
  const out = [];
  let depth = 0;
  let quote = null;
  let cur = "";
  for (const ch of head) {
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "(" || ch === "[") depth += 1;
    else if (ch === ")" || ch === "]") depth = Math.max(0, depth - 1);
    if (ch === "," && depth === 0) {
      out.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.replace(/\s+/g, " ").trim()).filter(Boolean);
}

/** 极简规则解析：剥注释 → 跳过 @keyframes/@property 块 → 顶层与 @media
    内规则逐条取 selector 与 `prop: value` 声明（value 压空白后比较）。 */
function* iterRules(css) {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  let i = 0;
  /* 注意：block 是普通函数（返回闭括号下标）——配平走 source.mjs 的
     matchDelimiter（唯一实现），返回值仍是「闭括号下标」语义。 */
  function block(from) {
    return matchDelimiter(text, from, "ts");
  }
  while (i < text.length) {
    const open = text.indexOf("{", i);
    if (open < 0) break;
    const head = text.slice(i, open).trim();
    const close = block(open);
    if (close < 0) break;
    const body = text.slice(open + 1, close);
    if (!/^@keyframes|^@property/.test(head)) {
      if (/^@media/.test(head)) yield* iterRules(body);
      else {
        for (const s of splitSelectors(head)) {
          for (const dm of body.matchAll(/(^|[;\s{])([-\w]+)\s*:\s*([^;{}]+)/g)) {
            const prop = dm[2].toLowerCase();
            if (prop.startsWith("--")) continue; // token 定义走第一段对账
            const val = dm[3].replace(/\s+/g, " ").trim();
            yield `${s} | ${groupOf(prop)} | ${prop}=${val}`;
            for (const long of SHORTHAND_LONGS[prop] ?? []) yield `${s} | ${groupOf(long)} | ${long}=${val}`;
          }
        }
      }
    }
    i = close + 1;
  }
}

export function scan(root, { argv = [] } = {}) {
  const srcDir = join(root, "src");
  // src 下 css / tsx / html（跳过点开头目录；排除集交给 walk 的 DEFAULT_SKIP）。
  const files = walk(srcDir, {
    ext: [".css", ".ts", ".tsx", ".html"],
    skip: (p) => basename(p).startsWith(".")
  });
  for (const f of ["index.html", "taskbar-net.html"]) files.push(join(root, f));

  const violations = [];
  const advisories = [];
  const defined = new Set();
  const refs = []; // { token, file, line }

  for (const file of files) {
    let src = readFileSync(file, "utf8");
    const relPath = rel(root, file);
    // 剥注释再对账：注释里提到 var(--x)（如「原 var(--panel) 从未定义」的
    // 既有修法注记）不是引用；注释掉的声明也不是定义。
    src = stripComments(src, file.endsWith(".css"));
    for (const m of src.matchAll(defRe)) defined.add(m[1]);
    for (const m of src.matchAll(propRe)) defined.add(m[1]);
    for (const m of src.matchAll(setPropRe)) defined.add(m[1]);
    for (const m of src.matchAll(objKeyRe)) defined.add(m[1]);
    for (const m of src.matchAll(keyAssignRe)) defined.add(m[1]);
    for (const m of src.matchAll(refRe)) {
      // N-21：记录该引用是否带 fallback（var(--x, val)）——入口闭包段降级用。
      const after = src.slice(m.index + m[0].length, m.index + m[0].length + 40);
      refs.push({
        token: m[1],
        file: relPath,
        line: lineOf(src, m.index),
        fallback: /^\s*,/.test(after)
      });
    }
  }

  const missing = refs.filter((r) => !defined.has(r.token));
  if (missing.length !== 0) {
    const byToken = new Map();
    for (const r of missing) {
      if (!byToken.has(r.token)) byToken.set(r.token, []);
      byToken.get(r.token).push(`  ${r.file}:${r.line}`);
    }
    const lines = [`check-css-tokens：${missing.length} 处引用了未定义 token（${byToken.size} 个）：`];
    for (const [token, spots] of byToken) {
      lines.push(`  ${token}`);
      for (const s of spots) lines.push(s);
    }
    return { violations: [lines.join("\n")] };
  }

  /* ══ N-21 / T-11 / P3-24：入口闭包可达性对账 ══
     vite.config.ts 的 5 个 html 入口各自打包独立 CSS/TS 图——引用本窗闭包
     里没有的 token / keyframes 时，全仓「有定义」不代表本窗运行时有。
     构建每个入口（index.html 再按窗型细分）的「TS import 闭包 → CSS 文件
     集」，按文件归属闭包集对账。 */

  /** 相对 import 的模块解析（仅仓库内相对路径；node_modules 跳过）。 */
  function resolveImport(fromFile, spec) {
    const base = resolve(dirname(fromFile), spec);
    const cands = [
      base,
      `${base}.ts`,
      `${base}.tsx`,
      `${base}.css`,
      `${base}.js`,
      `${base}.mjs`,
      join(base, "index.ts"),
      join(base, "index.tsx")
    ];
    for (const c of cands) if (existsSync(c) && statSync(c).isFile()) return c;
    return null;
  }

  function cssImportsOf(file) {
    const src = stripComments(readFileSync(file, "utf8"), false);
    const out = [];
    for (const m of src.matchAll(cssImportEdgeRe)) {
      const r = resolveImport(file, m[1]);
      if (r && r.endsWith(".css")) out.push(r);
    }
    return out;
  }

  /** 收集 entry 起点的 TS/TSX 闭包与其中的 CSS 文件。
     ts 集只含脚本文件——CSS 文件只进 css 集（T-11 复查修正：此前 seen 把
     css 也一并收进 ts 集，三窗共用 full.ts 时分支 CSS 会经 ts 集泄回每个
     子闭包，拆分形同虚设；且 [css, ts] 拼接会让 css 引用被重复对账）。 */
  function entryClosure(entryMain) {
    const seen = new Set([entryMain]);
    const queue = [entryMain];
    const css = new Set();
    while (queue.length > 0) {
      const f = queue.pop();
      const src = stripComments(readFileSync(f, "utf8"), false);
      if (f.endsWith(".css")) {
        for (const r of cssImportsOf(f)) {
          if (seen.has(r)) continue;
          seen.add(r);
          css.add(r);
          queue.push(r); // 继续跟下一层 @import
        }
        continue;
      }
      for (const m of src.matchAll(importEdgeRe)) {
        const r = resolveImport(f, m[1]);
        if (!r || seen.has(r)) continue;
        seen.add(r);
        if (r.endsWith(".css")) {
          css.add(r);
          queue.push(r); // 聚合器：跟进 @import 链
        } else if (/\.(tsx?|js|mjs)$/.test(r)) queue.push(r);
      }
    }
    const ts = new Set([...seen].filter((f) => /\.(tsx?|js|mjs)$/.test(f)));
    return { ts, css };
  }

  const htmlEntries = readdirSync(root).filter((n) => n.endsWith(".html"));
  const closures = []; // { label, css:Set(abs), ts:Set(abs) }
  let indexMain = null;
  for (const html of htmlEntries) {
    const src = readFileSync(join(root, html), "utf8");
    const m = /<script[^>]+src=["']([^"']+)["']/.exec(src);
    if (!m) continue;
    /* html 里的 script src 是 vite 形态的根绝对 URL（/src/main.tsx）——直接
       resolve 会被当文件系统绝对路径（Windows 上落到当前盘根 E:\src\…），
       existsSync 恒 false，入口被静默跳过（T-11 复查时发现：N-21 段在
       Windows 上从未真实跑过，末行「5 个入口全部可达」数的是跳过前的清单
       长度）。先剥前导斜杠按仓库根 join。 */
    const mainSpec = m[1].replace(/^\//, "");
    const main = join(root, mainSpec);
    if (!existsSync(main)) continue; // vite 无关的占位 html（如 fullscreen 调试用）跳过
    if (html === "index.html") {
      indexMain = main;
      continue; // index.html 按窗型拆分，见下方
    }
    const { ts, css } = entryClosure(main);
    closures.push({ label: html, ts, css });
  }
  if (indexMain !== null) {
    /* index.html 子闭包（T-11）：共享面 = 完整闭包减去三窗分支专属 CSS
       （含全部懒 chunk 自带的组件 CSS——rb.css / feature-dock.css 等，它们
       随组件 chunk 在运行时按窗加载，静态图无法归属，按共享处理）；分支面
       = 映射表 css。TS 闭包三窗共用完整图（React 树运行时分叉，懒 chunk
       无法静态归属——TS 侧引用实际按三窗并集对账，收紧面是分支 CSS）。 */
    const full = entryClosure(indexMain);
    const branchSpecs = new Set(INDEX_WINDOW_BRANCHES.flatMap((b) => b.css));
    const mainSrc = stripComments(readFileSync(indexMain, "utf8"), false);
    const dynamicCss = new Set([...mainSrc.matchAll(/import\(\s*(["'])(\.[^"']*\.css)\1\s*\)/g)].map((m) => m[2]));
    const drift = [...dynamicCss].filter((s) => !branchSpecs.has(s));
    const stale = [...branchSpecs].filter((s) => !dynamicCss.has(s));
    if (drift.length > 0 || stale.length > 0) {
      return {
        violations: [
          `check-css-tokens[entry]: INDEX_WINDOW_BRANCHES 映射表与 main.tsx 的动态 CSS import 漂移——` +
            `main.tsx 新增了 ${JSON.stringify(drift)} / 表格残留 ${JSON.stringify(stale)}。` +
            `请同步 scripts/check-css-tokens.mjs 的 INDEX_WINDOW_BRANCHES（口径见该表头注）。`
        ]
      };
    }
    const branchAbs = new Set();
    for (const spec of branchSpecs) {
      const abs = resolveImport(indexMain, spec);
      if (!abs) {
        return { violations: [`check-css-tokens[entry]: INDEX_WINDOW_BRANCHES 条目解析失败：${spec}`] };
      }
      branchAbs.add(abs);
    }
    /* R4：分支 CSS 集合 = 清单文件 + @import 传递闭包。聚合器把「窗口专属」
       表达成一条 @import 链，只把清单本身算作分支会让组件分片样式漏回共享面，
       设置窗闭包据此放行本该拦下的跨窗 token 引用（少报）。 */
    const styleClosure = (rootAbs) => {
      const out = new Set();
      const stack = [rootAbs];
      while (stack.length > 0) {
        const f = stack.pop();
        if (out.has(f) || !f.endsWith(".css")) continue;
        out.add(f);
        for (const r of cssImportsOf(f)) if (!out.has(r)) stack.push(r);
      }
      return out;
    };
    const branchStyles = INDEX_WINDOW_BRANCHES.map((b) => {
      const set = new Set();
      for (const s of b.css) {
        const abs = resolveImport(indexMain, s);
        for (const f of styleClosure(abs)) set.add(f);
      }
      return set;
    });
    const branchAll = new Set(branchStyles.flatMap((s) => [...s]));
    const sharedCss = [...full.css].filter((f) => !branchAll.has(f));
    INDEX_WINDOW_BRANCHES.forEach((b, i) => {
      closures.push({
        label: `index.html[${b.kind}]`,
        ts: full.ts,
        css: new Set([...sharedCss, ...branchStyles[i]])
      });
    });
  }

  /* 逐闭包收集 token / keyframes 定义集（闭包标签 → Set）。 */
  const closureTokenDefs = new Map();
  const closureKfDefs = new Map();
  for (const c of closures) {
    const tdefs = new Set();
    const kdefs = new Set();
    for (const f of c.css) {
      const s = stripComments(readFileSync(f, "utf8"), true);
      for (const m of s.matchAll(defRe)) tdefs.add(m[1]);
      for (const m of s.matchAll(propRe)) tdefs.add(m[1]);
      for (const m of s.matchAll(kfDefRe)) kdefs.add(m[1]);
    }
    for (const f of c.ts) {
      const s = stripComments(readFileSync(f, "utf8"), false);
      for (const m of s.matchAll(setPropRe)) tdefs.add(m[1]);
      for (const m of s.matchAll(objKeyRe)) tdefs.add(m[1]);
      for (const m of s.matchAll(keyAssignRe)) tdefs.add(m[1]);
    }
    closureTokenDefs.set(c.label, tdefs);
    closureKfDefs.set(c.label, kdefs);
  }

  /* 文件（相对路径）→ 出现于哪些闭包（归属集），并集对账的查表底座。 */
  const fileClosures = new Map();
  const relOf = (abs) => rel(root, abs);
  for (const c of closures) {
    for (const f of [...c.css, ...c.ts]) {
      const relPath = relOf(f);
      if (!fileClosures.has(relPath)) fileClosures.set(relPath, new Set());
      fileClosures.get(relPath).add(c.label);
    }
  }

  /* ── token 可达性对账（按文件归属闭包集的并集）── */
  let hardFail = 0;
  const softWarn = [];
  const hardFailMsgs = [];
  for (const r of refs) {
    const labels = fileClosures.get(r.file);
    if (!labels) continue; // 不在任何入口闭包里的文件（孤立/仅测试用）无从判窗
    const reachable = [...labels].some((l) => closureTokenDefs.get(l).has(r.token));
    if (reachable || !defined.has(r.token)) continue; // 全局缺失第一段已拦
    const msg = `${r.file}:${r.line} var(${r.token}) —— 归属闭包 [${[...labels].join("、")}] 内不可达`;
    if (r.fallback) softWarn.push(`${msg}（带 fallback，恒吃回退值——若属动效令牌，速度档对本窗失效）`);
    else {
      hardFailMsgs.push(`check-css-tokens[entry]: ${msg}，整条声明运行时 unset（N-6 形态）`);
      hardFail++;
    }
  }

  const kfRefs = []; // { name, file, line }
  const animDeclRe = /(?<![\w-])animation(?:-name)?\s*:\s*([^;}]+)/g;
  for (const file of files) {
    const isCss = file.endsWith(".css");
    const src = stripComments(readFileSync(file, "utf8"), isCss);
    for (const m of src.matchAll(animDeclRe)) {
      // TS 侧只认引号字符串字面量（style 对象值）；其余（变量、拼接）静态不可解析，跳过。
      const value = isCss ? m[1] : (/["']([^"']*)["']/.exec(m[1]) || [])[1];
      if (value === undefined) continue;
      for (const name of animNames(value)) {
        kfRefs.push({ name, file: relOf(file), line: lineOf(src, m.index) });
      }
    }
  }
  const kfFailMsgs = [];
  for (const r of kfRefs) {
    const labels = fileClosures.get(r.file);
    if (!labels) continue;
    const reachable = [...labels].some((l) => closureKfDefs.get(l).has(r.name));
    if (reachable) continue;
    kfFailMsgs.push(
      `check-css-tokens[keyframes]: ${r.file}:${r.line} animation: ${r.name} —— 归属闭包 [${[...labels].join("、")}] 内无 @keyframes 定义，动画静默不播（P3-24）`
    );
    hardFail++;
  }

  /* ══ Q-26a（2026-10-08 审查第四轮）：类名死代码对账 ══
     背景：时钟自搓弹层 / applauncher / 日历旧版等 ~500 行死 CSS（组件已删或
     退役）在此前 8 道样式门禁下绿灯存活多轮——既有门禁只对账 token /
     keyframes / 过渡基线，不管类名死活。口径：
     - 定义收集：全仓 CSS（排除 node_modules/dist/coverage/scripts/target/.git/
       .mimosa 与点开头目录）选择器位置的 .class 标记。CSS 内的出现一律不视为
       「消费」——CSS 不能给元素挂类，:is() 列表成员 / 复合选择器同样是样式
       书写侧；消费语料 = ts / tsx / html / rs（剥注释，防组件里「已删除」
       类名注记把死类误保活）。
     - 判死：类名 C 在语料中以完整类名出现 0 次（边界 = 相邻字符均非
       [\w-]，故 deadline-list 不会被 deadline-list-item 的使用保活），且不
       存在 C 的任意连字符前缀 P 使语料含 `P-${`（模板字符串动态构造器——
       如 BluetoothWidget 的 `bt-${layout}` 之于 .bt-ring-* 族、fx.tsx 的
       `fx-${mode}` 之于 .fx-* 族；宁可漏报不可误报）。
       X-20①②（2026-10-08 第五轮）：构造器豁免有两个漏报面收口——
       ① 前缀遮蔽：命中构造器会静默豁免同前缀的全部类，死类混入其中不可见
         （实证：bt-${layout} 使已死的 .bt-refresh 族逃过对账）——现降级输出
         年审清单（console.warn，不阻断）；
       ② 子串无左边界：corpus.includes(`P-${`) 会命中更长标识符的尾巴
         （tm-thumb-${id} 含 b-${，会误豁免 .b-* 族）——现要求构造器首字符
         前不得是 [\w-]。
     - 取舍声明（X-20③，不改变行为）：对账基于纯文本语料，通用词类名
       （.done / .active / .selected 等）会被 TS 侧同名标识符（const done
       = …、字段 active: …）误判为消费——与构造器豁免同为「宁可漏报不可
       误报」方向的已知取舍，此类死类靠年审清单人工核对，不在本门禁收口。
     - ALLOWLIST：确需豁免的类在此登记并写明理由；「待查」表示疑似死但
       证据不足，留待后续人工复核。 */
  const gateCssFiles = []; // 全仓 CSS（类定义 + z-index 扫描面）
  const corpusFiles = []; // ts/tsx/html/rs 消费语料
  (function walkRepo(dir) {
    for (const name of readdirSync(dir)) {
      if (EXCLUDED_DIRS.has(name) || name.startsWith(".")) continue;
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walkRepo(p);
      else if (name.endsWith(".css")) gateCssFiles.push(p);
      else if (/\.(tsx?|html|rs)$/.test(name)) corpusFiles.push(p);
    }
  })(root);

  /* 类名提取：剥注释、剥 url(...) 内容（防字体/图标文件名 `xxx.woff2` 被
     `\.字母` 误捕），再匹配选择器位置的 .class 标记。 */
  const classDefRe = /\.([a-zA-Z_][\w-]*)/g;
  const classDefs = new Map(); // 类名 → 首个定义位置 "file:line"
  const zIndexRaw = []; // { file, line, value }
  const zRe = /z-index\s*:\s*(\d+)/g;
  for (const f of gateCssFiles) {
    const stripped = stripComments(readFileSync(f, "utf8"), true).replace(/url\([^)]*\)/g, "url()");
    for (const m of stripped.matchAll(classDefRe)) {
      if (!classDefs.has(m[1])) {
        classDefs.set(m[1], `${relOf(f)}:${lineOf(stripped, m.index)}`);
      }
    }
    for (const m of stripped.matchAll(zRe)) {
      zIndexRaw.push({ file: relOf(f), line: lineOf(stripped, m.index), value: parseInt(m[1], 10) });
    }
  }

  let corpus = "";
  for (const f of corpusFiles) corpus += stripComments(readFileSync(f, "utf8"), f.endsWith(".css")) + "\n";

  /** 语料中是否存在该类名的「完整类名」出现（相邻字符均非 [\w-]）。 */
  function classUsedInCorpus(name) {
    return new RegExp(`(?<![\\w-])${name}(?![\\w-])`).test(corpus);
  }

  /** 语料中是否存在 `前缀-${` 动态构造器（返回命中的前缀，未命中返回 null）。
      X-20②：前缀匹配加左边界——构造器首字符前不得是 [\w-]，否则更长标识符
      的尾巴也算命中（tm-thumb-${id} 含 b-${，会误豁免 .b-* 族）。类名字符集
      [\w-] 在正则中无元字符，前缀可直接拼接；lookbehind 与上文 animDeclRe
      同一用法（Node 18+）。 */
  function dynamicClassCtor(name) {
    for (let i = name.indexOf("-"); i > 0; i = name.indexOf("-", i + 1)) {
      const prefix = name.slice(0, i);
      if (new RegExp(`(?<![\\w-])${prefix}-\\$\\{`).test(corpus)) return prefix;
    }
    return null;
  }

  const deadClasses = [];
  /* X-20①：仅因构造器豁免而未判死的类——前缀遮蔽的年审清单（不阻断）。 */
  const ctorShadowedClasses = [];
  for (const [name, spot] of classDefs) {
    if (name in CSS_CLASS_ALLOWLIST) continue;
    if (classUsedInCorpus(name)) continue;
    const ctor = dynamicClassCtor(name);
    if (ctor !== null) {
      ctorShadowedClasses.push(`${name}（定义于 ${spot}，被 \`${ctor}-\${\` 遮蔽）`);
      continue;
    }
    deadClasses.push(`${name}（定义于 ${spot}）`);
  }
  const zViolations = zIndexRaw.filter((z) => z.value >= 1000).map((z) => `${z.file}:${z.line} z-index:${z.value}`);

  let classGateFail = false;
  if (deadClasses.length > 0) {
    violations.push(
      `check-css-tokens[classes]: ${deadClasses.length} 个类名在全仓 ts/tsx/html/rs 语料（含「前缀-\${」动态构造器）中 0 消费——` +
        `疑似死 CSS（Q-26a）。确认后删除，或确有外部消费/动态构造则登记 CSS_CLASS_ALLOWLIST 并写明理由：\n` +
        deadClasses.map((d) => `  ${d}`).join("\n")
    );
    classGateFail = true;
  }
  if (zViolations.length > 0) {
    violations.push(
      `check-css-tokens[z-index]: ${zViolations.length} 处数值 z-index ≥1000 未走 var(--z-*) 令牌（Q-26b，防回归）：\n` +
        zViolations.map((z) => `  ${z}`).join("\n")
    );
    classGateFail = true;
  }
  /* X-20①：前缀遮蔽年审清单——这些类名 0 直接消费，仅因同前缀构造器被豁免
     （构造器会遮蔽同前缀的全部类，死类混入其中静态不可分）。不阻断；年审时
     逐个人工核对是否真被动态构造。 */
  if (ctorShadowedClasses.length > 0) {
    advisories.push(
      `check-css-tokens[classes]: ${ctorShadowedClasses.length} 个类名仅因「前缀-\${」动态构造器豁免而未判死（Q-26a 年审清单，X-20①，不阻断）：\n` +
        ctorShadowedClasses.map((c) => `  ${c}`).join("\n")
    );
  }
  if (classGateFail) return { violations, advisories };

  /* ── 汇总输出：逐闭包对账行 + 终态 ── */
  console.log(
    `check-css-tokens[entry]: ${closures.length} 个入口闭包对账（index.html 拆 ${INDEX_WINDOW_BRANCHES.length} 窗型）：`
  );
  for (const c of closures) {
    const cssExclusive = [...c.css].filter((f) => fileClosures.get(relOf(f)).size === 1).length;
    const refCount = refs.filter((r) => fileClosures.get(r.file)?.has(c.label)).length;
    const kfCount = kfRefs.filter((r) => fileClosures.get(r.file)?.has(c.label)).length;
    console.log(
      `  ${c.label}：css ${c.css.size} 个（分支独占 ${cssExclusive}）、var() 引用 ${refCount} 处、@keyframes 引用 ${kfCount} 处`
    );
  }
  if (softWarn.length > 0) {
    advisories.push(
      `check-css-tokens[entry]: ${softWarn.length} 处「归属闭包不可达但带 fallback」的降级引用（不阻断；多为有意兜底）：\n` +
        softWarn.map((s) => `  ${s}`).join("\n")
    );
  }
  if (hardFail > 0) {
    violations.push(
      [...hardFailMsgs, ...kfFailMsgs].join("\n") +
        `\ncheck-css-tokens[entry]: ${hardFail} 处闭包不可达的硬失败（把定义文件加入该入口加载面，或补 fallback；keyframes 则需挪定义或挪引用）`
    );
    return { violations, advisories };
  }

  console.log(
    `check-css-tokens 通过：${refs.length} 处 var() 引用全部有定义（token ${defined.size} 个）；` +
      `入口闭包对账 ${closures.length} 个（含 index.html 拆窗型）全部可达，@keyframes 引用 ${kfRefs.length} 处全部本闭包可达` +
      `${softWarn.length > 0 ? `（另有 ${softWarn.length} 处带 fallback 的降级引用已告警）` : ""}；` +
      `类名死代码对账 ${classDefs.size} 个定义全部有消费或命中动态构造器/ALLOWLIST（Q-26a）` +
      `${ctorShadowedClasses.length > 0 ? `，其中 ${ctorShadowedClasses.length} 个被构造器遮蔽已列年审清单（X-20①）` : ""}；` +
      `数值 z-index ≥1000 为 0 处（Q-26b）。`
  );

  /* ── I3 global.css 单入口规则候选（advisory，不阻断）──
     R2-4（2026-11-07 架构审查 #3）：global.css 是 base 层，所有入口都加载，但其中
     一部分选择器的渲染者只在一个入口。搬迁到 settings.css / widget 分片会改变层叠
     顺序（base → window），凡是「base 版 vs window 版同选择器」的现存冲突，赢家会
     反转——先清跨文件异值基线，再搬文件。所以这里只报告，不阻断。
     清单与前置条件见 docs/css-ownership.md §4。 */
  {
    const globalPath = join(srcDir, "styles", "global.css");
    if (existsSync(globalPath)) {
      const gsrc = stripComments(readFileSync(globalPath, "utf8"), true);
      const gclasses = new Set([...gsrc.matchAll(/\.([a-zA-Z][\w-]*)/g)].map((m) => m[1]));
      const onlySettings = new Set();
      const onlyWidget = new Set();
      /* `shared`：在 features/ 与 widget/ 之外的 TSX（src/components、src/app、
         共享 hooks）里也出现的类名——它们不是「单入口」，别算进候选。 */
      const shared = new Set();
      for (const f of files) {
        if (!/\.tsx?$/.test(f)) continue;
        const relF = rel(root, f);
        const isSettings = relF.startsWith("src/features/");
        const isWidget = relF.startsWith("src/widget/");
        const seen = new Set();
        for (const m of readFileSync(f, "utf8").matchAll(/[A-Za-z_][\w-]*/g)) {
          const tok = m[0];
          if (seen.has(tok) || !gclasses.has(tok)) continue;
          seen.add(tok);
          if (isSettings) onlySettings.add(tok);
          else if (isWidget) onlyWidget.add(tok);
          else shared.add(tok);
        }
      }
      for (const c of [...shared]) {
        onlySettings.delete(c);
        onlyWidget.delete(c);
      }
      let both = 0;
      for (const c of [...onlySettings]) {
        if (onlyWidget.has(c)) {
          onlySettings.delete(c);
          onlyWidget.delete(c);
          both += 1;
        }
      }
      advisories.push(
        `global.css 单入口规则候选：仅设置页引用 ${onlySettings.size} 个类名、仅桌面层 ` +
          `${onlyWidget.size} 个、两处共用 ${both} 个（搬迁前置条件见 docs/css-ownership.md §4）`
      );
    }
  }

  /* ═══ CS-5 附带（第八轮审查）：跨文件「同选择器同属性异值」死声明对账 ═══
     同一 (selector, property) 在 ≥2 个 CSS 文件声明且值不同时，先加载文件的
     声明大概率被后位/高特异度压制为死声明（CS-1/CS-5 家族、ZV-1「修复落在
     死声明上」的温床）。静态无法判定加载顺序与宿主窗分布，用棘轮基线收敛：
     现存分歧入基线（scripts/css-dead-decl-baseline.json，CS-5(a)/(c) 家族
     已墓碑锚定），**新增分歧即失败**。

     FL-03（2026-10-24 全局审查）：棘轮此前可以用一条命令原地放宽——
     `--update-baseline` 把当前全部键整体写回（含本次新增违规），`stale` 只
     console.warn 不阻断，于是「基线只增不减」，红灯一次命令即永久转绿，
     212 条的 css-dead-decl 基线就是这么长起来的。现在：
       · `--update-baseline` 只能写 **current ∩ baseline** 的子集（收缩）；
         任何不在基线里的当前键（= 本次新增分歧）**拒写**并以 exit 1 要求
         人工处理（删被压制侧，或确认两窗分布合法后手动把键加进基线文件，
         并在提交信息里说明理由）。
       · `stale`（基线键已不再分歧）从 warn 升级为 exit 1：清理完死声明必须
         当场收缩基线，否则棘轮会被「清理了但基线留着」慢慢掏空。
       · 首次建立基线走 `--init-baseline`（唯一允许「无中生有」的入口）；
         基线文件缺失时 `--update-baseline` 直接失败，不再静默重建。
       · `--list-dead-decls` 按文件打印可读清单（每条含本方值与对手文件/值），
         用来决定「删哪一侧」，见 FL-04。 */
  {
    const baselinePath = join(root, "scripts", "css-dead-decl-baseline.json");
    const cssOnly = files.filter((f) => f.endsWith(".css"));
    /** key(sel|prop) → Map(value → Set(file))；仅保留跨文件异值键。 */
    const divergent = new Map();
    {
      const byKey = new Map();
      for (const f of cssOnly) {
        const relF = rel(root, f);
        const seenHere = new Map(); // 同文件同 key 的声明集合（@media 变体各自入集合）
        for (const rec of iterRules(readFileSync(f, "utf8"))) {
          const parts = rec.split(" | ");
          const key = `${parts[0]} | ${parts[1]}`;
          let sigs = seenHere.get(key);
          if (!sigs) seenHere.set(key, (sigs = new Set()));
          sigs.add(parts[2]);
        }
        for (const [key, sigs] of seenHere) {
          /* 同文件同组的多条声明合成一个签名：`padding=6px; padding-top=6px`。
             跨文件只有签名不同才算分歧，避免「简写 vs 长写」被记成多条债。 */
          const v = [...sigs].sort().join("; ");
          {
            let m = byKey.get(key);
            if (!m) byKey.set(key, (m = new Map()));
            let fs = m.get(v);
            if (!fs) m.set(v, (fs = new Set()));
            fs.add(relF);
          }
        }
      }
      for (const [key, byValue] of byKey) {
        const filesWithValue = new Set();
        for (const fs of byValue.values()) for (const f of fs) filesWithValue.add(f);
        if (byValue.size > 1 && filesWithValue.size > 1) divergent.set(key, byValue);
      }
    }
    const updateBaseline = argv.includes("--update-baseline");
    const initBaseline = argv.includes("--init-baseline");
    const listMode = argv.includes("--list-dead-decls");
    const currentKeys = [...divergent.keys()].sort();
    /* 基线协议（读取 / 初始化 / 只收缩更新 / 比较新增）统一走
       scripts/lib/ratchet.mjs——死声明基线是键集合形状，键集合语义即
       「值为 1 的计数基线」。 */
    const currentSet = presenceMap(currentKeys);
    /** 一条基线键的可读明细：`值 @文件` 逐个并列。 */
    const renderKey = (k) =>
      `${k}  ${[...divergent.get(k).entries()].map(([v, fs]) => `${v} @${[...fs].join(",")}`).join("  ↔  ")}`;

    if (listMode) {
      /* FL-04：按**文件**分组打印（决定「删哪一侧」时要看的是「我改的这个文件里
         哪些声明是死的」）。同一键会在它参与的每个文件小节里出现一次——先加载的
         那份是被压制侧，后加载的这份是生效侧（加载顺序见 check-css-layers.mjs
         的 STATIC_ORDER / WINDOW_MANIFEST 契约表）。 */
      const baseMap = readBaseline(baselinePath, listCodec);
      const base = new Set(baseMap ? baseMap.keys() : []);
      const perFile = new Map();
      for (const [key, byValue] of divergent) {
        for (const [value, fileSet] of byValue) {
          for (const file of fileSet) {
            let list = perFile.get(file);
            if (!list) perFile.set(file, (list = []));
            // 对手侧只列**其它文件**的值（同文件 @media 变体不算对手，单列一句提示）。
            const others = [];
            let sameFileOthers = 0;
            for (const [v, fs] of byValue) {
              if (v === value) continue;
              const foreign = [...fs].filter((f) => f !== file);
              if (foreign.length === 0) sameFileOthers += 1;
              else others.push(`${foreign.join(",")}: ${v}`);
            }
            list.push({ key, value, others, sameFileOthers });
          }
        }
      }
      const filesSorted = [...perFile.keys()].sort();
      console.log(
        `check-css-tokens[dead-decl] 可读清单：${currentKeys.length} 条跨文件异值键，涉及 ${filesSorted.length} 个文件` +
          `（基线内 ${currentKeys.filter((k) => base.has(k)).length} 条 / 基线外 ${currentKeys.filter((k) => !base.has(k)).length} 条）`
      );
      console.log("  读法：每组是「本文件的值 ↔ 其它文件的值」；同权重选择器按加载顺序后者胜 → 先加载侧多为死声明。");
      console.log("  行首 `!` = 该键不在基线内（新增分歧，检查会红）；无标记 = 已在基线（历史存量）。");
      for (const file of filesSorted) {
        const rows = perFile.get(file);
        console.log(`\n── ${file}：${rows.length} 条 ──`);
        for (const row of rows) {
          const mark = base.has(row.key) ? " " : "!";
          const own = row.sameFileOthers > 0 ? `（另有同文件 ${row.sameFileOthers} 个异值，多页/多态变体）` : "";
          console.log(`  ${mark} ${row.key}`);
          console.log(`      ${row.value}${own}   ↔   ${row.others.join("  /  ")}`.slice(0, 240));
        }
      }
      console.log("\n  处置：删被压制侧并写明归属层；收缩基线跑 `--update-baseline`（只能减不能加）。");
      return {
        violations,
        advisories,
        okMessage: "check-css-tokens[dead-decl]: 只打印可读清单（--list-dead-decls），未做阻断判定"
      };
    } else if (updateBaseline) {
      const res = updateRatchet(baselinePath, currentSet, listCodec);
      if (res.reason === "missing") {
        violations.push(
          "check-css-tokens[dead-decl]：基线缺失/损坏——`--update-baseline` 只做收缩，不能无中生有；" +
            "首次建立基线请跑 `--init-baseline` 并人工逐条复核后提交"
        );
        return { violations, advisories };
      }
      if (res.reason === "grow") {
        violations.push(
          `check-css-tokens[dead-decl]：拒绝写基线——${res.fresh.length} 条**新增**跨文件异值不在基线内（棘轮只减不增）：\n` +
            res.fresh.map((e) => `  ${renderKey(e.key).slice(0, 180)}`).join("\n") +
            "\n  处置：删被压制侧（先看 `--list-dead-decls` 的分文件清单）；确认两窗分布合法时，手工把键加进 " +
            "scripts/css-dead-decl-baseline.json 并在提交信息里写明理由——`--update-baseline` 不接受新增键。"
        );
        return { violations, advisories };
      }
      console.warn(
        `check-css-tokens[dead-decl]：基线已收缩 ${res.baseline.size} → ${res.written} 条` +
          `（移出 ${res.baseline.size - res.written} 条已不再分歧的键；新增键一律拒写）`
      );
      return { violations, advisories, okMessage: "check-css-tokens: 基线已收缩（只减不增）" };
    } else if (initBaseline) {
      /* P2-30（FL-03 修复不完整）：`--init-baseline` 此前无条件把当前全部键写回并
         exit 0——红灯跑一次 `lint:tokens:init` 就永久转绿，棘轮被掏空。
         P3-25（2026-10-25 复审第二轮）：`--force` 这条后门也堵死——基线**文件**
         一旦存在，无论能否解析、带不带 --force，都不再允许重新初始化（损坏请
         先 `git checkout -- scripts/css-dead-decl-baseline.json` 恢复；要重建只能
         删文件并走评审）。只有「首次建立」这一个入口写全量键。 */
      const res = initRatchet(baselinePath, currentSet, listCodec);
      if (!res.ok) {
        violations.push(
          `check-css-tokens[dead-decl]：基线文件已存在（${res.parsed ? `${res.count} 条` : "内容损坏/不可解析"}），` +
            "拒绝对其重新初始化（P3-25：`--init-baseline --force` 也无效，棘轮只能收紧）。\n" +
            "  - 存量分歧已消失：跑 `--update-baseline`（只写 current ∩ baseline 的子集）；\n" +
            "  - 文件损坏：先 `git checkout -- scripts/css-dead-decl-baseline.json` 恢复；\n" +
            "  - 确需从零重建：删除基线文件并单独提 PR 说明理由（不要指望一条命令转绿）。"
        );
        return { violations, advisories };
      }
      console.warn(
        `check-css-tokens[dead-decl]：基线已**初始化**（${currentKeys.length} 条跨文件异值键入账）——` +
          "这是唯一允许一次写入全部当前键的入口，请逐条复核后提交，之后只能收缩"
      );
      return { violations, advisories, okMessage: "check-css-tokens: 基线已初始化（请逐条复核后提交）" };
    } else {
      const baseline = readBaseline(baselinePath, listCodec);
      if (!baseline) {
        violations.push(
          "check-css-tokens[dead-decl]：基线缺失/损坏，先跑 `node scripts/check-css-tokens.mjs --init-baseline` 生成并人工复核后提交"
        );
        return { violations, advisories };
      }
      const { fresh, stale } = diffRatchet(currentSet, baseline);
      if (fresh.length > 0) {
        violations.push(
          `check-css-tokens[dead-decl]：${fresh.length} 处**新增**跨文件「同选择器同属性异值」（先加载侧大概率是死声明，CS-1/ZV-1 温床）：\n` +
            fresh.map((e) => `  ${renderKey(e.key).slice(0, 180)}`).join("\n") +
            "\n  处置：删被压制侧（`--list-dead-decls` 看分文件清单）；确认两窗分布合法时手工把键加进基线并写明理由"
        );
        return { violations, advisories };
      }
      if (stale.length > 0) {
        /* FL-03：基线只减不增的另一半——清理完死声明必须当场收缩基线，否则
           「基线条目留着」会让下一次同类分歧悄悄回到基线内。 */
        violations.push(
          `check-css-tokens[dead-decl]：${stale.length} 条基线键已不再分歧——棘轮要求当场收缩：` +
            "跑 `node scripts/check-css-tokens.mjs --update-baseline`（只会写 current ∩ baseline 的子集）\n" +
            stale
              .slice(0, 20)
              .map((k) => `  - ${k}`)
              .join("\n") +
            (stale.length > 20 ? `\n  … 另有 ${stale.length - 20} 条` : "")
        );
        return { violations, advisories };
      }
      console.log(
        `check-css-tokens[dead-decl]：跨文件异值对账 ${currentKeys.length} 条全部在基线内（CS-5 棘轮），新增分歧即失败`
      );
    }
  }

  return {
    violations,
    advisories,
    okMessage:
      "check-css-tokens: 全部子检查通过（token 定义 / 入口闭包 / keyframes / 类名死代码 / z-index / 死声明棘轮）"
  };
}

mainGate({ id: "lint:tokens", root: repoRoot(import.meta.url), scan }, import.meta.url);
