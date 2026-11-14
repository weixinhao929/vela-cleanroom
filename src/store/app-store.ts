import { create } from "zustand";
import { subscribeWithSelector } from "zustand/middleware";
import { shallow } from "zustand/shallow";
import { jsonBackupService } from "../domain/backup";
import { parseDeadlinesCsv, parseTasksCsv } from "../domain/csv";
import {
  createInitialState,
  normalizeConfig,
  type InterruptionReason,
  type PomodoroConfig,
  type PomodoroInterruption,
  type PomodoroSessionRecord,
  type PomodoroState,
  type PomodoroTimerMode
} from "../domain/pomodoro";
import type { PomodoroEventContext } from "../domain/automation";
import {
  appendInterruption,
  appendInterruptions,
  appendSession,
  appendSessions,
  hasInterruption,
  hasSession,
  mergeLedger,
  trimInterruptions,
  trimSessions,
  INTERRUPTIONS_CAP,
  SESSIONS_CAP
} from "../domain/focus-ledger";
import { flags } from "../domain/flags";
import { isPersistSuspended } from "../lib/persist-gate";
import { createDebouncedWriter } from "../lib/debounced-writer";
import { useSettingsStore } from "./settings-store";
import { focusSegment } from "./focus-segment";
import { getPomodoroControlEpoch } from "../lib/focus/control-epoch";
/* R2-8：番茄控制态的实现整块在 lib/focus/pomodoro-actions；本文件只装配 +
   保留既有导出名（见文件尾部「番茄控制态」一节）。 */
import {
  createPomodoroActions,
  readLiveSnapshot,
  writeLiveSnapshot,
  type PomodoroLiveSnapshot,
  type PomodoroSyncSnapshot
} from "../lib/focus/pomodoro-actions";
import type { AppState, BackupDocumentData, Deadline, PomodoroMode, Task } from "../domain/schemas";
import {
  bindSnapshotWriterHost,
  createSnapshotPersister,
  resolvePersistenceAdapter,
  localStorageAdapter,
  saveLogSnapshot,
  type PersistenceAdapter,
  type PersistenceWriter,
  type RestoredAppState,
  type SnapshotRowsDelta
} from "../lib/persistence";
import { loadPomodoroConfig, savePomodoroConfig, POMODORO_STATE_KEY } from "../lib/pomodoro-setup";
/* R2-7：整表替换 / 聚合读等 19 个能力是 SQLite 专属，不经持久化端口（见
   ports/persistence.ts 的边界表）。显式指向 sqlite 模块，绕路在 import 里可见。 */
import { sqliteRepo } from "../lib/persistence/sqlite";
import { migrateLocalStorageToSqlite, waitForMigration } from "../lib/persistence/migration";
import { invoke, isPrimaryWidgetWindow, resolvePrimaryWidget } from "../lib/tauri";
import type { FocusSnapshot } from "../types/bindings/FocusSnapshot";
import type { FocusState } from "../types/bindings/FocusState";
import { toDeadline, toInterruption, toSession, toTask } from "../lib/persistence/sqlite";
import { applyRemoteHabits } from "./habits-store";
import { withRemoteApply } from "../lib/sync-gate";
import { POMODORO_SNAPSHOT_KEY, POMO_INT_LOG_KEY_PREFIX, POMO_SEG_DONE_KEY_PREFIX } from "../lib/storage-keys";
import { readPendingPayloads } from "../lib/remind-dedupe";
import { flushMirrorSync } from "../lib/local-backup";
import { reportPersistError } from "../lib/persist-error";
import { isMirrorRow, passesLabelFilter, queueWrite, toTaskPayload, MIRROR_ID_PREFIX } from "../lib/todoist-push";
import { isUntouchedMirrorRow } from "../lib/mirror-baseline";

/**
 * 应用核心状态 store（zustand + subscribeWithSelector）。
 *
 * 职责：待办 / 截止 / 番茄钟（状态机 + 会话/打断记录）三大领域的唯一
 * 内存事实来源。写路径统一走 writeThrough「persist-first」协议——先等
 * SQLite/localStorage 落盘成功再更新内存，失败则内存不变并上报
 * （杜绝"UI 成功、重启回档"）；番茄钟 tick 由 Rust 心跳驱动（A-tick），
 * 唤醒后按墙钟幂等补齐。会话与打断记录有 500/300 条截断上限防膨胀。
 */

const defaults: AppState & {
  sessions: PomodoroSessionRecord[];
  interruptions: PomodoroInterruption[];
  pomodoroConfig: PomodoroConfig;
  /** 完成序号：仅在 tickPomodoro 的「倒计时走完」分支自增（见 Store 注释）。 */
  pomodoroCompletedSeq: number;
  /** 刚完成的阶段（focus / 短休 / 长休），配合 pomodoroCompletedSeq 使用。 */
  pomodoroLastCompletedMode: PomodoroMode | null;
  /** P1-12：刚完成那一段的跨窗去重键（见 Store 注释）。 */
  pomodoroCompletedKey: string;
} = (() => {
  // 只读一次 localStorage：此前配置读取被调用两遍，两次求值之间若
  // localStorage 变化（其他窗口写入），initialState 与 config 会不一致。
  const config = loadPomodoroConfig();
  return {
    tasks: [],
    deadlines: [],
    pomodoro: createInitialState(config),
    sessions: [],
    interruptions: [],
    pomodoroConfig: config,
    pomodoroCompletedSeq: 0,
    pomodoroLastCompletedMode: null,
    pomodoroCompletedKey: ""
  };
})();

type Actions = {
  /** W-043：extra 携带截止/优先级/标签（均可选）。 */
  addTask(title: string, extra?: { dueAt?: string; priority?: number; tags?: string[] }): void;
  toggleTask(id: string): void;
  deleteTask(id: string): void;
  clearCompletedTasks(): void;
  /** W-044 行内编辑：局部更新任务字段。 */
  updateTask(id: string, patch: { title?: string; dueAt?: string; priority?: number; tags?: string[] }): void;
  /** 外部待办镜像 upsert（docs/specs/todoist-mirror.md §4）：id 由调用方给定
   *  （`<source>:<externalId>` 稳定键），插入或覆写一气呵成。与 addTask（随机
   *  id 追加）/ updateTask（逐字段 patch）的分工见 sqliteRepo.upsertTask。
   *  返回 Promise：镜像落盘侧（writeTasks）按**真实结果**计数与推进 local-wins
   *  基线，失败 reject（标准 persist 错误 toast 已由本动作弹出）。 */
  upsertTask(task: Task): Promise<void>;
  /** 镜像删除对账（docs/specs/todoist-mirror.md §4 / todoist-writeback.md §4.1）：
   *  `writeTasks` 判定的 `removed` / 未勾选墓碑走这里——**显式不回传 Todoist**。
   *
   *  为什么必须与 {@link deleteTask} 分开：`deleteTask` 是用户动作，会经
   *  `maybeQueueDelete` 投 delete op；而镜像删除的语义是「远端已经把它移出
   *  active 集合」，再对远端发一次 delete 既无必要、又在 source 被外部投递方
   *  冒名（`source:"todoist"` → 落进 `todoist:` 命名空间）时，把一次远端已发生
   *  的删除变成对真实任务的二次破坏性写入，且用户只在确认卡上看到
   *  「移除：xxx」。规格 §4.1 的「upsertTask 不推」在此补齐对称约束。
   *
   *  远端删除只由**用户手动删本地行**触发（deleteTask 路径），语义清晰。 */
  deleteMirrorRow(id: string): void;
  /** 删除落库的公共实现（Actions 内私有）：`queueRemote` 决定是否投 Todoist
   *  delete op——`deleteTask` 传 true（用户动作），`deleteMirrorRow` 传 false。 */
  removeTaskRow(id: string, context: string, queueRemote: boolean): void;
  /** W-045 手动排序：按展示顺序覆写 sortOrder。 */
  reorderTasks(orderedIds: string[]): void;
  addDeadline(title: string, dueAt: string, repeat?: Deadline["repeat"]): void;
  /** W-049：周期 DDL 勾完成时自动滚动到下一期而非标记完成。 */
  toggleDeadline(id: string): void;
  deleteDeadline(id: string): void;
  markDeadlineNotified(id: string): void;
  /** W-044 行内编辑 DDL：局部更新标题/截止/周期。 */
  updateDeadline(id: string, patch: { title?: string; dueAt?: string; repeat?: Deadline["repeat"] }): void;
  /** W-046 多档提醒：覆写已发送档位集合。返回的 Promise 在持久化成功时
   *  resolve、失败时 reject（失败已回滚乐观置位），供调用方做 in-flight 防重
   *  与重试上限（A-14）。 */
  setDeadlineTiers(id: string, tiers: string[]): Promise<void>;
  setPomodoroMode(mode: PomodoroMode): void;
  setPomodoroTimerMode(timerMode: PomodoroTimerMode): void;
  /** Select a focus event (task id or custom label) without disturbing a running break. */
  selectPomodoroEvent(taskId: string | null, label: string | null): void;
  setPomodoroConfig(config: Partial<PomodoroConfig>): void;
  /** Toggle the timer. Returns false when a focus start was blocked because no
   *  event is selected (enforced across all entry points: panel, tray, shortcut). */
  togglePomodoro(): boolean;
  resetPomodoro(): void;
  /** @param beatMs 心跳拍号（Rust now_ms）：failover 双主时两窗口收到同一拍，
   *  完成段落库按拍号跨窗去重（见 recordCompletedSession）。 */
  tickPomodoro(beatMs?: number): void;
  interruptPomodoro(reason: InterruptionReason): void;
  /**/
  adjustPomodoro(delta: number): boolean;
  /** 清除 wait-activity 等待标记（presence 启动失败 / 手动接管时兜底）。 */
  clearAwaitingActivity(): void;
  /** Stop a running countup focus segment and record it as a completed session. */
  stopCountupFocus(): void;
  importData(raw: string): Promise<boolean>;
  importTasksCsv(raw: string): Promise<boolean>;
  importDeadlinesCsv(raw: string): Promise<boolean>;
};

