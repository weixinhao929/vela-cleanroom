import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PomodoroInterruption, PomodoroSessionRecord } from "../../domain/pomodoro";
import type { Deadline, Task } from "../../domain/schemas";
import { bindSnapshotWriterHost, localStorageAdapter, type SnapshotRowsDelta, type SnapshotWriterHost } from "./index";

/**
 * 快照型 writer（localStorage 适配器的行级写）契约测试。
 *
 * 验三件事，且都是「与 SQLite writer 同口径」的硬要求：
 *  - 行级写把结果**同步**应用到内存（浏览器模式的可观察行为依赖它）；
 *  - 落盘**时机**不变：只向既有防抖写入器排一次请求，不自己写 localStorage；
 *  - 返回值形状与幂等：找不到行返回 null、删除不存在的行是 no-op、重复写入
 *    不产生重复行。
 */

type Rows = {
  tasks: Task[];
  deadlines: Deadline[];
  sessions: PomodoroSessionRecord[];
  interruptions: PomodoroInterruption[];
};

function makeTask(id: string, over: Partial<Task> = {}): Task {
  return {
    id,
    title: `任务 ${id}`,
    completed: false,
    createdAt: "2026-11-05T00:00:00.000Z",
    dueAt: "",
    priority: 0,
    tags: [],
    sortOrder: 0,
    ...over
  };
}

function makeDeadline(id: string, over: Partial<Deadline> = {}): Deadline {
  return {
    id,
    title: `截止 ${id}`,
    dueAt: "2026-11-10T00:00:00.000Z",
    notified: false,
    completed: false,
    notifiedTiers: [],
    repeat: "none",
    ...over
  };
}

function makeSession(id: string): PomodoroSessionRecord {
  return {
    id,
    type: "focus",
    mode: "focus",
    startedAt: "2026-11-05T09:00:00.000Z",
    endedAt: "2026-11-05T09:25:00.000Z",
    plannedSeconds: 1500,
    completed: true
  };
}

function makeInterruption(reason = "电话"): PomodoroInterruption {
  return {
    startedAt: "2026-11-05T09:10:00.000Z",
    endedAt: "2026-11-05T09:11:00.000Z",
    reason,
    mode: "focus",
    elapsedSeconds: 60
  };
}

/** 与 store 的 applySnapshotRows 同口径的内存主机（按 id 覆写 / 去重追加）。 */
function makeHost(initial: Partial<Rows> = {}) {
  const rows: Rows = { tasks: [], deadlines: [], sessions: [], interruptions: [], ...initial };
  let flushes = 0;
  let flushNowCalls = 0;
  let flushNowResult = true;

  const host: SnapshotWriterHost = {
    readRows: () => ({ tasks: rows.tasks, deadlines: rows.deadlines }),
    applyRows: (delta: SnapshotRowsDelta) => {
      if (delta.removedTaskIds?.length) {
        const gone = new Set(delta.removedTaskIds);
        rows.tasks = rows.tasks.filter((t) => !gone.has(t.id));
      }
      if (delta.tasks?.length) {
        const byId = new Map(rows.tasks.map((t) => [t.id, t]));
        for (const row of delta.tasks) byId.set(row.id, row);
        rows.tasks = [...byId.values()];
      }
      if (delta.removedDeadlineIds?.length) {
        const gone = new Set(delta.removedDeadlineIds);
        rows.deadlines = rows.deadlines.filter((d) => !gone.has(d.id));
      }
      if (delta.deadlines?.length) {
        const byId = new Map(rows.deadlines.map((d) => [d.id, d]));
        for (const row of delta.deadlines) byId.set(row.id, row);
        rows.deadlines = [...byId.values()];
      }
      if (delta.session && !rows.sessions.some((s) => s.id === delta.session?.id)) {
        rows.sessions = [...rows.sessions, delta.session];
      }
      if (
        delta.interruption &&
        !rows.interruptions.some(
          (i) =>
            i.startedAt === delta.interruption?.startedAt &&
            i.endedAt === delta.interruption?.endedAt &&
            i.reason === delta.interruption?.reason
        )
      ) {
        rows.interruptions = [...rows.interruptions, delta.interruption];
      }
    },
    requestFlush: () => {
      flushes += 1;
    },
    flushNow: async () => {
      flushNowCalls += 1;
      return flushNowResult;
    }
  };

  return {
    host,
    rows,
    flushes: () => flushes,
    flushNowCalls: () => flushNowCalls,
    setFlushNowResult: (ok: boolean) => {
      flushNowResult = ok;
    }
  };
}

const writer = localStorageAdapter.writer;

beforeEach(() => {
  // 行级写不自己写 localStorage；每个用例都清空以证明这一点。
  localStorage.clear();
});

