#!/usr/bin/env node
// A-5：窗口闸门清单扫描（E-18 后为硬门禁：清单非空即 exit 1）。自定义 Tauri 命令不受
// capability 门控，任何 webview 都能调用——带 Window/WebviewWindow 参数的
// 命令必须有 trusted_window / settings_only_window / require_trusted /
// require_settings_window / require_cap 之一的闸门（或内联 label 白名单判断）。
// P1-5 后新增的 `require_cap(&window, Cap::X)` 是推荐写法（按能力档声明），
// 也计入闸门痕迹。
// 漏写门控没有编译期提示，本脚本把「带窗口参数但正文无任何闸门痕迹」的
// 命令列成清单：新条目出现时人工复核是否需要补闸（无窗口访问面的命令
// 可加 `// gate: none needed（<原因>）` 标注豁免，从清单消掉）。
//
// E-6（全局深审）：**无窗口参数**的命令不再默认豁免——此前它们不在扫描
// 范围（灵动岛审查 P2-19 记入的盲区），web-preview 远程页因此可调
// check_paths_exist / window_ops 族等敏感命令（现已全部补闸）。现在无窗口
// 参数的命令必须带 `// gate: none needed（<原因>）` 显式豁免，否则进清单；
// 新命令默认应带 window 参数并挂闸门，而不是依赖人工想起。
//
// FL-10（2026-10-24 全局审查）：判定前**剥掉注释**再匹配闸门痕迹——此前
// GATE_RE 作用在含注释的原文上，命令体里任何提到 `require_trusted(` 的注释
// （哪怕只是「这里应该加 require_trusted」的 TODO）都会让它被判为有闸门，
// 硬门禁的判定依据可被一行注释满足。现在只有**代码**里的闸门才算数；
// 豁免标注仍从注释里读，但 `gate: none` 必须带非空理由（`gate: none needed
// （<原因>）`），空理由/占位词（TODO、无、n/a）视为未豁免——否则豁免本身
// 又会变成一行 `// gate: none` 的万能通行证。理由只能写在**同一段注释**里：
// `// gate: none` 下一行就是代码时，不能把代码里的括号当成理由的边界。
import fs from "node:fs";
import { join } from "node:path";
import { matchDelimiter, rel, stripComments, walk } from "./lib/source.mjs";
import { repoRoot, mainGate } from "./lib/gate.mjs";

/** 闸门痕迹（只在**剥注释后**的代码上匹配）。`gate: none` 不再在此列：
 *  豁免要单独校验理由，见 exemptReason()。
 *
 *  P3-11 的连带修复：`heartbeat_ack` 此前被判「有闸门」，靠的是**区间延伸**到
 *  文件后面的 `require_cap` / `trusted_window` 定义（纯属误伤）。它真正的闸门是
 *  内联 label 白名单——只认「调用方 label == 推算出/写死的主 window label」这一
 *  形态（`…as_deref() == Some(window.label())`），与文件头「内联 label 白名单判断
 *  也算闸门」的口径一致。只加这一种精确形态，不放宽成任意 label 比较。 */
