/**
 * 条带重排（纯几何 + 会话状态机 + 收尾编排）。
 *
 * 三个宿主共用同一套「让位位移 / 插入竖条 / 内容坐标原点」数学与同一张状态机：
 *  - **灵动岛磁贴**（dock/DockTiles）：>8 枚横滚 + 滚动补偿 + 幽灵芯片；
 *  - **编组卡标签条**（GroupCard）：条内重排 / 条外摘出；
 *  - **应用栏图标**（appdock/AppDockShell）：--drag-dx 跟手 + 时间窗吞点击。
 *
 * 此前每个宿主各写一遍「冻结矩形快照 → insertionIndexAt → reorderShifts →
 * insertionBarX → 清内联 → flipReorder」这条链，滚动/缩放的补偿口径还各不相
 * 同（GroupCard 曾反向 import `dock/DockTiles` 把整层磁贴组件拖进依赖图）。
 * 这里收成：
 *  - 几何纯函数（{@link reorderShifts} / {@link insertionBarX} / {@link contentOriginX}）；
 *  - {@link measureStrip}：冻结快照（视觉矩形 + 步长 + 内容原点 + 缩放）；
 *  - {@link createStripSession}：from/to/outside 状态机 + 让位位移 + 插入位；
 *  - {@link createStripClickSwallow}：松手吞点击（布尔口径 / 时间窗口径）；
 *  - {@link endStripSession}：FLIP 落位提交与取消收尾。
 *
 * 视觉层（幽灵芯片、--drag-shift、--drag-dx、React 态）仍留在各宿主，经
 * onMove / onChange 回调驱动——会话不碰 DOM 样式，单测可脱离组件跑。
 */
import { flipReorder, pickSpatialEase, prefersReducedMotion } from "../lib/anim";
import { contentOrigin, contentOriginX } from "../lib/layout-frame";
import { uiZoom } from "../lib/ui-zoom";

export type Rect = { left: number; width: number };

/* 内容原点（视觉 px）的单一实现在 layout-frame；此处转出，既有 import 路径不变。 */
export { contentOrigin, contentOriginX };

/** 指针到矩形的最短欧氏距离（矩形内为 0）。 */
export function distanceToRect(
  x: number,
  y: number,
  r: { left: number; top: number; right: number; bottom: number }
): number {
  const dx = Math.max(r.left - x, 0, x - r.right);
  const dy = Math.max(r.top - y, 0, y - r.bottom);
  return Math.hypot(dx, dy);
}

/**
 * 拖动中其余元素的让位位移。from 为被拖元素原下标，to 为目标下标
 * （按移出后的数组计，与 moveDockTile 同口径），stride = 被拖元素宽 + 间距：
 * 被跨过的元素整体平移一枚；outside（拟移除）时 from 之后的元素全部左移补位。
 *
 * @returns 原下标 → 位移 px 的映射（无位移的下标不含）。
 */
export function reorderShifts(
  count: number,
  from: number,
  to: number,
  stride: number,
  outside: boolean
): Map<number, number> {
  const out = new Map<number, number>();
  for (let j = 0; j < count; j++) {
    if (j === from) continue;
    if (outside) {
      if (j > from) out.set(j, -stride);
    } else if (from < to && j > from && j <= to) {
      out.set(j, -stride);
    } else if (to < from && j >= to && j < from) {
      out.set(j, stride);
    }
  }
  return out;
}

/**
 * 插入位竖条的中心 x（与 rects 同坐标系）：让位后落位空槽的中心。
 * to === from 空槽即原位；to > from 空槽紧贴被跨过的最后一枚右缘；to < from 空槽
 * 从被跨过的第一枚左缘起。
 */
export function insertionBarX(rects: readonly Rect[], from: number, to: number): number {
  const w = rects[from].width;
  if (to === from) return rects[from].left + w / 2;
  if (to > from) return rects[to].left + rects[to].width - w / 2;
  return rects[to].left + w / 2;
}

/* ================================================================== *
 * 冻结快照
 * ------------------------------------------------------------------ */

/**
 * 重排会话的冻结快照：起拖时测一次，会话中**不随滚动/重排补正**——唯一的
 * 例外是显式滚动补偿（{@link StripSession.scrollBy}，自动滚动 / 外部滚动）。
 *
 * rects 与指针同坐标系：默认视觉（gBCR），应用栏传布局矩形（offsetLeft，见
 * {@link measureStrip} 的 `measure`）——放大 transform 会污染 gBCR，逐帧量
 * 插入位会漂移。
 */