type Store = (AppState & {
  sessions: PomodoroSessionRecord[];
  interruptions: PomodoroInterruption[];
  pomodoroConfig: PomodoroConfig;
  /** 完成通知的唯一权威信号：tickPomodoro 走完倒计时时 seq+1 并记录
   *  lastCompletedMode。此前 App.tsx 用「remaining 跳回满额」推断换段，与
   *  中断/重置（同样重置满额 + isRunning:false）不可区分，放弃专注会被
   *  误报「阶段完成」；autoCycle 关闭时 focus→focus 又没有 mode 变化可依
   *  赖——只有这个显式信号在各分支下都准确。 */
  pomodoroCompletedSeq: number;
  pomodoroLastCompletedMode: PomodoroMode | null;
  /** P1-12：刚完成那一段的跨窗去重键 `${mode}:${segmentStartedAt}:${本地日}`，
   *  与 pomodoroCompletedSeq 同一次 set 写入。failover 双主时同一段在两个
   *  窗口各自完成，键相同（段起始时刻由 sync:pomodoro 同步），PomodoroNotifier
   *  据此让 toast/铃声/历史在跨窗收敛为一次；`pomodoroCompletedSeq` 的自增
   *  语义不变（各窗 UI 仍照常更新）。 */
  pomodoroCompletedKey: string;
}) &
  Actions;

// Resolve synchronously at module load: the 4s boot fallback can render the UI
// before hydrateApp() reassigns this, and any store action fired in that window
// would write user data to the legacy localStorage key and then be dropped when
// the SQLite hydration overwrites the state.
let persistence: PersistenceAdapter = resolvePersistenceAdapter();
/* 当前专注/休息段的墙钟锚点与开始元数据（开始时刻、计划、加时、暂停时刻）
   全部由 focus-segment 模块拥有——此前是本文件的六个模块级可变变量，靠各写
   路径手工重置，漏一个就把陈旧状态漏进跨窗快照。顺序契约（R-前端-6：先更新
   段、后 set store）见该模块头注释。 */
/* 番茄钟控制纪元归 `lib/focus/control-epoch.ts`（M6 起只剩本地语义：自动挂起
   仲裁判定「用户是否接管过」；跨窗仲裁由 `state:focus` 的 revision 承担）。 */
// A-5：hydrateApp 是长异步链，期间 UI 已可交互。若用户在 hydration 完成前
// 删除/编辑任务或 DDL，加载的快照（读于操作之前）会在合并时原样覆盖回去。
// 用 tombstone 集合记录 hydration 窗口内的删除，并在合并时让「内存（较新）」
// 在 id 冲突时获胜，杜绝删除复活与旧值回滚。
let hydrating = false;
const hydrationTombstones = { tasks: new Set<string>(), deadlines: new Set<string>() };

/* 控制纪元的读取沿用既有导出路径（focus 处理器从 app-store 取），实现已移到
   `lib/focus/control-epoch`。 */
export { getPomodoroControlEpoch };

/** A-10：当前段的计划秒数（段首计划 ± 加时）；无进行段返回 null。UI 的
 *  「暂停中可中断」启发式此前用当前配置比较暂停时冻结的旧剩余——暂停期间
 *  热更配置（如调小 focusMinutes）会让按钮凭空消失/误现。 */
export function getSegmentPlannedSeconds(): number | null {
  return focusSegment.plannedSeconds();
}

/** ZV-2：是否存在「运行中或暂停中」的段（段锚点在位）。中断入口启发式的
 *  前置条件——空闲态（无锚点）下 planned==null 不能单独作「有进度」判据，
 *  否则「记录中断」按钮在全新启动/正计结束切回时凭空出现且点击 no-op。
 *  R-前端-6（复审）顺序契约：段变量（focus-segment 模块级）不随 store 走、其
 *  变化不触发订阅重算——所有写路径必须「先清/设段、后 set store」，selector
 *  重算时才读到一致值；新增路径若先 set 后动段，按钮显示会陈旧一拍。 */
export function hasFocusSegmentAnchor(): boolean {
  return focusSegment.hasOpen();
}

/**
 * P1（会话写入可靠性）：写失败重试后再上报。会话/中断写入此前是
 * fire-and-forget——IPC 抖动一次内存已记完成、DB 永久缺行，重启即消失。
 * 瞬时失败重试两次（退避 300ms/1s），仍失败走 reportPersistError（UI 有
 * toast 提示），内存记录保留——统计口径以内存为准直到下次启动，用户可见
 * 且回报，而不是静默丢失。
 */
/**
 * 行级写（会话 / 中断）：writer 是端口必选能力，两种后端同一条路径——
 * SQLite 落库，localStorage 按身份去重后应用到内存并排一次防抖整包落盘。
 */
function persistRow(op: string, run: (writer: PersistenceWriter) => Promise<void>): void {
  void persistWithRetry(op, () => run(persistence.writer));
}

async function persistWithRetry<T>(op: string, run: () => Promise<T>): Promise<void> {
  const delays = [300, 1000];
  for (let attempt = 0; ; attempt++) {
    try {
      await run();
      return;
    } catch (err) {
      if (attempt >= delays.length) {
        reportPersistError(op)(err);
        return;
      }
      await new Promise((r) => setTimeout(r, delays[attempt]));
    }
  }
}

/** 整包快照（启动 / 重连 / 丢包）：替换四类行与两个 JSON 键。 */
export function applyFocusSnapshot(snap: FocusSnapshot): void {
  useAppStore.setState({
    tasks: snap.tasks.map(toTask),
    deadlines: snap.deadlines.map(toDeadline),
    sessions: trimSessions(snap.sessions.map(toSession)),
    interruptions: trimInterruptions(snap.interruptions.map(toInterruption))
  });
  if (snap.pomodoroConfig) {
    const next = normalizeConfig(snap.pomodoroConfig as Partial<PomodoroConfig>);
    savePomodoroConfig(next);
    pomodoroCtl.adoptConfig(next);
  }
  if (snap.habits) applyRemoteHabits(snap.habits);
  if (snap.pomodoroControl) {
    pomodoroCtl.applyRemoteSnapshot(snap.pomodoroControl as PomodoroSyncSnapshot);
  }
}

