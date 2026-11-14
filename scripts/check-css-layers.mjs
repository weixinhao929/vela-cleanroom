#!/usr/bin/env node
/* CSS 分层门禁（R4）。
 *
 * 契约（详见 src/styles/README.md）：
 *   tokens → base → component → effects → window
 *   - tokens/base：设计令牌、重置、桌面层根节点——所有窗口静态加载，必须最先。
 *   - component：组件自有盒模型/表面/排版——随组件或随窗口清单加载。
 *   - effects：动效（transition / @keyframes / 状态动画）——只写动效，不定义
 *     颜色/表面/字体/圆角/间距令牌（否则设计单源被动画层污染）。
 *   - window：按窗型动态加载的窗口清单，不得进静态区（否则等于所有窗口都背）。
 *
 * 四条硬规则：
 *   E1 静态层序：main.tsx 的静态 CSS import 必须与 STATIC_ORDER 完全一致
 *      （多、少、换序都失败——同权重选择器的胜负依赖这个顺序）。
 *   E2 静态区隔离：WINDOW_ONLY 里的文件不得被静态 import。
 *   E3 窗口清单：widget.css 的 @import 必须恰好是 COMPONENT_PARTS（顺序一致；
 *      条数以本文件的表为准，文档/注释不再复述——FL-08 的「8 片」漂移就是这么来的）；
 *       widget-window.css 必须恰好是 component → effects → window 三段，
 *      且不得漏掉任何一片。
 *   E4 effects 层令牌：effects 文件不得定义颜色/表面/字体/圆角/间距族令牌。
 *   E5 分片体量：单个组件分片 ≤ MAX_PART_LINES（默认 2500，R4 的拆分目标）。
 *
 * 两条信息报告（不阻断）：
 *   I1 @keyframes 分布：effects 层之外的存量定义（迁移待办，逐次减少）。
 *   I2 @keyframes 重名遮蔽：同名定义在多文件时，只有最后加载的生效。
 *
 * 用法：node scripts/check-css-layers.mjs
 *
 * 扫描单位是 CSS / tsx 入口：注释剥离沿用 CSS 口径；目录遍历与相对路径走
 * scripts/lib/source.mjs 的 walk / rel，退出码与报告版式走 gate.mjs。
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { mainGate, repoRoot } from "./lib/gate.mjs";
import { rel, walk } from "./lib/source.mjs";

/* ── 契约表 ── */

/** 静态加载面（顺序即层叠；层序注释里的分层供人读，E1 只校验顺序）。 */
const STATIC_ORDER = [
  ["fonts.css", "tokens"],
  ["global.css", "base"],
  ["feature-context-menu.css", "component"],
  ["feature-polish.css", "component"],
  ["feature-animations.css", "effects"],
  ["feature-fx.css", "effects"]
];

/** 只允许按窗型动态加载的文件。 */
const WINDOW_ONLY = ["settings.css", "feature-views.css", "widget-window.css"];

/** effects 层文件（E4 约束其令牌定义；I1 用它统计迁移进度）。 */
const EFFECTS = ["feature-animations.css", "feature-fx.css", "widget-anim.css", "gallery-drift.css"];

/** 桌面层窗口的组件分片（顺序即原 widget.css 顺序）。 */
const COMPONENT_PARTS = [
  "shell.css",
  "clock.css",
  "shortcut.css",
  "tools.css",
  "panels.css",
  "cards.css",
  "timetable.css",
  "chrome.css",
  "shelf.css"
];

/** 窗口清单的三段顺序（component → effects → window）。 */
const WINDOW_MANIFEST = [
  "./widget.css",
  "./widget-anim.css",
  "./feature-task-complete.css",
  "./feature-calendar.css",
  "./feature-widget-interaction.css",
  "./feature-pomodoro.css",
  "./feature-analytics.css"
];

const MAX_PART_LINES = 2500;

/* effects 层禁止定义的令牌族：设计单源在 global.css / feature-animations 的
   token 段，动效层只准写 --ease-* / --dur-* / --anim-* / --fx-* 这类动效令牌。 */
const FORBIDDEN_EFFECT_TOKEN =
  /^--(ink|paper|line|surface|bg|fg|panel|accent|radius|rad|fs|font|shadow|space|muted|danger|success|warn|amber|sky)/;

/* ── 工具 ── */
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "");
const read = (p) => readFileSync(p, "utf8");

