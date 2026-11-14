import { useEffect, useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import { createSerialChain, type SerialChain } from "./serial-chain";
import { isTauri } from "./tauri";
import { useSettingsStore, type SettingsState } from "../store/settings-store";

export type PreferenceApplyContext = {
  /** 本轮仍是最新值；异步回读/写入前后都应检查。 */
  isCurrent: () => boolean;
};

/**
 * 一个偏好到 Rust 的下发目标。执行器负责公共策略（挂载对账、串行、合并、
 * 代际丢弃、失败可见）；`apply` 只保留该偏好自己的握手与错误文案。
 */
export type PreferenceTarget<T> = {
  id: string;
  select: (state: SettingsState) => T;
  apply: (value: T, ctx: PreferenceApplyContext) => Promise<void>;
  /** 尾沿防抖毫秒；缺省立即执行。 */
  debounceMs?: number;
  /** 仅在这些窗口下发（缺省所有 Tauri 窗口）。 */
  shouldRun?: () => boolean;
  /** 失败上报；缺省 console.warn。 */
  onFailure?: (err: unknown) => void;
};

/**
 * 每个 target id 一条串行链（模块级，跨 hook 实例与命令式下发共享）。
 *
 * 链必须按 target id 收敛而不是按组件实例：同一个目标可能既被 hook 订阅
 * （设置页开关）又被命令式下发（导入设置 / 恢复备份），两条链各自排队等于
 * 没有排队——Rust 侧仍会在两次 apply 之间交错。
 */
const chains = new Map<string, SerialChain>();

function chainFor(id: string): SerialChain {
  let chain = chains.get(id);
  if (!chain) {
    chain = createSerialChain();
    chains.set(id, chain);
  }
  return chain;
}

/** 测试隔离：丢弃全部串行链（生产代码不调用）。 */
export function resetPreferenceChainsForTests(): void {
  chains.clear();
}

/** 失败上报：目标自带 onFailure 时交给它，否则只记日志（不抛给调用方）。 */
function reportFailure<T>(target: PreferenceTarget<T>, err: unknown): void {
  if (target.onFailure) target.onFailure(err);
  else console.warn(`[preference] ${target.id} apply failed`, err);
}

/**
 * 命令式下发：把目标当前的 store 值经**同一条串行链**下发并等它落定。
 *
 * 用于不是 React 订阅驱动的路径（导入设置 / 恢复备份后的系统副作用）：这些
 * 路径此前直接 fire-and-forget 调 IPC，既不排队、也没有失败回标。失败由
 * `onFailure` 处理，本函数不 reject——调用方是「已经成功」的业务收尾，不该
 * 因为一个副作用的 IPC 失败而整体判负。
 */
export async function flushPreference<T>(target: PreferenceTarget<T>): Promise<void> {
  if (!isTauri()) return;
  const value = target.select(useSettingsStore.getState());
  try {
    await chainFor(target.id).enqueue(() => target.apply(value, { isCurrent: () => true }));
  } catch (err) {
    reportFailure(target, err);
  }
}

/**
 * 订阅一个偏好并把它下发到 Rust。目标的 `select` 经 shallow 比较，返回
 * 对象/数组时只在内容变化时重跑；同一目标的异步下发在一条串行链上排队。
 */
export function usePreferenceActuator<T>(target: PreferenceTarget<T>): void {
  const value = useSettingsStore(useShallow(target.select));
  const targetRef = useRef(target);
  targetRef.current = target;
  const generation = useRef(0);

  useEffect(() => {
    const current = targetRef.current;
    if (!isTauri()) return;
    if (current.shouldRun && !current.shouldRun()) return;
    const gen = ++generation.current;
    const chain = chainFor(current.id);
    let timer = 0;
    const run = () => {
      void chain.enqueue(async () => {
        if (gen !== generation.current) return;
        try {
          await current.apply(value, { isCurrent: () => gen === generation.current });
        } catch (err) {
          if (gen !== generation.current) return;
          reportFailure(current, err);
        }
      });
    };
    if (current.debounceMs && current.debounceMs > 0) {
      timer = window.setTimeout(run, current.debounceMs);
    } else {
      run();
    }
    return () => {
      if (timer) window.clearTimeout(timer);
      /* 卸载或值已变：在途任务的结果不再被采纳。 */
      generation.current += 1;
    };
  }, [value]);
}
