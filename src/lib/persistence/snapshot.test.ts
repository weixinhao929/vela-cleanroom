import { describe, expect, it, vi } from "vitest";
import type { AppState } from "../../domain/schemas";
import { createInitialState, DEFAULT_CONFIG } from "../../domain/pomodoro";
import { createSnapshotPersister, type SnapshotSurfaces } from "./snapshot";

/**
 * 整包落盘出口（lib/persistence/snapshot.ts）契约测试。
 *
 * 这个出口存在的理由就是「三处落点必须由同一段代码决定」：此前 store 里
 * 立即落盘与防抖落盘各拼一套，前者漏写会话日志键，导入/中断路径重启即回档。
 * 因此这里验的是判定本身（后端收窄、日志按引用跳过、失败分级），不碰存储。
 */

function makeState(over: Partial<AppState> = {}): AppState {
  return {
    tasks: [],
    deadlines: [],
    pomodoro: createInitialState(DEFAULT_CONFIG),
    sessions: [],
    interruptions: [],
    ...over
  };
}

function makeSurfaces(over: Partial<SnapshotSurfaces> = {}) {
  const order: string[] = [];
  const surfaces: SnapshotSurfaces = {
    isSnapshotBackend: vi.fn(() => true),
    saveState: vi.fn(async () => {
      order.push("state");
      return true;
    }),
    saveLog: vi.fn(() => {
      order.push("log");
    }),
    createBackup: vi.fn(() => {
      order.push("backup");
    }),
    ...over
  };
  return { surfaces, order };
}

describe("createSnapshotPersister", () => {
  it("非快照后端（SQLite）是 no-op：三处写入都不发生，直接返回 true", async () => {
    const { surfaces } = makeSurfaces({ isSnapshotBackend: vi.fn(() => false) });
    const persistSnapshot = createSnapshotPersister(surfaces);

    expect(await persistSnapshot(makeState())).toBe(true);
    expect(surfaces.saveState).not.toHaveBeenCalled();
    expect(surfaces.saveLog).not.toHaveBeenCalled();
    expect(surfaces.createBackup).not.toHaveBeenCalled();
  });

  it("快照后端依次写主状态、日志、备份", async () => {
    const { surfaces, order } = makeSurfaces();
    const persistSnapshot = createSnapshotPersister(surfaces);

    expect(await persistSnapshot(makeState())).toBe(true);
    expect(order).toEqual(["state", "log", "backup"]);
  });

  it("会话/中断引用未变时第二次调用跳过日志写入（主状态与备份照常）", async () => {
    const { surfaces } = makeSurfaces();
    const persistSnapshot = createSnapshotPersister(surfaces);
    const sessions = makeState().sessions!;
    const interruptions = makeState().interruptions!;

    await persistSnapshot(makeState({ sessions, interruptions }));
    // 同一批数组引用、只有任务变了：日志内容没变，不重写。
    await persistSnapshot(makeState({ sessions, interruptions, tasks: [] }));

    expect(surfaces.saveLog).toHaveBeenCalledTimes(1);
    expect(surfaces.saveState).toHaveBeenCalledTimes(2);
    expect(surfaces.createBackup).toHaveBeenCalledTimes(2);

    // 换引用（哪怕内容相同）就是新内容，重写一次。
    await persistSnapshot(makeState({ sessions: [...sessions], interruptions }));
    expect(surfaces.saveLog).toHaveBeenCalledTimes(2);
  });

  it("主状态写失败仍尝试写日志，并返回 false", async () => {
    const { surfaces } = makeSurfaces({ saveState: vi.fn(async () => false) });
    const persistSnapshot = createSnapshotPersister(surfaces);

    expect(await persistSnapshot(makeState())).toBe(false);
    expect(surfaces.saveLog).toHaveBeenCalledTimes(1);
    expect(surfaces.createBackup).toHaveBeenCalledTimes(1);
  });

  it("主状态写抛错（而非返回 false）同样收敛成 false，不影响日志尝试", async () => {
    const { surfaces } = makeSurfaces({
      saveState: vi.fn(async () => {
        throw new Error("quota exceeded");
      })
    });
    const persistSnapshot = createSnapshotPersister(surfaces);

    await expect(persistSnapshot(makeState())).resolves.toBe(false);
    expect(surfaces.saveLog).toHaveBeenCalledTimes(1);
  });

  it("日志写抛错返回 false 并回调 onLogError，且不推进记录（下次重试）", async () => {
    const boom = new Error("log quota");
    const onLogError = vi.fn();
    const saveLog = vi.fn(async (): Promise<void> => {
      throw boom;
    });
    const { surfaces } = makeSurfaces({ saveLog, onLogError });
    const persistSnapshot = createSnapshotPersister(surfaces);
    const state = makeState();

    expect(await persistSnapshot(state)).toBe(false);
    expect(onLogError).toHaveBeenCalledWith(boom);

    // 基线未推进：引用没变也再写一次（这次写成功即恢复 true）。
    saveLog.mockImplementationOnce(async () => undefined);
    expect(await persistSnapshot(makeState({ sessions: state.sessions }))).toBe(true);
    expect(saveLog).toHaveBeenCalledTimes(2);
  });

  it("备份抛错不影响返回值（best-effort）", async () => {
    const { surfaces } = makeSurfaces({
      createBackup: vi.fn(() => {
        throw new Error("backup failed");
      })
    });
    const persistSnapshot = createSnapshotPersister(surfaces);

    expect(await persistSnapshot(makeState())).toBe(true);
  });
});
