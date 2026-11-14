/**
 * 覆盖层键盘 / IME 契约（K1）——全仓弹层「组合期让位 / Esc 分层 / 索引钳制 /
 * 焦点归还」四条规则的单点实现。
 *
 * 起因：这四件事此前各自为政——`isComposing` 在 45 个非测试文件里出现 79 次，
 * 判据三种写法混用（`e.isComposing` / `e.nativeEvent.isComposing` / 干脆漏写，
 * 漏写的由 `lint:ime` 门禁登记债）；Esc 的「先关内层」靠三种默契实现
 * （capture 抢先 + `stopPropagation`、`document.querySelector(".ctx-menu")`
 * 这种 DOM 嗅探、或者各挂各的 listener 谁先注册谁先跑）；结果集收缩后的下标
 * 钳制是逐处 `Math.max(0, Math.min(...))`，空集时有的回 0 有的回 -1；焦点
 * 归还同样抄了五份（`use-focus-return` / `use-dismissable` / 各组件内联）。
 *
 * 契约（改弹层键盘行为时按这里对齐，不要新增第五种写法）：
 *
 *  1. `isComposingEvent(e)`：组合期判定唯一口径。Chromium 在 IME 组合期按
 *     Enter / Esc 时 keydown 照常派发（`key === "Enter"` / `"Escape"`），只靠
 *     `isComposing` 区分「选字」与「提交」。原生事件读 `isComposing`，React
 *     合成事件读 `nativeEvent.isComposing`，另外 `keyCode === 229` 是部分
 *     输入法/旧版本唯一给出的信号——三者取或。
 *  2. `createEscLayerStack()` / `useEscLayer`：Esc 分层。所有弹层把「自己被
 *     Esc 关闭」注册成一层，**后打开的在上**；一次 Esc 只交给最内层，其余层
 *     不动（`stopPropagation` + `preventDefault`）。返回 `false` 可显式让位给
 *     外层（例如「先清空载荷再关面板」这类需要外层接手的场景不用让位，那是
 *     同一层内部的两步）。
 *  3. `clampActiveIndex(index, length)`：列表收缩 / 换结果集后的高亮下标钳制。
 *     空列表回 `-1`（无有效下标），越界收边不回绕，非整数截断。
 *  4. `restoreFocus(el)` / `captureFocus()`：关闭弹层归还焦点。触发元素已卸载
 *     或不可聚焦时静默退化为不动，绝不抛错打断关闭流程。
 */
import { useEffect, useLayoutEffect, useRef } from "react";

/* ------------------------------------------------------------------ */
/*  1. IME 组合期                                                      */
/* ------------------------------------------------------------------ */

/** 组合期判定可接受的形态：原生 KeyboardEvent、React 合成事件或其最小结构。 */
type ComposableKeyEvent = {
  isComposing?: boolean;
  keyCode?: number;
  nativeEvent?: { isComposing?: boolean; keyCode?: number } | null;
};

/**
 * 事件是否发生在 IME 组合期（**唯一口径**）。
 *
 * `nativeEvent.isComposing || keyCode === 229`，并兼容原生事件上直接读
 * `isComposing` 的调用形态。组合期的 Enter 是「确认候选词」、Esc 是「取消
 * 候选词」，弹层不得把它们当成提交 / 关闭。
 */
export function isComposingEvent(e: ComposableKeyEvent | null | undefined): boolean {
  if (!e) return false;
  const native = e.nativeEvent ?? e;
  if (native.isComposing === true || native.keyCode === 229) return true;
  return e.isComposing === true || e.keyCode === 229;
}

/* ------------------------------------------------------------------ */
/*  2. Esc 分层                                                        */
/* ------------------------------------------------------------------ */

/** 一层的 Esc 处理：返回 `false` = 本层不处理，交回外层。 */
type EscLayerHandler = (e: KeyboardEvent) => boolean | void;

/** 一层的句柄：`release()` 出栈（幂等，组件卸载时调用）。 */
type EscLayerHandle = { release: () => void };

type EscLayerStackOptions = {
  /** 监听目标（默认 `window`；单测可注入假目标）。 */
  target?: Pick<Window, "addEventListener" | "removeEventListener"> | null;
  /** 监听阶段：默认 capture——先于页面上其它 Esc 处理器拿到事件，
   *  否则内层 `stopPropagation` 就挡不住已排在前面的外层处理器。 */
  capture?: boolean;
};

type EscLayerStack = {
  /** 压入一层（后压的在上，Esc 只给最上层）。 */
  push: (handler: EscLayerHandler) => EscLayerHandle;
  /** 派发一次 Esc。返回是否被某一层消费（单测 / 合成事件复用）。 */
  handle: (e: KeyboardEvent) => boolean;
  /** 当前层数（调试 / 断言用）。 */
  depth: () => number;
  /** 清空所有层（仅测试与宿主整体卸载用）。 */
  clear: () => void;
};

type Layer = { handler: EscLayerHandler; live: boolean };

