/**
 * 天气迷你磁贴（ISLAND-MINI）：weatherIcon(code) + 温度。
 * 读 WeatherWidget / 天气站落盘的共享缓存槽（weather-cache：localStorage
 * focus-desk.weather.cache.v1，slot = lat/lon 各取三位小数）：有绑定实例时按该实例
 * 配置的 cityIndex / unit 取城市；无实例读 settings extra.weatherCity/Lat/Lon（主城市）。
 *
 * 读槽 / 新鲜度 / 在途合并 / 失败退避 / 定时复查 / 跨窗订阅全部交给
 * use-weather-slot（卡片 / 天气站 / 今日概览同一份实现）：槽位缺失或超过 1h
 * 未更新时自己拉一次 current_weather 写回槽位——灵动岛里经类型选择器加入的天气
 * 磁贴没有绑定实例，桌面上又未必有天气卡片在维护缓存，此前这种磁贴永远显示
 * 「—」，只有点开天气站才有温度。卡片在（默认 30min 刷新）时槽位不会过期，
 * 磁贴不会重复请求（F-10）；多枚磁贴同槽并发经 hook 的在途合并只发一次。接管期
 * （active=false）不拉取。
 */
import { useMemo } from "react";
import { CloudSun } from "lucide-react";
import { useWidgetConfigValues } from "../../widget-config";
import { useWeatherSlot } from "../use-weather-slot";
import { writeCurrentWeatherSlot } from "../weather-cache";
import { fetchJsonShared, weatherCurrentUrl, weatherIcon } from "../weather-shared";
import { buildWeatherCities, clampCityIndex, tempText, useWeatherCities } from "../surface/weather";
import type { MiniComponentProps } from "../../registry";

type CachedCurrent = { temperature: number; weathercode: number };
type CurrentOnlyResponse = { current_weather?: { temperature?: number; weathercode?: number; windspeed?: number } };

/** 槽位超过此时长未更新视为过期（卡片默认 30min 刷新，正常情况下轮不到磁贴自己拉）。 */
const STALE_MS = 60 * 60 * 1000;
/** 过期复查周期。 */
const CHECK_MS = 60 * 1000;

export function WeatherMini({ instanceId, active }: MiniComponentProps) {
  const { config } = useWidgetConfigValues(instanceId ?? "", "weather");
  const { main, extra } = useWeatherCities();
  const cities = useMemo(() => buildWeatherCities(main, extra), [main, extra]);
  /* P3-36：坏配置（NaN / 1.5 / 字符串 / 越界）会让 `cities[NaN]` 取到 undefined，
     `target.lat` 直接抛进错误边界（整块迷你卡变错误占位）。cityIndex 由 schema
     （num(0,0,99) 整数）保证合法，这里再按列表长度钳一次。 */
  const target = cities[clampCityIndex(config.cityIndex, cities.length)] ?? cities[0];

  const { data } = useWeatherSlot<{ weather?: CachedCurrent | null }>({
    lat: target.lat,
    lon: target.lon,
    refreshMs: STALE_MS,
    checkMs: CHECK_MS,
    requestKey: "current",
    enabled: active,
    fetcher: async ({ lat: tLat, lon: tLon, signal }) => {
      /* 兜底拉取一次当前天气并写回槽位；失败静默（磁贴保持「—」，hook 记退避）。 */
      const d = await fetchJsonShared<CurrentOnlyResponse>(weatherCurrentUrl(tLat, tLon), { retries: 1, signal });
      const cw = d?.current_weather;
      if (cw && typeof cw.temperature === "number") {
        writeCurrentWeatherSlot(tLat, tLon, {
          temperature: cw.temperature,
          weathercode: cw.weathercode ?? 0,
          windspeed: cw.windspeed ?? 0
        });
      }
    }
  });
  const weather = data?.weather ?? null;

  const fahrenheit = config.unit === "fahrenheit";
  const Icon = weather ? weatherIcon(weather.weathercode) : CloudSun;
  const temp = tempText(weather?.temperature, fahrenheit);

  return (
    <span className="dock-mini dock-mini-weather">
      <Icon size={14} className="dock-mini-ico" />
      <span className="dock-mini-num">{temp}</span>
    </span>
  );
}
