/**
 * 待办镜像对账（docs/specs/todoist-mirror.md §4）的落盘层测试。
 *
 * 覆盖 writeTasks 的四条主路径（插入 / 无变化 / 覆写 / 删除）、确认门的
 * 剔除语义，以及两种覆盖策略的分叉。基线（local-wins）存 localStorage
 * `focus-desk.mirror.lastBaseline`（storage-keys 登记）——用例间必须清，否则相互污染。
 *
 * applyIngestItems 为 async（task 分支 await 真实落库结果后才计数）——
 * localStorage 模式下 upsertTask 同步提交内存后 resolve，计数断言仍是确定值。
 */
import { describe, it, expect, beforeEach, vi } from "vitest";

/* 只 mock 写回投递入口（todoist-push），不 mock ./tauri —— 后者是落盘路径的
   真实适配器，mock 掉会让 addTask 拿到 undefined 行（见 §删除对账用例）。 */
const queueWriteMock = vi.fn();
vi.mock("../../lib/todoist-push", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/todoist-push")>()),
  queueWrite: (op: unknown) => queueWriteMock(op)
}));

import { applyIngestItems } from "./ingest-writer";
import { useAppStore } from "../../store/app-store";
import { useSettingsStore } from "../../store/settings-store";
import type { IngestItem, TaskItem } from "../../domain/schedule-ingest";

const task = (over: Partial<TaskItem> & { externalId: string }): TaskItem => ({
  kind: "task",
  title: "买牛奶",
  dueAt: "",
  priority: 0,
  completed: false,
  removed: false,
  tombstone: false,
  tags: [],
  ...over
});

const row = (id: string, over: Partial<ReturnType<typeof useAppStore.getState>["tasks"][number]> = {}) => ({
  id,
  title: "买牛奶",
  completed: false,
  createdAt: "2026-10-15T00:00:00.000Z",
  dueAt: "",
  priority: 0,
  tags: ["Todoist"],
  sortOrder: 0,
  ...over
});

const ids = () => useAppStore.getState().tasks.map((t) => t.id);
const findRow = (id: string) => useAppStore.getState().tasks.find((t) => t.id === id);

const setPolicy = (p: "poll-wins" | "local-wins") =>
  useSettingsStore.setState((s) => ({ notifications: { ...s.notifications, todoistConflictPolicy: p } }));

beforeEach(() => {
  localStorage.clear();
  useAppStore.setState({ tasks: [] });
  setPolicy("poll-wins");
  queueWriteMock.mockClear();
  useSettingsStore.setState((s) => ({
    notifications: { ...s.notifications, ingestPushToTodoist: false, todoistPushEnabled: false }
  }));
});

