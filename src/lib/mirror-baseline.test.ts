import { beforeEach, describe, expect, it } from "vitest";
import { LEGACY_MIRROR_BASELINE_KEY, MIRROR_BASELINE_KEY } from "./storage-keys";
import {
  MIRROR_IDENTITY_FIELDS,
  isUntouchedMirrorRow,
  locallyTouched,
  readBaseline,
  sameEditableFields,
  sameFieldsAs,
  writeBaseline
} from "./mirror-baseline";
import { canonicalJson } from "./canonical-json";
import type { Task } from "../domain/schemas";

/** 一条最小的基线样本（键 = 任务 id，值 = 规范化后的行形态）。 */
const sample = { "todoist:a": JSON.stringify({ title: "买牛奶", completed: false }) };

const stored = (key: string): unknown => JSON.parse(localStorage.getItem(key) ?? "null");

describe("镜像基线的键与迁移", () => {
  beforeEach(() => localStorage.clear());

  it("写入落新键（在 focus-desk.* 命名空间内，前缀扫描/备份收集看得见）", () => {
    writeBaseline(sample);
    expect(MIRROR_BASELINE_KEY.startsWith("focus-desk.")).toBe(true);
    expect(stored(MIRROR_BASELINE_KEY)).toEqual(sample);
  });

  it("旧键读取回退 + 一次性迁移：读到值，旧键消失、新键就位", () => {
    localStorage.setItem(LEGACY_MIRROR_BASELINE_KEY, JSON.stringify(sample));
    expect(readBaseline()).toEqual(sample);
    expect(localStorage.getItem(LEGACY_MIRROR_BASELINE_KEY)).toBeNull();
    expect(stored(MIRROR_BASELINE_KEY)).toEqual(sample);
  });

  it("新键优先：两份并存时以新键为准，旧键不回灌", () => {
    localStorage.setItem(LEGACY_MIRROR_BASELINE_KEY, JSON.stringify({ "old:x": "1" }));
    localStorage.setItem(MIRROR_BASELINE_KEY, JSON.stringify(sample));
    expect(readBaseline()).toEqual(sample);
  });

  it("写盘顺手清旧键，不留双份", () => {
    localStorage.setItem(LEGACY_MIRROR_BASELINE_KEY, JSON.stringify({ "old:x": "1" }));
    writeBaseline(sample);
    expect(localStorage.getItem(LEGACY_MIRROR_BASELINE_KEY)).toBeNull();
  });

  it("损坏值按空基线降级（不抛，镜像退化为「无基线=未改动」）", () => {
    localStorage.setItem(MIRROR_BASELINE_KEY, "{not json");
    expect(readBaseline()).toEqual({});
    localStorage.clear();
    localStorage.setItem(LEGACY_MIRROR_BASELINE_KEY, "{not json");
    expect(readBaseline()).toEqual({});
  });
});

/* ---------------- 「这行用户动过吗」的字段策略 ----------------
   判定不再手列 title/dueAt/priority/completed/tags：身份/系统字段之外逐键比，
   新增的用户可编辑字段自动进入判定。字段策略与摄取落盘的「已一致」判定同源。 */

/** 本地行（schema 补全后的完整形态）。 */
const row = (over: Partial<Task> = {}): Task => ({
  id: "todoist:a",
  title: "买牛奶",
  completed: false,
  createdAt: "2026-10-15T00:00:00.000Z",
  dueAt: "",
  priority: 0,
  tags: ["Todoist"],
  sortOrder: 0,
  ...over
});

/** 镜像写入的基线形态：只带被镜像的字段（没有 id/createdAt/sortOrder）。 */
const desired = { title: "买牛奶", dueAt: "", priority: 0, completed: false, tags: ["Todoist"] };
/** 规范化落盘串（与 writeBaseline 写入基线条目时的口径一致）。 */
const base = (v: object): string => canonicalJson(v);

