/**/
import { APPDOCK_KEY } from "../../lib/storage-keys";

/** 条目类型：app = 可执行文件 / 快捷方式；file / folder / url 为轻量启动目标。 */
type AppDockItemKind = "app" | "file" | "folder" | "url";

export type AppDockEdge = "bottom" | "top";
export type AppDockAlign = "left" | "center" | "right";

/** 自由摆放坐标：相对视口左上角的布局 px（不含界面缩放）。 */
export type AppDockPos = { x: number; y: number };

/** 材质三档 = 玻璃三层状态，不是三套实现（§4.6 的 A→B 契约）。 */
export type AppDockMaterial = "solid" | "frosted" | "liquid";

/**
 * 图标尺寸档位（px）。
 *
 * 旧档位（36/44/48）全部保留：已落盘的配置升级后仍要能命中，不能因为
 * 扩档把用户的尺寸“重置”成同一值。默认值 {@link APPDOCK_DEFAULTS.iconSize}
 * 本轮从 48 提到 56——48 在 1080p 上偏小，与 常见 Dock 的观感差距明显。
 */
export const APPDOCK_ICON_SIZES = [36, 44, 48, 56, 64, 72, 88] as const;
export type AppDockIconSize = (typeof APPDOCK_ICON_SIZES)[number];

/**/
export const APPDOCK_MAX_ITEMS = 64;

/** 存储键（全局一份；每屏布局留到 M4，届时用 screen key 族）。 */
export { APPDOCK_KEY as APPDOCK_STORAGE_KEY };

export type AppDockItem = {
  id: string;
  label: string;
  /** exe / .lnk / 目录 / https:// —— 与 shortcuts 的 path 同源，但独立存储。 */
  path: string;
  kind: AppDockItemKind;
  /** .lnk 解析出的参数（只读，不作为输入框暴露给用户）。 */
  args?: string;
  /** UWP 标识（M3 起使用，M1 只透传不消费）。 */
  aumid?: string;
  /** 固定项：M1 全是 true；M3 起「仅运行时出现」的条目为 false。 */
  pinned: boolean;
  addedAt: number;
};

export type AppDockConfig = {
  version: 1;
  enabled: boolean;
  edge: AppDockEdge;
  align: AppDockAlign;
  /** 0..1；align=center 时以中点为基准，left/right 时为边距比例。 */
  offset: number;
  /**
   * 自由摆放坐标（编辑模式下拖动 Dock 产生）。
   *
   * `null`（默认）= 按 `edge` / `align` / `offset` 贴边；非空时忽略后三者，
   * 直接钉在视口内的绝对位置。这里是**用户手动摆放**的语义：一旦给过坐标，
   * 就不再随任务栏高度 / 分辨率变化而自动调整（越界由渲染层收回视口）。
   */
  freePos: AppDockPos | null;
  iconSize: AppDockIconSize;
  /** 图标间距（px）。 */
  gap: number;
  /**
   * 是否在栏体左端显示「开始」按钮（打开应用启动台）。
   *
   * 默认开：它承担「Win 键降位」的主入口；关掉不影响快捷键
   * （Ctrl+Alt+L）与设置页的启动台入口。
   */
  showLauncher: boolean;
  /**
   * 是否把 Windows 任务栏折叠为系统自动隐藏（鼠标触底可唤回）。
   *
   * 只对贴底有意义：Dock 与任务栏抢同一条边，折叠后 Dock 直接贴到屏幕
   * 底边（`bottomInset` 收为 8px），不再为一条不可见的任务栏留 52px 空白。
   */
  collapseTaskbar: boolean;
  /**
   * 是否显示栏体玻璃底板。
   *
   * `false`（默认）= 图标直接浮在桌面上（无底板 Dock 观感）；
   * 此时材质 / 染色 / 底色不参与渲染（设置页对应控件置灰）。
   */
  showBackground: boolean;
  material: AppDockMaterial;
  /** 壁纸主色染色强度。 */
  tint: number;
  /** 栏体底色不透明度——**不复用 `--paper`**（默认主题它 90% 不透明）。 */
  surfaceAlpha: number;
  autoHide: boolean;
  hideDelayMs: number;
  showRunning: boolean;
  /** 边缘折射开关（M1 无快照能力时自动失效，见 effectiveMaterial）。 */
  refraction: boolean;
  /** 悬停放大峰值（0 = 关闭；0.34 ≈ 1.34×）。 */
  hoverAmp: number;
  reflect: boolean;
  items: AppDockItem[];
};

