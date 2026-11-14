/**
 * 课程表数据模型与 Excel 语义解析。
 *
 * 支持两种主流课表形态（参考 WakeUp / SCHEDULE-IMPORT / course-schedule-viewer）：
 *  1. 网格式：表头行含「星期一…星期日」，行标签「第N节-第M节」，单元格文本
 *     形如「ae22652013-电子测量原理[01]4-8周,星期2,第1节-第2节朝阳-实验楼-200」，
 *     一格可含多门课（以 , 分隔）；节次/星期优先取文本内嵌值，缺失回退到
 *     行标签 / 列表头；
 *  2. 清单式：一行一条上课记录，列名同义词映射（课程名称/课程/名称、星期/周几、
 *     开始节次/节次、周次、教室/地点、教师）。
 *
 * 周次语义：`4-8周` `1-16单` `1-16双` `1-3,5-16` `16周` 归一化为绝对周集合。
 * 所有函数均为纯函数，行为由 timetable.test.ts 锁定。
 */

export type TimetableSession = {
  id: string;
  /** 展示名（去课程号/序号后的纯名称）。 */
  name: string;
  /** 教务原始名（含课程号，如 ae22652013-电子测量原理[01]）。 */
  rawName: string;
  /** 1=周一 … 7=周日。 */
  day: number;
  startSection: number;
  endSection: number;
  /** 生效周（绝对周号，1 起）。 */
  weeks: number[];
  /** 周次原文，如「4-8周」。 */
  weeksLabel: string;
  location: string;
  teacher: string;
  /** W-020 手动指定颜色（hex，如 #5b8def）；空 = 按名称哈希取色。 */
  colorOverride?: string;
};

export type TimetableData = {
  /** 第一周周一的 ISO 日期（yyyy-mm-dd）。 */
  semesterStart: string;
  totalWeeks: number;
  sessions: TimetableSession[];
  importedAt: number;
  /** 显式清空标记（R10-P1-1）：sessions 为空时为 true。
   *  「清空课表」只清课程条目、保留方案本身（学期起始/总周数）——没有这个
   *  标记时 sanitizeTimetableData 会把空 sessions 当脏数据返回 null，整个
   *  方案被 loadProfiles 静默丢弃（用户以为保留了学期设置，重载即丢）。 */
  cleared?: boolean;
};

/** 默认节次开始时间（常见工科作息，12 节）。 */
export const DEFAULT_SECTION_TIMES = [
  "08:00",
  "08:55",
  "10:00",
  "10:55",
  "12:10",
  "13:05",
  "14:00",
  "14:55",
  "16:00",
  "16:55",
  "19:00",
  "19:55"
];

/** 解析「08:00, 08:55 …」形式的节次时间串（逗号/空格分隔，过滤非法项）。 */
export function parseTimeList(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  return raw.split(/[,，\s]+/).filter((t) => /^\d{1,2}:\d{2}$/.test(t));
}

/** 「HH:MM」加 N 分钟（跨日回绕），返回同格式字符串。 */
export function addMinutesToTime(hhmm: string, minutes: number): string {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm);
  if (!m) return "";
  // P3：先归一后再取模——此前只加一天（+1440）就取模，minutes < -1440 时
  // total 仍为负 → 拆出负的小时（如 "-1:30"）。双取模对任意正负偏移成立。
  const raw = Number(m[1]) * 60 + Number(m[2]) + minutes;
  const total = ((raw % 1440) + 1440) % 1440;
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

/* ------------------------------------------------------------------ */
/* 基础归一化                                                          */
/* ------------------------------------------------------------------ */

const DAY_MAP: Record<string, number> = {
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  日: 7,
  天: 7,
  七: 7,
  "1": 1,
  "2": 2,
  "3": 3,
  "4": 4,
  "5": 5,
  "6": 6,
  "7": 7,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
  sun: 7
};

/**
 * 全角/兼容字符归一（NFKC）：「星期２」「１６单」「第３节」等全角数字形态
 * 在 \d+ 与 DAY_MAP 处全部解析归零。仅在解析入口调用，不影响展示原文。
 */
function nfkc(s: string): string {
  return s.normalize("NFKC");
}

/** 解析星期 token：星期二 / 周二 / 二 / Tue → 2；无法识别返回 null。 */
export function parseDayToken(raw: string): number | null {
  const s = nfkc(raw)
    .trim()
    .toLowerCase()
    .replace(/星期|礼拜|周/, "");
  if (s in DAY_MAP) return DAY_MAP[s];
  const en = /^([a-z]{3})[a-z]*$/.exec(s);
  if (en && en[1] in DAY_MAP) return DAY_MAP[en[1]];
  return null;
}

/**
 * 周次文本 → 绝对周集合。
 * 「4-8周」「1-16单」「1-16双」「1-3,5-16」「16周」「第3周」「1-16周(单)」
 * 「1-16（双）」→ Set 形式的有序数组。
 * maxWeek 用于钳制；非法输入返回空数组。
 * P2（审计修复）：默认上限从 40 提到 60，与 sanitizeTimetableData 允许的
 * totalWeeks ≤ 60 对齐——此前导入 41-60 周的长学期课表时后半学期课程被
 * 静默截掉。
 */
