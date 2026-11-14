/**
 * §4.5 全局快捷键配置的前端侧：动作表、录制解析与查重。
 *
 * 数据表只有一份：`lib/shortcut-catalog.ts` 的 `SHORTCUT_DEFS` /
 * `APP_SHORTCUT_DEFS`。本文件负责从目录**派生**旧表名（`SHORTCUT_ACTIONS` /
 * `DEFAULT_SHORTCUTS` / `SHORTCUT_LABELS` / `APP_SHORTCUT_IDS` /
 * `DEFAULT_APP_SHORTCUTS` / `APP_SHORTCUT_LABELS` / `APP_SHORTCUT_SCOPES` /
 * `APP_SHORTCUT_DESCS`，名字与值都不变）并提供录入解析、归一、查重与窗口内
 * 分发（{@link resolveAppShortcut}）。
 *
 * 组合键字符串与 Rust（global-hotkey 解析器）约定：修饰键在前（大小写不
 * 敏感），主键用 `event.code` 名或简写（`D`/`KeyD`、`1`/`Digit1`、`F9`、
 * `ArrowUp`、`Numpad0`…）。存储/展示用 `Win`，下发 Rust 前换成 `Super`
 * （解析器不识别 `Win` 这个别名）。
 *
 * [TB-TRAY]（F-11）**未绑定**：空串 {@link SHORTCUT_UNBOUND} 表示动作没有组合键
 * （出厂仅 `taskbar:toggle`）。Rust `parse_config` 对无默认键的动作接受空串 =
 * 不注册；`normalizeShortcuts` 的「非空 + 修饰键，否则回默认」对它自然收敛到空串；
 * 查重 / 速查表按空串 = 无键处理。
 */

import {
  APP_SHORTCUT_DEFS,
  SHORTCUT_DEFS,
  appShortcutDef,
  appShortcutIdsForScope,
  isExitEditFallbackKey,
  type AppShortcutId,
  type AppShortcutScope,
  type ShortcutAction
} from "./shortcut-catalog";

/* 目录查询与判定原样透出：消费方（设置页 / 三个分发点）只 import 本文件。 */
export { appShortcutDef, appShortcutIdsForScope, isExitEditFallbackKey };
export type { AppShortcutId, AppShortcutScope, ShortcutAction } from "./shortcut-catalog";

/** 可配置动作 id（与 shortcuts.rs::ACTIONS 一一对应；顺序 = 目录顺序）。 */
export const SHORTCUT_ACTIONS: readonly ShortcutAction[] = SHORTCUT_DEFS.map((d) => d.id);

export type ShortcutConfig = Record<ShortcutAction, string>;

/** 「未绑定」哨兵：动作没有组合键（不注册全局热键；目录里写作 `defaultAccel: ""`）。 */
export const SHORTCUT_UNBOUND = "";

/** 该组合串是否代表已绑定的组合键（空白 = 未绑定）。 */
export function isShortcutBound(accel: string): boolean {
  return accel.trim() !== SHORTCUT_UNBOUND;
}

/**
 * 默认组合 = 历史固定值（shortcuts.rs::default_config 的前端镜像；由目录派生）。
 * 键序与 SHORTCUT_ACTIONS 一致：目录顺序即设置页展示顺序。
 */
export const DEFAULT_SHORTCUTS: ShortcutConfig = Object.fromEntries(
  SHORTCUT_DEFS.map((d) => [d.id, d.defaultAccel] as const)
) as ShortcutConfig;

/** 设置页展示标签（i18n 键；由目录派生）。 */
export const SHORTCUT_LABELS: Record<ShortcutAction, string> = Object.fromEntries(
  SHORTCUT_DEFS.map((d) => [d.id, d.label] as const)
) as Record<ShortcutAction, string>;

/** 按下这些键本身不构成组合（等待主键）。 */
const MODIFIER_KEYS = new Set([
  "Control",
  "Shift",
  "Alt",
  "Meta",
  "AltGraph",
  "CapsLock",
  "NumLock",
  "ScrollLock",
  "Fn",
  "Dead"
]);

/** event.code → 组合键主键名（可读且 Rust 解析器可识别）。 */
export function keyNameFromCode(code: string): string {
  const letter = /^Key([A-Z])$/.exec(code);
  if (letter) return letter[1];
  const digit = /^Digit(\d)$/.exec(code);
  if (digit) return digit[1];
  return code; // Space/F1/ArrowUp/Numpad0/Minus… 解析器按原名识别
}