/** 增量投影：只采纳本拍带上的切片。 */
export function applyFocusState(state: FocusState): void {
  const sessionsAppended = (state.sessionsAppended ?? []).map(toSession);
  const interruptionsAppended = (state.interruptionsAppended ?? []).map(toInterruption);
  useAppStore.setState((s) => {
    const next: Partial<typeof s> = {};
    if (state.tasks) next.tasks = state.tasks.map(toTask);
    if (state.deadlines) next.deadlines = state.deadlines.map(toDeadline);
    let sessions = s.sessions;
    for (const rec of sessionsAppended) {
      if (!hasSession(sessions, rec.id)) sessions = appendSession(sessions, rec);
    }
    if (sessions !== s.sessions) next.sessions = sessions;
    let interruptions = s.interruptions;
    for (const rec of interruptionsAppended) {
      if (!hasInterruption(interruptions, rec)) interruptions = appendInterruption(interruptions, rec);
    }
    if (interruptions !== s.interruptions) next.interruptions = interruptions;
    return next;
  });
  if (state.pomodoroConfig) {
    const next = normalizeConfig(state.pomodoroConfig as Partial<PomodoroConfig>);
    savePomodoroConfig(next);
    pomodoroCtl.adoptConfig(next);
  }
  if (state.habits) applyRemoteHabits(state.habits);
  if (state.pomodoroControl) {
    applyRemotePomodoroSnapshot(state.pomodoroControl as PomodoroSyncSnapshot);
  }
}

/**
 * 整包落盘（整快照语义，只有 localStorage 后端具备；SQLite 侧是 no-op）。
 *
 * 这是本文件里**唯一**按 `kind` 收窄的写动作：它做的既不是行级写（走端口
 * writer），也不是「没有 writer 时的降级」——浏览器模式的持久化动作本身就是
 * 「整包写进 localStorage」。三处落点（主状态键 / 会话日志键 / 滚动备份）与
 * 「日志只在内容变化时重写」的判定统一在 `createSnapshotPersister` 里，本文件
 * 只注入落点本身：此前立即落盘与防抖落盘各拼一套，前者漏写日志键，导入/中断
 * 这些走它的路径重启即回档。
 *
 * 返回 Promise<boolean> 表示**是否真的写进去了**（主状态或日志写失败时为
 * false）——需要「成功才推进计数/基线」的调用方必须 await。写路径收窄见
 * ports/persistence.ts 的 LocalStorageExtras。
 */
const persistSnapshot = createSnapshotPersister({
  isSnapshotBackend: () => persistence.kind === "localStorage",
  saveState: (state) => localStorageAdapter.save(state),
  saveLog: saveLogSnapshot,
  createBackup: (state) => jsonBackupService.createBackup(state),
  onLogError: (err) => console.warn("[persist] log write failed:", err)
});

/* ── 番茄控制态（R2-8 第二刀） ──────────────────────────────────────
   段结算 / 达标判定 / 事件上下文 / 跨窗快照 / 11 个 action 的实现整块在
   `lib/focus/pomodoro-actions`。本文件只做两件事：把 store 的读写与两个落盘
   出口注入进去（避免 store ⇄ lib 的初始化环），以及保留既有导出名——
   既有消费者的 import 路径一字不改。 */

const pomodoroCtl = createPomodoroActions({
  get: () => useAppStore.getState(),
  set: (update) =>
    typeof update === "function" ? useAppStore.setState((s) => update(s)) : useAppStore.setState(update),
  persistRow: (op, run) => persistRow(op, run),
  persistSnapshot: () => void persistSnapshot(useAppStore.getState()),
  readPresence: () => invoke<{ state: "active" | "idle" | "fullscreen" }>("get_presence_state")
});

/** 接收窗口的本地走秒（实现见 `pomodoro-actions.walkDisplay`）。 */
export function walkPomodoroDisplay(): void {
  pomodoroCtl.walkDisplay();
}

/** 供自动化引擎在事件之外（tick 节拍）求值条件用（与 emit 载荷同构）。 */
export function getPomodoroEventContext(): PomodoroEventContext {
  return pomodoroCtl.eventContext();
}

/** 导出当前番茄钟运行态快照（跨窗口同步载荷，D-1）。 */
export function getPomodoroSyncSnapshot(): PomodoroSyncSnapshot {
  return pomodoroCtl.syncSnapshot();
}

/** 应用远端番茄钟控制态快照（`state:focus` 的 `pomodoroControl` 切片）。 */
export function applyRemotePomodoroSnapshot(snap: PomodoroSyncSnapshot): void {
  pomodoroCtl.applyRemoteSnapshot(snap);
}

/** 落引导快照：迟加入窗口（全屏窗 / 新副屏）引导时读一次。 */
export function writePomodoroLiveSnapshot(): void {
  writeLiveSnapshot(pomodoroCtl.syncSnapshot());
}

/** 读引导快照；缺失/损坏/超过 24h（段必然已过期或完成）返回 null。 */
export function readPomodoroLiveSnapshot(): PomodoroLiveSnapshot | null {
  return readLiveSnapshot();
}

function daysInMonth(year: number, month0: number): number {
  return new Date(year, month0 + 1, 0).getDate();
}

/**
 * 周期 DDL 滚动到下一期（W-049）。从原截止时间按周期步进直到落在当前
 * 时间之后（连漏多期一步滚回未来），保持时分秒；月/年周期做月末钳制
 * 防溢出漂移（A-8：31 日 → 2/28 → 3/31）。
 *
 * @param dueAt - 原 ISO 截止时间。
 * @param repeat - 周期规则（daily/weekly/monthly/yearly）。
 * @returns 新的 ISO 截止时间；解析失败或 repeat=none 原样返回。
 *
 * @example
 * ```ts
 * advanceRepeatDue("2026-01-31T10:00:00Z", "monthly"); // "2026-02-28T…"
 * ```
 */
function advanceRepeatDue(dueAt: string, repeat: NonNullable<Deadline["repeat"]>): string {
  const d = new Date(dueAt);
  if (Number.isNaN(d.getTime())) return dueAt;
  // P2：循环外记住「锚点日/月」——月末溢出钳制后 d.getDate() 已是被钳值，
  // 每轮重读会让 31 日周期永久漂移到 28（注释承诺的 31→2/28→3/31 不成立）。
  const anchorDay = d.getDate();
  const anchorMonth = d.getMonth();
  const now = Date.now();
  let guard = 0;
  while (d.getTime() <= now && guard++ < 10000) {
    switch (repeat) {
      case "daily":
        d.setDate(d.getDate() + 1);
        break;
      case "weekly":
        d.setDate(d.getDate() + 7);
        break;
      // A-8：月末溢出漂移（1/31 → 2/31 → 3/3）会影响周期 DDL 的稳定日。
      // 先落到目标月的 1 号，再按「锚点日 clamped 到该月最后一天」复原，
      // 保持「原日 + 时分秒」语义（31 日 → 2/28 → 3/31 → 4/30 …）。
      case "monthly": {
        d.setMonth(d.getMonth() + 1, 1);
        d.setDate(Math.min(anchorDay, daysInMonth(d.getFullYear(), d.getMonth())));
        break;
      }
      case "yearly": {
        d.setFullYear(d.getFullYear() + 1, anchorMonth, 1);
        d.setDate(Math.min(anchorDay, daysInMonth(d.getFullYear(), anchorMonth)));
        break;
      }
      default:
        return dueAt;
    }
  }
  return d.toISOString();
}

/** 写回总闸 + 标签前缀过滤是否放行一行（docs/specs/todoist-writeback.md §4.1）。
 *  读设置镜像而非缓存值——设置改动即刻生效，无需重启。 */
function writebackAllows(task: Pick<Task, "tags">): boolean {
  const n = useSettingsStore.getState().notifications;
  if (!n.todoistPushEnabled) return false;
  return passesLabelFilter(task, n.todoistPushLabelPrefix);
}

