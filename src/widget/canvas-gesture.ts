/**
 * 画布指针手势会话（WidgetCard 拖拽/8 向缩放、GroupCard 整组拖拽/缩放共用）。
 *
 * 此前同一套手势在两处各写一遍，差异只落在「提交适配器」上：
 *  - **启动阈值**（卡片/组 3px）与 rAF 合帧（每帧只落一次最新指针）；
 *  - **Esc 取消**（capture 拦截 + FE-2 IME 组合期放行）；
 *  - **editMode 翻假终结**（手柄是 `{editMode && …}` 条件挂载，capture 静默丢失，
 *    pointerup 永不到达 → 会话残留 + 跨窗广播永久挂起）；
 *  - **卸载清理**（切视图/删卡片时同一残留问题）；
 *  - **收尾**：松手/系统取消提交已预览的位移，Esc/editMode/卸载丢弃。
 *
 * 行为差异保留为回调，不复制会话代码：
 *  - WidgetCard 拖拽在**起拖时挂起命中采集**（suspendHitRects）并走
 *    `commitDragMove` 提交；GroupCard 不挂起、走自己的 update 循环；
 *  - 缩放（resize）会话按下即起（阈值 0），不挂起命中采集。
 *
 * 8 向缩放数学（`resizeRect`）同在本模块：原 WidgetCard / GroupCard 各有一份
 * 逐字相同的实现（docs/architecture-deepening-2026-11-04.md §2 的遗留 01），
 * 这里收敛为纯函数——吸附函数由调用方注入（`snapToGrid` 的唯一实现在
 * widget-store，不在此重建）。
 */

import { useCallback, useEffect, useRef } from "react";
import { toLayout } from "../lib/layout-frame";
import { beginEditSession, type EditSession } from "./edit-session";

/* ================================================================== *
 * 8 向缩放数学（纯函数）
 * ------------------------------------------------------------------ */

/** 会话起点矩形（布局单位）。 */
type ResizeOriginRect = { x: number; y: number; w: number; h: number };

type ResizeInput = {
  /** 手柄 id：`nw` / `n` / `ne` / `e` / `se` / `s` / `sw` / `w`（见 resize-handles）。 */
  handle: string;
  /** 按下时的矩形（布局单位）。 */
  rect: ResizeOriginRect;
  /** 指针布局位移（视觉位移 ÷ uiZoom，见 layout-frame.toLayout）。 */
  dx: number;
  dy: number;
  /** 最小尺寸（布局单位）：卡片取 meta.minSize，编组取 GROUP_MIN_SIZE。 */
  min: { w: number; h: number };
  /** 网格吸附（注入 widget-store 的 snapToGrid，避免第二份实现）。 */
  snap: (v: number) => number;
  /** 允许的最小左上角（布局单位），缺省 0：不允许把卡片拖出左上边界。 */
  minX?: number;
  minY?: number;
};

/**
 * 8 向缩放的唯一实现：把手柄方向上的边按指针位移外推 → 网格吸附 →
 * 左上边界钳制 → 最小尺寸兜底（`w` 侧改 x、`n` 侧改 y，右边/下边不动）。
 */
export function resizeRect(input: ResizeInput): ResizeOriginRect {
  const { handle, rect, dx, dy, min, snap } = input;
  const minX = input.minX ?? 0;
  const minY = input.minY ?? 0;
  let rawLeft = rect.x;
  let rawTop = rect.y;
  let rawRight = rect.x + rect.w;
  let rawBottom = rect.y + rect.h;

  if (handle.includes("e")) rawRight = rect.x + rect.w + dx;
  if (handle.includes("w")) rawLeft = rect.x + dx;
  if (handle.includes("s")) rawBottom = rect.y + rect.h + dy;
  if (handle.includes("n")) rawTop = rect.y + dy;

  /* 对齐到网格，且不允许把窗口拖出左上边界。 */
  const sLeft = Math.max(minX, snap(rawLeft));
  const sRight = Math.max(snap(rawRight), sLeft);
  const sTop = Math.max(minY, snap(rawTop));
  const sBottom = Math.max(snap(rawBottom), sTop);

  let newX = sLeft;
  let newY = sTop;
  let newW = sRight - sLeft;
  let newH = sBottom - sTop;

  /* 保证最小尺寸：向 w 边缩小时改 x（右边固定），向 n 边缩小时改 y。 */
  if (newW < min.w) {
    if (handle.includes("w")) newX = sRight - min.w;
    newW = min.w;
  }
  if (newH < min.h) {
    if (handle.includes("n")) newY = sBottom - min.h;
    newH = min.h;
  }
  return { x: newX, y: newY, w: newW, h: newH };
}