export const APPDOCK_DEFAULTS: Omit<AppDockConfig, "items"> = {
  version: 1,
  enabled: false,
  edge: "bottom",
  align: "center",
  offset: 0.5,
  freePos: null,
  iconSize: 56,
  gap: 8,
  showLauncher: true,
  collapseTaskbar: false,
  showBackground: false,
  material: "frosted",
  tint: 0.1,
  surfaceAlpha: 0.06,
  autoHide: false,
  hideDelayMs: 500,
  showRunning: false,
  refraction: true,
  hoverAmp: 0.34,
  reflect: true
};

/** 深拷贝默认值：items 每次新建，避免调用方就地 push 污染模块常量。 */
export function appDockDefaults(): AppDockConfig {
  return { ...APPDOCK_DEFAULTS, items: [] };
}

const clamp = (v: number, min: number, max: number): number =>
  Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : min;

const isKind = (v: unknown): v is AppDockItemKind => v === "app" || v === "file" || v === "folder" || v === "url";

const isEdge = (v: unknown): v is AppDockEdge => v === "bottom" || v === "top";
const isAlign = (v: unknown): v is AppDockAlign => v === "left" || v === "center" || v === "right";
const isMaterial = (v: unknown): v is AppDockMaterial => v === "solid" || v === "frosted" || v === "liquid";
const isIconSize = (v: unknown): v is AppDockIconSize => APPDOCK_ICON_SIZES.includes(v as AppDockIconSize);

function makeId(path: string, at: number): string {
  const base =
    path
      .replace(/[\\/]+$/, "")
      .split(/[\\/]/)
      .pop() ?? "item";
  return `ad-${at.toString(36)}-${base.slice(0, 24).replace(/\s+/g, "-").toLowerCase()}`;
}

/** 单条目解析：缺 id/label/path 即丢弃（不抛错）。 */
function parseAppDockItem(raw: unknown, index = 0): AppDockItem | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const path = typeof r.path === "string" ? r.path.trim() : "";
  if (!path || path.length > 1024) return null;
  const rawLabel = typeof r.label === "string" ? r.label.trim() : "";
  const label = (rawLabel || path.split(/[\\/]/).pop() || path).slice(0, 40);
  const kind = isKind(r.kind) ? r.kind : guessKind(path);
  const addedAt = typeof r.addedAt === "number" && Number.isFinite(r.addedAt) ? r.addedAt : Date.now();
  const id = typeof r.id === "string" && r.id ? r.id : makeId(path, addedAt + index);
  return {
    id,
    label,
    path,
    kind,
    ...(typeof r.args === "string" && r.args ? { args: r.args } : {}),
    ...(typeof r.aumid === "string" && r.aumid ? { aumid: r.aumid } : {}),
    pinned: r.pinned !== false,
    addedAt
  };
}

/** 条目列表解析：逐条丢弃坏记录、按 id 去重、截断到上限。 */
export function parseAppDockItems(raw: unknown): AppDockItem[] {
  if (!Array.isArray(raw)) return [];
  const out: AppDockItem[] = [];
  const seen = new Set<string>();
  for (const it of raw) {
    const parsed = parseAppDockItem(it, out.length);
    if (!parsed || seen.has(parsed.id)) continue;
    seen.add(parsed.id);
    out.push(parsed);
    if (out.length >= APPDOCK_MAX_ITEMS) break;
  }
  return out;
}

/** 自由坐标解析：两个分量都是有限数才算数（半个坐标会把栏杆在奇怪的位置）。 */
function parseAppDockPos(raw: unknown): AppDockPos | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.x !== "number" || typeof r.y !== "number") return null;
  if (!Number.isFinite(r.x) || !Number.isFinite(r.y)) return null;
  return { x: Math.round(clamp(r.x, 0, 20000)), y: Math.round(clamp(r.y, 0, 20000)) };
}

