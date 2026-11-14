/**
 * 门禁执行器：33 个 check 脚本共用的退出码 / 基线棘轮 / 报告版式 / 自测通道。
 *
 * 此前每个脚本都是「顶层代码 + process.exit」：0 个 export、87 处 process.exit、
 * 3 套手写 ratchet、10 种报告版式。策略（基线收缩 / 拒绝 init / stale 键）
 * 只能靠跑整脚本验证。
 *
 * 现在脚本只导出 `scan(root)` 描述「发现什么」，本模块负责：
 *  - `violations` → exit 1；`advisories` → 只告警；setup 异常 → exit 2；
 *  - `--json` 输出机器可读结果（CI 聚合 / 编辑器消费）；
 *  - `baseline` 棘轮：基线只允许收缩，`--init-baseline` 仅在文件不存在时可用，
 *    基线里的 stale 键单独提示（清掉后手工删条目）；
 *  - `--self-test`：只跑扫描器自测，不扫全库。
 *
 * scan 返回形状：
 *   { violations?: (string|{message,file?,line?})[], advisories?: string[],
 *     entries?: {key:string,message:string}[], summary?: string, okMessage?: string }
 * 使用 baseline 时返回 `entries`（每条一个稳定 key），由执行器做差集。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { listCodec, presenceMap, readBaseline, writeBaseline } from "./ratchet.mjs";

export class GateSetupError extends Error {}

/** 当前模块是否被直接执行（而非被测试 import）。 */
export function isMain(importMetaUrl) {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return path.resolve(entry) === fileURLToPath(importMetaUrl);
  } catch {
    return false;
  }
}

/** 脚本所在目录的上一级 = 仓库根。 */
export function repoRoot(importMetaUrl) {
  return path.resolve(path.dirname(fileURLToPath(importMetaUrl)), "..");
}

function formatEntry(e) {
  if (typeof e === "string") return e;
  const loc = e.file ? `${e.file}${e.line ? `:${e.line}` : ""}  ` : "";
  return `${loc}${e.message}`;
}

/** 读基线（集合形状）；缺失返回 null，损坏抛 GateSetupError。 */
function readBaselineSet(file) {
  try {
    return readBaseline(file, listCodec, { strict: true });
  } catch (err) {
    throw new GateSetupError(`基线不可读（${file}）：${err.message}`);
  }
}

/** 写基线：排序去重（棘轮只能变小，写盘版式固定）。 */
function writeBaselineSet(file, keys) {
  writeBaseline(file, presenceMap(keys), listCodec);
}

/**
 * 执行一个门禁。
 *
 * @param {{
 *   id: string,
 *   root: string,
 *   scan: (root: string, ctx: {argv: string[]}) => object,
 *   selfTest?: () => string[],
 *   baseline?: {path: string, label?: string},
 *   argv?: string[]
 * }} def
 * @returns {number} 退出码（调用方 process.exit 或直接返回）
 */