export type StripSnapshot = {
  /** 每一枚元素的矩形（与指针同坐标系，含被拖元素）。 */
  rects: Rect[];
  /** 去掉被拖元素后的矩形（insertionIndexAt 的输入）。 */
  others: Rect[];
  /** 被拖元素下标。 */
  from: number;
  /** 一枚元素宽 + 间距（**布局**单位，让位位移步长）。 */
  stride: number;
  /** 内容坐标原点（与 rects 同坐标系；滚动折算见 contentOriginX）。 */
  originX: number;
  /** rects 坐标系 → 布局单位的比例（视觉快照传 uiZoom，布局快照传 1）。 */
  zoom: number;
};

type StripMeasureInput = {
  /** 参与重排的元素（DOM 序 = 数据序）；缺项按 0 宽占位。 */
  elements: readonly (HTMLElement | null)[];
  /** 被拖元素下标（越界返回 null）。 */
  from: number;
  /** 滚动容器：提供 scrollLeft（内容原点折算）。 */
  container?: HTMLElement | null;
  /** 内容原点的基准元素（缺省 container）。滚动容器内的包裹层用它。 */
  origin?: HTMLElement | null;
  /** rects 坐标系 → 布局单位（缺省 `toLayout(1)`，即当前 uiZoom）。 */
  zoom?: number;
  /** 显式内容原点（与 rects 同坐标系）；省略时按 origin 元素 + 滚动折算。 */
  originX?: number;
  /** 相邻元素间距测不到时的兜底（视觉 px）。 */
  fallbackGap?: number;
  /** 自带步长（**布局**单位）：应用栏的磁贴宽 + 间距是配置值，直接用它更稳。 */
  stride?: number;
  /** 自定义矩形测量（应用栏用 offsetLeft/offsetWidth 的布局值）。 */
  measure?: (el: HTMLElement, index: number) => Rect;
};

const visualRect = (el: HTMLElement): Rect => {
  const r = el.getBoundingClientRect();
  return { left: r.left, width: r.width };
};

/**
 * 拍一份冻结快照。
 *
 * 间距取「第 2 枚与第 1 枚的左缘差 − 第 1 枚宽」（flex gap 的唯一可测来源），
 * 只有一枚时用 `fallbackGap`；步长折成布局单位（transform 是布局 px）。
 * 元素不足 2 枚 / `from` 越界（条带不可重排）时返回 null。
 */
export function measureStrip(input: StripMeasureInput): StripSnapshot | null {
  const measure = input.measure ?? visualRect;
  const rects = input.elements.map((el, i) => (el ? measure(el, i) : { left: 0, width: 0 }));
  const from = input.from;
  if (rects.length < 2 || from < 0 || from >= rects.length) return null;
  const gap = rects.length > 1 ? Math.max(0, rects[1].left - rects[0].left - rects[0].width) : (input.fallbackGap ?? 0);
  const zoom = input.zoom ?? uiZoom();
  const originEl = input.origin ?? input.container ?? null;
  const originX =
    input.originX ??
    (originEl ? contentOriginX(originEl.getBoundingClientRect().left, input.container?.scrollLeft ?? 0, zoom) : 0);
  return {
    rects,
    others: rects.filter((_, i) => i !== from),
    from,
    stride: input.stride ?? (rects[from].width + gap) / (zoom > 0 ? zoom : 1),
    originX,
    zoom
  };
}

/** 插入位索引：指针在某元素中线左侧 → 插它前面；右侧 → 插它后面。 */
export function insertionIndexAt(rects: readonly Rect[], x: number): number {
  let i = 0;
  for (const r of rects) {
    if (x < r.left + r.width / 2) break;
    i++;
  }
  return i;
}

/* ================================================================== *
 * 重排会话状态机
 * ------------------------------------------------------------------ */

type StripPointer = { x: number; y: number };

/** 会话的离散态（跟手位移是逐帧命令式 DOM，不进这里）。 */
export type StripState = {
  from: number;
  /** 目标下标（移出后的数组口径；拖出条带且 holdOutside 时等于 from）。 */
  to: number;
  /** 是否已拖出条带（拟移除 / 摘出 / 拖出移除区）。 */
  outside: boolean;
};

