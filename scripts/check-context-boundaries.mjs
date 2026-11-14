#!/usr/bin/env node
/**
 * M1 上下文边界门禁（只建骨架，不搬目录）。
 *
 * 三条硬规则：
 *  1. 新文件归属：非测试源码必须落在某个上下文目录、UI 层、shared 目录，
 *     或已在 context-registry.json 的 legacyShared 中；否则红。
 *  2. 跨上下文依赖：context → 其他 context / UI 的 import 必须已在
 *     legacyEdges 中，或属于 ALLOWED_EDGES 显式允许的方向；否则红。
 *  3. UI 状态入口：非测试 UI 文件引用 localStorage / sessionStorage /
 *     persistMirrored / scheduleMirrorSync 必须已在 legacyUiState 中；新状态
 *     必须落 src/lib/<ctx>/ 或 src/lib/shared/。
 *
 * 三份存量集都是棘轮（与 shared-api-baseline 同口径）：
 *  - frozen：初始上限，SHA-256 锁在脚本里，任何增删都红；
 *  - baseline：当前允许集，必须 ⊆ frozen，且与当前扫描**精确相等**；
 *  - retired：已收缩掉的键，永不复活。
 * 新增 legacy 登记不可能绕过：要扩 frozen 必须显式改脚本常量并评审。
 * 存量消失后跑 `--shrink-registry` 把键移入 retired，只减不增。
 *
 * 解析边界（门禁自身可证伪）：
 *  - TS 只解析相对 import/export/dynamic import/require/副作用 import；仓库
 *    没有 tsconfig paths / vite alias，出现路径别名时门禁直接红，而不是静默漏边；
 *  - Rust 只解析 `use crate::<first>::...` 与 `crate::<first>`；上下文文件出现
 *    `#[path]` / `include!` 时直接红（门禁无法跟踪）。
 *
 * 依赖方向可测：门禁输出上下文文件分布、UI/旧共享/UI 状态计数与跨上下文边数。
 * 测试文件、`src/types/`（ts-rs 生成物）、`src/test/`（测试夹具）不参与。
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { join } from "node:path";
import { mainGate, repoRoot } from "./lib/gate.mjs";
import { rel, stripComments, walk } from "./lib/source.mjs";
import {
  ALLOWED_EDGES,
  classify,
  CONTEXTS,
  DEFERRED_OWNERSHIP,
  edgeKey,
  matchesLegacy,
  SHARED_PREFIXES,
  SKIP_PREFIXES,
  UI_PREFIXES
} from "./contexts.mjs";

const REGISTRY_PATH = "scripts/context-registry.json";
/** 初始三集快照的 SHA-256（排序后按 kind+键连接）；改 frozen 必须显式改这里。
 *  R2-2（2026-11-07）：`src/lib/sync/channel.ts` 改名 `sync/events.ts`（通道工厂
 *  删除后的诚实命名），冻结集内同一条目随之迁移——**集合大小不变**，只换键。 */
const FROZEN_SHA256 = "6da5a210cb6c2de4b1cf3ce44f153e5014d08b697a923df4e3064cc40ab9f1a6";
const SET_KINDS = ["legacyShared", "legacyEdges", "legacyUiState"];
const IMP_RE =
  /(?:import|export)[^"']*from\s*["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)|import\s*["']([^"']+)["']|require\(\s*["']([^"']+)["']\s*\)/g;
const RUST_USE_RE = /\buse\s+crate::([A-Za-z0-9_]+)/g;
const RUST_CRATE_RE = /\bcrate::([A-Za-z0-9_]+)/g;
const UNSUPPORTED_RUST_RE = /#\s*\[\s*path\b|\binclude!\s*\(/;
/** UI 持久化入口（词法近似）：出现即视为 UI 持有状态，需登记或迁出。 */
const PERSISTENCE_RE = /\b(?:localStorage|sessionStorage|persistMirrored|scheduleMirrorSync)\b/;

const isTest = (p) => /\.(test|spec|covered)\.(ts|tsx)$/.test(p);
const isSkipped = (relPath) => relPath.endsWith(".d.ts") || SKIP_PREFIXES.some((p) => relPath.startsWith(p));
const preview = (list) => `${list.slice(0, 6).join(", ")}${list.length > 6 ? " …" : ""}`;

