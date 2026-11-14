import { describe, expect, it } from "vitest";
import {
  deadlinesToCsv,
  decodeSpreadsheetText,
  encodeSpreadsheetText,
  parseDeadlinesCsv,
  parseTasksCsv,
  tasksToCsv
} from "./csv";
import type { Deadline, Task } from "./schemas";

describe("tasksToCsv / parseTasksCsv", () => {
  it("round-trips tasks", () => {
    const tasks: Task[] = [
      {
        id: "t1",
        title: "写周报",
        completed: false,
        createdAt: "2026-08-13T01:00:00.000Z",
        dueAt: "",
        priority: 0,
        tags: [],
        sortOrder: 0
      },
      {
        id: "t2",
        title: "买牛奶, 鸡蛋",
        completed: true,
        createdAt: "2026-08-12T01:00:00.000Z",
        dueAt: "",
        priority: 0,
        tags: [],
        sortOrder: 0
      }
    ];
    const csv = tasksToCsv(tasks);
    const parsed = parseTasksCsv(csv);
    expect(parsed).toEqual(tasks);
  });

  it("escapes commas and quotes in titles", () => {
    const tasks: Task[] = [
      {
        id: "t1",
        title: '说 "你好", 世界',
        completed: false,
        createdAt: "x",
        dueAt: "",
        priority: 0,
        tags: [],
        sortOrder: 0
      }
    ];
    const csv = tasksToCsv(tasks);
    expect(csv).toContain('"说 ""你好"", 世界"');
    expect(parseTasksCsv(csv)[0].title).toBe('说 "你好", 世界');
  });

  it("skips blank title rows", () => {
    const parsed = parseTasksCsv("id,title,completed,createdAt\nx,,false,y");
    expect(parsed).toHaveLength(0);
  });

  it("P7: strips UTF-8 BOM so header/ids parse correctly", () => {
    const parsed = parseTasksCsv("\uFEFFid,title,completed,createdAt\nfixed-id,任务A,false,2026-08-13T01:00:00Z");
    expect(parsed).toHaveLength(1);
    expect(parsed[0].id).toBe("fixed-id");
    expect(parsed[0].title).toBe("任务A");
    expect(parsed[0].completed).toBe(false);
  });

  it("导出带 UTF-8 BOM（Excel 直接打开中文不乱码），且往返无损", () => {
    const tasks: Task[] = [
      {
        id: "t1",
        title: "中文标题",
        completed: false,
        createdAt: "2026-08-13T01:00:00.000Z",
        dueAt: "",
        priority: 1,
        tags: ["a"],
        sortOrder: 2
      }
    ];
    const csv = tasksToCsv(tasks);
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    expect(csv.slice(1).startsWith("id,title")).toBe(true);
    expect(parseTasksCsv(csv)).toEqual(tasks);
    expect(deadlinesToCsv([]).charCodeAt(0)).toBe(0xfeff);
  });

  it("整数列取整并夹范围：priority 1.7→2、9→3、-1→0；sortOrder 2.4→2、非数→0", () => {
    const parsed = parseTasksCsv(
      "id,title,completed,createdAt,priority,sortOrder\na,x,false,2026-08-13T01:00:00Z,1.7,2.4\nb,y,false,2026-08-13T01:00:00Z,9,abc\nc,z,false,2026-08-13T01:00:00Z,-1,3"
    );
    expect(parsed.map((t) => [t.priority, t.sortOrder])).toEqual([
      [2, 2],
      [3, 0],
      [0, 3]
    ]);
  });

  it("P7: falls back to now for illegal createdAt", () => {
    const parsed = parseTasksCsv("id,title,completed,createdAt\nx,任务B,false,not-a-date");
    expect(parsed).toHaveLength(1);
    expect(Number.isNaN(Date.parse(parsed[0].createdAt))).toBe(false);
  });
});

describe("deadlinesToCsv / parseDeadlinesCsv", () => {
  it("round-trips deadlines", () => {
    const deadlines: Deadline[] = [
      {
        id: "d1",
        title: "交作业",
        dueAt: "2026-08-15T00:00:00.000Z",
        notified: false,
        completed: false,
        notifiedTiers: [],
        repeat: "none"
      }
    ];
    const csv = deadlinesToCsv(deadlines);
    expect(parseDeadlinesCsv(csv)).toEqual(deadlines);
  });

  it("skips rows missing a due date", () => {
    const parsed = parseDeadlinesCsv("id,title,dueAt,notified\nx,任务,,false");
    expect(parsed).toHaveLength(0);
  });

  it("P7: parses BOM-prefixed deadline CSV with a valid due date", () => {
    const parsed = parseDeadlinesCsv("\uFEFFid,title,dueAt,notified\nd-id,交作业,2026-08-15T00:00:00Z,false");
    expect(parsed).toHaveLength(1);
    expect(parsed[0].id).toBe("d-id");
    expect(parsed[0].dueAt).toBe("2026-08-15T00:00:00.000Z");
  });

  it("P7: skips rows with an illegal due date", () => {
    const parsed = parseDeadlinesCsv("id,title,dueAt,notified\nx,坏日期,not-a-date,false");
    expect(parsed).toHaveLength(0);
  });
});

