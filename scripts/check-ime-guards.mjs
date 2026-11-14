#!/usr/bin/env node
/**
 * lint:ime —— keydown Enter 判断的 IME 组合期守卫门禁（Q-6b，第四轮审查修复）。
 *
 * 拦截目标：keydown 处理器体内判断 `key === "Enter"`（含 ==/!==/!=、e.key /
 * event.key / nativeEvent.key、单双引号变体）而同体内没有 isComposing 守卫。
 * Chromium 在 IME 组合期按 Enter 确认候选词时，keydown 仍以 key==="Enter"
 * 派发且 nativeEvent.isComposing===true——裸判断会把「回车选字」误当作提交
 * （第四轮 Q-6：NotesWidget 主输入/书签表单等 9 处实锤，拼音串被存成便签）。
 * 正确范式见 WidgetCanvas.tsx 与 PromptDialog.tsx：
 *   if (e.key === "Enter" && !e.nativeEvent.isComposing) doSave();
 *
 * K1 之后推荐走共享契约 `src/lib/overlay-keyboard.ts::isComposingEvent(e)`
 * （统一 `nativeEvent.isComposing || keyCode === 229` 口径）：
 *   if (e.key === "Enter" && !isComposingEvent(e)) doSave();
 * 门禁按 token 识别，`isComposing` 与 `isComposingEvent` 同等计入守卫
 * （`\bisComposing\b` 匹配不到 `isComposingEvent`，故两者显式并列）。
 *
 * 扫描形态（src 下全部 .ts/.tsx，排除 *.test.*、*.spec.* 与 src/.mimosa 扫描产物）：
 *  1) JSX 属性 `onKeyDown={...}`——从 `{` 起字符串感知花括号配对提取处理器体
 *     （表达式体 `(e) => e.key === "Enter" && add()` 同样覆盖）；
 *  2) 对象属性 `onKeyDown: (e) => {...}`——inputProps 注入形态（设置窗
 *     notes.tsx 的编辑行就是这么挂的）；
 *  3) `addEventListener("keydown", ...)`——内联箭头/函数表达式按括号配对提取；
 *     具名引用（onKey）回同文件解析函数定义体；解析不到时保守取其后 25 行
 *     窗口（宁可多报再由 ALLOWLIST 收敛，不可漏报）。
 *
 * 语义级自动豁免（不算违规，无需登记）：
 *  - 处理器体内出现 isComposing（注释里的不算——语料先剥注释再分析）；
 *  - 同体内同时比较 key 与 " "（空格）——Enter+Space 是非文本元素的无障碍
 *    激活范式（按钮 / role=option / 网格单元），文本提交处理器不会配空格。
 *
 * 其余命中 → ALLOWLIST（内容锚定：文件路径 + 处理器体，行号漂移不失效），
 * 每条必须带理由。未豁免命中 exit 1。
 *
 * 注释剥离 / 字符串感知括号配平统一走 scripts/lib/source.mjs（唯一 lexer 与
 * 唯一 matchDelimiter）；此前本脚本自带 skipString + matchDelim 两份私有实现。
 */
import fs from "node:fs";
import { join } from "node:path";
import { mainGate, repoRoot } from "./lib/gate.mjs";
import { matchDelimiter, rel, stripComments, walk } from "./lib/source.mjs";

/** 从 start（值的首字符）起提取「表达式值」：深度 0 遇 `,` `}` `)` 即止。
 *  用于对象属性形态与 addEventListener 实参的处理器值提取（箭头块体的
 *  花括号会使深度 >0，不会提前截断）。返回 { text, end }。
 *  括号配平（含字符串/模板串内的括号）交给 source.mjs 的 matchDelimiter。 */
function extractValue(text, start) {
  let i = start;
  while (i < text.length) {
    const c = text[i];
    if (c === "(" || c === "{" || c === "[") {
      const close = matchDelimiter(text, i, "ts");
      if (close < 0) break;
      i = close + 1;
      continue;
    }
    if (c === ")" || c === "}" || c === "]" || c === ",") return { text: text.slice(start, i), end: i };
    i++;
  }
  return { text: text.slice(start, i), end: i };
}

