/**
 * 天气槽会话：weather-cache 槽位（lat/lon）的**唯一**读节奏与请求节奏。
 *
 * 此前四份副本各自持有其中几项，参数口径稍有出入就互相打架：
 *  - WeatherWidget：自调度 setTimeout 链 + refreshing/error 状态 + 缓存播种；
 *  - WeatherStation：自调度 15min 链 + forecastSeq 代际 + visibility/covered 订阅；
 *  - TodayOverview：自带一份 readWeatherCache 解析 + FRESH_MS/RETRY_MS/fetching；
 *  - WeatherMini：自带 readCachedSlot + inflight Set + lastAttempt Map，且直连
 *    fetchJson（其余三处走 fetchJsonShared，同城同请求重复打两次）。
 *
 * 现在这些全部收在这一处：读槽（parseWeatherSlot）→ 新鲜度判定
 * （isWeatherSlotFresh，refreshMs 可配）→ 同槽同请求面的在途合并 → 失败退避 →
 * 定时复查（checkMs，自调度不重叠）→ 跨窗缓存变化订阅（useSyncExternalStore）→
 * 不可见暂停 / 恢复补拍 / 联网补拍。
 *
 * 调用方只负责两件事：`fetcher`（怎么拉、拉到后怎么写回槽位）与两个节奏参数；
 * 展示数据一律从 `data`（槽位记录本身）派生，不再各自 setState 存副本——
 * 这样「卡片写的富快照」「今日概览的短面合并」「磁贴的当前天气回写」天然汇到
 * 同一个事实源，谁写谁读都一致。
 *
 * `enabled=false`（接管期 / 关闭天气块）时不拉取也不排定时器；`refresh()` 是
 * 手动刷新入口，绕过新鲜度与退避，但在途请求仍复用（不重复发包）。
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { isOnline, subscribeOnline } from "../../lib/online-status";
import { isAbortError } from "../../lib/retry";
import { coveredTickGate, subscribeCoveredChange } from "../../lib/use-covered";
import {
  isWeatherSlotFresh,
  parseWeatherSlot,
  subscribeWeatherCache,
  weatherCacheSlot,
  weatherCacheSnapshot
} from "./weather-cache";

/** 默认复查周期：过期检查是廉价的本地读，1min 足够跟上「槽位刚过期」。 */
const DEFAULT_CHECK_MS = 60_000;
/** 默认失败退避：与天气磁贴原有的 5min 重试门槛一致，防止接口异常时反复请求。 */
const DEFAULT_RETRY_MS = 5 * 60_000;

/** `idle` 未拉过（有缓存时即「展示的是磁盘数据」）· `loading` 在途 · `ok` 本轮成功 · `error` 本轮失败。 */
type WeatherSlotStatus = "idle" | "loading" | "ok" | "error";

/** fetcher 拿到的上下文：目标坐标与本次拉取的中止信号。 */
export type WeatherSlotFetchContext = {
  lat: number;
  lon: number;
  /** 本轮被取代（换城市 / 卸载 / 手动重拉）时中止：fetchJsonShared 会以 AbortError 拒绝。 */
  signal: AbortSignal;
};

/**
 * 拉取并**写回槽位**（写多少由调用方决定：卡片写富快照，其余写当前天气）。
 * 抛错即视为本轮失败（hook 记退避并置 error）；AbortError 视为取消，不计失败。
 */
type WeatherSlotFetcher = (ctx: WeatherSlotFetchContext) => Promise<void>;

type WeatherSlotOptions = {
  lat: number;
  lon: number;
  /**
   * 槽位新鲜期（ms）：`at` 在此窗口内的槽位不再拉取。
   * 传 `0` 表示「不按新鲜度跳过」——数据不在槽位里的调用方（天气站的图表面）
   * 与每次复查都要取新值的调用方（卡片轮询）用它。
   */
  refreshMs: number;
  /** 定时复查周期（ms），默认 60s；自调度，慢响应不会与下一拍重叠。 */
  checkMs?: number;
  /** 失败退避窗口（ms），默认 5min。 */
  retryMs?: number;
  /**
   * 在途合并在同槽内的请求面标识：同槽但拉的东西不同（预报富面 / 图表 / 今日
   * 短面 / 磁贴当前天气）必须用不同键，否则后加入者会拿到别人的结果却不写自己的槽。
   */
  requestKey?: string;
  fetcher: WeatherSlotFetcher;
  /** false 时停表且不拉取（接管期 / 设置里关掉了天气）。 */
  enabled?: boolean;
};

type WeatherSlotResult<T> = {
  /** 槽位记录（缓存缺失 / 损坏为 null）；内容不变时对象身份稳定。 */
  data: T | null;
  status: WeatherSlotStatus;
  /** 手动刷新：绕过新鲜度与退避立即拉取（在途则复用）。 */
  refresh: () => void;
};

/* ------------------------------------------------------------------ */
/*  跨实例共享的在途表与退避表（键 = 槽位 + 请求面）                       */
/* ------------------------------------------------------------------ */

/** 同槽同请求面的在途请求：后加入者复用结果，不重复发包 / 不重复写槽。 */
const inflight = new Map<string, Promise<void>>();
/** 失败时刻：退避窗口内不再自动重试（手动 refresh 不受限）。 */
const failedAt = new Map<string, number>();

/**
 * 订阅并驱动一个天气槽位。
 *
 * @param opts - 目标坐标、两个节奏参数、请求面标识、fetcher 与 enabled 开关。
 * @typeParam T - 槽位记录形状；调用方按自己写入的面声明（越界字段即 undefined）。
 * @returns `data`（槽位记录）· `status`（本轮拉取状态）· `refresh`（手动刷新）。
 */
