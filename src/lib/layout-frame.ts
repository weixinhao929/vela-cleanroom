/**
 * 布局坐标系（**视觉 px ↔ 布局 px** 的唯一换算门面）。
 *
 * 坐标模型（详见 ui-zoom.ts）：html 级 zoom 下
 *  - `clientX/Y`、`getBoundingClientRect()` 是**视觉** px（已含缩放）；
 *  - `position:fixed` 的 left/top、画布几何（instances / groups）、`offsetWidth`、
 *    `scrollLeft` 是**布局** px。
 * 因此「视觉 → 布局」必须除回缩放，「布局 → 视觉」乘回去。这条换算此前在
 * WidgetCard / GroupCard / WidgetCanvas / DockTiles / AppDockShell / ShelfShell
 * 里各写一遍 `x / uiZoom()`，视口配方更有四套（innerWidth / 根节点 offset /
 * visualViewport / 任务栏扣减）——任一处漏改就是「缩放 ≠100% 时贴边偏出屏」
 * 这类可见分叉。
 *
 * 本模块只做换算与视口快照，不持有状态：
 *  - {@link toLayout} / {@link toLayoutRect}：视觉 → 布局；
 *  - {@link viewport}：布局视口 + 真实渲染比例（**显式**视口来源）；
 *  - {@link contentOrigin}：滚动容器的内容坐标原点；
 *  - {@link clampToViewport} / {@link originLimit}：布局坐标的视口钳制口径。
 */
import { uiZoom } from "./ui-zoom";

/** 布局坐标点（fixed left/top 同空间）。 */
export type Point = { x: number; y: number };

/** 布局矩形（画布几何 / fixed 几何同空间）。 */
export type LayoutRect = { x: number; y: number; w: number; h: number };

/** `getBoundingClientRect()` 形状的视觉矩形（只取用到的四个字段）。 */
type VisualRectLike = { left: number; top: number; width: number; height: number };

/**
 * 视觉 px → 布局 px（除以当前缩放系数 `uiZoom()`）。
 *
 * 标量重载给「高度 / 间距」这类单值用（如任务栏高度折布局）；
 * 点重载给指针坐标用。读不到缩放（测试环境 / 未应用主题）时按 1 处理。
 */
export function toLayout(value: number): number;
export function toLayout(point: Point): Point;
export function toLayout(value: number | Point): number | Point {
  const z = uiZoom();
  if (typeof value === "number") return value / z;
  return { x: value.x / z, y: value.y / z };
}

/** 视觉矩形（gBCR）→ 布局矩形。 */
export function toLayoutRect(rect: VisualRectLike): LayoutRect {
  const z = uiZoom();
  return { x: rect.left / z, y: rect.top / z, w: rect.width / z, h: rect.height / z };
}

/**
 * 元素锚点快照：`gBCR` → 布局矩形，元素缺失时返回零矩形。
 *
 * R2-5（2026-11-07 架构审查 #5）：这段「取 gBCR → 除 uiZoom → 拼 {x,y,w,h}，
 * 空元素给零矩形」此前在 `DatePicker` / `WidgetSelect` / `settings/shared`
 * 三处逐字相同，每处都带一段「否则缩放 ≠100% 弹层漂移」的注释——说明这是
 * 反复出事的接缝。弹层锚点不再各自懂 uiZoom。
 *
 * 返回的四个字段与 `PopoverAnchor` 同形，可直接喂 `placePopover`。
 */
export function anchorOf(el: Element | null | undefined): LayoutRect {
  if (!el) return { x: 0, y: 0, w: 0, h: 0 };
  return toLayoutRect(el.getBoundingClientRect());
}

/**
 * 视口来源（**必须显式声明**，默认不猜）：
 *  - `"inner"`：`window.innerWidth/innerHeight ÷ zoom`（布局视口）；
 *  - `"visual"`：`window.visualViewport`（视觉视口）÷ zoom —— 个别 WebView2
 *    版本下 `innerWidth` 与真实渲染箱不一致时用它；
 *  - `"root"`：**根节点 `offsetWidth/offsetHeight`**（`position:fixed; inset:0`
 *    的根节点 offset 按定义就是布局视口）＋ `visualViewport ÷ 布局宽` 得真实
 *    渲染比例。ShelfShell 有意不信 `innerWidth`，用它。
 */
type ViewportSource = "inner" | "visual" | "root";

/** 视口快照：布局宽高 + 「视觉 ÷ 布局」的真实渲染比例。 */
export type Viewport = { w: number; h: number; scale: number };

