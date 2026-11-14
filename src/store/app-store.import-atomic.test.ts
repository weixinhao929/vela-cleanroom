/**
 * P1-07 回归：JSON 备份导入必须是**一个**事务，且「已提交」之后的辅助写
 * 失败不得把结果改成失败。
 *
 * 事故成因：`importData` 在 SQLite 分支串行调用三条命令
 * （`replaceCoreDataKeepSessions` → `mergeSessions` → `mergeInterruptions`），
 * 每条各自提交。第 2/3 步抛错时第 1 步已经落库，函数返回 false——用户以为
 * 「导入没发生」，重启后却是「任务已换、历史没补」的半恢复态；而内存若跟着
 * 回滚，下一次整表写回还会把任务也带回旧值。
 *
 * 现在：一条命令 + 单事务；reject ⇒ 库没动 ⇒ 保持旧内存 + 返回 false。
 * 反向约束同样重要：命令成功后的重读 / 快照写失败只能上报，不能返回 false。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  importMock: vi.fn(async (_state: unknown) => undefined),
  listSessionsMock: vi.fn(async (_limit?: number) => [] as unknown[]),
  listInterruptionsMock: vi.fn(async (_limit?: number) => [] as unknown[]),
  keepSessionsMock: vi.fn(async () => undefined),
  mergeSessionsMock: vi.fn(async () => undefined),
  mergeInterruptionsMock: vi.fn(async () => undefined)
}));

/* R2-7：`sqliteRepo` 不再经 barrel 再导出——桩挂在专属模块上，
   barrel 只替换 resolvePersistenceAdapter（writer 复用同一份桩）。 */
vi.mock("../lib/persistence/sqlite", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/persistence/sqlite")>();
  return {
    ...actual,
    sqliteRepo: {
      ...actual.sqliteRepo,
      importCoreDataMergeHistory: (state: unknown) => h.importMock(state),
      listSessions: (limit?: number) => h.listSessionsMock(limit),
      listInterruptions: (limit?: number) => h.listInterruptionsMock(limit),
      // 这三条是**旧**实现的三步路径，修复后不得再被调用。
      replaceCoreDataKeepSessions: () => h.keepSessionsMock(),
      mergeSessions: () => h.mergeSessionsMock(),
      mergeInterruptions: () => h.mergeInterruptionsMock()
    }
  };
});

vi.mock("../lib/persistence", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/persistence")>();
  const { sqliteRepo } = await import("../lib/persistence/sqlite");
  return {
    ...actual,
    resolvePersistenceAdapter: () => ({ kind: "sqlite", load: async () => null, writer: sqliteRepo })
  };
});

const { useAppStore } = await import("./app-store");
const { createInitialState, DEFAULT_CONFIG } = await import("../domain/pomodoro");

/** 一份能过 zod 契约的最小备份（pomodoro 是必填字段）。 */
function backupJson(over: Record<string, unknown> = {}) {
  return JSON.stringify({
    tasks: [
      {
        id: "t-backup",
        title: "备份任务",
        completed: false,
        createdAt: "2026-08-01T00:00:00.000Z",
        dueAt: "",
        priority: 0,
        tags: [],
        sortOrder: 0
      }
    ],
    deadlines: [],
    pomodoro: createInitialState(DEFAULT_CONFIG),
    sessions: [
      {
        id: "s-backup",
        type: "focus",
        mode: "focus",
        startedAt: "2026-07-01T01:00:00.000Z",
        endedAt: "2026-07-01T01:25:00.000Z",
        plannedSeconds: 1500,
        completed: true
      }
    ],
    interruptions: [
      {
        startedAt: "2026-07-01T01:05:00.000Z",
        endedAt: "2026-07-01T01:06:00.000Z",
        reason: "外卖",
        mode: "focus",
        elapsedSeconds: 60
      }
    ],
    ...over
  });
}

const OLD_TASK = {
  id: "t-old",
  title: "导入前的任务",
  completed: false,
  createdAt: "2026-01-01T00:00:00.000Z",
  dueAt: "",
  priority: 0,
  tags: [],
  sortOrder: 0
};

