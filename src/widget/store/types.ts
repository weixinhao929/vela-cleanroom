/**
 * widget-store 纯类型层（R1 拆分第 1 步，零行为变化）。
 *
 * 只放类型与极少量类型伴生常量；不含 store 状态、持久化与任何运行期可变
 * 状态（currentScreen / 广播钩子等仍在 widget-store.ts）。widget-store.ts
 * 以 re-export 保持既有 import 路径不变。
 */
import type { DockAutoHideMode } from "../dock/dock-logic";
import type { WidgetConfig } from "../widget-config";

/**
 * View ids are arbitrary strings. The default views use the stable ids
 * "home" / "work" / "focus"; user-created views use generated ids.
 */
export type ViewId = string;

export type WidgetInstance = {
  id: string;
  type: string;
  x: number;
  y: number;
  w: number;
  h: number;
  z: number;
  /** Per-widget opacity multiplier (0–1). Defaults to 1 (fully opaque). */
  opacity?: number;
  /** 鼠标穿透：开启后该小组件的所有区域不恢复窗口输入，点击直达桌面。
   *  布局随实例一起持久化；编辑模式不受影响（编辑时整窗可交互）。 */
  clickThrough?: boolean;
  hideOnHover?: boolean;
  alwaysOnTop?: boolean;
  /**/
  groupId?: string;
  /** 自定义显示名（重命名标签）：设置后卡片标题 / 组标签 / 花瓣 / 配置面板与
   *  设置页共用此名（widgetDisplayName 优先读取）；空串/缺省回落自动名
   *  （类型译名 + 同类型序号）。随实例持久化并跨窗口同步。 */
  label?: string;
};

/** A named view. `id` is the stable storage key for its layout. */
export type ViewDef = {
  id: string;
  name: string;
};

/**
 * 命名布局模板（I2）：保存当前视图全部小组件的布局快照，之后可一键套用。
 * 只存布局字段（type/x/y/w/h/z/opacity/clickThrough），不存实例配置。
 */
export type LayoutTemplate = {
  id: string;
  name: string;
  createdAt: number;
  instances: WidgetInstance[];
};

/** A deleted widget kept in the recycle bin (recoverable within 30 days). */
export type TrashWidget = {
  id: string;
  type: string;
  x: number;
  y: number;
  w: number;
  h: number;
  z: number;
  opacity?: number;
  clickThrough?: boolean;
  /** 自定义显示名快照（R1）：删除时随实例展开带入（运行时一直如此，类型
   *  未声明），恢复时原样带回；回收站列表用它显示用户起的名字。 */
  label?: string;
  view: string;
  deletedAt: string;
};

/** How long a deleted widget stays in the recycle bin before auto-purge. */
export const TRASH_RETENTION_DAYS = 30;

/* ---- DOCK（C2 → 灵动岛 2.0 §4.1）：贴边聚合容器配置 v2 ---- */

/**
 * 岛贴哪条边。产品决策「岛只贴顶边」（设置页注释：贴底没有使用价值），
 * 解析层（parseDockConfig）恒归一为 top；bottom 仅作为 DockShell 渲染分支
 * 的类型稳定占位保留（拖拽换边预览已随贴底退役，不再有运行期写入路径）。
 * left / right 竖边（F-11）从未有渲染实现，类型上保留以兼容旧载荷的字面量
 * 空间，但写入侧（isDockEdge/setDockPlacement）一律拒绝——杜绝「存了 left
 * 渲染成 top」的半成品状态。
 */
export type DockEdge = "top" | "bottom" | "left" | "right";
/** 沿边吸附点：start / center / end，或自由位（free，此时 offset 生效）。 */
export type DockSnap = "start" | "center" | "end" | "free";
/**
 * 岛内磁贴：`type` 是 registry 类型 id；`instanceId` 可选绑定画布上的某个实例
 * （共享其 widget-config）；`config` 仅在无 instanceId 时作为磁贴私有配置。
 * `id` 为 uuid，是排序 / 移除 / 展开 id（dock:<id>）的键。
 */
