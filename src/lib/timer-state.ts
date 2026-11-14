/**
 * 秒表 / 倒计时持久化状态的单一形状与解析入口。
 *
 * 完整组件、迷你磁贴、全屏扫描三处读同一个 localStorage 键；此前各自
 * `JSON.parse` + 手写校验，形状一旦增字段（如秒表的 lapBase/lapOffset）
 * 就要改三份。这里只收敛「形状 + 读取归一」，写入仍由各组件按自己的
 * 节流策略完成。
 */
import { countdownStateKey, stopwatchStateKey } from "./storage-keys";

/** 倒计时状态（CountdownWidget 写；全屏扫描只读 running/endAt/total）。 */
export type CountdownPersistedState = {
  total: number;
  left: number;
  running: boolean;
  endAt: number;
};

/** 秒表状态（StopwatchWidget 写；迷你磁贴只读计时三字段）。 */
export type StopwatchPersistedState = {
  running: boolean;
  /** 本次运行的起点（running=true 时有效）。 */
  startAt: number;
  /** 暂停前累计的毫秒数。 */
  accumulated: number;
  /** 计次点（累计毫秒，升序）。 */
  laps: number[];
  /** 超限淘汰后，最早一条已丢弃计次的累计值（新首条差值的基线）。 */
  lapBase?: number;
  /** 已因超限丢弃的计次数（全局序号偏移，编号不因截断重排）。 */
  lapOffset?: number;
};

/** 读取倒计时状态；缺失/损坏时回退 initial（秒）。 */
export function loadCountdownState(instanceId: string, initial: number, now = Date.now()): CountdownPersistedState {
  const fallback = { total: initial, left: initial, running: false, endAt: 0 };
  try {
    const raw = localStorage.getItem(countdownStateKey(instanceId));
    if (!raw) return fallback;
    const p = JSON.parse(raw) as Partial<CountdownPersistedState>;
    if (typeof p.total !== "number" || p.total <= 0) return fallback;
    if (p.running && typeof p.endAt === "number") {
      const remain = Math.max(0, Math.round((p.endAt - now) / 1000));
      if (remain > 0) return { total: p.total, left: remain, running: true, endAt: p.endAt };
      return { total: p.total, left: 0, running: false, endAt: 0 };
    }
    return {
      total: p.total,
      left: typeof p.left === "number" ? Math.max(0, p.left) : p.total,
      running: false,
      endAt: 0
    };
  } catch {
    return fallback;
  }
}

/** 读取秒表状态；无记录/损坏时返回 null（调用方自行决定空态展示）。 */
export function loadStopwatchState(instanceId: string): StopwatchPersistedState | null {
  try {
    const raw = localStorage.getItem(stopwatchStateKey(instanceId));
    if (!raw) return null;
    const p = JSON.parse(raw) as Partial<StopwatchPersistedState>;
    const accumulated = typeof p.accumulated === "number" && p.accumulated >= 0 ? p.accumulated : 0;
    const laps = Array.isArray(p.laps) ? p.laps.filter((n): n is number => typeof n === "number" && n >= 0) : [];
    const lapBase = typeof p.lapBase === "number" && p.lapBase >= 0 ? p.lapBase : 0;
    const lapOffset = typeof p.lapOffset === "number" && p.lapOffset >= 0 ? p.lapOffset : 0;
    if (p.running && typeof p.startAt === "number" && p.startAt > 0) {
      return { running: true, startAt: p.startAt, accumulated, laps, lapBase, lapOffset };
    }
    return { running: false, startAt: 0, accumulated, laps, lapBase, lapOffset };
  } catch {
    return null;
  }
}
