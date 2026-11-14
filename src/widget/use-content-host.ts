/**
 * 组件内容宿主（卡片 / 编组组体 / 悬浮球展开面板共用的几何契约）。
 *
 * 三种形态渲染的是同一种东西——一个定尺寸的滚动盒子里面塞一枚组件内容：
 *  - 卡片：`.widget-card-body`（`WidgetCard`）
 *  - 编组：`.widget-group-body`（`GroupCard`，成员没有 `.widget-card` 根）
 *  - 悬浮球展开面板：`.widget-group-body.widget-shelf-expanded-body`（`ShelfShell`）
 *
 * 它们各自需要两件事，此前是三份手抄：
 *  1) **尺寸档**（`data-wsize` / `data-waxis` / `data-compact`）——CSS 侧统一按
 *     `:is(.widget-card, .widget-group-body)[data-wsize]` 选，宿主漏挂属性 = 该
 *     形态退回默认留白（小尺寸下内容平白溢出、出现「放弃」格被挤出面板）；
 *  2) **溢出渐隐**（`has-more-below`）——滚动条在卡片与编组里都被隐藏，底缘
 *     渐隐是「还能滚」的唯一线索。判定依据是**滚动几何**（scrollTop /
 *     clientHeight / scrollHeight），触发依据是**盒子与内容根的尺寸变化**：
 *     内容根（首个元素子节点）长高才改 scrollHeight，Suspense 换 chunk 会整体
 *     替换内容根，所以要 MutationObserver 转挂。
 *
 * 本模块把「观察生命周期 + 溢出判定 + 尺寸档属性」收成一处：几何逻辑改一次
 * 三处同时生效，调用点只保留各自的渲染差异（宿主类名、尺寸来源、滚动复位）。
 *
 * 降级口径（与既有实现逐条等价，勿改）：
 *  - jsdom 无 `ResizeObserver`：不挂任何观察者、**也不做首次同步**（滚动几何
 *    在测试环境恒为 0，同步没有意义）；返回的 `sync` 仍可用（onScroll 照常）。
 *  - `MutationObserver` 只在 `ResizeObserver` 存在时才挂（只观察首个子节点替换）。
 *  - 首个子节点变化 → 断开重挂（`ro.disconnect()` → 重 observe 盒子与新内容根）。
 *  - 卸载时两者都断开。
 */
import { useCallback, useEffect, type RefObject } from "react";
import type { WidgetAxis, WidgetSizeProfile, WidgetSizeTier } from "./widget-size";

/** 底缘渐隐类名：`.widget-card-body.has-more-below::after` 与
 *  `.widget-group-body.has-more-below::after` 两个选择器共用。 */
export const MORE_BELOW_CLASS = "has-more-below";

/** 滚到底的容差（px）：亚像素滚动取整会让 scrollTop 与 scrollHeight 差一点，
 *  没有容差时「已到底」的卡片底缘渐隐会一直挂着。 */
const OVERFLOW_EPSILON = 1;

/** 判定溢出所需的滚动几何（`HTMLElement` 与测试替身都满足）。 */
type ScrollMetrics = {
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
};

type ContentHostOptions = {
  /** 渐隐类名，默认 {@link MORE_BELOW_CLASS}。 */
  className?: string;
  /** 滚到底的容差（px），默认 1。 */
  epsilon?: number;
  /** 变化即**重挂**观察者（切成员 / 内容根整棵替换的后备保险）；
   *  缺省时只在挂载时观察一次，之后靠 MutationObserver 转挂。 */
  resetKey?: unknown;
};

/**
 * 纯判定：盒子底部之外还有内容 = 还能往下滚。
 *
 * @param el - 滚动宿主（`null` 视为不溢出）。
 * @param epsilon - 容差，默认 1px。
 */
export function contentOverflows(el: ScrollMetrics | null, epsilon: number = OVERFLOW_EPSILON): boolean {
  if (!el) return false;
  return el.scrollTop + el.clientHeight < el.scrollHeight - epsilon;
}

/**
 * 把判定写回宿主元素的渐隐类（幂等，逐帧调用安全）。
 *
 * @returns 本次是否判定为溢出。
 */
export function syncContentOverflow(el: HTMLElement | null, options: ContentHostOptions = {}): boolean {
  if (!el) return false;
  const over = contentOverflows(el, options.epsilon ?? OVERFLOW_EPSILON);
  el.classList.toggle(options.className ?? MORE_BELOW_CLASS, over);
  return over;
}

/**
 * 溢出宿主：观察滚动盒子 + 内容根，尺寸/内容根变化时重判 `has-more-below`。
 *
 * 返回的 `sync` 是稳定引用，直接接 `onScroll`（滚动中即时同步）或在自己
 * 的 `useEffect` 里手动补一拍（如编组切签后滚动复位）。
 *
 * @param ref - 滚动宿主。
 * @param options - 类名 / 容差 / 重挂键。
 */
export function useContentHost(ref: RefObject<HTMLElement | null>, options: ContentHostOptions = {}): () => void {
  const { className = MORE_BELOW_CLASS, epsilon = OVERFLOW_EPSILON, resetKey } = options;
  const sync = useCallback(() => {
    syncContentOverflow(ref.current, { className, epsilon });
  }, [ref, className, epsilon]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    // jsdom 无 ResizeObserver：测试环境直接放弃渐隐提示（真机 Chromium 恒有）。
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    let watched: Element | null = el.firstElementChild;
    if (watched) ro.observe(watched);
    /* 内容根替换（Suspense 换 chunk / 切成员）后旧内容根的尺寸不再相关：
       断开重挂，让观察面始终钉在当前内容根上。 */
    const mo = new MutationObserver(() => {
      const next: Element | null = el.firstElementChild;
      if (next !== watched) {
        ro.disconnect();
        ro.observe(el);
        watched = next;
        if (watched) ro.observe(watched);
      }
      sync();
    });
    mo.observe(el, { childList: true });
    sync();
    return () => {
      ro.disconnect();
      mo.disconnect();
    };
    /* resetKey 是显式的「重挂」信号（原实现把切签 id 写进依赖数组）；sync 已
       按 className/epsilon 记忆化，重渲不会重挂。 */
  }, [ref, sync, resetKey]);

  return sync;
}

/** 尺寸档宿主的 `data-*` 属性集（三处宿主逐字相同的那三行）。 */
type ContentHostSizeAttrs = {
  "data-wsize": WidgetSizeTier;
  "data-waxis": WidgetAxis;
  "data-compact": "true" | undefined;
};

/**
 * 尺寸档宿主属性：散进宿主元素的 JSX（CSS 侧按
 * `:is(.widget-card, .widget-group-body)[data-wsize|waxis|compact]` 选）。
 *
 * 尺寸本身仍由调用点求（卡片按当帧几何、编组按扣掉标签条的组体、悬浮球按
 * 展开面板矩形），这里只负责把求值结果翻译成宿主契约，避免三处各写一遍
 * 属性名后 CSS 契约与组件漂移。
 */
export function contentHostSizeAttrs(profile: WidgetSizeProfile): ContentHostSizeAttrs {
  return {
    "data-wsize": profile.tier,
    "data-waxis": profile.axis,
    "data-compact": profile.compact ? "true" : undefined
  };
}
