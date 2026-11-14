/**
 * 天气 surface model（§1.9）：城市列表构造、索引钳制、摄氏度换算与文案口径。
 *
 * 三个渲染面（画布卡片 `WeatherWidget`、灵动岛磁贴 `WeatherMini`、侧栏迷你卡
 * `WeatherView`）此前各写一份「主城市 + extraCities → cities → 按 cityIndex 取
 * 目标城市 → fahrenheit 换算」，并已出现分叉：磁贴对越界索引兜 `?? cities[0]`、
 * 磁贴的 `fahrenheit` 还额外要求 `!!instanceId`，侧栏两者都没有。
 *
 * 本模块只做派生与换算，不发起任何请求；读槽 / 拉取节奏仍在各面自己的
 * `useWeatherSlot` / `weather-cache`。
 */
import { useMemo } from "react";
import { useSettingsStore } from "../../../store/settings-store";

export type WeatherCity = { name: string; lat: number; lon: number };

/**
 * 主城市 + 附加城市。`nameOf` 供卡片把「定位哨兵」翻译成当前语言（数据值不进
 * 文案层，其余两面不传即原样使用）。
 */
export function buildWeatherCities(
  main: WeatherCity,
  extra: readonly WeatherCity[],
  nameOf: (raw: string) => string = (raw) => raw
): WeatherCity[] {
  return [{ ...main, name: nameOf(main.name) }, ...extra];
}

/**
 * cityIndex 钳制。schema 已保证是 [0,99] 整数，但附加城市被删后索引会超界
 * （`cities[NaN]` / `cities[5]` 取到 undefined 会击穿整张迷你卡），这里统一
 * 收到 `[0, len-1]`；空列表返回 0。
 */
export function clampCityIndex(index: number, length: number): number {
  if (length <= 0) return 0;
  const max = length - 1;
  const n = Number.isFinite(index) ? Math.trunc(index) : 0;
  return Math.max(0, Math.min(n, max));
}

/** 摄氏 → 目标单位（四舍五入到整度）。 */
export function convertTemp(celsius: number, fahrenheit: boolean): number {
  return Math.round(fahrenheit ? (celsius * 9) / 5 + 32 : celsius);
}

/** 温度文案：非有限值给 `—`（磁贴 / 侧栏的缺数据占位同款）。 */
export function tempText(celsius: number | null | undefined, fahrenheit: boolean, fallback = "—"): string {
  if (typeof celsius !== "number" || !Number.isFinite(celsius)) return fallback;
  return `${convertTemp(celsius, fahrenheit)}°`;
}

/** 设置里的主城市与附加城市（不翻译）。 */
export function useWeatherCities(): { main: WeatherCity; extra: readonly WeatherCity[] } {
  const city = useSettingsStore((s) => s.extra.weatherCity);
  const lat = useSettingsStore((s) => s.extra.weatherLat);
  const lon = useSettingsStore((s) => s.extra.weatherLon);
  const extraCities = useSettingsStore((s) => s.extra.weatherCities);
  return useMemo(() => ({ main: { name: city, lat, lon }, extra: extraCities }), [city, lat, lon, extraCities]);
}
