/**
 * 音乐小组件：系统「正在播放」卡片（SMTC §4.8 事件化：media:snapshot 变化
 * 才发 + 250ms 本地进度推进）、频谱可视化与多媒体会话选择（锁定特定播放源）。
 * 配置经统一就地弹层 WidgetConfigPopover（B1）：组件右键打开；此前的右键
 * 勾选式快捷菜单（布局/检测源/样式）已删除。播放源选择（W-123）仍在
 * 「正在播放」卡片的右键/齿轮里。
 */
import { useEffect, useRef, useState } from "react";
import {
  Activity,
  AudioLines,
  Check,
  Disc3,
  Mic,
  Pause,
  Play,
  Shuffle,
  Settings,
  SkipBack,
  SkipForward,
  Volume2
} from "lucide-react";
import { adjustMediaAppVolume, controlMedia, openMediaPlayer, type MediaAction } from "../../lib/media-controls";
import { invoke, isTauri } from "../../lib/tauri";
import { FxDecrypt } from "../../lib/fx";
import { notifyOsd } from "../../lib/osd-events";
import { openContextMenu } from "../../components/ContextMenu";
import { useT } from "../../i18n-lite";
import { useTauriEvent } from "../../lib/use-tauri-event";
import { useNowPlaying } from "../../lib/use-now-playing";
import { uiZoom } from "../../lib/ui-zoom";
import { selectMediaSession, useMediaSessions } from "../../lib/media-sessions";
import { useSettingsStore } from "../../store/settings-store";
import { ElasticSeekBar } from "./ElasticSeekBar";
import { useWidgetConfigValues } from "../widget-config";
import { useWidgetStore } from "../widget-store";
import { RepeatModeButton } from "./music-shared";
import { WidgetConfigPopover, type PopoverAnchor } from "../WidgetConfigPopover";
import { AudioVisualizer } from "./AudioVisualizer";
import type { AudioStatusPayload } from "../../types/bindings/AudioStatusPayload";

/** W-118 布局：纯频谱 / 正在播放卡 / 两者。 */
type MusicLayout = "spectrum" | "nowplaying" | "both";

/** Rust audio.rs 的 audio:status / get_audio_status 载荷（ts_rs 生成绑定，
 * 与 Rust 侧字段漂移有编译期保护）：采集管线健康态 + 当前活动口径。 */
type AudioStatusEvent = AudioStatusPayload;

/**/
type NowPlayingCardOptions = {
  /**/
  centerTitle: boolean;
  /** 显示进度条（可点/可拖 seek）。 */
  showSeekbar: boolean;
  /** 显示随机/循环按钮（按会话上报能力位出现）。 */
  showModeButtons: boolean;
  /** 滚轮调节当前播放源的应用音量。 */
  wheelVolume: boolean;
};

