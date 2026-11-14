/**/

import { invoke, isTauri } from "./tauri";
import { onPomodoroEvent, type PomodoroEventName } from "../domain/automation";
import { useSettingsStore } from "../store/settings-store";
import type { MediaSessionInfo } from "../types/bindings/MediaSessionInfo";

/**/
let autoPausedAumids: string[] = [];
/** 恢复流程互斥（focus-finish 与 break-start 常连续触发）。 */
let resuming = false;

async function pauseAllPlaying(): Promise<void> {
  try {
    const paused = await invoke<string[]>("pomodoro_media_pause_all");
    autoPausedAumids = paused;
  } catch {
    autoPausedAumids = [];
  }
}

async function smartResume(): Promise<void> {
  if (resuming || autoPausedAumids.length === 0) return;
  resuming = true;
  const aumids = autoPausedAumids;
  autoPausedAumids = [];
  try {
    //
    const sessions = await invoke<MediaSessionInfo[]>("list_media_sessions");
    const othersPlaying = (sessions ?? []).some((s) => s.playing && !aumids.includes(s.id));
    if (!othersPlaying) {
      await invoke("pomodoro_media_resume", { aumids });
    }
  } catch {
    // 媒体恢复失败静默——绝不能打断专注主流程
  } finally {
    resuming = false;
  }
}

const RESUME_EVENTS: readonly PomodoroEventName[] = ["break-start", "focus-finish", "interrupt", "stop", "skip"];

/**
 * 启动媒体联动引擎（读取 settings.general.media.focusPause 开关）。
 *
 * @returns 退订函数（幂等）。开关关闭时若仍有未恢复的会话，先恢复再挂起。
 */
export function setupPomodoroMediaLink(): () => void {
  if (!isTauri()) return () => {};
  const off = onPomodoroEvent((name) => {
    const enabled = useSettingsStore.getState().general.media?.focusPause === true;
    if (!enabled) {
      if (autoPausedAumids.length > 0) void smartResume();
      return;
    }
    if (name === "focus-start") {
      void pauseAllPlaying();
    } else if (RESUME_EVENTS.includes(name)) {
      void smartResume();
    }
  });
  return off;
}
