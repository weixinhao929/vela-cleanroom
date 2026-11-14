/**
 * Focus 投影（M6）：把 `state:focus` 应用到前端只读内存。
 *
 * 读路径只有两种：启动拉一次快照，之后只被增量事件改写。revision 连续
 * （每次 +1）才按切片采纳；缺号 / 回退 / `reset` 都整量重拉——这是替代
 * `sync:app` 三方合并的全部一致性机制（单一权威下不需要合并）。
 *
 * 控制态同步在首个快照成功后启动；快照连续失败时用 5s 安全网启动，
 * 避免「本地番茄控制永远不落库」。
 */

import { currentWindowLabel, isTauri } from "../tauri";
import { applyFocusSnapshot, applyFocusState } from "../../store/app-store";
import type { FocusState } from "../../types/bindings/FocusState";
import { fetchFocusSnapshot, listenFocusState } from "./client";
import { startPomodoroControlSync } from "./pomodoro-control";

const SNAPSHOT_RETRY_MAX = 5;
const LISTEN_RETRY_MAX = 5;
const CONTROL_FALLBACK_MS = 5000;

function retryDelay(attempt: number): number {
  return Math.min(500 * 2 ** Math.max(0, attempt - 1), 8000);
}

/**
 * 启动投影：先挂监听再拉快照（快照与监听之间落地的写入不会漏）。
 *
 * @returns 注销函数（窗口卸载时调用）。
 */
export function startFocusProjection(): () => void {
  if (!isTauri()) return () => {};
  let disposed = false;
  let lastRevision = 0;
  let maxSeenRevision = 0;
  let un: (() => void) | null = null;
  let stopControl: (() => void) | null = null;
  let resyncing = false;
  let resyncAttempts = 0;
  let resyncTimer = 0;
  let listenTimer = 0;
  let listenAttempts = 0;
  const selfLabel = currentWindowLabel();

  const startControlOnce = (): void => {
    if (stopControl || disposed) return;
    stopControl = startPomodoroControlSync();
  };

  // N4：快照失败不能把控制态同步永久留在未启动状态；5s 安全网只启动
  // 本地推送（签名以当前状态为基线，不会把启动缓存回推一次）。
  const controlFallback = window.setTimeout(startControlOnce, CONTROL_FALLBACK_MS);

  const scheduleResync = (delay: number): void => {
    if (disposed) return;
    window.clearTimeout(resyncTimer);
    resyncTimer = window.setTimeout(() => void resync(), delay);
  };

  const resync = async (): Promise<void> => {
    if (resyncing || disposed) return;
    resyncing = true;
    try {
      const snap = await fetchFocusSnapshot();
      if (disposed) return;
      const snapRevision = Number(snap.revision) || 0;
      // N1：旧快照绝不能覆盖已经应用的新事件；丢弃并重拉（有限次数）。
      if (snapRevision < lastRevision) {
        resyncAttempts += 1;
        if (resyncAttempts <= SNAPSHOT_RETRY_MAX) {
          scheduleResync(retryDelay(resyncAttempts));
        } else {
          console.error(
            `[focus] snapshot revision ${snapRevision} < applied ${lastRevision}; giving up until next event`
          );
        }
        return;
      }
      applyFocusSnapshot(snap);
      lastRevision = Math.max(lastRevision, snapRevision);
      maxSeenRevision = Math.max(maxSeenRevision, lastRevision);
      resyncAttempts = 0;
      window.clearTimeout(controlFallback);
      startControlOnce();
      // resyncing 期间被丢弃的缺号事件：快照可能早于它们，再追一轮。
      if (maxSeenRevision > lastRevision) scheduleResync(0);
    } catch (err) {
      resyncAttempts += 1;
      console.error("[focus] snapshot failed", err);
      if (resyncAttempts <= SNAPSHOT_RETRY_MAX) scheduleResync(retryDelay(resyncAttempts));
    } finally {
      resyncing = false;
    }
  };

  const handleState = (state: FocusState): void => {
    if (disposed) return;
    const revision = Number(state.revision) || 0;
    if (revision > maxSeenRevision) maxSeenRevision = revision;
    // 旧包 / 重放包：revision 不前进即丢弃。
    if (revision <= lastRevision) return;
    // 自回声：本窗写出的状态已在本地生效，不拿服务端回放覆盖在途编辑；
    // 仍推进 revision，避免下一条远端事件被误判缺号。若自回声本身带缺口
    // （中间有丢包），仍需重拉快照补上缺失的其它实体切片。
    if (selfLabel && state.source === selfLabel) {
      const gap = revision !== lastRevision + 1;
      lastRevision = revision;
      if (gap) resync();
      return;
    }
    if (state.reset || revision !== lastRevision + 1) {
      resync();
      return;
    }
    lastRevision = revision;
    try {
      applyFocusState(state);
    } catch (err) {
      console.error("[focus] apply state failed", err);
      resync();
    }
  };

  const attach = (): void => {
    if (disposed || un) return;
    listenFocusState(handleState)
      .then((unlisten) => {
        if (disposed) {
          unlisten();
          return;
        }
        un = unlisten;
        listenAttempts = 0;
        // 监听就绪后才拉快照：顺序反了会漏掉中间落地的事件。
        void resync();
      })
      .catch((err: unknown) => {
        console.error("[focus] listen failed", err);
        listenAttempts += 1;
        if (!disposed && listenAttempts <= LISTEN_RETRY_MAX) {
          window.clearTimeout(listenTimer);
          listenTimer = window.setTimeout(attach, retryDelay(listenAttempts));
        }
      });
  };

  attach();

  return () => {
    disposed = true;
    window.clearTimeout(resyncTimer);
    window.clearTimeout(listenTimer);
    window.clearTimeout(controlFallback);
    un?.();
    un = null;
    stopControl?.();
    stopControl = null;
  };
}
