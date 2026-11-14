/**
 * 音乐迷你卡：曲名 / 艺术家 / 进度条，媒体订阅经 `widgets/surface/music`（§1.9）门面，
 * 时间文案与进度钳制同源。
 */
import { Disc3, Music, Pause, Play } from "lucide-react";
import { useT } from "../../../../i18n-lite";
import { musicProgress, musicTime, useMediaSurface } from "../../../widgets/surface/music";
import { Meter, Stat } from "./shared";

export function MusicView({ wide }: { wide?: boolean }) {
  const tr = useT();
  const { media } = useMediaSurface(true);
  if (!media) {
    return <Stat icon={Music} hero={tr("未在播放")} sub={tr("系统媒体")} tone="muted" wide={wide} compact />;
  }
  const cover = media.thumb;
  /* 有进度就画：已播 / 总时长——比只给曲名多一条时间轴信息。 */
  const { position, duration } = musicProgress(media.position, media.duration);
  return (
    <div className={`shelf-mini is-media${wide ? " is-wide" : ""}`}>
      {cover ? (
        <img className="shelf-mini-cover" src={cover} alt="" draggable={false} />
      ) : (
        <span className="shelf-mini-cover is-empty" aria-hidden="true">
          <Disc3 size={16} />
        </span>
      )}
      <span className="shelf-mini-media-text">
        <span className="shelf-mini-hero is-compact is-text">{media.title || tr("未知曲目")}</span>
        <span className="shelf-mini-sub">{media.artist || tr("未知艺术家")}</span>
        {duration > 0 ? (
          <Meter value={position / duration} tone="muted" label={`${musicTime(position)} / ${musicTime(duration)}`} />
        ) : null}
      </span>
      <span className="shelf-mini-media-state" aria-hidden="true">
        {media.playing ? <Play size={13} /> : <Pause size={13} />}
      </span>
    </div>
  );
}
