import type { AppState } from "../../domain/schemas";

/**
 * 整包落盘的三个落点（由调用方注入；本模块不碰任何存储后端）。
 *
 * 为什么要有这一层：浏览器降级模式的一份「完整快照」其实是**三处**写入——
 * 主状态键、会话/中断日志键、滚动备份。此前这套拼装散在 app-store 的两处
 * （立即落盘 `persistState` 与防抖写入器 `persistWriter.run`），两者的落点
 * 集并不一致：`persistState` 不写日志键，导入/中断/手动结算这些走它的路径
 * 因此把日志只留在内存里，重启后按日志键回读即回档。收敛成一个出口后，
 * 「整包落盘」在哪里被调用都写同样的三处。
 */
export interface SnapshotSurfaces {
  /** 当前后端是否具备整包落盘：SQLite 是行存储，没有整包写。 */
  isSnapshotBackend(): boolean;
  /** 整包写主状态，返回**是否真的写进去了**（配额溢出等失败返回 false）。 */
  saveState(state: AppState): Promise<boolean>;
  /** 写会话/中断日志（独立键，整键覆盖）；失败抛错，由 {@link onLogError} 上报。 */
  saveLog(state: AppState): void | Promise<void>;
  /** 滚动 JSON 备份：best-effort，失败不影响落盘结果。 */
  createBackup(state: AppState): void;
  /** 日志写失败的上报口（默认静默：返回值已经如实回给调用方）。 */
  onLogError?(err: unknown): void;
}

/** 一次整包落盘：`true` = 主状态与日志都写进去了（备份不计入）。 */
export type SnapshotPersister = (state: AppState) => Promise<boolean>;

/**
 * 造一个整包落盘出口（策略注入，便于在无存储环境下单测）。
 *
 * 语义：
 *  - 非快照后端（SQLite）直接返回 `true`：持久化全在行级命令里，没有整包写；
 *  - 依次尝试主状态、日志、备份；**日志只在内容引用变化时重写**——`flushNow`
 *    会被行级写（如镜像 upsertTask）高频调用，而日志可达数十 KB，内容没变就
 *    没必要整键覆盖；写失败不推进基线，下一次调用自动重试；
 *  - 备份抛错不改写返回值；
 *  - 返回值 = 主状态成功 && 日志成功。
 *
 * @example
 * ```ts
 * const persistSnapshot = createSnapshotPersister({
 *   isSnapshotBackend: () => persistence.kind === "localStorage",
 *   saveState: (state) => localStorageAdapter.save(state),
 *   saveLog: saveLogSnapshot,
 *   createBackup: (state) => jsonBackupService.createBackup(state)
 * });
 * ```
 */
export function createSnapshotPersister(surfaces: SnapshotSurfaces): SnapshotPersister {
  /* 上一次**成功**写入日志时的数组引用（内存层每次变更都换引用，比深度比较便宜）。 */
  let hasLogBaseline = false;
  let writtenSessions: AppState["sessions"];
  let writtenInterruptions: AppState["interruptions"];

  return async (state) => {
    if (!surfaces.isSnapshotBackend()) return true;

    let stateOk = false;
    try {
      stateOk = await surfaces.saveState(state);
    } catch {
      // 适配器内部已按既有策略上报（配额 toast / 日志），这里只收敛成返回值，
      // 免得整包出口对调用方变成一个会 reject 的 Promise。
      stateOk = false;
    }

    let logOk = true;
    const logChanged =
      !hasLogBaseline || state.sessions !== writtenSessions || state.interruptions !== writtenInterruptions;
    if (logChanged) {
      try {
        await surfaces.saveLog(state);
        writtenSessions = state.sessions;
        writtenInterruptions = state.interruptions;
        hasLogBaseline = true;
      } catch (err) {
        logOk = false;
        surfaces.onLogError?.(err);
      }
    }

    try {
      surfaces.createBackup(state);
    } catch {
      // best-effort：备份失败不改变整包落盘的结果
    }

    return stateOk && logOk;
  };
}
