/**
 * 天气迷你卡：读 weather-cache 槽（与卡片 / 磁贴同一槽位键），城市选择与单位换算
 * 走 `widgets/surface/weather`（§1.9）。不在这里发网络请求。
 */
import { CloudSun } from "lucide-react";
import { useMemo, useSyncExternalStore } from "react";
import { useT } from "../../../../i18n-lite";
import { useWidgetConfigValues } from "../../../widget-config";
import { subscribeWeatherCache, weatherCacheSlot, weatherCacheSnapshot } from "../../../widgets/weather-cache";
import { buildWeatherCities, clampCityIndex, convertTemp, useWeatherCities } from "../../../widgets/surface/weather";
import { Stat } from "./shared";

/** 天气缓存槽的富快照（WeatherWidget 写入；字段按写入方声明，缺省一律视为无数据）。 */
type WeatherSlotSnap = {
  weather?: { temperature?: number; weathercode?: number; apparent_temperature?: number };
  forecast?: { temperature_2m_max?: number[]; temperature_2m_min?: number[] };
  humidity?: number | null;
};

export function WeatherView({ instanceId }: { instanceId: string }) {
  const tr = useT();
  const { config } = useWidgetConfigValues(instanceId, "weather");
  /* 城市选择与 WeatherMini 同源：主城市 + extraCities，按 config.cityIndex 取。
     此前这里把 config.city 当缓存槽键、又读不存在的 temp/desc 字段——卡永远显「–」。 */
  const { main, extra } = useWeatherCities();
  const cities = useMemo(() => buildWeatherCities(main, extra), [main, extra]);
  const target = cities[clampCityIndex(config.cityIndex, cities.length)] ?? cities[0];
  /* 跟随缓存刷新（本窗写入 / 他窗 storage 事件）。 */
  const raw = useSyncExternalStore(subscribeWeatherCache, weatherCacheSnapshot, weatherCacheSnapshot);
  const snap = useMemo(() => {
    if (!raw) return null;
    try {
      const all = JSON.parse(raw) as Record<string, WeatherSlotSnap>;
      return all[weatherCacheSlot(target.lat, target.lon)] ?? null;
    } catch {
      return null;
    }
  }, [raw, target.lat, target.lon]);
  const w = snap?.weather;
  if (!w || typeof w.temperature !== "number") {
    return <Stat icon={CloudSun} hero="–" sub={target.name || tr("天气")} tone="muted" />;
  }
  const fahrenheit = config.unit === "fahrenheit";
  const conv = (v: number) => convertTemp(v, fahrenheit);
  const hi = snap?.forecast?.temperature_2m_max?.[0];
  const lo = snap?.forecast?.temperature_2m_min?.[0];
  const range = typeof hi === "number" && typeof lo === "number" ? `${conv(hi)}° / ${conv(lo)}°` : "";
  const feels =
    typeof w.apparent_temperature === "number" ? tr("体感 {t}", { t: `${conv(w.apparent_temperature)}°` }) : "";
  const humid = typeof snap?.humidity === "number" ? tr("湿度 {n}%", { n: String(Math.round(snap.humidity)) }) : "";
  const detail = [feels, humid].filter(Boolean).join(" · ");
  return (
    <Stat
      icon={CloudSun}
      hero={`${conv(w.temperature)}°`}
      sub={range || target.name || tr("天气")}
      detail={detail || undefined}
    />
  );
}