export function runGate(def) {
  const argv = def.argv ?? process.argv.slice(2);
  const json = argv.includes("--json");
  const selfTestOnly = argv.includes("--self-test");
  const initBaseline = argv.includes("--init-baseline");
  const id = def.id;

  if (def.selfTest) {
    const problems = def.selfTest();
    if (problems.length > 0) {
      if (json) console.log(JSON.stringify({ id, ok: false, selfTest: problems }, null, 2));
      else {
        console.error(`${id}: 扫描器自测失败（门禁自身的判定不可信，先修脚本）：`);
        for (const p of problems) console.error(`  - ${p}`);
      }
      return 2;
    }
    if (selfTestOnly) {
      if (json) console.log(JSON.stringify({ id, ok: true, selfTest: "ok" }, null, 2));
      else console.log(`${id}: 自测通过`);
      return 0;
    }
  }

  let result;
  try {
    result = def.scan(def.root, { argv }) ?? {};
  } catch (err) {
    if (err instanceof GateSetupError) {
      if (json) console.log(JSON.stringify({ id, ok: false, setupError: err.message }, null, 2));
      else console.error(`${id}: ${err.message}`);
      return 2;
    }
    throw err;
  }

  const advisories = result.advisories ?? [];
  const summary = result.summary ?? "";
  const okMessage = result.okMessage ?? `${id}: OK${summary ? `（${summary}）` : ""}`;

  if (def.baseline) {
    const file = path.resolve(def.root, def.baseline.path);
    const entries = result.entries ?? [];
    /* 硬违规与基线无关（如 `export *` 破坏「零提及 = 零消费者」前提、跨上下文
       新增边）。基线分支此前直接 return，把 violations 静默丢了——门禁自称的
       「直接失败」从未生效（2026-11-08 修复）。先判违规，再走棘轮。 */
    const hardViolations = result.violations ?? [];
    if (hardViolations.length > 0) {
      if (json) {
        console.log(
          JSON.stringify({ id, ok: false, violations: hardViolations.map(formatEntry), advisories }, null, 2)
        );
      } else {
        console.error(`${id}: ${hardViolations.length} 处硬违规（基线不豁免）：`);
        for (const v of hardViolations) console.error(`  ${formatEntry(v)}`);
      }
      return 1;
    }
    const keys = entries.map((e) => e.key);
    if (initBaseline) {
      if (fs.existsSync(file)) {
        const msg =
          `${id}: 基线已存在，拒绝重建（清单只允许手工变小）。` +
          `如需新增豁免，请显式编辑 ${def.baseline.path} 并在评审中说明。`;
        if (json) console.log(JSON.stringify({ id, ok: false, setupError: msg }, null, 2));
        else console.error(msg);
        return 1;
      }
      writeBaselineSet(file, keys);
      if (json) console.log(JSON.stringify({ id, ok: true, baselineWritten: keys.length }, null, 2));
      else console.log(`${id}: 已写入基线 ${keys.length} 条（此后只允许变小）`);
      return 0;
    }
    const allowedMap = readBaselineSet(file);
    const allowed = new Set(allowedMap?.keys() ?? []);
    const fresh = entries.filter((e) => !allowed.has(e.key));
    const current = new Set(keys);
    const shrinkable = [...allowed].filter((k) => !current.has(k));

    if (fresh.length > 0) {
      if (json) {
        console.log(
          JSON.stringify(
            { id, ok: false, fresh: fresh.map((e) => ({ key: e.key, message: e.message })), shrinkable },
            null,
            2
          )
        );
      } else {
        console.error(`${id}: ${fresh.length} 处新增（${def.baseline.label ?? "基线"}只减不增）：`);
        for (const e of fresh) console.error(`  ${e.message}`);
      }
      return 1;
    }
    if (json) {
      console.log(JSON.stringify({ id, ok: true, count: entries.length, shrinkable }, null, 2));
    } else {
      const tail = shrinkable.length > 0 ? `（${shrinkable.length} 条基线已过期，可手工删除）` : "";
      console.log(`${okMessage}${tail}`);
    }
    if (advisories.length > 0 && !json) for (const a of advisories) console.warn(`  advisory: ${a}`);
    return 0;
  }

  const violations = result.violations ?? [];
  if (json) {
    console.log(
      JSON.stringify(
        {
          id,
          ok: violations.length === 0,
          violations: violations.map(formatEntry),
          advisories,
          summary
        },
        null,
        2
      )
    );
  } else {
    for (const a of advisories) console.warn(`  advisory: ${a}`);
    if (violations.length > 0) {
      console.error(`${id}: ${violations.length} 处问题`);
      for (const v of violations) console.error(`- ${formatEntry(v)}`);
    } else {
      console.log(okMessage);
    }
  }
  return violations.length === 0 ? 0 : 1;
}

/** 脚本尾部一行：被直接执行时跑门禁，被 import 时什么都不做。 */
export function mainGate(def, importMetaUrl) {
  if (!isMain(importMetaUrl)) return;
  process.exit(runGate(def));
}
