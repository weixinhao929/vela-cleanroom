import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { INGEST_VERSION, isValidTimeZone, normalizeWeeks, parseIngestBatch } from "./schedule-ingest";

const eventItem = {
  kind: "event",
  title: "组会",
  date: "2026-10-14",
  startTime: "09:00",
  endTime: "10:30"
};

const courseItem = {
  kind: "course",
  name: "电子测量原理",
  day: 2,
  startSection: 1,
  endSection: 2,
  weeks: [4, 5, 6, 7, 8],
  weeksLabel: "4-8周",
  location: "朝阳-实验楼-200"
};

const batch = (over: Record<string, unknown> = {}) => ({
  version: INGEST_VERSION,
  source: "agent:test",
  batchId: "b1",
  timezone: "Asia/Shanghai",
  items: [eventItem],
  ...over
});

const timetable = { semesterStart: "2026-09-07", totalWeeks: 20 };

describe("parseIngestBatch · 批次级拒绝", () => {
  it("接受最小合法批次并回显 plan", () => {
    const r = parseIngestBatch(batch());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plan).toEqual({
      source: "agent:test",
      batchId: "b1",
      timezone: "Asia/Shanghai",
      timetable: undefined
    });
    expect(r.items).toHaveLength(1);
    expect(r.rejected).toEqual([]);
  });

  it("version 不为 1 整批拒绝", () => {
    const r = parseIngestBatch(batch({ version: 2 }));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toContain("version");
  });

  it("顶层未知字段整批拒绝（不静默忽略）", () => {
    const r = parseIngestBatch(batch({ extra: 1 }));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toContain("extra");
  });

  it("未知 IANA 时区整批拒绝", () => {
    const r = parseIngestBatch(batch({ timezone: "Mars/Olympus" }));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toContain("timezone");
  });

  it("items 为空整批拒绝", () => {
    expect(parseIngestBatch(batch({ items: [] })).ok).toBe(false);
  });

  it("含 course 但缺 timetable 整批拒绝", () => {
    const r = parseIngestBatch(batch({ items: [courseItem] }));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toContain("timetable");
  });

  it("semesterStart 非周一整批拒绝", () => {
    const r = parseIngestBatch(
      batch({ timetable: { ...timetable, semesterStart: "2026-09-08" }, items: [courseItem] })
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toContain("周一");
  });

  it("无 course 时 timetable 可缺省", () => {
    const r = parseIngestBatch(
      batch({ items: [{ kind: "deadline", title: "作业3", dueAt: "2026-10-20T23:59:00+08:00" }] })
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plan.timetable).toBeUndefined();
  });
});