describe("locallyTouched · 用户动过判定", () => {
  beforeEach(() => localStorage.clear());

  it("身份/系统字段不算改动（id / createdAt / sortOrder）", () => {
    const b = base(desired);
    expect([...MIRROR_IDENTITY_FIELDS].sort()).toEqual(["createdAt", "id", "sortOrder"]);
    // 基线来自镜像写入（不带这四项），本地行带——不算改动。
    expect(locallyTouched(row(), b)).toBe(false);
    expect(locallyTouched(row({ id: "todoist:renamed", sortOrder: 42 }), b)).toBe(false);
    expect(locallyTouched(row({ createdAt: "2027-01-01T00:00:00.000Z" }), b)).toBe(false);
  });

  it("新增的用户可编辑字段被识别为用户改动（不再依赖手列字段清单）", () => {
    const b = base(desired);
    // 用户给行补了一条备注——schema 之外的字段也照样进入判定。
    const annotated = { ...row(), notes: "记得带伞" } as unknown as Task;
    expect(locallyTouched(annotated, b)).toBe(true);
    // 基线也带该字段且同值 → 未改动（不是「多一个键就算改动」）。
    expect(locallyTouched(annotated, base({ ...desired, notes: "记得带伞" }))).toBe(false);
    // 基线有、本地没有（旧版本行）→ 算改动（保守：不覆盖未知内容）。
    expect(locallyTouched(row(), base({ ...desired, notes: "记得带伞" }))).toBe(true);
  });

  it("旧基线缺字段：按 schema 缺省补齐后不误判（缺省口径与 TaskSchema 一致）", () => {
    const old = base({ title: "买牛奶" });
    // 本地行的 dueAt ""/priority 0/completed false/tags [] 都是 schema 缺省值 → 未改动。
    expect(locallyTouched(row({ tags: [] }), old)).toBe(false);
    // 缺省字段一旦有真实值，就是用户改动。
    expect(locallyTouched(row({ dueAt: "2026-10-16T12:00:00.000Z" }), old)).toBe(true);
    expect(locallyTouched(row({ priority: 2 }), old)).toBe(true);
    expect(locallyTouched(row({ completed: true }), old)).toBe(true);
    expect(locallyTouched(row({ title: "买面包" }), old)).toBe(true);
  });

  it("键序不影响判定；数组顺序仍是语义（标签序变了就是改动）", () => {
    const shuffled = JSON.stringify({ tags: ["Todoist"], completed: false, priority: 0, dueAt: "", title: "买牛奶" });
    expect(locallyTouched(row(), shuffled)).toBe(false);
    // 数组保序：同一组标签换个顺序 = 用户动过（标签序用户看得见）。
    const two = base({ ...desired, tags: ["Todoist", "工作"] });
    expect(locallyTouched(row({ tags: ["Todoist", "工作"] }), two)).toBe(false);
    expect(locallyTouched(row({ tags: ["工作", "Todoist"] }), two)).toBe(true);
    expect(locallyTouched(row({ tags: ["Todoist", "工作"] }), base(desired))).toBe(true);
  });

  it("无基线条目 / 损坏条目按「未改动」（先让镜像追上一轮）", () => {
    expect(locallyTouched(row(), undefined)).toBe(false);
    expect(locallyTouched(row(), "")).toBe(false);
    expect(locallyTouched(row(), "{not json")).toBe(false);
    expect(locallyTouched(row(), "[1,2]")).toBe(false);
  });
});

describe("sameEditableFields / sameFieldsAs · 字段策略单点", () => {
  it("基线口径取并集：本地独有字段算改动", () => {
    const annotated = { ...row(), notes: "用户备注" } as unknown as Task;
    expect(sameEditableFields(annotated, desired)).toBe(false);
    expect(sameEditableFields(row(), desired)).toBe(true);
  });

  it("写侧口径取目标态字段集：镜像不携带的本地字段不算「有变化」（不会每轮白写）", () => {
    const annotated = { ...row(), notes: "用户备注" } as unknown as Task;
    expect(sameFieldsAs(desired, annotated)).toBe(true);
    // 目标态自己携带的字段仍然比：变了就要写。
    expect(sameFieldsAs({ ...desired, title: "远端新标题" }, row())).toBe(false);
    expect(sameFieldsAs({ ...desired, tags: ["Todoist", "工作"] }, row())).toBe(false);
    expect(sameFieldsAs({ ...desired, completed: true }, row())).toBe(false);
  });
});

describe("isUntouchedMirrorRow（删除回传的第 3 条件）", () => {
  beforeEach(() => localStorage.clear());

  it("未改过 → 可回传；改过（含新增字段）→ 保留；无基线 → 视为未改过", () => {
    writeBaseline({ "todoist:a": base(desired) });
    expect(isUntouchedMirrorRow(row())).toBe(true);
    // 身份/排序字段的变化不影响回传判定。
    expect(isUntouchedMirrorRow(row({ sortOrder: 7 }))).toBe(true);
    expect(isUntouchedMirrorRow(row({ title: "我自己改的" }))).toBe(false);
    // 新增字段被识别为用户改动 → 不再回传删除（宁可远端多一条，不可误删）。
    expect(isUntouchedMirrorRow({ ...row(), notes: "别删" } as unknown as Task)).toBe(false);
    // 没有基线条目 = 未改过（刚镜像下来的行要能删干净）。
    expect(isUntouchedMirrorRow(row({ id: "todoist:other" }))).toBe(true);
  });
});
