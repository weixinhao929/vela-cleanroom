/**
 * 投放命中表（纯模块：无 React / 无 store / 无 DOM）。
 *
 * 画布卡片松手时「落点归谁」此前是三处彼此独立的实现：
 *  1. 灵动岛（DockDropZone 缓存 `.dock` 矩形外扩 DROP_HIT_MARGIN）；
 *  2. 环绕球（WidgetCard 读 `[data-shelf-ball]` 的 gBCR 外扩 18）；
 *  3. 合并编组（WidgetCard 的 mergeTargetFor：指针点 + 预览矩形中心）。
 * 外扩/包含判断各写一遍（负 pad 会不会翻成负宽、边界算不算命中，只能读实现
 * 才知道），优先级则藏在 onEnd 的 if 级联里——改一行顺序就是改交互，且没有
 * 任何一处能一眼看出「岛 > 球 > 合并 > 画布」。
 *
 * 本模块只提供两件东西，不持有状态：
 *  - 几何 helper：{@link expandHitRect} / {@link pointInExpandedRect}（同一份外扩
 *    与包含口径，DockDropZone 与 WidgetCard 共用），以及矩形原语
 *    {@link rectFromPoints} / {@link rectsIntersect}（画布框选的 AABB 判定，
 *    WidgetCanvas 不再手写四个比较）；
 *  - 唯一优先级表：{@link DROP_PRIORITY} + {@link resolveDropHit}。
 *
 * 坐标空间由**调用方**折好再进来——本模块只要求「矩形与点同空间」：
 *  - 环绕球命中在 WidgetCard 里先 `toLayout` / `toLayoutRect` 折回**布局**坐标，
 *    容差因此按布局 px 计（与画布几何、实例尺寸同口径：缩放 ≠100% 时屏幕上的
 *    容差跟着等比放大）；
 *  - 灵动岛命中在 DockDropZone 里两侧都是**视觉** px（gBCR 与 clientX/Y 同源），
 *    不折——命中结果直接驱动预览绘制，那里自己再 ÷zoom 转布局。
 * 两种空间都成立，差别只在「外扩容差的物理大小是否随缩放变化」，各自在调用点
 * 注释与测试里显式锁定。
 */
import type { LayoutRect, Point } from "../lib/layout-frame";
import { pointInRect } from "./shelf/shelf-logic";

/* 矩形类型：命中 / 框选的几何都在两种坐标空间里各用一次，调用方不必再各写
   一份 `{left, top, width, height}` 的字面量形状。定义仍只有一处（layout-frame），
   这里只是把它们摆到同一个门面上。 */
export type { LayoutRect };

/** 命中落点种类：三块投放目标 + 画布兜底。 */
type DropKind = "island" | "shelf" | "merge" | "canvas";

/**
 * 各路命中的布尔结果。**缺省 = 未命中**（`undefined` / `false` 等价），
 * 允许调用方按优先级懒算（见 WidgetCard.onEnd：岛命中时球/合并根本不算）。
 */
export type DropHits = {
  /** 灵动岛命中（DockDropZone 同步回写的 dockDrag.overIsland）。 */
  island?: boolean;
  /** 环绕球命中（球的矩形外扩容差）。 */
  shelf?: boolean;
  /** 合并编组命中（findMergeTargetAt 的候选）。 */
  merge?: boolean;
};

/**
 * 命中优先级（从高到低）：**岛 → 环绕球 → 合并编组**。画布是兜底，不在表里。
 * 顺序即交互语义：同时压中多个目标时，只执行最高优先级的那一个分支。
 */
export const DROP_PRIORITY = ["island", "shelf", "merge"] as const satisfies readonly DropKind[];

/** 表内全灭时的落点：画布（提交拖拽位移 = 普通移动）。 */
export const DROP_FALLBACK: DropKind = "canvas";

