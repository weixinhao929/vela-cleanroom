import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";

/**
 * use-weather-slot：天气槽会话的唯一实现（读槽 / 新鲜度 / 在途合并 / 退避 /
 * 定时复查 / 跨窗订阅）。四个消费方（卡片、天气站、今日概览、迷你磁贴）
 * 原先各自持有这些逻辑的副本，这里用假时钟 + 假 fetcher 锁定统一口径：
 *  - 首次拉取 / 新鲜缓存不拉 / 过期拉取 / 新鲜期到点后定时补拉；
 *  - 同槽同请求面并发只跑一次 fetcher（在途合并）；
 *  - 失败进入退避窗口（手动 refresh 不受限）；
 *  - 卸载中止在途、清定时器。
 *
 * 每个用例用不同坐标（槽位）——模块级退避表按槽位记账，换坐标即天然隔离。
 */
import { parseWeatherSlot, WEATHER_CACHE_KEY, weatherCacheSlot, writeWeatherCacheSlot } from "./weather-cache";
import { useWeatherSlot, type WeatherSlotFetchContext } from "./use-weather-slot";

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const BASE = new Date(2026, 0, 1, 12, 0, 0).getTime();

type Brief = { weather?: { temperature?: number } | null };

/** 让 fetcher 链 / 订阅重渲跑完并包进 act。 */
const flush = () => act(async () => {});

const seedSlot = (lat: number, lon: number, at: number, temperature = 10) => {
  localStorage.setItem(
    WEATHER_CACHE_KEY,
    JSON.stringify({ [weatherCacheSlot(lat, lon)]: { weather: { temperature, weathercode: 0 }, at } })
  );
};

/** 首次拉取写回槽位的标准 fetcher。 */
const writingFetcher = vi.fn(async ({ lat, lon }: WeatherSlotFetchContext) => {
  writeWeatherCacheSlot(weatherCacheSlot(lat, lon), {
    weather: { temperature: 21, weathercode: 0 },
    at: Date.now()
  });
});

