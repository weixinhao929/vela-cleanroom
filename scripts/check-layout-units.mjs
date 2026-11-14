#!/usr/bin/env node
/**
 * 坐标换算单源门禁（R2-5，2026-11-07 架构审查 #5）：
 * 「视觉 px → 布局 px」只准走 `lib/layout-frame.ts`。
 *
 * 缺陷形态：项目在架构文档里写着「视觉↔布局坐标只走 layout-frame」，实际只有画布
 * 一侧遵守——`src/components` 与设置页里另有 20 余处手写 `x / uiZoom()`，每处都
 * 带一段「否则缩放 ≠100% 弹层漂移」的注释。规则与代码分叉的地方，就是缺陷反复
 * 回来的地方：同一语义写成六种形态（`r.left` / `r.x`、`/z` / `/zoom`、
 * 有无 `Math.round`）。
 *
 * 判据：除法（或乘法）的右操作数是缩放源（`z` / `zoom` / `uiZoom()`）就算一处。
 * 这不区分「坐标换算」与「尺寸折算」——两者都该走 `toLayout` / `toLayoutRect`，
 * 语义上同属一条换算规则。
 *
 * 棘轮：现存手写换算冻结进基线（只减不增）。新增一处即失败——改用
 * `toLayout` / `toLayoutRect` / `anchorOf`。清掉一处后基线会自动提示收缩。
 *
 * 豁免文件：换算实现本身（`layout-frame.ts`、`ui-zoom.ts`），以及测试夹具。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mainGate, repoRoot } from "./lib/gate.mjs";
import { rel, stripComments, walk } from "./lib/source.mjs";

/** 换算实现自身：这里的 `/ z` 就是实现，不该被自己拦。 */
const SELF = new Set(["src/lib/layout-frame.ts", "src/lib/ui-zoom.ts"]);

/**
 * 手写缩放换算：`/ z`、`/ zoom`、`/ uiZoom()`、`* z`（反向）。
 *
 * 刻意要求前后有边界，避免 `--z`（z-index 变量）、`zIndex` 之类误报。
 */
const RAW_CONVERT = /(?<![\w.$-])[/*]\s*(?:z|zoom|uiZoom\(\))(?![\w$(-])/;

/** 扫描一段源码，返回手写换算的行（纯函数，自测直接调用）。 */
export function scanText(relPath, source) {
  if (SELF.has(relPath)) return [];
  const code = stripComments(source, "ts");
  const out = [];
  code.split("\n").forEach((line, i) => {
    if (RAW_CONVERT.test(line)) out.push({ line: i + 1, text: line.trim().replace(/\s+/g, " ") });
  });
  return out;
}

export function scan(root) {
  const entries = [];
  for (const file of walk(join(root, "src"), { ext: [".ts", ".tsx"] })) {
    const relPath = rel(root, file);
    if (/\.(test|spec|covered)\.(ts|tsx)$/.test(relPath)) continue;
    const hits = scanText(relPath, readFileSync(file, "utf8"));
    const seen = new Map();
    for (const h of hits) {
      /* key 用「文件 + 归一化代码行 + 同类第几次出现」：行号会漂，代码文本相对稳定；
         同一文件里出现两次相同写法时用序号区分，避免 key 冲突吞掉一条。 */
      const n = (seen.get(h.text) ?? 0) + 1;
      seen.set(h.text, n);
      entries.push({
        key: `${relPath}::${h.text}::${n}`,
        message: `${relPath}:${h.line}  ${h.text}`
      });
    }
  }
  const files = new Set(entries.map((e) => e.key.split("::")[0]));
  return {
    entries,
    advisories: [
      `手写缩放换算 ${entries.length} 处，分布在 ${files.size} 个文件；` +
        `唯一入口是 lib/layout-frame.ts 的 toLayout / toLayoutRect / anchorOf`
    ],
    summary: `${entries.length} 处手写换算`,
    okMessage: `lint:layout-units: OK（手写缩放换算 ${entries.length} 处，与基线一致）`
  };
}

/** 扫描器自测：钉死「什么算手写换算、什么不算」。 */
function selfTest() {
  const problems = [];
  const check = (cond, msg) => {
    if (!cond) problems.push(msg);
  };
  const hits = (s, p = "src/x.ts") => scanText(p, s).length;

  check(hits("const x = r.left / z;") === 1, "`/ z` 应被拦下");
  check(hits("const x = r.left / zoom;") === 1, "`/ zoom` 应被拦下");
  check(hits("const x = r.left / uiZoom();") === 1, "`/ uiZoom()` 应被拦下");
  check(hits("const w = r.width * z;") === 1, "`* z`（反向换算）应被拦下");
  check(hits("const x = r.left / scale;") === 0, "别的比例变量不算（不是缩放源）");
  check(hits("const zIndex = 10;") === 0, "zIndex 不算");
  check(hits("const v = '--z';") === 0, "`--z` 变量不算");
  check(hits("// r.left / z", "src/x.ts") === 0, "注释不算");
  check(hits("const x = r.left / z;", "src/lib/layout-frame.ts") === 0, "换算实现自身豁免");
  check(hits("const x = toLayout(r.left);") === 0, "走门面不算");
  check(hits("const z = uiZoom();") === 0, "取缩放值本身不算换算");
  check(hits("batchId: z.string().min(1),") === 0, "zod 的 z.* 不算（不能用空格当运算符）");
  return problems;
}

mainGate(
  {
    id: "lint:layout-units",
    root: repoRoot(import.meta.url),
    scan,
    selfTest,
    baseline: { path: "scripts/layout-units-baseline.json", label: "手写换算基线" }
  },
  import.meta.url
);