describe("writeTasks · poll-wins（默认，轮询权威）", () => {
  it("新条目插入：id 派生为 todoist:<externalId>，恒附 Todoist 标签", async () => {
    const r = await applyIngestItems(
      [task({ externalId: "x1", title: "写周报", dueAt: "2026-10-16" })],
      undefined,
      new Set(),
      "todoist"
    );
    expect(r.written).toBe(1);
    expect(r.error).toBe("");
    expect(ids()).toEqual(["todoist:x1"]);
    const t = findRow("todoist:x1");
    expect(t?.title).toBe("写周报");
    expect(t?.dueAt).toBe("2026-10-16");
    expect(t?.tags).toEqual(["Todoist"]);
  });

  it("无变化不写（幂等重投不产生 written）", async () => {
    useAppStore.setState({ tasks: [row("todoist:x1")] });
    const r = await applyIngestItems([task({ externalId: "x1" })], undefined, new Set(), "todoist");
    expect(r.written).toBe(0);
    expect(r.skipped).toBe(0);
  });

  it("条目变更覆写本地（含完成态——外部源是权威）", async () => {
    useAppStore.setState({ tasks: [row("todoist:x1")] });
    const r = await applyIngestItems(
      [task({ externalId: "x1", title: "买牛奶和面包", priority: 3, completed: true })],
      undefined,
      new Set(),
      "todoist"
    );
    expect(r.written).toBe(1);
    const t = findRow("todoist:x1");
    expect(t?.title).toBe("买牛奶和面包");
    expect(t?.priority).toBe(3);
    expect(t?.completed).toBe(true);
  });

  it("removed 标记删除本地行；本地本来没有则静默跳过", async () => {
    useAppStore.setState({ tasks: [row("todoist:x1"), row("todoist:x2"), row("local-1", { tags: [] })] });
    const r = await applyIngestItems(
      [task({ externalId: "x1", removed: true }), task({ externalId: "x9", removed: true })],
      undefined,
      new Set(),
      "todoist"
    );
    expect(r.written).toBe(1);
    expect(ids()).toEqual(["todoist:x2", "local-1"]);
  });

  it("无 todoist: 前缀的本地任务绝不触碰", async () => {
    useAppStore.setState({ tasks: [row("local-1", { title: "本地待办", tags: [] })] });
    await applyIngestItems([task({ externalId: "x1" })], undefined, new Set(), "todoist");
    expect(findRow("local-1")?.title).toBe("本地待办");
  });

  it("确认门剔除的条目不写不删（剔除 ≠ 该删）", async () => {
    useAppStore.setState({ tasks: [row("todoist:x1"), row("todoist:x2")] });
    // 第 0 条（x1 的 removed）被用户取消勾选 → 跳过；x2 的新条目照常写入。
    const r = await applyIngestItems(
      [task({ externalId: "x1", removed: true }), task({ externalId: "x2", title: "新标题" })],
      undefined,
      new Set([0]),
      "todoist"
    );
    expect(ids()).toEqual(["todoist:x1", "todoist:x2"]);
    expect(findRow("todoist:x2")?.title).toBe("新标题");
    expect(r.written).toBe(1);
  });

  /* P1 回归：镜像删除对账**绝不投 Todoist 写回队列**。
     曾走通用 deleteTask → maybeQueueDelete，在写回总闸+删除闸都开、标签
     前缀为空（=全推）、且无基线（poll-wins 下基线表恒空 ⇒ 判「未被本地改过」）
     的默认组合下四条件全过 → 对用户真实 Todoist 任务发出 delete op。
     这条断言钉住「删除对账不回传」这条语义：远端删除只由用户手动删本地行触发。

     mock 的是 todoist-push（唯一投队列入口）而非 ./tauri：后者是落盘路径的
     真实适配器，mock 掉会让 addTask 拿到 undefined 行。 */
  it("删除对账不投远端 delete（远端删除只由用户手动删本地行触发）", async () => {
    useSettingsStore.setState((s) => ({
      notifications: {
        ...s.notifications,
        todoistPushEnabled: true,
        todoistPushDelete: true,
        todoistPushLabelPrefix: ""
      }
    }));
    useAppStore.setState({ tasks: [row("todoist:x1")] });
    const r = await applyIngestItems([task({ externalId: "x1", removed: true })], undefined, new Set(), "todoist");
    expect(r.written).toBe(1);
    expect(ids()).toEqual([]);
    expect(queueWriteMock).not.toHaveBeenCalled();
  });
});

/* ---------------------------------------------------------------- 外部投递通道 */

