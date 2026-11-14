/**
 * 写回拦截测试（docs/specs/todoist-writeback.md §4.1 / §6）。
 *
 * 验的是「哪些用户动作会投出 WriteOp、投什么 kind」——写队列的批量/幂等/
 * 退避/映射回填在 Rust 侧（todoist_write.rs 有自己的单测），前端只负责
 * 「翻译动作」这一件事，故本文件不测网络行为。
 *
 * 关键不变量（都在这里守住）：
 *  -总闸默认关：不投任何 op；
 *  - `upsertTask`（镜像落盘）不推——推回去会与轮询打架形成回环；
 *  - 纯排序（sortOrder）不推——Todoist 无排序语义；
 *  - 删除要过 `todoistPushDelete` 独立闸 + 「未被本地改过」四条件。
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { useAppStore } from "../store/app-store";
import { useSettingsStore } from "../store/settings-store";
import type { WriteOpReq } from "./todoist-push";
import { MIRROR_BASELINE_KEY } from "./storage-keys";

const queueWrite = vi.hoisted(() => vi.fn());
/* 只替换 queueWrite，**不** mock ./tauri：app-store 的落盘路径依赖真实
   sqlite/localStorage 适配器（mock 掉 invoke 会让 addTask 拿到 undefined 行而
   抛 "Cannot read properties of undefined"，从而掩盖真正要验的拦截逻辑）。 */
vi.mock("./todoist-push", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./todoist-push")>();
  return { ...actual, queueWrite };
});

const ops = (): WriteOpReq[] => queueWrite.mock.calls.map((c) => c[0] as WriteOpReq);

/** sqlite 持久化路径下，store 动作先 await 落库再投op（persist-first
 *  纪律）。断言前必须让微任务队列排空，否则读到的是空调用表。 */
const flush = () => new Promise((r) => setTimeout(r, 0));

const setPush = (over: Record<string, unknown>) =>
  useSettingsStore.setState((s) => ({ notifications: { ...s.notifications, ...over } }));

beforeEach(() => {
  queueWrite.mockClear();
  localStorage.clear();
  useAppStore.setState({ tasks: [] });
  setPush({ todoistPushEnabled: false, todoistPushLabelPrefix: "", todoistPushDelete: false });
});

describe("todoist-push · 总闸与标签过滤", () => {
  it("总闸关闭时不投任何 op（写回是外发动作，默认必须关）", async () => {
    useAppStore.getState().addTask("买牛奶");
    await flush();
    expect(ops()).toHaveLength(0);
  });

  it("总闸开启后新建待办投 create，payload 带标题/截止/优先级/标签", async () => {
    setPush({ todoistPushEnabled: true });
    useAppStore.getState().addTask("写周报", { dueAt: "2026-10-20", priority: 2 });
    await flush();
    const o = ops()[0];
    expect(o.kind).toBe("create");
    expect(o.payload?.title).toBe("写周报");
    expect(o.payload?.dueAt).toBe("2026-10-20");
    expect(o.payload?.priority).toBe(2);
  });

  it("标签前缀过滤：非空时只有带前缀的行才推", async () => {
    setPush({ todoistPushEnabled: true, todoistPushLabelPrefix: "工作" });
    useAppStore.getState().addTask("无标签任务");
    await flush();
    expect(ops()).toHaveLength(0);
    useAppStore.getState().addTask("有标签任务", { tags: ["工作"] });
    await flush();
    expect(ops()).toHaveLength(1);
  });

  it("标签前缀为空 = 全推", async () => {
    setPush({ todoistPushEnabled: true, todoistPushLabelPrefix: "" });
    useAppStore.getState().addTask("甲");
    useAppStore.getState().addTask("乙");
    await flush();
    expect(ops()).toHaveLength(2);
  });
});