type StripSessionOptions = {
  snapshot: StripSnapshot;
  /** 起拖指针（跟手位移零点，与快照矩形同坐标系）。 */
  start: StripPointer;
  /**
   * 拖出判定（各宿主容差不同：岛 ≥48px / 标签条外 ±6px / 应用栏上下 120px）。
   * 判定为 true 时不再更新插入位。
   */
  outside(pointer: StripPointer, snapshot: StripSnapshot): boolean;
  /**
   * 拖出条带时其余元素是否**保持原位**：应用栏把「移除」交给幽灵提示，其余
   * 宿主（岛 / 标签条）让开头的元素补位收拢。
   */
  holdOutside?: boolean;
  /** 离散态变化（跨槽位 / 进出条带）：写插入条、幽灵半透明、React 态。 */
  onChange?(state: StripState): void;
  /** 每次指针移动的跟手回调（命令式写 transform / --drag-dx）。 */
  onMove?(pointer: StripPointer, state: StripState): void;
};

export type StripSession = {
  readonly snapshot: StripSnapshot;
  readonly start: StripPointer;
  /** 当前离散态（只读视图；写入走 {@link StripSession.move}）。 */
  readonly state: StripState;
  /**
   * 指针移动：跟手 → 重算槽位 → 变化时 `onChange`。
   * @returns 离散态是否变化（跨槽位 / 进出条带）。
   */
  move(pointer: StripPointer): boolean;
  /** 让位位移（**布局**单位，下标 → 位移 px）。 */
  shifts(): Map<number, number>;
  /** 插入竖条中心（布局单位，相对内容原点）；拖出条带时为 null。 */
  barX(): number | null;
  /** 滚动补偿：快照矩形与内容原点同步平移（`deltaLayoutPx` 为 scrollLeft 增量）。 */
  scrollBy(deltaLayoutPx: number): void;
};

/**
 * 创建重排会话：快照必须在**起拖时刻**拍好（元素矩形随后会被让位 transform
 * 改写，逐帧重量等于量到别人的让位）。
 */
export function createStripSession(options: StripSessionOptions): StripSession {
  const { snapshot, start } = options;
  const holdOutside = options.holdOutside === true;
  const state: StripState = { from: snapshot.from, to: snapshot.from, outside: false };

  const emit = () => options.onChange?.({ ...state });

  const move = (pointer: StripPointer): boolean => {
    /* 跟手先画：跨槽位的让位与竖条随后一次性更新（离散量不逐帧过 React）。 */
    options.onMove?.(pointer, state);
    const outside = options.outside(pointer, snapshot);
    const to = outside ? (holdOutside ? snapshot.from : state.to) : insertionIndexAt(snapshot.others, pointer.x);
    if (to === state.to && outside === state.outside) return false;
    state.to = to;
    state.outside = outside;
    emit();
    return true;
  };

  return {
    snapshot,
    start,
    state,
    move,
    shifts() {
      /* holdOutside：拖出条带时全员原位（等价于 to === from 的空让位）。 */
      return reorderShifts(
        snapshot.rects.length,
        state.from,
        state.to,
        snapshot.stride,
        holdOutside ? false : state.outside
      );
    },
    barX() {
      if (state.outside) return null;
      const center = insertionBarX(snapshot.rects, state.from, state.to);
      return (center - snapshot.originX) / (snapshot.zoom > 0 ? snapshot.zoom : 1);
    },
    scrollBy(deltaLayoutPx: number) {
      /* scrollLeft 是布局 px，快照矩形与内容原点是视觉 px：平移量 × zoom。
         矩形对象与 others 共享引用，就地平移即可（会话内不再重新测量）。 */
      const delta = deltaLayoutPx * snapshot.zoom;
      for (const r of snapshot.rects) r.left -= delta;
      snapshot.originX -= delta;
    }
  };
}

/** 跟手位移（布局单位）：视觉位移 ÷ zoom（幽灵 / 本体的 translate 用）。 */
export function stripFollowOffset(session: StripSession, pointer: StripPointer): { dx: number; dy: number } {
  const z = session.snapshot.zoom > 0 ? session.snapshot.zoom : 1;
  return { dx: (pointer.x - session.start.x) / z, dy: (pointer.y - session.start.y) / z };
}