function deferred() {
  let resolve!: () => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers();
  vi.setSystemTime(BASE);
  writingFetcher.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("useWeatherSlot 拉取时机", () => {
  it("无缓存：挂载即拉一次，结果经槽位回到 data，状态转 ok", async () => {
    const { result } = renderHook(() =>
      useWeatherSlot<Brief>({ lat: 11.1, lon: 22.2, refreshMs: HOUR, fetcher: writingFetcher })
    );
    await flush();
    expect(writingFetcher).toHaveBeenCalledTimes(1);
    expect(result.current.data?.weather?.temperature).toBe(21);
    expect(result.current.status).toBe("ok");
  });

  it("新鲜缓存：挂载不拉（卡片在维护槽位时读方不发包）", async () => {
    seedSlot(12.1, 23.2, BASE - 10 * MIN);
    const fetcher = vi.fn(async () => {});
    const { result } = renderHook(() => useWeatherSlot<Brief>({ lat: 12.1, lon: 23.2, refreshMs: HOUR, fetcher }));
    await flush();
    expect(fetcher).not.toHaveBeenCalled();
    expect(result.current.data?.weather?.temperature).toBe(10);
    expect(result.current.status).toBe("idle");
  });

  it("过期缓存：挂载即补拉，补拉期间旧值照常可读（不闪空）", async () => {
    seedSlot(13.1, 24.2, BASE - 2 * HOUR, 7);
    const d = deferred();
    const fetcher = vi.fn(async ({ lat, lon }: WeatherSlotFetchContext) => {
      await d.promise;
      writeWeatherCacheSlot(weatherCacheSlot(lat, lon), {
        weather: { temperature: 21, weathercode: 0 },
        at: Date.now()
      });
    });
    const { result } = renderHook(() => useWeatherSlot<Brief>({ lat: 13.1, lon: 24.2, refreshMs: HOUR, fetcher }));
    await flush();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(result.current.status).toBe("loading");
    expect(result.current.data?.weather?.temperature).toBe(7);
    d.resolve();
    await flush();
    expect(result.current.data?.weather?.temperature).toBe(21);
    expect(result.current.status).toBe("ok");
  });

  it("新鲜期到点后由定时复查补拉（复查周期独立于新鲜期）", async () => {
    seedSlot(14.1, 25.2, BASE);
    const { result } = renderHook(() =>
      useWeatherSlot<Brief>({ lat: 14.1, lon: 25.2, refreshMs: HOUR, checkMs: MIN, fetcher: writingFetcher })
    );
    await flush();
    expect(writingFetcher).not.toHaveBeenCalled();
    // 30min：仍在新鲜期内，复查多拍都不发。
    await act(async () => {
      vi.advanceTimersByTime(30 * MIN);
    });
    expect(writingFetcher).not.toHaveBeenCalled();
    // 61min：槽位过期，下一拍复查补拉。
    await act(async () => {
      vi.advanceTimersByTime(31 * MIN);
    });
    expect(writingFetcher).toHaveBeenCalledTimes(1);
    expect(result.current.status).toBe("ok");
  });

  it("enabled=false：不拉取也不排复查", async () => {
    const fetcher = vi.fn(async () => {});
    renderHook(() => useWeatherSlot<Brief>({ lat: 15.1, lon: 26.2, refreshMs: HOUR, fetcher, enabled: false }));
    await act(async () => {
      vi.advanceTimersByTime(2 * HOUR);
    });
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe("useWeatherSlot 在途合并 / 退避 / 卸载", () => {
  it("同槽同请求面并发：只跑一次 fetcher，两处状态都收敛", async () => {
    const d = deferred();
    const fetcher = vi.fn(() => d.promise);
    const opts = { lat: 16.1, lon: 27.2, refreshMs: 0, checkMs: HOUR, fetcher };
    const { result } = renderHook(() => ({
      a: useWeatherSlot<Brief>(opts),
      b: useWeatherSlot<Brief>(opts)
    }));
    await flush();
    expect(fetcher).toHaveBeenCalledTimes(1);
    d.resolve();
    await flush();
    expect(result.current.a.status).toBe("ok");
    expect(result.current.b.status).toBe("ok");
  });

  it("同槽不同请求面各走各的（卡片富面 / 磁贴当前天气不会互相顶掉）", async () => {
    const card = vi.fn(async () => {});
    const mini = vi.fn(async () => {});
    renderHook(() => {
      useWeatherSlot<Brief>({
        lat: 17.1,
        lon: 28.2,
        refreshMs: 0,
        checkMs: HOUR,
        requestKey: "forecast",
        fetcher: card
      });
      useWeatherSlot<Brief>({
        lat: 17.1,
        lon: 28.2,
        refreshMs: 0,
        checkMs: HOUR,
        requestKey: "current",
        fetcher: mini
      });
    });
    await flush();
    expect(card).toHaveBeenCalledTimes(1);
    expect(mini).toHaveBeenCalledTimes(1);
  });

  it("失败置 error 并进入退避窗口；手动 refresh 不受退避限制", async () => {
    const fetcher = vi.fn(async () => {
      throw new Error("boom");
    });
    const { result } = renderHook(() =>
      useWeatherSlot<Brief>({ lat: 18.1, lon: 29.2, refreshMs: 0, checkMs: MIN, retryMs: 5 * MIN, fetcher })
    );
    await flush();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(result.current.status).toBe("error");
    // 退避窗口内的复查不再自动重试。
    await act(async () => {
      vi.advanceTimersByTime(MIN);
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    // 手动刷新绕过退避，立即重试。
    await act(async () => {
      result.current.refresh();
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
    // 退避窗口过去后，复查恢复自动重试。
    await act(async () => {
      vi.advanceTimersByTime(6 * MIN);
    });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("卸载：在途中止、定时器清掉，之后不再复查", async () => {
    const fetcher = vi.fn((_ctx: WeatherSlotFetchContext) => new Promise<void>(() => {}));
    const { unmount } = renderHook(() =>
      useWeatherSlot<Brief>({ lat: 19.1, lon: 30.2, refreshMs: 0, checkMs: MIN, fetcher })
    );
    await flush();
    expect(fetcher).toHaveBeenCalledTimes(1);
    const signal = fetcher.mock.calls[0][0].signal;
    expect(signal.aborted).toBe(false);
    unmount();
    expect(signal.aborted).toBe(true);
    await act(async () => {
      vi.advanceTimersByTime(3 * HOUR);
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe("useWeatherSlot 跨窗订阅", () => {
  it("其他窗口写槽（storage 事件）→ data 同步刷新且不触发额外请求", async () => {
    seedSlot(31.1, 42.2, BASE, 8);
    const fetcher = vi.fn(async () => {});
    const { result } = renderHook(() => useWeatherSlot<Brief>({ lat: 31.1, lon: 42.2, refreshMs: HOUR, fetcher }));
    await flush();
    expect(result.current.data?.weather?.temperature).toBe(8);

    // 模拟另一窗口：直接改 localStorage 后派发 storage 事件。
    seedSlot(31.1, 42.2, BASE, 26);
    await act(async () => {
      window.dispatchEvent(new StorageEvent("storage", { key: WEATHER_CACHE_KEY }));
    });
    expect(result.current.data?.weather?.temperature).toBe(26);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("parseWeatherSlot 是槽位解析的唯一入口（坏串 / 缺槽返回 null）", () => {
    expect(parseWeatherSlot("{oops", 1, 2)).toBeNull();
    expect(parseWeatherSlot("", 1, 2)).toBeNull();
    expect(parseWeatherSlot(JSON.stringify({ other: { at: 1 } }), 1, 2)).toBeNull();
    expect(parseWeatherSlot(JSON.stringify({ [weatherCacheSlot(1, 2)]: { at: 1 } }), 1, 2)).toEqual({ at: 1 });
  });
});