/** 新建待办 → 投一条 Create（档 A）。镜像行不在此路径（它有远端实体，
 *  走的是 upsertTask），故只需判总闸与标签过滤。 */
function maybeQueueCreate(task: Task): void {
  if (!writebackAllows(task)) return;
  queueWrite({ kind: "create", localId: task.id, payload: toTaskPayload(task) });
}

/** 勾选 / 取消勾选 → 推 close / uncomplete（档 B）。镜像行自带远端 id，
 *  推上行由 Rust 反查映射表；纯本地行无映射，Rust 侧会静默跳过。 */
function maybeQueueToggle(task: Task): void {
  if (!writebackAllows(task)) return;
  queueWrite({
    kind: task.completed ? "close" : "uncomplete",
    localId: task.id,
    ...(isMirrorRow(task) ? { externalId: task.id.slice(MIRROR_ID_PREFIX.length) } : {})
  });
}

/** 改名回传（档 C）：只推内容字段有远端语义的行。是否存在远端实体由 Rust
 *  侧查 `task_external_refs` 判定（无映射则静默跳过并计数）——前端不重复这个
 *  判断：它在 Rust 里只是一条 SQL，而在前端就得再维护一份映射缓存（两个事实源
 *  迟早发散）。纯排序（sortOrder）不经过 updateTask 的内容字段，故不会误推。 */
function maybeQueueUpdate(localId: string): void {
  const row = useAppStore.getState().tasks.find((t) => t.id === localId);
  if (!row || !writebackAllows(row)) return;
  queueWrite({
    kind: "update",
    localId: row.id,
    ...(isMirrorRow(row) ? { externalId: row.id.slice(MIRROR_ID_PREFIX.length) } : {}),
    payload: toTaskPayload(row)
  });
}

/** 删除回传（档 C §6.2）——破坏性且不可撤销，故四条件全满足才推：
 *  ①`todoistPushDelete` 独立开关（默认关，不随总闸自动打开）；
 *  ②该行有远端实体（镜像行自带 id；推上行的映射由 Rust 查表判定，无映射
 *    则 Rust 静默跳过——前端不重复判断，见 {@link maybeQueueUpdate}）；
 *  ③该行**未被本地手工改过**（基线比对，见 lib/mirror-baseline）；
 *  ④不是刚由镜像 upsert 的行——用户改过的镜像行删掉时，Todoist 侧保留，
 *    宁可远端多一条也不可误删用户的远端数据（保守方向）。
 *  任一不满足 → 只删本地。 */
function maybeQueueDelete(task: Task): void {
  const n = useSettingsStore.getState().notifications;
  if (!n.todoistPushEnabled || !n.todoistPushDelete) return;
  if (!passesLabelFilter(task, n.todoistPushLabelPrefix)) return;
  if (!isUntouchedMirrorRow(task)) return;
  queueWrite({
    kind: "delete",
    localId: task.id,
    ...(isMirrorRow(task) ? { externalId: task.id.slice(MIRROR_ID_PREFIX.length) } : {})
  });
}