describe("writeTasks · 外部投递通道（Agent → 本地，可选上云）", () => {
  /** 两闸全开（外发闸 + 写回总闸），标签前缀为空 = 全推。 */
  const gatesOpen = (over: Record<string, unknown> = {}) =>
    useSettingsStore.setState((s) => ({
      notifications: {
        ...s.notifications,
        todoistPushEnabled: true,
        todoistPushLabelPrefix: "",
        ingestPushToTodoist: true,
        ...over
      }
    }));

  it("勾选的待办按新建口径外发 Create（用户要求：Agent 投递的要能上 Todoist）", async () => {
    gatesOpen();
    const r = await applyIngestItems(
      [task({ externalId: "a1", title: "买牛奶" }), task({ externalId: "a2", title: "写周报" })],
      undefined,
      new Set(),
      "agent:claude",
      "",
      new Set([0, 1])
    );
    expect(r.written).toBe(2);
    expect(r.pushed).toBe(2);
    expect(queueWriteMock).toHaveBeenCalledTimes(2);
    expect(queueWriteMock.mock.calls[0][0]).toMatchObject({
      kind: "create",
      localId: "agent:claude:a1",
      payload: { title: "买牛奶" }
    });
  });

  it("未勾选的待办只落本地、不上云", async () => {
    gatesOpen();
    const r = await applyIngestItems(
      [task({ externalId: "a1" }), task({ externalId: "a2" })],
      undefined,
      new Set(),
      "agent:claude",
      "",
      new Set([0])
    );
    expect(r.written).toBe(2);
    expect(r.pushed).toBe(1);
    expect(queueWriteMock).toHaveBeenCalledTimes(1);
    expect(queueWriteMock.mock.calls[0][0]).toMatchObject({ localId: "agent:claude:a1" });
  });

  it("外发闸关 → 一律只落本地（外部输入影响云端须显式开启）", async () => {
    gatesOpen({ ingestPushToTodoist: false });
    const r = await applyIngestItems(
      [task({ externalId: "a1" })],
      undefined,
      new Set(),
      "agent:claude",
      "",
      new Set([0])
    );
    expect(r.written).toBe(1);
    expect(r.pushed).toBe(0);
    expect(queueWriteMock).not.toHaveBeenCalled();
  });

  it("写回总闸关 → 同样不外发（两道闸都要过）", async () => {
    gatesOpen({ todoistPushEnabled: false });
    const r = await applyIngestItems(
      [task({ externalId: "a1" })],
      undefined,
      new Set(),
      "agent:claude",
      "",
      new Set([0])
    );
    expect(r.pushed).toBe(0);
    expect(queueWriteMock).not.toHaveBeenCalled();
  });

  it("标签前缀过滤不通过 → 不外发（与手动新建共用同一套写回策略）", async () => {
    gatesOpen({ todoistPushLabelPrefix: "工作" });
    const r = await applyIngestItems(
      [task({ externalId: "a1", tags: ["生活"] })],
      undefined,
      new Set(),
      "agent:claude",
      "",
      new Set([0])
    );
    expect(r.pushed).toBe(0);
    expect(queueWriteMock).not.toHaveBeenCalled();
  });

  /* 通道分流的核心断言：冒名 `todoist` 的外部批次**不得**外发任何远端写。
     它会走镜像通道语义（远端权威、不往回推），从根上堵住 P1 的冒名路径。 */
  it("冒名 todoist 的外部批次被当作镜像通道：绝不外发", async () => {
    gatesOpen();
    const r = await applyIngestItems(
      [task({ externalId: "x1" }), task({ externalId: "x2", removed: true })],
      undefined,
      new Set(),
      "todoist",
      "",
      new Set([0, 1])
    );
    expect(r.written).toBeGreaterThan(0);
    expect(r.pushed).toBe(0);
    expect(queueWriteMock).not.toHaveBeenCalled();
  });

  it("外部投递行打 Ingest 标签而非 Todoist（UI 上可辨来源，不冒充镜像行）", async () => {
    gatesOpen();
    await applyIngestItems([task({ externalId: "a1" })], undefined, new Set(), "agent:claude", "", new Set([0]));
    expect(findRow("agent:claude:a1")?.tags).toContain("Ingest");
    expect(findRow("agent:claude:a1")?.tags).not.toContain("Todoist");
  });

  it("镜像通道仍打 Todoist 标签（两条通道的标签口径不互相污染）", async () => {
    await applyIngestItems([task({ externalId: "x1" })], undefined, new Set(), "todoist");
    expect(findRow("todoist:x1")?.tags).toContain("Todoist");
    expect(findRow("todoist:x1")?.tags).not.toContain("Ingest");
  });

  /* 两条通道共用同一个基线表（localStorage `focus-desk.mirror.lastBaseline`），靠键
     里的 source 前缀天然隔离。这条钉住该性质：外部投递行的基线绝不能被镜像
     通道读成「用户改过」，反之亦然——否则 local-wins 会跨通道误判。 */
  it("local-wins 基线按通道隔离（镜像行的改动不误伤外部投递行）", async () => {
    setPolicy("local-wins");
    // 镜像通道首轮建立基线：todoist:a = 「买牛奶」。
    await applyIngestItems([task({ externalId: "a", title: "买牛奶" })], undefined, new Set(), "todoist");
    // 用户在 Vela 侧改掉标题 —— 此刻基线还是「买牛奶」，故判为「用户改过」。
    useAppStore.getState().updateTask("todoist:a", { title: "我自己改的" });
    // 外部投递通道用**同名 externalId**：键是 agent:claude:a，与 todoist:a 无关，
    // 不该被镜像通道的基线判成「用户改过」而跳过写入。
    const r = await applyIngestItems(
      [task({ externalId: "a", title: "全新的外部待办" })],
      undefined,
      new Set(),
      "agent:claude"
    );
    expect(findRow("agent:claude:a")?.title).toBe("全新的外部待办");
    expect(r.written).toBe(1);
    // 镜像行的本地编辑仍被保护（local-wins 的本意没被跨通道基线破坏）。
    const r2 = await applyIngestItems(
      [task({ externalId: "a", title: "远端又变了" })],
      undefined,
      new Set(),
      "todoist"
    );
    expect(findRow("todoist:a")?.title).toBe("我自己改的");
    expect(r2.written).toBe(0);
  });
});

