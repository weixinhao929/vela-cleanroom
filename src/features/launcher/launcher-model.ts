/**
 * 启动台（Launcher）展示模型 —— 纯数据，无副作用。
 *
 * 只负责「应用清单 → 面板分区 / 键盘索引 / 透明度」这些可单测的决策；
 * 取图标、IPC、动画留在视图层。搜索与排序直接复用 Spotlight 内核
 * （`lib/spotlight`）——命令面板与启动台对「常用应用」的口径必须一致。
 */
import { pinyinInitials } from "../../lib/pinyin";
import { searchApps, type AppInfo, type LaunchStats } from "../../lib/spotlight";
import { LAUNCHER_KEY as LAUNCHER_STORAGE_KEY } from "../../lib/storage-keys";
import { enterSelection } from "./launcher-search-session";
export { LAUNCHER_STORAGE_KEY };

/** 本地偏好（目前只有面板不透明度）：面板是独立窗，不必进 settings 镜像。 */

export const LAUNCHER_ALPHA_MIN = 45;
export const LAUNCHER_ALPHA_MAX = 100;
export const LAUNCHER_ALPHA_DEFAULT = 82;

type LauncherSettings = { alpha: number };

/** 不透明度钳制：非法值回默认，越界收到 [45, 100] 整数。 */
export function clampLauncherAlpha(v: unknown): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return LAUNCHER_ALPHA_DEFAULT;
  return Math.min(LAUNCHER_ALPHA_MAX, Math.max(LAUNCHER_ALPHA_MIN, Math.round(v)));
}

