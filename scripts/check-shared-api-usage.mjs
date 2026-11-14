#!/usr/bin/env node
/**
 * P1-5 / P0-2 · 共享 API 使用面门禁：已收敛的能力只允许经对应 lib 模块 invoke。
 *
 * 三层约束：
 *  1. 命令白名单：`RULES` 里的命令只允许在指定 lib 客户端内 invoke；
 *  2. 归属棘轮：`lib/` 外的每一处 invoke 都登记在 shared-api-baseline.json。
 *     文件含三份键集：
 *       - frozen：初始冻结上限（SHA-256 锁在脚本里，任何增删都红）；
 *       - baseline：当前允许集，必须 ⊆ frozen，且与当前调用点**精确相等**；
 *       - retired：已收缩掉的键，永不复活。
 *     新增即红；删除后跑 `--shrink-baseline` 把键移入 retired，基线只减不增。
 *  3. 域独占：`sync:*` 字面量只允许出现在 `src/lib/sync/`，其余地方走
 *     `SYNC_EVENTS`；`get_media_sessions_page` 只允许 media-sessions 客户端。
 *     `src/widget/**`（含 dock）的新增 invoke 由第 2 层直接拦下。
 *
 * `lint:events` 与本文的 sync 规则分工：前者管「必须登记在 SYNC_EVENTS」，
 * 本文管「只能出现在 src/lib/sync/」；两条都保留，改通道时两条都会跑。
 *
 * 用法：`--init-baseline` 仅在文件不存在时生成三集；`--shrink-baseline`
 * 只写 current ∩ baseline（新增一律拒绝）；`--self-test` 自检词法与泛型识别。
 *
 * 测试文件不参与（mock 命令名是测试夹具）。
 *
 * 扫描口径：整文件词法扫描，而不是逐行正则。`invoke<{ a: string; b: number }>(`
 * 这类泛型含分号/换行/嵌套尖括号（含 `() => void` 的箭头）的写法必须同样命中，
 * 否则只要把类型参数写宽一点就能绕过门禁（2026-11-03 复审发现）。
 *
 * 注释剥离统一走 scripts/lib/source.mjs 的 stripComments（等长抹白，偏移与
 * 行号可直接复用；字符串/正则字面量保持原样）——此前脚本自己的词法器手写
 * 了一遍「跳过注释」逻辑，是第 12 份同类实现。
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mainGate, repoRoot } from "./lib/gate.mjs";
import { lineOf, rel, stripComments, walk } from "./lib/source.mjs";

const RULES = [
  {
    cmds: ["open_path", "open_paths", "reveal_in_explorer", "open_system_location", "pick_folder"],
    allow: ["src/lib/shell.ts"]
  },
  {
    cmds: ["control_system_media", "open_media_player", "adjust_media_app_volume"],
    allow: ["src/lib/media-controls.ts"]
  },
  { cmds: ["select_media_session", "get_media_sessions_page"], allow: ["src/lib/media-sessions.ts"] },
  { cmds: ["get_app_icon", "appdock_icon"], allow: ["src/lib/app-icon.ts"] },
  { cmds: ["list_brightness_monitors", "set_brightness"], allow: ["src/lib/brightness.ts"] },
  {
    cmds: [
      "list_clipboard_history",
      "get_clipboard_entry",
      "get_clipboard_thumbnail",
      "restore_clipboard_entry",
      "toggle_clipboard_pin",
      "delete_clipboard_entry",
      "undo_delete_clipboard_entry",
      "clear_clipboard_history"
    ],
    allow: ["src/lib/clipboard-history.ts"]
  },
  {
    cmds: [
      "list_directory",
      "known_dirs",
      "read_image_data_url",
      "read_image_thumbnails",
      "read_text_preview",
      "create_entry",
      "rename_path",
      "apply_live_folders",
      "delete_with_undo",
      "delete_batch_with_undo",
      "undo_delete",
      "transfer_into_dir",
      "cancel_delete_batch",
      "cancel_transfer"
    ],
    allow: ["src/lib/file-api.ts"]
  },
  { cmds: ["set_desktop_wallpaper"], allow: ["src/lib/wallpaper-api.ts"] },
  {
    cmds: ["gallery_import_file", "gallery_import_bytes", "gallery_delete_file", "gallery_clean_thumbs"],
    allow: ["src/lib/gallery-api.ts"]
  },
  {
    cmds: ["read_sketch_image", "save_sketch_image", "delete_sketch_image"],
    allow: ["src/lib/sketch-api.ts"]
  },
  {
    cmds: [
      "appdock_capabilities",
      "appdock_resolve",
      "appdock_launch",
      "appdock_reveal",
      "appdock_running",
      "taskbar_set_autohide"
    ],
    allow: ["src/lib/appdock-api.ts"]
  },
  {
    cmds: [
      "load_email_accounts",
      "save_email_accounts",
      "test_email_account",
      "fetch_emails",
      "mark_email_seen",
      "delete_email"
    ],
    allow: ["src/lib/email.ts"]
  },
  {
    cmds: ["get_update_info", "download_update", "install_update"],
    allow: ["src/lib/update-flow.ts"]
  },
  {
    cmds: ["get_network_details", "get_traffic_summary", "get_traffic_daily"],
    allow: ["src/lib/network-info.ts"]
  },
  { cmds: ["list_monitors"], allow: ["src/lib/monitors.ts"] },
  {
    cmds: ["get_taskbar_net_enabled", "set_taskbar_net_enabled", "taskbar_net_heartbeat", "set_taskbar_net_width"],
    allow: ["src/lib/taskbar-net.ts"]
  }
];

const CMD_TO_RULE = new Map();
for (const rule of RULES) for (const cmd of rule.cmds) CMD_TO_RULE.set(cmd, rule);

const BASELINE_PATH = "scripts/shared-api-baseline.json";
const LIB_PREFIX = "src/lib/";
const SYNC_LIB_PREFIX = "src/lib/sync/";
const WIDGET_PREFIX = "src/widget/";
/** 通道形态的 sync 字面量（与 lint:events 同口径；日志/模板串不算）。 */
const SYNC_LITERAL = /(["'`])(sync:[a-z0-9-]+)\1/g;
/** 初始 114 条冻结键的 SHA-256（排序后按换行连接）；改 frozen 必须显式改这里。 */
const FROZEN_SHA256 = "ec67334eff32e58bf6149871c60f5374cbcba86560521c0111ae1f88edf095df";

function canonicalKeys(keys) {
  return [...keys].sort().join("\n");
}

function digestOf(keys) {
  return createHash("sha256").update(canonicalKeys(keys)).digest("hex");
}

/** 读 { frozen, baseline, retired }；形状不符/损坏返回 null（不静默放行）。 */
function readRegistry(file) {
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const arrays = [parsed.frozen, parsed.baseline, parsed.retired ?? []];
    if (!arrays.every((a) => Array.isArray(a) && a.every((k) => typeof k === "string"))) return null;
    return {
      frozen: new Set(parsed.frozen),
      baseline: new Set(parsed.baseline),
      retired: new Set(parsed.retired ?? [])
    };
  } catch {
    return null;
  }
}

function writeRegistry(file, registry) {
  const obj = {
    frozen: [...registry.frozen].sort(),
    baseline: [...registry.baseline].sort(),
    retired: [...registry.retired].sort()
  };
  writeFileSync(file, `${JSON.stringify(obj, null, 2)}\n`);
}

/** 收缩计划（纯函数）：只允许 current ⊆ baseline ⊆ frozen，且 baseline/retired 不重叠。 */
function planShrink(registry, currentKeys) {
  const problems = [];
  const outsideFrozen = [...registry.baseline].filter((k) => !registry.frozen.has(k));
  const badRetired = [...registry.retired].filter((k) => !registry.frozen.has(k));
  const overlap = [...registry.retired].filter((k) => registry.baseline.has(k));
  if (outsideFrozen.length > 0 || badRetired.length > 0 || overlap.length > 0) {
    problems.push(
      `基线/退役集与冻结集不一致：基线越界 ${outsideFrozen.length} 条、退役越界 ${badRetired.length} 条、重叠 ${overlap.length} 条`
    );
  }
  const fresh = currentKeys.filter((k) => !registry.baseline.has(k));
  if (fresh.length > 0) problems.push(`存在新增 invoke，不能收缩基线：${fresh.slice(0, 8).join(", ")}`);
  if (problems.length > 0) return { ok: false, problems };
  const currentSet = new Set(currentKeys);
  const dropped = [...registry.baseline].filter((k) => !currentSet.has(k)).sort();
  return {
    ok: true,
    dropped,
    nextBaseline: currentSet,
    nextRetired: new Set([...registry.retired, ...dropped])
  };
}

const IDENT = /[A-Za-z0-9_$]/;

/**
 * 词法切分：产出 ident / string / number / punct 记号。
 * 输入必须是**已剥注释**的文本（stripComments 等长抹白，偏移不变）；
 * 字符串记号保留其内容（命令名从字符串里取），位置用于报行号。
 */
function tokenize(src) {
  const tokens = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      const quote = c;
      let j = i + 1;
      let value = "";
      while (j < src.length) {
        if (src[j] === "\\") {
          value += src[j + 1] ?? "";
          j += 2;
          continue;
        }
        if (src[j] === quote) break;
        value += src[j];
        j++;
      }
      tokens.push({ type: "string", value, start: i });
      i = j + 1;
      continue;
    }
    if (IDENT.test(c)) {
      let j = i + 1;
      while (j < src.length && IDENT.test(src[j])) j++;
      tokens.push({ type: "ident", value: src.slice(i, j), start: i });
      i = j;
      continue;
    }
    if (/[0-9]/.test(c)) {
      let j = i + 1;
      while (j < src.length && /[0-9._]/.test(src[j])) j++;
      tokens.push({ type: "number", value: src.slice(i, j), start: i });
      i = j;
      continue;
    }
    tokens.push({ type: "punct", value: c, start: i });
    i++;
  }
  return tokens;
}