function NowPlayingCard({
  onSessionsMenu,
  options
}: {
  onSessionsMenu?: (e: React.MouseEvent) => void;
  options: NowPlayingCardOptions;
}) {
  const tr = useT();
  const { media, pos, seekTo } = useNowPlaying();

  const control = (action: MediaAction) => {
    void controlMedia(action);
  };

  /**/
  const openPlayer = () => {
    if (!media) return;
    void openMediaPlayer(media);
  };

  /**/
  const [volPill, setVolPill] = useState<number | null>(null);
  const volTimer = useRef(0);
  const lastWheel = useRef(0);
  const onCardWheel = (e: React.WheelEvent) => {
    if (!media?.aumid || !options.wheelVolume) return;
    const now = performance.now();
    if (now - lastWheel.current < 120) return;
    lastWheel.current = now;
    const delta = e.deltaY < 0 ? 0.05 : -0.05;
    void adjustMediaAppVolume(media.aumid ?? "", delta)
      .then((v) => {
        if (typeof v !== "number") return;
        /**/
        notifyOsd("volume", tr("应用音量"), `${Math.round(v * 100)}%`);
        setVolPill(Math.round(v * 100));
        window.clearTimeout(volTimer.current);
        volTimer.current = window.setTimeout(() => setVolPill(null), 1200);
      })
      .catch(() => {});
  };
  useEffect(() => () => window.clearTimeout(volTimer.current), []);

  if (!isTauri()) {
    return (
      <div className="np np-empty">
        <Disc3 size={22} />
        <span>{tr("系统媒体信息需在应用内查看")}</span>
      </div>
    );
  }
  if (!media) {
    return (
      <div className="np np-empty">
        {/* P-占用④：「暂无播放信息」是稳态而非加载中——此前 np-empty-spin
            以 1s/圈无限旋转，无媒体时桌面层 24/7 跑一个永动动画（合成器
            常驻开销 + loading 语义误导）。静止唱片与上方 !isTauri 分支同款。 */}
        <Disc3 size={22} />
        <span>{tr("暂无播放信息")}</span>
      </div>
    );
  }

  /* 能力位（W-130）：旧载荷缺失（undefined）时按可用降级，不误灰。 */
  const ctl = media.controls;
  const canToggle = !ctl || ctl.play || ctl.pause;
  const canSkip = !ctl || ctl.next || ctl.previous;
  const seekable = !ctl || ctl.seek;

  return (
    <div
      className={`np${options.centerTitle ? " np-centered" : ""}`}
      onWheel={onCardWheel}
      onContextMenu={(e) => onSessionsMenu?.(e)}
    >
      {/* 常驻挂载 + show 类过渡（同 .music-mute-flash 范式）：此前条件渲染，
          滚轮调音量的浮现/消失都是硬切。 */}
      <div className={`np-vol${volPill != null ? " show" : ""}`} aria-hidden="true">
        <Volume2 size={11} />
        <span>{volPill != null ? `${volPill}%` : ""}</span>
      </div>
      <div className="np-cover-wrap">
        {media.playing && <span className="np-cover-glow" aria-hidden="true" />}
        {/* R4-13：无 aumid（会话未上报来源 id）时退化为纯封面容器——此前
            role="button"/aria-label 无条件挂载，读屏会遇到宣称能打开播放器
            却无动作的控件。 */}
        <div
          className={`np-cover${media.playing ? " is-playing" : ""}${media.aumid ? " is-openable" : ""}`}
          onClick={media.aumid ? openPlayer : undefined}
          role={media.aumid ? "button" : undefined}
          tabIndex={media.aumid ? 0 : undefined}
          onKeyDown={
            media.aumid
              ? (e) => {
                  if (e.key === "Enter" || e.key === " ") openPlayer();
                }
              : undefined
          }
          aria-label={media.aumid ? tr("打开播放器") : undefined}
          title={media.aumid ? tr("打开播放器") : undefined}
          data-interactive={media.aumid ? true : undefined}
        >
          {media.thumb ? (
            <img src={media.thumb} alt="" width={44} height={44} draggable={false} />
          ) : (
            <Disc3 size={26} />
          )}
        </div>
      </div>
      <div className="np-body">
        {/* 曲目/艺术家切换走 FxDecrypt 乱码解密（fx 关闭时退化为纯文本），
              替代此前的文本瞬换。 */}
        <div className="np-title" title={media.title}>
          <FxDecrypt text={media.title || tr("未知曲目")} />
        </div>
        <div className="np-artist" title={`${media.artist}${media.album ? " · " + media.album : ""}`}>
          <FxDecrypt text={`${media.artist || tr("未知艺术家")}${media.album ? ` · ${media.album}` : ""}`} />
        </div>
        {/**/}
        {options.showSeekbar && (
          <ElasticSeekBar
            variant="np"
            duration={media.duration}
            position={pos}
            seekable={seekable}
            onSeek={seekTo}
            ariaLabel={tr("播放进度")}
          />
        )}
      </div>
      <div className="np-controls">
        {/* 播放源选择此前仅右键可达：补一个齿轮按钮走同一菜单（键盘/触屏可用）。 */}
        <button
          className="np-btn np-gear"
          onClick={(e) => {
            e.stopPropagation();
            onSessionsMenu?.(e);
          }}
          aria-label={tr("选择播放源")}
          title={tr("选择播放源")}
          data-interactive
        >
          <Settings size={13} />
        </button>
        {/* 随机/循环（W-130，与音乐沉浸页同款）：按会话上报能力位出现，
              开关式动作由 Rust 按会话当前态处理；设置可整体隐藏。 */}
        {options.showModeButtons && ctl?.shuffle && (
          <button
            className={`np-btn np-mode${ctl.shuffleActive ? " is-on" : ""}`}
            onClick={() => control("shuffle")}
            aria-pressed={ctl.shuffleActive}
            aria-label={tr("随机播放")}
            title={tr("随机播放")}
            data-interactive
          >
            <Shuffle size={12} />
          </button>
        )}
        {options.showModeButtons && ctl?.repeat && (
          <RepeatModeButton
            repeatMode={ctl.repeatMode}
            onClick={() => control("repeat")}
            className={`np-btn np-mode${ctl.repeatMode !== "off" ? " is-on" : ""}`}
            size={13}
          />
        )}
        <button
          className="np-btn"
          onClick={() => control("previous")}
          disabled={!canSkip}
          aria-label={tr("上一曲")}
          title={tr("上一曲")}
          data-interactive
        >
          <SkipBack size={14} />
        </button>
        <button
          className="np-btn np-toggle"
          onClick={() => control("toggle")}
          disabled={!canToggle}
          aria-label={media.playing ? tr("暂停") : tr("播放")}
          title={media.playing ? tr("暂停") : tr("播放")}
          data-interactive
        >
          {media.playing ? <Pause size={16} /> : <Play size={16} />}
        </button>
        <button
          className="np-btn"
          onClick={() => control("next")}
          disabled={!canSkip}
          aria-label={tr("下一曲")}
          title={tr("下一曲")}
          data-interactive
        >
          <SkipForward size={14} />
        </button>
      </div>
    </div>
  );
}

