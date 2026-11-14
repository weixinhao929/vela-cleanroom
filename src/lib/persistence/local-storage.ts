import type { PomodoroInterruption, PomodoroSessionRecord } from "../../domain/pomodoro";
import type { AppState, Deadline, Task } from "../../domain/schemas";
import type {
  LocalStorageExtras,
  PersistenceAdapter,
  PersistenceWriter,
  RestoredAppState
} from "../../ports/persistence";
import { pushAppToast } from "../../components/ToastHost";
import { t } from "../../i18n-lite";
import { trimInterruptions, trimSessions } from "../../domain/focus-ledger";
import { pruneCorruptQuarantineCopies } from "../quarantine-prune";
import { createQuotaToastOnce, QUOTA_TOAST_TEXT } from "../quota-toast";
import { LEGACY_LOG_KEY, LEGACY_STATE_KEY } from "../storage-keys";

const STORAGE_KEY = LEGACY_STATE_KEY;

/** 浏览器模式的会话/中断日志（独立键，不进 AppStateSchema）。 */
function loadLogEntries(): { sessions: PomodoroSessionRecord[]; interruptions: PomodoroInterruption[] } {
  try {
    const raw = localStorage.getItem(LEGACY_LOG_KEY);
    if (!raw) return { sessions: [], interruptions: [] };
    const parsed = JSON.parse(raw) as { sessions?: PomodoroSessionRecord[]; interruptions?: PomodoroInterruption[] };
    return {
      sessions: trimSessions(Array.isArray(parsed.sessions) ? parsed.sessions : []),
      interruptions: trimInterruptions(Array.isArray(parsed.interruptions) ? parsed.interruptions : [])
    };
  } catch {
    return { sessions: [], interruptions: [] };
  }
}

/**
 * 整键写回会话/中断日志（与 {@link loadLogEntries} 同一形状，读写对称）。
 *
 * 失败**抛出**（配额溢出等）：调用方是整包落盘出口
 * （lib/persistence/snapshot.ts），由它把「日志没写进去」并进返回值并上报，
 * 而不是像备份那样静默——日志正是重启后回读专注历史的那份数据。
 */
export function saveLogSnapshot(state: Pick<AppState, "sessions" | "interruptions">): void {
  localStorage.setItem(
    LEGACY_LOG_KEY,
    JSON.stringify({ sessions: state.sessions ?? [], interruptions: state.interruptions ?? [] })
  );
}

function emptyRestored(log: ReturnType<typeof loadLogEntries>): RestoredAppState | null {
  if (log.sessions.length === 0 && log.interruptions.length === 0) return null;
  return { tasks: [], deadlines: [], ...log };
}
/** 配额首报锁存（共享实现，见 lib/quota-toast；本写路径独立一个实例）。 */
const quotaToast = createQuotaToastOnce();

/** 快照后端的两类「行」：tasks / deadlines（会话与中断另走增量追加，见下）。 */
export interface SnapshotRows {
  tasks: Task[];
  deadlines: Deadline[];
}

/**
 * 一笔行级写落成的内存变更。按 id 覆写 / 按 id 删除；会话与中断按各自的
 * 身份去重（会话 id、中断起止+原因三元组），重复应用不产生重复行。
 */
export interface SnapshotRowsDelta {
  /** 插入或按 id 覆写（已有行保持原位，新行追加到末尾）。 */
  tasks?: Task[];
  deadlines?: Deadline[];
  /** 按 id 删除（不存在的 id 是 no-op）。 */
  removedTaskIds?: string[];
  removedDeadlineIds?: string[];
  /** 追加一条会话记录（同 id 已在内存时跳过）。 */
  session?: PomodoroSessionRecord;
  /** 追加一条中断记录（同一身份已在内存时跳过）。 */
  interruption?: PomodoroInterruption;
}

/**
 * 快照 writer 的内存访问点（由 app store 在模块初始化时注册，见
 * `bindSnapshotWriterHost`）。
 *
 * 为什么需要它：快照后端没有行级命令，行级写只能是「读当前内存行 → 算新行
 * → 写回内存 → 排一次整包落盘」。三件事分别需要读内存、写内存、触发既有
 * 防抖写入器——适配器不能反向 import store（会形成 app-store → persistence
 * → app-store 的初始化环并命中 `localStorageAdapter` 的 TDZ），所以由 store
 * 把这三个动作注入进来。
 */