/** 从 tokens[start] 的 `<` 起找配对的 `>`；返回闭合后的下标，失败返回 -1。 */
function skipGeneric(tokens, start) {
  let depth = 0;
  for (let i = start; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type !== "punct") continue;
    if (t.value === "<") depth++;
    else if (t.value === ">") {
      // `() => void` 的 `>` 不是泛型闭合。
      const prev = tokens[i - 1];
      if (prev && prev.type === "punct" && prev.value === "=") continue;
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

/** 返回 [{ cmd, index }]，index 为命令字符串在源文件中的偏移。 */
function findInvokes(tokens) {
  const hits = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type !== "ident" || (t.value !== "invoke" && t.value !== "invokeWithTimeout")) continue;
    let j = i + 1;
    if (tokens[j]?.type === "punct" && tokens[j].value === "<") {
      const after = skipGeneric(tokens, j);
      if (after < 0) continue;
      j = after;
    }
    if (!(tokens[j]?.type === "punct" && tokens[j].value === "(")) continue;
    const arg = tokens[j + 1];
    if (!arg || arg.type !== "string" || !/^[a-z0-9_]+$/.test(arg.value)) continue;
    hits.push({ cmd: arg.value, index: arg.start });
  }
  return hits;
}

export function scan(root, ctx = {}) {
  const problems = [];
  const advisories = [];
  const outsideLib = [];
  const occurrences = new Map();

  for (const file of walk(join(root, "src"), { ext: [".ts", ".tsx"] })) {
    if (/\.(test|spec|covered)\.(ts|tsx)$/.test(file)) continue;
    const relPath = rel(root, file);
    const src = readFileSync(file, "utf8");
    const code = stripComments(src, "ts");

    /* 域独占：sync 通道名只允许在同步客户端目录里当字面量出现；
       其余地方必须走 SYNC_EVENTS，避免第二份通道清单回流。 */
    for (const m of code.matchAll(SYNC_LITERAL)) {
      if (!relPath.startsWith(SYNC_LIB_PREFIX)) {
        problems.push(
          `${relPath}:${lineOf(code, m.index)}: sync 通道字面量 ${m[2]} 只允许出现在 ${SYNC_LIB_PREFIX}（其余地方请用 SYNC_EVENTS）`
        );
      }
    }

    for (const hit of findInvokes(tokenize(code))) {
      const line = lineOf(src, hit.index);
      const rule = CMD_TO_RULE.get(hit.cmd);
      if (rule && !rule.allow.includes(relPath)) {
        problems.push(`${relPath}:${line}: 直接 invoke("${hit.cmd}")，应改用 ${rule.allow.join(" / ")}`);
      }
      if (relPath.startsWith(LIB_PREFIX)) continue;
      /* 稳定键 = 文件 + 命令 + 该文件内同命令的序号：行号漂移不失效，
         新增一处（含同文件重复调用）会生成新键并让门禁红。 */
      const groupKey = `${relPath}|${hit.cmd}`;
      const ordinal = (occurrences.get(groupKey) ?? 0) + 1;
      occurrences.set(groupKey, ordinal);
      outsideLib.push({ key: `${relPath}|${hit.cmd}|#${ordinal}`, file: relPath, cmd: hit.cmd, line });
    }
  }

  const currentKeys = [...new Set(outsideLib.map((h) => h.key))].sort();
  const currentSet = new Set(currentKeys);
  const hitByKey = new Map(outsideLib.map((h) => [h.key, h]));
  const baselineFile = join(root, BASELINE_PATH);
  const argv = ctx.argv ?? [];

  if (argv.includes("--init-baseline")) {
    if (problems.length > 0) return { violations: problems };
    if (existsSync(baselineFile)) {
      return { violations: [`${BASELINE_PATH} 已存在，拒绝重建（基线只允许收缩）`] };
    }
    if (digestOf(currentKeys) !== FROZEN_SHA256) {
      return {
        violations: [
          "当前 lib/ 外 invoke 集合与初始冻结集哈希不符，拒绝初始化；请从版本库恢复 scripts/shared-api-baseline.json"
        ]
      };
    }
    const registry = { frozen: new Set(currentKeys), baseline: new Set(currentKeys), retired: new Set() };
    writeRegistry(baselineFile, registry);
    return {
      violations: [],
      okMessage: `lint:shared-api: 已写入基线 ${currentKeys.length} 条（frozen = baseline；冻结集哈希需与脚本常量一致）`
    };
  }

  const registry = readRegistry(baselineFile);
  if (!registry) {
    problems.push(`${BASELINE_PATH} 缺失或损坏：基线是归属棘轮的唯一依据，修复前门禁不放行`);
    return { violations: problems, advisories };
  }

  if (digestOf(registry.frozen) !== FROZEN_SHA256) {
    problems.push(`冻结集 SHA-256 不符：${BASELINE_PATH} 的 frozen 被修改；冻结上限只能经显式评审更新`);
  }

  if (argv.includes("--shrink-baseline")) {
    if (problems.length > 0) return { violations: problems };
    const plan = planShrink(registry, currentKeys);
    if (!plan.ok) return { violations: plan.problems };
    if (plan.dropped.length === 0) {
      return { violations: [], okMessage: "lint:shared-api: 基线已与当前调用点一致，无需收缩" };
    }
    writeRegistry(baselineFile, {
      frozen: registry.frozen,
      baseline: plan.nextBaseline,
      retired: plan.nextRetired
    });
    return {
      violations: [],
      okMessage: `lint:shared-api: 已收缩 ${plan.dropped.length} 条，退役集 ${plan.nextRetired.size} 条`
    };
  }

  /* 正常检查：frozen 是上限，baseline 是当前允许集，retired 永不复活。 */
  for (const key of registry.baseline) {
    if (!registry.frozen.has(key)) problems.push(`基线包含冻结集之外的新条目: ${key}`);
  }
  for (const key of registry.retired) {
    if (!registry.frozen.has(key)) problems.push(`退役集包含冻结集之外的条目: ${key}`);
    if (registry.baseline.has(key)) problems.push(`基线/退役集重叠: ${key}`);
  }
  for (const key of currentKeys) {
    if (registry.retired.has(key)) {
      const hit = hitByKey.get(key);
      problems.push(
        `${hit?.file ?? key}:${hit?.line ?? "?"}: 退役调用点重新出现（invoke("${hit?.cmd ?? "?"}")）；新增调用点请放进对应 lib 客户端`
      );
      continue;
    }
    if (registry.baseline.has(key)) continue;
    const hit = hitByKey.get(key);
    const scope = hit.file.startsWith(WIDGET_PREFIX)
      ? "目录约束（src/widget/** 不得新增 invoke）"
      : "lib/ 外新增 invoke 点";
    problems.push(`${hit.file}:${hit.line}: ${scope}：invoke("${hit.cmd}") 未登记在 ${BASELINE_PATH}`);
  }
  const stale = [...registry.baseline].filter((k) => !currentSet.has(k)).sort();
  if (stale.length > 0) {
    const preview = stale.slice(0, 8).join(", ");
    problems.push(
      `${stale.length} 条基线已无对应调用点，跑 --shrink-baseline 收缩：${preview}${stale.length > 8 ? " …" : ""}`
    );
  }

  return {
    violations: problems,
    advisories,
    okMessage: `lint:shared-api: OK（lib/ 外 invoke ${currentKeys.length} 条，基线一致；退役 ${registry.retired.size} 条）`
  };
}

