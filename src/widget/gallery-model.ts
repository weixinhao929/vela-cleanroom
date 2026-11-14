/**
 * 图库 model（§2.3）：桌面「添加小组件」图库、设置页图库页与视图内的
 * `WidgetPicker` 弹层共用的**纯数据/纯判定**——搜索匹配、分类分节、数据作用域
 * 标注与添加去抖阈值。
 *
 * 此前三处各写一份：`WidgetGallery` 只按原文匹配（切到英文界面搜「天气」搜不到），
 * `WidgetPicker` 额外匹配译名但不过滤 `dockOnly/hidden`，分类顺序又各写一份。
 * 这里收成一份：搜索一律按「原文 + 当前语言」双语匹配，不可添加类型统一剔除。
 */
import type { WidgetCategory, WidgetMeta } from "./registry";

/** 图库分节顺序（「全部」视图）。 */
const GALLERY_CATEGORY_ORDER: readonly WidgetCategory[] = ["focus", "tools", "system", "online"];

/** 数据作用域：内容按实例分键（复制 = 独立副本，多块互不相通）。 */
const PER_INSTANCE_TYPES = new Set(["notes", "bookmarks", "calendar", "sketch", "gallery"]);
/** 数据作用域：全局共享（多块实例实时同步同一份数据）。 */
const GLOBAL_TYPES = new Set(["todo", "deadlines", "habits", "pomodoro"]);

/**
 * 数据作用域标注（收进卡片 tooltip）：per-instance 类型多块互不相通、复制是
 * 独立副本；todo/deadlines/habits/pomodoro 多块实时同步。此前两组语义没有任何
 * 提示，「复制便签得到空壳」「两块待办永远同步」都被当成 bug。
 */
export function galleryScopeOf(
  type: string,
  tr: (s: string) => string
): { label: string; scope: "own" | "shared" } | null {
  if (PER_INSTANCE_TYPES.has(type)) return { label: tr("数据独立"), scope: "own" };
  if (GLOBAL_TYPES.has(type)) return { label: tr("数据同步"), scope: "shared" };
  return null;
}

type GalleryFilterOptions = {
  /** 选中分类；"all" = 不过滤。 */
  category?: "all" | WidgetCategory;
  /** 剔除 `dockOnly`（只能进灵动岛）与 `hidden`（内部类型）：raw 注册表用。 */
  hideUnavailable?: boolean;
};

/**
 * 搜索 + 分类过滤。搜索对所有条目做「原文 + 当前语言」双语匹配——中文界面
 * 搜英文名、英文界面搜中文名都命中（`tr` 引用随语言切换而变，调用方把它放进
 * memo 依赖即可）。
 */
export function filterGalleryItems(
  items: readonly WidgetMeta[],
  query: string,
  tr: (s: string) => string,
  opts: GalleryFilterOptions = {}
): WidgetMeta[] {
  const { category = "all", hideUnavailable = false } = opts;
  const q = query.trim().toLowerCase();
  return items
    .filter((w) => !hideUnavailable || (!w.dockOnly && !w.hidden))
    .filter((w) => category === "all" || w.category === category)
    .filter(
      (w) =>
        !q ||
        w.name.toLowerCase().includes(q) ||
        w.desc.toLowerCase().includes(q) ||
        tr(w.name).toLowerCase().includes(q) ||
        tr(w.desc).toLowerCase().includes(q)
    );
}

export type GalleryGroup = { category: WidgetCategory; items: WidgetMeta[] };

/** 按固定分类顺序分节（空节剔除）；选了具体分类则只返回该节（平铺）。 */
export function groupGalleryItems(items: readonly WidgetMeta[], category: "all" | WidgetCategory): GalleryGroup[] {
  const order: readonly WidgetCategory[] = category === "all" ? GALLERY_CATEGORY_ORDER : [category];
  return order
    .map((c) => ({ category: c, items: items.filter((w) => w.category === c) }))
    .filter((g) => g.items.length > 0);
}

/**
 * U-10：同一卡片两次激活的最小间隔——单击即添加的即时反馈保留，但 300ms 内的
 * 第二次激活（双击 = click×2，或回车连按）忽略，防止误双击产出两个实例。
 * 300ms 覆盖典型双击间隔（系统双击时限 500ms 的主体区间），又不至于吃掉用户
 * 刻意连续添加不同卡片的操作（按类型分键，互不影响）。
 */
const ADD_DEBOUNCE_MS = 300;

/** 该类型的上一次添加是否已过去足够久（可以再次添加）。 */
export function canAddAgain(lastAddedAt: number | undefined, now: number): boolean {
  return now - (lastAddedAt ?? 0) >= ADD_DEBOUNCE_MS;
}
