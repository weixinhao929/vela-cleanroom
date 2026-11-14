/**
 * 悬停意图的唯一实现。
 *
 * 三个交互面（Dock 岛 / 组件环绕 / 编组花瓣）此前各写一套「停留多久才开、
 * 离开多久才关」：计时器清理、过期目标核对、指针 containment 兜底与
 * 「收起后重新武装冷却」都散在组件里，且「离开计数器会卡死」「不 re-arm
 * 会振荡」只存在于注释。这里把它们收成一组稳定的原语：
 *
 *  - `armOpen` / `armClose`：延迟动作，重复调用只保留最后一次；
 *  - `cancelOpen` / `cancelClose` / `cancel`：显式撤销，卸载自动全撤；
 *  - `canOpen`：到点前复核（设置变了 / 已经打开 / 目标消失都不开）；
 *  - `captureTarget` + `canClose`：离开时记下「这一次的面板」，到点仍是它才收
 *    （陈旧计时器不误收新面板）；
 *  - `holdOpen`：收起前的保持条件（拖拽 / 按住指针），到点仍成立就跳过这一轮；
 *  - `rearmMs`：真正收起后进入冷却，冷却窗内不再自动打开（点击不受影响）。
 *
 * 各交互面仍各自决定时长与开关语义；共享的是卫生、核对与兜底。
 */
import { useCallback, useEffect, useMemo, useRef } from "react";

export type HoverIntentOptions = {
  /** 停留多久触发 onOpen（ms）。 */
  openAfterMs: number;
  /** 离开多久触发 onClose（ms）。 */
  graceMs: number;
  /** 收起后的再武装冷却（ms）；0 / 省略表示无冷却。 */
  rearmMs?: number;
  /** 到点前的复核：返回 false 则不打开（设置变化 / 已打开 / 目标失效）。 */
  canOpen?: () => boolean;
  /** 到点前的复核：参数是 armClose 时 captureTarget 记下的值。 */
  canClose?: (target: unknown) => boolean;
  /** armClose 时记录当前目标；返回 null / undefined 时不挂计时器。 */
  captureTarget?: () => unknown;
  /** 收起前的保持条件（拖拽 / 按住）：为 true 时跳过这一轮。 */
  holdOpen?: () => boolean;
  /** armClose 重复调用是否重新计时（默认 true；window pointermove 驱动时设 false）。 */
  restartClose?: boolean;
  onOpen: () => void;
  onClose: (target: unknown) => void;
  /** 时钟注入（测试用）；默认 Date.now。 */
  now?: () => number;
};

type HoverIntent = {
  /** 挂起打开（重复调用只保留最后一次）。 */
  armOpen: () => void;
  /** 挂起收起（重复调用只保留最后一次）。 */
  armClose: () => void;
  cancelOpen: () => void;
  cancelClose: () => void;
  /** 撤销两个方向的挂起。 */
  cancel: () => void;
  /** 是否处于收起后的再武装冷却窗。 */
  isCoolingDown: () => boolean;
};

/**
 * 悬停意图计时器。所有回调稳定，可安全放进 effect 依赖；选项每次渲染
 * 取最新值（调用方不必 memo 回调）。
 */
export function useHoverIntent(options: HoverIntentOptions): HoverIntent {
  const optsRef = useRef(options);
  optsRef.current = options;

  const openTimer = useRef(0);
  const closeTimer = useRef(0);
  const closeTarget = useRef<unknown>(null);
  const rearmUntil = useRef(0);

  const now = useCallback(() => optsRef.current.now?.() ?? Date.now(), []);

  const cancelOpen = useCallback(() => {
    window.clearTimeout(openTimer.current);
    openTimer.current = 0;
  }, []);

  const cancelClose = useCallback(() => {
    window.clearTimeout(closeTimer.current);
    closeTimer.current = 0;
    closeTarget.current = null;
  }, []);

  const cancel = useCallback(() => {
    cancelOpen();
    cancelClose();
  }, [cancelOpen, cancelClose]);

  const fireOpen = useCallback(() => {
    openTimer.current = 0;
    const o = optsRef.current;
    if (now() < rearmUntil.current) return;
    if (o.canOpen && !o.canOpen()) return;
    o.onOpen();
  }, [now]);

  const fireClose = useCallback(() => {
    closeTimer.current = 0;
    const o = optsRef.current;
    const target = closeTarget.current;
    closeTarget.current = null;
    if (o.holdOpen?.()) return;
    if (o.captureTarget && target == null) return;
    if (o.canClose && !o.canClose(target)) return;
    o.onClose(target);
    if (o.rearmMs) rearmUntil.current = now() + o.rearmMs;
  }, [now]);

  const armOpen = useCallback(() => {
    const delay = optsRef.current.openAfterMs;
    window.clearTimeout(openTimer.current);
    openTimer.current = window.setTimeout(fireOpen, Math.max(0, delay));
  }, [fireOpen]);

  const armClose = useCallback(() => {
    const o = optsRef.current;
    /* 指针持续在面外移动时，Shelf 只应挂一次计时（旧实现里已有计时器就
       直接 return）——否则每次 move 都重置窗口，收起永远不会到点。 */
    if (o.restartClose === false && closeTimer.current) return;
    const target = o.captureTarget ? o.captureTarget() : undefined;
    if (o.captureTarget && target == null) {
      cancelClose();
      return;
    }
    closeTarget.current = target;
    window.clearTimeout(closeTimer.current);
    closeTimer.current = window.setTimeout(fireClose, Math.max(0, o.graceMs));
  }, [fireClose, cancelClose]);

  const isCoolingDown = useCallback(() => now() < rearmUntil.current, [now]);

  useEffect(() => cancel, [cancel]);

  return useMemo(
    () => ({ armOpen, armClose, cancelOpen, cancelClose, cancel, isCoolingDown }),
    [armOpen, armClose, cancelOpen, cancelClose, cancel, isCoolingDown]
  );
}

type HoverContainmentOptions = {
  enabled: boolean;
  /** 指针是否仍在交互面内（球 / 卡片 / 面板）。 */
  contains: (target: EventTarget | null) => boolean;
  /** 拖拽 / 按住时忽略外移（取消待收起）。 */
  holdOpen?: () => boolean;
};

/**
 * 窗口级 pointermove containment：环绕面用 enter/leave 计数时，卡片被拖走
 * 或卸载会漏掉 leave、计数卡死导致收不起来；改为每次移动判定指针是否还在
 * 面上——在则撤销待收起，不在则重新挂起。
 */
export function useHoverContainment(
  intent: Pick<HoverIntent, "armClose" | "cancelClose">,
  { enabled, contains, holdOpen }: HoverContainmentOptions
): void {
  const ref = useRef({ contains, holdOpen });
  ref.current = { contains, holdOpen };

  useEffect(() => {
    if (!enabled) return;
    const onMove = (e: PointerEvent) => {
      if (ref.current.holdOpen?.()) {
        intent.cancelClose();
        return;
      }
      if (ref.current.contains(e.target)) intent.cancelClose();
      else intent.armClose();
    };
    window.addEventListener("pointermove", onMove, true);
    return () => {
      window.removeEventListener("pointermove", onMove, true);
      intent.cancelClose();
    };
  }, [enabled, intent]);
}
