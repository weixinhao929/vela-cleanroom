/**
 * 悬停放大：把「每个图标离指针多远」换算成 CSS 变量 `--e`（0..1）。
 *
 * 四条性能纪律（方案 §4.3 + 实测补丁）：
 *  1. 不用 React state——`pointermove` 只写 DOM 变量，不触发重渲染；
 *  2. 一帧最多一次写（rAF 合并），且只在指针位于栏内时跑；
 *  3. 中心点用 `offsetLeft + offsetWidth/2` 缓存，**不用 getBoundingClientRect**
 *     ——transform 会改变 gBCR，逐帧量会形成放大反馈回路；
 *  4. 值没变就不写：`--e` 落在 style 属性上，每次写都会喂给穿透命中采集的
 *     MutationObserver（那里按 200ms 节流）。指针横向微动时大多数图标系数
 *     不变，跳过它们能把采集次数压到很低。
 */
import { useCallback, useEffect, useRef } from "react";

import { prefersReducedMotion } from "../../lib/anim";
import { toLayout } from "../../lib/layout-frame";
import { MAGNIFY_SPREAD, magnifyFactor, magnifyFactors } from "./appdock-model";

type Args = {
  amp: number;
  iconSize: number;
  /** 影响半径 = iconSize × spread（默认取 `MAGNIFY_SPREAD`，与纯函数同源）。 */
  spread?: number;
  /** 图标数量：变化时重测中心点。 */
  count: number;
  /**
   * 左端「开始」按钮。
   *
   * 它刻意**不是** `.appdock-tile`（拖拽排序 / 插入位 / 让位全按下标工作），
   * 但视觉上它是同一排的第一个图标：不接入放大就会在指针扫到图标区最左端时
   * 看到“左边那一块不动”。所以单独为它写一份 `--e`，不进 `centers` 数组。
   */
  leadRef?: React.RefObject<HTMLElement | null>;
};

type AppDockMagnify = {
  /** 挂在 `.appdock-tiles` 上。 */
  rowRef: React.RefObject<HTMLDivElement | null>;
  /** 挂在栏体根节点：pointermove / pointerenter / pointerleave。 */
  onPointerMove: (e: React.PointerEvent) => void;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
  /** 给第 i 个图标注册元素（回调 ref 工厂）。 */
  tileRef: (index: number) => (el: HTMLElement | null) => void;
};

/** 小于这个差值不重写变量：人眼看不到，但能省掉一次 style 变更。 */
const EPSILON = 0.002;