describe("writeTasks · local-wins（本地修改优先保留）", () => {
  beforeEach(() => {
    setPolicy("local-wins");
  });

  it("首轮全量落地建立基线；之后本地改过的行被跳过、未改的照常同步", async () => {
    // 首轮：两条都落地，基线建立。
    await applyIngestItems([task({ externalId: "a" }), task({ externalId: "b" })], undefined, new Set(), "todoist");
    expect(ids()).toEqual(["todoist:a", "todoist:b"]);

    // 用户在 Vela 侧改掉 a 的标题；b 不动。
    useAppStore.getState().updateTask("todoist:a", { title: "我自己改的" });

    // 下一轮 poll：两条在 Todoist 侧都变了。
    const r = await applyIngestItems(
      [task({ externalId: "a", title: "Todoist 新标题 A" }), task({ externalId: "b", title: "Todoist 新标题 B" })],
      undefined,
      new Set(),
      "todoist"
    );
    expect(findRow("todoist:a")?.title).toBe("我自己改的");
    expect(findRow("todoist:b")?.title).toBe("Todoist 新标题 B");
    expect(r.written).toBe(1);
    expect(r.skipped).toBe(1);
  });

  it("本地改过的行连删除也跳过（保留用户编辑）", async () => {
    await applyIngestItems([task({ externalId: "a" })], undefined, new Set(), "todoist");
    useAppStore.getState().updateTask("todoist:a", { title: "我自己改的" });
    const r = await applyIngestItems([task({ externalId: "a", removed: true })], undefined, new Set(), "todoist");
    expect(ids()).toEqual(["todoist:a"]);
    expect(r.skipped).toBe(1);
  });

  it("本地勾选完成不被外部未完成态翻回", async () => {
    await applyIngestItems([task({ externalId: "a" })], undefined, new Set(), "todoist");
    useAppStore.getState().toggleTask("todoist:a");
    expect(findRow("todoist:a")?.completed).toBe(true);
    // Todoist 侧该任务仍 active（completed=false）——local-wins 下保留本地勾选。
    await applyIngestItems([task({ externalId: "a" })], undefined, new Set(), "todoist");
    expect(findRow("todoist:a")?.completed).toBe(true);
  });

  it("无基线的存量行按未改动处理（首轮先让镜像追上）", async () => {
    useAppStore.setState({ tasks: [row("todoist:a", { title: "旧标题" })] });
    const r = await applyIngestItems([task({ externalId: "a", title: "新标题" })], undefined, new Set(), "todoist");
    expect(r.written).toBe(1);
    expect(findRow("todoist:a")?.title).toBe("新标题");
    // 追上后基线建立：此后再改本地就能被识别。
    useAppStore.getState().updateTask("todoist:a", { title: "我又改了" });
    await applyIngestItems([task({ externalId: "a", title: "再变" })], undefined, new Set(), "todoist");
    expect(findRow("todoist:a")?.title).toBe("我又改了");
  });
});

/* 墓碑消歧（docs/specs/todoist-writeback.md §0.1）：Todoist sync 对「完成」
   与「删除」都给 is_deleted，判据只能是本地行是否已勾选。这是档 B 勾选
   回传的正确性命门——不消歧则用户刚勾的行会在下一轮凭空消失。 */
