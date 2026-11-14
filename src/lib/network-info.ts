/**
 * 网络详情 / 流量域 API（P2-7）。
 *
 * 三个消费方（设置页连接页、硬件卡片、网卡选择行）共用同一组函数与轮询 Hook；
 * 「不可见即免」与遮挡门在 Hook 内统一（document.hidden + coveredTickGate）。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { NetworkDetail, TrafficDay, TrafficSummary } from "./system-stats";
import { invoke, isTauri } from "./tauri";
import { coveredTickGate, subscribeCoveredChange } from "./use-covered";

export function getNetworkAdapters(): Promise<NetworkDetail[]> {
  if (!isTauri()) return Promise.resolve([]);
  return invoke<NetworkDetail[] | null>("get_network_details").then((v) => (Array.isArray(v) ? v : []));
}

function getTrafficSummary(): Promise<TrafficSummary | null> {
  if (!isTauri()) return Promise.resolve(null);
  return invoke<TrafficSummary | null>("get_traffic_summary").then((v) => (v && typeof v === "object" ? v : null));
}

function getTrafficDaily(days = 7): Promise<TrafficDay[]> {
  if (!isTauri()) return Promise.resolve([]);
  return invoke<TrafficDay[] | null>("get_traffic_daily", { days }).then((v) => (Array.isArray(v) ? v : []));
}

/* 轮询内核：可见性门控（document.hidden + 遮挡门）、请求代数守卫、卸载清理。
   三个对外 Hook 都建在它上面——此前 `useNetworkAdapters` 另写一份同样的
   30 行（§1.7）。 */
function usePolled<T>(
  active: boolean,
  pollMs: number | null,
  initial: T,
  fetcher: () => Promise<T>
): { data: T; reload: () => void } {
  const [data, setData] = useState<T>(initial);
  const alive = useRef(false);
  const generation = useRef(0);
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  const load = useCallback(() => {
    if (!alive.current || document.hidden || coveredTickGate()) return;
    const gen = generation.current;
    void fetcherRef
      .current()
      .then((v) => {
        if (generation.current === gen) setData(v);
      })
      .catch(() => {});
  }, []);
  useEffect(() => {
    generation.current += 1;
    alive.current = true;
    if (!active || !isTauri()) {
      alive.current = false;
      return;
    }
    load();
    const timer = pollMs ? window.setInterval(load, pollMs) : 0;
    const onVisible = () => {
      if (!document.hidden) load();
    };
    document.addEventListener("visibilitychange", onVisible);
    const unsub = subscribeCoveredChange((occluded) => {
      if (!occluded) load();
    });
    return () => {
      generation.current += 1;
      alive.current = false;
      if (timer) window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      unsub();
    };
  }, [active, pollMs, load]);
  return { data, reload: load };
}

export function useNetworkAdapters(
  active: boolean,
  opts: { pollMs?: number | null } = {}
): { adapters: NetworkDetail[] | null; reload: () => void } {
  const { data, reload } = usePolled(active, opts.pollMs ?? null, null, getNetworkAdapters);
  return { adapters: data, reload };
}

export function useTrafficSummary(active: boolean, pollMs = 20000): TrafficSummary | null {
  return usePolled(active, pollMs, null, getTrafficSummary).data;
}

export function useTrafficDaily(active: boolean, days = 7, pollMs = 20000): TrafficDay[] {
  return usePolled(
    active,
    pollMs,
    [],
    useCallback(() => getTrafficDaily(days), [days])
  ).data;
}