export const useAppStore = create<Store>()(
  subscribeWithSelector((set, get) => {
    /* 行级写的唯一入口（2026-11-05 收口：`writer` 已是端口必选能力，本函数
       不再按「有没有 writer」分叉，只保留一个 write 回调）。

       两后端的差异全部收在适配器里，调用方看到的是同一条路径：
         - SQLite：`write` 先落库成功、本回调之后才提交内存（persist-first）；
           失败时内存不变并经 reportPersistError 上报。
         - localStorage：writer 是快照型实现——`write` 里对 writer 的调用**同步**
           把行落到内存（读改写内存行），再排一次既有的 400ms 防抖整包落盘；
           因此「动作返回后立刻能读到新状态」与落盘时机都与收口前一致。
       回调在 localStorage 模式下仍会跑一遍（幂等）：行已在内存里，重复应用
       同一个值不改变结果，但 Todoist 回传等副作用只在这里执行一次。 */
    function writeThrough(context: string, write: (writer: PersistenceWriter) => Promise<void>) {
      void write(persistence.writer).catch(reportPersistError(context));
    }

    return {
      ...defaults,

      /* Todoist 写回拦截（docs/specs/todoist-writeback.md §4.1）：新建待办时
         投一条 Create 给 Rust 队列。拦在 store 动作而非 UI 组件——addTask 是
         唯一入口，速记窗/托盘/命令面板/小组件快捷添加全走它，拦 UI 会漏入口。
         三重闸：①总闸默认关（外发动作须显式开启）②upsertTask 不经过这里（镜像
         落盘路径，推回去会与轮询打架）③标签前缀过滤。真实 HTTP/幂等/映射回填
         在 Rust 侧，前端不碰 token。 */
      addTask: (title, extra) =>
        writeThrough("addTask", async (writer) => {
          const t = await writer.addTask(title, extra);
          // 幂等追加：快照后端的 writer 已把行同步写进内存（本地行为不变），
          // SQLite 侧则是落库后首次提交。按 id 去重，两条路径共用一段代码。
          set((s) => (s.tasks.some((x) => x.id === t.id) ? {} : { tasks: [...s.tasks, t] }));
          maybeQueueCreate(t);
        }),

      /* 勾选回写（档 B）：从 toggleTask 的返回值取**写后**的真实行，不自行
         推导 completed —— 写入可能失败/被别处改过，推一个本地不存在的状态
         会让远端与本地静默发散（与 upsertTask 的 persist-first 同纪律）。 */
      toggleTask: (id) =>
        writeThrough("toggleTask", async (writer) => {
          const t = await writer.toggleTask(id);
          if (t) {
            set((s) => ({ tasks: s.tasks.map((x) => (x.id === id ? t : x)) }));
            maybeQueueToggle(t);
          }
        }),

      /* 删除的公共落库路径（deleteTask / deleteMirrorRow 共用）。
         persist-first：先写入成功再改内存，失败时界面不变并提示，不再出现
         "看着删了、重启又回来"的静默发散。
         两者唯一差别是**要不要投远端 delete**：用户手动删（deleteTask）投，
         镜像对账删（deleteMirrorRow）不投——见 Actions 注释的语义说明。 */
      removeTaskRow: (id, context, queueRemote) => {
        if (hydrating) hydrationTombstones.tasks.add(id);
        // 删除回传取**删除前**的行（判定要读标题/标签/baseline，删完就没了）。
        const doomed = get().tasks.find((t) => t.id === id);
        const applyRemoval = () => {
          // 远端 delete 必须与 create/toggle/update 同纪律：**写入成功后**才投。
          // 此前投递写在 writeThrough 之前，导致删除失败时界面报"保存失败"
          // 且行还在，Todoist 侧却已被删——不可撤销的跨端分叉且用户无感。
          if (queueRemote && doomed) maybeQueueDelete(doomed);
          set((s) => ({
            tasks: s.tasks.filter((task) => task.id !== id),
            // If the deleted task was the selected focus event, clear it so the
            // user must pick a valid event before the next focus (and stats stay
            // meaningful).
            pomodoro: s.pomodoro.currentTaskId === id ? { ...s.pomodoro, currentTaskId: null } : s.pomodoro
          }));
        };
        writeThrough(context, async (writer) => {
          await writer.deleteTask(id);
          applyRemoval();
        });
      },

      /* 经 get() 而非直接引用：对象字面量的方法体里拿不到同级键（zustand
         的 create 参数不是具名作用域），直接调 removeTaskRow 会 ReferenceError。 */
      deleteTask: (id) => {
        get().removeTaskRow(id, "deleteTask", true);
      },

      deleteMirrorRow: (id) => {
        get().removeTaskRow(id, "deleteMirrorRow", false);
      },

      clearCompletedTasks: () => {
        const { tasks } = get();
        const doneIds = tasks.filter((t) => t.completed).map((t) => t.id);
        if (doneIds.length === 0) return;
        if (hydrating) doneIds.forEach((id) => hydrationTombstones.tasks.add(id));
        const doneSet = new Set(doneIds);
        const applyClear = () =>
          set((s) => ({
            tasks: s.tasks.filter((t) => !doneSet.has(t.id)),
            pomodoro:
              s.pomodoro.currentTaskId && doneSet.has(s.pomodoro.currentTaskId)
                ? { ...s.pomodoro, currentTaskId: null }
                : s.pomodoro
          }));
        writeThrough("clearCompletedTasks", async (writer) => {
          await writer.deleteTasks(doneIds);
          applyClear();
        });
      },

      /* 改名回传（档 C §6.1）：只推有远端语义的字段变更——title/dueAt/priority。
         纯 sortOrder（拖拽排序）不推：Todoist 无排序语义，推了只是浪费配额。
         upsertTask（镜像落盘）不经过这里，故不会把远端来的改动再推回去。 */
      updateTask: (id, patch) =>
        writeThrough("updateTask", async (writer) => {
          const t = await writer.updateTask(id, patch);
          if (t) {
            set((s) => ({ tasks: s.tasks.map((x) => (x.id === id ? t : x)) }));
            maybeQueueUpdate(id);
          }
        }),

      /* 镜像 upsert（docs/specs/todoist-mirror.md §4）：与三个兄弟动作不同，
         入参是整行——id 由镜像侧给定，Rust 侧 INSERT … ON CONFLICT DO UPDATE
         一次完成插入或覆写（不返回行），插入与更新共用这一条路径。
         为什么不用 writeThrough：它是 fire-and-forget，调用方拿不到写入结果；
         镜像落盘侧要按真实结果计数，且 local-wins 基线只能在成功时推进（失败
         仍推进会让本地行被误判为「用户改过」而永久跳过同步）。
         第十一轮审查 Q-7 的语义由 writer 承担：快照后端的 `upsertTask` **立即**
         整包落盘并如实回报成败（失败 reject），SQLite 侧则是落库返回——两条
         路径都是「写入成功才 resolve」。 */
      upsertTask: (task) => {
        const apply = () =>
          set((s) => {
            const i = s.tasks.findIndex((t) => t.id === task.id);
            if (i < 0) return { tasks: [...s.tasks, task] };
            const next = s.tasks.slice();
            next[i] = task;
            return { tasks: next };
          });
        return persistence.writer
          .upsertTask(task)
          .then(apply)
          .catch((err: unknown) => {
            reportPersistError("upsertTask")(err);
            throw err;
          });
      },

      reorderTasks: (orderedIds) => {
        const rank = new Map(orderedIds.map((id, i) => [id, i]));
        // 未参与排序的隐藏任务（筛选/截断下不可见）排到可见段之后，按原相对
        // 顺序续编号：此前它们保留旧 sortOrder，与可见段新编的 0..n-1 交错甚至
        // 并列，取消筛选后手动顺序错乱。
        const fullOrder = (tasks: Task[]) => {
          const hidden = tasks.filter((t) => !rank.has(t.id)).sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
          const hiddenRank = new Map(hidden.map((t, i) => [t.id, orderedIds.length + i]));
          return tasks.map((t) => ({ id: t.id, sortOrder: rank.get(t.id) ?? hiddenRank.get(t.id) ?? 0 }));
        };
        const applyRank = () => {
          const order = new Map(fullOrder(useAppStore.getState().tasks).map((x) => [x.id, x.sortOrder]));
          set((s) => ({ tasks: s.tasks.map((t) => ({ ...t, sortOrder: order.get(t.id) ?? t.sortOrder ?? 0 })) }));
        };
        writeThrough("reorderTasks", async (writer) => {
          await writer.reorderTasks(fullOrder(useAppStore.getState().tasks));
          applyRank();
        });
      },

      addDeadline: (title, dueAt, repeat) =>
        writeThrough("addDeadline", async (writer) => {
          const d = await writer.addDeadline(title, dueAt, repeat);
          // 幂等追加（同 addTask）：快照后端的 writer 已同步写进内存。
          set((s) => (s.deadlines.some((x) => x.id === d.id) ? {} : { deadlines: [...s.deadlines, d] }));
        }),

      toggleDeadline: (id) => {
        const cur = get().deadlines.find((d) => d.id === id);
        // W-049：未完成的周期 DDL 勾选 = 完成本期，滚动生成下一期（不标记完成）。
        if (cur && !cur.completed && cur.repeat && cur.repeat !== "none") {
          const next = advanceRepeatDue(cur.dueAt, cur.repeat);
          // A-9：未来到期的周期 DDL 勾选时 advanceRepeatDue 原值返回（due>now 不
          // 步进），若仍走 updateDeadline 会因 patch.dueAt!==undefined 触发
          // resetTiers——三档提醒被清空并连环补发，且什么都不完成。这里直接无操作。
          if (next === cur.dueAt) return;
          useAppStore.getState().updateDeadline(id, { dueAt: next });
          return;
        }
        writeThrough("toggleDeadline", async (writer) => {
          const d = await writer.toggleDeadline(id);
          if (d) set((s) => ({ deadlines: s.deadlines.map((x) => (x.id === id ? d : x)) }));
        });
      },

      deleteDeadline: (id) => {
        if (hydrating) hydrationTombstones.deadlines.add(id);
        const applyRemoval = () => set((s) => ({ deadlines: s.deadlines.filter((d) => d.id !== id) }));
        writeThrough("deleteDeadline", async (writer) => {
          await writer.deleteDeadline(id);
          applyRemoval();
        });
      },

      markDeadlineNotified: (id) => {
        const applyMark = () =>
          set((s) => ({ deadlines: s.deadlines.map((d) => (d.id === id ? { ...d, notified: true } : d)) }));
        writeThrough("markDeadlineNotified", async (writer) => {
          await writer.markDeadlineNotified(id);
          applyMark();
        });
      },

      updateDeadline: (id, patch) => {
        // 截止时间变化后重置提醒档位，重新走多档提醒链。
        const resetTiers = patch.dueAt !== undefined;
        writeThrough("updateDeadline", async (writer) => {
          const d = await writer.updateDeadline(id, patch, resetTiers);
          if (d) set((s) => ({ deadlines: s.deadlines.map((x) => (x.id === id ? d : x)) }));
        });
      },

      setDeadlineTiers: (id, tiers) => {
        // A-14：先本地乐观置位，下一轮提醒 effect 立即看到已发档位、不再重复
        // 触发同档；写入失败时回滚到旧值并 reject，供调用方做 in-flight 防重与
        // 重试上限，杜绝 30s 无限连发。
        const prev = get().deadlines.find((d) => d.id === id)?.notifiedTiers ?? [];
        set((s) => ({ deadlines: s.deadlines.map((d) => (d.id === id ? { ...d, notifiedTiers: tiers } : d)) }));
        /* 整快照语义：这一笔在浏览器模式是**立即**整包落盘（提醒档位丢了
           会连锁补发，不能等 400ms 防抖）。SQLite 后端下它是 no-op（行级写已
           落库），两种后端共用这一行。 */
        void persistSnapshot(get());
        return persistence.writer.setDeadlineNotifiedTiers(id, tiers).catch((err: unknown) => {
          const cur = get().deadlines.find((d) => d.id === id)?.notifiedTiers;
          if (cur && cur.join(",") === tiers.join(",")) {
            set((s) => ({ deadlines: s.deadlines.map((d) => (d.id === id ? { ...d, notifiedTiers: prev } : d)) }));
          }
          reportPersistError("setDeadlineTiers")(err);
          throw err;
        });
      },

      /* 番茄控制态（R2-8）：实现整块在 `lib/focus/pomodoro-actions`，这里只是
         把同一批动作挂到 store 上——读写经 ctx 注入（避免 store ⇄ lib 的初始化
         环），既有调用点 `get().togglePomodoro()` 之类的语义完全不变。 */
      setPomodoroMode: pomodoroCtl.setMode,
      setPomodoroTimerMode: pomodoroCtl.setTimerMode,
      selectPomodoroEvent: pomodoroCtl.selectEvent,
      setPomodoroConfig: pomodoroCtl.setConfig,
      adjustPomodoro: pomodoroCtl.adjust,
      clearAwaitingActivity: pomodoroCtl.clearAwaiting,
      togglePomodoro: pomodoroCtl.toggle,
      resetPomodoro: pomodoroCtl.reset,
      tickPomodoro: pomodoroCtl.tick,
      interruptPomodoro: pomodoroCtl.interrupt,
      stopCountupFocus: pomodoroCtl.stopCountup,

      importData: async (raw) => {
        let imported: BackupDocumentData;
        try {
          imported = await jsonBackupService.importJson(raw);
        } catch (err) {
          reportPersistError("importData")(err);
          return false;
        }
        // 导出时若番茄钟正在运行，快照里 isRunning 为 true；导入后走秒依赖的
        // 模块级墙钟锚点并未重建——UI 显示"运行中"却永远冻结、也永不完成。
        // 一律以"暂停在导出时刻的剩余"落地，并清掉本窗口可能残留的旧锚点。
        // 文档不带番茄钟运行态时（手工裁剪/只含核心数据）沿用本地剩余值，
        // 同样落到暂停态：不留一个与导入后历史不一致的运行中计时。
        const importedPomodoro = { ...(imported.pomodoro ?? get().pomodoro), isRunning: false };
        const backupSessions = imported.sessions ?? [];
        const backupInterruptions = imported.interruptions ?? [];
        /* persist-first（本文件头注释的协议）：先落盘成功再提交内存。
           P1-07：主提交收口为**一个** Rust 事务
           （`import_core_data_merge_history`：tasks/deadlines 整表替换 +
           sessions/interruptions 按并集补插）。此前是「replaceCoreDataKeep-
           Sessions → mergeSessions → mergeInterruptions」三条独立事务：
           第 2/3 步失败时第 1 步已提交，库已是「任务已换、历史没补」，
           前端却返回 false 让用户以为什么都没发生；内存若随之回滚，下一次
           整表写回还会把任务也带回旧值，两种半态混在一起。
           现在失败 = 整事务回滚 = 库没动，因此「内存保持旧值 + 返回 false」
           才真正成立。
           注：本函数的 `kind` 分支保留是**整表/整包（快照）语义**，不是行级写
           ——导入换的是整份任务表 + 历史并集，端口 writer 没有也不该有这种
           能力；浏览器模式对应的动作用「内存整包替换 + 整包落盘」（下方
           persistSnapshot，日志键与主状态键一并写入）完成。 */
        if (persistence.kind === "sqlite") {
          try {
            await sqliteRepo.importCoreDataMergeHistory({
              tasks: imported.tasks,
              deadlines: imported.deadlines,
              sessions: backupSessions,
              interruptions: backupInterruptions
            });
          } catch (err) {
            reportPersistError("importData")(err);
            return false;
          }
        }
        /* 以下全是「已提交」之后的辅助步骤：任何失败都不得让导入结果变成
           false（否则用户会重试一次已经成功的导入）。 */
        let sessions = get().sessions;
        let interruptions = get().interruptions;
        if (persistence.kind === "sqlite") {
          /* 库是权威副本（并集不删行），直接重读最新 N 条作为内存态——
             导入是低频操作，一次 list 的代价远小于「内存另算一份合并结果」
             与库漂移的风险。读失败只是一次刷新失败：库已新，不能把内存
             回滚成导入前的值（那会让 UI 显示与库长期不一致）。 */
          try {
            sessions = await sqliteRepo.listSessions(SESSIONS_CAP);
            interruptions = await sqliteRepo.listInterruptions(INTERRUPTIONS_CAP);
          } catch (err) {
            reportPersistError("importData:reload")(err);
          }
          /* T-12（第三轮审查修复）：恢复/导入暂停期间不写一次性快照键
             （N-13 口径：旧番茄钟快照不得盖回刚导入的数据）。 */
          if (!isPersistSuspended()) {
            try {
              localStorage.setItem(POMODORO_SNAPSHOT_KEY, JSON.stringify(importedPomodoro));
            } catch (err) {
              // best-effort：下次启动会按默认态重建，不改变导入结果。
              console.warn("[importData] pomodoro snapshot write failed", err);
            }
          }
        } else {
          // 浏览器模式：没有库可读，按与 Rust 同口径的并集合并内存。
          sessions = (() => {
            if (backupSessions.length === 0) return get().sessions;
            const seen = new Set(get().sessions.map((s) => s.id));
            const fresh = backupSessions.filter((s) => !seen.has(s.id));
            return appendSessions(get().sessions, fresh);
          })();
          interruptions = (() => {
            if (backupInterruptions.length === 0) return get().interruptions;
            // N-15：身份与库一致（起止 + 原因三元组，此前缺 reason）。
            const fresh = backupInterruptions.filter((i) => !hasInterruption(get().interruptions, i));
            return appendInterruptions(get().interruptions, fresh);
          })();
        }
        /* FS-4（第八轮审查）：暂停中导入时段的六个残值此前只清两个——
           陈旧 pausedAt/segmentAdjustSeconds 会随 getPomodoroSyncSnapshot()
           广播到对端，hasFocusSegmentAnchor() 因残值返真、pausedMidFocus
           启发式放行「记录中断」死按钮（interrupt 的段开始时刻为空的守卫
           直接 return），或接收窗纪元更高时整包拒收造成两窗态分歧。
           与 resetPomodoro 的清残值口径对齐（同一个 clear()）。 */
        focusSegment.clear();
        set({
          tasks: imported.tasks,
          deadlines: imported.deadlines,
          pomodoro: importedPomodoro,
          sessions,
          interruptions
        });
        /* 浏览器模式真的落盘（主状态 + 会话日志；日志键不在 AppStateSchema
           里，只有整包出口会写）；sqlite 模式下它是 no-op（数据已在主事务
           里），保留调用只为两种模式同一出口。 */
        try {
          void persistSnapshot(get()).catch(reportPersistError("importData:persist"));
        } catch (err) {
          reportPersistError("importData:persist")(err);
        }
        return true;
      },

      importTasksCsv: async (raw) => {
        try {
          const imported = parseTasksCsv(raw);
          if (imported.length === 0) return false;
          const s = get();
          const existing = new Set(s.tasks.map((t) => t.id));
          const fresh = imported.filter((t) => !existing.has(t.id));
          const tasks = [...s.tasks, ...fresh];
          // persist-first：先整表写回 SQLite 再提交内存（见 importData）。
          // `kind` 分支是整表替换（快照语义），不是行级写；浏览器模式由下一行
          // 的整包落盘承担。
          if (persistence.kind === "sqlite") {
            await sqliteRepo.replaceCoreDataKeepSessions({ tasks, deadlines: s.deadlines });
          }
          set({ tasks });
          void persistSnapshot(get());
          return true;
        } catch (err) {
          reportPersistError("importTasksCsv")(err);
          return false;
        }
      },

      importDeadlinesCsv: async (raw) => {
        try {
          const imported = parseDeadlinesCsv(raw);
          if (imported.length === 0) return false;
          const s = get();
          const existing = new Set(s.deadlines.map((d) => d.id));
          const fresh = imported.filter((d) => !existing.has(d.id));
          const deadlines = [...s.deadlines, ...fresh];
          // persist-first：先整表写回 SQLite 再提交内存（见 importData）。
          // `kind` 分支是整表替换（快照语义），不是行级写；浏览器模式由下一行
          // 的整包落盘承担。
          if (persistence.kind === "sqlite") {
            await sqliteRepo.replaceCoreDataKeepSessions({ tasks: s.tasks, deadlines });
          }
          set({ deadlines });
          void persistSnapshot(get());
          return true;
        } catch (err) {
          reportPersistError("importDeadlinesCsv")(err);
          return false;
        }
      }
    };
  })
);