afterEach(() => {
  bindSnapshotWriterHost(null);
});

describe("快照 writer · 未注册内存主机时明确失败", () => {
  it("任何行级写都 reject（而不是静默只留内存）", async () => {
    bindSnapshotWriterHost(null);
    await expect(writer.addTask("写周报")).rejects.toThrow(/snapshot writer host is not bound/);
  });
});

describe("快照 writer · 任务", () => {
  it("addTask：读改写内存并排一次防抖落盘（不直接写 localStorage）", async () => {
    const h = makeHost({ tasks: [makeTask("t1", { sortOrder: 3 })] });
    bindSnapshotWriterHost(h.host);

    const created = await writer.addTask("写周报", { dueAt: "2026-11-06T00:00:00.000Z", priority: 2, tags: ["工作"] });

    expect(created.title).toBe("写周报");
    expect(created.dueAt).toBe("2026-11-06T00:00:00.000Z");
    expect(created.priority).toBe(2);
    expect(created.tags).toEqual(["工作"]);
    expect(created.completed).toBe(false);
    // 新行排到手动排序末尾（与 Rust TaskRepo::add 同语义）。
    expect(created.sortOrder).toBe(4);
    expect(h.rows.tasks.map((t) => t.id)).toEqual(["t1", created.id]);
    expect(h.flushes()).toBe(1);
    // 落盘时机不变：行级写不触发任何同步 localStorage 写入。
    expect(localStorage.length).toBe(0);
  });

  it("upsertTask：整行覆写（幂等），并且**立即**整包落盘如实回报结果", async () => {
    const h = makeHost({ tasks: [makeTask("todoist:a", { title: "旧" })] });
    bindSnapshotWriterHost(h.host);

    const row = makeTask("todoist:a", { title: "新", completed: true });
    await writer.upsertTask(row);
    await writer.upsertTask(row);

    expect(h.rows.tasks).toHaveLength(1);
    expect(h.rows.tasks[0].title).toBe("新");
    expect(h.rows.tasks[0].completed).toBe(true);
    // Q-7：调用方按真实落盘结果计数，所以这里必须走立即落盘而非防抖。
    expect(h.flushNowCalls()).toBe(2);
  });

  it("upsertTask：落盘失败时 reject（调用方据此计 skipped、不推基线）", async () => {
    const h = makeHost();
    h.setFlushNowResult(false);
    bindSnapshotWriterHost(h.host);

    await expect(writer.upsertTask(makeTask("todoist:b"))).rejects.toThrow(/落盘失败/);
  });

  it("toggleTask：返回翻转后的整行；不存在的 id 返回 null", async () => {
    const h = makeHost({ tasks: [makeTask("t1")] });
    bindSnapshotWriterHost(h.host);

    const toggled = await writer.toggleTask("t1");
    expect(toggled?.completed).toBe(true);
    expect(h.rows.tasks[0].completed).toBe(true);

    const again = await writer.toggleTask("t1");
    expect(again?.completed).toBe(false);
    expect(h.rows.tasks[0].completed).toBe(false);

    expect(await writer.toggleTask("不存在")).toBeNull();
  });

  it("deleteTask / deleteTasks：按 id 删除；删除不存在的 id 是 no-op", async () => {
    const h = makeHost({ tasks: [makeTask("a"), makeTask("b"), makeTask("c")] });
    bindSnapshotWriterHost(h.host);

    await writer.deleteTask("a");
    expect(h.rows.tasks.map((t) => t.id)).toEqual(["b", "c"]);

    await writer.deleteTasks(["b", "c"]);
    expect(h.rows.tasks).toEqual([]);

    await writer.deleteTask("从来没有过");
    expect(h.rows.tasks).toEqual([]);

    // 空批次不排落盘（与 sqliteRepo.deleteTasks 的 early return 同口径）。
    const before = h.flushes();
    await writer.deleteTasks([]);
    expect(h.flushes()).toBe(before);
  });

  it("reorderTasks：只覆写 sortOrder，不动其它字段（等幂）", async () => {
    const h = makeHost({ tasks: [makeTask("a", { sortOrder: 0 }), makeTask("b", { sortOrder: 1, title: "保留" })] });
    bindSnapshotWriterHost(h.host);

    await writer.reorderTasks([
      { id: "a", sortOrder: 1 },
      { id: "b", sortOrder: 0 },
      { id: "不存在", sortOrder: 9 }
    ]);

    expect(h.rows.tasks.map((t) => [t.id, t.sortOrder])).toEqual([
      ["a", 1],
      ["b", 0]
    ]);
    expect(h.rows.tasks[1].title).toBe("保留");
    expect(h.flushes()).toBe(1);
  });

  it("updateTask：只合并传入字段；不存在的 id 返回 null", async () => {
    const h = makeHost({ tasks: [makeTask("t1", { title: "旧", priority: 1, tags: ["x"] })] });
    bindSnapshotWriterHost(h.host);

    const updated = await writer.updateTask("t1", { title: "新", sortOrder: 7 });
    expect(updated).toMatchObject({ id: "t1", title: "新", priority: 1, tags: ["x"], sortOrder: 7 });
    expect(h.rows.tasks[0]).toMatchObject({ title: "新", priority: 1, sortOrder: 7 });

    expect(await writer.updateTask("不存在", { title: "空" })).toBeNull();
  });
});