function listFiles(root) {
  const frontend = walk(join(root, "src"), { ext: [".ts", ".tsx"] })
    .filter((p) => !isTest(p))
    .map((abs) => ({ abs, rel: rel(root, abs) }))
    .filter((f) => !isSkipped(f.rel));
  const rust = walk(join(root, "src-tauri", "src"), { ext: [".rs"] }).map((abs) => ({
    abs,
    rel: rel(root, abs)
  }));
  return [...frontend, ...rust].filter((f) => !isSkipped(f.rel));
}

function resolveTsTarget(fromAbs, spec) {
  if (!spec.startsWith(".")) return null;
  const base = path.resolve(path.dirname(fromAbs), spec);
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`]) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // 候选不存在：继续试下一个扩展名。
    }
  }
  return null;
}

function rustModuleTarget(root, segment) {
  const base = join(root, "src-tauri", "src", segment);
  for (const candidate of [`${base}.rs`, join(base, "mod.rs")]) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // 模块可能由宏生成 / 不存在，跳过。
    }
  }
  return null;
}

function collectImportSpecs(code) {
  const specs = [];
  for (const m of code.matchAll(IMP_RE)) {
    const spec = m[1] || m[2] || m[3] || m[4];
    if (spec) specs.push(spec);
  }
  return specs;
}

function hasPersistencePrimitive(code) {
  return PERSISTENCE_RE.test(code);
}

/** tsconfig 一旦启用别名，相对路径解析器会静默漏边，直接 fail-closed。 */
function pathAliasProblem(root) {
  const file = join(root, "tsconfig.app.json");
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    const opts = parsed.compilerOptions ?? {};
    if (opts.paths || opts.baseUrl) {
      return "tsconfig.app.json 启用了 paths/baseUrl；门禁只解析相对 import，请先扩展解析器";
    }
    return null;
  } catch (err) {
    return `tsconfig.app.json 不可读或不是严格 JSON（${err.message}）；无法确认 import 别名面`;
  }
}

function emptySets() {
  return Object.fromEntries(SET_KINDS.map((kind) => [kind, new Set()]));
}

function canonicalKeys(sets) {
  const lines = [];
  for (const kind of SET_KINDS) for (const key of [...sets[kind]].sort()) lines.push(`${kind}\t${key}`);
  return lines.join("\n");
}

function digestOf(sets) {
  return createHash("sha256").update(canonicalKeys(sets)).digest("hex");
}

function validateSets(sets) {
  const problems = [];
  for (const kind of SET_KINDS) {
    const frozen = sets.frozen?.[kind];
    const baseline = sets.baseline?.[kind];
    const retired = sets.retired?.[kind];
    if (!(frozen instanceof Set) || !(baseline instanceof Set) || !(retired instanceof Set)) {
      problems.push(`${kind}: frozen/baseline/retired 必须是集合`);
      continue;
    }
    const outside = [...baseline].filter((k) => !frozen.has(k));
    const badRetired = [...retired].filter((k) => !frozen.has(k));
    const overlap = [...retired].filter((k) => baseline.has(k));
    if (outside.length > 0) problems.push(`${kind}: baseline 有 ${outside.length} 条超出 frozen`);
    if (badRetired.length > 0) problems.push(`${kind}: retired 有 ${badRetired.length} 条超出 frozen`);
    if (overlap.length > 0) problems.push(`${kind}: baseline / retired 重叠 ${overlap.length} 条`);
  }
  return problems;
}

/** 读三集注册表；缺失/形状不符/自相矛盾都返回 error（不静默放行）。 */
function readRegistry(file) {
  if (!fs.existsSync(file)) return { error: `${REGISTRY_PATH} 缺失：M1 归属登记不可用，修复前门禁不放行` };
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    return { error: `${REGISTRY_PATH} 解析失败：${err.message}` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { error: `${REGISTRY_PATH} 顶层必须是对象` };
  }
  const sets = { frozen: {}, baseline: {}, retired: {} };
  for (const section of ["frozen", "baseline", "retired"]) {
    const bag = parsed[section];
    if (!bag || typeof bag !== "object" || Array.isArray(bag)) {
      return { error: `${REGISTRY_PATH} 缺少 ${section} 段` };
    }
    for (const kind of SET_KINDS) {
      const arr = bag[kind] ?? (section === "retired" ? [] : undefined);
      if (!Array.isArray(arr) || !arr.every((k) => typeof k === "string")) {
        return { error: `${REGISTRY_PATH} 的 ${section}.${kind} 必须是字符串数组` };
      }
      if (new Set(arr).size !== arr.length) {
        return { error: `${REGISTRY_PATH} 的 ${section}.${kind} 含重复键` };
      }
      sets[section][kind] = new Set(arr);
    }
  }
  const problems = validateSets(sets);
  if (problems.length > 0) return { error: `${REGISTRY_PATH} 自相矛盾：${problems.join("；")}` };
  return { sets };
}

function writeRegistry(file, sets) {
  const section = (bag) => Object.fromEntries(SET_KINDS.map((kind) => [kind, [...bag[kind]].sort()]));
  const obj = {
    note: "M1 legacy 棘轮：frozen 为初始上限，baseline 只减不增，retired 永不复活；新代码必须落上下文/UI/shared。",
    frozen: section(sets.frozen),
    baseline: section(sets.baseline),
    retired: section(sets.retired)
  };
  fs.writeFileSync(file, `${JSON.stringify(obj, null, 2)}\n`);
}

/** 收缩计划（纯函数）：current ⊆ baseline ⊆ frozen，且 current 不得触碰 retired。 */
function planShrink(registry, current, allowedEdges = new Set()) {
  const problems = validateSets(registry);
  const next = { frozen: registry.frozen, baseline: {}, retired: {} };
  const dropped = {};
  const exempt = (kind, key) => kind === "legacyEdges" && allowedEdges.has(key);
  for (const kind of SET_KINDS) {
    const fresh = [...current[kind]].filter(
      (k) => !registry.baseline[kind].has(k) && !registry.retired[kind].has(k) && !exempt(kind, k)
    );
    const revived = [...current[kind]].filter((k) => registry.retired[kind].has(k) && !exempt(kind, k));
    if (fresh.length > 0) problems.push(`${kind} 有未登记的新条目，不能收缩：${preview(fresh.sort())}`);
    if (revived.length > 0) problems.push(`${kind} 有已退役条目复活，不能收缩：${preview(revived.sort())}`);
    const removed = [...registry.baseline[kind]].filter((k) => !current[kind].has(k)).sort();
    next.baseline[kind] = new Set([...registry.baseline[kind]].filter((k) => current[kind].has(k)));
    next.retired[kind] = new Set([...registry.retired[kind], ...removed]);
    dropped[kind] = removed;
  }
  return problems.length > 0 ? { ok: false, problems } : { ok: true, next, dropped };
}

function collectEdges(root, files, codeOf) {
  const byAbs = new Map(files.map((f) => [f.abs, f.rel]));
  const edges = new Map();

  const addEdge = (fromRel, toRel) => {
    if (fromRel === toRel) return;
    const from = classify(fromRel);
    const to = classify(toRel);
    if (from.kind !== "context") return;
    const toKind = to.kind === "context" ? to.context : to.kind;
    if (toKind === from.context) return;
    if (toKind !== "ui" && to.kind !== "context") return;
    const key = edgeKey(fromRel, toRel);
    edges.set(key, {
      from: fromRel,
      to: toRel,
      fromContext: from.context,
      toKind,
      toContext: to.kind === "context" ? to.context : null
    });
  };

  for (const file of files) {
    const code = codeOf(file);
    if (file.rel.endsWith(".rs")) {
      const segments = new Set([...code.matchAll(RUST_USE_RE)].map((m) => m[1]));
      for (const m of code.matchAll(RUST_CRATE_RE)) segments.add(m[1]);
      for (const segment of segments) {
        const targetAbs = rustModuleTarget(root, segment);
        if (!targetAbs) continue;
        addEdge(file.rel, byAbs.get(targetAbs) ?? rel(root, targetAbs));
      }
      continue;
    }
    for (const spec of collectImportSpecs(code)) {
      const targetAbs = resolveTsTarget(file.abs, spec);
      if (!targetAbs) continue;
      addEdge(file.rel, byAbs.get(targetAbs) ?? rel(root, targetAbs));
    }
  }
  return edges;
}

export function scan(root, ctx = {}) {
  const files = listFiles(root);
  const classifications = new Map();
  const ambiguous = [];
  const byContext = new Map();

  for (const file of files) {
    const c = classify(file.rel);
    classifications.set(file.rel, c);
    if (c.kind === "ambiguous") ambiguous.push(`${file.rel}: 同时命中 ${c.matches.join(" , ")}`);
    if (c.kind === "context") byContext.set(c.context, (byContext.get(c.context) ?? 0) + 1);
  }

  const unownedList = files
    .filter((f) => classifications.get(f.rel).kind === "unowned")
    .map((f) => f.rel)
    .sort();
  const unowned = new Set(unownedList);
  const codeCache = new Map();
  const codeOf = (file) => {
    if (!codeCache.has(file.abs)) {
      codeCache.set(
        file.abs,
        stripComments(fs.readFileSync(file.abs, "utf8"), file.rel.endsWith(".rs") ? "rust" : "ts")
      );
    }
    return codeCache.get(file.abs);
  };

  const problems = [...ambiguous];
  const aliasProblem = pathAliasProblem(root);
  if (aliasProblem) problems.push(aliasProblem);
  for (const file of files) {
    if (!file.rel.endsWith(".rs")) continue;
    if (classifications.get(file.rel).kind !== "context") continue;
    if (UNSUPPORTED_RUST_RE.test(codeOf(file))) {
      problems.push(`${file.rel}: 使用 #[path] / include!，门禁无法跟踪该依赖；请改成常规 mod/use`);
    }
  }

  const edges = collectEdges(root, files, codeOf);
  const uiState = new Set(
    files
      .filter((f) => classifications.get(f.rel).kind === "ui" && hasPersistencePrimitive(codeOf(f)))
      .map((f) => f.rel)
  );
  const current = {
    legacyShared: new Set(unownedList),
    legacyEdges: new Set(edges.keys()),
    legacyUiState: new Set(uiState)
  };
  const registryFile = join(root, REGISTRY_PATH);
  const argv = ctx.argv ?? [];
  const directionOf = (edge) => `${edge.fromContext}->${edge.toKind === "ui" ? "ui" : edge.toContext}`;
  const allowedEdgeKeys = new Set(
    [...edges].filter(([, edge]) => ALLOWED_EDGES.has(directionOf(edge))).map(([key]) => key)
  );

  if (argv.includes("--print-digest")) {
    if (problems.length > 0) return { violations: problems };
    return {
      violations: [],
      okMessage:
        `lint:contexts: 当前快照 shared ${unownedList.length} / edges ${edges.size} / ui-state ${uiState.size}；` +
        `SHA-256 ${digestOf(current)}`
    };
  }

  if (argv.includes("--init-registry")) {
    if (problems.length > 0) return { violations: problems };
    if (fs.existsSync(registryFile)) {
      return { violations: [`${REGISTRY_PATH} 已存在，拒绝重建（legacy 棘轮只允许收缩）`] };
    }
    const digest = digestOf(current);
    if (digest !== FROZEN_SHA256) {
      return {
        violations: [`当前快照哈希 ${digest} 与脚本冻结常量不符；如确需重建，先显式更新 FROZEN_SHA256 并评审`]
      };
    }
    writeRegistry(registryFile, { frozen: current, baseline: current, retired: emptySets() });
    return {
      violations: [],
      okMessage: `lint:contexts: 已写入 legacy 棘轮（shared ${unownedList.length} / edges ${edges.size} / ui-state ${uiState.size}）`
    };
  }

  const registry = readRegistry(registryFile);
  if (registry.error) {
    problems.push(registry.error);
    return { violations: problems };
  }
  const { frozen, baseline, retired } = registry.sets;

  if (digestOf(frozen) !== FROZEN_SHA256) {
    problems.push(`冻结集 SHA-256 不符：${REGISTRY_PATH} 的 frozen 被修改；冻结上限只能经显式评审更新`);
  }

  if (argv.includes("--shrink-registry")) {
    if (problems.length > 0) return { violations: problems };
    const plan = planShrink(registry.sets, current, allowedEdgeKeys);
    if (!plan.ok) return { violations: plan.problems };
    const dropped = SET_KINDS.reduce((n, kind) => n + plan.dropped[kind].length, 0);
    if (dropped === 0) {
      return { violations: [], okMessage: "lint:contexts: 注册表已与当前扫描一致，无需收缩" };
    }
    writeRegistry(registryFile, {
      frozen: registry.sets.frozen,
      baseline: plan.next.baseline,
      retired: plan.next.retired
    });
    const retiredCount = SET_KINDS.reduce((n, kind) => n + plan.next.retired[kind].size, 0);
    return {
      violations: [],
      okMessage: `lint:contexts: 已收缩 ${dropped} 条（退役集 ${retiredCount} 条；frozen 不变）`
    };
  }

  for (const key of unowned) {
    if (retired.legacyShared.has(key)) {
      problems.push(`已退役的 legacyShared 复活：${key}；新代码请放 src/lib/<ctx>/、src-tauri/src/<ctx>/、shared 目录`);
    } else if (!baseline.legacyShared.has(key)) {
      problems.push(
        `新增文件未归属上下文：${key}；请放到 src/lib/<ctx>/、src-tauri/src/<ctx>/、src/lib/shared/、src-tauri/src/shared/，或显式评审后重建棘轮`
      );
    }
  }
  for (const [key, edge] of edges) {
    const direction = directionOf(edge);
    if (ALLOWED_EDGES.has(direction)) continue;
    if (retired.legacyEdges.has(key)) {
      problems.push(`已退役的跨上下文依赖复活：${edge.from} -> ${edge.to}（${direction}）`);
      continue;
    }
    if (baseline.legacyEdges.has(key)) continue;
    const kind = edge.toKind === "ui" ? "上下文不得直接 import UI" : "新增跨上下文依赖";
    problems.push(
      `${kind}：${edge.from} -> ${edge.to}（${direction}）未登记；请改用事件/公开服务，或在 contexts.mjs 的 ALLOWED_EDGES 登记方向`
    );
  }
  for (const key of uiState) {
    if (retired.legacyUiState.has(key)) {
      problems.push(`已退役的 UI 持久化入口复活：${key}；状态请放 src/lib/<ctx>/ 或 src/lib/shared/`);
    } else if (!baseline.legacyUiState.has(key)) {
      problems.push(
        `UI 文件新增持久化状态入口：${key}；新状态必须落 src/lib/<ctx>/ 或 src/lib/shared/，旧文件迁出后跑 --shrink-registry`
      );
    }
  }

  const stale = [];
  for (const kind of SET_KINDS) {
    for (const key of baseline[kind]) {
      const exists =
        kind === "legacyShared" ? unowned.has(key) : kind === "legacyEdges" ? edges.has(key) : uiState.has(key);
      if (!exists) stale.push(`${kind}: ${key}`);
    }
  }
  if (stale.length > 0) {
    problems.push(`${stale.length} 条 legacy 登记已无对应对象，跑 --shrink-registry 收紧：${preview(stale.sort())}`);
  }

  const contextFiles = files.filter((f) => classifications.get(f.rel).kind === "context").length;
  const uiFiles = files.filter((f) => classifications.get(f.rel).kind === "ui").length;
  const distribution = CONTEXTS.map((c) => `${c.id}:${byContext.get(c.id) ?? 0}`).join(" / ");
  const advisories = [
    `上下文文件 ${contextFiles}（${distribution}）；UI ${uiFiles}；legacyShared ${unowned.size}；UI 状态 ${uiState.size}`,
    `跨上下文/上下文→UI 边 ${edges.size} 条（存量冻结 ${baseline.legacyEdges.size} 条）`,
    `已评审归属例外 ${DEFERRED_OWNERSHIP.length} 组（${DEFERRED_OWNERSHIP.map((d) => d.paths[0]).join(", ")}）；M6 关闭`
  ];

  return {
    violations: problems,
    advisories,
    okMessage:
      `lint:contexts: OK（${CONTEXTS.length} 个上下文；legacyShared ${unowned.size} / 存量边 ${edges.size} / ` +
      `UI 状态 ${uiState.size}；退役 ${SET_KINDS.reduce((n, kind) => n + retired[kind].size, 0)} 条）`
  };
}

