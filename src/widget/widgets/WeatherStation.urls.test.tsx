import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, waitFor } from "@testing-library/react";

/**
 * FW2-04（P3）：天气站此前自己拼 URL（hourly / daily / forecast_days 参数与
 * 卡片不同），而 fetchJsonShared 的合并键是 URL 字面量——两者永不相等，
 * 每次展开沉浸页都额外打一次完整请求。收敛到 weather-shared 的统一构造器后，
 * 站点发出的预报 / 空气质量 URL 必须与卡片逐字符一致（同城同期可复用）。
 */
const mocks = vi.hoisted(() => ({ fetchJson: vi.fn<(url: string, opts?: unknown) => Promise<unknown>>() }));
vi.mock("../../lib/network", () => ({ fetchJson: mocks.fetchJson }));

import { useSettingsStore } from "../../store/settings-store";
import { weatherAirQualityUrl, weatherForecastUrl } from "./weather-shared";
import { WeatherStation } from "./WeatherStation";

const LAT = 31.2304;
const LON = 121.4737;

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

describe("WeatherStation 请求 URL 与卡片同源（FW2-04）", () => {
  it("预报 / 空气质量均用 weather-shared 的统一 URL（合并键可命中卡片在途请求）", async () => {
    const view = render(<WeatherStation instanceId="ws-url-test" active />);
    await waitFor(() => expect(mocks.fetchJson.mock.calls.length).toBeGreaterThan(1));
    const urls = mocks.fetchJson.mock.calls.map((c) => String(c[0]));
    expect(urls[0]).toBe(weatherForecastUrl(LAT, LON));
    expect(urls).toContain(weatherAirQualityUrl(LAT, LON));
    view.unmount();
  });
});
