/**
 * 显示器域 API（P2-7）：枚举 + `monitors-changed` 订阅。
 *
 * 设置页（侧栏/任务栏页）与 DPI 拟合共用；类型来自 Rust monitor.rs 的 ts-rs 绑定。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { MonitorInfo } from "../types/bindings/MonitorInfo";
import { invoke, isTauri } from "./tauri";
import { useTauriEvent } from "./use-tauri-event";

export type { MonitorInfo };

export function listMonitors(): Promise<MonitorInfo[]> {
  if (!isTauri()) return Promise.resolve([]);
  return invoke<MonitorInfo[] | null>("list_monitors").then((v) => (Array.isArray(v) ? v : []));
}

export function useMonitors(active = true): { monitors: MonitorInfo[]; reload: () => void } {
  const [monitors, setMonitors] = useState<MonitorInfo[]>([]);
  const alive = useRef(false);
  /* 代数比对：active 翻转时旧请求可能晚到，靠 alive 单布尔会写回陈旧列表。 */
  const generation = useRef(0);
  const reload = useCallback(() => {
    if (!alive.current) return;
    const gen = generation.current;
    void listMonitors()
      .then((ms) => {
        if (generation.current === gen) setMonitors(Array.isArray(ms) ? ms : []);
      })
      .catch(() => {});
  }, []);
  useEffect(() => {
    generation.current += 1;
    alive.current = true;
    if (!active) {
      alive.current = false;
      return;
    }
    reload();
    return () => {
      generation.current += 1;
      alive.current = false;
    };
  }, [active, reload]);
  const activeRef = useRef(active);
  activeRef.current = active;
  useTauriEvent("monitors-changed", () => {
    if (activeRef.current) reload();
  });
  return { monitors, reload };
}