/* ================================================================== *
 * 吞点击（松手后紧跟的合成 click）
 * ------------------------------------------------------------------ */

type StripClickSwallow = {
  /** 吞掉紧随的那一次 click（布尔口径：岛磁贴 / 编组标签）。 */
  mark(): void;
  /** 从现在起 `windowMs` 内的 click 都吞掉（时间窗口径：应用栏图标）。 */
  markFor(now: number, windowMs: number): void;
  /** 消费一次：返回 true 表示这次 click 应被吞掉。 */
  consume(now?: number): boolean;
  /** 新手势开始 / 会话复位时清空两种标记。 */
  reset(): void;
};

/**
 * 松手吞点击的唯一实现。
 *
 * 两种口径并存是**有意的**：岛磁贴与编组标签的 click 一定紧跟同一手势
 * （pointerdown 时复位布尔即可）；应用栏则可能「松手落在别处 → 浏览器根本
 * 不派发 click」，布尔闩会一直开着把下一次真心点击吞掉，只能按时间窗过期。
 */
export function createStripClickSwallow(): StripClickSwallow {
  let pending = false;
  let until = 0;
  return {
    mark() {
      pending = true;
    },
    markFor(now: number, windowMs: number) {
      until = now + windowMs;
    },
    consume(now = performance.now()) {
      if (pending) {
        pending = false;
        return true;
      }
      if (now < until) {
        until = 0;
        return true;
      }
      return false;
    },
    reset() {
      pending = false;
      until = 0;
    }
  };
}

/* ================================================================== *
 * 收尾（FLIP 落位提交 / 取消）
 * ------------------------------------------------------------------ */

type StripEndOptions = {
  /** 是否提交（Esc / pointercancel / 卸载传 false）。 */
  commit: boolean;
  /** FLIP 参与容器与元素选择器；缺省直接施加（测试 / 无容器环境）。 */
  container?: HTMLElement | null;
  selector?: string;
  /** 清命令式内联样式（让位 transform / 幽灵 / 跟手位移）。 */
  cleanup(): void;
  /** 提交动作（moveDockTile / reorderGroupMembers / moveItem / removeDockTile）。 */
  apply?(): void;
};

/**
 * 会话收尾：`commit` 时以「提交前位置」为 First、提交后为 Last 播 FLIP；
 * 取消时只清内联残留。清场在 mutate 内部执行——顺序必须是「先清让位再改
 * 数据」，否则 FLIP 的 First 会量到让位后的位置（落位会跳）。
 */
export function endStripSession(options: StripEndOptions): void {
  const { commit, cleanup, apply } = options;
  const mutate = () => {
    cleanup();
    if (commit) apply?.();
  };
  if (options.commit && options.container && options.selector) {
    flipReorder(options.container, options.selector, mutate);
    return;
  }
  mutate();
}

/**
 * 落位前把被拖元素钉在幽灵跟手位（FLIP 的 First）：松手瞬间本体先跳到
 * 指针处，再由 FLIP 回弹到目标槽——视觉上与幽灵连续（岛 / 标签条同款）。
 *
 * @param scale 幽灵的额外缩放（岛 1.04；标签条无缩放传 1）。
 */
export function pinStripSource(
  source: HTMLElement | null,
  session: StripSession,
  pointer: StripPointer,
  scale = 1
): void {
  if (!source) return;
  const { dx, dy } = stripFollowOffset(session, pointer);
  source.style.transition = "none";
  source.style.transform = `translate3d(${dx}px, ${dy}px, 0)${scale === 1 ? "" : ` scale(${scale})`}`;
  /* 强制一次回流：起始 transform 必须在过渡挂上之前落进渲染树。 */
  void source.offsetWidth;
}

/** 让位过渡（新建会话时给其余元素挂一次，收尾统一清）：reduce-motion 直接 none。 */
export function applyStripTransitions(
  elements: readonly (HTMLElement | null)[],
  session: StripSession,
  skip?: HTMLElement | null
): void {
  const reduce = prefersReducedMotion();
  const { ease, durMs } = pickSpatialEase(session.snapshot.stride * (session.snapshot.zoom || 1));
  for (const el of elements) {
    if (!el || el === skip) continue;
    el.style.transition = reduce ? "none" : `transform ${durMs}ms ${ease}`;
  }
}