/** 具名函数解析：在文件内找 `function NAME(` 或 `const NAME =`，花括号配对取函数体。
 *  X-4（第五轮审查修复）：同名多定义时返回**全部**定义体（数组）——旧实现对
 *  defs 循环内取第一个定义体 return，CommandPalette 的两个 `const onKey`
 *  （呼出键处理器 / Enter 处理器）使 listener 被错配到无 Enter 判断的第一个
 *  定义体，第二个定义体的裸 Enter 静默漏检。改为调用侧对全部定义体逐个体检
 *  查（并集语义：任一同名定义体含 Enter 判断且无 isComposing 即违规），漏报
 *  向收敛，且行号按各自定义体精确定位。 */
function resolveNamedFn(stripped, name) {
  const defs = [];
  const fnRe = new RegExp(
    `(?:function\\s+${name}\\s*\\([^)]*\\)\\s*(?:\\{)|(?:const|let|var)\\s+${name}\\s*=\\s*(?:async\\s+)?(?:\\([^)]*\\)\\s*=>|function\\b[^{]*))`,
    "g"
  );
  let m;
  while ((m = fnRe.exec(stripped)) !== null) defs.push(m);
  const bodies = [];
  for (const def of defs) {
    const braceIdx = stripped.indexOf("{", def.index + def[0].length - 1);
    // const NAME = (e) => { … }：def[0] 已含 `=>`，其后第一个 `{` 即函数体；
    // function NAME(…) {：同理。找不到 `{`（表达式体箭头）则退回 extractValue。
    if (braceIdx < 0) continue;
    const close = matchDelimiter(stripped, braceIdx, "ts");
    if (close < 0) continue;
    bodies.push({ text: stripped.slice(braceIdx, close + 1), base: braceIdx });
  }
  return bodies;
}

