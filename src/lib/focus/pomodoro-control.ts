/**
 * 番茄钟控制态同步（M6）：控制态进 SQLite，`state:focus` 驱动各窗投影。
 *
 * 边界（ADR-0011 第 7 条）：**下沉的是控制态，不是滴答**——
 * `isRunning` / `mode` / `timerMode` / 段锚点 / 控制纪元写库并广播；
 * `remainingSeconds` 的每秒推进仍由各窗口按 `startedAt` + 单调时钟本地派生，
 * 不落库、不广播。因此本模块的「控制签名」刻意**不含** remainingSeconds：
 * 纯走秒不产生任何写入。
 *
 * 写入只管「本地用户控制」：应用远端快照期间 `sync-gate` 的 pomodoro 通道
 * 门闩为真，订阅跳过回显（否则两窗互相回推）。
 */

import { isTauri } from "../tauri";
import { isChannelApplying } from "../sync-gate";
import { focusSetPomodoroControl } from "./client";
import { getPomodoroControlEpoch } from "./control-epoch";
import {
  getPomodoroSyncSnapshot,
  useAppStore,
  walkPomodoroDisplay,
  writePomodoroLiveSnapshot
} from "../../store/app-store";
import type { PomodoroState } from "../../domain/pomodoro";
import { focusSegment } from "../../store/focus-segment";

/**
 * 控制签名：只有这些字段变化才代表「用户控制」或「阶段推进」。
 *
 * 控制纪元参与签名：同一动作重复执行（例如连续两次重置）值可能不变，
 * 但纪元抬升仍应落库广播一次。
 */
function pomodoroControlSignature(p: PomodoroState): string {
  const seg = focusSegment.read();
  return [
    p.mode,
    p.timerMode,
    p.focusTimerMode,
    p.isRunning ? 1 : 0,
    p.currentTaskId ?? "",
    p.currentEventLabel ?? "",
    p.awaitingActivity ? 1 : 0,
    p.completedFocusSessions,
    seg.startedAt ?? "",
    seg.anchorMs ?? "",
    seg.baseSeconds,
    seg.plannedAtStart,
    seg.adjustSeconds,
    seg.pausedAt ?? "",
    getPomodoroControlEpoch()
  ].join("|");
}

/** 本地走秒器（每个窗口至多一份）。 */
let walkTimer = 0;
let controlRetryTimer: number | null = null;

function syncWalkTimer(isRunning: boolean): void {
  if (!isRunning) {
    if (walkTimer) {
      window.clearInterval(walkTimer);
      walkTimer = 0;
    }
    return;
  }
  if (walkTimer) return;
  walkTimer = window.setInterval(() => {
    if (!useAppStore.getState().pomodoro.isRunning) {
      syncWalkTimer(false);
      return;
    }
    try {
      walkPomodoroDisplay();
    } catch (err) {
      console.error("[focus] pomodoro walk failed", err);
    }
  }, 1000);
}

/**
 * 启动控制态推送与本地走秒；返回注销函数。
 *
 * 应在 focus 投影的首个快照落地之后调用：启动时以当前状态为基线，不把
 * 服务端已有状态当成「本地编辑」回推一次。
 */
export function startPomodoroControlSync(): () => void {
  if (!isTauri()) return () => {};
  let lastSignature = pomodoroControlSignature(useAppStore.getState().pomodoro);
  syncWalkTimer(useAppStore.getState().pomodoro.isRunning);

  const unsubscribe = useAppStore.subscribe(
    (s) => s.pomodoro,
    (pomodoro) => {
      syncWalkTimer(pomodoro.isRunning);
      const signature = pomodoroControlSignature(pomodoro);
      const changed = signature !== lastSignature;
      lastSignature = signature;
      // 远端采纳期间不回推；走秒只改 remainingSeconds，签名不变。
      if (!changed || isChannelApplying("pomodoro")) return;
      // 迟加入窗口的 localStorage 引导缓存（全屏窗只读这一份，不做全量同步）。
      writePomodoroLiveSnapshot();
      const push = (retry: boolean): void => {
        void focusSetPomodoroControl(getPomodoroSyncSnapshot()).catch((err: unknown) => {
          console.warn("[focus] pomodoro control write failed", err);
          // P1-2：失败保留 dirty，1.2s 后用最新快照重试一次。
          if (!retry) {
            if (controlRetryTimer !== null) window.clearTimeout(controlRetryTimer);
            controlRetryTimer = window.setTimeout(() => {
              controlRetryTimer = null;
              push(true);
            }, 1200);
          }
        });
      };
      push(false);
    }
  );

  return () => {
    unsubscribe();
    syncWalkTimer(false);
    if (controlRetryTimer !== null) {
      window.clearTimeout(controlRetryTimer);
      controlRetryTimer = null;
    }
  };
}
