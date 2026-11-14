/**
 * 悬浮球（原「组件环绕球 / 组件侧栏 / 悬浮文件夹」）配置：类型、默认值、解析与洗白。
 *
 * 键形如 `focus-desk.screen.<n>.shelf.<view>.v1`（见 store/persist/keys.ts）——
 * 成员表按 (屏, 视图) 分区，与布局键同构：切视图 = 换一整套成员与顺序。
 * 全局作用域（`scope = "global"`）改用同前缀的 `__global__` 键：整屏一份配置，
 * 成员用 `view` 字段记住自己来自哪个视图（见 store/persist/shelf.ts）。
 *
 * 形态（0.3.17 第六次改形）：贴边竖条 → 悬浮文件夹 → 环绕球 → 椭圆环绕 →
 * **扇排静止**：卡片沿弧线出场后静止落位（成员 9+ 或空间不足退网格），
 * 环绕感只保留在出场 / 收起动画里。`x` / `y` 是**球心比例**，球可以停在
 * 整个屏幕的任何位置；扇排朝屏心方向展开（见 shelf-logic.fanLayout）。
 *
 * 纪律（与 dock-logic.DOCK_DEFAULTS 同款）：
 *  - 默认值只在本文件定义一份，持久化解析与 action 写入都从这里取，杜绝
 *    「配置显示 ≠ 实际生效」的默认值不一致形态；
 *  - `enabled` 缺省 **false**：升级后不得凭空多出一个球；
 *  - 成员表是唯一真值，**不在 WidgetInstance 上加位置字段**（双写必漂移）。
 */

import { clampFloat, clampInt, clampUnit as clampRatio } from "../../lib/shared/clamp";

/**
 * 环绕成员：顺序即轨道上的先后（顺时针均匀分布）。
 *
 * `view` 只在**全局作用域**下写入：一颗球要同时收多个视图的实例，渲染 /
 * 移回画布都得知道成员原本属于哪个视图。跟随视图模式下省略（= 当前视图），
 * 保持旧载荷形态不变。
 *
 * 「展开/收起」是瞬态（ui-store.shelfExpandedMember），重启后全部收起。
 * 留一个没有写入点的 collapsed 字段就是「有字段没入口」。
 */
export type ShelfMember = { instanceId: string; view?: string };

/**/
type ShelfTrigger = "hover" | "click";

/**
 * 作用范围：
 *  - `view`（默认）：按视图分区，切视图 = 换一整套成员与顺序；
 *  - `global`：整屏共用一颗球，成员可来自不同视图（各自带 `view` 标记）。
 */
type ShelfScope = "view" | "global";

export type ShelfConfig = {
  version: 1;
  /** 作用范围：跟随视图（默认）/ 全局共用。 */
  scope: ShelfScope;
  /** 球是否显示。false 时成员表保留、成员渲染回画布（关掉 ≠ 解散收纳）。 */
  enabled: boolean;
  /** 迷你卡宽度（96–240px）：高度按同款比例派生，见 shelfMiniHeight。 */
  miniW: number;
  /** 悬浮球直径（44–96px，布局单位）：球心 / 拖拽边界 / 命中区同取这一份。 */
  ballSize: number;
  /** 球面玻璃着色不透明度（0.05–1）：乘进渐变每个色标，1 ≈ 不透明球。 */
  ballAlpha: number;
  /** 球面 backdrop 模糊半径（px，0–16）：只磨砂页面内内容（见 shelf.css 头注）。 */
  ballBlur: number;
  /** 球面 backdrop 饱和（0.6–1.8）：提亮 / 去色玻璃。 */
  ballSat: number;
  /** 球心是否显示成员计数：关掉后只剩玻璃球面（空态 / 无计数时显示轨道图标）。 */
  ballShowCount: boolean;
  /**
   * 固定展开（钉住）：环绕常驻弹开，重启 / 切视图后仍然开着。
   *
   * 这是**配置**而不是瞬态：“固定”如果不持久，就只是一次临时展开，
   * 与「点开看一眼」的语义对不上（ui-store 只管本次的临时开合）。
   */
  pinnedOpen: boolean;
  /** 球心的横向比例（0–1，按视口宽度归一；环心会向屏内让位）。 */
  x: number;
  /** 球心的纵向比例（0–1，按视口高度归一，底部让开任务栏）。 */
  y: number;
  /** 期望半径（px）：扇排的偏好半径（引力滑条的落盘形态）——实际半径还受
   *  「不叠卡 + 不出屏」约束，布局层会在需要时加宽弧度或缩小整排卡。 */
  radius: number;
  /** 弹开方式：悬停 / 单击。 */
  trigger: ShelfTrigger;
  /** 悬浮最上方：渲染在置顶窗（widget-top）里，普通窗口盖不住。 */
  float: boolean;
  /** 预留：极简模式（V1.2）。当前无 UI、无实现。 */
  only: boolean;
  /** 预留：专注联动（V1.2）。当前无 UI、无实现——未做前不得暴露开关。 */
  focusRelocate: boolean;
  /** 环绕子树字号倍率（只作用于球与卡片，经 --shelf-font-scale 注入）。 */
  fontScale: number;
  members: ShelfMember[];
};