const enterRe = /\bkey\s*(?:===|==|!==|!=)\s*(["'`])Enter\1/g;
const escRe = /\bkey\s*(?:===|==|!==|!=)\s*(["'`])Escape\1/g;
/* K1：组合守卫的唯一口径是 lib/overlay-keyboard 的 `isComposingEvent(e)`。
   `\bisComposing\b` 匹配不到 `isComposingEvent`（后续 `E` 是词字符），两者并列。 */
const composeRe = /\bisComposing(?:Event)?\b/;
const spacePairRe = /\bkey\s*(?:===|==|!==|!=)\s*(["']) {1}\1/;
/* FE-13：支配性早退形态——`if (…isComposing…) { return/throw`（单层括号，
   组合守卫条件不会嵌套括号；throw 同计，两者都终结分支）。
   K1：额外接受 `if (isComposingEvent(e)) return`（共享契约的调用形态，含可选的
   `!` 与一层实参括号；前缀允许 `e.` / `e.nativeEvent.` 这类属性链）。 */
const guardReturnRe =
  /if\s*\(\s*!?\s*(?:[\w$]+\.)*isComposing(?:Event)?\s*(?:\([^()]*\))?\s*\)\s*\{?\s*(?:return|throw)/;

/* ═══ ALLOWLIST（内容锚定：relPath + 处理器体；带理由）═══
   语义豁免（isComposing / Enter+Space 激活范式）之外的历史存量。第四轮
   Q-6 清单只覆盖 widget 层 9 处高频面，这些站点是审查清单外的存量债——
   登记在案防止新增裸 Enter 判断浑水摸鱼，后续批次补守卫后逐条删除。 */
const ALLOWLIST = [
  {
    re: /components\/ui\/controls\.tsx[\s\S]*?\bcommit\(\)/,
    reason: "数字步进输入框（inputMode=numeric）：IME 不参与纯数字输入，无组合期误提交面"
  },
  {
    re: /features\/pomodoro\/PomodoroPanel\.tsx[\s\S]*?\(e\.target as HTMLInputElement\)\.blur\(\)/,
    reason: "数字步进输入框（inputMode=numeric）：IME 不参与纯数字输入，无组合期误提交面"
  },
  {
    re: /features\/pomodoro\/PomodoroPanel\.tsx[\s\S]*?addCustomEvent\(\)/,
    reason: "存量：自定义事件输入框 Enter 添加（第四轮清单外，待补 isComposing）"
  },
  /* §1.1：时区输入框（zones 编辑器）随 QuickFieldRow 迁到
     widget/quick-field-row.tsx 并已补 !e.nativeEvent.isComposing 守卫，原锚删除。 */
  {
    re: /features\/deadlines\/DeadlinePanel\.tsx[\s\S]*?saveEdit\(\)/,
    reason: "存量：截止事项编辑行 Enter 提交（第四轮清单外，待补 isComposing）"
  },
  {
    re: /features\/tasks\/TodayTasksPanel\.tsx[\s\S]*?saveEdit\(\)/,
    reason: "存量：今日任务编辑行 Enter 提交（第四轮清单外，待补 isComposing）"
  },
  /* X-23（第五轮审查修复）：HabitWidget 新增/改名两处输入框（原锚一条覆盖
     add()/saveRename(h) 两处）已补 !e.nativeEvent.isComposing 守卫，锚删除。 */
  /* K1（2026-11）：SnipView 文字工具 textarea 的 Enter 提交已补
     `!isComposingEvent(e)` 守卫（共享契约），原存量锚随之失效并删除。 */
  {
    re: /features\/settings\/configs\/planner\.tsx[\s\S]*?(?:settle\(false\)|e\.currentTarget\.blur\(\))/,
    reason: "存量：计划表设置编辑行 Enter 提交（第四轮清单外，待补 isComposing）"
  },
  {
    re: /features\/settings\/configs\/media\.tsx[\s\S]*?addUrl\(\)/,
    reason: "存量：媒体源 URL 输入框 Enter 添加（URL 输入，IME 面低）"
  },
  {
    re: /features\/settings\/configs\/connect\.tsx[\s\S]*?commitPort\(\)/,
    reason: "存量：端口输入框 Enter 提交（纯数字输入，IME 面低）"
  },
  {
    re: /features\/settings\/configs\/notification-center\.tsx[\s\S]*?commitPort\(\)/,
    reason: "存量：端口输入框 Enter 提交（纯数字输入，IME 面低）"
  },
  /* P3-43（第十轮修复）：SettingsView 城市输入框（commitCity/addExtraCity）
     已补 !e.nativeEvent.isComposing 守卫，锚删除。 */
  {
    re: /features\/settings\/pages\/DockPage\.tsx[\s\S]*?commitFocusBg\(\)/,
    reason: "存量：dock 背景值输入框 Enter 提交（第四轮清单外，待补 isComposing）"
  },
  {
    re: /features\/settings\/pages\/GeneralPage\.tsx[\s\S]*?commitBlacklist\(\)/,
    reason: "存量：黑名单输入框 Enter 添加（第四轮清单外，待补 isComposing）"
  },
  {
    re: /features\/settings\/pages\/StylePage\.tsx[\s\S]*?commit\(\)/,
    reason: "存量：样式数值输入框 Enter 提交（第四轮清单外，待补 isComposing）"
  },
  {
    re: /features\/settings\/pages\/UpdatePage\.tsx[\s\S]*?commitEndpoint\(\)/,
    reason: "存量：更新端点输入框 Enter 提交（URL 输入，IME 面低）"
  },
  {
    re: /features\/settings\/pages\/TaskbarPage\.tsx[\s\S]*?\badd\(\)/,
    reason: "存量：任务栏排除列表输入框 Enter 添加（第四轮清单外，待补 isComposing）"
  },
  /* §1.1：十六进制色值输入框随 ColorRow 迁到 components/ui/color-row.tsx 并已补
     `!e.nativeEvent.isComposing` 守卫，原锚删除。 */
  {
    re: /features\/settings\/BezierCurveEditor\.tsx[\s\S]*?commitTexts\(texts\)/,
    reason: "存量：贝塞尔编辑器数值输入框 Enter 提交（纯数字，IME 面低）"
  },
  /* FE-B3（第九轮审查）：设置搜索框 Enter 已补 !e.nativeEvent.isComposing
     守卫（组合期回车确认候选词不跳转），锚删除。 */
  /* X-5（第五轮审查修复）：JSX 具名引用形态（onKeyDown={handler}）补定义体
     解析后浮出的两处既有站点——形态上缺 isComposing，语义上均无 IME 面：
     焦点不在文本输入框时 IME 不会进入组合期，keydown 不会有 isComposing=true。 */
  {
    re: /features\/settings\/shared\.tsx \[onKeyDown-ref:menuKeyDown\][\s\S]*?onChange\(o\.id\)/,
    reason: "Dropdown 菜单 listbox 键盘巡览 Enter 激活：焦点在菜单容器（非文本输入），无 IME 面"
  },
  {
    re: /features\/super-panel\/SuperPanelView\.tsx \[onKeyDown-ref:onPanelKeyDown\][\s\S]*?c\?\.run\(\)/,
    /* P2-36（2026-10-25 复审第二轮）：原理由「target===currentTarget 守卫确保焦点在
       面板容器」已失真——P3-51 把初始焦点移到 role=listbox 列表后，该守卫会把
       最常见的「打开即 Enter」直接 return（功能失效）。守卫已改为
       `t !== e.currentTarget && t !== listRef.current`，放行的两个位置（面板根 /
       列表容器）都不是文本输入，IME 组合期不会把回车交给它们——豁免成立，
       理由按实际放行条件重写。 */
    reason: "超级面板容器级 Enter 激活高亮项：只放行焦点在面板根或 role=listbox 列表容器（均非文本输入，IME 无组合期）"
  },
  /* X-4（第五轮审查修复）：原锚 24（CommandPalette runWithPreference(c)，理由
     「列表激活范式；输入框直搜场景待复核」）删除——命令面板主交互是搜索输入框
     直搜，IME 组合期回车选词会误执行高亮命令，已补 !e.isComposing 守卫；该锚
     此前因 resolveNamedFn 同名多定义错配从未实际触发（死锚），守卫加上后彻底失效。 */
  {
    re: /widget\/widgets\/UnitConverterWidget\.tsx[\s\S]*?recordCurrent\(\)/,
    reason: "存量：单位换算输入框 Enter 记录（数值输入，IME 面低）"
  }
  /* 2026-11-07 清理：QuickNoteView 的 Ctrl/Cmd+Enter 保存锚（修饰键组合在
     IME 组合期不触发保存语义）已不再命中任何违规，按死锚规则删除。 */
  /* FE-2（第八轮审查）死锚清理 ×3：ColorPicker 窗级 Enter（X-23 批已补守卫）、
     CalendarWidget 周视图行激活（X-23 批已入空格激活语义豁免，注释原称「锚
     保留待死锚检测报告后清理」——即现在）、PromptDialog 窗级 Enter（FE-2 给
     窗级捕获处理器补了顶部 isComposing 让位，覆盖原锚的绕行论证）。 */
];

export function scan(root) {
  const files = walk(join(root, "src"), { ext: [".ts", ".tsx"] }).filter((f) => !/\.(test|spec)\.(ts|tsx)$/.test(f));

  const violations = [];
  /* X-4（第五轮审查修复）：同名定义体并集检查下，同一处理器体可能经多个挂载点
     重复进入检查（CommandPalette 两个 addEventListener("keydown", onKey) 各自对
     全部同名定义体扫一遍）——按文件+命中绝对偏移去重，一处违规只计一次。 */
  const seenHits = new Set();
  let handlerCount = 0;

  // 文件级缓存（stripped 与 raw 行表）
  const cache = new Map();
  function load(file) {
    if (!cache.has(file)) {
      const raw = fs.readFileSync(file, "utf8");
      // 剥注释但保长度保换行（行号不漂移；注释里的 isComposing / Enter 示例不算数）
      cache.set(file, { raw, stripped: stripComments(raw, "ts"), rawLines: raw.split(/\r?\n/) });
    }
    return cache.get(file);
  }
  const strippedLineOf = (file, abs) => load(file).stripped.slice(0, abs).split("\n").length;
  const rawLinesOf = (file) => load(file).rawLines;

  function checkHandler(file, kind, handlerText, base) {
    handlerCount++;
    /* FE-13（第九轮审查）：整处理器粒度的 guarded 判定有盲区——Enter 分支的
       `!e.isComposing` 使整个 onKey 被豁免，同体内裸判断的 Escape 分支随之
       漏检（CommandPalette 实锤）。改为按分支就近判定：每一处 Enter/Escape
       判断独立要求（a）同条件式内有 isComposing（`&& !e.isComposing` 同款，
       从最近语句边界到判断后首个 `;` 的区间内出现即算），或（b）判断之前存在
       `if (…isComposing…) return/throw` 支配性早退（顶层早退护全部分支）。
       注释里的 isComposing 不算——语料已剥注释。注意：这里直接内联 flag 逻辑
       （exec 自然推进 lastIndex）——若在循环体内调 flagMatches，它会复位
       共享正则的 lastIndex 使外层从头重扫，死循环。 */
    const branchGuarded = (idx) => {
      // (a) 同条件式守卫：语句边界（; { } 之后）到判断后首个分号的区间。
      const stmtStart =
        Math.max(
          handlerText.lastIndexOf(";", idx),
          handlerText.lastIndexOf("{", idx),
          handlerText.lastIndexOf("}", idx)
        ) + 1;
      const semi = handlerText.indexOf(";", idx);
      const stmtEnd = semi < 0 ? handlerText.length : semi;
      if (composeRe.test(handlerText.slice(stmtStart, stmtEnd))) return true;
      // (b) 支配性早退：判断之前有 `if (…isComposing…) { return/throw`。
      return guardReturnRe.test(handlerText.slice(0, idx));
    };
    /* Enter 判断（全形态，Q-6b 原口径）与 Escape 判断共用一套逐分支扫描。
       Enter+Space 是非文本元素的无障碍激活范式，语义豁免维持整处理器级。 */
    const scanBranches = (what, re, enabled) => {
      if (!enabled) return;
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(handlerText)) !== null) {
        if (branchGuarded(m.index)) continue;
        const abs = base + 1 + m.index; // handlerText 起于 base+1
        const seen = `${file}:${what}:${abs}`;
        if (seenHits.has(seen)) continue;
        seenHits.add(seen);
        const line = strippedLineOf(file, abs);
        const rawLine = rawLinesOf(file)[line - 1] ?? "";
        violations.push({
          file,
          line,
          kind,
          what,
          raw: rawLine.trim(),
          ctx: `${rel(root, file)} [${kind}]\n${handlerText}`
        });
      }
      re.lastIndex = 0;
    };
    scanBranches("Enter", enterRe, !spacePairRe.test(handlerText));
    /* FE-2（第八轮审查）：Escape 判断纳入窗级守卫检查——IME 组合期按 Esc
       取消候选时 Chromium 派发 keydown(Escape, isComposing=true)，窗级
       （addEventListener）监听先于/绕过输入框自身守卫收到事件并把整层弹窗
       关掉（PromptDialog 窗级捕获层实锤：草稿随对话框一起丢）。窗级形态
       焦点无关、危害实证，入门禁；组件级 onKeyDown（容器挂载，无输入框的
       面 IME 不组合）按代码守卫 + 注释口径处理，不入静态检查（已知边界，
       同 EN-11 的 fail-open 备案风格）。FE-13 起同样按分支判定。 */
    scanBranches("Escape", escRe, kind.startsWith("listener"));
  }

  for (const file of files) {
    const { stripped } = load(file);
    // 1) JSX 属性形态 onKeyDown={…}
    const attrRe = /\bonKeyDown\s*=\s*\{/g;
    let m;
    while ((m = attrRe.exec(stripped)) !== null) {
      const open = m.index + m[0].length - 1;
      const close = matchDelimiter(stripped, open, "ts");
      if (close < 0) continue;
      const body = stripped.slice(open + 1, close);
      /* X-5（第五轮审查修复）：`onKeyDown={handler}` 具名引用形态提取出的
         "处理器体"只是标识符字符串，旧实现直接送检（Enter 判断永不命中），
         与 addEventListener 形态的 resolveNamedFn 路径不对称——DockTypePicker
         搜索框的裸 Enter 因此静默漏检。识别纯标识符后回同文件解析全部定义体
         逐个检查；解析不到（props 透传等跨文件来源）维持原样放行。定义体内
         无 Enter 判断的具名处理器（DatePicker/WidgetGallery 等）天然不命中，
         不引入误报增量。 */
      const id = /^[A-Za-z_$][\w$]*$/.exec(body.trim());
      if (id) {
        for (const r of resolveNamedFn(stripped, id[0])) checkHandler(file, `onKeyDown-ref:${id[0]}`, r.text, r.base);
      } else {
        checkHandler(file, "onKeyDown", body, open);
      }
    }
    // 2) 对象属性形态 onKeyDown: …（inputProps 注入）
    const propRe = /\bonKeyDown\s*:\s*/g;
    while ((m = propRe.exec(stripped)) !== null) {
      let s = m.index + m[0].length;
      while (s < stripped.length && /\s/.test(stripped[s])) s++;
      if (stripped[s] !== "(" && stripped[s] !== "f" && stripped[s] !== "a") {
        /* EN-6（第七轮审查）：X-5 只修了 JSX 形态的具名引用半边——对象属性
           形态（inputProps: { onKeyDown: onKey }）此前直接跳过，具名处理器
           的裸 Enter 静默漏检。与 JSX 分支同款：回同文件解析全部定义体逐个
           检查；解析不到（props 透传等跨文件来源）维持放行。 */
        const idm = /^[A-Za-z_$][\w$]*/.exec(stripped.slice(s));
        if (idm) {
          for (const r of resolveNamedFn(stripped, idm[0])) {
            checkHandler(file, `onKeyDown-prop-ref:${idm[0]}`, r.text, r.base);
          }
        }
        propRe.lastIndex = m.index + m[0].length;
        continue;
      }
      const v = extractValue(stripped, s);
      checkHandler(file, "onKeyDown:", v.text, s);
      propRe.lastIndex = m.index + m[0].length;
    }
    // 3) addEventListener("keydown", …)
    const lRe = /\baddEventListener\(\s*(["'])keydown\1\s*,/g;
    while ((m = lRe.exec(stripped)) !== null) {
      let s = m.index + m[0].length;
      while (s < stripped.length && /\s/.test(stripped[s])) s++;
      const idm = /^[A-Za-z_$][\w$]*/.exec(stripped.slice(s));
      if (idm && stripped[s] !== "(") {
        // 具名引用：解析同文件全部同名函数定义体逐个检查（X-4 并集语义，
        // 同名多定义不再错配到第一个）；解析不到退 25 行保守窗口
        const resolved = resolveNamedFn(stripped, idm[0]);
        if (resolved.length > 0) {
          for (const r of resolved) checkHandler(file, `listener:${idm[0]}`, r.text, r.base);
        } else {
          const nl = stripped.indexOf("\n", m.index);
          const from = stripped.lastIndexOf("\n", m.index) + 1;
          const winEnd = Math.min(
            stripped.length,
            nl +
              1 +
              stripped
                .slice(nl + 1)
                .split("\n")
                .slice(0, 25)
                .join("\n").length
          );
          checkHandler(file, `listener-window:${idm[0]}`, stripped.slice(from, winEnd), from);
        }
      } else {
        const v = extractValue(stripped, s);
        checkHandler(file, "listener:inline", v.text, s);
      }
    }
  }

  const flagged = [];
  let allowHits = 0;
  for (const a of ALLOWLIST) a.hit = false; // X-24：死锚检测的命中标记
  for (const v of violations) {
    const hit = ALLOWLIST.find((a) => a.re.test(v.ctx));
    if (hit) {
      hit.hit = true;
      allowHits++;
      continue;
    }
    flagged.push(v);
  }

  console.log(
    `[ime] 扫描 ${files.length} 个文件，keydown 处理器 ${handlerCount} 个；Enter/窗级 Escape 判断 ${violations.length} 处` +
      `（语义豁免外，其中 ${allowHits} 处命中 ALLOWLIST 存量登记）`
  );

  /* X-24（第五轮审查修复）：ALLOWLIST 死锚检测——锚指向的代码已修复/已删除时
     违规不再产生、锚永不匹配，锚腐化此前静默（本轮实证：ColorPicker 守卫加上后
     其锚即死；X-4 错配的锚 24 从未活过）。console.warn warning 级输出、不改变
     退出码：内容锚定方向本身良好（漂移即 fail-closed 报错），死锚只是卫生债，
     提示后来者择机清理。 */
  const advisories = [];
  const dead = ALLOWLIST.filter((a) => !a.hit);
  if (dead.length > 0) {
    advisories.push(
      `[ime] 警告：${dead.length} 条 ALLOWLIST 锚本轮未命中任何违规（锚指向的代码已修复/已删除时锚即失效，应清理）：\n` +
        dead.map((a) => `  - ${a.reason}`).join("\n")
    );
  }

  if (flagged.length === 0) {
    return {
      violations: [],
      advisories,
      okMessage: "[ime] OK：全部 Enter / 窗级 Escape 判断均有 isComposing 守卫 / 语义豁免 / 存量登记"
    };
  }
  return {
    violations: [
      `[ime] ${flagged.length} 处 keydown Enter/窗级 Escape 判断缺 isComposing 守卫` +
        `（IME 组合期「回车选字」/「Esc 取消候选」会被误当作提交/关闭）：\n` +
        flagged
          .map((v) => `  ${rel(root, v.file)}:${v.line}  [${v.kind}·${v.what}]  ${v.raw.slice(0, 110)}`)
          .join("\n") +
        '\n  修复：if (e.key === "Enter" && !e.nativeEvent.isComposing) …（对齐 WidgetCanvas.tsx / PromptDialog.tsx 范式）'
    ],
    advisories
  };
}

mainGate({ id: "lint:ime", root: repoRoot(import.meta.url), scan }, import.meta.url);
