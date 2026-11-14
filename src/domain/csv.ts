import type { Deadline, Task } from "./schemas";

/**
 * CSV serialization/parsing for tasks and deadlines. Pure and side-effect free
 * so it can be unit tested. Used for lightweight data exchange (Phase 1.2);
 * JSON remains the canonical full-backup format.
 */

/** 表格软件会当公式解析的首字符（P1-08）。Excel/LibreOffice 对 `= + - @`
 *  一律按公式/引用解析，`\t`/`\r` 会被剪掉后再解析，因此都算危险。
 *  全角 `＝` 不在列表内：Excel 只认 ASCII 半角。 */
const DANGEROUS_LEAD = /^[=+\-@\t\r]/;

/** 剥掉全部前导单引号后的 trimStart 首字符是否危险。
 *
 *  为什么剥「全部」而不是只看第一个字符：编码侧对 `'=foo` 要再加一个引号
 *  （`''=foo`）才能让表格软件把 `'` 当普通文本；`''=foo` 自己也要再编码成
 *  `'''=foo`，否则 `'=foo` 与 `''=foo` 的编码结果相同、这对函数就不构成双射。
 *  解码侧用同一判据即可保证「去掉一个引号」恰好还原上一层编码。
 *  trimStart 是必要的：Excel 会忽略前导空白后执行公式（`"  =foo"`）。
 */
