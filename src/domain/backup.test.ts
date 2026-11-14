import { describe, expect, it } from "vitest";
import { jsonBackupService } from "./backup";
import { ValidationError } from "./errors";
import { BACKUP_SCHEMA_VERSION } from "./backup-validate";
import type { AppState } from "./schemas";

const sample: AppState = {
  tasks: [
    {
      id: "t1",
      title: "完成报告",
      completed: false,
      createdAt: "2026-08-13T00:00:00.000Z",
      dueAt: "",
      priority: 0,
      tags: [],
      sortOrder: 0
    }
  ],
  deadlines: [
    {
      id: "d1",
      title: "项目节点",
      dueAt: "2026-08-20T00:00:00.000Z",
      notified: false,
      completed: false,
      notifiedTiers: [],
      repeat: "none"
    }
  ],
  pomodoro: {
    mode: "focus",
    timerMode: "countdown",
    focusTimerMode: "countdown",
    remainingSeconds: 1500,
    isRunning: false,
    completedFocusSessions: 2,
    currentTaskId: null,
    currentEventLabel: null,
    awaitingActivity: false
  }
};

describe("jsonBackupService", () => {
  it("round-trips export then import without loss", async () => {
    const raw = jsonBackupService.exportJson(sample);
    await expect(jsonBackupService.importJson(raw)).resolves.toEqual(sample);
  });

  it("throws ValidationError on malformed JSON", async () => {
    await expect(jsonBackupService.importJson("{not json")).rejects.toThrowError(ValidationError);
  });

  it("throws ValidationError on schema mismatch", async () => {
    await expect(jsonBackupService.importJson(JSON.stringify({ tasks: "nope" }))).rejects.toThrowError(ValidationError);
  });

  it("import rejects out-of-domain data", async () => {
    const bad = JSON.parse(JSON.stringify(sample));
    bad.tasks[0].title = "";
    await expect(jsonBackupService.importJson(JSON.stringify(bad))).rejects.toThrowError(ValidationError);
  });

  it("E-1: imports a +00:00 offset timestamp without failing", async () => {
    const withOffset = JSON.parse(JSON.stringify(sample));
    withOffset.tasks[0].createdAt = "2026-08-13T00:00:00.123456789+00:00";
    const imported = await jsonBackupService.importJson(JSON.stringify(withOffset));
    expect(imported.tasks[0].createdAt).toBe("2026-08-13T00:00:00.123456789+00:00");
  });
});

/* B8：导出的产物必须是规范化备份文档（schemaVersion + 规范化数组），
   且经同一个解析入口读回；旧导出（无 schemaVersion 的裸 store 快照）仍可导入。 */
describe("jsonBackupService · 规范化文档（B8）", () => {
  it("导出产物带 schemaVersion，且不再混入裸 store 快照的运行时字段", () => {
    const withRuntime = { ...sample, pomodoroConfig: { focusMinutes: 25 }, pomodoroCompletedSeq: 7 } as AppState & {
      pomodoroConfig?: unknown;
      pomodoroCompletedSeq?: number;
    };
    const doc = JSON.parse(jsonBackupService.exportJson(withRuntime)) as Record<string, unknown>;
    expect(doc.schemaVersion).toBe(BACKUP_SCHEMA_VERSION);
    expect(doc.settings).toEqual([]);
    expect(doc).not.toHaveProperty("pomodoroConfig");
    expect(doc).not.toHaveProperty("pomodoroCompletedSeq");
    // 导出的内容范围不变：任务 / DDL / 番茄钟运行态照样在文件里。
    expect(doc.tasks).toEqual(sample.tasks);
    expect(doc.deadlines).toEqual(sample.deadlines);
    expect(doc.pomodoro).toEqual(sample.pomodoro);
  });

  it("导出 → 导入往返（新格式）无字段丢失", async () => {
    const doc = jsonBackupService.exportJson({ ...sample, sessions: [], interruptions: [] });
    const imported = await jsonBackupService.importJson(doc);
    expect(imported.tasks).toEqual(sample.tasks);
    expect(imported.deadlines).toEqual(sample.deadlines);
    expect(imported.pomodoro).toEqual(sample.pomodoro);
    expect(imported.sessions).toEqual([]);
    expect(imported.interruptions).toEqual([]);
  });

  it("旧导出（无 schemaVersion 的裸 store 快照）仍能导入", async () => {
    const legacy = JSON.stringify({
      ...sample,
      sessions: [],
      interruptions: [],
      pomodoroConfig: { focusMinutes: 25 },
      pomodoroCompletedSeq: 3
    });
    const imported = await jsonBackupService.importJson(legacy);
    expect(imported.tasks).toEqual(sample.tasks);
    expect(imported.pomodoro).toEqual(sample.pomodoro);
  });

  it("文档不带番茄钟运行态时也能导入（pomodoro 缺省）", async () => {
    const doc = JSON.stringify({
      schemaVersion: BACKUP_SCHEMA_VERSION,
      tasks: sample.tasks,
      deadlines: sample.deadlines,
      settings: [],
      sessions: []
    });
    const imported = await jsonBackupService.importJson(doc);
    expect(imported.pomodoro).toBeUndefined();
  });

  it("带设置 / 云端映射的完整备份不从 JSON 导入入口放行（口径边界：请走恢复）", async () => {
    const full = JSON.stringify({
      schemaVersion: BACKUP_SCHEMA_VERSION,
      tasks: sample.tasks,
      deadlines: sample.deadlines,
      settings: [{ key: "app:settings:v1", value: "{}" }]
    });
    await expect(jsonBackupService.importJson(full)).rejects.toThrowError(ValidationError);
  });

  it("结构损坏与字段不匹配给出既有两类提示（不再新增文案）", async () => {
    await expect(jsonBackupService.importJson(JSON.stringify({ deadlines: [] }))).rejects.toThrowError(
      /数据结构不匹配/
    );
    await expect(jsonBackupService.importJson("{oops")).rejects.toThrowError(/有效的 JSON/);
  });
});