// 浏览器模式下会话/中断落**独立键**（它们不在 AppStateSchema 里）：schema 保持
// 稳定，日志增量增长（完整导出仍走备份/导入）。键的读写两端都在
// lib/persistence/local-storage.ts（loadLogEntries / saveLogSnapshot），本文件
// 只管写入时机。
//
// 写入带 400ms 尾随防抖：拖拽排序 / CSV 导入 / 连续勾选会在短时间内触发
// 若干次变更，逐次全量 JSON.stringify + localStorage.setItem + 建份 JSON
// 备份是同步阻塞主线程的；合并成静默期后的一次写入。页面隐藏或关闭时
// 立即冲刷，保证最后一批变更不丢。
const PERSIST_DEBOUNCE_MS = 400;

/* 防抖、持久化闸门与 pagehide 冲刷统一由共享写入器承担：此前 pagehide 的
   直接冲刷不查闸门，恢复/导入期间切窗会把旧内存态写回 LS 并建备份。
   写入内容全部交给唯一的整包出口 `persistSnapshot`（非快照后端在它内部
   直接返回，SQLite 的持久化全部走端口 writer 的行级命令）。 */
const persistWriter = createDebouncedWriter({
  delayMs: PERSIST_DEBOUNCE_MS,
  // Read the FULL current state — the selector only decides WHEN this runs.
  run: async () => {
    await persistSnapshot(useAppStore.getState());
  },
  onError: (err) => console.error("[persist] flush failed:", err)
});

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => {
    void persistWriter.flush();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") void persistWriter.flush();
  });
}