describe("快照 writer · 截止", () => {
  it("addDeadline：追加带默认档位的新行", async () => {
    const h = makeHost({ deadlines: [makeDeadline("d1")] });
    bindSnapshotWriterHost(h.host);

    const created = await writer.addDeadline("交物业费", "2026-11-07T00:00:00.000Z", "monthly");
    expect(created).toMatchObject({
      title: "交物业费",
      dueAt: "2026-11-07T00:00:00.000Z",
      notified: false,
      completed: false,
      notifiedTiers: [],
      repeat: "monthly"
    });
    expect(h.rows.deadlines.map((d) => d.id)).toEqual(["d1", created.id]);
    expect(h.flushes()).toBe(1);
  });

  it("toggleDeadline / deleteDeadline：翻转完成态、按 id 删除", async () => {
    const h = makeHost({ deadlines: [makeDeadline("d1")] });
    bindSnapshotWriterHost(h.host);

    expect((await writer.toggleDeadline("d1"))?.completed).toBe(true);
    expect(h.rows.deadlines[0].completed).toBe(true);
    expect(await writer.toggleDeadline("不存在")).toBeNull();

    await writer.deleteDeadline("d1");
    expect(h.rows.deadlines).toEqual([]);
    // 幂等：再删一次不报错。
    await writer.deleteDeadline("d1");
    expect(h.rows.deadlines).toEqual([]);
  });

  it("markDeadlineNotified / setDeadlineNotifiedTiers：置位与覆写档位", async () => {
    const h = makeHost({ deadlines: [makeDeadline("d1")] });
    bindSnapshotWriterHost(h.host);

    await writer.markDeadlineNotified("d1");
    expect(h.rows.deadlines[0].notified).toBe(true);

    await writer.setDeadlineNotifiedTiers("d1", ["60", "10"]);
    expect(h.rows.deadlines[0].notifiedTiers).toEqual(["60", "10"]);
    expect(h.rows.deadlines[0].notified).toBe(true);

    // 不存在的 id 是 no-op（与 SQLite 侧命令的空影响一致）。
    await writer.markDeadlineNotified("不存在");
    await writer.setDeadlineNotifiedTiers("不存在", ["1"]);
    expect(h.rows.deadlines).toHaveLength(1);
  });

  it("updateDeadline：改 dueAt 时清空已发档位（resetTiers 同 SQLite 口径）", async () => {
    const h = makeHost({ deadlines: [makeDeadline("d1", { notified: true, notifiedTiers: ["60"] })] });
    bindSnapshotWriterHost(h.host);

    const next = await writer.updateDeadline("d1", { dueAt: "2026-12-01T00:00:00.000Z" }, true);
    expect(next).toMatchObject({ dueAt: "2026-12-01T00:00:00.000Z", notified: false, notifiedTiers: [] });

    // resetTiers=false 的纯标题改名不动档位。
    await writer.setDeadlineNotifiedTiers("d1", ["30"]);
    const renamed = await writer.updateDeadline("d1", { title: "改个名" }, false);
    expect(renamed).toMatchObject({ title: "改个名", notifiedTiers: ["30"] });

    expect(await writer.updateDeadline("不存在", { title: "x" }, false)).toBeNull();
  });
});

describe("快照 writer · 会话与中断", () => {
  it("addSession：按 id 去重后追加（重放 / 水合补写不产生重复行）", async () => {
    const h = makeHost();
    bindSnapshotWriterHost(h.host);
    const record = makeSession("s1");

    await writer.addSession(record);
    await writer.addSession(record);

    expect(h.rows.sessions.map((s) => s.id)).toEqual(["s1"]);
    expect(h.flushes()).toBe(2); // 每次都排一次落盘（合并窗口内只落最后一次）
  });

  it("addInterruption：按「起止 + 原因」三元组去重", async () => {
    const h = makeHost();
    bindSnapshotWriterHost(h.host);

    await writer.addInterruption(makeInterruption("电话"));
    await writer.addInterruption(makeInterruption("电话"));
    await writer.addInterruption(makeInterruption("消息"));

    expect(h.rows.interruptions.map((i) => i.reason)).toEqual(["电话", "消息"]);
  });
});
