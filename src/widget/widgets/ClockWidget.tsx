/**
 * 时钟小组件：数字时钟（多时区）+ 模拟表盘 + 秒表 + 番茄钟迷你入口。
 * 时区校验结果模块级缓存（P-perf），表盘静态子树提取为常量元素。
 * 配置经统一就地弹层 WidgetConfigPopover（B1）：齿轮按钮打开，锚定本组件
 * 矩形；此前的自搓弹层（原生 checkbox/pill radio）已删除。
 */
import { useMemo, useRef, useState } from "react";
import { useWidgetConfigValues } from "../widget-config";
import { useT } from "../../i18n-lite";
import { useSettingsStore } from "../../store/settings-store";
import { useNow } from "../../lib/use-now";
import { useIdleDecor } from "../../lib/idle-decor";
import { useVisibleRafLoop } from "../../lib/use-visible-raf";
import { uiZoom } from "../../lib/ui-zoom";
import { cityOf } from "../clock-timezones";
import { getTimeFormatter as fmt, isValidTimeZone } from "./clock-shared";
import { clockDateText, clockTimeText } from "./surface/clock";
import { WidgetConfigPopover, type PopoverAnchor } from "../WidgetConfigPopover";

/** 数字逐位渲染（#39）：每位数字以「位置+字面值」为 key，只有变化的位
    重挂载并播滑入动画。animate=false 时（秒表厘秒位等每帧变化的场景）
    不挂动画类，否则 key 每帧变化 → 入场动画每帧重播，数字始终停在
    位移首帧造成抖动。 */
function Digits({ text, animate = true }: { text: string; animate?: boolean }) {
  return (
    <>
      {Array.from(text).map((ch, i) =>
        /\d/.test(ch) ? (
          <span className={animate ? "clock-digit" : undefined} key={`${i}-${ch}`}>
            {ch}
          </span>
        ) : (
          <span key={`${i}-s`}>{ch}</span>
        )
      )}
    </>
  );
}

/**/
type StopwatchSession = { base: number; start: number; elapsed: number };

function Stopwatch({
  running,
  setRunning,
  session
}: {
  running: boolean;
  setRunning: React.Dispatch<React.SetStateAction<boolean>>;
  session: { readonly current: StopwatchSession };
}) {
  const tr = useT();
  const [, tickSecond] = useState(0);
  const lastSecRef = useRef(-1);
  const csRef = useRef<HTMLSpanElement>(null);
  /* 百分秒文本 30fps 刷新（~33ms 间隔）而非每帧：人眼对百分秒两位的流畅度
     感知到此为止，省掉高频 textContent 写与布局无效化。
     F4-02：不可见（窗口隐藏 / 层隐藏 / 画布被完全遮挡）时**停排帧**——此前
     循环照跑 30fps 直写 + 1Hz setState；恢复可见重新入列，读数每帧按
     performance.now 现算，不丢时。壳（入列 / 停排 / 恢复 / 取消）统一走
     useVisibleRafLoop，本组件只留「这一帧画什么」。 */
  const CS_INTERVAL_MS = 33;
  /* 节流基准必须跨渲染存活：局部量会随组件重渲（含 onFrame 换引用）归零，
     退化成每帧都写 textContent。 */
  const lastPaintRef = useRef(0);
  /* raf: ok 计时数据（百分秒文本）非装饰动画，30fps 已限速 */
  useVisibleRafLoop(running, (now) => {
    session.current.elapsed = session.current.base + (performance.now() - session.current.start);
    if (now - lastPaintRef.current >= CS_INTERVAL_MS) {
      lastPaintRef.current = now;
      if (csRef.current) {
        csRef.current.textContent = String(Math.floor((session.current.elapsed % 1000) / 10)).padStart(2, "0");
      }
    }
    const total = Math.floor(session.current.elapsed / 1000);
    if (total !== lastSecRef.current) {
      lastSecRef.current = total;
      tickSecond((v) => v + 1);
    }
  });
  /* X-22：running 时读数现算（base + now − start）而非上次 rAF 采样——
     表冠切回的重挂首帧即显示含隐藏期的正确值，不等下一拍采样。 */
  const snap = running ? session.current.base + (performance.now() - session.current.start) : session.current.elapsed;
  const total = Math.floor(snap / 1000);
  const mm = String(Math.floor(total / 60)).padStart(2, "0");
  const ss = String(total % 60).padStart(2, "0");
  const cs = String(Math.floor((snap % 1000) / 10)).padStart(2, "0");
  return (
    <div className="clock-stopwatch">
      <div className="clock-stopwatch-time">
        <Digits text={mm} />:<Digits text={ss} />.<span ref={csRef}>{cs}</span>
      </div>
      <div className="clock-stopwatch-actions">
        <button
          className={`clock-stopwatch-btn${running ? " stop" : ""}`}
          onClick={() => {
            if (running) session.current.base = session.current.elapsed;
            /* X-22：开始时在此给分段起点盖章——原实现在 effect 内
               startRef=performance.now()，「切回续跑」的挂载会被错当新
               分段，隐藏期计时被清零。 */
            else session.current.start = performance.now();
            setRunning((v) => !v);
          }}
        >
          {running ? tr("停止") : tr("开始")}
        </button>
        <button
          className="clock-stopwatch-btn"
          onClick={() => {
            setRunning(false);
            session.current.base = 0;
            session.current.start = 0;
            session.current.elapsed = 0;
            lastSecRef.current = -1;
            if (csRef.current) csRef.current.textContent = "00";
            tickSecond((v) => v + 1);
          }}
        >
          {tr("归零")}
        </button>
      </div>
    </div>
  );
}