type ViewportOptions = {
  /** 视口来源，缺省 `"inner"`。 */
  source?: ViewportSource;
  /** `source: "root"` 的根节点（`position: fixed; inset: 0`）。 */
  root?: HTMLElement | null;
  /** 缩放系数，缺省 `uiZoom()`（注入用，单测可直接给值）。 */
  zoom?: number;
  /** 底部让位（**视觉** px，任务栏高度 / 底边工具条）：按渲染比例折成布局 px 后扣掉。 */
  insetBottom?: number;
};

/**
 * 视觉视口（**视觉** px：优先 `visualViewport`，缺失时退回 `innerWidth/innerHeight`）。
 *
 * 给「拿视觉坐标直接与视口比较」的调用方用（环绕球的贴边吸附、点命中探测），
 * 与 {@link viewport} 的布局口径是同一模型的两端。
 */
export function visualSize(): { w: number; h: number } {
  const vv = typeof window !== "undefined" ? window.visualViewport : null;
  return {
    w: vv && vv.width > 0 ? vv.width : window.innerWidth,
    h: vv && vv.height > 0 ? vv.height : window.innerHeight
  };
}

/**
 * 视口快照（布局单位 + 渲染比例）。
 *
 * `scale` 是**实测**视觉 ÷ 布局：`source: "inner"/"visual"` 时就等于注入的
 * zoom（名义值）；`source: "root"` 时来自 `visualViewport ÷ offsetWidth`。
 * 需要「视觉坐标 ↔ 布局坐标」的地方优先用 `scale`（ShelfShell 的球拖拽），
 * 其余用 `toLayout`。
 */
export function viewport(options: ViewportOptions = {}): Viewport {
  const z = options.zoom ?? uiZoom();
  const source = options.source ?? "inner";
  let w: number;
  let h: number;
  let scale = z;
  if (source === "root") {
    const visual = visualSize();
    const root = options.root;
    /* 根节点尚未挂载（首帧）时退回布局视口——与旧 readViewport 的兜底同口径。 */
    w = root && root.offsetWidth > 0 ? root.offsetWidth : window.innerWidth / z;
    h = root && root.offsetHeight > 0 ? root.offsetHeight : window.innerHeight / z;
    scale = w > 0 ? visual.w / w : z;
  } else if (source === "visual") {
    const visual = visualSize();
    w = visual.w / z;
    h = visual.h / z;
  } else {
    w = window.innerWidth / z;
    h = window.innerHeight / z;
  }
  const inset = options.insetBottom;
  if (inset) h = Math.max(0, h - inset / (scale > 0 ? scale : z));
  return { w, h, scale };
}

/**
 * 布局坐标的点位移上界（视口减 `margin` 抓边留白，非负）。
 *
 * 拖拽期间的「至少留 40px 可抓」口径（卡片 / 编组 / 编辑工具条共用）。
 */
export function originLimit(margin = 40, vp: Viewport = viewport()): Point {
  return { x: Math.max(0, vp.w - margin), y: Math.max(0, vp.h - margin) };
}

/**
 * 把布局坐标钳进视口（左上 0、右下 `vp - size`），结果**取整**——
 * 落盘坐标与内联 left/top 都是整数口径（编辑工具条 / 应用栏把手共用）。
 */
export function clampToViewport(pos: Point, size: { w: number; h: number }, vp: Viewport = viewport()): Point {
  return {
    x: Math.round(Math.min(Math.max(0, pos.x), Math.max(0, vp.w - size.w))),
    y: Math.round(Math.min(Math.max(0, pos.y), Math.max(0, vp.h - size.h)))
  };
}

/**
 * 滚动容器的**内容坐标原点**（视觉 px）：`(视觉 - origin) / zoom` 即容器内
 * 布局偏移。
 *
 * `gBCR.left` 是视觉 px，`scrollLeft` 是布局 px——两者直接相减（视觉减布局）
 * 在「横向溢出 + 缩放 ≠100%」时把原点算偏 `scrollLeft × (1 - 1/zoom)`，插入
 * 竖条会落到真实空槽之外。这里统一折到视觉空间。
 */
export function contentOriginX(containerLeft: number, scrollLeft: number, zoom: number): number {
  return containerLeft - scrollLeft * zoom;
}

/** {@link contentOriginX} 的 DOM 便利版：读容器 gBCR 与 scrollLeft 现算。 */
export function contentOrigin(container: HTMLElement | null): number {
  if (!container) return 0;
  return contentOriginX(container.getBoundingClientRect().left, container.scrollLeft, uiZoom());
}
