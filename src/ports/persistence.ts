import type { PomodoroInterruption, PomodoroSessionRecord } from "../domain/pomodoro";
import type { AppState, Deadline, Task } from "../domain/schemas";

/**
 * 持久化端口——**它只覆盖行存储（RowStore）**：任务 / 截止 / 会话 / 中断的
 * 读（`load`）与写（`writer`）。这是唯一有两种真实实现的接缝：
 *
 * | 适配器 | 实现 |
 * | --- | --- |
 * | `sqlite` | 每个写方法一条（或一事务）IPC 命令，落库成功才返回 |
 * | `localStorage` | 读改写内存行 + 排一次既有防抖整包落盘（形状与 SQLite 侧一致） |
 *
 * ── 边界（R2-7，2026-11-07 架构审查 #7）──
 * SQLite 侧还有 19 个能力**不在**本端口里，也不会进——浏览器模式没有对应物，
 * 硬塞进接口只会让最弱实现把它锁成空壳（此前「端口 16 方法 / 仓储 34 方法」
 * 就是这么来的）：
 *
 *  - 整表替换：`replaceCoreData` / `replaceCoreDataKeepSessions` /
 *    `importCoreDataMergeHistory` / `mergeCoreData`
 *  - 备份：`createBackup` / `listBackups` / `restoreFullBackup`
 *  - 设置 KV：`getSetting` / `setSetting` / `deleteSetting`
 *  - 聚合读：`hourlyFocusDistribution` / `taskFocusBreakdown` /
 *    `monthlyInterruptionBreakdown`
 *  - 全量列表与合并：`listSessions` / `aggregateSessions` / `mergeSessions` /
 *    `listInterruptions` / `mergeInterruptions`
 *
 * 这些能力的调用方**显式**从 `lib/persistence/sqlite` 取 `sqliteRepo`——那是一份
 * 「只有 SQLite 侧存在」的事实，写在 import 里比藏在接口里诚实。别把它们加进
 * 本接口，也别为它们造「假端口」再给一个空实现。
 */
/**
 * 适配器交出的完整恢复态：会话 / 中断 / 番茄钟恢复由适配器自己扇出，
 * 水合方不再按后端补读。字段缺省用空数组 / undefined，不返回 null。
 */
export interface RestoredAppState {
  tasks: Task[];
  deadlines: Deadline[];
  sessions: PomodoroSessionRecord[];
  interruptions: PomodoroInterruption[];
  /** SQLite 由 setup 快照重建；localStorage 直接来自整包快照。 */
  pomodoro?: AppState["pomodoro"];
}

/**
 * 行级写能力（端口的必选部分）：任务 / 截止 / 会话的持久化动作。
 *
 * 2026-11-04：写路径此前从端口旁边漏出——store 动作直接调用 `sqliteRepo`
 * 的 35 个方法，并按 `kind` 分支。现在端口声明它需要的写能力，两种适配器都
 * 必须实现：
 *  - SQLite（行存储）：每个方法 = 一条（或一事务）IPC 命令，落库成功才返回；
 *  - localStorage（快照型）：没有行级命令，写方法是「读改写内存行 + 排一次
 *    既有防抖整包落盘」（见 lib/persistence/local-storage.ts），返回值的形状
 *    与 SQLite 侧一致（找不到行返回 null、删除不存在的行为 no-op、重复写入
 *    不产生重复行）。
 *
 * 语义一致性是调用方的契约：store 只写一套写路径（writer.write → 提交内存），
 * 不再判断「有没有 writer」。
 */
export interface PersistenceWriter {
  addTask(title: string, extra?: { dueAt?: string; priority?: number; tags?: string[] }): Promise<Task>;
  upsertTask(task: Task): Promise<void>;
  toggleTask(id: string): Promise<Task | null>;
  deleteTask(id: string): Promise<void>;
  deleteTasks(ids: string[]): Promise<void>;
  reorderTasks(pairs: { id: string; sortOrder: number }[]): Promise<void>;
  updateTask(
    id: string,
    patch: { title?: string; dueAt?: string; priority?: number; tags?: string[]; sortOrder?: number }
  ): Promise<Task | null>;
  addDeadline(title: string, dueAt: string, repeat?: Deadline["repeat"]): Promise<Deadline>;
  deleteDeadline(id: string): Promise<void>;
  toggleDeadline(id: string): Promise<Deadline | null>;
  markDeadlineNotified(id: string): Promise<void>;
  setDeadlineNotifiedTiers(id: string, tiers: string[]): Promise<void>;
  updateDeadline(
    id: string,
    patch: { title?: string; dueAt?: string; repeat?: Deadline["repeat"] },
    resetTiers: boolean
  ): Promise<Deadline | null>;
  addSession(record: PomodoroSessionRecord): Promise<void>;
  addInterruption(record: PomodoroInterruption): Promise<void>;
}

/**
 * 持久化适配器契约（六边形架构的端口）。
 * app store 维护内存工作副本，按运行时经其中一种适配器持久化：
 * 浏览器开发模式 → localStorage；Tauri 运行时 → SQLite（IPC 命令）。
 *
 * 读走 `load`，行级写走**必选**的 `writer`（2026-11-05 收口：此前 writer 是
 * 可选的，store 因此有约十处「有没有 writer」分支、两套写路径）。整体快照
 * save/clear 仍是 localStorage 独有的 {@link LocalStorageExtras}——那是「整包
 * 落盘」这一独立语义，不是行级写的降级形态，调用方要显式按快照语义收窄。
 */
export interface PersistenceAdapter {
  /** 适配器标识（诊断与整快照语义收窄用；不再用于选写路径）。 */
  readonly kind: "localStorage" | "sqlite";
  /** 加载完整恢复态；无数据返回 null。损坏数据由实现方隔离并告警。 */
  load(): Promise<RestoredAppState | null>;
  /** 行级写能力（必选）：两种适配器都必须提供。 */
  readonly writer: PersistenceWriter;
}

/**
 * 「整体保存/清空」的完整快照语义只有 localStorage 降级适配器具备——浏览器
 * 模式没有行级命令，全量落盘是**唯一**的持久化动作（行级 writer 在其之上
 * 应用内存行并排一次落盘）。调用方需先以
 * `persistence.kind === "localStorage"` 收窄（或直接引用 localStorageAdapter）
 * 再调用 save/clear；类型上 SQLite 适配器不实现本接口。
 */
export interface LocalStorageExtras {
  /** 整体保存应用状态（仅 localStorage 模式支持）。
   *
   *  返回**是否真的落盘成功**（配额溢出等失败返回 false，失败原因由实现方
   *  按既有策略自行上报 toast）。调用方若据此推进「成功计数 / 同步基线」，
   *  必须先 await 并检查返回值——否则会出现「以为存上了、实际没存」的虚进。 */
  save(state: AppState): Promise<boolean>;
  /** 清空全部持久化数据（仅 localStorage 模式支持）。 */
  clear(): Promise<void>;
}
