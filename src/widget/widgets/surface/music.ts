/**
 * 音乐 / 媒体 surface model（§1.9）：媒体时长格式化与进度口径的唯一实现。
 *
 * 三处各写一份：侧栏迷你卡 `fmtMediaTime`、进度条组件 `ElasticSeekBar.fmtTime`
 * 与磁贴/卡片的进度钳制（`Number.isFinite` + 上限裁剪）。格式与钳制规则收在这里，
 * 各面只保留布局。
 */
import { useNowPlaying } from "../../../lib/use-now-playing";

/** 媒体时长文案：`m:ss`；负数 / 非有限值兜 `0:00`。 */
export function musicTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return "0:00";
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

/** 播放进度：已播秒数钳到 `[0, duration]`（时长未知时不裁剪），附 0–1 比例。 */
export function musicProgress(
  position: number,
  duration: number
): { position: number; duration: number; ratio: number } {
  const dur = Number.isFinite(duration) && duration > 0 ? duration : 0;
  const raw = Number.isFinite(position) && position > 0 ? position : 0;
  const pos = dur > 0 ? Math.min(raw, dur) : raw;
  return { position: pos, duration: dur, ratio: dur > 0 ? pos / dur : 0 };
}

/**
 * 系统媒体读数（UI 侧门面）：侧栏迷你卡经此拿到与卡片同一份 `useNowPlaying`
 * 订阅，避免布局上下文直连 system 上下文。
 */
export function useMediaSurface(enabled = true) {
  return useNowPlaying(enabled);
}