/* W-002 模拟表盘：SVG 指针时钟，指针角度随当前时间平滑旋转。 */

/* P-perf：表盘数字与 60 根刻度是纯静态 SVG 子树，提取为模块级常量元素。
   此前随每秒 tick 重新创建 64 个 React 元素再走一遍 reconcile。 */
const ANALOG_FACE_STATIC = (
  <>
    {[12, 3, 6, 9].map((n, i) => {
      const a = (i * 90 - 90) * (Math.PI / 180);
      return (
        <text
          key={n}
          className="clock-analog-num"
          x={50 + Math.cos(a) * 37}
          y={50 + Math.sin(a) * 37}
          textAnchor="middle"
          dominantBaseline="central"
        >
          {n}
        </text>
      );
    })}
    {Array.from({ length: 60 }, (_, i) => {
      const a = (i * 6 - 90) * (Math.PI / 180);
      const major = i % 5 === 0;
      const r1 = major ? 40 : 43;
      return (
        <line
          key={i}
          className={`clock-analog-tick${major ? " major" : ""}`}
          x1={50 + Math.cos(a) * r1}
          y1={50 + Math.sin(a) * r1}
          x2={50 + Math.cos(a) * 45}
          y2={50 + Math.sin(a) * 45}
        />
      );
    })}
  </>
);

function AnalogFace({ now, showSeconds }: { now: Date; showSeconds: boolean }) {
  const h = now.getHours() % 12;
  const m = now.getMinutes();
  const s = now.getSeconds();
  const degH = (h + m / 60) * 30;
  const degM = (m + s / 60) * 6;
  /* 秒针角度 = 纪元秒 × 6：严格单调（每分钟 354°→0° 不再整圈倒转），
     且是纯时间函数——旧版在渲染期对 ref 做累加，属并发渲染反模式
     （渲染被重放会双倍累加）。角度数值随纪元增长，CSS double 精度足够。 */
  const degS = Math.floor(now.getTime() / 1000) * 6;
  return (
    <svg className="clock-analog" viewBox="0 0 100 100" aria-hidden="true">
      <circle className="clock-analog-face" cx="50" cy="50" r="47" />
      {ANALOG_FACE_STATIC}
      <line
        className="clock-analog-hand hour"
        x1="50"
        y1="50"
        x2="50"
        y2="27"
        style={{ transform: `rotate(${degH}deg)`, transformOrigin: "50px 50px" }}
      />
      <line
        className="clock-analog-hand minute"
        x1="50"
        y1="50"
        x2="50"
        y2="18"
        style={{ transform: `rotate(${degM}deg)`, transformOrigin: "50px 50px" }}
      />
      {showSeconds && (
        <line
          className="clock-analog-hand second"
          x1="50"
          y1="56"
          x2="50"
          y2="15"
          style={{ transform: `rotate(${degS}deg)`, transformOrigin: "50px 50px" }}
        />
      )}
      <circle className="clock-analog-pin" cx="50" cy="50" r="2.4" />
    </svg>
  );
}