export function parseWeeksLabel(raw: string, maxWeek = 60): number[] {
  // 括号仅作包裹符（「1-16周(单)」），剥掉后再按段解析；不剥的话整段
  // 不匹配 part 正则被静默丢弃，课程退化为「每周都上」。
  const s = nfkc(raw)
    .replace(/\s+/g, "")
    .replace(/第/g, "")
    .replace(/[()[\]【】{}]/g, "");
  if (!s) return [];
  const weekSet = new Set<number>();
  for (const part of s.split(/[,，、;；]/)) {
    const m = /^(\d+)(?:[-–—~至](\d+))?(周)?(单|双|odd|even)?$/i.exec(part);
    if (!m) continue;
    const a = parseInt(m[1], 10);
    const b = m[2] ? parseInt(m[2], 10) : a;
    if (!Number.isFinite(a) || !Number.isFinite(b) || a < 1 || b < a) continue;
    const parity = m[4]?.toLowerCase();
    for (let w = a; w <= Math.min(b, maxWeek); w++) {
      if (parity === "单" || parity === "odd") {
        if (w % 2 === 1) weekSet.add(w);
      } else if (parity === "双" || parity === "even") {
        if (w % 2 === 0) weekSet.add(w);
      } else {
        weekSet.add(w);
      }
    }
  }
  return [...weekSet].sort((x, y) => x - y);
}

/** 周集合 → 紧凑展示文本：[4,5,6,7,8] →「4-8周」，[4,8] →「4,8周」。 */
export function formatWeeks(weeks: number[]): string {
  if (!weeks.length) return "";
  // P3：先排序去重——调用方（导入数据 / 手改配置 / 旧备份）不保证有序，
  // 无序输入会让「连续段」判定分裂成「4,6,5周」这类错文本。
  const sorted = Array.from(new Set(weeks)).sort((a, b) => a - b);
  const parts: string[] = [];
  let start = sorted[0];
  let prev = sorted[0];
  for (let i = 1; i <= sorted.length; i++) {
    const cur = sorted[i];
    if (cur === prev + 1) {
      prev = cur;
      continue;
    }
    parts.push(start === prev ? `${start}` : `${start}-${prev}`);
    start = cur;
    prev = cur;
  }
  return `${parts.join(",")}周`;
}

/**
 * 课程名清洗：`ae22652013-电子测量原理[01]` → `电子测量原理`。
 * 只剥离「拉丁字母数字前缀-」与「尾缀[数字/序号]」，中文名原样保留。
 */
export function cleanCourseName(raw: string): string {
  let s = raw.trim();
  s = s.replace(/^[A-Za-z][A-Za-z0-9]*[-_]\s*/, "");
  s = s.replace(/\s*\[[\w\u4e00-\u9fa5-]*\]\s*$/, "");
  return s.trim();
}

/* ------------------------------------------------------------------ */
/* 单元格 / 单行解析                                                    */
/* ------------------------------------------------------------------ */

/** 课时段正则：[周次 +] 星期 + 节次区间，如「4-8周,星期2,第1节-第2节」。周次可缺省。
 *  周次组前有边界断言：前一个字符不能是字母/数字/CJK/连字符，否则教室编号
 *  「教1-101」里的数字会被当成周次吞掉；唯一例外是「第」（第16周 形态）。
 *  周次后缀三选一：「N周」「N周(单)」「N(单)」「N单」——带 单/双 标记是
 *  强信号、允许缺省「周」字（「1-16双,星期2,…」）；纯数字必须带「周」。 */
const SEGMENT_RE =
  /(?:(?:(?<![0-9A-Za-z\u4e00-\u9fa5-])|(?<=第))(\d+(?:\s*[-–—~至]\s*\d+)?(?:\s*[,，、]\s*\d+(?:\s*[-–—~至]\s*\d+)*)*\s*(?:周(?:\s*[（(]\s*[单双]\s*[)）])?|[（(]\s*[单双]\s*[)）]\s*周?|[单双]周?))\s*[,，;；]?\s*)?(?:星期|周|礼拜)\s*([1-7一二三四五六日天])\s*[,，;；]?\s*第\s*(\d+)\s*(?:节)?\s*(?:[-–—~至]\s*第\s*(\d+)\s*节)?/g;

/** 从纯文本里抓周次 token（「高等数学 1-16周」→ 名字 + 周次）。 */
const WEEKS_TOKEN_RE = /\d+(?:\s*[-–—~至]\s*\d+)?(?:\s*[,，、]\s*\d+(?:\s*[-–—~至]\s*\d+)?)*\s*周/g;

/**
 * 单格文本上限（F4-04）。Excel 单元格上限 32767 字符、正常课表单格几十字符，
 * 超长只可能是畸形导出。此前无上限：`WEEKS_TOKEN_RE` 的「逐个 token 整串
 * replace」在纯周次碎片串上是 O(tokens×长度)（复核实测 32k 约 50ms/格），
 * 上百个畸形行就能冻住导入预览。解析前先截断，把最坏成本钉在上限量级。
 */
export const MAX_CELL_CHARS = 4096;

/** 单元格文本截断到 MAX_CELL_CHARS（超出部分丢弃，截断处不补标记）。 */
function capCellText(text: string): string {
  return text.length > MAX_CELL_CHARS ? text.slice(0, MAX_CELL_CHARS) : text;
}

type ParsedSegment = {
  name: string;
  rawName: string;
  day: number | null;
  startSection: number | null;
  endSection: number | null;
  weeksLabel: string;
  location: string;
};

/**
 * 解析一个网格单元格 / 复合字符串中的全部课时段。
 * 单元格文本形如「课程名A 时段1 地点1 , 课程名B 时段2 地点2」（富文本运行
 * 拼接后分隔符可能是换行、逗号或直接相连）。相邻两个时段之间的间隔文本
 * 同时包含「前一时段的地点」与「后一时段的课程名」，按分隔符拆开后：
 * 首段 = 地点，末段 = 课程名；只有一段时视为地点（名字回退沿用上一门课，
 * 覆盖「同名课程拆多时段」的常见导出）。
 * 缺失星期/节次时回退 fallbackDay（网格列）/ fallbackSection（行标签）。
 */