function cssImportsOf(file) {
  const out = [];
  for (const m of strip(read(file)).matchAll(/@import\s+(?:url\(\s*)?["']([^"']+)["']/g)) out.push(m[1]);
  return out;
}

const ENTRY_LAYER = new Map([
  ...STATIC_ORDER.map(([f, layer]) => [f, layer]),
  ...WINDOW_ONLY.map((f) => [f, "window"])
]);
const LAYER_RANK = { tokens: 0, base: 1, component: 2, effects: 3, window: 4 };
const layerOf = (f) => ENTRY_LAYER.get(f) ?? "component";

function viteEntries(root) {
  const cfg = read(join(root, "vite.config.ts"));
  const block = cfg.match(/input\s*:\s*\{([\s\S]*?)\}/);
  if (!block) return null;
  const out = [];
  for (const m of block[1].matchAll(/["']?([\w-]+)["']?\s*:\s*["']([^"']+\.html)["']/g)) {
    out.push({ name: m[1], html: m[2] });
  }
  return out;
}

export function scan(root) {
  const SRC = join(root, "src");
  const STYLES = join(SRC, "styles");
  const violations = [];

  /* ── E1 静态层序 ── */
  const mainSrc = read(join(SRC, "main.tsx")).replace(/\/\*[\s\S]*?\*\//g, "");
  const staticImports = [...mainSrc.matchAll(/^import\s+["'](\.\/styles\/[^"']+\.css)["'];?$/gm)].map((m) =>
    basename(m[1])
  );
  const expected = STATIC_ORDER.map(([f]) => f);
  if (staticImports.join("|") !== expected.join("|")) {
    violations.push(
      `E1 静态层序漂移：main.tsx 静态 CSS import = [${staticImports.join(", ")}]，` +
        `契约 = [${expected.join(", ")}]。\n` +
        `     顺序决定同权重选择器的胜负（widget-anim 的状态动画必须压过入场规则）。\n` +
        `     确需调整请同时改本脚本 STATIC_ORDER 与 src/styles/README.md 的层序表。`
    );
  }

  /* ── E2 静态区隔离 ── */
  for (const f of staticImports) {
    if (WINDOW_ONLY.includes(f)) {
      violations.push(`E2 ${f} 属窗口层，必须按窗型动态加载；静态 import 会让所有窗口都背上它。`);
    }
  }

  /* ── E3 窗口清单 ── */
  const partDir = join(STYLES, "widget");
  const barrel = join(STYLES, "widget.css");
  if (!existsSync(barrel)) {
    violations.push("E3 缺少组件聚合器 src/styles/widget.css");
  } else {
    const got = cssImportsOf(barrel).map((s) => s.replace("./widget/", ""));
    if (got.join("|") !== COMPONENT_PARTS.join("|")) {
      violations.push(
        `E3 widget.css 的分片清单漂移：实际 [${got.join(", ")}]，契约 [${COMPONENT_PARTS.join(", ")}]。` +
          `\n     @import 顺序即层叠顺序，增删分片请同时改 COMPONENT_PARTS。`
      );
    }
    const onDisk = existsSync(partDir)
      ? readdirSync(partDir)
          .filter((n) => n.endsWith(".css"))
          .sort()
      : [];
    const unlisted = onDisk.filter((n) => !COMPONENT_PARTS.includes(n));
    if (unlisted.length > 0) {
      violations.push(`E3 src/styles/widget/ 有未登记分片：${unlisted.join(", ")}——必须进 COMPONENT_PARTS 与聚合器。`);
    }
  }

  const manifest = join(STYLES, "widget-window.css");
  if (!existsSync(manifest)) {
    violations.push("E3 缺少窗口清单 src/styles/widget-window.css");
  } else {
    const got = cssImportsOf(manifest);
    if (got.join("|") !== WINDOW_MANIFEST.join("|")) {
      violations.push(
        `E3 widget-window.css 清单漂移：实际 [${got.join(", ")}]。\n` +
          `     契约 = component(widget.css) → effects(widget-anim.css) → window(feature-*)。` +
          `\n     同步改本脚本 WINDOW_MANIFEST 与 scripts/check-css-tokens.mjs 的 INDEX_WINDOW_BRANCHES。`
      );
    }
  }

  /* ── E6 卫星入口静态层序（P3-56） ──
     此前 E1/E2 只看 main.tsx——其余 5 个入口（taskbar-net / snip / super-panel /
     launcher / fullscreen）由 vite 多页构建各自成包，谁都可以漏掉 tokens/base、
     静态引入窗口层、或把 effects 排在 component 前面而无人发现。
     入口清单从 vite.config.ts 的 rollupOptions.input 派生（并与 html 里的
     `<script src>` 交叉核对），逐入口校验：
        ① 必须静态加载 fonts.css + global.css（tokens/base 是所有窗口的底座）；
        ② 不得静态引入 WINDOW_ONLY（窗口层要按窗型动态加载）；
        ③ 分层顺序不得倒置（tokens → base → component → effects）。
     P3-26（2026-10-25 复审第二轮）：此前 ③ 只扫 `./styles/` 下的 import，
     feature 自有样式（`./features/launcher/launcher.css` 等）完全在视野外——
     launcher-main.tsx 把 effects 排在 component 之前无人发现。现在按 tsx 的
     真实相对路径解析**全部**静态 CSS import（未知文件按 component 层计）。 */
  const entries = viteEntries(root);
  if (!entries || entries.length === 0) {
    violations.push("E6 无法从 vite.config.ts 解析 rollupOptions.input（入口清单是层序门禁的依据）");
  } else {
    for (const { name, html } of entries) {
      const htmlPath = join(root, html);
      if (!existsSync(htmlPath)) {
        violations.push(`E6 入口 ${name} 的 html 缺失：${html}`);
        continue;
      }
      const script = read(htmlPath).match(/<script[^>]+src=["']([^"']+\.tsx?)["']/);
      if (!script) {
        violations.push(`E6 入口 ${name}（${html}）没有 module script`);
        continue;
      }
      const entryFile = join(root, script[1].replace(/^\//, ""));
      if (!existsSync(entryFile)) {
        violations.push(`E6 入口 ${name} 指向的脚本不存在：${script[1]}`);
        continue;
      }
      const src = strip(read(entryFile)).replace(/<\/?[A-Za-z][^>]*>/g, "");
      /* P3-26：扫**全部**静态 CSS import，不再只看 `./styles/`。
         此前 feature 自有样式（如 `./features/launcher/launcher.css`）完全不在
         门禁视野里：launcher-main.tsx 的 `feature-animations → feature-fx →
         launcher.css` 把 component 层排在 effects 层之后（同权重选择器胜负
         反转）也无人发现。现在按 html → tsx 的真实路径解析每个 import。 */
      const imports = [...src.matchAll(/^\s*import\s+["']([^"']+\.css)["'];?$/gm)].map((m) => ({
        spec: m[1],
        abs: join(dirname(entryFile), m[1]),
        base: basename(m[1])
      }));
      const names = imports.map((i) => i.base);
      if (name === "main") {
        // main 由 E1/E2 逐条比对，这里只交叉核对 html ↔ tsx 指向一致。
        if (basename(entryFile) !== "main.tsx") {
          violations.push(`E6 main 入口脚本应为 src/main.tsx，实际 ${basename(entryFile)}`);
        }
        continue;
      }
      if (!names.includes("fonts.css") || !names.includes("global.css")) {
        violations.push(
          `E6 入口 ${name}（${basename(entryFile)}）必须静态加载 fonts.css + global.css（tokens/base 底座）`
        );
      }
      let prevRank = -1;
      for (const imp of imports) {
        if (!existsSync(imp.abs)) {
          violations.push(`E6 入口 ${name}（${basename(entryFile)}）静态引入了不存在的样式：${imp.spec}`);
          continue;
        }
        if (WINDOW_ONLY.includes(imp.base)) {
          violations.push(`E6 入口 ${name} 静态引入了窗口层 ${imp.base}——窗口层必须按窗型动态加载`);
        }
        const rank = LAYER_RANK[layerOf(imp.base)];
        if (rank < prevRank) {
          violations.push(
            `E6 入口 ${name}（${basename(entryFile)}）层序倒置：${imp.spec}（${layerOf(imp.base)}，${rel(root, imp.abs)}）` +
              `排在更晚的层之后。契约是 tokens → base → component → effects → window。`
          );
        }
        prevRank = Math.max(prevRank, rank);
      }
    }
  }

  /* ── E4 effects 层令牌 ── */
  for (const f of EFFECTS) {
    const p = join(STYLES, f);
    if (!existsSync(p)) {
      violations.push(`E4 effects 层文件缺失：${f}`);
      continue;
    }
    for (const m of strip(read(p)).matchAll(/(^|[\s;{])(--[\w-]+)\s*:/g)) {
      const tok = m[2];
      if (FORBIDDEN_EFFECT_TOKEN.test(tok)) {
        violations.push(
          `E4 ${f} 定义了设计令牌 ${tok}——颜色/表面/字体/圆角/间距的单源是 global.css ` +
            `（动效令牌除外），effects 层只描述"怎么动"。`
        );
      }
    }
  }

  /* ── E5 分片体量 ── */
  for (const f of COMPONENT_PARTS) {
    const p = join(partDir, f);
    if (!existsSync(p)) {
      violations.push(`E5 组件分片缺失：src/styles/widget/${f}`);
      continue;
    }
    const lines = read(p).split("\n").length;
    if (lines > MAX_PART_LINES) {
      violations.push(`E5 src/styles/widget/${f} 已有 ${lines} 行，超过 ${MAX_PART_LINES} 行上限——按组件再切一刀。`);
    }
  }

  /* ── I1 / I2 信息报告 ── */
  const allCss = walk(STYLES, { ext: [".css"] });
  const kfByFile = new Map();
  for (const p of allCss) {
    const names = [...strip(read(p)).matchAll(/@keyframes\s+([\w-]+)/g)].map((m) => m[1]);
    if (names.length > 0) kfByFile.set(rel(root, p), names);
  }
  const outsideEffects = [...kfByFile.entries()].filter(([f]) => !EFFECTS.some((e) => f.endsWith(`/${e}`)));
  const kfTotal = [...kfByFile.values()].reduce((a, b) => a + b.length, 0);
  const outsideTotal = outsideEffects.reduce((a, [, n]) => a + n.length, 0);

  const shadow = new Map();
  for (const [f, names] of kfByFile) {
    for (const n of names) {
      if (!shadow.has(n)) shadow.set(n, []);
      shadow.get(n).push(basename(f));
    }
  }
  const dup = [...shadow.entries()].filter(([, fs]) => fs.length > 1);

  /* ── E7 命名空间归属：桌面层文件不得承载设置页选择器 ──
     R2-1（2026-11-07 架构审查 #4）：B 节 22 条 .tm-* 曾住在 widget-anim.css，
     而该文件只经 widget-window.css 进桌面层，设置窗（settings.css +
     feature-views.css）从不加载。于是 ConnectionPage 的 160ms 退场、定位提示、
     城市 chip 退场长期零效果——而当时的「引用可达」校验是绿的：引用与定义在
     同一个加载不到的文件里，自洽通过。
     判据只看前缀：.tm- 是设置页命名空间，它的渲染者只有 settings /
     feature-views 两个 chunk。桌面层文件出现它 = 永远不会生效的规则。 */
  const desktopOnlyFiles = [join(STYLES, "widget-anim.css"), ...COMPONENT_PARTS.map((f) => join(partDir, f))];
  for (const p of desktopOnlyFiles) {
    if (!existsSync(p)) continue;
    const heads = [...strip(read(p)).matchAll(/([^{}]+)\{/g)]
      .map((m) => m[1].trim())
      .filter((h) => h && !h.startsWith("@"));
    const bad = [
      ...new Set(
        heads
          .flatMap((h) => h.split(","))
          .filter((s) => /\.tm-/.test(s))
          .map((s) => s.trim())
      )
    ];
    if (bad.length > 0) {
      violations.push(
        `E7 ${basename(p)} 出现 ${bad.length} 个设置页选择器（.tm-*）：${bad.slice(0, 3).join(" / ")}${bad.length > 3 ? " …" : ""}。\n` +
          `     本文件只随桌面层清单加载，设置窗拿不到——这些规则等于不存在。\n` +
          `     动效搬 feature-animations.css（静态面），布局/状态搬 settings.css。`
      );
    }
  }

  /* ── E8 关键帧可达性：引用的 @keyframes 必须在「同一入口」有定义 ──
     同类缺陷的第二种形态：global.css（base，所有入口）引用 an-rise-in，而它
     定义在 feature-analytics.css（只进桌面层）——设置页的 .dist-item 入场动画
     同样是空的。判据：每个文件的 animation 引用，必须落在「该文件所在入口能
     加载到的定义集合」里。 */
  const STATIC_KF = new Set(STATIC_ORDER.flatMap(([f]) => kfByFile.get(`src/styles/${f}`) ?? []));
  const DESKTOP_KF = new Set([
    ...STATIC_KF,
    ...[...kfByFile.entries()]
      .filter(
        ([f]) => f.startsWith("src/styles/widget/") || WINDOW_MANIFEST.some((w) => f === `src/styles/${w.slice(2)}`)
      )
      .flatMap(([, names]) => names)
  ]);
  const ANIM_KEYWORDS = new Set([
    "none",
    "infinite",
    "linear",
    "ease",
    "ease-in",
    "ease-out",
    "ease-in-out",
    "step-start",
    "step-end",
    "backwards",
    "forwards",
    "both",
    "normal",
    "reverse",
    "alternate",
    "alternate-reverse",
    "running",
    "paused",
    "initial",
    "inherit",
    "unset",
    "revert",
    "var",
    "calc",
    "auto"
  ]);
  const refsOf = (p) => {
    const out = new Set();
    for (const m of strip(read(p)).matchAll(/(?:^|[\s;{])animation(?:-name)?\s*:\s*([^;}]+)/g)) {
      for (const tok of m[1].matchAll(/[A-Za-z_][\w-]*/g)) {
        const v = tok[0];
        if (ANIM_KEYWORDS.has(v) || /^\d/.test(v)) continue;
        if (shadow.has(v)) out.add(v);
      }
    }
    return out;
  };
  const checkKf = (p, allowed, where) => {
    const missing = [...refsOf(p)].filter((n) => !allowed.has(n));
    if (missing.length > 0) {
      violations.push(
        `E8 ${basename(p)} 引用了${where}拿不到的关键帧：${missing.join(", ")}。\n` +
          `     CSS 关键帧不跨文档继承——定义与引用必须在同一入口的加载面内。\n` +
          `     跨窗共享的定义一律放 feature-animations.css（静态面，所有入口都加载）。`
      );
    }
  };
  for (const [f] of STATIC_ORDER) {
    const p = join(STYLES, f);
    if (existsSync(p)) checkKf(p, STATIC_KF, "任何入口都");
  }
  for (const f of WINDOW_ONLY.filter((n) => n !== "widget-window.css")) {
    const p = join(STYLES, f);
    if (!existsSync(p)) continue;
    const own = new Set(kfByFile.get(`src/styles/${f}`) ?? []);
    checkKf(p, new Set([...STATIC_KF, ...own]), "设置/视图窗（本入口）");
  }
  const desktopEntry = join(STYLES, "widget-window.css");
  if (existsSync(desktopEntry)) checkKf(desktopEntry, DESKTOP_KF, "桌面层入口");
  for (const f of WINDOW_MANIFEST.slice(1)) {
    const p = join(STYLES, f.slice(2));
    if (existsSync(p)) checkKf(p, DESKTOP_KF, "桌面层入口");
  }
  for (const f of COMPONENT_PARTS) {
    const p = join(partDir, f);
    if (existsSync(p)) checkKf(p, DESKTOP_KF, "桌面层入口");
  }

  console.log("check-css-layers：分层契约（tokens → base → component → effects → window）");
  console.log(`  静态面 ${staticImports.length} 个：${staticImports.join(" → ")}`);
  console.log(
    `  桌面层清单 ${WINDOW_MANIFEST.length} 条，组件分片 ${COMPONENT_PARTS.length} 个` +
      `（最大 ${Math.max(...COMPONENT_PARTS.map((f) => (existsSync(join(partDir, f)) ? read(join(partDir, f)).split("\n").length : 0)))} 行 / 上限 ${MAX_PART_LINES}）`
  );
  console.log(`  I1 @keyframes：全仓 ${kfTotal} 个，其中 ${outsideTotal} 个仍在 effects 层之外（迁移待办）：`);
  for (const [f, names] of outsideEffects) console.log(`     ${f}: ${names.length}`);
  console.log(
    `  I2 @keyframes 重名遮蔽：${dup.length === 0 ? "无" : dup.map(([n, fs]) => `${n}（${fs.join(" / ")}，末位生效）`).join("；")}`
  );

  if (violations.length > 0) {
    return {
      violations: [`check-css-layers 失败 ${violations.length} 条：\n` + violations.map((e) => `  - ${e}`).join("\n")]
    };
  }
  return {
    violations,
    okMessage:
      "check-css-layers 通过：层序、窗口隔离、分片清单、effects 令牌、分片体量、" +
      "命名空间归属（E7）、关键帧可达性（E8）全部合规。"
  };
}

mainGate({ id: "lint:css-layers", root: repoRoot(import.meta.url), scan }, import.meta.url);