export function useWeatherSlot<T = Record<string, unknown>>(opts: WeatherSlotOptions): WeatherSlotResult<T> {
  const { lat, lon, refreshMs, fetcher, enabled = true } = opts;
  /* 复查周期给个下限：配置/调用方误传 0 会退化成忙等定时器。 */
  const checkMs = Math.max(1_000, opts.checkMs ?? DEFAULT_CHECK_MS);
  const retryMs = opts.retryMs ?? DEFAULT_RETRY_MS;
  const requestKey = opts.requestKey ?? "default";

  /* 缓存变化订阅：本窗口写入（writeWeatherCacheSlot 派发的 CustomEvent）与
     其他窗口写入（storage 事件）都会让快照串变值 → 重读槽位。快照是原始串，
     按值比较，缓存未变不重渲。 */
  const raw = useSyncExternalStore(subscribeWeatherCache, weatherCacheSnapshot, weatherCacheSnapshot);
  const data = useMemo(() => parseWeatherSlot<T>(raw, lat, lon), [raw, lat, lon]);
  const [status, setStatus] = useState<WeatherSlotStatus>("idle");

  /* fetcher 一般是内联箭头（每次渲染都是新闭包），经 ref 取最新值——轮询链只
     随坐标 / 节奏 / 开关重建，不因父组件重渲重启（否则每次都重新拉一次）。 */
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  const runRef = useRef<(force: boolean) => void>(() => {});

  useEffect(() => {
    if (!enabled) return;
    const key = `${weatherCacheSlot(lat, lon)}|${requestKey}`;
    let cancelled = false;
    let timer = 0;
    let controller: AbortController | null = null;

    /** 本轮是否该真的发包（手动 refresh 只受在线状态约束）。 */
    const shouldFetch = (force: boolean): boolean => {
      if (!isOnline()) return false;
      if (force) return true;
      /* F4-11 / P3-38：不可见（窗口隐藏 / 层隐藏 / 画布被完全遮挡）时不拉；自续
         链保留，恢复可见由下方订阅立即补一拍。 */
      if (typeof document !== "undefined" && (document.hidden || coveredTickGate())) return false;
      /* refreshMs <= 0：该调用方不按新鲜度跳过（每次复查都拉）。 */
      if (refreshMs > 0 && isWeatherSlotFresh(weatherCacheSnapshot(), lat, lon, refreshMs)) return false;
      return Date.now() - (failedAt.get(key) ?? 0) >= retryMs;
    };

    /** 跑一轮 fetcher：失败记退避并置 error（AbortError 是取消，不算失败）。 */
    const startRun = (ctrl: AbortController): Promise<void> =>
      (async () => {
        try {
          await fetcherRef.current({ lat, lon, signal: ctrl.signal });
        } catch (err) {
          if (!cancelled && controller === ctrl) {
            if (isAbortError(err)) setStatus("idle");
            else {
              failedAt.set(key, Date.now());
              setStatus("error");
            }
          }
          throw err; // 让同槽加入者也能区分成功 / 失败
        }
        if (!cancelled && controller === ctrl) setStatus("ok");
      })();

    /** 发起一拍：在途则跟随，否则新建一轮。 */
    const run = (force: boolean): void => {
      if (cancelled) return;
      const shared = inflight.get(key);
      if (shared) {
        /* 同槽同请求面已在途：复用（重复的 fetcher 会把同一份数据写两遍）。 */
        setStatus("loading");
        void shared.then(
          () => {
            if (!cancelled) setStatus("ok");
          },
          (err: unknown) => {
            if (cancelled) return;
            /* 首调用方被取消（卸载 / 换城市 / StrictMode 双跑）：本调用方还没
               发过包，在途表也已由首调用方清掉，立即自己补一拍。 */
            if (isAbortError(err)) run(force);
            else setStatus("error");
          }
        );
        return;
      }
      if (!shouldFetch(force)) return;
      const ctrl = new AbortController();
      controller = ctrl;
      setStatus("loading");
      const p = startRun(ctrl);
      inflight.set(key, p);
      const clear = (): void => {
        if (inflight.get(key) === p) inflight.delete(key);
      };
      void p.then(clear, clear);
    };

    /* 自调度链（不 setInterval）：一拍结束才排下一拍，慢响应不会重叠成两条链。 */
    const schedule = (): void => {
      timer = window.setTimeout(() => {
        if (cancelled) return;
        run(false);
        schedule();
      }, checkMs);
    };

    /* 恢复可见 / 恢复联网：先清挂起定时器再补一拍，避免新旧链交错成两条。 */
    const kick = (): void => {
      window.clearTimeout(timer);
      run(false);
      schedule();
    };

    runRef.current = run;
    run(false);
    schedule();

    const unsubOnline = subscribeOnline((online) => {
      if (online) kick();
    });
    const onVisible = (): void => {
      if (!document.hidden) kick();
    };
    document.addEventListener("visibilitychange", onVisible);
    const unsubCovered = subscribeCoveredChange((occluded) => {
      if (!occluded) kick();
    });

    return () => {
      cancelled = true;
      /* 作废在途结果：fetchJsonShared 只切断本调用方的等待，底层请求继续跑完
         （后加入的其他调用方不受影响）。 */
      controller?.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
      unsubOnline();
      unsubCovered();
      if (runRef.current === run) runRef.current = () => {};
    };
  }, [enabled, lat, lon, refreshMs, checkMs, retryMs, requestKey]);

  const refresh = useCallback(() => runRef.current(true), []);

  return { data, status, refresh };
}