/** 环绕半径区间：180 太小会挤成一团，420 再大就散到屏幕外了。 */
export const SHELF_RADIUS_MIN = 180;
export const SHELF_RADIUS_MAX = 420;
const SHELF_RADIUS_DEFAULT = 280;

/** 引力滑条的显示区间（0 = 最松、离球最远；100 = 最大、贴着球）。 */
export const SHELF_GRAVITY_MIN = 0;
export const SHELF_GRAVITY_MAX = 100;

/** 半径 → 引力百分比（设置页只显示引力，配置仍存 px 半径）。 */
export function shelfGravityFromRadius(radius: number): number {
  const r = clampFloat(radius, SHELF_RADIUS_MIN, SHELF_RADIUS_MAX, SHELF_RADIUS_DEFAULT);
  return Math.round(((SHELF_RADIUS_MAX - r) / (SHELF_RADIUS_MAX - SHELF_RADIUS_MIN)) * SHELF_GRAVITY_MAX);
}

/** 引力百分比 → 半径（越大越近：100 → 最小半径）。 */
export function shelfRadiusFromGravity(gravity: number): number {
  const g = clampFloat(gravity, SHELF_GRAVITY_MIN, SHELF_GRAVITY_MAX, 50);
  return Math.round(SHELF_RADIUS_MAX - (g / SHELF_GRAVITY_MAX) * (SHELF_RADIUS_MAX - SHELF_RADIUS_MIN));
}

/** 迷你卡宽度区间：96 已经只放得下一行大字，240 是「一眼看出是什么」的上限。 */
export const SHELF_MINI_W_MIN = 96;
export const SHELF_MINI_W_MAX = 240;
const SHELF_MINI_W_DEFAULT = 136;

/** 悬浮球直径区间：44 仍可点按（桌面最小可点目标），96 再大就喧宾夺主。 */
export const SHELF_BALL_MIN = 44;
export const SHELF_BALL_MAX = 96;
const SHELF_BALL_DEFAULT = 64;

/* ── 球面玻璃（真 backdrop：着色 × alpha + backdrop-filter，见 shelf.css）──
   三根参数都存配置：设置页滑条可调，持久化与其他标量同口径逐项钳制。 */

/** 着色不透明度区间：0.05 是「只剩高光与描边」的清玻璃，1 = 回到不透明。 */
export const SHELF_BALL_ALPHA_MIN = 0.05;
export const SHELF_BALL_ALPHA_MAX = 1;
const SHELF_BALL_ALPHA_DEFAULT = 0.42;

/** backdrop 模糊半径区间（px）：0 = 不磨砂（纯透视），16 已是浓雾。 */
export const SHELF_BALL_BLUR_MIN = 0;
export const SHELF_BALL_BLUR_MAX = 16;
const SHELF_BALL_BLUR_DEFAULT = 7;

/** backdrop 饱和区间：玻璃提亮背后的颜色，低于 1 是去色玻璃。 */
export const SHELF_BALL_SAT_MIN = 0.6;
export const SHELF_BALL_SAT_MAX = 1.8;
const SHELF_BALL_SAT_DEFAULT = 1.25;

/** 迷你卡宽高比（136×94）：高度由宽度派生，设置页只给一根滑条。 */
const SHELF_MINI_RATIO = 94 / 136;

/** 迷你卡高度（px）：宽度派生的唯一入口（样式表与几何层同取这一份）。 */
export function shelfMiniHeight(width: number): number {
  return Math.max(64, Math.round(width * SHELF_MINI_RATIO));
}

/** 环绕子树字号倍率区间（与灵动岛 0.8–1.5 同量级）。 */
export const SHELF_FONT_SCALE_MIN = 0.8;
export const SHELF_FONT_SCALE_MAX = 1.4;

/** 默认位置：屏幕右侧偏上（不压任务栏，也不正好落在灵动岛正下方）。 */
export const SHELF_X_DEFAULT = 0.7;
export const SHELF_Y_DEFAULT = 0.42;