export function ClockWidget({ instanceId }: { instanceId: string }) {
  const tr = useT();
  const { config } = useWidgetConfigValues(instanceId, "clock");
  /* B1 统一就地配置弹层：齿轮打开，锚定本组件矩形（打开瞬间测量）。 */
  const rootRef = useRef<HTMLDivElement>(null);
  const [configOpen, setConfigOpen] = useState(false);
  const [configAnchor, setConfigAnchor] = useState<PopoverAnchor>({ x: 0, y: 0, w: 0, h: 0 });
  const openConfig = () => {
    const r = rootRef.current?.getBoundingClientRect();
    /* U-1：gBCR 是视觉坐标，PopoverAnchor 契约要求布局单位——除回 uiZoom
       （与 DockTile 的换算同款），否则缩放 ≠100% 时弹层漂移。 */
    if (r) {
      const z = uiZoom();
      setConfigAnchor({ x: r.x / z, y: r.y / z, w: r.width / z, h: r.height / z });
    }
    setConfigOpen(true);
  };
  /* G-9 空闲降频：presence Idle 期间降为 30s 档并收起秒位——秒级翻牌是
     桌面层空闲 CPU/GPU 的常驻大头（动态实测 ~0.47 单核）；分钟级照常走。
     任何输入立即恢复秒级。秒表/倒计时等主动计时不受影响（各自独立节拍）。 */
  const idleDecor = useIdleDecor();
  const now = useNow(idleDecor ? 30_000 : 1000);

  const showSeconds = config.showSeconds && !idleDecor;
  const hour12 = config.hour12;
  const style = config.style;
  const showDate = config.showDate;
  const showWeekday = config.showWeekday;
  const weekdayStyle = config.weekdayStyle;
  const transparentBg = config.transparent;
  const timeZone = config.timeZone;
  // P2（审计修复）：zones 此前只做 Array.isArray 检查，非字符串元素会传入
  // Intl 的 timeZone 抛 RangeError 把整卡打进错误边界。这里过滤非法元素，
  // 并用 try/catch 预检每个时区标识符（畸形时区直接丢弃）。
  const zones = config.zones.filter((z) => isValidTimeZone(z));
  const face = config.face;
  const dateStyle = config.dateStyle;
  const fontScale = config.fontScale;
  const customColor = config.color;
  /* W-003 时钟 ↔ 秒表切换（组件内 state，不持久化）。 */
  const [stopwatch, setStopwatch] = useState(false);
  /* X-22（第五轮审查修复）：秒表会话提升到本层（running / base / start /
     elapsed 见 Stopwatch 注释）——表冠切换只卸载秒表视图，会话不丢，
     切回计时连续。选「提升状态」而非「保持挂载 display:none」：后者隐藏期
     rAF 循环照跑（30fps textContent 写 + 1Hz 重渲），违背本组件 P-perf 的
     常驻降载路线；提升后卸载即 cancelAnimationFrame，隐藏期零渲染开销，
     计时由 performance.now 单调钟差值续算（对照独立 StopwatchWidget 的
     持久化，此处至少做到视图级不丢）。 */
  const [swRunning, setSwRunning] = useState(false);
  const swSession = useRef<StopwatchSession>({ base: 0, start: 0, elapsed: 0 });

  const tz: string | undefined = timeZone === "auto" ? undefined : timeZone;
  const lang = useSettingsStore((s) => s.general.language);
  const locale = lang === "English" ? "en-US" : "zh-CN";
  const time = clockTimeText(now, locale, { hour12, showSeconds, timeZone: tz });

  /* P-perf：weekday/date 一天只变一次——以「当日键」为记忆化依据（useNow
     每秒换引用，直接依赖 now 会让 useMemo 每秒失效重算整段日期字符串）。
     文案口径（auto / zh / slash 三种日期格式）与磁贴、侧栏同源，见
     `widgets/surface/clock`。 */
  const dayKey = fmt("en-US", { year: "numeric", month: "2-digit", day: "2-digit" }, tz).format(now);
  // W-004 日期格式：auto 沿用英文长格式；zh 输出中文「8月17日」；slash 输出 yyyy/MM/dd。
  const date = useMemo(
    () => clockDateText(now, locale, tz, { showWeekday, weekdayStyle, dateStyle }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 日期字符串以 dayKey 为失效键，避免 now 每秒失效整段重算
    [dayKey, dateStyle, showWeekday, weekdayStyle, tz, locale]
  );

  const styleGap = style === "compact" ? 2 : style === "loose" ? 16 : 8;
  const timeClass = style === "compact" ? "compact" : style === "loose" ? "loose" : "";
  /* W-005 字号/颜色：CSS 变量注入，主时间与世界时钟共用。 */
  const cssVars = {
    "--clock-scale": fontScale,
    ...(customColor ? { color: customColor } : {})
  } as React.CSSProperties;

  /* W-001 世界时钟：zones 非空时按城市并列（每个城市 HH:mm + 城市名）。
     options 对象提出渲染外只建一次，formatter 走缓存。 */
  const worldClock = zones.length > 0;
  const worldOpts: Intl.DateTimeFormatOptions = {
    hour: "2-digit",
    minute: "2-digit",
    second: showSeconds ? "2-digit" : undefined,
    hour12
  };

  return (
    <div
      ref={rootRef}
      className={`widget-clock${transparentBg ? " transparent" : ""}`}
      style={{ gap: styleGap, ...cssVars }}
    >
      {stopwatch ? (
        <Stopwatch running={swRunning} setRunning={setSwRunning} session={swSession} />
      ) : worldClock ? (
        <div className="clock-world">
          {zones.map((z, i) => (
            <div className="clock-world-row" key={z} style={{ "--sti": i } as React.CSSProperties}>
              <span className="clock-world-city">{tr(cityOf(z))}</span>
              <span className="clock-world-time">
                <Digits text={fmt(locale, worldOpts, z).format(now)} />
              </span>
            </div>
          ))}
        </div>
      ) : face === "analog" ? (
        <AnalogFace now={now} showSeconds={showSeconds} />
      ) : (
        <div className={`widget-clock-time ${timeClass}`}>
          <Digits text={time} />
        </div>
      )}
      {!stopwatch && showDate && !worldClock && <div className="widget-clock-date">{date}</div>}
      {/* W-003 表冠按钮：时钟 ↔ 秒表切换 */}
      <button
        className={`clock-crown-btn${stopwatch ? " active" : ""}`}
        onClick={(e) => {
          e.stopPropagation();
          setStopwatch((v) => !v);
        }}
        title={stopwatch ? tr("返回时钟") : tr("秒表")}
        aria-label={stopwatch ? tr("返回时钟") : tr("秒表")}
        data-interactive
      >
        <svg
          width="13"
          height="13"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
        >
          {stopwatch ? (
            <>
              <circle cx="12" cy="12" r="9" />
              <path d="M12 7v5l3 3" />
            </>
          ) : (
            <>
              <circle cx="12" cy="13" r="8" />
              <path d="M12 9v4l2.5 2.5" />
              <path d="M9 2h6" />
              <path d="M12 2v3" />
            </>
          )}
        </svg>
      </button>

      {/* B1：齿轮打开统一就地配置弹层（原自搓弹层已删除，字段见 QUICK_CONFIG_FIELDS.clock） */}
      <button
        className="clock-settings-btn"
        onClick={(e) => {
          e.stopPropagation();
          openConfig();
        }}
        title={tr("时钟设置")}
        aria-label={tr("时钟设置")}
        aria-haspopup="dialog"
        aria-expanded={configOpen}
        data-interactive
      >
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <circle cx="12" cy="12" r="3" />
          <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
        </svg>
      </button>

      <WidgetConfigPopover
        instanceId={instanceId}
        widgetType="clock"
        anchor={configAnchor}
        open={configOpen}
        onClose={() => setConfigOpen(false)}
      />
    </div>
  );
}
