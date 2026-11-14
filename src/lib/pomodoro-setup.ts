import {
  DEFAULT_CONFIG,
  normalizeConfig,
  plannedSecondsFor,
  type PomodoroConfig,
  type PomodoroMode,
  type PomodoroState,
  type PomodoroTimerMode
} from "../domain/pomodoro";
import { isPersistSuspended } from "./persist-gate";
import { POMODORO_CONFIG_KEY as CONFIG_KEY, POMODORO_STATE_KEY } from "./storage-keys";

export { POMODORO_STATE_KEY };

/** 从 localStorage 读取番茄钟配置；损坏/缺省回退 DEFAULT_CONFIG。 */
export function loadPomodoroConfig(): PomodoroConfig {
  try {
    const raw = localStorage.getItem(CONFIG_KEY);
    if (!raw) return DEFAULT_CONFIG;
    return normalizeConfig(JSON.parse(raw));
  } catch {
    return DEFAULT_CONFIG;
  }
}

/** 持久化番茄钟配置到 localStorage（best-effort，不阻断主流程）。 */
export function savePomodoroConfig(config: PomodoroConfig): void {
  /* T-12（第三轮审查修复）：恢复备份进行中不写共享 LS（N-13 /
     writePomodoroLiveSnapshot 同款早退口径）——闸门只挡「写共享 LS」，
     内存态由调用方照常跟进（恢复以 reload 收尾，新内存态接管落盘）。 */
  if (isPersistSuspended()) return;
  try {
    localStorage.setItem(CONFIG_KEY, JSON.stringify(config));
  } catch {
    // best-effort; never block the authoring flow
  }
}

type PomodoroSetupSnapshot = Pick<
  PomodoroState,
  "mode" | "timerMode" | "focusTimerMode" | "completedFocusSessions" | "currentTaskId" | "currentEventLabel"
>;

export function loadPomodoroSetup(): PomodoroSetupSnapshot | null {
  try {
    const raw = localStorage.getItem(POMODORO_STATE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    return parsed as PomodoroSetupSnapshot;
  } catch {
    return null;
  }
}

export function restorePomodoroSetup(snap: PomodoroSetupSnapshot, config: PomodoroConfig): PomodoroState {
  const mode: PomodoroMode = snap.mode === "shortBreak" || snap.mode === "longBreak" ? snap.mode : "focus";
  const timerMode: PomodoroTimerMode = snap.timerMode === "countup" ? "countup" : "countdown";
  const focusTimerMode: PomodoroTimerMode = snap.focusTimerMode === "countup" ? "countup" : "countdown";
  const completedFocusSessions = Number.isFinite(snap.completedFocusSessions)
    ? Math.max(0, Math.floor(snap.completedFocusSessions as number))
    : 0;
  return {
    mode,
    timerMode,
    focusTimerMode,
    remainingSeconds: timerMode === "countup" ? 0 : plannedSecondsFor(mode, config),
    isRunning: false,
    completedFocusSessions,
    currentTaskId: typeof snap.currentTaskId === "string" ? snap.currentTaskId : null,
    currentEventLabel: typeof snap.currentEventLabel === "string" ? snap.currentEventLabel : null,
    // 等待回座态不跨重启恢复：重启后用户手动开始。
    awaitingActivity: false
  };
}