/**
 * 唯一命中解析：按 {@link DROP_PRIORITY} 取第一个命中的目标，全灭 → 画布。
 *
 * 显式比 `=== true`：`hits` 常常只算到一半（`{}` / 只有 island），缺键、`false`
 * 与非布尔值一律按未命中处理，不靠真值性兜。
 */
export function resolveDropHit(hits: DropHits): DropKind {
  for (const kind of DROP_PRIORITY) if (hits[kind] === true) return kind;
  return DROP_FALLBACK;
}

/** 有限值守卫：非有限坐标按 0——宁可退化成空矩形，也不把 NaN 传进命中判定。 */
function finite(v: number): number {
  return Number.isFinite(v) ? v : 0;
}

/**
 * 由两个**对角点**生成规范化矩形（左上取 min、宽高取差值的绝对值）。
 *
 * 画布框选（marquee）的 AABB 就是它：起点 + 松手点。往哪个方向拖、两点谁先
 * 谁后都不影响结果——规范化此前在 WidgetCanvas 的 onUp 里手写一遍 min/max，
 * 换个方向拖就要重新验一遍符号。
 *
 * 非有限坐标按 0 处理（同 {@link expandHitRect} 的 pad 口径）：坐标来源是
 * 指针事件，出现 NaN 时退化成空矩形比把 NaN 传进四个比较里更好查。
 */
export function rectFromPoints(a: Point, b: Point): LayoutRect {
  const ax = finite(a.x);
  const ay = finite(a.y);
  const bx = finite(b.x);
  const by = finite(b.y);
  return { x: Math.min(ax, bx), y: Math.min(ay, by), w: Math.abs(bx - ax), h: Math.abs(by - ay) };
}

/**
 * 两矩形是否相交（**严格内部重叠**：只有正面积的重叠才算，贴边不算）。
 *
 * 框选经过卡片边缘（框线与卡片边恰好重合、重叠面积为 0）时不该选中它——所以
 * 这里一律用 `>` / `<` 而不是 `>=` / `<=`，与「点命中」的边界算命中口径相反，
 * 两处不要互相套用。此前这条判定在 WidgetCanvas 的实例 filter 与编组 filter
 * 里各写一遍（四个比较），改一处就会让两者的框选手感分叉。
 *
 * 假定两边都是规范化矩形（宽高非负，见 {@link rectFromPoints} / {@link expandHitRect}）
 * ——负宽会让这四个比较静默反转。
 */
export function rectsIntersect(a: LayoutRect, b: LayoutRect): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

/**
 * 矩形外扩（**负 pad = 收缩**）。命中框的唯一来源：外扩量与矩形一一对应，
 * 调用方不必再各自算 `left - pad` / `width + pad * 2` 那一套。
 *
 *  - `pad` 非有限值按 0（不制造 NaN 命中框，否则整块投放区静默失效）；
 *  - 收缩时宽高钳在 0：不会翻成负宽——`x <= x + w` 这类比较在负宽下会静默
 *    反转成「全都命中」或「全都不命中」，是比崩溃更难查的错。
 */
export function expandHitRect(rect: LayoutRect, pad: number): LayoutRect {
  const p = Number.isFinite(pad) ? pad : 0;
  return {
    x: rect.x - p,
    y: rect.y - p,
    w: Math.max(0, rect.w + p * 2),
    h: Math.max(0, rect.h + p * 2)
  };
}

/**
 * 点是否落在外扩 `pad` 后的矩形内（**边界算命中**，与 shelf-logic.pointInRect
 * 同一套包含口径——`expandHitRect` + 该原语，不再各写一份比较）。
 *
 * 矩形与点必须同坐标空间：视觉坐标两侧都折回布局（`toLayout` + `toLayoutRect`），
 * 或者两侧都用 gBCR / client 视觉值——混用会在缩放 ≠100% 时整体偏移。
 */
export function pointInExpandedRect(point: Point, rect: LayoutRect, pad: number): boolean {
  return pointInRect(point.x, point.y, expandHitRect(rect, pad));
}