export function useAppDockMagnify({ amp, iconSize, spread = MAGNIFY_SPREAD, count, leadRef }: Args): AppDockMagnify {
  const rowRef = useRef<HTMLDivElement | null>(null);
  const tiles = useRef<(HTMLElement | null)[]>([]);
  const centers = useRef<number[]>([]);
  /** 上一帧写入的系数（与 tiles 同下标）。 */
  const last = useRef<number[]>([]);
  /** 「开始」按钮上一次的系数（它不在 `last` 的下标体系里）。 */
  const leadLast = useRef(0);
  /** ref 回调的稳定缓存：`tileRef(i)` 必须对同一下标永远返回同一个函数。
   *  每次渲染新建一个回调会让 React 在每次 commit 里先 `ref(null)` 再 `ref(el)`，
   *  把 `tiles.current[i]` 洗成 null——放大中心点会瞬时归零，峰值落到隔壁图标。 */
  const refCallbacks = useRef(new Map<number, (el: HTMLElement | null) => void>());
  /** 行左边界（视口坐标）。栏体不动时一直是同一个值，pointermove 里不再读 gBCR。 */
  const rowLeft = useRef<number | null>(null);
  const raf = useRef(0);
  const pointerX = useRef<number | null>(null);

  const measure = useCallback(() => {
    const list = tiles.current.slice(0, count);
    centers.current = list.map((el) => (el ? el.offsetLeft + el.offsetWidth / 2 : 0));
    /* 布局重排后行内偏移也变了：行左边界一并作废，下次移动重测一次。 */
    rowLeft.current = null;
  }, [count]);

  const reset = useCallback(() => {
    pointerX.current = null;
    if (raf.current) {
      cancelAnimationFrame(raf.current);
      raf.current = 0;
    }
    tiles.current.forEach((el, i) => {
      if (!el || last.current[i] === 0) return;
      last.current[i] = 0;
      el.style.setProperty("--e", "0");
    });
    if (leadLast.current !== 0) {
      leadLast.current = 0;
      leadRef?.current?.style.setProperty("--e", "0");
    }
  }, [leadRef]);

  const apply = useCallback(() => {
    raf.current = 0;
    const x = pointerX.current;
    if (x === null) return;
    /* 减弱动效：放大属于纯装饰，直接按 1.0× 渲染（§6.6）。 */
    if (prefersReducedMotion()) {
      reset();
      return;
    }
    const factors = magnifyFactors(centers.current, x, iconSize, amp, spread);
    /* 只写到「同时有元素与中心点」的下标：条目被删后 tiles 尾部会留下 null，
       而 centers 已按新数量收敛（两者长度不一致时写 0 会把刚复用的元素洗掉）。 */
    const len = Math.min(tiles.current.length, centers.current.length);
    for (let i = 0; i < len; i += 1) {
      const el = tiles.current[i];
      if (!el) continue;
      const value = factors[i] ?? 0;
      if (Math.abs(value - (last.current[i] ?? 0)) < EPSILON) continue;
      last.current[i] = value;
      el.style.setProperty("--e", value.toFixed(3));
    }
    /* 「开始」按钮：单独算一份系数（它不在 centers 里，混进去会把
       插入位 / 邻居让位的下标全错位）。 */
    const lead = leadRef?.current;
    if (lead) {
      const center = lead.offsetLeft + lead.offsetWidth / 2;
      const value = magnifyFactor(x - center, iconSize, amp, spread);
      if (Math.abs(value - leadLast.current) >= EPSILON) {
        leadLast.current = value;
        lead.style.setProperty("--e", value.toFixed(3));
      }
    }
  }, [amp, iconSize, leadRef, reset, spread]);

  const remeasureLeft = useCallback(() => {
    rowLeft.current = rowRef.current?.getBoundingClientRect().left ?? null;
  }, []);

  const onPointerMove = useCallback(
    (e: React.PointerEvent) => {
      const row = rowRef.current;
      if (!row) return;
      if (rowLeft.current === null) remeasureLeft();
      /* 栏内是滚动容器（超宽时）：中心点是 offsetLeft（布局坐标，不含滚动），
         所以要把 scrollLeft 加回来，否则滚动后放大峰值会落在错误图标上。
         ⚠ 坐标换算：clientX / gBCR.left 是视觉坐标（含 html zoom），中心点是
         布局 px —— 用 layout-frame.toLayout 折回，界面缩放 ≠100% 时峰值才
         落在指针底下的图标上。 */
      pointerX.current = toLayout(e.clientX - (rowLeft.current ?? 0)) + row.scrollLeft;
      if (!raf.current) raf.current = requestAnimationFrame(apply);
    },
    [apply, remeasureLeft]
  );

  const onPointerEnter = useCallback(() => {
    remeasureLeft();
  }, [remeasureLeft]);

  const onPointerLeave = useCallback(() => reset(), [reset]);

  const tileRef = useCallback((index: number) => {
    const cached = refCallbacks.current.get(index);
    if (cached) return cached;
    const fn = (el: HTMLElement | null) => {
      tiles.current[index] = el;
      /* 新挂载 / 换下标的元素：把基线归零，并真正清掉元素上残留的 `--e`。
         排序后 React 会把同一个 DOM 元素挪到新下标（ref 回调随之重绑），
         只重置基线不清样式，apply 会因「0 与 0 无差」跳过写入，图标于是
         卡在放大态直到指针再次扫过。 */
      last.current[index] = 0;
      el?.style.removeProperty("--e");
    };
    refCallbacks.current.set(index, fn);
    return fn;
  }, []);

  /** 数量 / 尺寸变化后重测；窗口缩放与字体加载也会改变布局，一并跟随。 */
  useEffect(() => {
    measure();
    const row = rowRef.current;
    if (!row || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => measure());
    ro.observe(row);
    return () => ro.disconnect();
  }, [measure, iconSize, amp]);

  useEffect(() => {
    return () => {
      if (raf.current) cancelAnimationFrame(raf.current);
    };
  }, []);

  return { rowRef, onPointerMove, onPointerEnter, onPointerLeave, tileRef };
}
