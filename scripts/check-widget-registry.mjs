#!/usr/bin/env node
/**
 * P1-5 · Widget 注册表一致性门禁。
 *
 * M4 起配置声明单源在 `config-spec.ts`（`WIDGET_CONFIG_SPECS`），不再有
 * `CONFIG_SCHEMAS` 字面量与 NO_SCHEMA_WIDGETS 豁免。断言：
 *  1. WIDGET_REGISTRY 的 type 集合 === WIDGET_LOADERS 的 key 集合；
 *  2. 每个注册类型在 `WIDGET_CONFIG_SPECS` 都有一条声明（无字段类型保留空声明）；
 *  3. 声明表里不得出现未注册的类型（防改名后残留）；
 *  4. §1.8：`lazyWidget` / `lazyExpanded` 的 import 路径必须与
 *     `WIDGET_LOADERS` / `EXPANDED_LOADERS` 逐条对上（此前只比类型名，
 *     「类型名对、路径写错」只能靠人工发现）；`EXPANDED_LOADERS` 的 key
 *     必须是注册表子集（漏登记只会让悬停预热静默失效）。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repoRoot, mainGate } from "./lib/gate.mjs";
import { block, stripComments } from "./lib/source.mjs";

const inner = (b) => (b ? b.text.slice(1, -1) : null);
/** 取 import 路径集合（`() => import("./x")` 与多行写法都覆盖）。 */
const importPaths = (src) => [...src.matchAll(/import\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1]);

export function scan(root) {
  const registry = readFileSync(join(root, "src/widget/registry.tsx"), "utf8");
  const spec = readFileSync(join(root, "src/widget/config-spec.ts"), "utf8");
  /* 注释先剥：文档示例里也写着 lazyExpanded(() => import(...)) 的形状。 */
  const code = stripComments(registry, "tsx");

  const registryBlock = inner(
    block(registry, /WIDGET_REGISTRY\s*:\s*WidgetMeta\[\]/, { lang: "ts", open: "[", close: "]" })
  );
  const loaderBlock = inner(block(registry, /WIDGET_LOADERS\s*:\s*Record/, { lang: "ts" }));
  const expandedBlock = inner(block(registry, /EXPANDED_LOADERS\s*:\s*Record/, { lang: "ts" }));
  const specBlock = inner(block(spec, /WIDGET_CONFIG_SPECS\s*=/, { lang: "ts" }));
  if (!registryBlock || !loaderBlock || !expandedBlock || !specBlock) {
    throw new Error("无法定位注册表块");
  }

  const registryTypes = [...registryBlock.matchAll(/type:\s*"([^"\n]+)"/g)].map((m) => m[1]);
  const loaderTypes = [...loaderBlock.matchAll(/(?:^|\n)\s*([a-z][a-z0-9_]*)\s*:\s*\(\)\s*=>/g)].map((m) => m[1]);
  const expandedTypes = [...expandedBlock.matchAll(/(?:^|\n)\s*([a-z][a-z0-9_]*)\s*:\s*\(\)\s*=>/g)].map((m) => m[1]);
  /* 顶层条目恰好两格缩进（`  clock: {`）；`fields:` 等嵌套键是四格以上。 */
  const specTypes = [...specBlock.matchAll(/^ {2}([a-z][a-z0-9_]*)\s*:\s*\{/gm)].map((m) => m[1]);

  const problems = [];
  const regSet = new Set(registryTypes);
  const loaderSet = new Set(loaderTypes);
  for (const t of registryTypes) if (!loaderSet.has(t)) problems.push(`registry 有但 loader 无: ${t}`);
  for (const t of loaderTypes) if (!regSet.has(t)) problems.push(`loader 有但 registry 无: ${t}`);

  const specSet = new Set(specTypes);
  for (const t of regSet) if (!specSet.has(t)) problems.push(`缺配置声明（config-spec.ts）: ${t}`);
  for (const t of specSet) if (!regSet.has(t)) problems.push(`声明了未注册的类型: ${t}`);

  /* §1.8：懒加载常量与预加载表的 import 路径逐条对账（双向集合差）。 */
  const lazyWidgetPaths = new Set(
    [...code.matchAll(/lazyWidget\(\s*\(\)\s*=>\s*import\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1])
  );
  const lazyExpandedPaths = new Set(
    [...code.matchAll(/lazyExpanded\(\s*\(\)\s*=>\s*import\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1])
  );
  for (const p of importPaths(loaderBlock)) {
    if (!lazyWidgetPaths.has(p))
      problems.push(`WIDGET_LOADERS 的 import("${p}") 与 lazyWidget 常量不一致（拼错路径？）`);
  }
  for (const p of lazyWidgetPaths) {
    if (!importPaths(loaderBlock).includes(p))
      problems.push(`lazyWidget import("${p}") 未登记进 WIDGET_LOADERS（预加载会落空）`);
  }
  const expandedPaths = importPaths(expandedBlock);
  for (const p of expandedPaths) {
    if (!lazyExpandedPaths.has(p))
      problems.push(`EXPANDED_LOADERS 的 import("${p}") 与 lazyExpanded 不一致（拼错路径？）`);
  }
  for (const p of lazyExpandedPaths) {
    if (!expandedPaths.includes(p))
      problems.push(`lazyExpanded import("${p}") 未登记进 EXPANDED_LOADERS（悬停预热会落空）`);
  }
  for (const t of expandedTypes) {
    if (!regSet.has(t)) problems.push(`EXPANDED_LOADERS 的 key 不是注册类型: ${t}`);
  }

  return {
    violations: problems,
    okMessage: `lint:widget-registry: OK（registry ${regSet.size} / loader ${loaderSet.size} / schema ${specSet.size}；loader 路径 ${lazyWidgetPaths.size} 组、expanded ${expandedTypes.length} 条逐条对上）`
  };
}

mainGate({ id: "lint:widget-registry", root: repoRoot(import.meta.url), scan }, import.meta.url);
