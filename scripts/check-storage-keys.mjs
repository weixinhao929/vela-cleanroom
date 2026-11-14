#!/usr/bin/env node
/**
 * P1-5 · 存储键字面量门禁（2026-11 全量收口）。
 *
 * 口径演进：第一批只拦 `focus-desk.bookmarks.*` 与 `focus-desk.pending-nav`，
 * 结果约 50 处 `focus-desk.*` 字面量留在注册表外——instance-data 的前缀扫描、
 * 备份收集（`isMirroredStorageKey`）都只认注册表里的写法，漏登记的键在
 * 「复制实例」「恢复备份」两条路径上会静默丢数据。
 *
 * 现在的规则：
 *  1. `src/**` 里**任何** `focus-desk.*` 字面量必须来自 `lib/storage-keys.ts`
 *     的常量 / 前缀 / builder。该文件是唯一登记处（allowlist 见 ALLOW）；
 *  2. `mirror:*` 同理：历史遗留键只允许在注册表里作为 LEGACY_* 出现，函数式
 *     用法仍必须经 builder——不得在业务模块里再拼一次；
 *  3. 测试文件（`*.test.*` / `*.spec.*` / `*.covered.*`）豁免：构造夹具数据
 *     时直接写裸键是刻意的，且这样测试不会跟着注册表一起错；
 *  4. 不算存储键的字面量不误收：`focus-desk.exe`（进程名）、
 *     `focus-desk:*`（DOM / 广播事件名，冒号分隔）、`widget:*` / `app:*`
 *     （SQLite KV 键）都不在扫描范围。
 *
 * DEBT 是**并行工作流**的文件欠账：这些文件本次改动范围外（其它子代理在改），
 * 条数写死，只减不增——继续新增裸键仍然失败，付清后删条目即可。
 *
 * 注释剥离走 `scripts/lib/source.mjs` 的 stripComments（等长抹白，行号可直接
 * 复用）；退出码与报告版式走 gate.mjs（0 通过 / 1 违规 / 2 setup 异常）。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mainGate, repoRoot } from "./lib/gate.mjs";
import { lineOf, rel, stripComments, walk } from "./lib/source.mjs";

/** 唯一允许出现字面量的文件：键注册表本身 + 备份收集规则（前缀判断同处）。 */
const ALLOW = new Set(["src/lib/storage-keys.ts", "src/lib/local-backup.ts"]);

/**
 * 未结清的历史欠账：文件 → 允许的字面量条数（只减不增）。
 *
 * `src/store/app-store.ts`（番茄在途载荷 / 快照键）与 `src/lib/cross-window.ts`
 * （`focus-desk.debug-sync`）由并行工作流负责迁移，本次范围外。
 * 注册表已备好对应常量（`POMODORO_LIVE_KEY` / `POMODORO_SNAPSHOT_KEY` /
 * `POMO_SEG_DONE_KEY_PREFIX` / `POMO_INT_LOG_KEY_PREFIX` / `DEBUG_SYNC_KEY`），
 * 迁移时只改调用点、删这里的两条即可。
 */
const DEBT = new Map([]);

/** 键字面量必须以这两个前缀开头（`focus-desk.` 是存储命名空间，`mirror:` 是旧镜像键）。 */
const KEY_PREFIXES = ["focus-desk.", "mirror:"];

/** `focus-desk.` 前缀但不是存储键的字面量。 */
const NOT_STORAGE = new Set(["focus-desk.exe"]);

/**
 * 一段完整的字符串字面量（含引号/反引号，内容不跨行、不嵌套同类引号）。
 *
 * 刻意不写「前缀 + 字符类」的窄正则：`` `focus-desk.pomo-int-log.${new
 * Date(t).getTime()}.${day}` `` 里的 `(`/`)` 会让窄正则停在插值前，整条键
 * 变成漏网（2026-11 复审实测的假阴性）。改成先取整段字面量再判前缀。
 */