/**
 * 从 keydown 事件构造组合键字符串（如 `Ctrl+Alt+D`）。
 * 纯修饰键（含左右修饰键的 code）与无 code 的按键返回 null——录制器继续
 * 等待主键；Escape/取消由调用方在调用前自行处理。
 */
export function acceleratorFromEvent(e: {
  code: string;
  key: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
}): string | null {
  if (!e.code || MODIFIER_KEYS.has(e.key)) return null;
  if (/^(Control|Shift|Alt|Meta|OS)(Left|Right)$/.test(e.code)) return null;
  const mods: string[] = [];
  if (e.ctrlKey) mods.push("Ctrl");
  if (e.altKey) mods.push("Alt");
  if (e.shiftKey) mods.push("Shift");
  if (e.metaKey) mods.push("Win");
  return [...mods, keyNameFromCode(e.code)].join("+");
}

/** 修饰键别名归一（解析器同义词折叠到同一写法）。 */
function normalizeMod(mod: string): string {
  const up = mod.toUpperCase();
  if (up === "CONTROL" || up === "CTRL") return "CTRL";
  if (up === "OPTION") return "ALT";
  if (up === "SUPER" || up === "META" || up === "CMD" || up === "COMMAND" || up === "WIN") return "WIN";
  if (up === "SHIFT") return "SHIFT";
  return up;
}

/**
 * 规范化比较键：修饰键排序折叠同义词、主键取 code 简写大写。
 * `Ctrl+Alt+D` ≡ `control+alt+KeyD` ≡ `ALT+CTRL+KeyD`。
 */
export function normalizeAccelerator(accel: string): string {
  const parts = accel
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return "";
  const key = keyNameFromCode(parts[parts.length - 1]).toUpperCase();
  const mods = parts.slice(0, -1).map(normalizeMod).sort();
  return [...mods, key].join("+");
}

/** 是否带至少一个修饰键（无修饰的全局热键会系统级吞键，Rust 侧也拒绝）。 */
export function hasModifier(accel: string): boolean {
  return accel.split("+").filter((p) => p.trim()).length >= 2;
}

/** 在整表内查重：返回与 accel 等价的其他动作 id（含自身则跳过），无则 null。 */
export function findDuplicate(shortcuts: Record<string, string>, action: string, accel: string): string | null {
  const target = normalizeAccelerator(accel);
  if (!target) return null;
  for (const [a, v] of Object.entries(shortcuts)) {
    if (a !== action && normalizeAccelerator(v) === target) return a;
  }
  return null;
}

/** 下发 Rust 前的别名转换：存储用 `Win`，解析器只认 `Super`。 */
export function toRustAccelerator(accel: string): string {
  return accel
    .split("+")
    .map((p) => (p.trim() === "Win" ? "Super" : p.trim()))
    .join("+");
}

/* ------------------------------------------------------------------ *
 * 应用内快捷键（窗口内 keydown，不经 Rust 全局注册）：
 * 与全局动作一样「有无（enabled）+ 键位（accel）」皆可配；不要求修饰键
 * （Esc 这类单键在窗口内是安全的，不会系统级吞键）。
 * 表本身（id / 出厂键位 / 标签 / 作用域 / 说明 / 视图槽位）见
 * lib/shortcut-catalog.ts::APP_SHORTCUT_DEFS，下面全部由它派生。
 * ------------------------------------------------------------------ */

/** 稳定的 id 迭代顺序（UI 行序 = 目录顺序）。 */
export const APP_SHORTCUT_IDS: readonly AppShortcutId[] = APP_SHORTCUT_DEFS.map((d) => d.id);

type AppShortcutEntry = { enabled: boolean; accel: string };
export type AppShortcutConfig = Record<AppShortcutId, AppShortcutEntry>;

/** 默认键位 = 历史硬编码值（改动前用户已习惯的组合；出厂全部启用）。 */
export const DEFAULT_APP_SHORTCUTS: AppShortcutConfig = Object.fromEntries(
  APP_SHORTCUT_DEFS.map((d) => [d.id, { enabled: true, accel: d.defaultAccel }] as const)
) as AppShortcutConfig;