/**
 * 配置解析：字段级白名单 + 钳制。坏字段回默认，坏条目不整包清空。
 * 输入为 unknown（来自 localStorage / 跨窗载荷），永不抛错。
 */
export function parseAppDockConfig(raw: unknown): AppDockConfig {
  const base = appDockDefaults();
  if (!raw || typeof raw !== "object") return base;
  const r = raw as Record<string, unknown>;
  const num = (v: unknown, d: number, min: number, max: number): number =>
    typeof v === "number" ? clamp(v, min, max) : d;
  return {
    version: 1,
    enabled: r.enabled === true,
    edge: isEdge(r.edge) ? r.edge : base.edge,
    align: isAlign(r.align) ? r.align : base.align,
    offset: num(r.offset, base.offset, 0, 1),
    freePos: parseAppDockPos(r.freePos),
    iconSize: isIconSize(r.iconSize) ? r.iconSize : base.iconSize,
    gap: Math.round(num(r.gap, base.gap, 2, 16)),
    /* 缺省 = 显示（与 APPDOCK_DEFAULTS 一致）；只有显式关掉才隐藏。 */
    showLauncher: r.showLauncher !== false,
    /* 缺省 = 不碰系统任务栏（与 APPDOCK_DEFAULTS 一致）：升级后不得改变
       用户系统里既有的自动隐藏设置。 */
    collapseTaskbar: r.collapseTaskbar === true,
    /* 缺省 = 无底板（与 APPDOCK_DEFAULTS 一致）：只有显式开启玻璃板才渲染。 */
    showBackground: r.showBackground === true,
    material: isMaterial(r.material) ? r.material : base.material,
    tint: num(r.tint, base.tint, 0, 0.3),
    surfaceAlpha: num(r.surfaceAlpha, base.surfaceAlpha, 0.02, 0.2),
    autoHide: r.autoHide === true,
    hideDelayMs: Math.round(num(r.hideDelayMs, base.hideDelayMs, 200, 3000)),
    showRunning: r.showRunning === true,
    refraction: r.refraction !== false,
    hoverAmp: num(r.hoverAmp, base.hoverAmp, 0, 0.6),
    reflect: r.reflect !== false,
    items: parseAppDockItems(r.items)
  };
}

/**
 * 生效材质：选了液态但当前设备不支持快照折射 → 回落磨砂。
 * **只影响渲染，不改用户已存的值**（与字体可用性的提示口径一致）。
 */
export function effectiveMaterial(material: AppDockMaterial, snapshotCapable: boolean): AppDockMaterial {
  return material === "liquid" && !snapshotCapable ? "frosted" : material;
}

/**/
export const MAGNIFY_SPREAD = 3.6;

/**/
export function magnifyFactor(distance: number, iconSize: number, amp: number, spread = MAGNIFY_SPREAD): number {
  if (amp <= 0 || iconSize <= 0) return 0;
  const radius = iconSize * spread;
  const reach = Math.abs(distance) / radius;
  /* 超出半径显式归零：cos² 在端点只是**趋近** 0（浮点会留下 1e-33），
     不截断就会与「超出半径恰好为 0」的断言、以及真机的静态偏移都不符。
     NaN 同样走这条分支（`!(NaN < 1)` 为真）——比先前 clamp 的隐式行为更稳。 */
  if (!(reach < 1)) return 0;
  const c = Math.cos((reach * Math.PI) / 2);
  return c * c;
}

/** 批量算放大系数（centers 为各图标中心相对容器左边的距离）。 */
export function magnifyFactors(
  centers: number[],
  pointerX: number,
  iconSize: number,
  amp: number,
  spread = MAGNIFY_SPREAD
): number[] {
  return centers.map((c) => magnifyFactor(pointerX - c, iconSize, amp, spread));
}

