import { describe, it, expect } from "vitest";
import {
  buildBackupDocument,
  validateBackup,
  parseAndValidateBackup,
  describeBackup,
  BACKUP_SCHEMA_VERSION
} from "./backup-validate";

/** 一个结构完整的当前版本（v3）备份。 */
const validV3 = {
  schemaVersion: 3,
  tasks: [{ id: "t1", title: "写周报" }],
  deadlines: [{ id: "d1", title: "答辩" }],
  sessions: [{ id: "s1", mode: "focus" }],
  settings: [{ key: "app:settings:v1", value: "{}" }]
};

describe("validateBackup 结构校验", () => {
  it("接受完整的当前版本备份", () => {
    const r = validateBackup(validV3);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.payload.schemaVersion).toBe(BACKUP_SCHEMA_VERSION);
    expect(r.payload.tasks).toHaveLength(1);
    expect(r.warnings).toHaveLength(0);
  });

  it("拒绝非对象顶层结构", () => {
    for (const bad of [null, 42, "text", [], undefined]) {
      const r = validateBackup(bad);
      expect(r.ok).toBe(false);
    }
  });

  it("拒绝缺少 tasks 的文件（基本可断定不是本应用备份）", () => {
    const r = validateBackup({ schemaVersion: 3, deadlines: [] });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toContain("tasks");
  });

  it("拒绝版本高于当前应用的文件", () => {
    const r = validateBackup({ ...validV3, schemaVersion: 99 });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toContain("v99");
    expect(r.reason).toContain("更新应用");
  });

  it("拒绝无效的版本号", () => {
    for (const v of ["2", 0, -1, 2.5, {}]) {
      const r = validateBackup({ ...validV3, schemaVersion: v });
      expect(r.ok).toBe(false);
    }
  });

  it("拒绝字段类型错误（tasks 是数组但 sessions 不是）", () => {
    const r = validateBackup({ ...validV3, sessions: "oops" });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toContain("sessions");
  });

  it("拒绝记录数组里混入非对象（文件被截断/损坏）", () => {
    const r = validateBackup({ ...validV3, tasks: [{ id: "t1" }, "broken"] });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toContain("损坏");
  });

  it("拒绝全空备份（恢复它等于清空数据）", () => {
    const r = validateBackup({ schemaVersion: 3, tasks: [], deadlines: [], sessions: [], settings: [] });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toContain("清空");
  });
});

describe("版本迁移链", () => {
  it("无 schemaVersion 的旧文件按 v1 迁移并补齐缺失字段", () => {
    // v1 只导出 tasks 与 deadlines。
    const r = validateBackup({ tasks: [{ id: "t1" }], deadlines: [{ id: "d1" }] });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.payload.schemaVersion).toBe(BACKUP_SCHEMA_VERSION);
    // sessions 缺失必须保持缺失：补成 [] 会让 Rust 侧先 DELETE 再插 0 条，
    // 恢复一份合法 v1 备份就清空全部专注历史。
    expect(r.payload.sessions).toBeUndefined();
    expect("sessions" in r.payload).toBe(false);
    // v3 的 taskExternalRefs 同理：缺失保持缺失（= 保留库中现有映射）。
    expect(r.payload.taskExternalRefs).toBeUndefined();
    expect(r.payload.settings).toEqual([]);
    expect(r.warnings[0]).toContain("v1");
    expect(describeBackup(r.payload)).toContain("专注记录 保留现有");
  });

  it("显式携带 sessions: [] 才是清空语义", () => {
    const r = validateBackup({ tasks: [{ id: "t1" }], sessions: [] });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.payload.sessions).toEqual([]);
    expect(describeBackup(r.payload)).toContain("专注记录 0");
  });

  it("迁移不改动已有数据", () => {
    const r = validateBackup({ tasks: [{ id: "keep-me", title: "原样保留" }] });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.payload.tasks[0]).toEqual({ id: "keep-me", title: "原样保留" });
  });

  it("显式 v1 与省略字段等价", () => {
    const a = validateBackup({ schemaVersion: 1, tasks: [{ id: "t" }] });
    const b = validateBackup({ tasks: [{ id: "t" }] });
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(a.payload).toEqual(b.payload);
  });
});

