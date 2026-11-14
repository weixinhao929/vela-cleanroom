/**
 * 可见性门控 rAF 循环（秒表族共用壳）。
 *
 * 抽自 ClockWidget 内置秒表与 StopwatchWidget 各自手写的一模一样的生命周期：
 *  - `active` 为真时入列，边沿切换/卸载即取消挂起帧并摘监听；
 *  - 窗口隐藏（document.hidden）或画布被完全遮挡（[`coveredTickGate`]：
 *    Tauri 的 Win32 hide 与 presence covered 都不会反映到 document.hidden，
 *    见 use-covered 头注释）时**不回调、不续排**——此前两个秒表在层隐藏 /
 *    前台全屏遮挡期间仍按 30fps 写 textContent + 1Hz setState；
 *  - visibilitychange / covered 订阅在恢复可见时重新入列。
 *
 * 时间语义留在调用方：回调每帧按墙钟（performance.now / Date.now）现算读数，
 * 停排期间不丢时、恢复即追平。本 hook 只回答「这一拍该不该有一帧」，不持有
 * 任何计时状态，也不做节流——30fps 之类的绘制限速由调用方按需自持。
 */
import { useEffect, useRef } from "react";
import { coveredTickGate, subscribeCoveredChange } from "./use-covered";

/**
 * 运行 `active` 期间按帧回调，可见性/遮挡门关闭时停排、恢复时续排。
 *
 * @param active - 是否运行。false（或卸载）时取消挂起帧并摘除全部监听。
 * @param onFrame - 每帧回调，入参是 rAF 的帧时间戳（与 performance.now 同源，
 *                  可直接做节流基准）。以 ref 持有最新引用：调用方无需
 *                  memo 化，换引用不重启循环。
 * @throws 无（本 hook 不抛错；onFrame 抛错时本轮不再续排，与裸 rAF 循环同款）。
 *
 * @example
 * ```tsx
 * useVisibleRafLoop(running, (now) => {
 *   if (now - lastPaintRef.current < 33) return; // 30fps 节流仍在调用方
 *   lastPaintRef.current = now;
 *   paint();
 * });
 * ```
 */
export function useVisibleRafLoop(active: boolean, onFrame: (now: number) => void): void {
  /* 最新回调放 ref：effect 只随 active 重启，逐帧读 ref 拿当次渲染的闭包。 */
  const frameRef = useRef(onFrame);
  frameRef.current = onFrame;

  useEffect(() => {
    if (!active) return;
    /* raf id 兼作「已入列」哨兵：非 0 表示队列里还有一帧，重复调用 resume
       不会叠加排帧（与两处原实现同款防重入）。 */
    let raf = 0;
    /* raf: ok 计时数据（厘秒走字）非装饰动画，遮挡时不再排帧 */
    const loop = (now: number) => {
      /* 先清哨兵再判门：被门拦下时保持 0，恢复可见的监听器才能重新入列。 */
      raf = 0;
      if (document.hidden || coveredTickGate()) return;
      frameRef.current(now);
      raf = requestAnimationFrame(loop);
    };
    /** 幂等入列（不可重复排帧）：遮挡门打开后由监听器调用。 */
    const resume = () => {
      if (!raf) raf = requestAnimationFrame(loop);
    };
    resume();
    const onVisible = () => {
      if (!document.hidden) resume();
    };
    document.addEventListener("visibilitychange", onVisible);
    const unsubCovered = subscribeCoveredChange((occluded) => {
      if (!occluded) resume();
    });
    return () => {
      if (raf) cancelAnimationFrame(raf);
      document.removeEventListener("visibilitychange", onVisible);
      unsubCovered();
    };
  }, [active]);
}
