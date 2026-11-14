#!/usr/bin/env node
/**
 * P1-5 · 事件契约门禁（Rust emit ↔ TS listen ↔ docs/API.md §12）。
 *
 * 只做「名字级」对账，不校验载荷：
 *  - Rust：`emit("x")` / `emit_to("x")` / `emit_filter("x")` 与
 *    `pub const ... = "x"`（任务栏/媒体等常量事件名）；
 *  - TS：`listen("x")` / `useTauriEvent("x")` / `emit("x")`；
 *  - 文档：§12 表格首格里的反引号事件名（含 `:`）。
 *
 * sync 通道与 `lint:shared-api` 分工：本文要求「所有 sync 字面量必须登记在
 * `SYNC_EVENTS`」，后者要求「字面量只能出现在 `src/lib/sync/`」；两条独立，
 * 改通道时都会跑。
 *
 * 注释剥离走 scripts/lib/source（唯一 lexer）——此前逐行裸 `//` 正则会把
 * 字符串里的 `//` 当注释。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { GateSetupError, repoRoot, mainGate } from "./lib/gate.mjs";
import { block, lineOf, rel, stripComments, walk } from "./lib/source.mjs";

const isTest = (p) => /\.(test|spec|covered)\.(ts|tsx)$/.test(p);
const bucket = (name) => (name.includes(":") ? name.split(":")[0] + ":*" : name);
const SYNC_PREFIX = "sync:";

/**
 * 读事件注册表：`sync/events.ts` 的 SYNC_EVENTS 对象值是唯一真值。
 *
 * 不在这里硬编码通道清单——M0 前正是「13 条在表 + 8 条就地字面量」，
 * 门禁对整个前缀豁免；现在注册表增删自动生效。
 */
function readSyncEventValues(root) {
  const file = join(root, "src", "lib", "sync", "events.ts");
  let src;
  try {
    src = readFileSync(file, "utf8");
  } catch (err) {
    throw new GateSetupError(`无法读取通道注册表 ${file}：${err.message}`);
  }
  const code = stripComments(src, "ts");
  const obj = block(code, /export\s+const\s+SYNC_EVENTS\s*=/, { lang: "ts" });
  if (!obj) throw new GateSetupError("sync/events.ts 未找到 SYNC_EVENTS 对象");
  const values = new Set();
  for (const m of obj.text.matchAll(/"([^"\n]+)"/g)) {
    if (m[1].startsWith(SYNC_PREFIX)) values.add(m[1]);
  }
  if (values.size === 0) throw new GateSetupError("SYNC_EVENTS 未解析出任何 sync 通道");
  return values;
}

/** 前端自播 / DOM 事件 / 调试面（不要求 Rust 生产方）。 */
const TS_ONLY = new Set([
  "focus-desk:osd",
  "focus-desk:shortcuts-watch-refresh",
  "focus-desk:clipboard-preview-hidden",
  "focus-desk:navigate-settings",
  "app:navigate-settings",
  /* TS 常量 emit + listen 的纯前端跨窗事件（无 Rust 生产方）。 */
  "focus-desk:palettes-changed",
  "vela:locate-widget",
  /* 2026-11-03 基线：以下事件由 Rust 常量/动态目标 emit（字面量解析不到） */
  "app:heartbeat",
  "os-notify:activated",
  "ingest:commit",
  "app:reload-all",
  "snip:pin",
  "brightness:write-failed",
  "layer:fade-in",
  "media:sessions",
  "app:notification",
  "sys:stats",
  "tray:open-settings",
  "media:snapshot",
  "shortcut:toggle-dock",
  "shortcut:open-dock-panel",
  "app:notification-read",
  "app:notification-deleted",
  "app:notification-cleared",
  "app:notification-restored",
  "audio:status",
  "shortcuts-watch:change"
]);

/** Rust 发给外部/内部但不要求 TS 监听。 */
const RUST_ONLY = new Set([
  "app:exit-blocked",
  "app:second-instance",
  "app:heartbeat",
  /* 2026-11-03 基线：Rust 内部/外部消费或动态前缀事件 */
  "files:transfer-progress",
  "files:delete-batch-progress",
  "live-folder:change",
  "osd:volume",
  "monitor:slots",
  "net:history:enabled",
  "todoist:token",
  "todoist:mirror",
  "todoist:sync_token",
  "boot:settings-shown"
]);

const TS_ONLY_PREFIXES = ["command-palette:"];
const RUST_ONLY_PREFIXES = ["lsmirror:"];
const DOC_ONLY = new Set(["auto-organize:add"]);

