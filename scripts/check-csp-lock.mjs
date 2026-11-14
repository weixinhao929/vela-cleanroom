#!/usr/bin/env node
/**
 * SEC-3（第七轮审查）：Tauri CSP 形态锁——tauri.conf.json 是严格 JSON 不能
 * 携带注释，CSP 的取舍说明与「不得再放宽」防线落在本脚本：
 *
 *  - `style-src 'self' 'unsafe-inline'`：小组件系统（内联几何/主题样式）与
 *    动效库的内联样式是结构性需求。它使「样式注入型」缺陷的爆炸半径从无
 *    变有，因此**锁死为唯一基线**——再放宽（unsafe-eval / 通配）或误删
 *    （小组件样式当场塌掉）都直接 fail。
 *  - `script-src 'self'`：锁死，禁止 unsafe-eval / unsafe-inline / 通配。
 *  - `object-src 'none'`、`base-uri 'self'`、`form-action 'self'`：锁死。
 *  - connect-src 白名单只能收不能放（比对基线集合，新增源即 fail——新增
 *    外呼需求须同步更新本脚本基线并说明用途）。
 *
 * FL-06（2026-10-24 全局审查）：此前只有 connect-src 有白名单基线，
 * img-src / media-src / font-src 只受「危险源黑名单」约束——`https://任意域名`
 * 不是通配符、也不含 unsafe-eval，于是**图片/字体面的外呼源可以悄悄加**：
 * 书签 favicon 直连 DuckDuckGo/Google 就是这么进来的，而「CSP 已锁死」的判断
 * 其实有一条缝。现在三条指令一并进白名单基线（新增源即 fail），并显式断言
 * `dangerousDisableAssetCspModification` 未开启——它是唯一能让 Tauri 放弃
 * 「把 asset 协议源注入 CSP」的开关，开了等于绕过本脚本对 asset: 的对账。
 * favicon 若要改成 Rust 侧代理 + 本地缓存，另走 Rust 批次；在此之前
 * 两个 favicon 外呼源仍留在基线里（看得见，才能被收敛）。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { GateSetupError, mainGate, repoRoot } from "./lib/gate.mjs";

/* 说明：CSP 校验是「配置形态」检查，不扫源码树，故不使用 scripts/lib/source.mjs。
   门禁执行器（exit code / advisory 口径）统一走 scripts/lib/gate.mjs。 */

/** 解析 CSP 为指令表（小写指令名 → 源数组；值可能含空格的单源如 host）。 */
function parseDirectives(csp) {
  const directives = {};
  for (const part of csp.split(";")) {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    directives[tokens[0].toLowerCase()] = tokens.slice(1).map((s) => s.toLowerCase());
  }
  return directives;
}

export function scan(root) {
  const confPath = join(root, "src-tauri", "tauri.conf.json");
  let conf;
  try {
    conf = JSON.parse(readFileSync(confPath, "utf8"));
  } catch (err) {
    throw new GateSetupError(`csp-lock: 读不到 ${confPath}（${err.message}）——CSP 形态锁失去依据`);
  }
  const csp = conf?.app?.security?.csp;
  const violations = [];
  const advisories = [];

  if (typeof csp !== "string" || csp.length === 0) {
    return { violations: ["csp-lock: app.security.csp 缺失——Tauri 缺省不注入 CSP，必须显式配置"] };
  }

  const directives = parseDirectives(csp);

  const expectSources = (name, expected) => {
    const got = directives[name] ?? [];
    const want = expected.map((s) => s.toLowerCase());
    const missing = want.filter((s) => !got.includes(s));
    const extra = got.filter((s) => !want.includes(s));
    if (missing.length > 0) violations.push(`${name}: 缺少锁死源 ${missing.join(" ")}`);
    if (extra.length > 0) violations.push(`${name}: 出现基线外源 ${extra.join(" ")}——放宽须先更新本门禁并说明用途`);
  };

  // 锁死面：script/object/base/form-action 精确匹配；style 允许的基线即全量。
  expectSources("script-src", ["'self'"]);
  expectSources("style-src", ["'self'", "'unsafe-inline'"]);
  expectSources("object-src", ["'none'"]);
  expectSources("base-uri", ["'self'"]);
  expectSources("form-action", ["'self'"]);
  expectSources("default-src", ["'self'"]);

  /* 外呼/资源源白名单（只能收不能放）。新增源即 fail——先在本表登记并写明
   用途，再改 tauri.conf.json；两者顺序反了会被本门禁拦下。
   `'self'` / `data:` / `blob:` 是本地协议与内联数据，不算外呼面。 */
  const SOURCE_BASELINES = {
    "connect-src": [
      "'self'",
      "ipc:",
      "http://ipc.localhost",
      "https://api.open-meteo.com",
      "https://geocoding-api.open-meteo.com",
      "https://air-quality-api.open-meteo.com",
      "https://archive-api.open-meteo.com",
      "https://lrclib.net",
      "https://open.er-api.com",
      "https://api.frankfurter.app",
      "https://speed.cloudflare.com",
      "https://www.gstatic.com",
      "https://ipwho.is",
      "https://api.ip.sb"
    ],
    /* FL-06：书签 favicon 直连（BookmarksWidget）——隐私面最大的一处，
     改成 Rust 代理后从这里删掉。 */
    "img-src": [
      "'self'",
      "data:",
      "blob:",
      "asset:",
      "http://asset.localhost",
      "https://icons.duckduckgo.com",
      "https://www.google.com"
    ],
    "media-src": ["'self'", "asset:", "http://asset.localhost", "blob:"],
    "font-src": ["'self'", "data:"]
  };

  for (const [name, baseline] of Object.entries(SOURCE_BASELINES)) {
    const allowed = new Set(baseline);
    const got = directives[name];
    if (!got) {
      advisories.push(`csp-lock: ${name}: 指令缺失（会回落到 default-src 'self'，比基线更严——确认是有意收紧）`);
      continue;
    }
    const newSrc = got.filter((s) => !allowed.has(s));
    if (newSrc.length > 0) {
      violations.push(`${name}: 新增源 ${newSrc.join(" ")}——须先在本脚本基线登记并说明用途（外呼面只能收不能放）`);
    }
  }

  /* dangerous* 逃生门：开了就等于本脚本对 asset: 源的对账失去意义。 */
  const dangerous = conf?.app?.security?.dangerousDisableAssetCspModification;
  if (dangerous !== undefined && dangerous !== false) {
    const on = dangerous === true ? "全部指令" : JSON.stringify(dangerous);
    violations.push(
      `app.security.dangerousDisableAssetCspModification = ${on}——该开关让 Tauri 不再向 CSP 注入 asset 协议源，` +
        `图片/字体/媒体面的白名单随之失效；确需按指令关闭时请先在本门禁里改成显式例外`
    );
  }

  // 通配符与危险源全指令扫荡（img/media/font 等任何指令都不例外）。
  for (const [name, sources] of Object.entries(directives)) {
    for (const s of sources) {
      if (s === "*" || s === "http:" || s === "https:" || s.includes("unsafe-eval")) {
        violations.push(`${name}: 危险源 ${s}（通配 / 协议全放 / unsafe-eval 一律禁止）`);
      }
    }
  }

  return {
    violations,
    advisories,
    okMessage:
      "csp-lock: CSP 形态与锁死基线一致" +
      "（style-src 'unsafe-inline' 为小组件系统结构性基线；connect/img/media/font 外呼源均在白名单内，新增即失败；" +
      "dangerousDisableAssetCspModification 未开启）"
  };
}

mainGate({ id: "lint:csp", root: repoRoot(import.meta.url), scan }, import.meta.url);
