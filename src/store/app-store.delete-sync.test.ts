import { describe, expect, it, beforeEach, vi } from "vitest";

/**
 * 删除路径的「远端投递时序」回归（第十一轮审查 P0-1）。
 *
 * 缺陷：removeTaskRow 原先把 maybeQueueDelete 写在 writeThrough **之前**，
 * sqlite 分支落库失败时界面报「保存失败」且行还在，Todoist 侧却已被删——
 * 不可撤销的跨端分叉，且用户完全无感。addTask / toggleTask / updateTask
 * 一直都是「落库成功后才投」，只有删除路径漏了。
 *
 * mock 的是 lib/todoist-push 的 queueWrite（唯一投队列入口）而非 ./tauri：
 * 后者是落盘路径的真实适配器，mock 掉会让 addTask 拿到 undefined 行。
 */

const queueWrite = vi.hoisted(() => vi.fn());
const deleteTask = vi.hoisted(() => vi.fn());

vi.mock("../lib/todoist-push", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/todoist-push")>()),
  queueWrite: (...args: unknown[]) => queueWrite(...args)
}));

/* R2-7：`sqliteRepo` 不再经 barrel 再导出，两个桩分开挂：
   - 专属模块：替换 deleteTask；
   - barrel：只替换 resolvePersistenceAdapter，writer 用上面那份桩。
     （工厂里动态 import 会拿到已 mock 的模块，顺序由 vitest 保证。） */
vi.mock("../lib/persistence/sqlite", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/persistence/sqlite")>();
  return { ...actual, sqliteRepo: { ...actual.sqliteRepo, deleteTask } };
});

vi.mock("../lib/persistence", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/persistence")>();
  const { sqliteRepo } = await import("../lib/persistence/sqlite");
  return {
    ...actual,
    // 让 writeThrough 走 sqlite 分支（persist-first）——否则测试只会覆盖降级路径。
    // 端口写能力经 writer 提供。
    resolvePersistenceAdapter: () => ({ kind: "sqlite", load: async () => null, writer: sqliteRepo })
  };
});

const { useAppStore } = await import("./app-store");
const { useSettingsStore } = await import("../store/settings-store");

/** 打开写回双闸（默认关）。删除回传还需该行是**未被本地改过的镜像行**。 */
function enablePushGates() {
  useSettingsStore.setState((s) => ({
    notifications: { ...s.notifications, todoistPushEnabled: true, todoistPushDelete: true }
  }));
}

/** 构造一条镜像行（id 带 todoist: 前缀）且无基线记录 = 「未被本地改过」。 */
const mirrorTask = () => ({
  id: "todoist:abc123",
  title: "远端来的任务",
  completed: false,
  createdAt: "2026-10-16T00:00:00.000Z",
  dueAt: "",
  priority: 0,
  tags: [],
  sortOrder: 0
});

describe("删除的远端投递时序（P0-1：投递必须晚于本地落库）", () => {
  beforeEach(() => {
    queueWrite.mockClear();
    deleteTask.mockReset();
    deleteTask.mockResolvedValue(undefined);
    localStorage.clear();
    enablePushGates();
    useAppStore.setState({
      tasks: [mirrorTask()],
      deadlines: [],
      sessions: [],
      interruptions: []
    });
  });

  it("sqlite 删除落库失败：不投递远端 delete，行仍留在界面", async () => {
    deleteTask.mockRejectedValue(new Error("database is locked"));
    useAppStore.getState().deleteTask("todoist:abc123");
    // deleteTask 是异步路径，等微任务链推进完再断言。
    await new Promise((r) => setTimeout(r, 0));

    expect(deleteTask).toHaveBeenCalledWith("todoist:abc123");
    // 核心断言：落库失败 ⇒ 绝不投远端（否则远端被删、本地还在）。
    expect(queueWrite).not.toHaveBeenCalled();
    expect(useAppStore.getState().tasks.some((t) => t.id === "todoist:abc123")).toBe(true);
  });

  it("sqlite 删除落库成功：投递恰好一次，且严格晚于落库", async () => {
    const order: string[] = [];
    deleteTask.mockImplementation(async () => {
      order.push("sqlite");
    });
    queueWrite.mockImplementation(() => {
      order.push("queueWrite");
    });

    useAppStore.getState().deleteTask("todoist:abc123");
    await new Promise((r) => setTimeout(r, 0));

    expect(order).toEqual(["sqlite", "queueWrite"]);
    expect(queueWrite).toHaveBeenCalledTimes(1);
    expect(queueWrite.mock.calls[0][0]).toMatchObject({ kind: "delete", localId: "todoist:abc123" });
    expect(useAppStore.getState().tasks.some((t) => t.id === "todoist:abc123")).toBe(false);
  });

  it("deleteMirrorRow（镜像对账删）：落库成功也不投远端", async () => {
    useAppStore.getState().deleteMirrorRow("todoist:abc123");
    await new Promise((r) => setTimeout(r, 0));

    expect(deleteTask).toHaveBeenCalledWith("todoist:abc123");
    // 镜像行的删除是远端权威的表现，绝不能回推回远端（会成环）。
    expect(queueWrite).not.toHaveBeenCalled();
  });

  it("删除不存在的 id：不投递远端", async () => {
    useAppStore.getState().deleteTask("不存在的id");
    await new Promise((r) => setTimeout(r, 0));

    expect(queueWrite).not.toHaveBeenCalled();
  });

  it("删除开关 todoistPushDelete 关闭时：落库成功也不投远端", async () => {
    useSettingsStore.setState((s) => ({
      notifications: { ...s.notifications, todoistPushDelete: false }
    }));
    useAppStore.getState().deleteTask("todoist:abc123");
    await new Promise((r) => setTimeout(r, 0));

    expect(deleteTask).toHaveBeenCalled();
    expect(queueWrite).not.toHaveBeenCalled();
  });
});