/**
 * 创建 Esc 分层栈。
 *
 * 组合期 Esc 在整个栈入口统一丢弃（`isComposingEvent`）：任何一层都不该在
 * 「取消候选词」时被关掉。监听只在有层时挂着，空栈时彻底摘除。
 */
export function createEscLayerStack(options: EscLayerStackOptions = {}): EscLayerStack {
  const target = options.target === undefined ? (typeof window === "undefined" ? null : window) : options.target;
  const capture = options.capture ?? true;
  const layers: Layer[] = [];
  let attached = false;

  const onKeyDown = (ev: Event): void => {
    /* 只认 keydown 里的 Escape；其它事件形态（无 key）在 handle 里自然落空。 */
    handle(ev as KeyboardEvent);
  };

  const attach = (): void => {
    if (attached || !target) return;
    target.addEventListener("keydown", onKeyDown, capture);
    attached = true;
  };
  const detach = (): void => {
    if (!attached || !target) return;
    target.removeEventListener("keydown", onKeyDown, capture);
    attached = false;
  };

  const handle = (e: KeyboardEvent): boolean => {
    if (!e || e.key !== "Escape" || isComposingEvent(e)) return false;
    /* 后压的在栈顶：自内向外找第一个愿意处理它的层。 */
    for (let i = layers.length - 1; i >= 0; i--) {
      const layer = layers[i];
      if (!layer.live) continue;
      if (layer.handler(e) === false) continue;
      e.preventDefault();
      e.stopPropagation();
      return true;
    }
    return false;
  };

  const prune = (): void => {
    for (let i = layers.length - 1; i >= 0; i--) if (!layers[i].live) layers.splice(i, 1);
    if (layers.length === 0) detach();
  };

  return {
    push(handler) {
      const layer: Layer = { handler, live: true };
      layers.push(layer);
      attach();
      return {
        release() {
          if (!layer.live) return;
          layer.live = false;
          prune();
        }
      };
    },
    handle,
    depth: () => layers.filter((l) => l.live).length,
    clear() {
      for (const l of layers) l.live = false;
      layers.length = 0;
      detach();
    }
  };
}

/**
 * 全局 Esc 分层栈（窗内所有弹层共用一份）。
 *
 * 注册语义：每个弹层在自己的 `open` 变真时 push、变假 / 卸载时 release。
 * 后打开的弹层自然在上——「先关内层」不再依赖 capture 抢跑或 DOM 嗅探。
 */
export const escLayers = createEscLayerStack();

/**
 * 把「当前弹层收 Esc」注册进全局分层栈。
 *
 * @param active - 是否处于打开态（false 时不占层）。
 * @param onEscape - 收起动作；返回 `false` 表示让位给外层。
 */
export function useEscLayer(active: boolean, onEscape: EscLayerHandler): void {
  const handlerRef = useRef(onEscape);
  /* 渲染期零副作用（项目约定）：回调经布局期落 ref，早于任何 keydown 提交。 */
  useLayoutEffect(() => {
    handlerRef.current = onEscape;
  }, [onEscape]);
  useEffect(() => {
    if (!active) return;
    const layer = escLayers.push((e) => handlerRef.current(e));
    return () => layer.release();
  }, [active]);
}

/* ------------------------------------------------------------------ */
/*  3. 高亮下标钳制                                                    */
/* ------------------------------------------------------------------ */

/**
 * 列表高亮下标钳制（**唯一口径**）。
 *
 * - 空列表 → `-1`（没有有效下标；调用方据此隐藏 aria-activedescendant、
 *   不再执行「第 0 项」）；
 * - 越界收边、不回绕（列表中按 End/↓ 到头就停，符合弹层巡览心智）；
 * - 非有限数（NaN/Infinity）按空处理。
 */
export function clampActiveIndex(index: number, length: number): number {
  if (!Number.isFinite(length) || length <= 0) return -1;
  if (!Number.isFinite(index)) return -1;
  return Math.min(Math.max(Math.trunc(index), 0), length - 1);
}

/* ------------------------------------------------------------------ */
/*  4. 焦点归还                                                        */
/* ------------------------------------------------------------------ */

/** 记录当前焦点元素（弹层打开时调用；非 HTMLElement 一律视为无）。 */
export function captureFocus(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  const el = document.activeElement;
  return typeof HTMLElement !== "undefined" && el instanceof HTMLElement ? el : null;
}

/**
 * 把焦点还给元素。
 *
 * 三重兜底：不是元素 / 已卸载（`isConnected` 为假）/ 不可聚焦（隐藏、禁用、
 * 被 inert 包裹时 `focus()` 静默无效或抛错）——一律不动、不抛，返回是否真的
 * 拿到了焦点（供调用方决定要不要另找落点）。
 */
export function restoreFocus(element: unknown): boolean {
  if (typeof HTMLElement === "undefined" || !(element instanceof HTMLElement)) return false;
  if (!element.isConnected) return false;
  try {
    element.focus({ preventScroll: true });
  } catch {
    return false;
  }
  return typeof document !== "undefined" && document.activeElement === element;
}
