/**
 * 天气共享缓存槽（localStorage `focus-desk.weather.cache.v1`，slot = lat/lon 各取三位
 * 小数）：WeatherWidget 拉取后写入富快照；WeatherMini / TodayOverview 只读
 * （需求 F-10「与卡片共享缓存槽，不重复请求」）。
 *
 * 例外两处只写「当前天气」（writeCurrentWeatherSlot）：天气站（展开页）自己拉取成功后
 * 回写，收起后磁贴不会退回「—」；磁贴在槽位缺失 / 过期时兜底拉一次——灵动岛里通过
 * 类型选择器加进来的天气磁贴没有绑定实例，桌面上又未必有天气卡片在维护缓存，此前
 * 这种磁贴永远显示「—」，只有点开才有温度。
 *
 * 读方要「跟着刷新」而不是挂载时读一次：localStorage 的 `storage` 事件只投递给
 * **其他**窗口，同窗口内卡片写缓存时磁贴收不到任何通知——写入口在这里统一派发
 * WEATHER_CACHE_EVENT，subscribeWeatherCache 同时监听它与跨窗口的 storage 事件。
 *
 * 本模块只提供底层原语（解析 / 读写 / 订阅 / 判龄）；「读槽 → 判新鲜 → 定时复查 →
 * 在途合并 → 失败退避」的会话节奏统一在 use-weather-slot，四个读方都经它取数。
 */

import { WEATHER_CACHE_KEY, WEATHER_NOTIFIED_KEY as NOTIFIED_ALERTS_KEY } from "../../lib/storage-keys";

export { WEATHER_CACHE_KEY };
/** 同窗口写入通知（CustomEvent，无 detail；订阅方自行重读）。 */
const WEATHER_CACHE_EVENT = "vela:weather-cache";
/** LRU 槽位上限：超出后按写入时刻 `at` 淘汰最旧的。 */
const MAX_SLOTS = 9;

/** 槽位里的「当前天气」字段（与 Open-Meteo current_weather 同名；卡片 CurrentWeather 同型）。 */
type CachedCurrentWeather = {
  temperature: number;
  weathercode: number;
  windspeed: number;
  apparent_temperature?: number;
};

export const weatherCacheSlot = (lat: number, lon: number): string => `${lat.toFixed(3)},${lon.toFixed(3)}`;

/** 读整份缓存表；缺失 / 损坏返回空表。 */
export function readWeatherCache<T = unknown>(): Record<string, T> {
  try {
    const raw = localStorage.getItem(WEATHER_CACHE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, T>) : {};
  } catch {
    return {};
  }
}

/** 写一个槽位（LRU 淘汰到 MAX_SLOTS）并通知本窗口订阅者。写失败静默。 */
export function writeWeatherCacheSlot<T extends { at: number }>(slot: string, snap: T): void {
  try {
    const all = readWeatherCache<T>();
    all[slot] = snap;
    const keys = Object.keys(all);
    if (keys.length > MAX_SLOTS) {
      keys.sort((a, b) => all[a].at - all[b].at);
      for (const k of keys.slice(0, keys.length - MAX_SLOTS)) delete all[k];
    }
    localStorage.setItem(WEATHER_CACHE_KEY, JSON.stringify(all));
  } catch {
    return;
  }
  try {
    window.dispatchEvent(new CustomEvent(WEATHER_CACHE_EVENT));
  } catch {
    // best-effort
  }
}

/** 可随当前天气一并合并的最小预报面（今日概览兜底拉取回写 hi/lo 用；
 *  卡片读槽时对缺失数组可选链兜底，部分字段缺失不会崩）。 */
type ForecastBrief = {
  time: string[];
  weathercode: number[];
  temperature_2m_max: number[];
  temperature_2m_min: number[];
  sunrise?: string[];
  sunset?: string[];
};

