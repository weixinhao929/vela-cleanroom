/**
 * widget-store 纯 codec 层（R1 拆分第 1 步，零行为变化）。
 *
 * 只放不依赖 store 状态的校验 / 钳制 / 解析 / 工厂纯函数；依赖
 * `currentScreen` 模块态的 parseDockConfig / freshDefaultDock 与
 * `useWidgetStore` 的 createDockTileAutoBound 仍留在 widget-store.ts。
 * widget-store.ts 以 re-export 保持既有 import 路径不变。
 */
import { DOCK_DEFAULTS, type DockAutoHideMode } from "../dock/dock-logic";
import type { WidgetConfig } from "../widget-config";
import type {
  DockEdge,
  DockMouseActions,
  DockSnap,
  DockTakeoverConfig,
  DockTile,
  TrashWidget,
  WidgetInstance
} from "./types";

/** 显示名/组名的持久化长度上限（P5 硬化）：写入路径 UI 层钳 24（按码点），
 *  这里只挡被篡改的存储/备份带来的极端值（撑爆标签条与侧栏布局）。远超
 *  UI 上限才算毒化，正常用户数据永不触及。 */
export const LABEL_LENGTH_LIMIT = 256;

/** 结构校验：是否为合法实例（至少含 id + type，几何字段须为有限数字）。
 *  有限性在此收口：持久化 JSON 里被篡改的 z（对象 / NaN / Infinity）一旦进
 *  store，会经 Math.max 毒化 zCounter 为 NaN，再沿 renormalizeZ / syncZCounter
 *  的排序扩散成全局层序失效——不可信输入在入口即被剔除。 */
export function isValidInstance(v: unknown): v is WidgetInstance {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.id === "string" &&
    typeof o.type === "string" &&
    Number.isFinite(o.x) &&
    Number.isFinite(o.y) &&
    Number.isFinite(o.w) &&
    Number.isFinite(o.h) &&
    Number.isFinite(o.z) &&
    (o.alwaysOnTop === undefined || typeof o.alwaysOnTop === "boolean") &&
    /* R10-P3：hideOnHover 与 alwaysOnTop 同批引入但漏了守卫——持久化里的
       字符串 "true" 之类脏值会静默让「鼠标靠近时隐藏」失效（消费侧
       `?.hideOnHover === true` 恒为 false），无从诊断。 */
    (o.hideOnHover === undefined || typeof o.hideOnHover === "boolean") &&
    (o.label === undefined || (typeof o.label === "string" && o.label.length <= LABEL_LENGTH_LIMIT))
  );
}

/** Returns true when `v` is a structurally valid TrashWidget. */
export function isValidTrash(v: unknown): v is TrashWidget {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.id === "string" &&
    typeof o.type === "string" &&
    typeof o.deletedAt === "string" &&
    (o.label === undefined || (typeof o.label === "string" && o.label.length <= LABEL_LENGTH_LIMIT))
  );
}

/** 已下线类型（应用启动器）：实例 / 磁贴载荷里一并剔除。 */
export const RETIRED_TYPES: ReadonlySet<string> = new Set(["applauncher"]);

export const uid = () => crypto.randomUUID();

/** 新建磁贴（其他会话的入岛入口统一由此取 uuid id）。 */
export function createDockTile(type: string, instanceId?: string): DockTile {
  return instanceId ? { id: uid(), type, instanceId } : { id: uid(), type };
}

/** 配置里是否带有课表数据（data 对象或非空 profiles）。 */
export function timetableDataInConfig(cfg: WidgetConfig | undefined): boolean {
  if (!cfg) return false;
  if (cfg.data && typeof cfg.data === "object") return true;
  return Array.isArray(cfg.profiles) && cfg.profiles.length > 0;
}

/**
 * 入岛去重规则——四条入口（画布拖入 / 图库 / 岛上「+」/ 配置面板「+」）共用的
 * 单一事实，由 addDockTile 强制执行，各入口只用它渲染禁用态：
 *  - 磁贴身份 = 绑定实例时取 instanceId，否则取 type；
 *  - 同一身份只能在岛上出现一次：同一张画布卡片不会被拖入两次，图库 / 「+」加的
 *    无实例磁贴每种类型至多一枚；
 *  - 绑定到**不同**实例的同类型磁贴（两张城市不同的天气卡）各算一个身份，允许并存。
 *
 * @returns 与候选冲突的既有磁贴；无冲突返回 undefined。
 */