/**
 * 把行级写的内存访问点交给 localStorage 适配器的快照 writer。
 *
 * 快照后端没有行级命令，一行写只能是「读当前内存行 → 算新行 → 写回内存 →
 * 排一次整包落盘」。适配器不能反向 import 本模块（app-store → persistence →
 * app-store 的初始化环会命中 `localStorageAdapter` 的 TDZ），所以由这里注入。
 *
 * 约定：
 *  - `readRows`/`applyRows` 必须**同步**（浏览器的可观察行为依赖这一点：
 *    动作返回后立刻能读到新状态，同一轮事件里的后续动作看到前一笔的结果）；
 *  - `applyRows` 只动行本身，Todoist 回传、水合墓碑等副作用仍留在 store 的
 *    行级写回调里（那条回调在快照后端会被幂等地再跑一遍，副作用只执行一次）；
 *  - `requestFlush` 复用既有的 400ms 防抖写入器，落盘时机与收口前完全一致。
 */
function applySnapshotRows(delta: SnapshotRowsDelta): void {
  useAppStore.setState((s) => {
    const next: Partial<Store> = {};
    if (delta.tasks?.length || delta.removedTaskIds?.length) {
      const removed = new Set(delta.removedTaskIds ?? []);
      let tasks = removed.size > 0 ? s.tasks.filter((t) => !removed.has(t.id)) : s.tasks;
      if (delta.tasks?.length) {
        // 按 id 覆写：已有行保持原位（拖拽排序后内存顺序不抖动），新行追加。
        const byId = new Map(tasks.map((t) => [t.id, t]));
        for (const row of delta.tasks) byId.set(row.id, row);
        tasks = [...byId.values()];
      }
      next.tasks = tasks;
    }
    if (delta.deadlines?.length || delta.removedDeadlineIds?.length) {
      const removed = new Set(delta.removedDeadlineIds ?? []);
      let deadlines = removed.size > 0 ? s.deadlines.filter((d) => !removed.has(d.id)) : s.deadlines;
      if (delta.deadlines?.length) {
        const byId = new Map(deadlines.map((d) => [d.id, d]));
        for (const row of delta.deadlines) byId.set(row.id, row);
        deadlines = [...byId.values()];
      }
      next.deadlines = deadlines;
    }
    // 会话 / 中断：按各自身份去重后追加（重复调用不产生重复行）。上限仍由
    // focus-ledger 的 append* 统一裁剪。
    if (delta.session && !hasSession(s.sessions, delta.session.id)) {
      next.sessions = appendSession(s.sessions, delta.session);
    }
    if (delta.interruption && !hasInterruption(s.interruptions, delta.interruption)) {
      next.interruptions = appendInterruption(s.interruptions, delta.interruption);
    }
    return next;
  });
}

bindSnapshotWriterHost({
  readRows: () => {
    const s = useAppStore.getState();
    return { tasks: s.tasks, deadlines: s.deadlines };
  },
  applyRows: applySnapshotRows,
  requestFlush: () => persistWriter.schedule(),
  flushNow: () => persistSnapshot(useAppStore.getState())
});

useAppStore.subscribe(
  // Select only the fields that represent durable business data. Excluding the
  // volatile `pomodoro` object (a fresh reference every 1s tick) means the
  // listener no longer JSON.stringify + localStorage-save + createBackup on
  // every pomodoro second — only when tasks/deadlines/sessions/interruptions
  // actually change. (Sessions/interruptions are the persisted pomodoro record.)
  (state) => ({
    tasks: state.tasks,
    deadlines: state.deadlines,
    sessions: state.sessions,
    interruptions: state.interruptions
  }),
  () => {
    if (persistence.kind !== "localStorage") return;
    persistWriter.schedule();
  },
  // Use shallow equality so the listener fires only when the selected fields
  // actually change (not on every 1-second pomodoro tick that only touches
  // `elapsed`/`remaining` — those are outside the selector).
  { equalityFn: shallow }
);

// A-15：仅当用户「设置类」瞬态字段实际变化时（选择任务/事件、切换模式、
// 累积轮次）才写快照，忽略每秒的 remainingSeconds/isRunning 跳动。
useAppStore.subscribe(
  (state) => ({
    mode: state.pomodoro.mode,
    timerMode: state.pomodoro.timerMode,
    focusTimerMode: state.pomodoro.focusTimerMode,
    completedFocusSessions: state.pomodoro.completedFocusSessions,
    currentTaskId: state.pomodoro.currentTaskId,
    currentEventLabel: state.pomodoro.currentEventLabel
  }),
  (snap) => {
    /* T-12（第三轮审查修复）：闸门只挡「写共享 LS」——快照值已随 store 的
       set 进入内存（writePomodoroLiveSnapshot 同款早退口径），恢复备份进行
       中跳过落盘（恢复以 reload 收尾，新内存态接管）。 */
    if (isPersistSuspended()) return;
    try {
      localStorage.setItem(POMODORO_STATE_KEY, JSON.stringify(snap));
    } catch {
      // best-effort
    }
  },
  { equalityFn: shallow }
);

/**
 * 导入后写入、下次启动消费的番茄钟一次性快照。SQLite 的
 * replaceCoreData 不含 pomodoro 状态（计时态本就按会话落库），导入若只
 * 改内存，重启后导入的番茄钟进度即丢失；写一份一次性快照，hydrate 时
 * 读取并清除，避免陈旧状态在后续启动被反复复活。
 */

/**
 * 从活动持久化后端水合 store（启动时调用一次）。
 * Tauri 环境：先跑一次性 localStorage→SQLite 迁移，再读任务/截止/会话/
 * 打断，并触发每日滚动备份（镜像先同步，补齐便签等盲区）。合并语义：
 * 水合窗口内用户操作后的本地状态在 id 冲突时获胜、tombstone 剔除已删
 * （A-5），慢水合期间已启动的计时不被覆盖。
 *
 * @returns 水合完成后 resolve；失败仅记日志（界面以默认状态放行）。
 * @throws 无。
 */
/** F-4：每窗口水合一次的门——main.tsx 启动一次、cross-window 监听就绪的
 *  启动期兜底再一次，幂等但双倍 IPC/IO（全量重读 + 主窗重复
 *  flushMirrorSync+createBackup）。失败时复位允许兜底路径重试。 */
let hydratedOnce = false;

