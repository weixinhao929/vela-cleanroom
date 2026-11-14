/**
 * 时钟 surface model（§1.9）：时间 / 日期 / 秒进度的唯一格式化口径。
 *
 * 画布卡片（`ClockWidget`，含世界时钟多时区行）、灵动岛磁贴（`ClockMini`）与
 * 侧栏迷你卡（`ClockView`）三处各自构造 options、各自决定时区回退；§1.5 已把
 * formatter 缓存与时区预检收进 `clock-shared`，这里再收「读什么、怎么拼」。
 *
 * 纯函数：时间由调用方传入（`useNow` 节拍留在各面，见各组件性能注释）。
 */
import { getTimeFormatter, safeTimeZone } from "../clock-shared";

type ClockTextConfig = {
  hour12?: boolean;
  showSeconds?: boolean;
  /** 组件配置里的时区；"auto" / 空 / 非法回落到本地时区。 */
  timeZone?: string | undefined;
};

/** HH:mm(:ss)，按配置的 12/24 小时制与时区。 */
export function clockTimeText(now: Date, locale: string, cfg: ClockTextConfig = {}): string {
  return getTimeFormatter(
    locale,
    {
      hour: "2-digit",
      minute: "2-digit",
      second: cfg.showSeconds ? "2-digit" : undefined,
      hour12: cfg.hour12 !== false
    },
    safeTimeZone(cfg.timeZone)
  ).format(now);
}

type ClockDateConfig = {
  showWeekday?: boolean;
  weekdayStyle?: "short" | "long";
  /** auto = 英文长格式；zh = 中文「8月17日」；slash = yyyy/MM/dd。 */
  dateStyle?: "auto" | "zh" | "slash";
};

/**
 * 卡片式日期行。调用方应以「当日键」为 memo 失效依据（`now` 每秒换引用，
 * 直接依赖会让整段日期字符串每秒重算）。
 */
export function clockDateText(
  now: Date,
  locale: string,
  timeZone: string | undefined,
  cfg: ClockDateConfig = {}
): string {
  const tz = safeTimeZone(timeZone);
  const { showWeekday = true, weekdayStyle = "long", dateStyle = "auto" } = cfg;
  const weekday = getTimeFormatter(locale, { weekday: weekdayStyle }, tz).format(now);
  if (dateStyle === "zh") {
    const zh = getTimeFormatter("zh-CN", { month: "long", day: "numeric" }, tz).format(now);
    return showWeekday ? `${weekday} · ${zh}` : zh;
  }
  if (dateStyle === "slash") {
    const p = (n: number) => String(n).padStart(2, "0");
    const d = new Date(now.toLocaleString("en-US", { timeZone: tz }));
    const iso = `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())}`;
    return showWeekday ? `${weekday} · ${iso}` : iso;
  }
  return getTimeFormatter(
    "en-US",
    { weekday: showWeekday ? weekdayStyle : undefined, month: "long", day: "numeric" },
    tz
  ).format(now);
}

/** 侧栏迷你卡的紧凑日期行（月/日 + 星期，如 `8月17日 · 周一` 的本地化形态）。 */
export function clockShortDateText(now: Date, locale: string, timeZone: string | undefined): string {
  return getTimeFormatter(locale, { month: "short", day: "numeric", weekday: "short" }, safeTimeZone(timeZone)).format(
    now
  );
}