/**
 * 音频监控小组件 —— 频谱可视化 + 可选「正在播放」卡片。
 *
 * 数据链路：
 *  - 频谱：WASAPI 采集（audio.rs）→ audio:spectrum 事件 → AudioVisualizer；
 *  - 正在播放：SMTC（media.rs）→ get_system_media_info / control_system_media。
 *
 * 配置（config-schemas.ts）：
 *  - layout        spectrum / nowplaying / both（W-118）
 *  - visualStyle   bars / wave / mirror / minimal / radial / butterfly
 *  - visualHeight  可视化高度（10–100，占卡片内容区高度的百分比）
 *  - mode          检测源：playback / microphone / both
 *  - colorMode     theme / mono / rainbow（W-124）
 *  - gain          灵敏度 0.5–3（W-125）
 *  - smoothing     平滑度 0–1（W-125）
 *  - bandCount     频带数 16–96（W-119）
 *  - peakHold      峰值保持帽线（W-119）
 *  - dist          频带分布 log / linear（W-127）
 *  - showStatusText 底部状态文字行显示开关
 */
export function MusicWidget({ instanceId, forceLayout }: { instanceId: string; forceLayout?: MusicLayout }) {
  const tr = useT();
  const { config } = useWidgetConfigValues(instanceId, "music");
  const visualStyle = config.visualStyle;
  /* 可视化高度：占卡片内容区高度的百分比（schema 限 10–100），随卡片缩放而非固定 px。 */
  const visualHeight = config.visualHeight;
  const visualHeightPct = `${visualHeight}%`;
  const mode = config.mode;
  const layout = forceLayout ?? config.layout;
  const colorMode = config.colorMode;
  const gain = config.gain;
  const smoothing = config.smoothing;
  const bandCount = config.bandCount;
  const peakHold = config.peakHold;
  const dist = config.dist;
  /* 底部状态文字（监听中/正在发声 + 来源提示行）可整体隐藏，纯频谱更干净。 */
  const showStatusText = config.showStatusText;
  /* 透明（无底板）：对齐时钟——去掉卡片底板/边框/投影/毛玻璃，只留内容。 */
  const transparent = config.transparent;

  /* 正在播放卡片的展示开关（nowplaying 类型专段；音乐类型这些键无消费者）。 */
  const cardOptions = {
    centerTitle: config.centerTitle,
    showSeekbar: config.showSeekbar,
    showModeButtons: config.showModeButtons,
    wheelVolume: config.wheelVolume
  };

  /* 监听音频事件：状态角标（是否正在发声）+ W-120 响度数值。
   * P2（审计修复）：事件率 30fps 直接 setLevelPct 会让本子树以事件率重渲。
   * 改为 rAF 合帧 + 差值阈值：仅在取整百分比变化时 setState，稳态音频播放
   * 时重渲染从 30 次/s 降到个位数。 */
  const [active, setActive] = useState(false);
  const [levelPct, setLevelPct] = useState(0);
  const activeTimer = useRef(0);
  const levelRaf = useRef(0);
  const pendingLevel = useRef<number | null>(null);
  const levelLastAt = useRef(0);
  /** 电平读数是否实际可见（状态行渲染 = showSpectrum && showStatusText）；
   * 渲染期赋值，rAF 回调事件期读取。 */
  const levelVisibleRef = useRef(false);
  useEffect(
    () => () => {
      window.clearTimeout(activeTimer.current);
      cancelAnimationFrame(levelRaf.current);
    },
    []
  );
  useTauriEvent<{ level?: number }>("audio:spectrum", (payload) => {
    const lv = Number(payload?.level);
    if (!Number.isFinite(lv)) return;
    if (lv > 0.02) {
      setActive(true);
      window.clearTimeout(activeTimer.current);
      activeTimer.current = window.setTimeout(() => setActive(false), 600);
    }
    pendingLevel.current = Math.round(Math.min(1, Math.max(0, lv)) * 100);
    if (levelRaf.current) return;
    levelRaf.current = requestAnimationFrame(() => {
      levelRaf.current = 0;
      const pct = pendingLevel.current;
      pendingLevel.current = null;
      /* 电平读数不可见（纯卡片布局或状态行隐藏）时不驱动重渲——此前同窗口
       * 存在频谱实例时，5Hz 的 levelPct setState 纯属空转（P3 审计）。 */
      if (pct == null || !levelVisibleRef.current) return;
      /* 200ms 最小间隔（P-perf 三轮）：电平条的 style 写会触发 useClickThrough
         全量命中采集，5Hz 对 VU 读数与电平条视觉无损。 */
      const now = performance.now();
      if (now - levelLastAt.current < 200) return;
      levelLastAt.current = now;
      setLevelPct((prev) => (prev === pct ? prev : pct));
    });
  });

  /* 采集管线健康态（审计修复）：开流降级/恢复/换代时 Rust 发 audio:status
   * （状态变化才到，低频）。麦克风源打开失败（隐私设置/独占占用）此前只有
   * 后端日志，状态行仍宣称「麦克风实时频谱」；多窗口/实例配置不一致时进程
   * 级单管线被后启动者顶掉，本实例据 mode/dist 与活动口径的差异提示「跟随
   * 全局」（D-7 跨窗口口径互踩的 UI 侧补丁）。 */
  const [audioStatus, setAudioStatus] = useState<AudioStatusEvent | null>(null);
  useTauriEvent<AudioStatusEvent>("audio:status", (payload) => {
    if (payload && Array.isArray(payload.sources)) setAudioStatus(payload);
  });
  /* 初值：事件只在状态变化时发，晚挂载的组件（换布局/新建实例）会错过
   * 管线已有的降级/口径状态——挂载时拉一次 get_audio_status 补上。 */
  useEffect(() => {
    if (!isTauri()) return;
    void invoke<AudioStatusEvent | null>("get_audio_status")
      .then((p) => {
        if (p && Array.isArray(p.sources)) setAudioStatus(p);
      })
      .catch(() => {});
  }, []);

  /* W-123 多媒体会话：共享事件源（lib/media-sessions，Rust 每拍枚举变化时
     emit media:sessions + 30s 兜底复核）。只在「正在播放」卡实际显示时订阅：
     纯频谱布局下选择器没有入口，订阅是纯空转。 */
  const pollSessions = layout === "nowplaying" || layout === "both";
  // 共享订阅器（lib/media-sessions）：沉浸页展开 / 多实例并存时窗口内只跑
  // 一份订阅，内容不变保持旧引用。
  const { sessions, selectedId: sessionId } = useMediaSessions(pollSessions);
  const setSessionId = (id: string | null) => {
    void selectMediaSession(id);
  };

  /* W-131 媒体监控行为偏好（全局设置 general.media）：黑名单在会话菜单里
     维护；独占播放入口有两处——此处就近管理 + 设置窗「正在播放」专段，
     两处读写同一份（双入口同源，灵动岛设置同款模式）。 */
  const mediaPrefs = useSettingsStore((s) => s.general.media);
  /* MF-1（F4 同型）/ P3-24：按 id 增量增删，不再用菜单打开时的快照整节写回——
     菜单 items 在渲染期构建，菜单开着期间设置窗改动了 blockedSessions 时，
     快照整节写回会静默回退对方的改动。写前现取最新基底。 */
  const setBlocked = (mode: "add" | "remove", id: string) => {
    const cur = useSettingsStore.getState().general.media;
    const list = cur?.blockedSessions ?? [];
    const blockedSessions = mode === "add" ? (list.includes(id) ? list : [...list, id]) : list.filter((b) => b !== id);
    useSettingsStore.getState().setGeneral({
      media: {
        pauseOthers: cur?.pauseOthers ?? false,
        blockedSessions,
        focusPause: cur?.focusPause === true
      }
    });
  };

  /* W-123/W-131 卡片右键：多媒体会话选择器。锁定点击会话名；「隐藏播放源…」
     二级弹出选择要隐藏的应用；已隐藏项在菜单底部点击恢复。 */
  const menuAnchor = useRef({ x: 0, y: 0 });
  const reopenMenuAtAnchor = (items: Parameters<typeof openContextMenu>[1]) => {
    const { x, y } = menuAnchor.current;
    openContextMenu({ clientX: x, clientY: y, preventDefault() {}, stopPropagation() {} }, items);
  };
  const onSessionsMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    menuAnchor.current = { x: e.clientX, y: e.clientY };
    const visible = sessions.filter((s) => !s.blocked);
    const hidden = sessions.filter((s) => s.blocked);
    const pauseOthers = mediaPrefs?.pauseOthers ?? false;
    openContextMenu(e, [
      /* 勾选态走 ctx-item-icon（lucide Check）；未选中传 null 占位，
         图标列不塌、标签对齐——此前是 "✓ "/"全角空格" 文本前缀 hack。 */
      { label: tr("自动选择播放源"), icon: sessionId ? <Check size={15} /> : null, onSelect: () => setSessionId(null) },
      { type: "separator" as const },
      ...visible.map((s) => ({
        label: s.name,
        /* 在播标记走 icon 列（与勾选同位）：此前是 " ▶" 文本前缀 hack。 */
        icon: s.id === sessionId ? <Check size={15} /> : s.playing ? <Play size={14} /> : null,
        onSelect: () => setSessionId(s.id)
      })),
      ...(visible.length > 0
        ? ([
            { type: "separator" as const },
            {
              label: tr("独占播放"),
              icon: pauseOthers ? <Check size={15} /> : null,
              onSelect: () => {
                /* MF-1：菜单 items 渲染期构建，现取最新基底再翻转（同 setBlocked）。 */
                const cur = useSettingsStore.getState().general.media;
                useSettingsStore.getState().setGeneral({
                  media: {
                    pauseOthers: !(cur?.pauseOthers ?? false),
                    blockedSessions: cur?.blockedSessions ?? [],
                    focusPause: cur?.focusPause === true
                  }
                });
              }
            },
            {
              label: tr("隐藏播放源…"),
              onSelect: () =>
                reopenMenuAtAnchor(
                  visible.map((s) => ({
                    label: s.name,
                    onSelect: () => setBlocked("add", s.id)
                  }))
                )
            }
          ] as Parameters<typeof openContextMenu>[1])
        : []),
      ...(hidden.length > 0
        ? ([
            { type: "separator" as const },
            ...hidden.map((s) => ({
              label: `${tr("已隐藏")} · ${s.name}`,
              onSelect: () => setBlocked("remove", s.id)
            }))
          ] as Parameters<typeof openContextMenu>[1])
        : [])
    ]);
  };

  /** W-121 组件右键 → 统一就地配置弹层（B1；原勾选式快捷菜单已删除）。
      类型取实例真实注册类型：nowplaying 实例布局锁定，快捷表只收卡片专属
      开关（进度条/居中/随机循环/滚轮音量），频谱字段只在音乐类型出现。 */
  const rootRef = useRef<HTMLDivElement>(null);
  const [configOpen, setConfigOpen] = useState(false);
  const [configAnchor, setConfigAnchor] = useState<PopoverAnchor>({ x: 0, y: 0, w: 0, h: 0 });
  const realType = useWidgetStore((s) => s.instances.find((i) => i.id === instanceId)?.type) ?? "music";
  const onContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const r = rootRef.current?.getBoundingClientRect();
    /* gBCR 视觉坐标 → 布局单位：÷uiZoom（PopoverAnchor 契约要求布局单位，
       与 ClockWidget/DockTile 同款换算），否则缩放 ≠100% 时弹层漂移。 */
    if (r) {
      const z = uiZoom();
      setConfigAnchor({ x: r.x / z, y: r.y / z, w: r.width / z, h: r.height / z });
    }
    setConfigOpen(true);
  };

  const showSpectrum = layout === "spectrum" || layout === "both";
  const showCard = layout === "nowplaying" || layout === "both";
  levelVisibleRef.current = showSpectrum && showStatusText;
  /* 采集降级提示：本实例配置含麦克风但管线报告 capture 源打开失败。 */
  const micUnavailable =
    mode !== "playback" && audioStatus?.sources?.some((s) => s.kind === "capture" && !s.ok) === true;
  /* 口径冲突提示：进程级单管线的当前参数与本实例配置不一致（别的窗口/实例
   * 后启动顶掉了口径，频谱事件是别人口径的）。 */
  const followGlobal = !!audioStatus && (audioStatus.mode !== mode || audioStatus.dist !== dist);

  return (
    <div
      ref={rootRef}
      className={`music music-pure${transparent ? " transparent" : ""}${active ? " live" : ""}${active ? "" : " idle"}`}
      onContextMenu={onContextMenu}
    >
      {showCard && <NowPlayingCard onSessionsMenu={onSessionsMenu} options={cardOptions} />}
      {showSpectrum && (
        <div className="music-pure-visual" style={{ "--music-visual-h": visualHeightPct } as React.CSSProperties}>
          <AudioVisualizer
            style={visualStyle}
            height="100%"
            mode={mode}
            colorMode={colorMode}
            gain={gain}
            smoothing={smoothing}
            bandCount={bandCount}
            peakHold={peakHold}
            dist={dist}
          />
        </div>
      )}
      {showSpectrum && showStatusText && (
        <div className="music-pure-bar">
          <span className="music-pure-status" key={active ? "live" : "idle"}>
            <span className="music-pure-dot" aria-hidden="true" />
            {active ? <Volume2 size={13} /> : <AudioLines size={13} />}
            <span>{active ? tr("正在发声") : tr("监听中")}</span>
          </span>
          <span className="music-pure-hint">
            {/* W-120 响度数值：简易 VU 表读数；迷你电平条以 scaleX 呈现同一数值。 */}
            <span className="music-pure-level">{levelPct}%</span>
            <span className="music-pure-meter" aria-hidden="true">
              <i style={{ transform: `scaleX(${levelPct / 100})` }} />
            </span>
            {mode === "microphone" ? <Mic size={12} /> : <Activity size={12} />}
            {mode === "microphone"
              ? tr("麦克风实时频谱")
              : mode === "both"
                ? tr("播放 + 麦克风实时频谱")
                : tr("系统音频实时频谱")}
            {micUnavailable && (
              <span
                className="music-pure-flag is-warn"
                title={tr("默认麦克风不可用（被占用/隐私设置），仅显示其余来源")}
              >
                · {tr("麦克风不可用")}
              </span>
            )}
            {followGlobal && (
              <span className="music-pure-flag" title={tr("其它小组件配置了不同的检测源/分布，频谱已跟随全局口径")}>
                · {tr("跟随全局")}
              </span>
            )}
          </span>
        </div>
      )}

      <WidgetConfigPopover
        instanceId={instanceId}
        widgetType={realType}
        anchor={configAnchor}
        open={configOpen}
        onClose={() => setConfigOpen(false)}
      />
    </div>
  );
}

/** W-129 「正在播放」作为独立小组件类型：复用 MusicWidget，锁定卡片布局。 */
export function NowPlayingWidget({ instanceId }: { instanceId: string }) {
  return <MusicWidget instanceId={instanceId} forceLayout="nowplaying" />;
}