describe("writeTasks · 墓碑消歧", () => {
  it("墓碑 + 本地已勾选 = 远端完成：保留行且不改completed", async () => {
    await applyIngestItems([task({ externalId: "a", title: "写周报" })], undefined, new Set(), "todoist");
    useAppStore.getState().toggleTask("todoist:a");
    const r = await applyIngestItems(
      [task({ externalId: "a", title: "写周报", tombstone: true })],
      undefined,
      new Set(),
      "todoist"
    );
    expect(findRow("todoist:a"), "墓碑不得把已勾选的行删掉").toBeDefined();
    expect(findRow("todoist:a")?.completed).toBe(true);
    expect(r.written, "完成态已对，不该产生写库").toBe(0);
  });

  it("墓碑 + 本地未勾选 = 远端删除：走删除对账", async () => {
    await applyIngestItems([task({ externalId: "b" })], undefined, new Set(), "todoist");
    expect(findRow("todoist:b")).toBeDefined();
    const r = await applyIngestItems([task({ externalId: "b", tombstone: true })], undefined, new Set(), "todoist");
    expect(findRow("todoist:b"), "未勾选的墓碑应删除").toBeUndefined();
    expect(r.written).toBe(1);
  });

  it("removed 标记（确知删除）无视本地勾选态", async () => {
    await applyIngestItems([task({ externalId: "c" })], undefined, new Set(), "todoist");
    useAppStore.getState().toggleTask("todoist:c");
    await applyIngestItems([task({ externalId: "c", removed: true })], undefined, new Set(), "todoist");
    expect(findRow("todoist:c"), "removed 是确知删除，勾选态不改变判定").toBeUndefined();
  });

  it("local-wins 下本地改过的行连墓碑也不删（用户的编辑不能被远端墓碑吃掉）", async () => {
    setPolicy("local-wins");
    await applyIngestItems([task({ externalId: "d" })], undefined, new Set(), "todoist");
    useAppStore.getState().updateTask("todoist:d", { title: "我改过的" });
    const r = await applyIngestItems([task({ externalId: "d", tombstone: true })], undefined, new Set(), "todoist");
    expect(findRow("todoist:d")?.title).toBe("我改过的");
    expect(r.skipped).toBe(1);
  });

  it("墓碑 + 本地无该行：幂等，不报错", async () => {
    const r = await applyIngestItems(
      [task({ externalId: "never-existed", tombstone: true })],
      undefined,
      new Set(),
      "todoist"
    );
    expect(r.written).toBe(0);
    expect(r.error).toBe("");
  });
});

/* F8-12（后半条）：deadline 去重此前按 ISO 字符串全等比较，而 schema 只校验
   `datetime({ offset: true })` 不归一化写法——同一时刻的两种时区写法判不出
   重复，僵尸 pending 重投会重复入库。 */
describe("applyIngestItems · deadline 去重按「时刻」而非 ISO 字符串", () => {
  const deadline = (dueAt: string, title = "交作业") => ({
    kind: "deadline" as const,
    title,
    dueAt,
    repeat: "none" as const
  });
  const deadlines = () => useAppStore.getState().deadlines;

  /* 截止条目是追加写（addDeadline 恒建新 id）：用例间必须清空，否则上一例
     写进去的同名同刻条目会被下一例当成「已存在」而全部 skip。 */
  beforeEach(() => {
    useAppStore.setState({ deadlines: [] });
  });

  it("等价时刻的不同写法视为同一条（Z 与 +08:00）", async () => {
    const first = await applyIngestItems([deadline("2026-10-26T12:00:00Z")], undefined, new Set(), "agent");
    expect(first.written).toBe(1);
    expect(deadlines()).toHaveLength(1);

    const again = await applyIngestItems([deadline("2026-10-26T20:00:00+08:00")], undefined, new Set(), "agent");
    expect(again.written).toBe(0);
    expect(again.skipped).toBe(1);
    expect(deadlines()).toHaveLength(1);
  });

  it("同批次内的等价时刻也只写一条", async () => {
    const r = await applyIngestItems(
      [deadline("2026-10-26T12:00:00Z"), deadline("2026-10-26T20:00:00+08:00")],
      undefined,
      new Set(),
      "agent"
    );
    expect(r.written).toBe(1);
    expect(r.skipped).toBe(1);
    expect(deadlines()).toHaveLength(1);
  });

  it("不同时刻不误判为重复", async () => {
    const r = await applyIngestItems(
      [deadline("2026-10-26T12:00:00Z"), deadline("2026-10-26T13:00:00Z")],
      undefined,
      new Set(),
      "agent"
    );
    expect(r.written).toBe(2);
    expect(deadlines()).toHaveLength(2);
  });
});

/* P1-10：`syncToTodoist` 的坐标系是**原始 items**，而 writeTasks 收到的是按
   kind / excluded 过滤后的 task 条目。此前传裸数组、用过滤后下标去 has(i)，
   混装批次必错位（[deadline, taskA, taskB] 勾 A=下标 1 → 命中 tasks[1]=B）。 */