export interface SnapshotWriterHost {
  /** 读取当前内存行（含尚未落盘的防抖待写——内存才是事实源）。 */
  readRows(): SnapshotRows;
  /** 把行级写同步应用到内存；随后的落盘仍由防抖写入器（400ms）承担。 */
  applyRows(delta: SnapshotRowsDelta): void;
  /** 请求一次既有的防抖整快照落盘（时机不变：合并窗口内只落最后一次）。 */
  requestFlush(): void;
  /** 立即整包落盘并如实返回是否成功（需要「真的写进去了」的调用方）。 */
  flushNow(): Promise<boolean>;
}

let host: SnapshotWriterHost | null = null;

/**
 * 注册快照 writer 的内存访问点（`null` = 解绑，供测试隔离）。
 *
 * 必须在 store 模块初始化时调用一次；未注册时任何行级写都直接抛错——宁可
 * 明确失败，也不要静默把用户数据只留在内存里。
 */
export function bindSnapshotWriterHost(next: SnapshotWriterHost | null): void {
  host = next;
}

function requireHost(): SnapshotWriterHost {
  if (!host) {
    throw new Error("[persistence] snapshot writer host is not bound; call bindSnapshotWriterHost() at store init");
  }
  return host;
}

/** 手动排序的新行排到末尾（与 `sqliteRepo.addTask` / Rust `TaskRepo::add` 同语义）。 */
function nextSortOrder(tasks: Task[]): number {
  return tasks.reduce((max, row) => Math.max(max, typeof row.sortOrder === "number" ? row.sortOrder : -1), -1) + 1;
}

/**
 * 快照型行级 writer：浏览器降级模式的行级写能力。
 *
 * 每个方法与 SQLite 侧同签名、同返回值形状、同幂等口径，但实现是「读改写
 * 内存行 + 排一次整包落盘」：
 *  - 写**同步**落到内存：浏览器模式的既有可观察行为（动作返回后立刻能读到
 *    新状态、同一轮事件里的后续动作看到前一笔的结果）因此保持不变；
 *  - 落盘时机不变：仍由 store 的防抖写入器（400ms 尾随 + pagehide 冲刷）
 *    写整包，行级写本身不触发任何额外 IO；
 *  - `upsertTask` 例外：镜像落盘侧要按**真实结果**推进 local-wins 基线
 *    （第十一轮审查 Q-7），所以它立即整包落盘并把失败如实抛回。
 */