export function parseCellText(
  text: string,
  opts: { fallbackDay?: number | null; fallbackStart?: number | null; fallbackEnd?: number | null } = {}
): ParsedSegment[] {
  const out: ParsedSegment[] = [];
  if (!text) return out;
  // F4-04：单格长度上限（超长畸形格直接截断，见 MAX_CELL_CHARS）。
  text = capCellText(text);
  // 入口 NFKC：全角数字（星期２/第１节/１６单）与全角标点归一后再匹配，
  // 下游所有下标切片都基于归一后的文本，保持一致。
  text = nfkc(text);
  // NFKC 个别字符会变长（兼容汉字 → 多字符）；再截一次保证下游匹配量级不超上限。
  text = capCellText(text);
  const matches = [...text.matchAll(SEGMENT_RE)];
  if (!matches.length) {
    // 没有时段信息：整格视为纯课程名（部分网格式只写名字），
    // 名字里内嵌的周次 token（「高等数学 1-16周」）剥离为 weeksLabel。
    let nameText = text;
    let weeksLabel = "";
    const weekTokens = text.match(WEEKS_TOKEN_RE);
    if (weekTokens) {
      weeksLabel = weekTokens.join("").replace(/\s+/g, "");
      /* F4-04：一次 `replace(RE, " ")` 扫完整串（移除全部周次 token），而不是
         「每 token 一次整串 replace」——后者在纯周次碎片串上是 O(tokens×长度)，
         32k 输入实测最坏 ~50ms；单次扫描与 token 数无关。 */
      nameText = text.replace(WEEKS_TOKEN_RE, " ");
    }
    const name = cleanCourseName(nameText);
    if (!name) return out;
    return [
      {
        name,
        rawName: text.trim(),
        day: opts.fallbackDay ?? null,
        startSection: opts.fallbackStart ?? null,
        endSection: opts.fallbackEnd ?? null,
        weeksLabel,
        location: ""
      }
    ];
  }

  let prevName = "";
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const next = matches[i + 1];

    // 本段地点：本段结束后到下一段开始（或文本末尾）之间的首段。
    const afterStart = (m.index ?? 0) + m[0].length;
    const afterEnd = next ? (next.index ?? 0) : text.length;
    const afterParts = text
      .slice(afterStart, afterEnd)
      .split(/\s*[,，;；\n\r]\s*/)
      .map((p) => p.trim())
      .filter(Boolean);
    const locationPart = afterParts.length ? afterParts[0] : "";

    // 本段课程名：首段取时段前全部文本；其后取「前段与本段之间」的末段。
    const beforeStart = i === 0 ? 0 : (matches[i - 1].index ?? 0) + matches[i - 1][0].length;
    const beforeParts = text
      .slice(beforeStart, m.index ?? 0)
      .split(/\s*[,，;；\n\r]\s*/)
      .map((p) => p.trim())
      .filter(Boolean);
    let rawName = "";
    if (i === 0) {
      rawName = text.slice(0, m.index ?? 0);
    } else if (beforeParts.length >= 2) {
      rawName = beforeParts[beforeParts.length - 1];
    }
    // 名字缺失时沿用上一门课（同一课程拆多时段的导出）。
    const effectiveRaw = rawName.trim() || prevName;
    prevName = effectiveRaw;
    const nm = cleanCourseName(effectiveRaw);
    const location = (locationPart && nm && locationPart.includes(nm) ? locationPart.split(nm).join(" ") : locationPart)
      .replace(/\s+/g, " ")
      .trim();

    const day = parseDayToken(m[2]);
    const startSection = m[3] ? parseInt(m[3], 10) : null;
    const endSection = m[4] ? parseInt(m[4], 10) : startSection;
    out.push({
      name: nm || "未命名课程",
      rawName: effectiveRaw || text.trim(),
      day: day ?? opts.fallbackDay ?? null,
      startSection: startSection ?? opts.fallbackStart ?? null,
      endSection: endSection ?? opts.fallbackEnd ?? opts.fallbackStart ?? null,
      weeksLabel: (m[1] || "").trim(),
      location
    });
  }
  return out;
}

/** 行标签「第1节-第2节」「1-2节」「第3节」→ 节次区间。 */
export function parseSectionBand(raw: string): { start: number; end: number } | null {
  const s = nfkc(raw).replace(/\s+/g, "");
  const m = /第?(\d+)\s*节?\s*[-–—~至]?\s*(?:第?(\d+)\s*节?)?/.exec(s);
  if (!m) return null;
  const start = parseInt(m[1], 10);
  if (!Number.isFinite(start) || start < 1 || start > 30) return null;
  const end = m[2] ? parseInt(m[2], 10) : start;
  // P3：上限与 sanitizeTimetableData 的 startSection/endSection ≤ 30 对齐——
  // 「第1-999节」这类脏标签此前会把单个课块拉成整张网格高。
  return { start, end: Math.min(Math.max(end, start), 30) };
}

/* ------------------------------------------------------------------ */
/* 网格式 / 清单式整表解析                                              */
/* ------------------------------------------------------------------ */

// 判据统一走 nfkc()：「星期２」「第３节」等全角数字形态不做归一就会漏匹配，
// 整表退化到清单式解析并把课表行误判为噪声（见 NFKC 归一化测试）。
const GRID_DAY_RE = /^ *星期[一二三四五六日天1-7]|^ *周[一二三四五六日天1-7]$/;
const GRID_BAND_RE = /第\s*\d+\s*节/;

const isGridDayCell = (cell: string) => GRID_DAY_RE.test(nfkc(cell));
const isGridBandLabel = (label: string) => GRID_BAND_RE.test(nfkc(label));