function dangerousStem(value: string): boolean {
  return DANGEROUS_LEAD.test(value.replace(/^'+/, "").trimStart());
}

/**
 * CSV 导出前的「电子表格语义」中和（P1-08，安全约定）。
 *
 * 任务标题可能来自外部摄取（`TaskItem.title`）或 Todoist，攻击者可构造
 * `=HYPERLINK("http://evil","x")` / DDE 载荷；而「导出 CSV 用 Excel 打开」
 * 是本产品的明示路径。凡是（忽略前导空白与已有引号后）以危险字符开头的值，
 * 一律前缀 `'`——Excel 视其为「强制文本」，不显示也不执行。
 *
 * 代价：外部文件里**合法**的标题 `'=foo` 在导入时会被解码回 `=foo`。这是
 * 「导出→导入」可逆约定的固有取舍（见 {@link decodeSpreadsheetText}），
 * 单引号本身不做加倍（加倍会和编码产物撞车）。
 */
export function encodeSpreadsheetText(value: string): string {
  if (!value) return value;
  return dangerousStem(value) ? `'${value}` : value;
}

/**
 * {@link encodeSpreadsheetText} 的逆运算（CSV 导入侧，每格调用一次）。
 *
 * 判定顺序：先认 `''` 形态（`''=foo` 是 `'=foo` 的编码产物，去掉一个引号即
 * 还原），再认单个 `'` 形态（`'=foo` 是 `=foo` 的编码产物）。两种形态共用同一
 * 判据（{@link dangerousStem} 会剥掉整段前导引号），所以 `''=foo` 不会被误读
 * 成「一个引号 + `'=foo`」而需要剥两层——剥两层就与编码不可逆了。
 * 其余情况（`abc`、`'abc`）原样返回。
 */
export function decodeSpreadsheetText(value: string): string {
  if (!value.startsWith("'")) return value;
  // ① 双引号形态优先：编码把 `'=foo` 写成 `''=foo`，剥一层恰好还原。
  if (value.startsWith("''") && dangerousStem(value)) return value.slice(1);
  // ② 单引号形态：编码把 `=foo` 写成 `'=foo`。
  return dangerousStem(value) ? value.slice(1) : value;
}

/** RFC 4180 转义。**先做电子表格编码再做引号/逗号/换行转义**：顺序反了会把
 *  引号插到引号字段内部（`"=a,b"` 被编码成 `"'=a,b"` 才正确）。 */
function escapeField(value: string): string {
  const encoded = encodeSpreadsheetText(value);
  if (/[",\n\r]/.test(encoded)) {
    return `"${encoded.replace(/"/g, '""')}"`;
  }
  return encoded;
}

/** 导出前缀 UTF-8 BOM：Windows Excel 双击打开无 BOM 的 UTF-8 CSV 会按本地
 *  代码页解码，中文标题全部乱码。解析侧（parseCsv）本就会剥掉 BOM，往返无损。 */
const BOM = "\uFEFF";

/** CSV 里的整数列：`"1.7"` 之类经 Number() 会通过，但 schema 要求 int、Rust 侧
 *  是 i64，反序列化失败会让整批导入 / 下次启动校验整体失败——取整并夹在范围内。 */
function intField(raw: string | undefined, min: number, max: number): number {
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n)) return 0;
  return Math.max(min, Math.min(max, n));
}

/**
 * 任务导出为 CSV（A-10：全字段导出，标签 JSON 编码进单格，往返不丢
 * 截止/优先级/排序）。含引号/逗号/换行的字段按 RFC 4180 转义。
 *
 * @param tasks - 待办数组。
 * @returns CSV 文本（首行为表头，LF 换行）。
 *
 * @example
 * ```ts
 * downloadTextFile("tasks.csv", tasksToCsv(tasks));
 * ```
 */
export function tasksToCsv(tasks: Task[]): string {
  const header = ["id", "title", "completed", "createdAt", "dueAt", "priority", "tags", "sortOrder"];
  const rows = tasks.map((t) => [
    t.id,
    t.title,
    String(t.completed),
    t.createdAt,
    t.dueAt ?? "",
    String(t.priority ?? 0),
    JSON.stringify(t.tags ?? []),
    String(t.sortOrder ?? 0)
  ]);
  return BOM + [header, ...rows].map((r) => r.map(escapeField).join(",")).join("\n");
}

/**
 * 截止提醒导出为 CSV（全字段：多档提醒/周期规则）。
 *
 * @param deadlines - 截止数组。
 * @returns CSV 文本（首行为表头）。
 */
export function deadlinesToCsv(deadlines: Deadline[]): string {
  const header = ["id", "title", "dueAt", "notified", "completed", "notifiedTiers", "repeat"];
  const rows = deadlines.map((d) => [
    d.id,
    d.title,
    d.dueAt,
    String(d.notified),
    String(d.completed),
    JSON.stringify(d.notifiedTiers ?? []),
    d.repeat ?? "none"
  ]);
  return BOM + [header, ...rows].map((r) => r.map(escapeField).join(",")).join("\n");
}

/** 单元格收尾：先剥掉导出侧的电子表格中和前缀（P1-08），再做后续 schema /
 *  转换。每个格子都过一遍——数值/布尔列也可能是危险形状（`-1` 导出为
 *  `'-1`），统一处理比按列挑选更安全，也保证「导出→导入」逐列可逆。 */
function pushDecoded(row: string[], field: string): void {
  row.push(decodeSpreadsheetText(field));
}

function parseCsv(raw: string): string[][] {
  // P7: Excel 导出的 CSV 常带 UTF-8 BOM（\uFEFF），若不清除会被吞进第一列
  // header（"\uFEFFid"）导致 colIndex 全 -1、整批数据解析出错。
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let i = 0;
  while (i < raw.length) {
    const c = raw[i];
    if (inQuotes) {
      if (c === '"') {
        if (raw[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i++;
        continue;
      }
      field += c;
      i++;
      continue;
    }
    if (c === '"') {
      inQuotes = true;
      i++;
      continue;
    }
    if (c === ",") {
      pushDecoded(row, field);
      field = "";
      i++;
      continue;
    }
    if (c === "\n" || c === "\r") {
      if (c === "\r" && raw[i + 1] === "\n") i++;
      pushDecoded(row, field);
      field = "";
      rows.push(row);
      row = [];
      i++;
      continue;
    }
    field += c;
    i++;
  }
  if (field !== "" || row.length > 0) {
    pushDecoded(row, field);
    rows.push(row);
  }
  return rows;
}

function colIndex(header: string[], name: string): number {
  return header.indexOf(name);
}

/** 合法年份区间。4 位年已经挡掉「纯数字」「小数」这类无年份猜测，这一层再挡掉
    `0001`/`9999` 之类的垃圾值（本应用的 DDL/任务不可能落在区间之外）。 */
const MIN_YEAR = 1900;
const MAX_YEAR = 2999;

/** 可接受的日期形状：**必须四位年 + 月 + 日**，可选时分秒与可选时区。
 *
 *  为什么必须做形状白名单：`Date.parse` 对残缺串的猜测极其宽松，实测本机
 *  `"3/5"` → 2001-03-04、`"1.5"` → 2001-01-04、`"123"` → 0122-12-31（没有年份
 *  被静默补成 2001 年）。这些值一旦入库就是立刻逾期的 DDL 并弹「已到期」。
 *
 *  保留的既有合法写法（导出侧 `toISOString` 同形，往返无损）：
 *   - `2026-08-13`、`2026-08-13T01:00`、`2026-08-13T01:00:00Z`
 *   - `2026-08-13T01:00:00.123456789+00:00`（纳秒 + 偏移，归一化到毫秒）
 *   - `2026/08/18 10:00`、`2026.8.18`（Excel 中文本地化导出的常见写法）
 *  分隔符 `-` / `/` / `.` 且年月日必须同一种；日期与时间之间允许单个 `T` 或空格；
 *  时长为 `HH:mm[:ss[.fff…]]`；时区为 `Z` 或 `±HH:mm` / `±HHmm`。 */
const DATE_SHAPE =
  /^(\d{4})([-/.])(\d{1,2})\2(\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i;

/** P7: 校验日期字段是否为合法可解析时间，并归一化为 ISO 8601（UTC + Z 毫秒）。
    斜杠 / 空格分隔等非 ISO 写法也会被接受，但必须先过形状白名单（{@link DATE_SHAPE}）
    再做往返校验，否则宽松日期入库后会在下次启动的 schema 校验中整体失败（A-3/E-1），
    或者把 `"123"` 这种没有年份的串写成 0122 年（F9-02）。 */
function validDate(value: string | undefined): string {
  const raw = value?.trim();
  if (!raw) return "";
  const m = DATE_SHAPE.exec(raw);
  if (!m) return "";
  const year = Number(m[1]);
  const month = Number(m[3]);
  const day = Number(m[4]);
  const hasTime = m[5] !== undefined;
  const hasZone = m[8] !== undefined;
  const hour = hasTime ? Number(m[5]) : 0;
  const minute = hasTime ? Number(m[6]) : 0;
  const second = m[7] !== undefined ? Number(m[7]) : 0;
  if (year < MIN_YEAR || year > MAX_YEAR) return "";
  if (month < 1 || month > 12 || day < 1 || day > 31) return "";
  if (hour > 23 || minute > 59 || second > 59) return "";

  const t = Date.parse(raw);
  if (Number.isNaN(t)) return "";
  const iso = new Date(t).toISOString();
  // 往返校验：归一化结果再解析必须回到同一时刻，且年月日时分秒要与原串逐字段
  // 一致。这样「2026/02/31」（Date.parse 会顺延到 3 月）与本地春季跳变造成的
  // 「不存在的墙钟」都会被判非法，而不是静默写成另一个时刻。
  if (Date.parse(iso) !== t) return "";
  const want = [year, month, day, hour, minute, second];
  const back = new Date(t);
  const asUtc = [
    back.getUTCFullYear(),
    back.getUTCMonth() + 1,
    back.getUTCDate(),
    back.getUTCHours(),
    back.getUTCMinutes(),
    back.getUTCSeconds()
  ];
  const asLocal = [
    back.getFullYear(),
    back.getMonth() + 1,
    back.getDate(),
    back.getHours(),
    back.getMinutes(),
    back.getSeconds()
  ];
  const same = (a: number[]): boolean => a.every((v, i) => v === want[i]);
  // 带时区 → 墙钟读作 UTC；无时区但有时间 → 墙钟是本地时间；只有日期时 V8 对
  // ISO（`2026-08-13`）按 UTC、对斜杠写法（`2026/08/13`）按本地，两种都认。
  const roundTrips = hasZone ? same(asUtc) : hasTime ? same(asLocal) : same(asUtc) || same(asLocal);
  return roundTrips ? iso : "";
}

/**
 * 解析任务 CSV 为 Task 数组（容错：缺列取默认、无效行跳过、id 缺失自动
 * 生成、日期归一为 ISO）。宽松解析——尽力恢复每一条可用的数据。
 *
 * @param raw - CSV 原文。
 * @returns 解析出的任务数组（title 为空的行被丢弃）。
 *
 * @example
 * ```ts
 * const imported = parseTasksCsv(csvText);
 * ```
 */
export function parseTasksCsv(raw: string): Task[] {
  const rows = parseCsv(raw);
  if (rows.length === 0) return [];
  const [header, ...data] = rows;
  const iId = colIndex(header, "id");
  const iTitle = colIndex(header, "title");
  const iCompleted = colIndex(header, "completed");
  const iCreated = colIndex(header, "createdAt");
  const iDue = colIndex(header, "dueAt");
  const iPriority = colIndex(header, "priority");
  const iTags = colIndex(header, "tags");
  const iSort = colIndex(header, "sortOrder");
  const tasks: Task[] = [];
  for (const r of data) {
    if (r.length === 0) continue;
    const title = (iTitle >= 0 ? r[iTitle] : "") ?? "";
    if (!title.trim()) continue;
    const createdAt = validDate(iCreated >= 0 ? r[iCreated] : "");
    const priority = iPriority >= 0 ? intField(r[iPriority], 0, 3) : 0;
    const sortOrder = iSort >= 0 ? intField(r[iSort], Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER) : 0;
    const tags = iTags >= 0 && r[iTags] ? parseStringList(r[iTags]) : [];
    tasks.push({
      id: iId >= 0 && r[iId] ? r[iId] : crypto.randomUUID(),
      title,
      completed: iCompleted >= 0 && r[iCompleted] === "true",
      createdAt: createdAt || new Date().toISOString(),
      dueAt: iDue >= 0 ? validDate(r[iDue]) : "",
      priority,
      tags,
      sortOrder
    });
  }
  return tasks;
}

/**
 * 解析截止 CSV 为 Deadline 数组（容错语义同 {@link parseTasksCsv}）。
 *
 * @param raw - CSV 原文。
 * @returns 解析出的截止数组（title 为空的行被丢弃）。
 */
export function parseDeadlinesCsv(raw: string): Deadline[] {
  const rows = parseCsv(raw);
  if (rows.length === 0) return [];
  const [header, ...data] = rows;
  const iId = colIndex(header, "id");
  const iTitle = colIndex(header, "title");
  const iDue = colIndex(header, "dueAt");
  const iNotified = colIndex(header, "notified");
  const iCompleted = colIndex(header, "completed");
  const iTiers = colIndex(header, "notifiedTiers");
  const iRepeat = colIndex(header, "repeat");
  const deadlines: Deadline[] = [];
  for (const r of data) {
    if (r.length === 0) continue;
    const title = (iTitle >= 0 ? r[iTitle] : "") ?? "";
    const dueAt = validDate(iDue >= 0 ? r[iDue] : "");
    if (!title.trim() || !dueAt) continue;
    const repeatRaw = iRepeat >= 0 ? r[iRepeat] : "none";
    const repeat =
      repeatRaw === "daily" || repeatRaw === "weekly" || repeatRaw === "monthly" || repeatRaw === "yearly"
        ? repeatRaw
        : "none";
    deadlines.push({
      id: iId >= 0 && r[iId] ? r[iId] : crypto.randomUUID(),
      title,
      dueAt,
      notified: iNotified >= 0 && r[iNotified] === "true",
      completed: iCompleted >= 0 && r[iCompleted] === "true",
      notifiedTiers: iTiers >= 0 && r[iTiers] ? parseStringList(r[iTiers]) : [],
      repeat
    });
  }
  return deadlines;
}

/** Parse a JSON-encoded string array cell, tolerating malformed/legacy values. */
function parseStringList(value: string): string[] {
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}