const GATE_RE =
  /trusted_window\s*\(|settings_only_window\s*\(|enum_system_window\s*\(|local_ui_window\s*\(|require_trusted\s*\(|require_settings_window\s*\(|require_local_ui\s*\(|require_primary_widget\s*\(|require_cap\s*\(|\bgate\s*\(\s*&?\s*window\b|label(?:\(\))?\s*[!=]=\s*"|label\s*\(\)\s*\.\s*starts_with\(|[!=]=\s*Some\s*\(\s*window\s*\.\s*label\s*\(\s*\)\s*\)|Some\s*\(\s*window\s*\.\s*label\s*\(\s*\)\s*\)\s*[!=]=/;

/**
 * 「危险命令 → 允许的能力档」白名单（P1-06 / P2-14）。
 *
 * 只校验「有没有闸门」不够：`trusted_window` 也是一条闸门痕迹，但它把零交互的
 * `taskbar-net` 与注入面最大的 `snip` 一起放进来。这里给每个高危命令写明
 * **最低**档位，命令体必须出现其中之一（`require_cap(&window, Cap::X)`）——
 * 把「档位普遍偏宽」从人工复审变成硬门禁。
 *
 * 新增高危命令时请一并登记（读明文 / 写凭据 / 执行 / 永久删除 / 任意写盘）。
 */
const REQUIRED_CAP = new Map([
  // 剪贴板明文面（settings + widget-*）
  ["read_clipboard_text", ["Clipboard"]],
  ["list_clipboard_history", ["Clipboard"]],
  ["get_clipboard_entry", ["Clipboard"]],
  ["get_clipboard_thumbnail", ["Clipboard"]],
  ["restore_clipboard_entry", ["Clipboard"]],
  ["toggle_clipboard_pin", ["Clipboard"]],
  ["delete_clipboard_entry", ["Clipboard"]],
  // 剪贴板写入面（多一个 snip：截图导出）
  ["copy_image_to_clipboard", ["ClipboardWrite", "Clipboard"]],
  // 截图写盘（仅 snip）
  ["write_snip_png", ["Snip"]],
  // 执行 / 永久删除 / 任意写盘 / 目录与文件读取（settings + widget-* + launcher）
  ["open_path", ["Ui"]],
  ["open_paths", ["Ui"]],
  ["delete_to_recycle_bin", ["Ui"]],
  ["delete_with_undo", ["Ui"]],
  ["delete_batch_with_undo", ["Ui"]],
  ["transfer_into_dir", ["Ui"]],
  ["create_entry", ["Ui"]],
  ["list_directory", ["Ui"]],
  ["read_text_preview", ["Ui"]],
  ["appdock_launch", ["Ui"]],
  ["appdock_reveal", ["Ui"]],
  ["appdock_icon", ["Ui"]],
  // 凭据写入（仅设置窗）
  ["save_email_accounts", ["Settings"]],
  /* P2-14 / P3-14（2026-10-25 复审第二轮）：此前只靠布尔 trusted_window 的
     高危命令补齐档位登记（均已核实实现为 `require_cap(…, Cap::Ui)`；
     三条摄取命令走同档别名 `INGEST_CAP = crate::Cap::Ui`，见下方 alias 解析）。 */
  ["todoist_queue_write", ["Ui"]], // 远端任务增删改（P1-02）
  /* P1-11：邮件四条命令从 Ui 档收窄到专属 Email 档（settings + widget-*）。
     launcher / super-panel 不再能拿已存口令拉信、删信——它们都不是邮件宿主。 */
  ["fetch_emails", ["Email"]], // 任意 host:port 的 IMAP 拉取 + 内网侧信道（P1-03/M4）
  ["mark_email_seen", ["Email"]], // 服务器侧已读回写（W-135）
  ["delete_email", ["Email"]], // 服务器侧永久删除（\Deleted + EXPUNGE）
  ["load_email_accounts", ["Email"]], // 读回账户（含口令纠正路径）
  ["rename_path", ["Ui"]], // 任意重命名（P2-10）
  ["apply_live_folders", ["Ui"]], // 改写实时监视目录（P2-10）
  ["list_pending_ingest_plans", ["Ui"]], // 待确认日程草稿（INGEST_CAP）
  ["apply_ingest_plan", ["Ui"]], // 投递草稿到写路径（INGEST_CAP）
  ["commit_ingest_plan", ["Ui"]], // 回执落库（INGEST_CAP）
  ["set_interactive_regions", ["Ui"]], // 点击穿透命中表（P3-14：资源面收口）
  /* G1-03（2026-10-26 复核）：advisory 清单（44 条）中语义不低于上述条目的
     执行 / 写盘 / 凭据 / 系统动作面按「源码目标档位」补齐登记。登记先于源码是
     有意的——闸门改档由另一条线推进，登记到位后这些命令一旦回落到
     trusted_window 就会被硬门禁拦下（登记不得为让脚本变绿而删除）。 */
  // 文件写盘 / 全盘读：画廊摄取（任意字节落进图库）与自动整理（按规则搬移文件）
  ["gallery_import_file", ["Ui"]],
  ["gallery_import_bytes", ["Ui"]],
  ["apply_auto_organize", ["Ui"]], // 建/拆实时目录监视（P2-10 同族）
  ["scan_auto_organize", ["Ui"]], // 全盘扫描待整理文件
  ["hash_file", ["Ui"]], // 任意路径读全部字节（大文件摘要）
  // 凭据面：设置窗为账户做一次真实登录探测（口令出网）
  ["test_email_account", ["Settings"]],
  // 系统通知：标题/正文直达 OS 通知中心（可伪装成任意应用的通知）
  ["send_os_notification", ["Ui"]],
  // 蓝牙枚举 / 唤起系统设置 / 连断设备
  ["get_bluetooth_devices", ["Ui"]],
  ["open_bluetooth_settings", ["Ui"]],
  ["bluetooth_toggle_connection", ["Ui"]],
  // sys_actions：关机/重启/注销、结束前台进程、关全部窗口、虚拟桌面搬窗、
  // 系统代理开关、高对比度开关（sys_power_action 已是 require_cap(Cap::Ui)）
  ["sys_show_desktop", ["Ui"]],
  ["sys_task_view", ["Ui"]],
  ["sys_close_foreground", ["Ui"]],
  ["sys_close_all_stage1", ["Ui"]],
  ["sys_close_all_execute", ["Ui"]],
  ["sys_power_action", ["Ui"]],
  ["sys_move_window_virtual_desktop", ["Ui"]],
  ["sys_toggle_system_proxy", ["Ui"]],
  ["sys_toggle_high_contrast", ["Ui"]],
  // 写剪贴板 / 起终端 / 销毁重建显示器上的小组件层
  ["copy_text_to_clipboard", ["ClipboardWrite"]],
  ["open_terminal_at", ["Ui"]],
  ["calibrate_monitor", ["Ui"]],
  // 凭据写入与明文读回（仅设置窗）
  ["save_todoist_token", ["Settings"]],
  ["load_todoist_token", ["Settings"]],
  /* P2（2026-10-27 复核）：Rust 侧网络代理与系统副作用的收窄面登记。这七条此前
     只在源码里改了 require_cap 档位、没进本表，于是「档位被改回 trusted_window /
     Cap::Trusted」时硬门禁看不见——登记与源码同一条线才有硬约束。
     登记按**源码实际档位**写：档位若被收紧得更窄仍会命中（required 是最低档）。 */
  // 测速上行出口：唯一调用方是设置页 ConnectionPage，出口能力最强 → 只留设置窗
  ["net_upload_probe", ["Settings"]],
  // 文本/歌词代理拉取与网页浮层：设置页 + widget-* 的业务面，snip/taskbar-net 无需求
  ["fetch_url_text", ["Ui"]],
  ["fetch_lyric_page", ["Ui"]],
  ["open_web_preview", ["Ui"]], // web-preview 远程内容入口
  ["open_media_player", ["Ui"]], // 把任意 AUMID 的窗口拉到前台（真实系统副作用）
  // 写队列状态行：唯一调用方是设置页 TodoistSection，与同族 token 命令同档
  ["todoist_write_status", ["Settings"]],
  // 任务栏整包配置（停旧起新 + 注入）：已是 Cap::Settings，此前未登记
  ["apply_taskbar_config", ["Settings"]]
]);

/** 「新增命令必须登记」提示用的名称形态（P2-10：表外高危命令此前只能靠人工想起）。
 *  只做**提示**、不阻断：命中说明「读明文 / 写凭据 / 执行 / 永久删除 / 任意写盘」
 *  这类语义有个待复核的新命令，登记与否由人判断。 */
const HIGH_RISK_NAME_RE =
  /(?:^|_)(?:write|delete|remove|save|apply|commit|exec|launch|open|rename|create|send|upload|fetch|load|restore|import|export|copy|move|kill)(?:_|$)/i;

/** 豁免标注的起始锚点（在**原始**文本上找：豁免本来就写在注释里）。 */
const EXEMPT_RE = /gate:\s*none/gi;
/** 空理由/占位理由：等同于「没写理由」。 */
const PLACEHOLDER_REASON_RE = /^(todo|tbd|fixme|无|n\/a|na|xxx|\.{2,}|[-—\s]*)$/i;

/* Rust 注释剥离统一走 scripts/lib/source（唯一 lexer）。 */

/**
 * 取 `gate: none` 锚点所在**注释**的文本（跨行连续注释一并收进来）。
 *
 * 为什么不能直接在原文上往后切：`gate: none` 单独一行、下面紧跟代码时，
 * 「最近的收尾括号」会落在下一行的 `Ok(())` 上，理由被解析成 `Ok(` ——
 * 一个只有标记、没有理由的豁免照样通过。理由只能从注释里读：
 * 行注释 `//` 连续若干行，或块注释 `*` 开头的连续行，遇到第一行非同型即止。
 * 返回 `null` = 该段没有 `gate: none`。
 */
function exemptionComment(seg) {
  const lines = seg.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const at = line.search(/gate:\s*none/i);
    if (at < 0) continue;
    // 块注释的续行以 `*` 开头（`/*` 可能在上一行），行注释则该行自带 `//`。
    const isBlock = line.lastIndexOf("/*", at) > line.lastIndexOf("//", at) || line.trim().startsWith("*");
    const parts = [line.slice(at)];
    for (let j = i + 1; j < lines.length; j++) {
      const t = lines[j].trim();
      if (isBlock) {
        if (!t.startsWith("*")) break;
        parts.push(t.replace(/^\*+\/?/, ""));
        if (t.includes("*/")) break;
      } else {
        if (!t.startsWith("//")) break;
        parts.push(t.replace(/^\/\/+/, ""));
      }
    }
    return parts.join("\n");
  }
  return null;
}

/**
 * 读豁免理由：在 `gate: none` 所在注释文本里找最近的收尾括号，取其中文本。
 * 返回 `{ found, reason }`——found 为真但 reason 为空 = 标注存在但没写理由。
 */
function exemptReason(rawSeg) {
  const comment = exemptionComment(rawSeg);
  if (comment === null) return { found: false, reason: "" };
  EXEMPT_RE.lastIndex = 0;
  const m = EXEMPT_RE.exec(comment);
  if (!m) return { found: false, reason: "" };
  // 理由必须在同一段注释内、括号闭合前；上限 240 字符防跨命令误取。
  const tail = comment.slice(m.index + m[0].length, m.index + m[0].length + 240);
  const close = tail.search(/[）)]/);
  if (close < 0) return { found: true, reason: "" };
  const reason = tail
    .slice(0, close)
    .replace(/^\s*needed\b/i, "")
    .replace(/^[\s:：\-(（[【]+/, "")
    .replace(/\s+/g, " ")
    .trim();
  // 「有理由」= 至少 2 个文字/数字字符，且不是 TODO/n-a 一类占位词。
  const hasWords = /[\p{L}\p{N}]{2,}/u.test(reason);
  return { found: true, reason: hasWords && !PLACEHOLDER_REASON_RE.test(reason) ? reason : "" };
}

/**
 * P3-11：按**配对花括号**切出每条 `#[tauri::command]` 的区间（属性 → 函数体收尾）。
 *
 * 为什么不能切到「下一条 `#[tauri::command]`」：两条命令之间的 helper 与
 * `#[cfg(test)] mod tests` 都落在前一条的区间里——helper 里出现 `trusted_window(`
 * 就算前一条挂了闸门（假阴性），测试模块里的 `Cap::Ui` 还能让档位判定通过。
 * 现在区间止于函数体收尾花括号，helper/测试模块不再参与判定。
 *
 * 返回 `[{ start, end, name }]`；`end` 为收尾花括号之后一位。
 * 解析失败（找不到 fn / 参数表 / 函数体，或括号不配对）时 `name` 为 `null`，
 * 由调用方 fail-closed 报错——宁可误报，也不让解析失败悄悄跳过一条命令。
 */
function commandSpans(src, code) {
  const starts = [...src.matchAll(/#\[tauri::command\]/g)].map((m) => m.index);
  const spans = [];
  for (let i = 0; i < starts.length; i++) {
    const start = starts[i];
    const limit = starts[i + 1] ?? code.length;
    const head = code.slice(start, limit);
    const fn = /\bfn\s+([a-z_][a-z0-9_]*)/.exec(head);
    if (!fn) {
      spans.push({ start, end: start, name: null });
      continue;
    }
    const fnAt = start + fn.index;
    const paren = code.indexOf("(", fnAt + fn[0].length);
    const parenEnd = paren < 0 || paren >= limit ? -1 : matchDelimiter(code, paren, "rust");
    // 签名可能还有 `-> Result<…>` / where 子句，函数体起点是参数表之后的第一个 `{`。
    const bodyOpen = parenEnd < 0 ? -1 : code.indexOf("{", parenEnd + 1);
    const bodyEnd = bodyOpen < 0 || bodyOpen >= limit ? -1 : matchDelimiter(code, bodyOpen, "rust");
    if (bodyEnd < 0) {
      spans.push({ start, end: start, name: null });
      continue;
    }
    spans.push({ start, end: bodyEnd + 1, name: fn[1] });
  }
  return spans;
}

/**
 * 段切分自测（每次运行都跑，成本可忽略）。
 *
 * P3-11 的缺陷形态是「helper 的闸门被算进前一条命令」——这种假阴性不会让
 * 门禁报错，只会让它沉默地失效。这里用内联样例把切分语义钉住：字符串里的
 * 花括号、helper 里的 `trusted_window(`、紧随其后的测试模块都必须落在前一条
 * 的区间之外；括号不配对时 fail-closed（name 为 null）。
 */
function selfTest() {
  const problems = [];
  const sample = [
    "impl A {",
    "  #[tauri::command]",
    "  pub fn gated(window: tauri::Window) -> Result<(), String> {",
    '      let s = "}";',
    '      let raw = r#"{ }"#;',
    "      Ok(())",
    "  }",
    "",
    "  fn helper(window: tauri::Window) -> Result<(), String> {",
    "      trusted_window(window.label())?;",
    "      Ok(())",
    "  }",
    "}",
    "",
    "#[cfg(test)]",
    "mod tests {",
    "  #[tauri::command]",
    "  pub async fn ungated() -> Result<(), String> {",
    "      Ok(())",
    "  }",
    "}"
  ].join("\n");
  const code = stripComments(sample, "rust");
  const spans = commandSpans(sample, code);
  const check = (ok, msg) => {
    if (!ok) problems.push(msg);
  };
  check(spans.length === 2, `样例应切出 2 条命令，实得 ${spans.length}`);
  check(
    spans[0]?.name === "gated" && spans[1]?.name === "ungated",
    `样例命令名解析错误：${spans.map((s) => s.name).join(", ")}`
  );
  const first = spans[0] ? code.slice(spans[0].start, spans[0].end) : "";
  check(!/trusted_window/.test(first), "gated 区间错误地包含了 helper（helper 的闸门会替它背书）");
  check(!/\bfn\s+helper\b/.test(first), "gated 区间错误地延伸到 helper 定义");
  check(!/mod\s+tests/.test(first), "gated 区间错误地延伸到测试模块");
  const broken = commandSpans(
    "#[tauri::command]\npub fn broken(w: tauri::Window) {\n  Ok(())\n",
    stripComments("#[tauri::command]\npub fn broken(w: tauri::Window) {\n  Ok(())\n", "rust")
  );
  check(broken.length === 1 && broken[0].name === null, "括号不配对时应 fail-closed（name 为 null）");
  return problems;
}

export function scan(root) {
  const files = walk(join(root, "src-tauri", "src"), { ext: [".rs"] });
  const flagged = []; // 带窗口参数但代码里无闸门
  const noWindow = []; // 无窗口参数且无有效豁免
  const weakExempt = []; // 写了 gate: none 但理由是空/占位
  const weakCap = []; // 高危命令的档位低于 REQUIRED_CAP
  const unregistered = []; // 名称像高危但未登记 REQUIRED_CAP（advisory，不阻断）
  const unparsed = []; // 段切分失败的命令（fail-closed，不允许静默跳过）
  const sources = files.map((f) => {
    const src = fs.readFileSync(f, "utf8");
    return { f, src, code: stripComments(src, "rust") };
  });
  /* 档位常量别名：`const INGEST_CAP: crate::Cap = crate::Cap::Ui;` 这类写法不出现
   `Cap::Ui` 字面量，只认字面量会把已收紧的命令误判成低档（或误判无档）。 */
  const capAliases = new Map();
  for (const { code } of sources) {
    for (const m of code.matchAll(
      /\bconst\s+([A-Z][A-Z0-9_]*)\s*:\s*(?:crate::)?Cap\s*=\s*(?:crate::)?Cap::([A-Za-z]+)\s*;/g
    )) {
      capAliases.set(m[1], m[2]);
    }
  }
  for (const { f, src, code } of sources) {
    for (const span of commandSpans(src, code)) {
      const line = src.slice(0, span.start).split("\n").length;
      if (span.name === null) {
        unparsed.push(`${rel(root, f)}:${line}  （段切分失败）`);
        continue;
      }
      const rawSeg = src.slice(span.start, span.end);
      const codeSeg = code.slice(span.start, span.end);
      const loc = `${rel(root, f)}:${line}  ${span.name}`;
      // 带窗口参数：参数表在剥注释后的代码上判定（类型可能被注释隔开）。
      const hasWindowParam = /(?:window|win)\s*:\s*(?:tauri::)?(?:Webview)?Window\b/.test(codeSeg);
      const exempt = exemptReason(rawSeg);
      const required = REQUIRED_CAP.get(span.name);
      if (!required && HIGH_RISK_NAME_RE.test(span.name)) unregistered.push(loc);
      if (required) {
        const caps = [...codeSeg.matchAll(/Cap::([A-Za-z]+)/g)].map((m) => m[1]);
        // command_exec::gate(window, Tier::Ui/Settings/Trusted)：Tier 与 Cap 同名
        // 的档位（Ui / Settings）等价；Trusted 不满足任何 Cap 要求。
        for (const m of codeSeg.matchAll(/Tier::([A-Za-z]+)/g)) caps.push(m[1]);
        for (const m of codeSeg.matchAll(/\b([A-Z][A-Z0-9_]+)\b/g)) {
          const alias = capAliases.get(m[1]);
          if (alias) caps.push(alias);
        }
        if (!required.some((r) => caps.includes(r))) {
          weakCap.push(`${loc}  需要 Cap::${required.join(" / Cap::")}，实得 [${caps.join(", ") || "无"}]`);
        }
      }
      const hasGate = GATE_RE.test(codeSeg);
      if (hasGate) continue;
      if (exempt.found && exempt.reason !== "") continue;
      if (exempt.found) {
        // 标注了 gate: none 但理由为空/占位：单独一条清单（不再重复进 noWindow）。
        weakExempt.push(loc);
        continue;
      }
      if (!hasWindowParam) {
        // E-6：无窗口参数 = 默认禁止（任何 webview 含 web-preview 均可调），
        // 除非命令正文带显式豁免标注。
        noWindow.push(loc);
        continue;
      }
      flagged.push(loc);
    }
  }

  const problems = [];
  if (unparsed.length > 0) {
    problems.push(
      `check-window-gates: ${unparsed.length} 条 #[tauri::command] 的区间切分失败（P3-11：无法确定函数体边界时闸门判定不可信，fail-closed）：\n` +
        unparsed.map((s) => "  " + s).join("\n")
    );
  }
  if (flagged.length > 0) {
    problems.push(
      `check-window-gates: ${flagged.length} 个带窗口参数的命令**代码正文**无闸门痕迹（注释里提到闸门函数不算；复核是否需要补闸，确认无窗口访问面可加 // gate: none needed（原因））：\n` +
        flagged.map((s) => "  " + s).join("\n")
    );
  }
  if (noWindow.length > 0) {
    problems.push(
      `check-window-gates: ${noWindow.length} 个命令无窗口参数且无有效豁免标注（E-6：默认禁止——任何 webview（含 web-preview 远程页）均可调；补 window 参数挂闸门，或加 // gate: none needed（原因） 显式豁免）：\n` +
        noWindow.map((s) => "  " + s).join("\n")
    );
  }
  if (weakCap.length > 0) {
    problems.push(
      `check-window-gates: ${weakCap.length} 个高危命令的能力档低于要求（P1-06/P2-14：布尔 trusted_window 把 taskbar-net/snip 也算受信）：\n` +
        weakCap.map((s) => "  " + s).join("\n")
    );
  }
  if (weakExempt.length > 0) {
    problems.push(
      `check-window-gates: ${weakExempt.length} 个命令的 \`gate: none\` 没有可读理由（空理由/占位词不算豁免——写明「为什么这个命令没有窗口访问面」）：\n` +
        weakExempt.map((s) => "  " + s).join("\n")
    );
  }
  /* P2-10：能力档清单表外的高危命令提示（advisory，仅告警不阻断）。 */
  const advisories = [];
  if (unregistered.length > 0) {
    advisories.push(
      `check-window-gates[advisory]: ${unregistered.length} 个命令名含高危动词但未登记 REQUIRED_CAP` +
        "（新增「读明文 / 写凭据 / 执行 / 永久删除 / 任意写盘」类命令时必须登记最低能力档；确认无此语义可直接忽略）：\n" +
        unregistered.map((s) => "  " + s).join("\n")
    );
  }
  return {
    violations: problems,
    advisories,
    okMessage:
      "check-window-gates: 带窗口参数的命令均在代码中挂闸门（注释不算数）；无窗口参数的命令均有带理由的豁免标注"
  };
}

mainGate({ id: "lint:window-gates", root: repoRoot(import.meta.url), scan, selfTest }, import.meta.url);