/* ================================================================== *
 * 手势会话
 * ------------------------------------------------------------------ */

/** 手势种类：拖拽（移动）与缩放（改几何）。 */
type CanvasGestureKind = "drag" | "resize";

/** 指针（结构上兼容 React.PointerEvent：直接透传事件对象即可）。 */
type GesturePointer = {
  clientX: number;
  clientY: number;
  /** 多指场景下用于过滤非本会话指针；缺省不校验。 */
  pointerId?: number;
  /** Alt：拖入灵动岛时「移动而非复制」（WidgetCard 投放语义）。 */
  altKey?: boolean;
};

/** 一次落帧后的位移（**布局**单位；视觉位移由调用方按需自己算）。 */
type GestureFrame = {
  /** 当前指针（视觉 px：clientX/clientY 原值）。 */
  clientX: number;
  clientY: number;
  altKey: boolean;
  /** 布局单位位移（视觉位移 ÷ uiZoom，落帧时刻的缩放）。 */
  dx: number;
  dy: number;
};

/**
 * 会话终止原因。`pointerup` / `pointercancel` 走**提交**路径（提交已预览的
 * 位移），其余一律丢弃（Esc 原位放回、editMode 翻假、卸载）。
 */
type GestureEndReason = "pointerup" | "pointercancel" | "escape" | "edit-mode" | "unmount";

type GestureEnd = {
  reason: GestureEndReason;
  /** 是否真正起过会话（越过启动阈值）。 */
  engaged: boolean;
  /** 最后一次**已落帧**的布局位移：收尾即取消挂起帧（不回放未落帧的指针），
      与旧实现一致（起拖即甩时落后一帧，最多几 px）。 */
  dx: number;
  dy: number;
  /** 松手/取消时刻的指针与修饰键——投放判定（岛/环绕/合并）用它，与 dx/dy
      的落帧口径独立。 */
  pointer: { clientX: number; clientY: number; altKey: boolean };
};

/** `reason` 是否走提交路径（松手与系统手势取消都提交已预览的位移）。 */
export function gestureCommits(reason: GestureEndReason): boolean {
  return reason === "pointerup" || reason === "pointercancel";
}

type CanvasGestureSpec = {
  kind: CanvasGestureKind;
  /** 会话起点（pointerdown 时刻的指针）。 */
  start: GesturePointer;
  /** 启动阈值（视觉 px）；0 = 按下即起会话（缩放）。 */
  threshold?: number;
  /** 起拖时是否挂起命中矩形采集（拖拽 true / 缩放 false，见 edit-session）。 */
  suspendHitRects?: boolean;
  /** 越过阈值（拖拽首帧 / 缩放起会话）时调用：置托起态、拖起置顶。 */
  onEngage?(pointer: GesturePointer): void;
  /** rAF 合帧后逐帧回调（每帧最多一次，取最新指针）。 */
  onFrame(frame: GestureFrame): void;
  /** 收尾（任何 reason 都会调用一次；未起会话时 `engaged === false`）。 */
  onEnd(end: GestureEnd): void;
};

type CanvasGesture = {
  readonly kind: CanvasGestureKind;
  /** 是否已越过启动阈值。 */
  readonly engaged: boolean;
  /** 指针移动（未过阈值时只做阈值判定）。 */
  move(pointer: GesturePointer): void;
  /** 结束会话（幂等）；`pointer` 供收尾时刻的投放判定用。 */
  end(reason?: GestureEndReason, pointer?: GesturePointer): void;
};

/**
 * 开始一次手势会话。
 *
 * 生命周期：`pointerdown`（创建）→ `move`（阈值 → engage → 逐帧 onFrame）→
 * `end`（提交或丢弃）。Esc / editMode 翻假 / 卸载由 {@link useCanvasGesture}
 * 统一接管，纯函数层只管单次会话本身。
 */