const QUOTED_LITERAL = /(["'`])([^"'`\n]*)\1/g;

/** 扫描一段源码文本，返回字面量违规（纯函数，自测与单测直接调用）。 */
export function scanText(relPath, source) {
  const code = stripComments(source, "ts");
  const out = [];
  for (const m of code.matchAll(QUOTED_LITERAL)) {
    const literal = m[2];
    if (!KEY_PREFIXES.some((p) => literal.startsWith(p))) continue;
    if (NOT_STORAGE.has(literal)) continue;
    const hint = literal.startsWith("mirror:")
      ? "镜像键必须经 lib/storage-keys.ts 的 MIRROR_BASELINE_KEY / LEGACY_MIRROR_BASELINE_KEY"
      : "存储键必须来自 lib/storage-keys.ts 的常量 / 前缀 / builder";
    out.push({
      file: relPath,
      line: lineOf(code, m.index ?? 0),
      message: `裸键 "${literal}"（${hint}）`
    });
  }
  return out;
}

/**
 * 按 ALLOW / DEBT 把一次扫描结果分类。
 *
 * @returns `{violations, advisory}`：超出欠账额度才进 violations；
 *          额度内有剩余时给 advisory（提示付清后可删掉 DEBT 条目）。
 */
export function classify(relPath, found) {
  if (ALLOW.has(relPath) || found.length === 0) return { violations: [], advisory: null };
  const budget = DEBT.get(relPath) ?? 0;
  if (found.length <= budget) {
    return { violations: [], advisory: null, remaining: budget - found.length };
  }
  return { violations: found, over: found.length - budget, remaining: 0 };
}

export function scan(root) {
  const violations = [];
  const advisories = [];
  for (const file of walk(join(root, "src"), { ext: [".ts", ".tsx"] })) {
    const relPath = rel(root, file);
    if (/\.(test|spec|covered)\.(ts|tsx)$/.test(relPath)) continue;
    const found = scanText(relPath, readFileSync(file, "utf8"));
    const verdict = classify(relPath, found);
    violations.push(...verdict.violations);
    if (verdict.advisory) advisories.push(verdict.advisory);
    if (typeof verdict.remaining === "number" && verdict.remaining > 0) {
      advisories.push(`${relPath}：欠账已清偿 ${verdict.remaining} 条，可从 DEBT 删除该条目`);
    }
  }
  return { violations, advisories, okMessage: "lint:storage-keys: OK" };
}

/**
 * 扫描器自测（每次运行都跑，成本可忽略）。
 *
 * 本门禁的缺陷形态是「假阴性」：正则漏掉模板/前缀写法，或反过来把事件名、
 * 进程名、注释当键，都会让门禁要么沉默失效、要么逼人加豁免。这里把判定
 * 语义钉死：注释、事件名、进程名、正则源码、README 式文案都不算键。
 */
function selfTest() {
  const problems = [];
  const check = (cond, msg) => {
    if (!cond) problems.push(msg);
  };
  const lines = (s) => scanText("src/x.ts", s).map((v) => v.message);

  check(lines('const a = "focus-desk.notes.abc";').length === 1, "普通字符串键应被拦下");
  check(lines("const a = `focus-desk.screen.${s}.widgets.views.v1`;").length === 1, "模板插值键应被拦下");
  check(
    lines("const a = `focus-desk.pomo-int-log.${new Date(t).getTime()}.${day}`;").length === 1,
    "插值里带括号调用的模板键应被拦下（窄正则的漏网点）"
  );
  check(lines('const a = "focus-desk.";').length === 1, "裸前缀字面量应被拦下（用 STORAGE_KEY_PREFIX）");
  check(lines('const a = "mirror:lastBaseline";').length === 1, "旧镜像键字面量应被拦下");
  check(
    lines('const a = "mirror:lastBaseline";')[0]?.includes("MIRROR_BASELINE_KEY"),
    "旧镜像键的报错应指向注册表常量"
  );
  check(lines("// focus-desk.notes.abc").length === 0, "行注释不算键");
  check(lines("/*\n * focus-desk.notes.abc\n */").length === 0, "块注释不算键");
  check(lines('const a = "x"; // focus-desk.notes.abc').length === 0, "行尾注释不算键");
  check(lines('const a = "focus-desk:gallery-changed";').length === 0, "冒号事件名不算键");
  check(lines('const a = "focus-desk.exe";').length === 0, "进程名不算键");
  check(lines("const r = /^focus-desk\\.screen\\.\\d+\\.widgets\\./;").length === 0, "正则源码不算键");
  check(lines('const a = "所有 focus-desk.* 键";').length === 0, "文案里的通配不算键");
  check(lines('const a = "widget:views:0";').length === 0, "SQLite KV 键不在范围");

  const one = scanText("src/x.ts", 'const a = "focus-desk.notes.abc";');
  check(one[0]?.line === 1, `行号应为 1，实得 ${one[0]?.line}`);
  const multi = scanText("src/x.ts", 'const a = 1;\nconst b = "focus-desk.notes.abc";');
  check(multi[0]?.line === 2, `行号应为 2，实得 ${multi[0]?.line}`);

  check(classify("src/lib/storage-keys.ts", one).violations.length === 0, "allowlist 文件内不算违规");
  check(classify("src/x.ts", one).violations.length === 1, "普通文件应报违规");
  check(classify("src/x.ts", []).violations.length === 0, "空结果不算违规");
  const debtHit = classify("src/x.ts", one);
  check(debtHit.violations.length === 1 && debtHit.over === 1, "超额度应整批报出");
  return problems;
}

mainGate(
  {
    id: "lint:storage-keys",
    root: repoRoot(import.meta.url),
    scan,
    selfTest
  },
  import.meta.url
);