describe("parseAndValidateBackup", () => {
  it("解析合法 JSON 文本", () => {
    const r = parseAndValidateBackup(JSON.stringify(validV3));
    expect(r.ok).toBe(true);
  });

  it("把 JSON 语法错误转成可读原因", () => {
    const r = parseAndValidateBackup('{"tasks": [ truncated');
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toContain("有效的 JSON");
  });

  it("空文本被拒绝而不是抛异常", () => {
    expect(parseAndValidateBackup("").ok).toBe(false);
  });
});

describe("describeBackup", () => {
  it("给出各域记录数摘要", () => {
    const r = validateBackup(validV3);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const text = describeBackup(r.payload);
    expect(text).toContain("任务 1");
    expect(text).toContain("DDL 1");
    expect(text).toContain("专注记录 1");
    expect(text).toContain("设置项 1");
  });
});

describe("interruptions 可选扩展（v2）", () => {
  it("携带中断记录的备份：负载透传且摘要包含数量", () => {
    const r = validateBackup({
      ...validV3,
      interruptions: [{ id: "i1", reason: "phone", mode: "focus" }]
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.payload.interruptions).toHaveLength(1);
    expect(describeBackup(r.payload)).toContain("中断记录 1");
  });

  it("旧备份无该字段：负载不带 interruptions（恢复时保留现有记录）", () => {
    const r = validateBackup(validV3);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.payload.interruptions).toBeUndefined();
    expect(describeBackup(r.payload)).not.toContain("中断");
  });

  it("字段不是数组或记录损坏：整体拒绝", () => {
    expect(validateBackup({ ...validV3, interruptions: "oops" }).ok).toBe(false);
    expect(validateBackup({ ...validV3, interruptions: [{ id: "i1" }, "broken"] }).ok).toBe(false);
  });
});

describe("deadlines 缺失语义（F9-03：恢复会清空 DDL）", () => {
  it("v2 备份缺 deadlines 且 tasks 非空：整体拒绝（此前被当成 [] 放行）", () => {
    const r = validateBackup({ schemaVersion: 2, tasks: [{ id: "t1" }], settings: [] });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toContain("deadlines");
  });

  it("deadlines 为 null 等同于缺键：拒绝", () => {
    const r = validateBackup({ schemaVersion: 2, tasks: [{ id: "t1" }], deadlines: null });
    expect(r.ok).toBe(false);
  });

  it("v2 备份缺 deadlines 但 tasks 为空：放行并告警（不清空既有数据）", () => {
    const r = validateBackup({ schemaVersion: 2, tasks: [], settings: [{ key: "app:settings:v1", value: "{}" }] });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.payload.deadlines).toEqual([]);
    expect(r.warnings.join("；")).toContain("deadlines");
  });

  it("v1（无 schemaVersion）缺 deadlines 仍兼容迁移，但会把清空风险写进告警", () => {
    const r = validateBackup({ tasks: [{ id: "t1" }] });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.payload.deadlines).toEqual([]);
    expect(r.warnings.some((w) => w.includes("deadlines"))).toBe(true);
    // 迁移提示仍排在最前（确认框按顺序拼接）。
    expect(r.warnings[0]).toContain("v1");
  });

  it("显式 deadlines: [] 保留原语义（用户确认过的清空），不额外告警", () => {
    const r = validateBackup({ schemaVersion: 3, tasks: [{ id: "t1" }], deadlines: [] });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.payload.deadlines).toEqual([]);
    expect(r.warnings).toHaveLength(0);
  });
});

