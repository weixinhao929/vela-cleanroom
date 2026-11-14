/**/
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { prefersReducedMotion } from "../../lib/anim";
import { musicTime } from "./surface/music";

/** 橡皮拉伸的渐近上限（px）：拖出端外再远，可见伸长也不会超过它。 */
const MAX_PULL = 14;
/** 与上一渲染帧的百分比差 > 此值视为数据跳变（换曲 / seek 回填），旁路过渡。 */
const SNAP_PCT = 15;
/** 进度显示的节拍（1Hz）：一次 style 写就够，越多越触发命中采集。 */
const TICK_MS = 1000;
/** 拉伸时的横向收窄幅度（弹性体被拉长会变细，ElasticSlider 同款 22%）。 */
const SQUASH_RATIO = 0.22;

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

/**
 * 橡皮位移：sigmoid 归一到 [0, MAX_PULL]（与 ElasticSlider 同一公式）。
 * 一阶导在 0 处最大、随距离递减——手感是「先松后紧」，而不是线性拉长。
 */
function rubber(distance: number): number {
  return 2 * (1 / (1 + Math.exp(-distance / MAX_PULL)) - 0.5) * MAX_PULL;
}

/** 媒体时间格式见 `surface/music`（§1.9：与侧栏迷你卡同源）。 */
const fmtTime = musicTime;

/**
 * 弹性拉伸是否开放（指针事件里现读，不订阅）：
 *  - `prefersReducedMotion()` 同时含「减少动态」总闸与 OS 偏好；
 *  - `data-fx-off` 是主题引擎写入的逐特效开关，CSS 侧用同一个属性名门控
 *    （`html:not([data-fx-off~="elastic"])`）——两边同源同口径，不存在两套开关。
 * 读根属性只花一次字符串比较，不必为一个四元组拉一份 store 订阅进桌面层常驻卡片。
 */
function elasticAllowed(): boolean {
  if (typeof document === "undefined" || prefersReducedMotion()) return false;
  const off = document.documentElement.getAttribute("data-fx-off") ?? "";
  return !off.split(/\s+/).includes("elastic");
}

/** 类名前缀：np = 卡片（tools.css）/ mi = 沉浸页（feature-immersive.css）。 */
type Variant = "np" | "mi";

/** 两套变体的类名点位（字面量表：CSS 死类门禁按字面量核对消费）。 */
const CLASSES: Record<Variant, { row: string; time: string; hit: string; bar: string; fill: string; bubble: string }> =
  {
    np: {
      row: "np-progress",
      time: "np-time",
      hit: "np-bar-hit",
      bar: "np-bar",
      fill: "np-bar-fill",
      /* 卡片轨道太窄，不开气泡（无对应 CSS 规则）。 */
      bubble: ""
    },
    mi: {
      row: "mi-progress",
      time: "mi-time",
      hit: "mi-bar-hit",
      bar: "mi-bar",
      fill: "mi-bar-fill",
      bubble: "mi-bar-bubble"
    }
  };

/** 一次拖动中的快照：落点比例 + 端点外拉伸量 + 当帧量到的轨道长度。 */
type Drag = {
  ratio: number;
  /** "" = 没拖出端外；start / end = 拉伸方向（决定 transform-origin）。 */
  dir: "" | "start" | "end";
  pull: number;
  length: number;
};