describe("applyIngestItems · syncToTodoist 按原始 items 下标外发（P1-10）", () => {
  /** 两闸全开（外发闸 + 写回总闸），标签前缀为空 = 全推。 */
  const gatesOpen = () =>
    useSettingsStore.setState((s) => ({
      notifications: {
        ...s.notifications,
        todoistPushEnabled: true,
        todoistPushLabelPrefix: "",
        ingestPushToTodoist: true
      }
    }));

  const deadlineItem = (title: string): IngestItem => ({
    kind: "deadline",
    title,
    dueAt: "2026-11-01T00:00:00.000Z",
    repeat: "none"
  });

  /** 实际投进写队列的外发目标（localId = <source>:<externalId>）。 */
  const pushedIds = () => queueWriteMock.mock.calls.map(([op]) => (op as { localId: string }).localId as string);

  /* deadline 是追加写（addDeadline 恒建新 id），用例间必须清空，否则上一例写入
     的同名同刻条目会被下一例判为「已存在」而 skip。 */
  beforeEach(() => {
    useAppStore.setState({ deadlines: [] });
  });

  it("[deadline, taskA, taskB] + 勾 {1} → 只推 A（tasks[0] 不能替它背锅）", async () => {
    gatesOpen();
    const r = await applyIngestItems(
      [deadlineItem("交作业"), task({ externalId: "a", title: "任务A" }), task({ externalId: "b", title: "任务B" })],
      undefined,
      new Set(),
      "agent:claude",
      "",
      new Set([1])
    );
    expect(r.written).toBe(3);
    expect(r.pushed).toBe(1);
    expect(pushedIds()).toEqual(["agent:claude:a"]);
  });

  it("[deadline, taskA, taskB] + 勾 {2} → 只推 B", async () => {
    gatesOpen();
    const r = await applyIngestItems(
      [deadlineItem("交作业"), task({ externalId: "a", title: "任务A" }), task({ externalId: "b", title: "任务B" })],
      undefined,
      new Set(),
      "agent:claude",
      "",
      new Set([2])
    );
    expect(r.pushed).toBe(1);
    expect(pushedIds()).toEqual(["agent:claude:b"]);
  });

  it("[deadline, taskA, taskB] + 勾 {0}（勾的是 deadline）→ 一条都不推", async () => {
    gatesOpen();
    const r = await applyIngestItems(
      [deadlineItem("交作业"), task({ externalId: "a", title: "任务A" }), task({ externalId: "b", title: "任务B" })],
      undefined,
      new Set(),
      "agent:claude",
      "",
      new Set([0])
    );
    expect(r.written).toBe(3);
    expect(r.pushed).toBe(0);
    expect(queueWriteMock).not.toHaveBeenCalled();
  });

  it("[taskA, deadline, taskB] + 剔除 {0} + 勾 {2} → 推 B（原始下标 2），不推 A", async () => {
    gatesOpen();
    const r = await applyIngestItems(
      [task({ externalId: "a", title: "任务A" }), deadlineItem("交作业"), task({ externalId: "b", title: "任务B" })],
      undefined,
      new Set([0]),
      "agent:claude",
      "",
      new Set([2])
    );
    // taskA 被剔除，只剩 deadline + taskB 写入；pushed 只算外发成功的 1 条。
    expect(r.written).toBe(2);
    expect(r.pushed).toBe(1);
    expect(pushedIds()).toEqual(["agent:claude:b"]);
    expect(findRow("agent:claude:a"), "剔除的条目不落库").toBeUndefined();
    expect(findRow("agent:claude:b")?.title).toBe("任务B");
  });

  it("镜像通道混装批次 → 即使勾了也不推任何（远端权威）", async () => {
    gatesOpen();
    const r = await applyIngestItems(
      [deadlineItem("交作业"), task({ externalId: "x1" }), task({ externalId: "x2" })],
      undefined,
      new Set(),
      "todoist",
      "",
      new Set([1, 2])
    );
    expect(r.written).toBeGreaterThan(0);
    expect(r.pushed).toBe(0);
    expect(queueWriteMock).not.toHaveBeenCalled();
  });

  it("pushed 只计成功入队的条数（勾了但闸关 → 0）", async () => {
    useSettingsStore.setState((s) => ({
      notifications: { ...s.notifications, todoistPushEnabled: true, ingestPushToTodoist: false }
    }));
    const r = await applyIngestItems(
      [deadlineItem("交作业"), task({ externalId: "a" }), task({ externalId: "b" })],
      undefined,
      new Set(),
      "agent:claude",
      "",
      new Set([1, 2])
    );
    expect(r.written).toBe(3);
    expect(r.pushed).toBe(0);
    expect(queueWriteMock).not.toHaveBeenCalled();
  });
});
