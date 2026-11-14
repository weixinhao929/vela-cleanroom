/**
 * 播放控制共享件：循环模式按钮（MusicWidget / MusicImmersive 共用）。
 *
 * 两处的外观类名与图标尺寸不同（np-btn/13 与 mi-btn/18），但「标签三态、
 * aria-pressed、is-on 高亮、单曲/列表图标切换」是同一交互契约，收在这里
 * 避免改一处漏另一处（§1.7）。
 */
import { Repeat, Repeat1 } from "lucide-react";
import { useT } from "../../i18n-lite";

export function RepeatModeButton({
  repeatMode,
  onClick,
  className,
  size
}: {
  repeatMode: string;
  onClick: () => void;
  className: string;
  size: number;
}) {
  const tr = useT();
  const label = repeatMode === "one" ? tr("单曲循环") : repeatMode === "all" ? tr("列表循环") : tr("关闭循环");
  return (
    <button
      className={className}
      onClick={onClick}
      aria-pressed={repeatMode !== "off"}
      aria-label={label}
      title={label}
      data-interactive
    >
      {repeatMode === "one" ? <Repeat1 size={size} /> : <Repeat size={size} />}
    </button>
  );
}
