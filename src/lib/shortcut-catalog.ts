/**
 * 快捷键目录（单一事实源）：全局动作与应用内动作各一张表，一条记录说清
 * 「id / 出厂键位 / 展示标签 / 生效作用域 / 一句话说明 / 同一意图的命令 id」。
 *
 * 此前同一份数据散在八张逐键表里（`SHORTCUT_ACTIONS` / `DEFAULT_SHORTCUTS` /
 * `SHORTCUT_LABELS` / `APP_SHORTCUT_IDS` / `DEFAULT_APP_SHORTCUTS` /
 * `APP_SHORTCUT_LABELS` / `APP_SHORTCUT_SCOPES` / `APP_SHORTCUT_DESCS`）：加一个
 * 动作要改八处，漏一处就是静默漂移；运行期的三个窗口内分发点
 * （WidgetCanvas 切视图 / CommandPalette 呼出面板 / SettingsView 聚焦搜索）
 * 还各自硬编码 id 子集，新动作容易漏接，同一窗口两处也可能同时响应。
 * 现在表只这一份：`lib/shortcuts.ts` 从它派生全部旧导出（名字与值都不变，
 * 消费方无需改动），分发统一走 {@link appShortcutIdsForScope} 与
 * `resolveAppShortcut`（shortcuts.ts：按作用域扫描、目录顺序首个命中）。
 *
 * 纯数据 + 纯函数：不 import store / 组件，任何窗口与纯函数测试都能安全引用。
 */

/** 组合键的生效范围：global = 系统级（经 Rust 注册热键）；main / settings = 窗口内 keydown。 */
type ShortcutScope = "global" | "main" | "settings";

/** 应用内动作的作用域（global 动作不进应用内表）。 */
export type AppShortcutScope = Exclude<ShortcutScope, "global">;

/** 目录条目。 */
export type ShortcutDef<Id extends string = string> = {
  id: Id;
  /** 出厂组合键；空串 = 出厂未绑定（用户自行录制，不注册全局热键）。 */
  defaultAccel: string;
  /** 设置页展示标签（i18n 键）。 */
  label: string;
  scope: ShortcutScope;
  /** 设置页副标题（i18n 键）：应用内动作用它写清「哪个窗口里干什么」。 */
  desc?: string;
  /**
   * 同一意图的命令面板条目 id（`lib/commands.buildCommands`）：只做 id 对齐，
   * 不合并执行逻辑——快捷键走系统级/窗口级分派，命令面板走界面动作。
   */
  commandId?: string;
  /** 视图槽位（0 基）：命中即切到 `widget.views[slot]`；只有切视图的动作带它。 */
  viewSlot?: number;
};

/**
 * 全局动作目录（顺序 = 设置页展示顺序 = `shortcuts.rs::ACTIONS` 顺序，
 * 由 `scripts/check-shortcut-registry.mjs` 与 Rust 侧对账）。
 */
export const SHORTCUT_DEFS = [
  {
    id: "toggle-pomodoro",
    defaultAccel: "Ctrl+Alt+Space",
    label: "开始 / 暂停专注",
    scope: "global",
    commandId: "pomodoro"
  },
  { id: "toggle-layer", defaultAccel: "Ctrl+Alt+D", label: "显示 / 隐藏小组件", scope: "global" },
  { id: "toggle-edit", defaultAccel: "Ctrl+Alt+E", label: "切换编辑模式", scope: "global", commandId: "edit-mode" },
  { id: "show-settings", defaultAccel: "Ctrl+Alt+S", label: "打开设置", scope: "global", commandId: "settings" },
  { id: "new-task", defaultAccel: "Ctrl+Alt+N", label: "新建任务", scope: "global" },
  { id: "quick-note", defaultAccel: "Ctrl+Alt+Q", label: "全局速记", scope: "global" },
  // 标签不叫「命令面板」：速查表有同名分区标题，行标签重名会让按文本定位的
  // 测试/辅助技术命中两处。
  { id: "toggle-palette", defaultAccel: "Ctrl+Alt+K", label: "呼出命令面板", scope: "global" },
  // 灵动岛（F-10）：标签同样避开「灵动岛」「灵动岛面板」这两个既有 UI 标题。
  { id: "toggle-dock", defaultAccel: "Ctrl+Alt+I", label: "显隐灵动岛", scope: "global" },
  { id: "open-dock-panel", defaultAccel: "Ctrl+Alt+O", label: "打开灵动岛面板", scope: "global" },
  // 启动台：Launcher 的首字母，与 Dock 栏「开始」按钮同入口；标签避开既有
  // 「启动」相关文案，避免按文本定位的测试/AT 歧义。
  { id: "open-launcher", defaultAccel: "Ctrl+Alt+L", label: "打开应用启动台", scope: "global" },
  //
  { id: "taskbar:toggle", defaultAccel: "", label: "开关任务栏外观", scope: "global" },
  { id: "taskbar:reset-state", defaultAccel: "Ctrl+Alt+Shift+F1", label: "重置任务栏状态", scope: "global" },
  //
  { id: "screenshot", defaultAccel: "Ctrl+Alt+X", label: "截图", scope: "global", commandId: "screenshot" },
  //
  {
    id: "win-topmost",
    defaultAccel: "",
    label: "前台窗口置顶切换",
    scope: "global",
    commandId: "win-topmost"
  },
  {
    id: "win-opacity-up",
    defaultAccel: "",
    label: "前台窗口透明度 +",
    scope: "global",
    commandId: "win-opacity-up"
  },
  {
    id: "win-opacity-down",
    defaultAccel: "",
    label: "前台窗口透明度 -",
    scope: "global",
    commandId: "win-opacity-down"
  },
  { id: "win-center", defaultAccel: "", label: "前台窗口居中", scope: "global", commandId: "win-center" },
  {
    id: "win-snap-left",
    defaultAccel: "",
    label: "前台窗口贴左半屏",
    scope: "global",
    commandId: "win-snap-left"
  },
  {
    id: "win-snap-right",
    defaultAccel: "",
    label: "前台窗口贴右半屏",
    scope: "global",
    commandId: "win-snap-right"
  },
  {
    id: "vd-move-left",
    defaultAccel: "",
    label: "前台窗口移到上一虚拟桌面",
    scope: "global",
    commandId: "vd-move-left"
  },
  {
    id: "vd-move-right",
    defaultAccel: "",
    label: "前台窗口移到下一虚拟桌面",
    scope: "global",
    commandId: "vd-move-right"
  },
  { id: "sys-proxy", defaultAccel: "", label: "切换系统代理", scope: "global", commandId: "sys-proxy" },
  { id: "sys-contrast", defaultAccel: "", label: "切换高对比度", scope: "global", commandId: "sys-contrast" }
] as const satisfies readonly ShortcutDef[];