export type DockTile = { id: string; type: string; instanceId?: string; config?: WidgetConfig };
/** 鼠标动作（F-6，悬停/左键/中键三档动作）。 */
export type DockMouseActions = {
  hover: "none" | "peak" | "expand-first";
  blank: "none" | "panel";
  middle: "collapse" | "panel";
  wheel: "none" | "cycle";
};
/**/
export type DockTakeoverConfig = {
  pomodoro: boolean;
  media: boolean;
  notification: boolean;
  brightness: boolean;
  volume: boolean;
  /** 一.4 剪贴板纯链接「链接快开」接管开关（缺省开）。 */
  link: boolean;
  durationMs: number;
};

/**
 * dock 配置 v2：按屏幕分区持久化（与 bar-pos.v1 同一思路——多屏各有一条
 * dock，A 屏开关/选边不影响 B 屏）。`enabled` 缺省 false：既有桌面不会
 * 在升级后凭空多出一条；首运行播种默认布局时一并开启（见 WidgetCanvas）。
 * `version: 2` 是内容格式标记（持久化键名里的 `.v1` 是历史命名，不改）。
 */
export type DockConfig = {
  version: 2;
  enabled: boolean;
  alwaysOnTop?: boolean;
  hideOnHover?: boolean;
  /** 贴边。设置页已不再提供顶 / 底选择（贴底边没有使用价值），解析时一律归为 top；
   *  字段与渲染分支保留只为旧载荷兼容与类型稳定。 */
  edge: DockEdge;
  /** 岛中心相对屏宽（竖边时相对屏高）的 0–1 比例，抗分辨率变化。 */
  offset: number;
  snap: DockSnap;
  /** 外形：pill 悬浮胶囊（现状）/ bangs 贴边刘海（F-11 二期）。 */
  style: "pill" | "bangs";
  /** 顺序即排布。 */
  tiles: DockTile[];
  mouse: DockMouseActions;
  takeover: DockTakeoverConfig;
  /** QQ 式自动隐藏：`true` = 平时收进屏幕上缘只留一条，指针靠近弹出、离开
   *  收回；`"when-playing"` = 一.6「仅播放时显示」（媒体在播才弹出）。
   *  旧载荷的三态（never / fullscreen / idle）解析时折算：never → false，
   *  其余 → true。 */
  autoHide: DockAutoHideMode;
  panel: { mode: "carousel" | "grid" };
  /** 磁贴高度档位（px）。 */
  density: 36 | 42 | 48;
  /** 顶边避让（px，0–64）：岛与屏幕上边缘的间距；bangs 外形贴边渲染时不生效。 */
  topInset: number;
  /** 岛内文字缩放（0.8–1.5，缺省 1）：只作用于岛体子树的字号令牌，经 DockShell
   *  以 `--dock-font-scale` 注入（feature-dock.css 的 .dock 令牌重定义块消费）。
   *  2026-10-17 新增：此前岛内没有任何字号入口，用户只能改单个时钟磁贴的字号，
   *  且对其它磁贴无效。 */
  fontScale: number;
  /** 仅图标：磁贴只显示类型图标，不渲染迷你形态的文字 / 数据（悬停 title 仍
   *  有完整名称）。2026-10-28 用户反馈「加入灵动岛的小组件能不能只显示图标」，
   *  设置 → 灵动岛提供开关。 */
  iconOnly: boolean;
  /** 岛两端的「‹ ›」视图切换按钮：点击切到上一个 / 下一个视图（设置页可关）。 */
  viewArrows: boolean;
};

/**
 * dock 拖拽瞬态（画布卡片拖入 / 岛内排序共用，DROP / REORDER 会话消费）：
 * pointer 指针视口坐标、overIsland 是否命中岛矩形（外扩 24px）、insertIndex
 * 插入位预览下标。不持久化、不跨窗口同步；null = 无拖拽进行中。
 */
export type DockDrag = {
  pointer: { x: number; y: number } | null;
  overIsland: boolean;
  insertIndex: number;
};