/**
 * 图标总宽是否超出可用宽度（超出时启用横向滚动）。
 *
 * 测的是**内容自然宽**（不用 DOM 测量）：栏体左右内边距 20 + 图标与间距总宽 +
 * `leadWidth`（左端「开始」按钮那一组，已含自身的前后间距），与
 * `viewportWidth - 16`（两侧各留 8px）比。布局单位一致（uiZoom 不影响布局 px），
 * 所以 125% / 150% 缩放下结论不变。
 *
 * `leadWidth` 让调用方把「启动台按钮 + 分隔线」的**实际**宽度传进来：
 * 它不等于一个图标（CSS 里是 `icon × 0.92` + 1px 分隔线 + 两段 gap），
 * 按一个图标估算会在临界情形少算几像素——于是判定“不溢出”、图标被裁掉。
 */
export function dockOverflows(
  count: number,
  iconSize: number,
  gap: number,
  viewportWidth: number,
  leadWidth = 0
): boolean {
  if (count <= 0 || !Number.isFinite(viewportWidth) || viewportWidth <= 0) return false;
  /* 非有限值按 0：`Math.max(0, NaN)` 仍是 NaN，一旦拼进总宽，
     比较结果恒为 false（“永不溢出”），滚动条会静默消失。 */
  const lead = Number.isFinite(leadWidth) ? Math.max(0, leadWidth) : 0;
  const content = count * iconSize + Math.max(0, count - 1) * gap + 20 + lead;
  return content > Math.max(0, viewportWidth - 16);
}

/**
 * Dock 的挂载门控：**仅主屏**。
 *
 * 副屏只要有小组件也会存在同层窗口，不门控就会一屏一条。
 *
 * 编辑模式**不再**是排除条件：编辑时要能拖动摆放 Dock（位置存 `freePos`），
 * 不挂载就没有可拖的对象。编辑工具栏与 Dock 的避让改由渲染层处理
 * （编辑态自动上移一段 + 图标区退出命中）。
 */
export function shouldMountAppDock(primary: boolean): boolean {
  return primary;
}

/** 图标源规范化已收口到 `lib/app-icon`；此处保留 re-export，避免既有导入路径断裂。 */
export { toIconSrc } from "../../lib/app-icon";

/**
 * 运行指示的匹配键：exe 名（去扩展名、小写）+ 标题压紧形式。
 *
 * 为什么要标题：`.lnk` 的文件名与真实进程名经常对不上——`Google Chrome.lnk`
 * 启动的是 `chrome.exe`，只按路径取 stem 永远点不亮。这里把「exe 名」与
 * 「标题去掉空白/括号」都当候选键，再由 `isAppRunning` 做精确 + 子串命中。
 */
export function runningMatchKeys(path: string, label: string): string[] {
  const compact = (s: string) => s.toLowerCase().replace(/[\s._\-()\uFF08\uFF09[\]]+/g, "");
  const base = path.split(/[\\/]/).pop() ?? "";
  const exe = base.replace(/\.(exe|lnk|appref-ms|bat|cmd)$/i, "").toLowerCase();
  return Array.from(new Set([exe, compact(exe), compact(label)].filter((k) => k.length >= 2)));
}

/**
 * 是否认为该条目正在运行。
 *
 * 先精确命中（进程快照里就是这个名字），再退一步做**长度 ≥ 4 的子串**命中：
 * `googlechrome` ⊇ `chrome` 能点亮，而 `code` 这类三字母进程名不参与子串，
 * 避免把 `codeblocks` 之类的无关进程点亮。命中率优先于严格性——错亮一个点
 * 比「开了应用却永远没有指示」更容易被用户接受，且快照本身只用于装饰。
 */
export function isAppRunning(keys: string[], running: ReadonlySet<string>): boolean {
  if (running.size === 0 || keys.length === 0) return false;
  for (const key of keys) {
    if (running.has(key)) return true;
    if (key.length < 4) continue;
    for (const name of running) {
      if (name.length >= 4 && key.includes(name)) return true;
    }
  }
  return false;
}

/** 由路径猜条目类型（拖入时用，Rust 侧 appdock_resolve 会给出更准的结果）。 */
export function guessKind(path: string): AppDockItemKind {
  const p = path.toLowerCase();
  if (/^https?:\/\//.test(p)) return "url";
  if (/\.(exe|lnk|appref-ms|bat|cmd)$/.test(p)) return "app";
  if (/[\\/]$/.test(path)) return "folder";
  if (/\.[a-z0-9]{1,8}$/.test(p)) return "file";
  return "folder";
}