export function loadLauncherSettings(): LauncherSettings {
  try {
    const raw = localStorage.getItem(LAUNCHER_STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (parsed && typeof parsed === "object") {
      return { alpha: clampLauncherAlpha((parsed as LauncherSettings).alpha) };
    }
  } catch {
    /* 损坏配置回退默认（不阻断启动台打开） */
  }
  return { alpha: LAUNCHER_ALPHA_DEFAULT };
}

export function saveLauncherSettings(s: LauncherSettings): void {
  try {
    localStorage.setItem(LAUNCHER_STORAGE_KEY, JSON.stringify({ alpha: clampLauncherAlpha(s.alpha) }));
  } catch {
    /* ignore */
  }
}

/** 面板背景的 CSS 变量值（0.45–1）。 */
export function launcherAlphaVar(alpha: number): string {
  return (clampLauncherAlpha(alpha) / 100).toFixed(2);
}

/** 邻近放大的峰值（1 + 0.24 ≈ 1.24×）。 */
export const LAUNCHER_MAG_AMP = 0.24;

/** 放大半径 = 磁贴宽 × 这个系数。1.6 与 Dock 的 `spread` 同源：
 *  左右邻格能拿到 ~0.26 的系数（看得出联动），隔一格归零。 */
export const LAUNCHER_MAG_SPREAD = 1.6;

/**
 * 磁贴的邻近放大系数（0..1）：指针正对磁贴中心时为 1，离开
 * `tileWidth × spread` 后归 0。
 *
 * 曲线与 Dock 的 `magnifyFactor` 同一条 smoothstep（两端导数为 0），
 * 指针移动时没有折点。只是横轴用「磁贴中心距」而不是图标中心距——
 * 启动台是网格，一行里的磁贴等宽，一个水平距离就够描述。
 */
export function tileMagnify(dx: number, tileWidth: number, spread = LAUNCHER_MAG_SPREAD): number {
  if (!Number.isFinite(dx) || !Number.isFinite(tileWidth) || tileWidth <= 0) return 0;
  const k = Math.max(0, Math.min(1, 1 - Math.abs(dx) / (tileWidth * spread)));
  return k * k * (3 - 2 * k);
}

/** 字母分组键：中文按拼音首字母；前导符号/空格跳过；完全取不到字母（纯数字等）归 `#`。 */
export function groupKeyOf(name: string): string {
  const initials = pinyinInitials(name);
  const first = initials.charAt(0).toUpperCase();
  return first >= "A" && first <= "Z" ? first : "#";
}

export type LauncherSection = {
  key: string;
  /** 分区标题：字母键（A–Z / #）或固定的语义键，由视图翻译。 */
  label: string;
  kind: "frequent" | "letter" | "search";
  apps: AppInfo[];
};

/**
 * 构造展示分区。
 *
 * - 有查询：单一「搜索结果」区（Spotlight 的评分 + 频率排序原样透传）；
 * - 无查询：「常用」区（有启动记录的前 N 个，按次数/最近使用排序）+
 *   A–Z 字母区（组内按名称，与频率无关——字母索引必须位置可预测）。
 *
 * 「常用」为空（新安装 / 从未启动过）时整区省略，不留一个空标题。
 */
export function buildLauncherSections(
  apps: AppInfo[],
  query: string,
  stats: LaunchStats,
  pinned: string[],
  frequentLimit = 12
): LauncherSection[] {
  const q = query.trim();
  if (q) {
    const hits = searchApps(apps, q, stats, pinned);
    return hits.length ? [{ key: "search", label: "搜索结果", kind: "search", apps: hits }] : [];
  }
  const frequent = searchApps(apps, "", stats, pinned)
    .filter((a) => (stats[a.path]?.count ?? 0) > 0)
    .slice(0, frequentLimit);
  const groups = new Map<string, AppInfo[]>();
  for (const app of apps) {
    const key = groupKeyOf(app.name);
    const list = groups.get(key);
    if (list) list.push(app);
    else groups.set(key, [app]);
  }
  const letters: LauncherSection[] = [...groups.entries()]
    .sort(([a], [b]) => (a === "#" ? 1 : b === "#" ? -1 : a.localeCompare(b)))
    .map(([key, list]) => ({
      key,
      label: key,
      kind: "letter" as const,
      apps: [...list].sort((x, y) => x.name.localeCompare(y.name, "zh-CN"))
    }));
  return frequent.length ? [{ key: "frequent", label: "常用", kind: "frequent", apps: frequent }, ...letters] : letters;
}

/** 分区 → 扁平顺序（键盘索引与分区渲染共用同一顺序）。 */
export function flattenSections(sections: LauncherSection[]): AppInfo[] {
  return sections.flatMap((s) => s.apps);
}

export type LauncherTab = "all" | "frequent";

/**
 * 面板分区（**唯一口径**）：渲染与 Enter 都必须走这里。
 *
 * 「有查询」时是单一搜索结果区；「常用」分区只在空查询时作为子集展示。
 * FF-02：此前渲染用 `useDeferredValue(query)` 派生、Enter 直接读渲染结果，
 * 两条路径一旦不同源就会「打字后立刻回车启动上一个列表的第一项」。
 */
export function launcherSections(
  apps: AppInfo[],
  query: string,
  stats: LaunchStats,
  pinned: string[],
  tab: LauncherTab = "all"
): LauncherSection[] {
  const base = buildLauncherSections(apps, query, stats, pinned);
  if (tab === "frequent" && !query.trim()) return base.filter((s) => s.kind === "frequent");
  return base;
}

type EnterTargetArgs = {
  apps: AppInfo[];
  /** 此刻输入框里的值（同步）。 */
  query: string;
  /** 渲染结果集所对应的查询（`useDeferredValue` 可能落后一拍）。 */
  deferredQuery: string;
  /** 已渲染的扁平结果集。 */
  renderedFlat: AppInfo[];
  focusIndex: number;
  stats: LaunchStats;
  pinned: string[];
  tab?: LauncherTab;
};

/**
 * Enter 的启动目标（FF-02 纯函数）——**签名保持不变，规则唯一实现在
 * `launcher-search-session.enterSelection`**（与命令面板的
 * `lib/enter-results` 同源，L1 合并）。
 *
 * 结果集与查询必须同源：`query !== deferredQuery` 时**现算**一份扁平结果，
 * 而不是复用可能还是上一轮的 `renderedFlat`（那种情况下面板里看到的列表与
 * 按回车启动的应用毫无关系，而面板会立刻收起，用户很难察觉）。
 *
 * 没有高亮项（`focusIndex < 0`，刚打完字就是这个状态）时取现算结果的第一项。
 *
 * F8-06：`focusIndex` 是相对**已渲染列表**的下标。现算列表时两个列表的项与
 * 顺序都可能不同，拿旧下标索引新列表会启动一个与高亮毫无关系的应用（
 * deferred 落后的一两帧内连按 ↓ / Enter 可达）。此时按下标不可信处理，退回
 * 现算结果第一项——与「刚打完字」同口径。
 */
export function enterTarget(args: EnterTargetArgs): AppInfo | undefined {
  return enterSelection({
    query: args.query,
    deferredQuery: args.deferredQuery,
    rendered: args.renderedFlat,
    activeIndex: args.focusIndex,
    /* 现算走同一份分区口径（`launcherSections` 是唯一入口，见其头注）。 */
    compute: (q) => flattenSections(launcherSections(args.apps, q, args.stats, args.pinned, args.tab ?? "all"))
  }).target;
}

export type GridKey = "ArrowLeft" | "ArrowRight" | "ArrowUp" | "ArrowDown" | "Home" | "End";

/**
 * 网格焦点移动（纯函数）。
 *
 * `index < 0` 表示「还没有选中项」：任意方向键都落到第一项，方向键不把
 * 新面板卡在「无选中」态。越界按 clamp 收边而不是回绕——开始菜单里
 * 上下键回绕会让人失去方位感。
 */
export function moveGridFocus(index: number, key: GridKey, cols: number, total: number): number {
  if (total <= 0) return -1;
  if (index < 0) return 0;
  const cur = Math.min(Math.max(index, 0), total - 1);
  const span = Math.max(1, cols);
  switch (key) {
    case "ArrowRight":
      return Math.min(total - 1, cur + 1);
    case "ArrowLeft":
      return Math.max(0, cur - 1);
    case "ArrowDown":
      return Math.min(total - 1, cur + span);
    case "ArrowUp":
      return Math.max(0, cur - span);
    case "Home":
      return 0;
    case "End":
      return total - 1;
    default:
      return cur;
  }
}

/** 网格列数：按面板可用宽度与最小磁贴宽算，钳到 3–12 列。 */
export function gridColumns(width: number, minTile = 104, gap = 8): number {
  if (!Number.isFinite(width) || width <= 0) return 6;
  return Math.min(12, Math.max(3, Math.floor((width + gap) / (minTile + gap))));
}