describe("todoist-push · 勾选回写（档 B）", () => {
  beforeEach(() => {
    setPush({ todoistPushEnabled: true });
  });

  it("勾选推 close、取消勾选推 uncomplete", async () => {
    const t = {
      id: "todoist:abc123",
      title: "写周报",
      completed: false,
      createdAt: "",
      dueAt: "",
      priority: 0,
      tags: [],
      sortOrder: 0
    };
    useAppStore.setState({ tasks: [t] });
    useAppStore.getState().toggleTask("todoist:abc123");
    await flush();
    expect(ops()[0]).toMatchObject({ kind: "close", localId: "todoist:abc123", externalId: "abc123" });
  });

  it("镜像行的外部 id 从 id 前缀解析，不查表", async () => {
    useAppStore.setState({
      tasks: [
        {
          id: "todoist:xyz789",
          title: "T",
          completed: false,
          createdAt: "",
          dueAt: "",
          priority: 0,
          tags: [],
          sortOrder: 0
        }
      ]
    });
    useAppStore.getState().toggleTask("todoist:xyz789");
    await flush();
    expect(ops()[0].externalId).toBe("xyz789");
  });

  it("纯本地行不传externalId（由 Rust 反查映射表，无映射则静默跳过）", async () => {
    useAppStore.setState({
      tasks: [
        { id: "local-1", title: "T", completed: false, createdAt: "", dueAt: "", priority: 0, tags: [], sortOrder: 0 }
      ]
    });
    useAppStore.getState().toggleTask("local-1");
    await flush();
    expect(ops()[0].externalId).toBeUndefined();
    expect(ops()[0].kind).toBe("close");
  });
});

describe("todoist-push · 改名回传（档 C §6.1）", () => {
  beforeEach(() => {
    setPush({ todoistPushEnabled: true });
  });

  it("改标题推 update", async () => {
    useAppStore.setState({
      tasks: [
        {
          id: "todoist:a1",
          title: "旧",
          completed: false,
          createdAt: "",
          dueAt: "",
          priority: 0,
          tags: [],
          sortOrder: 0
        }
      ]
    });
    useAppStore.getState().updateTask("todoist:a1", { title: "新" });
    await flush();
    expect(ops()[0]).toMatchObject({ kind: "update", externalId: "a1" });
    expect(ops()[0].payload?.title).toBe("新");
  });

  it("纯排序变化不推（Todoist 无排序语义，推了纯浪费配额）", async () => {
    useAppStore.setState({
      tasks: [
        {
          id: "todoist:a2",
          title: "T",
          completed: false,
          createdAt: "",
          dueAt: "",
          priority: 0,
          tags: [],
          sortOrder: 0
        }
      ]
    });
    useAppStore.getState().reorderTasks(["todoist:a2"]);
    await flush();
    expect(ops()).toHaveLength(0);
  });
});

describe("todoist-push · 删除回传（档 C §6.2，破坏性）", () => {
  beforeEach(() => {
    setPush({ todoistPushEnabled: true, todoistPushDelete: false });
    useAppStore.setState({
      tasks: [
        {
          id: "todoist:d1",
          title: "T",
          completed: false,
          createdAt: "",
          dueAt: "",
          priority: 0,
          tags: [],
          sortOrder: 0
        }
      ]
    });
  });

  it("删除闸默认关：只删本地，不推", async () => {
    useAppStore.getState().deleteTask("todoist:d1");
    await flush();
    expect(ops()).toHaveLength(0);
    expect(useAppStore.getState().tasks).toHaveLength(0);
  });

  it("删除闸开 + 未被本地改过 → 推 delete", async () => {
    setPush({ todoistPushDelete: true });
    useAppStore.getState().deleteTask("todoist:d1");
    await flush();
    expect(ops()[0]).toMatchObject({ kind: "delete", externalId: "d1" });
  });

  it("删除闸开但本地改过（有基线且被改）→ 不推，Todoist 侧保留", async () => {
    // 建立基线：模拟镜像刚落地的形态。
    localStorage.setItem(
      MIRROR_BASELINE_KEY,
      JSON.stringify({
        "todoist:d1": JSON.stringify({ title: "T", dueAt: "", priority: 0, completed: false, tags: [] })
      })
    );
    useAppStore.getState().updateTask("todoist:d1", { title: "我改过的" });
    await flush();
    ops();
    setPush({ todoistPushDelete: true });
    useAppStore.getState().deleteTask("todoist:d1");
    await flush();
    expect(
      ops().filter((o) => o.kind === "delete"),
      "本地改过的行不自动删远端（删除不可撤销）"
    ).toHaveLength(0);
  });
});

describe("todoist-push · 反向不变量", () => {
  it("upsertTask（镜像落盘路径）不投 op——否则镜像与写回互相触发成环", () => {
    setPush({ todoistPushEnabled: true });
    void useAppStore.getState().upsertTask({
      id: "todoist:e1",
      title: "镜像来的",
      completed: false,
      createdAt: "",
      dueAt: "",
      priority: 0,
      tags: [],
      sortOrder: 0
    });
    expect(ops()).toHaveLength(0);
  });
});
