/**
 * 媒体控制动作层（P1-1）：传输 / 唤起播放器 / 应用音量。
 *
 * 播放状态由 `use-now-playing` / `media-sessions` 提供；本模块只封装动作侧 IPC，
 * 三个消费方（卡片 / 沉浸页 / 迷你磁贴）不再各写一份 `invoke`。
 *
 * 失败语义：浏览器模式与命令失败一律返回 false / null，不抛错——现有 UI 都是
 * fire-and-forget（按钮无 loading 态）。
 */
import { invoke, isTauri } from "./tauri";
import type { NowPlaying } from "./use-now-playing";

export type MediaAction = "play" | "pause" | "toggle" | "next" | "previous" | "seek" | "shuffle" | "repeat";

/** 传输控制；浏览器模式返回 false。返回 Rust 的 bool（会话是否存在）。 */
export async function controlMedia(action: MediaAction, opts?: { position?: number }): Promise<boolean> {
  if (!isTauri()) return false;
  try {
    const args: Record<string, unknown> = { action };
    if (opts?.position !== undefined) args.position = opts.position;
    return await invoke<boolean>("control_system_media", args);
  } catch {
    return false;
  }
}

/** 只用于 seek 的便捷入口（内部走 controlMedia("seek")）。 */
export function seekMedia(seconds: number): Promise<boolean> {
  return controlMedia("seek", { position: seconds });
}

/** 唤起当前曲目的播放器；aumid 缺失时返回 false。 */
export async function openMediaPlayer(media: Pick<NowPlaying, "aumid" | "title">): Promise<boolean> {
  if (!media.aumid || !isTauri()) return false;
  try {
    return await invoke<boolean>("open_media_player", { aumid: media.aumid, title: media.title });
  } catch {
    return false;
  }
}

/** 调整媒体应用会话音量；无会话返回 null。 */
export async function adjustMediaAppVolume(aumid: string, delta: number): Promise<number | null> {
  if (!aumid || !isTauri()) return null;
  try {
    return await invoke<number | null>("adjust_media_app_volume", { aumid, delta });
  } catch {
    return null;
  }
}