/** 门禁自测：归属匹配、import 词法、UI 状态判定、三集棘轮。 */
function selfTest() {
  const problems = [];
  const expect = (relPath, kind, context) => {
    const c = classify(relPath);
    if (c.kind !== kind || (context && c.context !== context)) {
      problems.push(
        `${relPath} 期望 ${kind}${context ? `/${context}` : ""}，实际 ${c.kind}${c.context ? `/${c.context}` : ""}`
      );
    }
  };
  expect("src/lib/prefs/probe.ts", "context", "prefs");
  expect("src/widget/store/probe.ts", "context", "layout");
  expect("src/lib/layout/notes-store.ts", "context", "layout");
  expect("src/lib/layout/notes-reminders.ts", "context", "layout");
  expect("src/widget/notifications/probe.ts", "context", "notify");
  expect("src/widget/gallery-photos.ts", "context", "files");
  expect("src/widget/notes-store.ts", "ui");
  expect("src/widget/widgets/Probe.tsx", "ui");
  expect("src/features/settings/Probe.tsx", "ui");
  expect("src/lib/shared/probe.ts", "shared");
  expect("src/lib/tauri.ts", "unowned");
  expect("src-tauri/src/taskbar/probe.rs", "context", "taskbar");
  expect("src-tauri/src/wallpaper_compat.rs", "context", "prefs");
  expect("src-tauri/src/db.rs", "unowned");
  if (!matchesLegacy("src/lib/media-controls.ts", "src/lib/media")) problems.push("模块前缀匹配失效");
  if (matchesLegacy("src/lib/mediator.ts", "src/lib/media")) problems.push("模块前缀误匹配 mediator");
  if (!UI_PREFIXES.includes("src/widget/")) problems.push("UI 前缀缺失 src/widget/");
  if (SHARED_PREFIXES.length === 0) problems.push("SHARED_PREFIXES 为空");

  const specs = collectImportSpecs(
    'import a from "./a"; import "./side"; import("./dyn"); const x = require("./req"); import type { T } from "./t";'
  );
  for (const spec of ["./a", "./side", "./dyn", "./req", "./t"]) {
    if (!specs.includes(spec)) problems.push(`import 词法漏掉 ${spec}`);
  }
  if (!hasPersistencePrimitive('const x = localStorage.getItem("a");')) problems.push("UI 状态原语未命中");
  if (hasPersistencePrimitive(stripComments("// localStorage\nconst x = 1;", "ts"))) {
    problems.push("注释中的 UI 状态原语被误判");
  }
  if (!UNSUPPORTED_RUST_RE.test('#[path = "x.rs"] mod x;')) problems.push("Rust #[path] 守卫未命中");
  if (!UNSUPPORTED_RUST_RE.test('include!("x.rs");')) problems.push("Rust include! 守卫未命中");

  const mk = (shared, edges = [], ui = []) => ({
    frozen: { legacyShared: new Set(shared), legacyEdges: new Set(edges), legacyUiState: new Set(ui) },
    baseline: { legacyShared: new Set(shared), legacyEdges: new Set(edges), legacyUiState: new Set(ui) },
    retired: { legacyShared: new Set(), legacyEdges: new Set(), legacyUiState: new Set() }
  });
  const registry = mk(["a", "b"]);
  registry.frozen.legacyShared.add("c");
  registry.retired.legacyShared.add("c");
  const next = planShrink(registry, {
    legacyShared: new Set(["a"]),
    legacyEdges: new Set(),
    legacyUiState: new Set()
  });
  if (!next.ok) problems.push("收缩计划应通过");
  else {
    if (next.dropped.legacyShared.join() !== "b") problems.push("收缩计划未把 b 移入 retired");
    if (!next.next.retired.legacyShared.has("b")) problems.push("收缩后 b 未进入 retired");
    if (!next.next.retired.legacyShared.has("c")) problems.push("收缩丢失原 retired 条目 c");
    if (next.next.baseline.legacyShared.has("b")) problems.push("收缩后 b 仍在 baseline");
  }
  const fresh = planShrink(registry, {
    legacyShared: new Set(["a", "d"]),
    legacyEdges: new Set(),
    legacyUiState: new Set()
  });
  if (fresh.ok) problems.push("含新增条目的收缩计划应被拒绝");
  const allowed = planShrink(
    registry,
    { legacyShared: new Set(["a"]), legacyEdges: new Set(["ui: x -> y"]), legacyUiState: new Set() },
    new Set(["ui: x -> y"])
  );
  if (!allowed.ok) problems.push("允许方向的新边不应阻塞收缩");
  const revived = planShrink(registry, {
    legacyShared: new Set(["a", "c"]),
    legacyEdges: new Set(),
    legacyUiState: new Set()
  });
  if (revived.ok) problems.push("含退役条目复活的收缩计划应被拒绝");
  const d1 = digestOf(mk(["a", "b"]).frozen);
  const d2 = digestOf(mk(["b", "a"]).frozen);
  if (d1 !== d2) problems.push("三集摘要对插入顺序不稳定");
  return problems;
}

mainGate({ id: "lint:contexts", root: repoRoot(import.meta.url), scan, selfTest }, import.meta.url);