/**
 * 只更新一个槽位的「当前天气」（天气站回写 / 磁贴兜底拉取）：
 *  - 槽位已有卡片写的富快照 → 只换 weather / at（及给到的附加字段），预报 / 逐时 /
 *    预警等原样保留，不会把卡片的数据降级成只有温度；
 *  - 槽位缺失 → 补齐卡片快照的必填字段（forecast null / hourly [] / alerts []），
 *    卡片之后挂载从缓存播种时不会读到 undefined。
 *
 * @param lat - 城市纬度。
 * @param lon - 城市经度。
 * @param weather - 当前天气。
 * @param extra - 可选附加字段（未给的键不改动已有值；forecast 传本槽拉到的
 *   当日 hi/lo 等最小面，避免卡片不在运行时高低温长期停留旧值）。
 * @returns 无。写失败静默。
 */
export function writeCurrentWeatherSlot(
  lat: number,
  lon: number,
  weather: CachedCurrentWeather,
  extra: { humidity?: number | null; aqi?: number | null; uv?: number | null; forecast?: ForecastBrief | null } = {}
): void {
  const slot = weatherCacheSlot(lat, lon);
  const prev = readWeatherCache<Record<string, unknown>>()[slot];
  const base: Record<string, unknown> =
    prev && typeof prev === "object" ? prev : { forecast: null, hourly: [], humidity: null, alerts: [] };
  const next: Record<string, unknown> & { at: number } = { ...base, weather, at: Date.now() };
  if (extra.humidity !== undefined) next.humidity = extra.humidity;
  if (extra.aqi !== undefined) next.aqi = extra.aqi;
  if (extra.uv !== undefined) next.uv = extra.uv;
  /* FW2-01（P2）+ P2-23：短面**按日合并**进已有预报，而不是整块丢弃。
     今日概览只拉 forecast_days=1，此前「短面一律不覆盖」把它的当日 hi/lo 也
     丢了——槽位里若已有卡片写过的 5 天面，今日概览的高/低温就永远停在旧的那
     一天（`at` 却照常刷新，看起来还很「新鲜」）；只有今日概览、没有天气卡片
     的用户拿到的是若干天前的极值。
     现在：短面按 `time[0]`（当天）替换对应下标，其余天的条目原样保留；槽位
     原本没有预报时直接写入。长面（≥ 已有）仍然整块替换。 */
  if (extra.forecast !== undefined) {
    const merged = mergeForecast(base.forecast, extra.forecast);
    if (merged !== undefined) next.forecast = merged;
  }
  writeWeatherCacheSlot(slot, next);
}

/** 预报合并：`next` 覆盖同日的旧条目，其余旧条目保留；无旧面则直接用新面。 */
function mergeForecast(prev: unknown, next: ForecastBrief | null): ForecastBrief | null | undefined {
  if (next === null) return undefined; // 无新面：不动已有值
  const old = prev && typeof prev === "object" ? (prev as ForecastBrief) : null;
  const count = (v: ForecastBrief | null): number => (Array.isArray(v?.time) ? v.time.length : 0);
  if (!old || count(old) === 0) return next;
  if (count(next) >= count(old)) return next; // 等长或更长：新面权威
  /* 短面：只覆盖它自带的那几天（按下标对齐 time 序列，跨天偏差由 time 字符串
     校验兜底——对不上就整块保留旧面，绝不把不同日期的数值拼在一起）。 */
  const out: ForecastBrief = { ...old };
  const days = count(next);
  for (const key of ["time", "weathercode", "temperature_2m_max", "temperature_2m_min", "sunrise", "sunset"] as const) {
    const incoming = next[key];
    if (!Array.isArray(incoming)) continue;
    const baseArr = old[key];
    if (!Array.isArray(baseArr)) {
      (out[key] as unknown) = [...incoming];
      continue;
    }
    const merged = [...baseArr];
    for (let i = 0; i < days; i++) {
      // time 是日期真值：旧面同下标若不是同一天，放弃合并（保留旧面）。
      if (next.time[i] !== undefined && old.time[i] !== undefined && next.time[i] !== old.time[i]) {
        return old;
      }
      if (incoming[i] !== undefined) merged[i] = incoming[i] as never;
    }
    (out[key] as unknown) = merged;
  }
  return out;
}

/**
 * 订阅缓存变化（本窗口写入 + 其他窗口写入）。回调不带数据，订阅方重读 readWeatherCache。
 * 可直接作为 useSyncExternalStore 的 subscribe。
 */
