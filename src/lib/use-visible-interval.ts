/**
 * 可见性门控定时器（周期采样族共用壳）。
 *
 * 与 `useVisibleRafLoop` 同一套门：窗口隐藏（document.hidden）或画布被完全
 * 遮挡（coveredTickGate）时**停表**，恢复可见/解除遮挡时立即补一拍并重启。
 * 区别只在调度器是 `setInterval` 而不是 rAF。
 *
 * 时间语义留在调用方：本 hook 不持有采样值，也不做节流；`onTick` 里按墙钟
 * 现算读数即可。
 */
import { useEffect, useRef } from "react";
import { coveredTickGate, subscribeCoveredChange } from "./use-covered";

/**
 * 运行 `active` 期间按 `intervalMs` 周期回调，可见性/遮挡门关闭时停表。
 *
 * @param active - 是否运行。false（或卸载）时清掉定时器并摘除监听。
 * @param intervalMs - 周期毫秒。
 * @param onTick - 每次到点的回调；以 ref 持有最新引用，换引用不重启定时器。
 * @param opts.immediateOnMount - 挂载时是否立即补一拍；默认 true。已有独立首拉
 *   （挂载 effect 里先 load 一次）的调用方传 false，避免双发 IPC/扫描；恢复可见
 *   时仍立即补一拍（那是停表后的必要补偿，不是重复）。
 */
export function useVisibleInterval(
  active: boolean,
  intervalMs: number,
  onTick: () => void,
  opts?: { immediateOnMount?: boolean }
): void {
  const tickRef = useRef(onTick);
  tickRef.current = onTick;
  const immediateOnMount = opts?.immediateOnMount !== false;

  useEffect(() => {
    if (!active) return;
    let timer = 0;
    let disposed = false;
    const stop = () => {
      if (timer) {
        window.clearInterval(timer);
        timer = 0;
      }
    };
    const tick = () => {
      if (!disposed) tickRef.current();
    };
    /** 幂等起表：隐藏/遮挡时不排定时器，恢复时立即补一拍再按周期走。 */
    const start = (immediate: boolean) => {
      if (disposed || timer || document.hidden || coveredTickGate()) return;
      if (immediate) tick();
      timer = window.setInterval(tick, intervalMs);
    };
    start(immediateOnMount);
    const onVisible = () => {
      if (document.hidden) stop();
      else start(true);
    };
    document.addEventListener("visibilitychange", onVisible);
    const unsubCovered = subscribeCoveredChange((occluded) => {
      if (occluded) stop();
      else if (!document.hidden) start(true);
    });
    return () => {
      disposed = true;
      stop();
      document.removeEventListener("visibilitychange", onVisible);
      unsubCovered();
    };
  }, [active, intervalMs, immediateOnMount]);
}