export function beginCanvasGesture(spec: CanvasGestureSpec): CanvasGesture {
  const threshold = spec.threshold ?? 0;
  let engaged = threshold <= 0;
  let ended = false;
  let raf = 0;
  let editSession: EditSession | null = null;
  let pointer: GesturePointer = { ...spec.start };
  /** 最后一次落帧的布局位移（收尾提交用，口径同旧实现的 session.dx/dy）。 */
  let painted = { dx: 0, dy: 0 };

  const frameAt = (): GestureFrame => ({
    clientX: pointer.clientX,
    clientY: pointer.clientY,
    altKey: pointer.altKey === true,
    dx: painted.dx,
    dy: painted.dy
  });

  /** Esc = 原位放回（capture 拦截，不让别处的 Esc 监听抢先）。 */
  const onKey = (e: KeyboardEvent) => {
    /* FE-2：IME 组合期 Esc 是「取消候选」——窗级捕获不得取消手势。 */
    if (e.isComposing) return;
    if (e.key !== "Escape" || !engaged) return;
    e.stopPropagation();
    e.preventDefault();
    end("escape");
  };

  const engage = () => {
    engaged = true;
    editSession = beginEditSession({ suspendHitRects: spec.suspendHitRects !== false });
    window.addEventListener("keydown", onKey, true);
    spec.onEngage?.(pointer);
  };

  const runFrame = () => {
    raf = 0;
    if (ended) return;
    /* 指针位移是视觉坐标（含 uiZoom），几何是布局单位——落帧时统一除回，
       同一帧内的 dx/dy 与随后收尾提交的数值同源。 */
    painted = {
      dx: toLayout(pointer.clientX - spec.start.clientX),
      dy: toLayout(pointer.clientY - spec.start.clientY)
    };
    spec.onFrame(frameAt());
  };

  const end = (reason: GestureEndReason = "pointerup", at?: GesturePointer) => {
    if (ended) return;
    ended = true;
    if (at) pointer = at;
    if (raf) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
    window.removeEventListener("keydown", onKey, true);
    if (editSession) {
      editSession.end();
      editSession = null;
    }
    spec.onEnd({
      reason,
      engaged,
      dx: painted.dx,
      dy: painted.dy,
      pointer: { clientX: pointer.clientX, clientY: pointer.clientY, altKey: pointer.altKey === true }
    });
  };

  const move = (next: GesturePointer) => {
    if (ended) return;
    /* 多指：非本会话的指针事件一律忽略（GroupCard 旧实现的 pointerId 校验）。 */
    if (spec.start.pointerId != null && next.pointerId != null && next.pointerId !== spec.start.pointerId) return;
    pointer = next;
    if (!engaged) {
      if (Math.hypot(next.clientX - spec.start.clientX, next.clientY - spec.start.clientY) < threshold) return;
      engage();
    }
    if (raf) return;
    raf = requestAnimationFrame(runFrame);
  };

  if (engaged) engage();
  return {
    kind: spec.kind,
    get engaged() {
      return engaged;
    },
    move,
    end
  };
}

/* ================================================================== *
 * React 侧：会话持有 + 全局终结（Esc 在会话内，editMode / 卸载在这里）
 * ------------------------------------------------------------------ */

type CanvasGestureHook = {
  /** 开始一次会话（已在途则先按丢弃收尾旧的，避免挂起闸泄漏）。 */
  begin(spec: CanvasGestureSpec): CanvasGesture;
  /** 在途会话（收尾后为 null）。 */
  current(): CanvasGesture | null;
  /** 程序化丢弃（Esc 之外：如切换视图前的主动取消）。 */
  cancel(reason?: GestureEndReason): void;
};

/**
 * 画布手势 hook：一个组件同一时刻至多一个手势会话（拖拽与缩放互斥——缩放
 * 手柄的 pointerdown 已 stopPropagation，卡片根的拖拽不会同时起）。
 *
 * 统一终结三条路径（旧实现在两张卡片里各写一遍 effect）：
 *  - `editMode` 翻假：把手在编辑态才挂载，capture 静默丢失 → 必须丢弃会话；
 *  - 组件卸载：切视图 / 删除 / 跨窗整包替换时 pointerup 永不到达；
 *  - 新会话起手：上一会话未收尾视为被中断（丢弃，不提交半截位移）。
 */
export function useCanvasGesture(editMode: boolean): CanvasGestureHook {
  const ref = useRef<CanvasGesture | null>(null);

  const begin = useCallback((spec: CanvasGestureSpec): CanvasGesture => {
    ref.current?.end("escape");
    let handle: CanvasGesture | null = null;
    handle = beginCanvasGesture({
      ...spec,
      onEnd: (end) => {
        if (ref.current === handle) ref.current = null;
        spec.onEnd(end);
      }
    });
    ref.current = handle;
    return handle;
  }, []);

  const current = useCallback(() => ref.current, []);
  const cancel = useCallback((reason: GestureEndReason = "escape") => {
    ref.current?.end(reason);
  }, []);

  /* editMode 翻假即终结（丢弃）：退出编辑视为放弃本次未确认的编辑。 */
  useEffect(() => {
    if (editMode) return;
    ref.current?.end("edit-mode");
  }, [editMode]);

  /* 卸载兜底：在途会话的挂起闸 / 逐帧回调不能带出组件生命周期。 */
  useEffect(() => {
    return () => {
      const session = ref.current;
      ref.current = null;
      session?.end("unmount");
    };
  }, []);

  return { begin, current, cancel };
}