/** 网格式：找表头行（≥3 个星期列）与行标签列，逐格解析。 */
function parseGrid(rows: string[][]): { sessions: TimetableSession[]; skipped: SkippedRow[] } {
  const sessions: TimetableSession[] = [];
  const skipped: SkippedRow[] = [];
  // 1. 表头行：出现 ≥3 个星期 token 的行。
  let headerRow = -1;
  for (let r = 0; r < Math.min(rows.length, 30); r++) {
    const dayCols = rows[r].filter((c) => isGridDayCell(c)).length;
    if (dayCols >= 3) {
      headerRow = r;
      break;
    }
  }
  if (headerRow < 0) return { sessions, skipped };

  // 2. 列 → 星期映射。
  const dayOfCol = new Map<number, number>();
  rows[headerRow].forEach((cell, c) => {
    if (isGridDayCell(cell)) {
      const d = parseDayToken(cell);
      if (d) dayOfCol.set(c, d);
    }
  });
  if (dayOfCol.size < 3) return { sessions, skipped };

  // 3. 数据行：首列（或前两列合并区域）含「第N节」标签的行。
  let seq = 0;
  for (let r = headerRow + 1; r < rows.length; r++) {
    const row = rows[r];
    if (!row.length) continue;
    const labelCell = (row[0] || "") + " " + (row[1] || "");
    if (!isGridBandLabel(labelCell)) {
      // 表头之后的非节次行：多为备注/说明，如实登记而非静默丢弃。
      if (rowText(row)) skipped.push({ row: r + 1, text: rowText(row), reason: "noise" });
      continue;
    }
    // 区间解析用合并标签：分列表头（首列「第1节」、次列「第2节」）与
    // 首列仅写「上午/下午」的形态下，单格解析会丢区间或整行跳过。
    const band = parseSectionBand(labelCell);
    if (!band) {
      if (rowText(row)) skipped.push({ row: r + 1, text: rowText(row), reason: "noise" });
      continue;
    }
    for (const [c, day] of dayOfCol) {
      // F4-04：逐格解析前套单格上限（畸形超长格截断后再走 parseCellText）。
      const cell = capCellText((row[c] || "").trim());
      if (!cell) continue;
      const segs = parseCellText(cell, {
        fallbackDay: day,
        fallbackStart: band.start,
        fallbackEnd: band.end
      });
      if (!segs.length) {
        skipped.push({ row: r + 1, text: cell, reason: "unparsed" });
        continue;
      }
      for (const seg of segs) {
        if (seg.day == null || seg.startSection == null) {
          skipped.push({ row: r + 1, text: cell, reason: "incomplete" });
          continue;
        }
        sessions.push(toSession(seg, `g${seq++}`));
      }
    }
  }
  return { sessions, skipped };
}

/** 清单式列名同义词映射（course-schedule-viewer 的容错思路）。 */
const LIST_COLUMN_SYNONYMS: Record<string, string[]> = {
  name: ["课程名称", "课程", "课程名", "科目", "名称", "subject", "course", "name"],
  day: ["星期", "周几", "星期几", "day", "weekday"],
  startSection: ["开始节次", "起始节次", "开始节", "节次开始", "startsection"],
  endSection: ["结束节次", "结束节", "节次结束", "endsection"],
  sections: ["节次", "节", "sections"],
  weeks: ["周次", "上课周次", "周数", "weeks"],
  location: ["教室", "地点", "上课地点", "位置", "room", "location"],
  teacher: ["教师", "老师", "授课教师", "teacher"]
};

function normKey(s: string): string {
  return s
    .trim()
    .toLowerCase()
    .replace(/[\s/()（）]/g, "");
}

function parseList(rows: string[][]): { sessions: TimetableSession[]; skipped: SkippedRow[] } {
  if (!rows.length) return { sessions: [], skipped: [] };
  // 1. 找表头行：前 10 行里命中 name + (day|sections|weeks) 的行。
  let header = -1;
  const colMap = new Map<string, number>();
  for (let r = 0; r < Math.min(rows.length, 10); r++) {
    const map = new Map<string, number>();
    rows[r].forEach((cell, c) => {
      // F4-04：表头也套单格上限，normKey 的正则替换不落在畸形长串上。
      const k = normKey(capCellText(cell));
      if (!k) return;
      for (const [field, syns] of Object.entries(LIST_COLUMN_SYNONYMS)) {
        if (syns.some((syn) => k === normKey(syn)) && !map.has(field)) {
          map.set(field, c);
        }
      }
    });
    if (map.has("name") && (map.has("day") || map.has("sections") || map.has("weeks"))) {
      header = r;
      for (const [k, v] of map) colMap.set(k, v);
      break;
    }
  }
  if (header < 0) return { sessions: [], skipped: [] };

  const sessions: TimetableSession[] = [];
  const skipped: SkippedRow[] = [];
  let seq = 0;
  for (let r = header + 1; r < rows.length; r++) {
    const row = rows[r];
    const at = (field: string) => (colMap.has(field) ? capCellText((row[colMap.get(field)!] || "").trim()) : "");
    const nameRaw = at("name");
    if (!nameRaw) {
      // 无课程名的非空行：页脚/说明居多，登记原因供用户核对。
      if (rowText(row)) skipped.push({ row: r + 1, text: rowText(row), reason: "noise" });
      continue;
    }
    // 跨页重复表头：静默跳过（是表头不是数据）。
    if (normKey(nameRaw) === normKey(rows[header][colMap.get("name")!] || "")) continue;
    const day = parseDayToken(at("day"));
    const weeksLabel = at("weeks");
    if (!day && !weeksLabel) {
      skipped.push({ row: r + 1, text: nameRaw, reason: "incomplete" });
      continue;
    }

    // 节次：优先 开始/结束列；否则「节次」列文本（1-2 / 第1-2节 / 3）。
    let startSection: number | null = null;
    let endSection: number | null = null;
    const s1 = parseInt(at("startSection"), 10);
    const s2 = parseInt(at("endSection"), 10);
    if (Number.isFinite(s1) && s1 > 0) {
      startSection = s1;
      endSection = Number.isFinite(s2) && s2 >= s1 ? s2 : s1;
    } else {
      const band = parseSectionBand(at("sections"));
      if (band) {
        startSection = band.start;
        endSection = band.end;
      }
    }
    if (day == null || startSection == null) {
      skipped.push({ row: r + 1, text: nameRaw, reason: "incomplete" });
      continue;
    }

    // 时间列若存在复合串（如「4-8周 星期2 第1-2节」）则优先取其解析结果。
    const segs = parseCellText(
      `${nameRaw} ${weeksLabel} 星期${day} 第${startSection}节-第${endSection}节 ${at("location")}`
    );
    const seg = segs[0];
    sessions.push({
      id: `l${seq++}`,
      name: seg?.name || cleanCourseName(nameRaw),
      rawName: nameRaw,
      day,
      startSection,
      endSection: endSection ?? startSection,
      weeks: parseWeeksLabel(weeksLabel),
      weeksLabel,
      location: seg?.location || at("location") || "",
      teacher: at("teacher") || ""
    });
  }
  return { sessions, skipped };
}

