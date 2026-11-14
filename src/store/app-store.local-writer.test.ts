import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "./app-store";
import { localStorageAdapter } from "../lib/persistence";
import { LEGACY_LOG_KEY, LEGACY_STATE_KEY } from "../lib/storage-keys";
import type { Task } from "../domain/schemas";

/**
 * 浏览器模式（jsdom + localStorage）的真实写路径回归。
 *
 * 2026-11-05 收口：端口的 `writer` 改成必选能力，store 里不再有「有没有
 * writer」的分支。本文件不 mock 持久化层，验的就是「jsdom 下 store 的动作
 * 确实经 localStorage 适配器的 writer 落地」，以及收口**没有**改变两个可观察
 * 事实：
 *  1. 动作返回后立刻能在 store 里读到新状态（同步提交）；
 *  2. 落盘时机仍是 400ms 尾随防抖（行级写不触发同步 localStorage 写入）。
 */

function task(id: string, over: Partial<Task> = {}): Task {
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

const storedTasks = (): Task[] => {
  const raw = localStorage.getItem(LEGACY_STATE_KEY);
  return raw ? (JSON.parse(raw).tasks as Task[]) : [];
};

describe("浏览器模式写路径经端口 writer", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    useAppStore.setState({ tasks: [], deadlines: [], sessions: [], interruptions: [] });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("适配器提供 writer（必选能力），store 的 addTask 经它落地", () => {
    expect(localStorageAdapter.writer).toBeDefined();
    const addTask = vi.spyOn(localStorageAdapter.writer, "addTask");

    useAppStore.getState().addTask("写周报");

    expect(addTask).toHaveBeenCalledTimes(1);
    // 同步可观察：动作返回后立刻能读到新行（收口前浏览器模式的行为）。
    const rows = useAppStore.getState().tasks;
    expect(rows.map((t) => t.title)).toEqual(["写周报"]);
  });

  it("toggleTask / updateTask / deleteTask 都经 writer 且同步可见", async () => {
    const toggle = vi.spyOn(localStorageAdapter.writer, "toggleTask");
    const update = vi.spyOn(localStorageAdapter.writer, "updateTask");
    const del = vi.spyOn(localStorageAdapter.writer, "deleteTask");
    useAppStore.setState({ tasks: [task("a"), task("b")] });

    useAppStore.getState().toggleTask("a");
    expect(toggle).toHaveBeenCalledWith("a");
    expect(useAppStore.getState().tasks[0].completed).toBe(true);

    useAppStore.getState().updateTask("a", { title: "改名" });
    expect(update).toHaveBeenCalledWith("a", { title: "改名" });
    expect(useAppStore.getState().tasks[0].title).toBe("改名");

    useAppStore.getState().deleteTask("b");
    expect(del).toHaveBeenCalledWith("b");
    await vi.waitFor(() => expect(useAppStore.getState().tasks.map((t) => t.id)).toEqual(["a"]));
  });

  it("落盘时机不变：动作返回时尚未写 localStorage，400ms 防抖后才整包落盘", async () => {
    vi.useFakeTimers();
    useAppStore.getState().addTask("买牛奶");

    // 行级写只排一次防抖落盘，不自己写：此刻存储里还没有快照。
    expect(localStorage.getItem(LEGACY_STATE_KEY)).toBeNull();

    await vi.advanceTimersByTimeAsync(400);
    expect(storedTasks().map((t) => t.title)).toEqual(["买牛奶"]);
  });

  it("会话经 writer 落到独立日志键（会话/中断不在 AppStateSchema 里）", async () => {
    vi.useFakeTimers();
    const record = {
      id: "s1",
      type: "focus" as const,
      mode: "focus" as const,
      startedAt: "2026-11-05T09:00:00.000Z",
      endedAt: "2026-11-05T09:25:00.000Z",
      plannedSeconds: 1500,
      completed: true
    };
    useAppStore.setState((s) => ({ sessions: [...s.sessions, record] }));

    // 与 recordCompletedSession 同款：内存先落，再经行级写落盘。
    await localStorageAdapter.writer.addSession(record);
    await vi.advanceTimersByTimeAsync(400);

    const raw = localStorage.getItem(LEGACY_LOG_KEY);
    expect(raw).not.toBeNull();
    expect((JSON.parse(raw!).sessions as { id: string }[]).map((s) => s.id)).toEqual(["s1"]);
  });

  it("upsertTask（镜像落盘）走 writer 的立即落盘语义：成功即已写进 localStorage", async () => {
    await useAppStore.getState().upsertTask(task("todoist:a", { title: "镜像来的" }));

    expect(storedTasks().map((t) => [t.id, t.title])).toEqual([["todoist:a", "镜像来的"]]);
    expect(useAppStore.getState().tasks.map((t) => t.id)).toEqual(["todoist:a"]);
  });

  /* 降级模式的「整包落盘」是三处写入（主状态键 + 日志键 + 备份），此前导入
     只走「主状态键 + 备份」，导入进来的会话/中断只留在内存里——重启按日志键
     回读即回档。这里守住整包出口把日志一起写。 */
  it("导入的会话/中断必须同时落到日志键（否则重启回档）", async () => {
    const backup = JSON.stringify({
      tasks: [],
      deadlines: [],
      pomodoro: useAppStore.getState().pomodoro,
      sessions: [
        {
          id: "s-import",
          type: "focus",
          mode: "focus",
          startedAt: "2026-11-05T09:00:00.000Z",
          endedAt: "2026-11-05T09:25:00.000Z",
          plannedSeconds: 1500,
          completed: true
        }
      ],
      interruptions: [
        {
          startedAt: "2026-11-05T09:10:00.000Z",
          endedAt: "2026-11-05T09:11:00.000Z",
          reason: "电话",
          mode: "focus",
          elapsedSeconds: 60
        }
      ]
    });
    expect(await useAppStore.getState().importData(backup)).toBe(true);

    /* 只等一个 0ms 宏任务（微任务全冲干净），不进 400ms 防抖窗口：日志键必须
       已经由导入这一笔**立即**落盘写入，而不是靠随后的防抖补上。 */
    await new Promise((resolve) => setTimeout(resolve, 0));
    const raw = localStorage.getItem(LEGACY_LOG_KEY);
    expect(raw).not.toBeNull();
    const log = JSON.parse(raw!) as {
      sessions: { id: string }[];
      interruptions: { reason: string }[];
    };
    expect(log.sessions.map((s) => s.id)).toEqual(["s-import"]);
    expect(log.interruptions.map((i) => i.reason)).toEqual(["电话"]);
  });

  /* TaskOverview 的拖拽落位是「先勾选、再改 dueAt、再重排」三连发（同一事件里
     同步连调）。快照后端若把行级写推迟到微任务再读内存，第二步会拿着勾选前的
     旧行覆写回去——勾选凭空回退。这里守住「后续动作看到前一笔的结果」。 */
  it("同一轮事件里的连续写按调用顺序互相可见（勾选不被随后的改期覆写）", async () => {
    useAppStore.setState({ tasks: [task("a")] });

    useAppStore.getState().toggleTask("a");
    useAppStore.getState().updateTask("a", { dueAt: "2026-11-06T00:00:00.000Z" });
    await vi.waitFor(() => expect(useAppStore.getState().tasks[0].dueAt).toBe("2026-11-06T00:00:00.000Z"));

    expect(useAppStore.getState().tasks[0].completed).toBe(true);
  });
});