export function ElasticSeekBar({
  variant,
  duration,
  position,
  seekable,
  onSeek,
  ariaLabel,
  bubble = false
}: {
  variant: Variant;
  /** 总时长（秒）；<= 0（直播 / 流媒体未上报）时只留已播时间。 */
  duration: number;
  /** 当前播放位置（秒）：250ms 插值推进的原值，节流在本组件内做。 */
  position: number;
  /** 会话是否上报定位能力；不可定位时整条轨道禁用指针与键盘。 */
  seekable: boolean;
  onSeek: (sec: number) => void;
  ariaLabel: string;
  /** 拖动时是否挂跟随气泡（轨道够宽的沉浸页开启）。 */
  bubble?: boolean;
}) {
  /* 弹性拉伸只在「弹性反馈」开 + 非减动效时生效：关闭时拖出端外只做钳制，
     不引入突兀的橡皮形变（与 CSS 侧同一条门控口径，见 elasticAllowed）。 */
  const cls = CLASSES[variant];
  const hitRef = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<Drag | null>(null);

  /* ---- 显示节流：1Hz 采样 + 大跳立即追平 ---- */
  const basePct = duration > 0 ? Math.min(100, (position / duration) * 100) : 0;
  const basePctRef = useRef(basePct);
  basePctRef.current = basePct;
  const [shownPct, setShownPct] = useState(basePct);
  useEffect(() => {
    /* 大跳立即追平（换曲 / seek 落点回填），常规推进交给 1s 节拍。 */
    if (Math.abs(basePct - shownPct) > SNAP_PCT) setShownPct(basePct);
  }, [basePct, shownPct]);
  useEffect(() => {
    const iv = window.setInterval(() => {
      if (document.hidden) return;
      setShownPct(basePctRef.current);
    }, TICK_MS);
    return () => window.clearInterval(iv);
  }, []);

  /* 拖动期用落点直显；其余时刻用节流值。 */
  const pct = drag ? drag.ratio * 100 : shownPct;
  /* 与上一渲染帧的差值决定是否旁路过渡（.snap）：>15% 视为数据跳变。 */
  const lastPct = useRef(pct);
  useLayoutEffect(() => {
    lastPct.current = pct;
  });
  const snapped = Math.abs(pct - lastPct.current) > SNAP_PCT;

  /* ---- 指针 → 落点 + 橡皮拉伸 ---- */
  /** 量一次轨道（gBCR 只在指针事件里调，渲染期不碰布局）。 */
  const measure = (): DOMRect | null => {
    const rect = hitRef.current?.getBoundingClientRect();
    return rect && rect.width > 0 ? rect : null;
  };
  /** 指针横坐标 → 拖动快照（端外位移换算成橡皮伸长量）。 */
  const dragAt = (clientX: number, rect: DOMRect): Drag => {
    const raw = (clientX - rect.left) / rect.width;
    const over = raw < 0 ? -raw * rect.width : raw > 1 ? (raw - 1) * rect.width : 0;
    const pull = over > 0 && elasticAllowed() ? rubber(over) : 0;
    return {
      ratio: clamp01(raw),
      dir: pull > 0 ? (raw < 0 ? "start" : "end") : "",
      pull,
      length: rect.width
    };
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    /* 右键/中键不开拖动（button 缺省 0，缺省事件也能进来）。 */
    if (!seekable || !(duration > 0) || e.button > 0) return;
    const rect = measure();
    if (!rect) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    /* 点击即跳（ElasticSlider jumpToClick 默认口径）：落点直接成为预览值。 */
    setDrag(dragAt(e.clientX, rect));
  };
  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!drag) return;
    const rect = measure();
    if (rect) setDrag(dragAt(e.clientX, rect));
  };
  /* 松手才下发 seek：拖动中只做预览，避免一键一拍的 IPC 风暴。
     锚点：下发时同批量把显示值钉到落点——否则第一帧会回跳到 1s 前的
     采样值（seekTo 虽乐观跳转，也要等下一帧才进 props）；`取消` 不走这步，
     填充应当按真实进度归位。 */
  const release = (e: React.PointerEvent<HTMLDivElement>, commit: boolean) => {
    if (!drag) return;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
    const rect = measure();
    const next = rect ? dragAt(e.clientX, rect) : drag;
    if (commit) setShownPct(next.ratio * 100);
    setDrag(null);
    if (commit) onSeek(next.ratio * duration);
  };

  /* 键盘 seek（a11y）：←/→ ±5s（Shift ±30s）、Home/End 到首尾；不可 seek
   * 或时长未知（直播）时与拖动同口径禁用。 */
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!seekable || !(duration > 0)) return;
    const step = e.shiftKey ? 30 : 5;
    let next: number | null = null;
    if (e.key === "ArrowRight" || e.key === "ArrowUp") next = Math.min(duration, position + step);
    else if (e.key === "ArrowLeft" || e.key === "ArrowDown") next = Math.max(0, position - step);
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = duration;
    if (next == null) return;
    e.preventDefault();
    /* 与拖动同口径：显示值立即跟到新位置，不等 1s 采样节拍。 */
    setShownPct(Math.min(100, (next / duration) * 100));
    onSeek(next);
  };

  /* 拉伸由两个自定义属性表达，交给 CSS 的 scale() 组合：
     --seek-sx      = 沿轴伸长（1 + 伸长量 / 轨道长）
     --seek-squash  = 横向收窄（乘进 CSS 里 hover 加粗的 --seek-sy，两者不打架）
     松手时 style 整块撤掉 → 属性回落到 1 → 由 CSS 的弹簧过渡负责回弹。 */
  const stretchStyle: CSSProperties | undefined =
    drag && drag.pull > 0
      ? ({
          "--seek-sx": (1 + drag.pull / Math.max(1, drag.length)).toFixed(4),
          "--seek-squash": (1 - SQUASH_RATIO * Math.min(1, drag.pull / MAX_PULL)).toFixed(3)
        } as CSSProperties)
      : undefined;

  const displayPos = drag ? drag.ratio * duration : position;
  const hasBar = duration > 0;
  /* 气泡贴边时不越出轨道：8%–92% 的落点区间内跟随。 */
  const bubblePct = Math.min(92, Math.max(8, pct));
  /* 拉伸方向用 ref 留一拍：松手回弹期间继续沿用同一个 transform-origin，
     否则原点回到中心会瞬间把左端“拉”掉一截（肉眼就是回弹前的顿挫）；
     静止时 scaleX = 1，原点取哪个值都无所谓。 */
  const lastDir = useRef<"" | "start" | "end">("");
  if (drag?.dir) lastDir.current = drag.dir;
  const stretchDir = drag?.dir || lastDir.current;

  return (
    <div className={cls.row}>
      <span className={cls.time}>{fmtTime(displayPos)}</span>
      {hasBar && (
        <div
          ref={hitRef}
          className={`${cls.hit}${seekable ? "" : " is-disabled"}${drag ? " is-dragging" : ""}`}
          role="slider"
          aria-label={ariaLabel}
          aria-valuemin={0}
          aria-valuemax={duration}
          aria-valuenow={displayPos}
          aria-valuetext={`${fmtTime(displayPos)} / ${fmtTime(duration)}`}
          aria-disabled={!seekable}
          tabIndex={seekable ? 0 : -1}
          data-interactive={seekable || undefined}
          data-stretch={stretchDir || undefined}
          style={stretchStyle}
          onKeyDown={onKeyDown}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={(e) => release(e, true)}
          onPointerCancel={(e) => release(e, false)}
          onLostPointerCapture={() => setDrag((d) => (d ? null : d))}
        >
          <div className={cls.bar}>
            <div className={`${cls.fill}${snapped ? " snap" : ""}`} style={{ transform: `scaleX(${pct / 100})` }} />
          </div>
          {bubble && cls.bubble && drag && (
            <span className={cls.bubble} style={{ left: `${bubblePct}%` }} aria-hidden="true">
              {fmtTime(displayPos)}
            </span>
          )}
        </div>
      )}
      {hasBar && <span className={cls.time}>{fmtTime(duration)}</span>}
    </div>
  );
}