describe("parseIngestBatch · 条目级拒绝", () => {
  it("缺字段归 shape，其余条目照常返回", () => {
    const bad = { kind: "course", name: "缺节次", day: 3, startSection: 1 };
    const r = parseIngestBatch(batch({ timetable, items: [courseItem, bad, eventItem] }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.items).toHaveLength(2);
    expect(r.rejected).toEqual([expect.objectContaining({ index: 1, kind: "course", reason: "shape" })]);
  });

  it("未知字段归 unknown-field", () => {
    const r = parseIngestBatch(batch({ items: [{ ...eventItem, room: "101" }] }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.rejected[0].reason).toBe("unknown-field");
  });

  it("时间格式不合法归 date", () => {
    const r = parseIngestBatch(batch({ items: [{ ...eventItem, startTime: "9:00" }] }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.rejected[0].reason).toBe("date");
  });

  it("endSection < startSection 归 range", () => {
    const r = parseIngestBatch(batch({ timetable, items: [{ ...courseItem, startSection: 5, endSection: 2 }] }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.rejected[0]).toMatchObject({ kind: "course", reason: "range" });
  });

  it("不存在的日期归 date", () => {
    const r = parseIngestBatch(batch({ items: [{ ...eventItem, date: "2026-02-31" }] }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.rejected[0].reason).toBe("date");
  });

  /* F9-07：年份也要回验——`new Date(26, 9, 26)` 是 1926 年（JS 对 0–99 的
     年份按 19xx 解释），旧口径只回验月/日，两位年份段的串会被静默接受。 */
  it("年份被 JS 构造器挪走（0026 段）也归 date", () => {
    for (const date of ["0026-09-26", "0000-01-01", "0099-12-31"]) {
      const r = parseIngestBatch(batch({ items: [{ ...eventItem, date }] }));
      expect(r.ok, date).toBe(true);
      if (!r.ok) continue;
      expect(r.rejected[0], date).toMatchObject({ reason: "date" });
    }
  });

  it("kind 非白名单值整条拒绝", () => {
    const r = parseIngestBatch(batch({ items: [{ kind: "note", text: "x" }, eventItem] }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.rejected[0]).toMatchObject({ index: 0, kind: "note" });
    expect(r.items).toHaveLength(1);
  });
});

describe("parseIngestBatch · task 条目（外部待办镜像）", () => {
  const taskItem = {
    kind: "task",
    title: "买牛奶",
    externalId: "2995107839",
    dueAt: "2026-10-16",
    priority: 3,
    completed: false,
    removed: false,
    tombstone: false,
    tags: ["日常"]
  };

  it("合法 task 条目原样进入 items（timetable 可缺省）", () => {
    const r = parseIngestBatch(batch({ items: [taskItem] }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.items).toEqual([taskItem]);
    expect(r.rejected).toEqual([]);
    expect(r.plan.timetable).toBeUndefined();
  });

  it("缺省字段补齐：dueAt 空、priority 0、completed/removed/tombstone false、tags 空", () => {
    const r = parseIngestBatch(batch({ items: [{ kind: "task", title: "极简", externalId: "x" }] }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.items[0]).toEqual({
      kind: "task",
      title: "极简",
      externalId: "x",
      dueAt: "",
      priority: 0,
      completed: false,
      removed: false,
      tombstone: false,
      tags: []
    });
  });

  it("removed 移除标记合法（携带最后已知标题）", () => {
    const r = parseIngestBatch(
      batch({ items: [{ kind: "task", title: "已删除的任务", externalId: "x", removed: true }] })
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.items[0]).toMatchObject({ kind: "task", removed: true, title: "已删除的任务" });
  });

  it("缺 externalId 归 shape（稳定键是镜像的硬契约）", () => {
    const r = parseIngestBatch(batch({ items: [{ kind: "task", title: "无稳定键" }] }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.rejected[0]).toMatchObject({ kind: "task", reason: "shape" });
    expect(r.items).toHaveLength(0);
  });

  it("priority 越界（4）整条拒绝", () => {
    const r = parseIngestBatch(batch({ items: [{ ...taskItem, priority: 4 }] }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.rejected[0].reason).toBe("shape");
    expect(r.items).toHaveLength(0);
  });
});

describe("parseIngestBatch · 归一化", () => {
  it("周次去重升序，缺省字段补齐", () => {
    const r = parseIngestBatch(batch({ timetable, items: [{ ...courseItem, weeks: [8, 4, 4, 5] }] }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const c = r.items[0];
    expect(c.kind).toBe("course");
    if (c.kind !== "course") return;
    expect(c.weeks).toEqual([4, 5, 8]);
    expect(c.teacher).toBe("");
  });

  it("course 缺 weeks 时归一化为空数组（= 每周生效）", () => {
    const noWeeks: Record<string, unknown> = { ...courseItem };
    delete noWeeks.weeks;
    delete noWeeks.weeksLabel;
    const r = parseIngestBatch(batch({ timetable, items: [noWeeks] }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const c = r.items[0];
    if (c.kind !== "course") throw new Error("expected course");
    expect(c.weeks).toEqual([]);
    expect(c.weeksLabel).toBe("");
  });

  it("event 缺 endTime 时归一化为空串（= 默认时长）", () => {
    const noEnd: Record<string, unknown> = { ...eventItem };
    delete noEnd.endTime;
    const r = parseIngestBatch(batch({ items: [noEnd] }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const e = r.items[0];
    if (e.kind !== "event") throw new Error("expected event");
    expect(e.endTime).toBe("");
    expect(e.repeat).toBe("none");
  });
});

describe("辅助函数", () => {
  it("normalizeWeeks 去重升序", () => {
    expect(normalizeWeeks([5, 1, 5, 3])).toEqual([1, 3, 5]);
    expect(normalizeWeeks([])).toEqual([]);
  });

  it("isValidTimeZone 认 IANA 名、拒自造名", () => {
    expect(isValidTimeZone("Asia/Shanghai")).toBe(true);
    expect(isValidTimeZone("UTC")).toBe(true);
    expect(isValidTimeZone("Mars/Olympus")).toBe(false);
    expect(isValidTimeZone("")).toBe(false);
  });
});

/* R10-P3：三处文档声明「schedule-ingest.test.ts 用 ingest-schema.json 做一致性
   校验」，但此前该门禁并不存在（测试从不读 schema）——zod 与 JSON Schema 的
   字段级漂移无任何测试能发现，外部 Agent 只会拉到过期 schema 然后整批 400。
   本用例真正读取同一份文件，对字段级上界/枚举/必填逐项比对。 */
describe("ingest-schema.json 与 zod 契约一致性", () => {
  type Bounds = { const?: string | number; maximum?: number; maxLength?: number };
  type Branch = { title: string; required: string[]; properties: Record<string, Bounds> };
  /* vitest 以项目根为 cwd；jsdom 环境的 import.meta.url 不是 file 协议，
     用 cwd 相对路径读取（Rust 侧 include_str! 编译期嵌入的是同一份文件）。 */
  const schema = JSON.parse(readFileSync(path.resolve(process.cwd(), "docs/specs/ingest-schema.json"), "utf8")) as {
    required: string[];
    additionalProperties: boolean;
    properties: {
      version: { const: number };
      source: { maxLength: number };
      batchId: { maxLength: number };
      timezone: { maxLength: number };
      timetable: { required: string[]; properties: { totalWeeks: { maximum: number } } };
      items: { items: { oneOf: Branch[] } };
    };
  };
  const branches = schema.properties.items.items.oneOf;
  const at = (k: string): Branch => {
    const b = branches.find((x) => x.properties.kind?.const === k);
    if (!b) throw new Error(`schema 缺少 kind=${k} 分支`);
    return b;
  };

  it("版本、顶层必填与 additionalProperties 与批次契约同口径", () => {
    expect(schema.properties.version.const).toBe(INGEST_VERSION);
    expect(schema.required).toEqual(["version", "source", "batchId", "timezone", "items"]);
    expect(schema.additionalProperties).toBe(false);
  });

  it("条目 kind 枚举与 zod 判别联合一一对应", () => {
    expect(branches.map((b) => b.properties.kind?.const)).toEqual(["course", "event", "deadline", "task"]);
  });

  it("关键上界与 zod 契约同步（改一处必须改两处）", () => {
    expect(schema.properties.source.maxLength).toBe(100);
    expect(schema.properties.batchId.maxLength).toBe(200);
    expect(schema.properties.timezone.maxLength).toBe(64);
    expect(schema.properties.timetable.required).toEqual(["semesterStart", "totalWeeks"]);
    expect(schema.properties.timetable.properties.totalWeeks.maximum).toBe(60);
    expect(at("course").properties.day?.maximum).toBe(7);
    expect(at("course").properties.startSection?.maximum).toBe(30);
    expect(at("course").properties.endSection?.maximum).toBe(30);
    for (const k of ["course", "event", "deadline", "task"]) {
      expect(at(k).properties.title?.maxLength ?? at(k).properties.name?.maxLength).toBe(300);
    }
    expect(at("task").properties.priority?.maximum).toBe(3);
    expect(at("task").properties.externalId?.maxLength).toBe(200);
  });
});