describe("date normalization (A-3/E-1)", () => {
  it("normalizes slash/space dates to ISO on task import", () => {
    const parsed = parseTasksCsv("id,title,completed,createdAt\nx,任务C,false,2026/08/18 10:00");
    expect(parsed).toHaveLength(1);
    expect(parsed[0].createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it("normalizes a +00:00 offset timestamp to Z", () => {
    const parsed = parseTasksCsv("id,title,completed,createdAt\nx,任务D,false,2026-08-13T01:00:00.123456789+00:00");
    expect(parsed).toHaveLength(1);
    expect(parsed[0].createdAt).toBe("2026-08-13T01:00:00.123Z");
  });
});

describe("严格日期形状（F9-02：拒绝无年份/纯数字的 Date.parse 猜测）", () => {
  /** 截止日期非法时该行被丢弃，返回空串；合法则返回归一化后的 ISO。 */
  const dueOf = (value: string): string => {
    const rows = parseDeadlinesCsv(`id,title,dueAt,notified\nx,DDL,${value},false`);
    return rows.length === 0 ? "" : rows[0].dueAt;
  };
  /** 任务 createdAt 非法时回落到 now，这里返回它。 */
  const createdOf = (value: string): string =>
    parseTasksCsv(`id,title,completed,createdAt\nx,任务,false,${value}`)[0].createdAt;

  it("无年份 / 纯数字 / 小数一律拒绝（此前被猜成 2001-03-04 / 0122-12-31）", () => {
    for (const bad of ["3/5", "9/9", "1.5", "123", "46232", "2026", "08-13", "2026-8"]) {
      expect(dueOf(bad)).toBe("");
    }
  });

  it("拒绝被顺延的溢出日期与越界年份（往返校验兜底）", () => {
    for (const bad of ["2026-02-31", "2026/02/31", "0123-01-01", "1850-01-01"]) {
      expect(dueOf(bad)).toBe("");
    }
  });

  it("非法 createdAt 回落为 now，而不是 2001 年", () => {
    const before = Date.now();
    const t = Date.parse(createdOf("3/5"));
    expect(Number.isNaN(t)).toBe(false);
    expect(t).toBeGreaterThanOrEqual(before - 60_000);
    expect(new Date(t).getUTCFullYear()).toBeGreaterThanOrEqual(2026);
  });

  it("保留既有合法写法并继续归一化为 ISO", () => {
    expect(dueOf("2026-08-15T00:00:00Z")).toBe("2026-08-15T00:00:00.000Z");
    // 斜杠 + 空格（Excel 中文导出）、点分、空格时间：按本地墙钟解析后归一化。
    expect(dueOf("2026/08/18 10:00")).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/);
    expect(dueOf("2026.8.18")).toMatch(/^2026-08-1[78]T\d{2}:00:00\.000Z$/);
    expect(dueOf("2026-08-13 01:00")).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/);
    // 纳秒 + 偏移仍然截断到毫秒。
    expect(dueOf("2026-08-13T01:00:00.123456789+00:00")).toBe("2026-08-13T01:00:00.123Z");
    // 导出形态（toISOString）原样往返。
    expect(dueOf("2026-08-15T00:00:00.000Z")).toBe("2026-08-15T00:00:00.000Z");
  });
});

describe("full-field round-trip (A-10)", () => {
  it("preserves task dueAt/priority/tags/sortOrder through CSV", () => {
    const tasks: Task[] = [
      {
        id: "t-full",
        title: "带扩展字段的任务",
        completed: false,
        createdAt: "2026-08-13T01:00:00.000Z",
        dueAt: "2026-08-20T00:00:00.000Z",
        priority: 2,
        tags: ["紧急", "工作"],
        sortOrder: 3
      }
    ];
    expect(parseTasksCsv(tasksToCsv(tasks))).toEqual(tasks);
  });

  it("preserves deadline completed/notifiedTiers/repeat through CSV", () => {
    const deadlines: Deadline[] = [
      {
        id: "d-full",
        title: "周期节点",
        dueAt: "2026-08-15T00:00:00.000Z",
        notified: true,
        completed: true,
        notifiedTiers: ["10min", "1h"],
        repeat: "weekly"
      }
    ];
    expect(parseDeadlinesCsv(deadlinesToCsv(deadlines))).toEqual(deadlines);
  });

  it("still parses legacy minimal CSV headers (missing new columns)", () => {
    const parsed = parseTasksCsv("id,title,completed,createdAt\nold-id,旧任务,false,2026-08-13T01:00:00Z");
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({ id: "old-id", dueAt: "", priority: 0, tags: [], sortOrder: 0 });
  });
});

/* P1-08：CSV 只做 RFC4180 转义、不做「电子表格语义」转义时，外部来源的标题
   （`=HYPERLINK(…)` / DDE）会在用户用 Excel 打开导出文件时执行。这里钉住
   encode/decode 这对可逆约定，以及它在导出/导入全链路上的行为。 */
describe("P1-08 电子表格公式前缀中和（encode/decode 对）", () => {
  /** 危险首字符全集：`=` `+` `-` `@` 是公式/引用起始，`\t` `\r` 属于「表格
      软件会剪掉的前导空白」，剪掉后紧跟危险字符时同样要中和（判定基准是
      trimStart 之后的首字符）。 */
  const dangerous = ["=foo", "+foo", "-foo", "@foo", "\t=foo", "\r@foo"];

  const mkTask = (over: Partial<Task> = {}): Task => ({
    id: "t1",
    title: "写周报",
    completed: false,
    createdAt: "2026-08-13T01:00:00.000Z",
    dueAt: "",
    priority: 0,
    tags: [],
    sortOrder: 0,
    ...over
  });

  it("encode：危险首字符一律前缀单引号", () => {
    for (const v of dangerous) expect(encodeSpreadsheetText(v)).toBe(`'${v}`);
    // 仅前导空白、其后是普通文本 → 不是公式，保持原样（不加可见的 '）。
    expect(encodeSpreadsheetText("\tfoo")).toBe("\tfoo");
    expect(encodeSpreadsheetText("  foo")).toBe("  foo");
  });

  it("encode：前导空白不能绕过（Excel 会忽略空白后执行公式）", () => {
    expect(encodeSpreadsheetText("  =foo")).toBe("'  =foo");
    expect(encodeSpreadsheetText(" \t=foo")).toBe("' \t=foo");
    expect(encodeSpreadsheetText("  abc")).toBe("  abc");
  });

  it("单引号组合保持可逆（先判 '' 形态，避免与单引号形态歧义）", () => {
    expect(encodeSpreadsheetText("'=foo")).toBe("''=foo");
    // `''=foo` 必须再上一层，否则与 `'=foo` 的编码结果撞车（不可逆）。
    expect(encodeSpreadsheetText("''=foo")).toBe("'''=foo");
    expect(encodeSpreadsheetText("'abc")).toBe("'abc");
    expect(decodeSpreadsheetText("'=foo")).toBe("=foo");
    expect(decodeSpreadsheetText("''=foo")).toBe("'=foo");
    expect(decodeSpreadsheetText("'''=foo")).toBe("''=foo");
    expect(decodeSpreadsheetText("'abc")).toBe("'abc");
    expect(decodeSpreadsheetText("abc")).toBe("abc");
  });

  it("往返：encode → decode 回到原值", () => {
    const values = [
      "=foo",
      "'=foo",
      "''=foo",
      "  =foo",
      "abc",
      "'abc",
      "",
      '=HYPERLINK("http://evil","点我")',
      "-1",
      "\t@x"
    ];
    for (const v of values) expect(decodeSpreadsheetText(encodeSpreadsheetText(v))).toBe(v);
  });

  it("导出顺序：先中和再加 RFC4180 引号（引号/逗号/换行仍正确）", () => {
    const title = '=SUM(1), "引号"\n第二行';
    const csv = tasksToCsv([mkTask({ title })]);
    expect(csv).toContain(`"'=SUM(1), ""引号""\n第二行"`);
    expect(parseTasksCsv(csv)[0].title).toBe(title);
  });

  it("往返：危险标题经 CSV 导出/导入后标题等于原值", () => {
    const titles = [
      '=HYPERLINK("http://evil","点我")',
      "@SUM(1+1)",
      "-1",
      "+1",
      "'=foo",
      "''=foo",
      "  =foo",
      "买牛奶",
      "Hello World"
    ];
    const tasks = titles.map((title, i) => mkTask({ id: `t${i}`, title }));
    expect(parseTasksCsv(tasksToCsv(tasks)).map((t) => t.title)).toEqual(titles);
  });

  it("普通中英文标题不被加前缀", () => {
    const csv = tasksToCsv([mkTask({ title: "写周报" }), mkTask({ id: "t2", title: "Hello World" })]);
    expect(csv).toContain(",写周报,");
    expect(csv).toContain(",Hello World,");
    expect(csv).not.toContain("'写周报");
    expect(csv).not.toContain("'Hello World");
  });

  it("数值列同样中和且可逆（负数是危险首字符）", () => {
    const csv = tasksToCsv([mkTask({ title: "x", sortOrder: -2, priority: 0 })]);
    expect(csv).toContain(",'-2");
    const parsed = parseTasksCsv(csv)[0];
    expect(parsed.sortOrder).toBe(-2);
    expect(parsed.priority).toBe(0);
  });

  it("deadline 标题同样中和：导出/导入往返不变", () => {
    const deadlines: Deadline[] = [
      {
        id: "d1",
        title: '=HYPERLINK("http://evil","点我")',
        dueAt: "2026-08-15T00:00:00.000Z",
        notified: false,
        completed: false,
        notifiedTiers: [],
        repeat: "none"
      }
    ];
    const csv = deadlinesToCsv(deadlines);
    expect(csv).toContain(`"'=HYPERLINK(""http://evil"",""点我"")"`);
    expect(parseDeadlinesCsv(csv)).toEqual(deadlines);
  });
});