function toSession(seg: ParsedSegment, id: string): TimetableSession {
  return {
    id,
    name: seg.name,
    rawName: seg.rawName,
    day: seg.day ?? 1,
    startSection: seg.startSection ?? 1,
    endSection: seg.endSection ?? seg.startSection ?? 1,
    weeks: parseWeeksLabel(seg.weeksLabel),
    weeksLabel: seg.weeksLabel,
    location: seg.location,
    teacher: ""
  };
}

/** 解析过程中被丢弃的行或条目。 */
export type SkippedRow = {
  /** 源行号（1 起）；去重类无对应行时为 undefined。 */
  row?: number;
  /** 原文摘要（多列以「 | 」连接，超长截断）。 */
  text: string;
  /** noise=非课表内容；unparsed=无法解析；incomplete=缺星期或节次；duplicate=重复条目。 */
  reason: "noise" | "unparsed" | "incomplete" | "duplicate";
  /** 同一条目被去掉的次数（仅 duplicate 用；缺省视为 1）。 */
  count?: number;
};

export type ImportResult = {
  sessions: TimetableSession[];
  /** 解析形态，用于预览提示。 */
  mode: "grid" | "list";
  /** 表头之后未能成课的非空行：如实登记，避免脏行被静默丢弃。 */
  skipped: SkippedRow[];
};

/** 行摘要：去掉空列后以「 | 」连接，截断到 120 字符。 */
function rowText(row: string[]): string {
  return row
    .map((c) => (c || "").trim())
    .filter(Boolean)
    .join(" | ")
    .slice(0, 120);
}