export const SHELF_DEFAULTS: ShelfConfig = {
  version: 1,
  scope: "view",
  enabled: false,
  miniW: SHELF_MINI_W_DEFAULT,
  ballSize: SHELF_BALL_DEFAULT,
  ballAlpha: SHELF_BALL_ALPHA_DEFAULT,
  ballBlur: SHELF_BALL_BLUR_DEFAULT,
  ballSat: SHELF_BALL_SAT_DEFAULT,
  ballShowCount: true,
  pinnedOpen: false,
  x: SHELF_X_DEFAULT,
  y: SHELF_Y_DEFAULT,
  radius: SHELF_RADIUS_DEFAULT,
  trigger: "hover",
  float: false,
  only: false,
  focusRelocate: false,
  fontScale: 1,
  members: []
};

/** 深拷贝默认配置：members 逐枚新建，避免与模块常量共享数组。 */
export function cloneShelfDefaults(): ShelfConfig {
  return { ...SHELF_DEFAULTS, members: [] };
}

/**
 * 成员表洗白：剔除非法项并按 instanceId 去重（保留首次出现的位置）。
 * 只保留 instanceId / view——多余字段一律丢弃，避免陈旧载荷在写回时复活。
 */
export function sanitizeShelfMembers(raw: unknown): ShelfMember[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: ShelfMember[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const id = typeof o.instanceId === "string" ? o.instanceId.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const view = typeof o.view === "string" ? o.view.trim() : "";
    out.push(view ? { instanceId: id, view } : { instanceId: id });
  }
  return out;
}

/**
 * 旧载荷迁移：上一版是「贴哪条竖边 + 纵向比例」，再上一版是悬浮文件夹的
 * 左上角比例。两种都只有左右方向的信息，折算成球心比例即可：升级后球仍
 * 停在用户放的那一侧，而不是突然回到默认位。
 */
function legacyAnchor(o: Record<string, unknown>): { x: number; y: number } {
  const hasEdge = o.edge === "left" || o.edge === "right";
  const x = hasEdge ? (o.edge === "left" ? 0.1 : 0.9) : SHELF_X_DEFAULT;
  return {
    x,
    /* 旧的 offsetY 是「条中心占可用高度的比例」，直接当球心比例用：
       误差不超过半个条高，且用户下次一拖就覆盖。 */
    y: clampRatio(o.offsetY, SHELF_Y_DEFAULT)
  };
}

/**
 * 字段级解析（持久化载荷 / setShelf 入参共用）。任何非法值逐项回落默认，
 * 整体结构非对象时返回默认配置——与 parseDockConfig 同口径。
 */
export function normalizeShelfConfig(value: unknown): ShelfConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) return cloneShelfDefaults();
  const o = value as Record<string, unknown>;
  const legacy = legacyAnchor(o);
  return {
    version: 1,
    scope: o.scope === "global" ? "global" : "view",
    enabled: typeof o.enabled === "boolean" ? o.enabled : SHELF_DEFAULTS.enabled,
    miniW: clampInt(o.miniW, SHELF_MINI_W_MIN, SHELF_MINI_W_MAX, SHELF_DEFAULTS.miniW),
    ballSize: clampInt(o.ballSize, SHELF_BALL_MIN, SHELF_BALL_MAX, SHELF_DEFAULTS.ballSize),
    ballAlpha: clampFloat(o.ballAlpha, SHELF_BALL_ALPHA_MIN, SHELF_BALL_ALPHA_MAX, SHELF_DEFAULTS.ballAlpha),
    ballBlur: clampInt(o.ballBlur, SHELF_BALL_BLUR_MIN, SHELF_BALL_BLUR_MAX, SHELF_DEFAULTS.ballBlur),
    ballSat: clampFloat(o.ballSat, SHELF_BALL_SAT_MIN, SHELF_BALL_SAT_MAX, SHELF_DEFAULTS.ballSat),
    ballShowCount: o.ballShowCount !== false,
    pinnedOpen: o.pinnedOpen === true,
    x: clampRatio(o.x, legacy.x),
    y: clampRatio(o.y, legacy.y),
    radius: clampInt(o.radius, SHELF_RADIUS_MIN, SHELF_RADIUS_MAX, SHELF_DEFAULTS.radius),
    trigger: o.trigger === "click" ? "click" : "hover",
    float: o.float === true,
    only: o.only === true,
    focusRelocate: o.focusRelocate === true,
    fontScale: clampFloat(o.fontScale, SHELF_FONT_SCALE_MIN, SHELF_FONT_SCALE_MAX, SHELF_DEFAULTS.fontScale),
    members: sanitizeShelfMembers(o.members)
  };
}

/** 解析持久化字符串（缺键 / 损坏 / JSON 失败一律回默认，不阻塞启动）。 */
export function parseShelfConfig(raw: string | null | undefined): ShelfConfig {
  if (!raw) return cloneShelfDefaults();
  try {
    return normalizeShelfConfig(JSON.parse(raw) as unknown);
  } catch {
    return cloneShelfDefaults();
  }
}