export function scan(root) {
  const syncValues = readSyncEventValues(root);
  const rustFiles = walk(join(root, "src-tauri", "src"), { ext: [".rs"] });
  const tsFiles = walk(join(root, "src"), { ext: [".ts", ".tsx"] }).filter((p) => !isTest(p));

  const rustEmit = new Set();
  const rustConst = new Set();
  for (const file of rustFiles) {
    const src = stripComments(readFileSync(file, "utf8"), "rust");
    for (const m of src.matchAll(/emit\s*\(\s*"([^"\n]+)"/g)) rustEmit.add(m[1]);
    for (const m of src.matchAll(/emit_(?:to|filter)\s*\(\s*[^,\n]+,\s*"([^"\n]+)"/g)) rustEmit.add(m[1]);
    /* 只收事件名形态的常量（`app:heartbeat`）；API 基址等普通 URL 常量也写成
       `const X: &str = "https://…"`，不能当事件名参与对账。设置键常量
       （`EMAIL_ACCOUNTS_KEY = "email:accounts"`、`TODOIST_PREFIX = "todoist:"`）
       与事件同名空间但语义是存储键，按命名后缀排除。 */
    for (const m of src.matchAll(/const\s+([A-Z0-9_]+)\s*:\s*&str\s*=\s*"([^"\n]+)"/g)) {
      const [, name, value] = m;
      if (/(?:_KEY|_PREFIX)$/.test(name)) continue;
      if (/^[a-z][a-z0-9_-]*:/.test(value) && !/^https?:/i.test(value)) rustConst.add(value);
    }
  }

  const tsListen = new Set();
  const tsConstValues = new Map();
  const tsListenIdents = new Set();
  const syncLiterals = [];
  for (const file of tsFiles) {
    /* 先剥注释：注释里举例的 `sync:*` 不是契约；字符串字面量保持原样。 */
    const code = stripComments(readFileSync(file, "utf8"), "ts");
    for (const m of code.matchAll(/(?:listen|useTauriEvent)(?:<[^;()]*?>)?\s*\(\s*"([^"\n]+)"/g)) {
      tsListen.add(m[1]);
    }
    /* 监听调用也可写成 listen(X_EVENT)：先记标识符，全部扫完后再用常量表解析。 */
    for (const m of code.matchAll(/(?:listen|useTauriEvent)(?:<[^;()]*?>)?\s*\(\s*([A-Za-z_$][A-Za-z0-9_$]*)/g)) {
      tsListenIdents.add(m[1]);
    }
    for (const m of code.matchAll(/\bemit\s*\(\s*"([^"\n]+)"/g)) tsListen.add(m[1]);
    for (const m of code.matchAll(/\bconst\s+([A-Za-z0-9_$]+)\s*(?::[^=]+)?=\s*"([^"\n]+)"/g)) {
      tsConstValues.set(m[1], m[2]);
    }
    /* 只认通道形态的 sync 字面量（小写 + 数字 + 连字符）；日志/模板串
       （`"sync:x failed"` / `` `sync:${event}` ``）不是通道名，不能误报。 */
    for (const m of code.matchAll(/(["'`])(sync:[a-z0-9-]+)\1/g)) {
      syncLiterals.push({ event: m[2], file, line: lineOf(code, m.index) });
    }
  }
  for (const ident of tsListenIdents) {
    const value = tsConstValues.get(ident);
    if (value) tsListen.add(value);
  }

  const docs = readFileSync(join(root, "docs", "API.md"), "utf8");
  const docEvents = new Set();
  let inSection = false;
  for (const line of docs.split("\n")) {
    if (line.startsWith("## 12.")) inSection = true;
    else if (inSection && line.startsWith("## 13.")) inSection = false;
    if (!inSection || !line.startsWith("| `")) continue;
    const first = line.split("|")[1] ?? "";
    for (const t of first.matchAll(/`([a-z][a-z0-9:_-]*)`/g)) {
      if (t[1].includes(":")) docEvents.add(t[1]);
    }
  }

  const problems = [];
  const rustAll = new Set([...rustEmit, ...rustConst]);
  /* 保留「sync 无 Rust 生产方」语义：整个 sync 命名空间仍不要求 Rust 端，
     但下面单独要求每个 sync 字面量都已登记在 SYNC_EVENTS。 */
  const tsOnly = (ev) =>
    ev.startsWith(SYNC_PREFIX) ||
    TS_ONLY.has(ev) ||
    TS_ONLY.has(bucket(ev)) ||
    TS_ONLY_PREFIXES.some((p) => ev.startsWith(p));
  const rustOnly = (ev) => RUST_ONLY.has(ev) || RUST_ONLY_PREFIXES.some((p) => ev.startsWith(p));

  for (const use of syncLiterals) {
    if (!syncValues.has(use.event)) {
      problems.push(`未登记在 SYNC_EVENTS 的 sync 通道: ${use.event}（${rel(root, use.file)}:${use.line}）`);
    }
  }

  for (const ev of tsListen) {
    if (tsOnly(ev)) continue;
    if (!rustAll.has(ev) && !rustAll.has(bucket(ev))) problems.push(`TS 监听但 Rust 无生产方: ${ev}`);
  }
  for (const ev of rustAll) {
    if (!ev.includes(":")) continue;
    if (rustOnly(ev) || tsOnly(ev)) continue;
    if (!tsListen.has(ev) && ![...tsListen].some((t) => bucket(t) === bucket(ev))) {
      problems.push(`Rust 发出但 TS 无监听: ${ev}`);
    }
  }
  for (const ev of docEvents) {
    if (DOC_ONLY.has(ev)) continue;
    if (ev.startsWith(SYNC_PREFIX) && !syncValues.has(ev)) {
      problems.push(`文档列出未登记在 SYNC_EVENTS 的 sync 通道: ${ev}`);
      continue;
    }
    if (!rustAll.has(ev) && !tsListen.has(ev) && !tsOnly(ev) && !rustOnly(ev)) {
      problems.push(`文档事件无生产/消费方: ${ev}`);
    }
  }

  return {
    violations: [...new Set(problems)],
    okMessage: `lint:events: OK（Rust ${rustAll.size} / TS ${tsListen.size} / 文档 ${docEvents.size} / 同步通道 ${syncValues.size}）`
  };
}

mainGate({ id: "lint:events", root: repoRoot(import.meta.url), scan }, import.meta.url);