/** 去重丢弃的条目并入未识别清单：同名条目聚合计数，其余按「行号 + 原因 + 原文」去重。 */
function mergeSkipped(skipped: SkippedRow[], dropped: TimetableSession[]): SkippedRow[] {
  const out: SkippedRow[] = [...skipped];
  const dupCount = new Map<string, number>();
  for (const s of dropped) {
    const text = s.rawName || s.name;
    dupCount.set(text, (dupCount.get(text) ?? 0) + 1);
  }
  for (const [text, count] of dupCount) out.push({ text, reason: "duplicate", count });
  const seen = new Set<string>();
  return out.filter((r) => {
    const key = `${r.row ?? ""}|${r.reason}|${r.text}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** 整表解析：先试网格式，无果再试清单式；都失败返回空结果。 */
export function parseTimetableRows(rows: string[][]): ImportResult {
  const grid = parseGrid(rows);
  if (grid.sessions.length) {
    const { sessions, dropped } = dedupe(grid.sessions);
    return { sessions, mode: "grid", skipped: mergeSkipped(grid.skipped, dropped) };
  }
  const list = parseList(rows);
  if (list.sessions.length) {
    const { sessions, dropped } = dedupe(list.sessions);
    return { sessions, mode: "list", skipped: mergeSkipped(list.skipped, dropped) };
  }
  // 两种形态都没解析出课程：合并两侧登记，尽量给出「为什么没认出来」的线索。
  return { sessions: [], mode: "grid", skipped: mergeSkipped([...grid.skipped, ...list.skipped], []) };
}

/** 同格重复粘贴 / 合并单元格导致的全等重复去除。 */
function dedupe(sessions: TimetableSession[]): { sessions: TimetableSession[]; dropped: TimetableSession[] } {
  const seen = new Set<string>();
  const kept: TimetableSession[] = [];
  const dropped: TimetableSession[] = [];
  for (const s of sessions) {
    const key = `${s.rawName}|${s.day}|${s.startSection}-${s.endSection}|${s.weeksLabel}`;
    if (seen.has(key)) {
      dropped.push(s);
      continue;
    }
    seen.add(key);
    kept.push(s);
  }
  return { sessions: kept, dropped };
}

/* ------------------------------------------------------------------ */
/* 学期 / 周次计算                                                      */
/* ------------------------------------------------------------------ */

export function parseISODate(s: string): Date | null {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s.trim());
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isFinite(d.getTime()) ? d : null;
}

export function toISODate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 指定日期所在周的周一。 */
export function mondayOf(d: Date): Date {
  const r = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const dow = (r.getDay() + 6) % 7; // 0=Mon..6=Sun
  r.setDate(r.getDate() - dow);
  return r;
}

/** weekNumberFor 的显式口径选项。 */
type WeekNumberOptions = {
  /** 钳制到 [1, totalWeeks]：学期前显示第 1 周、学期后显示最后一周。 */
  clamp?: boolean;
  /** 学期总周数（仅 clamp 时生效；<1 视为 1）。 */
  totalWeeks?: number;
};

/**
 * 距学期第一周周一的周号（1 起）。**DST 修正全仓只此一份**：两个本地午夜
 * 之差在 DST 时区是 N*86400000±3600000，round 吸收 ±1h 偏差（直接 floor
 * 会少一天、整周错档）。
 *
 * 口径由调用方显式选择（此前是 weekNumberFor / rawWeekNumber / 日历同步 /
 * 今日概览各自实现一份）：
 *  - **不钳制**（`{ clamp: false }`）：开学前返回 0/负数、学期结束后返回超界
 *    值。周视图的「今天高亮 / 回到本周」、今日课程、日历同步与上课提醒需要
 *    区分「真的在第 N 周」与「钳制到第 N 周」（寒暑假期间后者会伪装成本周），
 *    越界由调用方自行拒绝；
 *  - **钳制**（第三参数传数字、或 `{ clamp: true, totalWeeks }`）：越界收敛到
 *    [1, totalWeeks]，供周视图导航 / 徽标使用。
 *
 * @param date - 参照日期。
 * @param semesterStart - 第一周周一的 ISO 日期；非法时返回 null（钳制口径回 1）。
 * @param totalWeeksOrOptions - 学期总周数（= 钳制），或显式选项对象。
 */
export function weekNumberFor(date: Date, semesterStart: string, totalWeeks: number): number;
export function weekNumberFor(date: Date, semesterStart: string, options: WeekNumberOptions): number | null;
export function weekNumberFor(
  date: Date,
  semesterStart: string,
  totalWeeksOrOptions: number | WeekNumberOptions
): number | null {
  const start = parseISODate(semesterStart);
  const raw = start
    ? Math.floor(Math.round((mondayOf(date).getTime() - mondayOf(start).getTime()) / 86400000) / 7) + 1
    : null;
  const options: WeekNumberOptions =
    typeof totalWeeksOrOptions === "number" ? { clamp: true, totalWeeks: totalWeeksOrOptions } : totalWeeksOrOptions;
  if (!options.clamp) return raw;
  if (raw === null) return 1;
  const total = options.totalWeeks ?? 0;
  if (!Number.isFinite(total) || total < 1) return 1;
  return Math.min(total, Math.max(1, raw));
}

/** 预估总周数 = 数据中最大周号（导入时给设置页一个合理默认值）。 */
export function inferTotalWeeks(sessions: TimetableSession[]): number {
  let max = 0;
  for (const s of sessions) for (const w of s.weeks) if (w > max) max = w;
  return Math.max(max, 16);
}

/** 某周生效的课程（week ∈ weeks；无周次数据的课程恒显示）。 */
export function sessionsInWeek(sessions: TimetableSession[], week: number): TimetableSession[] {
  return sessions.filter((s) => weekMatches(s.weeks, week));
}

/** 周次命中判定：**空周次 = 每周都上**（手动加课留空、导入无周次列）。
 *  全仓唯一口径——此前 extras/xlsx 侧用 includes 直判，空周次课在今日
 *  课程/日历同步/冲突检测中全部静默失效（P1）。 */
export function weekMatches(weeks: number[], week: number): boolean {
  return weeks.length === 0 || weeks.includes(week);
}

/**
 * 32 位 FNV-1a 哈希（纯函数，不依赖随机 / 时间）。用于把「行内容」派生成稳定
 * id——随机串会让提醒去重键每轮都变（见 sanitizeTimetableData 的 P2-28 注释）。
 */
function stableHash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

/** 数据校验/补全：剔除非法行，供加载与导入共用。 */
export function sanitizeTimetableData(raw: unknown): TimetableData | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const start = typeof obj.semesterStart === "string" ? obj.semesterStart : "";
  /* P2：下限钳到 1——此前只做 >0 判定，totalWeeks=0.4 经 Math.round 得 0，
     weekNumberFor 的 [1, totalWeeks] 反而把周号钉成 0（渲染去第 0 周查课）。 */
  const total =
    typeof obj.totalWeeks === "number" && Number.isFinite(obj.totalWeeks) && obj.totalWeeks > 0
      ? Math.min(Math.max(1, Math.round(obj.totalWeeks)), 60)
      : 20;
  const list = Array.isArray(obj.sessions) ? obj.sessions : [];
  const sessions: TimetableSession[] = [];
  /* P2：id 唯一性——行 id 直接当 React key 与冲突检测的引用。旧备份/手改
     配置里可能出现重复或空串 id，此前原样保留 → 重复 key 让 React 只渲染
     一门课、删一门连带另一门。重复/空白 id 现场重生一个。
     P2-28：重生必须**确定性派生**（行内容哈希 + 同内容出现序号），不能用随机
     串——上课提醒的去重键是 `focus-desk.tt-remind.<instanceId>.<sessionId>.<日期>`，
     而扫描每 30s 经 loadProfiles→sanitize 重读一次配置且不回写：随机 id 每轮
     都变，同一节课在提前窗口里每 30s 重发一次（最长约 60 条）。 */
  const seenIds = new Set<string>();
  const sigCount = new Map<string, number>();
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const s = item as Record<string, unknown>;
    const name = typeof s.name === "string" ? s.name.trim() : "";
    const rawName = typeof s.rawName === "string" ? s.rawName.trim() : "";
    // 连名字都没有的行没有展示价值，视为脏数据丢弃。
    if (!name && !rawName) continue;
    const day = Number(s.day);
    const startSection = Number(s.startSection);
    const endSection = Number(s.endSection);
    if (!Number.isInteger(day) || day < 1 || day > 7) continue;
    if (!Number.isInteger(startSection) || startSection < 1 || startSection > 30) continue;
    const rawId = typeof s.id === "string" ? s.id.trim() : "";
    /* 行内容签名（只取稳定字段）+ 同内容出现序号：同一份原始配置每轮派生结果
       完全一致；同内容重复行也能各得一个唯一 id。 */
    const sig = JSON.stringify([
      s.name ?? "",
      s.rawName ?? "",
      s.day ?? "",
      s.startSection ?? "",
      s.endSection ?? "",
      s.weeks ?? "",
      s.weeksLabel ?? "",
      s.location ?? "",
      s.teacher ?? ""
    ]);
    const nth = (sigCount.get(sig) ?? 0) + 1;
    sigCount.set(sig, nth);
    let id = rawId;
    if (!id || seenIds.has(id)) {
      // 理论上仍可能与用户既有的合法 id 撞车（auto-<hash>-<n>）：确定性加后缀。
      const base = `auto-${stableHash(sig)}-${nth}`;
      id = base;
      for (let k = 2; seenIds.has(id); k++) id = `${base}-${k}`;
    }
    seenIds.add(id);
    sessions.push({
      id,
      name: name || cleanCourseName(rawName) || "未命名课程",
      rawName,
      day,
      startSection,
      endSection: Number.isInteger(endSection) && endSection >= startSection ? Math.min(endSection, 30) : startSection,
      weeks: Array.isArray(s.weeks) ? s.weeks.map(Number).filter((w) => Number.isInteger(w) && w >= 1 && w <= 60) : [],
      weeksLabel: typeof s.weeksLabel === "string" ? s.weeksLabel : "",
      location: typeof s.location === "string" ? s.location : "",
      teacher: typeof s.teacher === "string" ? s.teacher : "",
      colorOverride:
        typeof s.colorOverride === "string" && /^#[0-9a-fA-F]{6}$/.test(s.colorOverride) ? s.colorOverride : undefined
    });
  }
  // 空 sessions 有两种来历：显式清空（cleared 标记，合法状态，保留方案）
  // 与脏数据/旧版残留（无标记，按 null 丢弃由 loadProfiles 跳过该方案）。
  if (!sessions.length && obj.cleared !== true) return null;
  return {
    semesterStart: parseISODate(start) ? start : toISODate(mondayOf(new Date())),
    totalWeeks: total,
    sessions,
    cleared: sessions.length === 0 ? true : undefined,
    importedAt: typeof obj.importedAt === "number" ? obj.importedAt : Date.now()
  };
}

/** 课程配色：按名称 hash 从调色板取色（同一门课跨格同色，Wakeup 风格）。 */
export const TT_PALETTE: [string, string][] = [
  ["#5b8def", "#3f6fe0"],
  ["#38bdf8", "#0ea5e9"],
  ["#8b7cf8", "#6d5ce0"],
  ["#34d399", "#10b981"],
  ["#fbbf24", "#f59e0b"],
  ["#fb7185", "#f43f5e"],
  ["#a78bfa", "#8b5cf6"],
  ["#4dd0b1", "#14b8a6"]
];

export function courseColor(name: string): [string, string] {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return TT_PALETTE[h % TT_PALETTE.length];
}

/** W-020 课程取色：优先 colorOverride；覆盖色做轻微明暗推导出渐变第二色。 */
export function sessionColors(s: Pick<TimetableSession, "name" | "colorOverride">): [string, string] {
  if (s.colorOverride && /^#[0-9a-fA-F]{6}$/.test(s.colorOverride)) {
    return [s.colorOverride, shade(s.colorOverride, -0.18)];
  }
  return courseColor(s.name);
}

/** hex 颜色按比例调亮（k>0）/调暗（k<0）。 */
export function shade(hex: string, k: number): string {
  const m = /^#([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/.exec(hex);
  if (!m) return hex;
  const ch = Number(`0x${m[1]}`),
    cs = Number(`0x${m[2]}`),
    cl = Number(`0x${m[3]}`);
  const f = (v: number) => Math.round(Math.min(255, Math.max(0, k >= 0 ? v + (255 - v) * k : v * (1 + k))));
  return `#${[f(ch), f(cs), f(cl)].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
}

/* ------------------------------------------------------------------ */
/* W-019 多课表方案（profiles）                                         */
/* ------------------------------------------------------------------ */

export type TimetableProfile = {
  id: string;
  name: string;
  data: TimetableData;
};

/** 小组件配置里 profiles 字段的宽松形状（未 sanitize 的原始数据）。 */
type RawProfiles = { id: string; name: string; data: unknown }[];

/**
 * 从小组件配置归一化出多方案列表。
 *
 * 兼容两代存储：
 *  - 旧版：`config.data`（单套课表）→ 包装成单方案「默认课表」；
 *  - 新版：`config.profiles` + `config.activeProfile`。
 * `config.data` 始终镜像当前激活方案，保证所有旧读取方（日历同步、
 * 设置页、导出）无需改动即正确。
 */
export function loadProfiles(cfg: Record<string, unknown>): TimetableProfile[] {
  const out: TimetableProfile[] = [];
  const rawList = Array.isArray(cfg.profiles) ? (cfg.profiles as RawProfiles) : [];
  for (const p of rawList) {
    if (!p || typeof p !== "object") continue;
    const data = sanitizeTimetableData(p.data);
    if (!data) continue;
    out.push({
      id: typeof p.id === "string" && p.id ? p.id : crypto.randomUUID(),
      name: typeof p.name === "string" && p.name.trim() ? p.name.trim() : "课表",
      data
    });
  }
  if (!out.length) {
    const legacy = sanitizeTimetableData(cfg.data);
    if (legacy) out.push({ id: "default", name: "默认课表", data: legacy });
  }
  return out;
}

/** 当前激活方案 id（无配置时取第一个；空列表返回空串）。 */
export function activeProfileIdOf(cfg: Record<string, unknown>, profiles: TimetableProfile[]): string {
  const want = typeof cfg.activeProfile === "string" ? cfg.activeProfile : "";
  if (want && profiles.some((p) => p.id === want)) return want;
  return profiles[0]?.id ?? "";
}

/** 学期字段补丁（设置页「学期第一周周一 / 总周数」与组件学期弹层共用）。 */
export type TimetableSemesterPatch = {
  semesterStart?: string;
  totalWeeks?: number;
};

/** profiles / 学期字段写入产出的配置补丁（可直接交给 update / saveWidgetConfig）。
 *  三键恒同源：`profiles` 是权威列表，`data` 是激活方案的镜像。 */
type TimetableProfilesPatch = {
  profiles: TimetableProfile[];
  activeProfile: string;
  /** 激活方案镜像；无方案（删空）时为 null。 */
  data: TimetableData | null;
};

/** 落盘前的 cleared 归一（R10-P1-1）：空 sessions 必须带标记，否则重载时
 *  sanitizeTimetableData 把方案当脏数据返回 null、整个方案被 loadProfiles
 *  静默丢弃（用户以为保留了学期设置，重载即丢）。 */
function withCleared(data: TimetableData): TimetableData {
  return { ...data, cleared: data.sessions.length === 0 ? true : undefined };
}

/**
 * 方案列表 → 配置补丁（profiles + activeProfile + 镜像 data）。
 *
 * profiles↔data 镜像映射的**唯一实现**：data 永远取激活方案快照，写盘前
 * 统一补 cleared 标记。界面写入请走 {@link profilesWrite}（按意图改列表）；
 * 本函数供「已经算好完整列表」的调用方（导入落盘 ingest-writer）直接用。
 */
export function profilesPatch(profiles: TimetableProfile[], activeId: string): TimetableProfilesPatch {
  const records = profiles.map((p) => ({ id: p.id, name: p.name, data: withCleared(p.data) }));
  const active = records.find((p) => p.id === activeId) ?? records[0] ?? null;
  return { profiles: records, activeProfile: active?.id ?? "", data: active?.data ?? null };
}

/** profiles 写入意图：只描述「改成什么」，镜像 data 与 cleared 标记由
 *  profilesWrite 统一负责。 */
type ProfilesWrite =
  /** 写激活方案的数据；`null` = 删除激活方案（删空后配置退回无方案形态）。 */
  | { kind: "data"; data: TimetableData | null }
  /** 切换激活方案（列表不变）。 */
  | { kind: "activate"; profileId: string }
  /** 新增方案并激活。 */
  | { kind: "add"; profile: TimetableProfile }
  /** 重命名方案。 */
  | { kind: "rename"; profileId: string; name: string }
  /** 删除方案（删的是激活方案时自动激活剩余的第一个）。 */
  | { kind: "remove"; profileId: string }
  /** 学期字段补丁：合并进激活方案数据并镜像。 */
  | { kind: "semester"; patch: TimetableSemesterPatch };

/** 首次写入 / 旧版裸 data 布局升级时补建方案的名字与 id（与 loadProfiles 对
 *  裸 data 的包装同名同 id，升级前后 activeProfile 取值不变）。 */
const DEFAULT_PROFILE_ID = "default";
const DEFAULT_PROFILE_NAME = "默认课表";

/** 无方案可写时的补丁（空态配置回到「无 profiles、无镜像 data」）。 */
function emptyProfilesPatch(): TimetableProfilesPatch {
  return { profiles: [], activeProfile: "", data: null };
}

/**
 * 组件 / 设置页写 profiles 的唯一入口（profiles↔data 镜像写入收口）。
 *
 * 入参是**现配置**与写入意图，出参可直接 `update()`：
 *  - 方案列表与镜像 `data` 由 profilesPatch 统一产出，永远同源；
 *  - 空 sessions 自动补 `cleared`（R10-P1-1）；
 *  - 兼容旧版裸 `data` 布局：配置里没有 profiles 时由 loadProfiles 把裸
 *    data 包装成「默认课表」，首次写入即落成多方案布局（此后镜像与列表
 *    不会再失配）；完全没有方案也完全没有数据（空态首次导入 / 手动加课）
 *    时同样补一个「默认课表」，语义见 R10-P1-1 / F4-15 注释。
 *
 * @param cfg - 现配置（`config` / `loadWidgetConfig()` 的原始对象）。
 * @param write - 写入意图，见 {@link ProfilesWrite}。
 * @returns profiles + activeProfile + 镜像 data 三键补丁。
 *
 * @example
 * ```ts
 * // 清空课表：只清课程条目，方案与学期设置保留（cleared 标记由本函数补）
 * update(profilesWrite(config, { kind: "data", data: { ...active.data, sessions: [] } }));
 * ```
 */
export function profilesWrite(cfg: Record<string, unknown>, write: ProfilesWrite): TimetableProfilesPatch {
  const current = loadProfiles(cfg);
  const activeId = activeProfileIdOf(cfg, current);
  const active = current.find((p) => p.id === activeId) ?? null;

  switch (write.kind) {
    case "data": {
      const data = write.data;
      if (!data) {
        // 删除激活方案；删空后退回无方案形态（镜像 data 同时置 null）。
        return current.length
          ? profilesPatch(
              current.filter((p) => p.id !== activeId),
              ""
            )
          : emptyProfilesPatch();
      }
      if (!current.length) {
        // 空态首次写入：先落默认方案，再镜像（此后所有写入都走同一出口）。
        return profilesPatch([{ id: DEFAULT_PROFILE_ID, name: DEFAULT_PROFILE_NAME, data }], DEFAULT_PROFILE_ID);
      }
      return profilesPatch(
        current.map((p) => (p.id === activeId ? { ...p, data } : p)),
        activeId
      );
    }
    case "activate":
      return current.length ? profilesPatch(current, write.profileId) : emptyProfilesPatch();
    case "add":
      return profilesPatch([...current, write.profile], write.profile.id);
    case "rename":
      return current.length
        ? profilesPatch(
            current.map((p) => (p.id === write.profileId ? { ...p, name: write.name } : p)),
            activeId
          )
        : emptyProfilesPatch();
    case "remove":
      return current.length
        ? profilesPatch(
            current.filter((p) => p.id !== write.profileId),
            activeId
          )
        : emptyProfilesPatch();
    case "semester": {
      if (!active) return emptyProfilesPatch();
      const data: TimetableData = { ...active.data, ...write.patch };
      return profilesPatch(
        current.map((p) => (p.id === active.id ? { ...p, data } : p)),
        active.id
      );
    }
  }
}