const snapshotWriter: PersistenceWriter = {
  async addTask(title, extra) {
    const h = requireHost();
    const row: Task = {
      id: crypto.randomUUID(),
      title,
      completed: false,
      createdAt: new Date().toISOString(),
      dueAt: extra?.dueAt ?? "",
      priority: extra?.priority ?? 0,
      tags: extra?.tags ?? [],
      sortOrder: nextSortOrder(h.readRows().tasks)
    };
    h.applyRows({ tasks: [row] });
    h.requestFlush();
    return row;
  },

  async upsertTask(task) {
    const h = requireHost();
    h.applyRows({ tasks: [task] });
    h.requestFlush();
    // 快照后端没有「行级提交」这一步：立即整包落盘并如实回报结果，调用方
    // （ingest-writer::writeTasks）据此计 written / 推进 local-wins 基线。
    if (!(await h.flushNow())) throw new Error("localStorage 落盘失败（配额或隐私模式）");
  },

  async toggleTask(id) {
    const h = requireHost();
    const row = h.readRows().tasks.find((x) => x.id === id);
    if (!row) return null;
    const next: Task = { ...row, completed: !row.completed };
    h.applyRows({ tasks: [next] });
    h.requestFlush();
    return next;
  },

  async deleteTask(id) {
    const h = requireHost();
    h.applyRows({ removedTaskIds: [id] });
    h.requestFlush();
  },

  async deleteTasks(ids) {
    if (ids.length === 0) return;
    const h = requireHost();
    h.applyRows({ removedTaskIds: ids });
    h.requestFlush();
  },

  async reorderTasks(pairs) {
    if (pairs.length === 0) return;
    const h = requireHost();
    const rank = new Map(pairs.map((p) => [p.id, p.sortOrder]));
    // 只覆写排序字段：整行覆写会用调用方算 rank 时的旧快照盖掉在途的其它字段
    // （响应式行更新），与 SQLite 侧 `reorder_tasks` 只动 sort_order 一致。
    const rows = h
      .readRows()
      .tasks.filter((row) => rank.has(row.id))
      .map((row) => ({ ...row, sortOrder: rank.get(row.id) as number }));
    if (rows.length === 0) return;
    h.applyRows({ tasks: rows });
    h.requestFlush();
  },

  async updateTask(id, patch) {
    const h = requireHost();
    const row = h.readRows().tasks.find((x) => x.id === id);
    if (!row) return null;
    const next: Task = {
      ...row,
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.dueAt !== undefined ? { dueAt: patch.dueAt } : {}),
      ...(patch.priority !== undefined ? { priority: patch.priority } : {}),
      ...(patch.tags !== undefined ? { tags: patch.tags } : {}),
      ...(patch.sortOrder !== undefined ? { sortOrder: patch.sortOrder } : {})
    };
    h.applyRows({ tasks: [next] });
    h.requestFlush();
    return next;
  },

  async addDeadline(title, dueAt, repeat) {
    const h = requireHost();
    const row: Deadline = {
      id: crypto.randomUUID(),
      title,
      dueAt,
      notified: false,
      completed: false,
      notifiedTiers: [],
      repeat: repeat ?? "none"
    };
    h.applyRows({ deadlines: [row] });
    h.requestFlush();
    return row;
  },

  async deleteDeadline(id) {
    const h = requireHost();
    h.applyRows({ removedDeadlineIds: [id] });
    h.requestFlush();
  },

  async toggleDeadline(id) {
    const h = requireHost();
    const row = h.readRows().deadlines.find((x) => x.id === id);
    if (!row) return null;
    const next: Deadline = { ...row, completed: !row.completed };
    h.applyRows({ deadlines: [next] });
    h.requestFlush();
    return next;
  },

  async markDeadlineNotified(id) {
    const h = requireHost();
    const row = h.readRows().deadlines.find((x) => x.id === id);
    if (!row) return;
    h.applyRows({ deadlines: [{ ...row, notified: true }] });
    h.requestFlush();
  },

  async setDeadlineNotifiedTiers(id, tiers) {
    const h = requireHost();
    const row = h.readRows().deadlines.find((x) => x.id === id);
    if (!row) return;
    h.applyRows({ deadlines: [{ ...row, notifiedTiers: tiers }] });
    h.requestFlush();
  },

  async updateDeadline(id, patch, resetTiers) {
    const h = requireHost();
    const row = h.readRows().deadlines.find((x) => x.id === id);
    if (!row) return null;
    // 截止时间变化后清空已发档位（与 SQLite 侧 `resetTiers` 同口径）。
    const next: Deadline = {
      ...row,
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.dueAt !== undefined ? { dueAt: patch.dueAt } : {}),
      ...(patch.repeat !== undefined ? { repeat: patch.repeat } : {}),
      ...(resetTiers ? { notifiedTiers: [], notified: false } : {})
    };
    h.applyRows({ deadlines: [next] });
    h.requestFlush();
    return next;
  },

  /* 会话 / 中断：调用方（store 的完成/中断结算）已先写内存再调 writer，这里
     按各自身份去重后追加以覆盖「重放 / 水合补写」路径，重复调用不产生重复行
     （与 SQLite 侧按主键 / 三元组去重同口径）。 */
  async addSession(record) {
    const h = requireHost();
    h.applyRows({ session: record });
    h.requestFlush();
  },

  async addInterruption(record) {
    const h = requireHost();
    h.applyRows({ interruption: record });
    h.requestFlush();
  }
};

/**
 * localStorage 持久化适配器（适配器模式）。
 * 使用场景：浏览器开发模式下 Tauri/SQLite 不可用时的降级存储。
 * load 时经 zod 部分校验；损坏数据隔离为 `.corrupt-<ts>` 副本并弹
 * toast 告知（而非静默清空）；save 配额溢出首次弹 toast、后续仅记日志。
 *
 * 写语义两条并存、各归其位：
 *  - **行级写**（`writer`，端口必选）：读改写内存行 + 排一次整包落盘，
 *    签名与幂等口径与 SQLite 侧一致（`snapshotWriter`）；
 *  - **整快照 save / clear**（`LocalStorageExtras`）：整包落盘是浏览器模式
 *    唯一的持久化动作，仍是本适配器独有，调用方按快照语义显式收窄。
 */