/** 全局动作 id（与 `shortcuts.rs::ACTIONS` 一一对应；顺序 = 目录顺序）。 */
export type ShortcutAction = (typeof SHORTCUT_DEFS)[number]["id"];

/**
 * 应用内动作目录（窗口内 keydown，不经 Rust 全局注册）：与全局动作一样
 * 「有无（enabled）+ 键位（accel）」皆可配；不要求修饰键（Esc 这类单键在
 * 窗口内是安全的，不会系统级吞键）。顺序 = 设置页行序 = 分发扫描顺序。
 */
export const APP_SHORTCUT_DEFS = [
  {
    id: "view-1",
    defaultAccel: "Ctrl+1",
    label: "切换到视图 1",
    scope: "main",
    desc: "主窗口内切到第一个视图",
    viewSlot: 0
  },
  {
    id: "view-2",
    defaultAccel: "Ctrl+2",
    label: "切换到视图 2",
    scope: "main",
    desc: "主窗口内切到第二个视图",
    viewSlot: 1
  },
  {
    id: "view-3",
    defaultAccel: "Ctrl+3",
    label: "切换到视图 3",
    scope: "main",
    desc: "主窗口内切到第三个视图",
    viewSlot: 2
  },
  {
    id: "palette",
    defaultAccel: "Ctrl+K",
    label: "呼出命令面板",
    scope: "main",
    /* J-3：两键默认同为 Ctrl+K 但分属两个窗口——用户在设置页看到「呼出命令
       面板: Ctrl+K」却在设置窗内按出搜索框，误以为文案失实。描述里把
       「另一窗口内同键干什么」写明，归属可预测。 */
    desc: "桌面小组件层呼出 / 收起命令面板；设置窗口内同一按键改为聚焦设置搜索"
  },
  {
    id: "settings-search",
    defaultAccel: "Ctrl+K",
    label: "聚焦设置搜索",
    scope: "settings",
    desc: "设置窗口内聚焦搜索框；桌面小组件层同一按键改为呼出命令面板"
  },
  {
    id: "exit-edit",
    defaultAccel: "Escape",
    label: "退出编辑模式",
    scope: "main",
    desc: "编辑模式下的兜底退出",
    /* 与命令面板 `edit-mode` 同一意图（进/出编辑模式），只对齐 id：命令是
       切换语义，这里是「只退不进」的兜底出口，执行逻辑不合并。 */
    commandId: "edit-mode"
  }
] as const satisfies readonly ShortcutDef[];

/** 应用内动作 id（顺序 = 目录顺序 = 设置页行序）。 */
export type AppShortcutId = (typeof APP_SHORTCUT_DEFS)[number]["id"];

const APP_DEFS_BY_ID = new Map<string, ShortcutDef>(APP_SHORTCUT_DEFS.map((d) => [d.id, d] as const));

/** 目录条目查询（id 由 {@link AppShortcutId} 收窄，条目必然存在）。 */
export function appShortcutDef(id: AppShortcutId): ShortcutDef<AppShortcutId> {
  return APP_DEFS_BY_ID.get(id) as ShortcutDef<AppShortcutId>;
}

/* 作用域 → id 列表：模块加载时算一次。运行期分发只认这一份，
   三个窗口不再各自硬编码 ["view-1","view-2","view-3"] / "palette" 之类子集。 */
const IDS_BY_SCOPE = {
  main: APP_SHORTCUT_DEFS.filter((d) => d.scope === "main").map((d) => d.id),
  settings: APP_SHORTCUT_DEFS.filter((d) => d.scope === "settings").map((d) => d.id)
} as const satisfies Record<AppShortcutScope, readonly AppShortcutId[]>;

/** 某作用域的 id 列表（目录顺序）：运行期分发的唯一来源。 */
export function appShortcutIdsForScope(scope: AppShortcutScope): readonly AppShortcutId[] {
  return IDS_BY_SCOPE[scope];
}

/** 组合键串的主键名（`Ctrl+Alt+D` → `D`，`Escape` → `Escape`；统一大写）。 */
function primaryKeyName(accel: string): string {
  const parts = accel
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1].toUpperCase() : "";
}

/**
 * exit-edit 的兜底主键判定：主键等于目录为该动作登记的键位（Escape）即命中，
 * 修饰键不参与比较。弹层 / 组件侧栏的逐层收起都认这条判定——即使 exit-edit
 * 被改绑或停用，Esc 仍要能收面板（与改动前手写的 `e.key === "Escape"` 等价）。
 */
export function isExitEditFallbackKey(e: { key: string }): boolean {
  const key = primaryKeyName(appShortcutDef("exit-edit").defaultAccel);
  return key !== "" && e.key.toUpperCase() === key;
}