export function findDockTileConflict(
  tiles: readonly DockTile[],
  tile: Pick<DockTile, "type" | "instanceId">
): DockTile | undefined {
  return tiles.find((t) =>
    tile.instanceId ? t.instanceId === tile.instanceId : t.type === tile.type && !t.instanceId
  );
}

/** 写入侧守卫：只接受有渲染实现的边（top/bottom）；left/right 竖边无实现，拒绝。 */
export function isDockEdge(v: unknown): v is DockEdge {
  return v === "top" || v === "bottom";
}
export function isDockSnap(v: unknown): v is DockSnap {
  return v === "start" || v === "center" || v === "end" || v === "free";
}
export function pickEnum<T extends string>(v: unknown, options: readonly T[], fallback: T): T {
  return (options as readonly string[]).includes(v as string) ? (v as T) : fallback;
}
/* 数值钳制下沉到 lib/shared/clamp.ts（与 shelf-config 共用同一份）；
   这里保持原有导出路径与名字，调用方无需改动。clampOffset 是 [0,1] 比例钳制。 */
export { clampFloat, clampInt, clampUnit as clampOffset } from "../../lib/shared/clamp";

/** v2 磁贴元素校验：id / type 非空字符串；instanceId 若有须为非空字符串
 *  （P3：空串曾被放行，dockTileInstanceId 侧另有 truthiness 兜底）；config 若有须为对象。 */
export function isDockTileObject(v: unknown): v is DockTile {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.id === "string" &&
    o.id !== "" &&
    typeof o.type === "string" &&
    o.type !== "" &&
    (o.instanceId === undefined || (typeof o.instanceId === "string" && o.instanceId !== "")) &&
    (o.config === undefined || (typeof o.config === "object" && o.config !== null && !Array.isArray(o.config)))
  );
}

/** 过滤非法磁贴、按 id 去重并逐枚拷贝（只保留契约字段）。 */
export function sanitizeDockTiles(tiles: readonly unknown[]): DockTile[] {
  const seen = new Set<string>();
  const out: DockTile[] = [];
  for (const t of tiles) {
    if (!isDockTileObject(t) || seen.has(t.id)) continue;
    // 已下线类型（应用启动器）的磁贴一并剔除（RETIRED_TYPES 见 loadInstances）。
    if (RETIRED_TYPES.has(t.type)) continue;
    seen.add(t.id);
    const tile: DockTile = { id: t.id, type: t.type };
    if (t.instanceId) tile.instanceId = t.instanceId;
    if (t.config !== undefined) tile.config = t.config;
    out.push(tile);
  }
  return out;
}

export function parseDockMouse(v: unknown): DockMouseActions {
  const o = v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  const d = DOCK_DEFAULTS.mouse;
  return {
    hover: pickEnum(o.hover, ["none", "peak", "expand-first"] as const, d.hover),
    blank: pickEnum(o.blank, ["none", "panel"] as const, d.blank),
    middle: pickEnum(o.middle, ["collapse", "panel"] as const, d.middle),
    wheel: pickEnum(o.wheel, ["none", "cycle"] as const, d.wheel)
  };
}

export function parseDockTakeover(v: unknown): DockTakeoverConfig {
  const o = v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  const d = DOCK_DEFAULTS.takeover;
  const bool = (val: unknown, fallback: boolean) => (typeof val === "boolean" ? val : fallback);
  return {
    pomodoro: bool(o.pomodoro, d.pomodoro),
    media: bool(o.media, d.media),
    notification: bool(o.notification, d.notification),
    brightness: bool(o.brightness, d.brightness),
    volume: bool(o.volume, d.volume),
    link: bool(o.link, d.link),
    // F-6：展示时长 3–15s。
    durationMs:
      typeof o.durationMs === "number" && Number.isFinite(o.durationMs)
        ? Math.min(15_000, Math.max(3_000, Math.round(o.durationMs)))
        : d.durationMs
  };
}

/** autoHide 解析：true / false / "when-playing"；旧三态（fullscreen / idle →
 *  true，never → false）与垃圾值回默认。 */
export function parseDockAutoHide(v: unknown): DockAutoHideMode {
  if (typeof v === "boolean") return v;
  if (v === "when-playing") return "when-playing";
  if (v === "fullscreen" || v === "idle") return true;
  if (v === "never") return false;
  return DOCK_DEFAULTS.autoHide;
}