describe("taskExternalRefs 可选扩展（v3）", () => {
  it("v2 备份迁移到 v3：无结构变化，缺失字段保持缺失", () => {
    const v2 = {
      schemaVersion: 2,
      tasks: [{ id: "t1" }],
      deadlines: [{ id: "d1" }],
      sessions: [{ id: "s1" }],
      settings: []
    };
    const r = validateBackup(v2);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.payload.schemaVersion).toBe(3);
    // taskExternalRefs 缺失不得补 []：Rust 侧 Some([]) 会按载荷收口映射，
    // 缺失 = None = 保留库中现有映射。
    expect(r.payload.taskExternalRefs).toBeUndefined();
    expect("taskExternalRefs" in r.payload).toBe(false);
    expect(r.warnings.join("；")).toContain("v2");
    // 已有数据原样透传。
    expect(r.payload.tasks).toEqual(v2.tasks);
    expect(r.payload.sessions).toEqual(v2.sessions);
  });

  it("携带映射的备份：负载透传且摘要包含数量", () => {
    const r = validateBackup({
      ...validV3,
      taskExternalRefs: [
        { localId: "t1", source: "todoist", externalId: "ext-1", createdAt: "2026-01-01T00:00:00.000Z" }
      ]
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.payload.taskExternalRefs).toHaveLength(1);
    expect(describeBackup(r.payload)).toContain("云端映射 1");
  });

  it("旧备份无该字段：负载不带 taskExternalRefs（恢复时保留现有映射）", () => {
    const r = validateBackup(validV3);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.payload.taskExternalRefs).toBeUndefined();
    expect(describeBackup(r.payload)).not.toContain("云端映射");
  });

  it("字段不是数组或记录损坏：整体拒绝", () => {
    expect(validateBackup({ ...validV3, taskExternalRefs: "oops" }).ok).toBe(false);
    expect(validateBackup({ ...validV3, taskExternalRefs: [{ localId: "t1" }, "broken"] }).ok).toBe(false);
  });
});

/* B8：三条路径（导出 / JSON 导入 / 恢复）共用一份形状。
   导出侧构造 = buildBackupDocument，导入与恢复侧解析 = parseAndValidateBackup；
   旧「裸 store 快照」导出（无 schemaVersion）的兼容只允许出现在解析器内部。 */