describe("P1-07 importData · 单事务 + 辅助写分级", () => {
  beforeEach(() => {
    localStorage.clear();
    for (const fn of Object.values(h)) fn.mockClear();
    h.importMock.mockResolvedValue(undefined);
    h.listSessionsMock.mockResolvedValue([]);
    h.listInterruptionsMock.mockResolvedValue([]);
    useAppStore.setState({
      tasks: [OLD_TASK],
      deadlines: [],
      sessions: [],
      interruptions: [],
      pomodoro: createInitialState(useAppStore.getState().pomodoroConfig)
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("只调用一次 import_core_data_merge_history，不再走三条旧命令", async () => {
    expect(await useAppStore.getState().importData(backupJson())).toBe(true);
    expect(h.importMock).toHaveBeenCalledTimes(1);
    expect(h.keepSessionsMock).not.toHaveBeenCalled();
    expect(h.mergeSessionsMock).not.toHaveBeenCalled();
    expect(h.mergeInterruptionsMock).not.toHaveBeenCalled();

    // 载荷：tasks/deadlines 来自备份，历史一并交给同一个事务。
    const payload = h.importMock.mock.calls[0][0] as {
      tasks: { id: string }[];
      sessions: { id: string }[];
      interruptions: { reason: string; id: string }[];
    };
    expect(payload.tasks[0].id).toBe("t-backup");
    expect(payload.sessions[0].id).toBe("s-backup");
    expect(payload.interruptions[0].reason).toBe("外卖");
    // id 由端口层（sqliteRepo）逐条现生成，store 只交领域对象——
    // 生成口径见 lib/persistence/sqlite.test.ts 的 importCoreDataMergeHistory 用例。
  });

  it("命令失败 → 返回 false，内存保持导入前的值（库已整体回滚）", async () => {
    h.importMock.mockRejectedValueOnce(new Error("SQLITE_BUSY"));
    expect(await useAppStore.getState().importData(backupJson())).toBe(false);
    expect(useAppStore.getState().tasks.map((t) => t.id)).toEqual(["t-old"]);
    // 失败后不得继续重读/提交内存。
    expect(h.listSessionsMock).not.toHaveBeenCalled();
  });

  it("命令成功但重读历史失败 → 仍返回 true（库已新，不能报失败）", async () => {
    h.listSessionsMock.mockRejectedValueOnce(new Error("db busy"));
    expect(await useAppStore.getState().importData(backupJson())).toBe(true);
    const s = useAppStore.getState();
    expect(s.tasks.map((t) => t.id)).toEqual(["t-backup"]);
    expect(s.sessions).toEqual([]); // 保持原内存，不回滚任务
  });

  it("历史读数以库为权威：内存取重读结果而不是自己再合并一遍", async () => {
    h.listSessionsMock.mockResolvedValueOnce([
      {
        id: "s-from-db",
        type: "focus",
        mode: "focus",
        startedAt: "2026-07-01T01:00:00.000Z",
        endedAt: "2026-07-01T01:25:00.000Z",
        plannedSeconds: 1500,
        completed: true
      }
    ]);
    h.listInterruptionsMock.mockResolvedValueOnce([
      {
        startedAt: "2026-07-01T01:05:00.000Z",
        endedAt: "2026-07-01T01:06:00.000Z",
        reason: "外卖",
        mode: "focus",
        elapsedSeconds: 60
      }
    ]);
    expect(await useAppStore.getState().importData(backupJson())).toBe(true);
    const s = useAppStore.getState();
    expect(s.sessions.map((x) => x.id)).toEqual(["s-from-db"]);
    expect(s.interruptions.map((x) => x.reason)).toEqual(["外卖"]);
  });

  it("番茄钟快照写失败 → 返回 true（辅助写不得改写导入结果）", async () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota exceeded");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await useAppStore.getState().importData(backupJson())).toBe(true);
    expect(useAppStore.getState().tasks.map((t) => t.id)).toEqual(["t-backup"]);
    setItem.mockRestore();
    warn.mockRestore();
  });
});