export function subscribeWeatherCache(cb: () => void): () => void {
  const onLocal = () => cb();
  const onStorage = (e: StorageEvent) => {
    if (e.key === null || e.key === WEATHER_CACHE_KEY) cb();
  };
  window.addEventListener(WEATHER_CACHE_EVENT, onLocal);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(WEATHER_CACHE_EVENT, onLocal);
    window.removeEventListener("storage", onStorage);
  };
}

/** useSyncExternalStore 的快照：原始字符串（按值比较，未变则不重渲）。 */
export function weatherCacheSnapshot(): string {
  try {
    return localStorage.getItem(WEATHER_CACHE_KEY) ?? "";
  } catch {
    return "";
  }
}

/**
 * 从原始串解析指定槽位的记录：槽位解析的唯一实现（use-weather-slot 读方共用）。
 *
 * 入参是原始串而不是直接读 localStorage，是为了让读方能用同一次
 * useSyncExternalStore 快照解析——渲染期读到的数据与订阅判定同源。
 *
 * @param raw - weatherCacheSnapshot() 的返回值（空串视为无缓存）。
 * @param lat - 城市纬度。
 * @param lon - 城市经度。
 * @typeParam T - 槽位记录的形状（卡片富快照 / 今日概览最小面 / 磁贴当前天气）。
 * @returns 槽位记录；缓存缺失、JSON 损坏、槽位缺失或非对象一律 null。
 */
export function parseWeatherSlot<T = unknown>(raw: string, lat: number, lon: number): T | null {
  if (!raw) return null;
  try {
    const all = JSON.parse(raw) as Record<string, unknown>;
    const slot = all?.[weatherCacheSlot(lat, lon)];
    return slot && typeof slot === "object" && !Array.isArray(slot) ? (slot as T) : null;
  } catch {
    return null;
  }
}

/**
 * 槽位是否「新鲜」（`at` 距 now 未超过 maxAgeMs）：卡片 / 磁贴 / 今日概览
 * 共用同一判龄口径。原始串缺失 / 槽位缺失 / `at` 非法一律视为不新鲜。
 */
export function isWeatherSlotFresh(
  raw: string,
  lat: number,
  lon: number,
  maxAgeMs: number,
  now: number = Date.now()
): boolean {
  if (!raw) return false;
  try {
    const all = JSON.parse(raw) as Record<string, { weather?: unknown; at?: unknown }>;
    const slot = all[weatherCacheSlot(lat, lon)];
    if (!slot?.weather) return false;
    return typeof slot.at === "number" && Number.isFinite(slot.at) && now - slot.at < maxAgeMs;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/*  预警推送去重（跨窗口）                                                */
/* ------------------------------------------------------------------ */

/** 上限：超出后丢最旧（预警是低频事件，200 条 ≈ 数年）。 */
const NOTIFIED_ALERTS_MAX = 200;

function readNotifiedAlerts(): string[] {
  try {
    const raw = localStorage.getItem(NOTIFIED_ALERTS_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(parsed) ? parsed.filter((k): k is string => typeof k === "string") : [];
  } catch {
    return [];
  }
}

/**
 * 查询 / 标记一条已推送预警。
 *
 * 卡片此前用模块级 Set 做基线（P3 修同窗口双实例），但每个 WebView 各有
 * 一份——多显示器每屏一个窗口时，同一预警各推一次。localStorage 同源共享，
 * 每次「查 + 标记」读最新落盘状态即可跨窗口去重（预警低频，读放大可忽略）。
 *
 * @param key - 预警唯一键（调用方约定，建议含城市槽位）。
 * @returns true 表示本次是首次见到（调用方据此推送通知）。
 */
export function markAlertNotified(key: string): boolean {
  const known = readNotifiedAlerts();
  if (known.includes(key)) return false;
  known.push(key);
  try {
    localStorage.setItem(NOTIFIED_ALERTS_KEY, JSON.stringify(known.slice(-NOTIFIED_ALERTS_MAX)));
  } catch {
    // 写失败不影响本次判定（最坏退化为重启/他窗再推一次）
  }
  return true;
}