describe("规范化备份文档（B8：导出与导入同一形状）", () => {
  /** 前端导出时的一帧运行态（tasks/deadlines/sessions/interruptions + 番茄钟）。 */
  const source = () => ({
    tasks: [{ id: "t1", title: "写周报" }],
    deadlines: [{ id: "d1", title: "答辩" }],
    sessions: [{ id: "s1", mode: "focus" }],
    interruptions: [{ startedAt: "a", endedAt: "b", reason: "phone", mode: "focus", elapsedSeconds: 60 }],
    pomodoro: { isRunning: true, mode: "focus", remainingSeconds: 1500 }
  });

  it("构造产物恒带 schemaVersion，且能经同一解析入口读回（round-trip）", () => {
    const doc = buildBackupDocument(source());
    expect(doc.schemaVersion).toBe(BACKUP_SCHEMA_VERSION);
    expect(doc).not.toHaveProperty("pomodoroConfig");

    const r = parseAndValidateBackup(JSON.stringify(doc));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const s = source();
    expect(r.payload.schemaVersion).toBe(BACKUP_SCHEMA_VERSION);
    expect(r.payload.tasks).toEqual(s.tasks);
    expect(r.payload.deadlines).toEqual(s.deadlines);
    expect(r.payload.sessions).toEqual(s.sessions);
    expect(r.payload.interruptions).toEqual(s.interruptions);
    // 新格式不再触发迁移链：确认框不该出现「已从 v1 迁移到 v2」。
    expect(r.warnings).toHaveLength(0);
    // 番茄钟运行态不在 BackupPayload 里（Rust 线协议没有该键），单独带出。
    expect(r.pomodoro).toEqual(s.pomodoro);
  });

  it("源里缺可选数组时不补 []（缺失 = 恢复时保留库中现有记录）", () => {
    const doc = buildBackupDocument({ tasks: [{ id: "t1" }], deadlines: [], pomodoro: { isRunning: false } });
    expect("sessions" in doc).toBe(false);
    expect("interruptions" in doc).toBe(false);
    expect("taskExternalRefs" in doc).toBe(false);

    const r = parseAndValidateBackup(JSON.stringify(doc));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect("sessions" in r.payload).toBe(false);
    expect("interruptions" in r.payload).toBe(false);
    // 前端导出拿不到设置键值（在 SQLite 里）：写 []，恢复时 UPSERT 0 行。
    expect(r.payload.settings).toEqual([]);
    expect(describeBackup(r.payload)).toContain("设置项 0");
  });

  it("旧导出（无 schemaVersion 的裸 store 快照）仍能解析，并带出番茄钟运行态", () => {
    // 旧实现：JSON.stringify(useAppStore.getState())——多出 pomodoroConfig /
    // 计数器等顶层键，且没有 schemaVersion。
    const legacy = {
      tasks: [{ id: "t1" }],
      deadlines: [{ id: "d1" }],
      sessions: [],
      interruptions: [],
      pomodoro: { isRunning: true, mode: "focus", remainingSeconds: 1500 },
      pomodoroConfig: { focusMinutes: 25 },
      pomodoroCompletedSeq: 3,
      pomodoroCompletedKey: "focus:x:2026-08-12"
    };
    const r = parseAndValidateBackup(JSON.stringify(legacy));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.payload.schemaVersion).toBe(BACKUP_SCHEMA_VERSION);
    expect(r.payload.tasks).toEqual(legacy.tasks);
    expect(r.payload.settings).toEqual([]);
    // 兼容只取番茄钟运行态，其余历史顶层键一律忽略。
    expect(r.pomodoro).toEqual(legacy.pomodoro);
    // v1 历史文件的迁移提示语义不变。
    expect(r.warnings[0]).toContain("v1");
  });

  it("缺字段 / 坏字段经同一入口仍给出原有提示", () => {
    const missingTasks = parseAndValidateBackup(JSON.stringify({ schemaVersion: 3, deadlines: [] }));
    expect(missingTasks.ok).toBe(false);
    if (missingTasks.ok) return;
    expect(missingTasks.reason).toContain("tasks");
    expect(missingTasks.problem).toBe("structure");

    const badSessions = parseAndValidateBackup(JSON.stringify({ ...buildBackupDocument(source()), sessions: "oops" }));
    expect(badSessions.ok).toBe(false);
    if (badSessions.ok) return;
    expect(badSessions.reason).toContain("sessions");

    const brokenRecord = parseAndValidateBackup(
      JSON.stringify({ ...buildBackupDocument(source()), tasks: [{ id: "t1" }, "broken"] })
    );
    expect(brokenRecord.ok).toBe(false);
    if (brokenRecord.ok) return;
    expect(brokenRecord.reason).toContain("损坏");

    // 语法损坏单独归类（调用方据此选原有提示，不必匹配字符串）。
    const brokenJson = parseAndValidateBackup("{not json");
    expect(brokenJson.ok).toBe(false);
    if (brokenJson.ok) return;
    expect(brokenJson.problem).toBe("json");
  });

  it("空文档：恢复路径拒绝（清空风险），核心数据导入按策略放行", () => {
    const empty = JSON.stringify({ schemaVersion: 3, tasks: [], deadlines: [], sessions: [], settings: [] });
    const strict = parseAndValidateBackup(empty);
    expect(strict.ok).toBe(false);
    if (strict.ok) return;
    expect(strict.reason).toContain("清空");

    const lenient = parseAndValidateBackup(empty, { allowEmptyRecords: true });
    expect(lenient.ok).toBe(true);
  });
});
