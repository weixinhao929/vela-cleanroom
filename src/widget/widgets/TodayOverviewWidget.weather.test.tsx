import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, waitFor } from "@testing-library/react";

/**
 * FW2-06（P3）：今日概览此前自带一份 weatherIcon（缺雾天 45/48 分支，落到
 * 末尾 Cloud），同一 weathercode 在天气卡片是雾图标、在今日概览是云图标。
 * 现在统一 import weather-shared 的映射——这里用渲染结果锁定该口径。
 */
const mocks = vi.hoisted(() => ({ fetchJson: vi.fn<(url: string, opts?: unknown) => Promise<unknown>>() }));
vi.mock("../../lib/network", () => ({ fetchJson: mocks.fetchJson }));

import { useSettingsStore } from "../../store/settings-store";
import { WEATHER_CACHE_KEY, weatherCacheSlot } from "./weather-cache";
import { TodayOverviewWidget } from "./TodayOverviewWidget";

const LAT = 31.2304;
const LON = 121.4737;
const SLOT = weatherCacheSlot(LAT, LON);

const seedWeather = (weathercode: number, at = Date.now()) => {
  localStorage.setItem(
    WEATHER_CACHE_KEY,
    JSON.stringify({
      [SLOT]: {
        weather: { temperature: 21, weathercode, windspeed: 6 },
        forecast: { time: ["2026-10-24"], temperature_2m_max: [24], temperature_2m_min: [15] },
        hourly: [],
        humidity: 50,
        alerts: [],
        at
      }
    })
  );
};

beforeEach(() => {
  localStorage.clear();
  mocks.fetchJson.mockReset();
  mocks.fetchJson.mockResolvedValue({});
  useSettingsStore.setState((s) => ({
    extra: {
      ...s.extra,
      weatherCity: "上海",
      weatherLat: LAT,
      weatherLon: LON,
      weatherCities: [],
      weatherAutoLocate: false
    }
  }));
});

describe("TodayOverviewWidget 天气图标走共享映射（FW2-06）", () => {
  it("雾（45）→ lucide-cloud-fog，与天气卡片一致", async () => {
    seedWeather(45);
    const view = render(<TodayOverviewWidget instanceId="today-wx-fog" />);
    await waitFor(() => expect(view.container.querySelector(".today-overview-weather")).not.toBeNull());
    expect(view.container.querySelector(".today-overview-weather .lucide-cloud-fog")).not.toBeNull();
    expect(view.container.querySelector(".today-overview-weather .lucide-cloud")).toBeNull();
    view.unmount();
  });

  it("晴（0）→ lucide-sun，雪阵（86）→ lucide-snowflake（旧本地副本分支相同）", async () => {
    seedWeather(0);
    const sunny = render(<TodayOverviewWidget instanceId="today-wx-sun" />);
    await waitFor(() => expect(sunny.container.querySelector(".today-overview-weather")).not.toBeNull());
    expect(sunny.container.querySelector(".today-overview-weather .lucide-sun")).not.toBeNull();
    sunny.unmount();

    localStorage.clear();
    seedWeather(86);
    const snowy = render(<TodayOverviewWidget instanceId="today-wx-snow" />);
    await waitFor(() => expect(snowy.container.querySelector(".today-overview-weather")).not.toBeNull());
    expect(snowy.container.querySelector(".today-overview-weather .lucide-snowflake")).not.toBeNull();
    snowy.unmount();
  });
});
