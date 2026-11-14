// JS 侧动效健康度门禁（2026-09-27 新增，补 CSS-only 文本扫描的盲区）：
//   1. [阻断] motion 弹簧豁免：import "motion"/"framer-motion" 的文件必须带
//      「spring: ok <理由>」行内豁免——motion 的 stiffness/damping 物理弹簧
//      不消费 --dur-*/--ease-* token，速度三档对它无效，属体系外动效，
//      必须显式声明豁免理由才允许存在。
//   2. [告警] rAF 自调度循环健康度：自调度循环（回调里再次 rAF 引用自身）
//      体内应出现 prefersReducedMotion / document.hidden / visibilitychange
//      任一健康信号（C11 实时性），或行内「raf: ok <原因>」豁免（计时数据、
//      一次性 FLIP 等非动画循环）。启发式有误报可能，故为告警级不阻断。
//
// 括号配平统一走 scripts/lib/source.mjs 的 matchDelimiter（唯一实现）；目录
// 遍历 / 相对路径走 walk / rel；退出码与 advisory 版式走 gate.mjs。
import fs from "node:fs";
import { join } from "node:path";
import { mainGate, repoRoot } from "./lib/gate.mjs";
import { matchDelimiter, rel, walk } from "./lib/source.mjs";

const HEALTHY_RE = /prefersReducedMotion|document\.hidden|visibilitychange/;

/** 提取「顶层函数声明 + 后续配平大括号」的函数体文本。
 *  起点必须是声明行内的第一个 `{`（声明折行到下一行时旧实现同样跳过）；
 *  收尾由 matchDelimiter 的花括号配平给出。 */
function extractBody(src, lineStart, lineEnd) {
  const open = src.indexOf("{", lineStart);
  if (open < 0 || open >= lineEnd) return null;
  const close = matchDelimiter(src, open, "ts");
  if (close < 0) return null;
  return src.slice(lineStart, close + 1);
}

/** rAF 参数段扫描：从每个 requestAnimationFrame( 起做括号配平，段内出现 name
 *  即视为自调度（直传函数名或箭头回指）。 */
function rafArgMentions(body, name) {
  const re = /requestAnimationFrame\s*\(\s*/g;
  let m;
  while ((m = re.exec(body)) !== null) {
    const open = m.index + m[0].length - 1;
    const close = matchDelimiter(body, open, "ts");
    const end = close < 0 ? body.length : close;
    // 上限 4000 字符：超长参数段（嵌套整段渲染逻辑）不作自调度判定。
    const seg = body.slice(open, Math.min(end + 1, open + 4000));
    if (seg.includes(name)) return true;
  }
  return false;
}

export function scan(root) {
  const srcDir = join(root, "src");
  const files = walk(srcDir, { ext: [".ts", ".tsx"] }).filter((f) => !/\.(test|spec)\.(ts|tsx)$/.test(f));
  const violations = [];
  const advisories = [];

  /* ═══ 1. motion 弹簧豁免（阻断级）═══ */
  const offenders = [];
  for (const f of files) {
    const raw = fs.readFileSync(f, "utf8");
    if (!/from\s+["'](motion|framer-motion)(\/[\w-]+)?["']/.test(raw)) continue;
    if (/spring:\s*ok\b/.test(raw)) continue;
    offenders.push(`  ${rel(root, f)}`);
  }
  if (offenders.length > 0) {
    violations.push(
      "[motion-spring] 以下文件引入 motion/framer-motion（物理弹簧不消费 --dur-*/--ease-* token，速度档无效），需在文件内加「spring: ok <理由>」豁免注记或改用 token 体系：\n" +
        offenders.join("\n")
    );
  }

  /* ═══ 2. rAF 自调度循环健康度（告警级启发式）═══ */
  const warnings = [];
  for (const f of files) {
    const src = fs.readFileSync(f, "utf8");
    const lines = src.split("\n");
    // 每行起始偏移（声明行内取 `{` 与报行号都要用）。
    const lineStarts = [];
    let off = 0;
    for (const line of lines) {
      lineStarts.push(off);
      off += line.length + 1;
    }
    const relPath = rel(root, f);
    // 候选循环函数：`function NAME(` 或 `const NAME = (`
    for (let i = 0; i < lines.length; i++) {
      const m = /^\s*(?:export\s+)?function\s+(\w+)\s*\(|^\s*const\s+(\w+)\s*=\s*(?:\([^)]*\)|\w+)\s*=>/.exec(lines[i]);
      const name = m?.[1] ?? m?.[2];
      if (!name) continue;
      const lineEnd = lineStarts[i] + lines[i].length;
      const body = extractBody(src, lineStarts[i], lineEnd);
      if (!body || !body.includes("requestAnimationFrame(")) continue;
      // 自调度：rAF 参数段（括号配平范围内）出现本函数名——直传（rAF(loop)）
      // 或箭头回指（rAF((t) => loop(t))）都命中；组件体内嵌套他人循环不误报。
      if (!rafArgMentions(body, name)) continue;
      // 豁免：函数体或其上方 3 行内「raf: ok <原因>」。
      let allowed = /raf:\s*ok\b/.test(body);
      for (let back = 1; back <= 3 && !allowed && i - back >= 0; back++) allowed = /raf:\s*ok\b/.test(lines[i - back]);
      if (allowed) continue;
      if (HEALTHY_RE.test(body)) continue;
      warnings.push(`  ${relPath}:${i + 1} ${name}() 自调度 rAF 循环体内无 reduce-motion/hidden 健康信号`);
    }
  }
  if (warnings.length > 0) {
    advisories.push(
      `[raf-health] ${warnings.length} 处自调度 rAF 循环缺健康信号（告警级；确属计时数据/一次性循环请加「raf: ok <原因>」行内豁免）：\n` +
        warnings.join("\n")
    );
  }

  const okMessage =
    "[motion-spring] motion 引入面检查通过（豁免注记齐备，bundle 隔离不受影响）。\n" +
    (warnings.length > 0
      ? `[raf-health] ${warnings.length} 处自调度 rAF 循环缺健康信号（见上）`
      : "[raf-health] rAF 自调度循环健康度检查通过。");

  return { violations, advisories, okMessage };
}

mainGate({ id: "check-js-anim", root: repoRoot(import.meta.url), scan }, import.meta.url);