export async function hydrateApp(): Promise<void> {
  if (hydratedOnce) return;
  hydratedOnce = true;
  hydrating = true;
  hydrationTombstones.tasks.clear();
  hydrationTombstones.deadlines.clear();
  try {
    persistence = resolvePersistenceAdapter();
    let loaded: RestoredAppState | null = null;
    let sessions: PomodoroSessionRecord[] = [];
    let interruptions: PomodoroInterruption[] = [];
    if (persistence.kind === "sqlite") {
      // 单例职责（与 tick/通知/托盘同一约定）：一次性迁移与每日备份只由主
      // 小组件窗（现存 widget-* 中槽位最小者，见 lib/tauri.resolvePrimaryWidget）
      // 执行。此前 settings / 各屏 widget-N 每个窗口都跑一遍：迁移
      // 并发双跑有重复插入风险，镜像 flush + createBackup 也 ×N。非主窗口在读库
      // 前短暂等迁移 flag（localStorage 各窗口共享），避免读到迁移前的空表。
      // 先 await 标记取回：缓存未就绪时乐观值（旧写死 widget-0 的口径）会在
      // 没有 slot 0 的机器上误判为非主窗，静默跳过迁移/备份。
      await resolvePrimaryWidget();
      const primary = isPrimaryWidgetWindow();
      if (primary) await migrateLocalStorageToSqlite();
      else await waitForMigration(1500);
      // 任务 / 截止 / 会话 / 中断的 fan-out 现在由适配器承担（limit 下推、
      // 截尾仍在其内部），水合只跨一次端口；四路查询在适配器内并行。
      loaded = await persistence.load();
      // Daily rolling auto-backup (Rust side dedups per-day and prunes old files).
      // The localStorage mirror is synced FIRST so notes/habits/bookmarks/widget
      // configs ride along in the backup file instead of being a blind spot.
      if (flags.autoBackup && primary) {
        // P2-4（对齐 tray-events 口径）：mirror 失败不备份——.finally 链序下
        // createBackup 无论如何都会执行，产出缺便签/习惯/书签的「盲区备份」
        // 且用户毫无感知。改为成功路径才续 backup；失败走 reportPersistError。
        flushMirrorSync()
          .then(() => sqliteRepo.createBackup())
          .catch(reportPersistError("autoBackup"));
      }
    } else {
      loaded = await persistence.load();
    }
    sessions = loaded?.sessions ?? [];
    interruptions = loaded?.interruptions ?? [];
    // P2（崩溃窗口恢复）：完成段去重标记**先于**写入落地——「标记已写、
    // 记录未落库」之间崩溃会让该段永久消失（标记存活着，重放也只会被判
    // 重复）。启动时按暂存负载对账：库里没有对应 id 的标记负载补写回
    // （mergeLedger 以记录身份去重，与内存/后续同步的重复无害；标记保留继续挡
    // 跨窗重复）。
    {
      const pending = readPendingPayloads<PomodoroSessionRecord>(POMO_SEG_DONE_KEY_PREFIX);
      if (pending.length > 0) {
        const known = new Set(sessions.map((s) => s.id));
        for (const { payload } of pending) {
          if (!payload || typeof payload.id !== "string" || known.has(payload.id)) continue;
          persistRow("addSession", (writer) => writer.addSession(payload));
          sessions = [...sessions, payload];
        }
      }
    }
    // C-2：中断记录的崩溃窗口对账（会话侧 readPendingPayloads 的对位）——
    // 「标记先行、addInterruption 未行」之间崩溃的记录按三元组键补写；
    // 已落库的（水合快照含同键行）跳过，标记保留继续防重放。
    // ZF-5（备案）：「已在库」判定受 300 条水合截尾窗限制——标记存活期内
    // 库中同键行需滑出最近 300 条（同日再产生 300+ 条更新中断）才会误判
    // 补写重复行，自愈于下次水合可见双行后跳过；触发概率可忽略，改定向
    // SQL 存在性查询的收益不抵 hydrate 热路径复杂度。会话侧（500 窗）同款。
    // 2026-11-05：writer 必选后这里不再分后端——快照后端的 writer 按身份去重
    // 应用到内存并排一次整包落盘，与 SQLite 侧补写同一条路径。
    {
      const pendingInterruptions = readPendingPayloads<PomodoroInterruption>(POMO_INT_LOG_KEY_PREFIX);
      for (const { payload } of pendingInterruptions) {
        if (!payload || typeof payload.startedAt !== "string" || typeof payload.reason !== "string") continue;
        if (hasInterruption(interruptions, payload)) continue;
        persistRow("addInterruption", (writer) => writer.addInterruption(payload));
        interruptions = [...interruptions, payload];
      }
    }
    // 若用户在慢速 hydration 完成前已手动启动计时，则不覆盖其运行状态，
    // 避免静默取消正在进行的专注会话。
    const current = useAppStore.getState();
    const isRunning = current.pomodoro?.isRunning ?? false;
    // A-5 水合合并：本地（hydration 窗口内用户操作后的较新状态）在 id 冲突时
    // 获胜，库中快照只补齐本地不存在的 id；被 tombstone 标记的 id（窗口内已删）
    // 从库快照中剔除，避免删除复活。默认空列表场景下 local 为空，等价于整包采纳。
    const mergeById = <T extends { id: string }>(local: T[], remote: T[], tombstones: Set<string>): T[] => {
      const localIds = new Set(local.map((x) => x.id));
      const out = local.slice();
      for (const r of remote) {
        if (tombstones.has(r.id) || localIds.has(r.id)) continue;
        out.push(r);
      }
      return out;
    };
    let importedPomodoro: AppState["pomodoro"] | undefined;
    try {
      const snap = localStorage.getItem(POMODORO_SNAPSHOT_KEY);
      if (snap) {
        localStorage.removeItem(POMODORO_SNAPSHOT_KEY);
        const parsed = JSON.parse(snap);
        if (parsed && typeof parsed === "object") importedPomodoro = parsed as AppState["pomodoro"];
      }
    } catch {
      // best-effort
    }
    // 字段级合并：只覆写水合真正提供的字段。此前 `...defaults` 整包铺底会把
    // 水合窗口内的其他状态（pomodoroConfig 修改、pomodoroCompletedSeq 完成信号等）
    // 打回模块加载期的默认值——A-5 的 tombstone 只保护了 tasks/deadlines。
    // 注意 current 是本轮 await 之后的最新快照（上方 getState），不是入口时的。
    // 会话/中断记录同理：水合窗口（非主窗口最长可空等 1.5s）内用户完成或中断的
    // 段已 append 进内存，此前被库快照无条件顶掉——SQLite 模式只是本次运行统计
    // 不显示，localStorage 模式随后的防抖落盘会用被覆盖后的列表写回日志键，
    // 真正丢失。以库快照为底、补上内存里库中没有的记录，再按上限截尾。
    // 身份（会话 id / 中断起止+原因）与上限由 focus-ledger 私有持有。
    const ledger = mergeLedger(
      { sessions, interruptions },
      { sessions: current.sessions, interruptions: current.interruptions }
    );
    // sync-gate 门控（与 hydrateSettingsFromDb 同口径）：晚到水合是「远端数据
    // 落地」，不过闸会被 sync:app 订阅当成本地编辑——stampRowEdits 整表盖新
    // 时间戳后广播，其他已水合窗口按 ts 仲裁把陈旧行当最新值采纳（P1 回滚）。
    withRemoteApply(() => {
      // P0-1 配套：pomodoro 通道此前没有 isRemoteApplying 门闩，水合重建的
      // pomodoro 对象会被订阅当「本地控制变更」广播出去（详见 cross-window）；
      // 同时水合本身也不得整包替换**已落地的远端快照**（此前仅保留 isRunning，
      // mode/remaining/锚点全被 LS 旧值顶掉）。显式导入快照仍最高优先。
      const hydratedPomodoro = importedPomodoro
        ? { ...importedPomodoro, isRunning: false }
        : pomodoroCtl.hasAppliedRemote()
          ? current.pomodoro
          : { ...defaults.pomodoro, ...loaded?.pomodoro, isRunning };
      useAppStore.setState({
        tasks: mergeById(current.tasks, loaded?.tasks ?? [], hydrationTombstones.tasks),
        deadlines: mergeById(current.deadlines, loaded?.deadlines ?? [], hydrationTombstones.deadlines),
        sessions: ledger.sessions,
        interruptions: ledger.interruptions,
        pomodoro: hydratedPomodoro
      });
    });
  } catch (err) {
    // F-4：异常路径复位水合门，允许 cross-window 监听就绪的兜底路径重试。
    hydratedOnce = false;
    throw err;
  } finally {
    hydrating = false;
  }
}

export type { Task, Deadline, PomodoroState };