/** 应用内快捷键展示标签（i18n 键；由目录派生）。 */
export const APP_SHORTCUT_LABELS: Record<AppShortcutId, string> = Object.fromEntries(
  APP_SHORTCUT_DEFS.map((d) => [d.id, d.label] as const)
) as Record<AppShortcutId, string>;

/**
 * 快捷键生效的窗口作用域：查重只在同作用域内进行——palette（主窗口）与
 * settings-search（设置窗口）默认同为 Ctrl+K，但永不在同一个窗口里触发，不算冲突。
 */
export const APP_SHORTCUT_SCOPES: Record<AppShortcutId, AppShortcutScope> = Object.fromEntries(
  APP_SHORTCUT_DEFS.map((d) => [d.id, d.scope] as const)
) as Record<AppShortcutId, AppShortcutScope>;

/** 应用内快捷键的一句话说明（i18n 键；由目录派生）。 */
export const APP_SHORTCUT_DESCS: Record<AppShortcutId, string> = Object.fromEntries(
  APP_SHORTCUT_DEFS.map((d) => [d.id, d.desc ?? ""] as const)
) as Record<AppShortcutId, string>;

/** 逐条归一：id 齐全、enabled 布尔、accel 非空字符串（窗口内允许单键，如 Escape）。 */
export function normalizeAppShortcuts(v: unknown): AppShortcutConfig {
  const src = typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  const out = {} as AppShortcutConfig;
  for (const id of APP_SHORTCUT_IDS) {
    const raw = src[id];
    const def = DEFAULT_APP_SHORTCUTS[id];
    out[id] =
      typeof raw === "object" && raw !== null
        ? {
            enabled:
              typeof (raw as AppShortcutEntry).enabled === "boolean" ? (raw as AppShortcutEntry).enabled : def.enabled,
            accel:
              typeof (raw as AppShortcutEntry).accel === "string" && (raw as AppShortcutEntry).accel.trim() !== ""
                ? (raw as AppShortcutEntry).accel.trim()
                : def.accel
          }
        : { ...def };
  }
  return out;
}

/** keydown 事件里分发需要的字段（KeyboardEvent 天然满足，测试可直接构造）。 */
type ShortcutKeyEvent = {
  key: string;
  code: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
};

/**
 * keydown 事件是否命中应用内组合键（如 `Ctrl+K` / `Escape`）。
 * 修饰键按「严格相等」比较（Ctrl+K 不命中 Ctrl+Alt+K），主键同时比对
 * event.code 派生名与 event.key（数字 / 字母 / 命名键都覆盖）。
 */
function appAccelMatches(accel: string, e: ShortcutKeyEvent): boolean {
  const norm = normalizeAccelerator(accel);
  if (!norm) return false;
  const parts = norm.split("+");
  const key = parts[parts.length - 1];
  const mods = new Set(parts.slice(0, -1));
  if (mods.has("CTRL") !== e.ctrlKey) return false;
  if (mods.has("ALT") !== e.altKey) return false;
  if (mods.has("SHIFT") !== e.shiftKey) return false;
  if (mods.has("WIN") !== e.metaKey) return false;
  return keyNameFromCode(e.code).toUpperCase() === key || e.key.toUpperCase() === key;
}

/**
 * 窗口内分发的唯一入口：按作用域扫目录，返回「目录顺序里第一条启用且命中键位」
 * 的动作 id（无命中 null）。
 *
 * 此前三个 keydown 分发点各自硬编码 id 子集（WidgetCanvas 的 view-1..3、
 * CommandPalette 的 palette、SettingsView 的 settings-search）：新增动作容易
 * 漏接，同一窗口两处也可能对同一组合键同时响应。现在统一走这条扫描——
 * 调用方只判断「赢家是不是我这个动作」；同作用域内两条动作撞键时靠前者生效，
 * 与设置页「前者与后者键位相同，后者不生效」的提示同一口径。
 */
export function resolveAppShortcut(
  cfg: AppShortcutConfig,
  scope: AppShortcutScope,
  e: ShortcutKeyEvent
): AppShortcutId | null {
  for (const id of appShortcutIdsForScope(scope)) {
    const entry = cfg[id];
    if (entry?.enabled && appAccelMatches(entry.accel, e)) return id;
  }
  return null;
}