export const localStorageAdapter: PersistenceAdapter & LocalStorageExtras = {
  kind: "localStorage",

  /** 行级写（端口必选）：快照型实现，见 `snapshotWriter`。 */
  writer: snapshotWriter,

  async load(): Promise<RestoredAppState | null> {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return emptyRestored(loadLogEntries());
    // zod/schemas 动态 import：只在 load 校验这条路径需要，避免整个 zod
    // 随本适配器静态进入首屏主包（浏览器降级模式同样受益于小主包）。
    // P1（数据安全）：import 失败与数据损坏必须分开——此前两者共用一个
    // try，校验器加载失败（分包 URL 失效 / 瞬时读盘错误）会落到 catch，
    // 把完好数据当作 corrupt 改名隔离并删掉原键，用户看到「数据全没了」
    // 而真正的原因只是校验器没加载上。加载失败 → 不碰存储、不弹误导
    // 文案，交由上层按「本次无数据」降级。
    let AppStateSchema: typeof import("../../domain/schemas").AppStateSchema;
    try {
      ({ AppStateSchema } = await import("../../domain/schemas"));
    } catch (err) {
      console.error("[persistence] schema module failed to load; keeping stored payload intact:", err);
      return null;
    }
    try {
      const parsed = AppStateSchema.partial().safeParse(JSON.parse(raw));
      if (parsed.success) {
        const data = parsed.data as Partial<AppState>;
        const log = loadLogEntries();
        const restored: RestoredAppState = {
          tasks: data.tasks ?? [],
          deadlines: data.deadlines ?? [],
          sessions: log.sessions,
          interruptions: log.interruptions
        };
        if (data.pomodoro) restored.pomodoro = data.pomodoro;
        return restored;
      }
      throw new Error("schema validation failed");
    } catch (err) {
      // A-3/A-35: the stored payload is present but invalid (e.g. a non-ISO date
      // smuggled in by CSV import). Preserve it under a `.corrupt-<ts>` key and
      // log, otherwise the next flush would overwrite the only copy with a
      // near-empty default state — irreversible loss.
      try {
        // P2-1：写新副本前先清旧隔离副本（与 settings-store 同策略，防
        // `.corrupt-` 键反复累积蚀掉配额）。
        pruneCorruptQuarantineCopies(STORAGE_KEY, 1);
        localStorage.setItem(`${STORAGE_KEY}.corrupt-${Date.now()}`, raw);
        localStorage.removeItem(STORAGE_KEY);
      } catch {
        // best-effort; the console.warn below still records the failure
      }
      console.warn("[persistence] corrupt app state preserved for recovery:", err);
      // P2（审计修复）：隔离对用户完全不可见——UI 以空状态启动，用户看到
      // 的是"任务全没了"，恢复副本埋在无人知晓的 localStorage 键里。弹
      // toast 告知（toast 系统此时可能未挂载，best-effort）。
      try {
        pushAppToast(t("检测到损坏的本地数据"), t("已自动隔离保存副本；本次将以空数据启动。"), "error");
      } catch {
        // best-effort
      }
      return emptyRestored(loadLogEntries());
    }
  },

  async save(state: AppState): Promise<boolean> {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
      // P2（审计修复）：任一次写入成功即复位提示锁存——此前终身有效，配额
      // 持续紧张时其后几百次关键写入全部无感知丢失。
      quotaToast.markOk();
      // 写入成功：调用方据此判断「是否真的落盘」（第十一轮审查 Q-7）。
      return true;
    } catch (err) {
      // B-审计修复：配额溢出此前静默吞错——"重启即回档"无提示。首次弹
      // toast 上报，后续仅记日志防轰炸（与 local-backup.persistMirrored 同策略）。
      quotaToast.fail("[persistence] save failed:", QUOTA_TOAST_TEXT.title(), QUOTA_TOAST_TEXT.body(), err);
      return false;
    }
  },

  async clear() {
    localStorage.removeItem(STORAGE_KEY);
  }
};
