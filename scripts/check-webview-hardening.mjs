#!/usr/bin/env node
/**
 * WebView 加固门禁（P2-8 / 2026-11-03 复审）。
 *
 * 应用窗口统一走 `WebviewWindowBuilder::new(...).harden()`（导航守卫 +
 * 拒绝 window.open 新窗）。新增窗口若忘了 `.harden()`，运行时没有编译错误、
 * 也不会有任何提示——远程导航可能接管受信 label 或新建受信 webview。
 *
 * 这里做源码级静态检查：每个 `WebviewWindowBuilder::new` 到 `.build()` 之间
 * 必须出现 `.harden()`；外部 URL 预览窗口（web-preview）是显式例外——它的
 * 初始 URL 是外站，`navigation_allowed` 会拒绝，故在 allowlist 里写明原因。
 *
 * 卫星窗（launcher / snip / super-panel / taskbar-net / quick-note）已收口到
 * `src-tauri/src/satellite_window.rs::build_satellite_window` 的一条 builder 链
 * 上（`.harden()` 写死在其中，调用点无从遗漏）；新卫星窗请走该配方，不要
 * 在业务模块里再手搓一串 builder。
 *
 * 目录遍历 / 相对路径统一走 scripts/lib/source.mjs；退出码与报告版式走
 * scripts/lib/gate.mjs。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mainGate, repoRoot } from "./lib/gate.mjs";
import { rel, walk } from "./lib/source.mjs";

/** 窗口 label → 豁免原因。新增例外必须同时说明「为什么不能挂通用守卫」。 */
const ALLOW = new Map([
  ["web-preview", "外部 URL 预览：navigation_allowed 只放行应用自身 origin，通用守卫会拒绝其初始外站 URL"]
]);

export function scan(root) {
  const problems = [];
  for (const file of walk(join(root, "src-tauri", "src"), { ext: [".rs"] })) {
    const src = readFileSync(file, "utf8");
    const relPath = rel(root, file);
    const re = /WebviewWindowBuilder::new/g;
    let m;
    while ((m = re.exec(src))) {
      const start = m.index;
      const buildAt = src.indexOf(".build()", start);
      const segment = src.slice(start, buildAt < 0 ? start + 2000 : buildAt);
      const line = src.slice(0, start).split("\n").length;
      if (buildAt < 0) {
        problems.push(`${relPath}:${line}: 找不到 .build()，无法确认是否挂加固（fail-closed）`);
        continue;
      }
      if (/\.harden\(\)/.test(segment)) continue;
      // 取第一个字符串字面量作为 label（典型：new(app, "settings", …)）。
      const label = /"([a-z][a-z0-9-]*)"/.exec(src.slice(start, Math.min(src.length, start + 400)))?.[1];
      if (label && ALLOW.has(label)) continue;
      problems.push(
        `${relPath}:${line}: WebviewWindowBuilder::new 未调用 .harden()${label ? `（label=${label}）` : ""}；新增窗口必须挂导航守卫/新窗拒绝，或在脚本 ALLOW 中写明例外原因`
      );
    }
  }
  return { violations: problems, okMessage: "lint:webview: OK" };
}

mainGate({ id: "lint:webview", root: repoRoot(import.meta.url), scan }, import.meta.url);