/** 门禁自测：词法/泛型/sync 字面量/哈希稳定性；判定改坏时 exit 2。 */
function selfTest() {
  const problems = [];
  const hits = (code) => findInvokes(tokenize(code));
  if (hits('invoke("open_path")').length !== 1) problems.push("普通 invoke 未命中");
  if (hits('invoke<{ a: string; b: number }>("get_media_sessions_page")').length !== 1) {
    problems.push("泛型 invoke 未命中");
  }
  if (hits('invokeWithTimeout("heartbeat_ack", 1000)').length !== 1) problems.push("invokeWithTimeout 未命中");
  if (hits('notInvoke("x")').length !== 0) problems.push("notInvoke 被误判");
  if (hits("invoke(cmd)").length !== 0) problems.push("动态 invoke 被误判");
  const sync = (text) => [...text.matchAll(SYNC_LITERAL)].map((m) => m[2]);
  if (sync('"sync:settings"').length !== 1) problems.push("sync 字面量未命中");
  if (sync('"sync:settings failed"').length !== 0) problems.push("日志串被误判为 sync 通道");
  if (sync("`sync:${event}`").length !== 0) problems.push("模板插值被误判为 sync 通道");
  if (digestOf(new Set(["b", "a"])) !== digestOf(new Set(["a", "b"]))) problems.push("冻结集哈希不随排序稳定");
  const base = { frozen: new Set(["a", "b"]), baseline: new Set(["a", "b"]), retired: new Set() };
  const shrunk = planShrink(base, ["a"]);
  if (!shrunk.ok) problems.push("收缩计划：正常收缩被拒");
  else {
    if (shrunk.dropped.join(",") !== "b") problems.push("收缩计划：dropped 不正确");
    if (shrunk.nextBaseline.has("b") || !shrunk.nextBaseline.has("a")) problems.push("收缩计划：nextBaseline 不正确");
    if (!shrunk.nextRetired.has("b")) problems.push("收缩计划：nextRetired 未收录 dropped");
  }
  if (planShrink(base, ["a", "c"]).ok) problems.push("收缩计划：新增键未被拒绝");
  const overlap = planShrink({ frozen: new Set(["a", "b"]), baseline: new Set(["a", "b"]), retired: new Set(["a"]) }, [
    "b"
  ]);
  if (overlap.ok) problems.push("收缩计划：退役重叠未被拒绝");
  return problems;
}

mainGate({ id: "lint:shared-api", root: repoRoot(import.meta.url), scan, selfTest }, import.meta.url);
