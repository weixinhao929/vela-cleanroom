import { create } from "zustand";
import { PRESETS, resolveEffectiveTokens, FX_EFFECT_IDS } from "../lib/theme-engine";
import type { ThemeExtra, FxEffectId } from "../lib/theme-engine";
import { DEFAULT_CUSTOM_EASE, sanitizeBezier, type BezierPoints } from "../lib/bezier";
import { normalizeAutomationRules, type AutomationRule } from "../domain/automation";
import type { VirtualMidnightHour } from "../domain/analytics";
import type { EventSoundId, TickSoundId } from "../lib/chimes";
import {
  DEFAULT_APP_SHORTCUTS,
  DEFAULT_SHORTCUTS,
  SHORTCUT_ACTIONS,
  SHORTCUT_UNBOUND,
  hasModifier,
  normalizeAccelerator,
  normalizeAppShortcuts,
  type AppShortcutConfig,
  type AppShortcutId,
  type ShortcutAction,
  type ShortcutConfig
} from "../lib/shortcuts";
import { logCrash } from "../lib/crash-log";
import { pickSettingsFields, SETTINGS_PERSIST_FIELDS } from "../domain/settings-schema";
import { appearanceScopeForWindow } from "../lib/appearance-scope";
import { applyAppearanceState } from "../lib/appearance";

/**
 * 设置 store（zustand + subscribeWithSelector）。
 *
 * 职责：外观（2 主题预设 × 明暗模式/主色/圆角/模糊/缩放/字体）、通用行为、动效
 * 环境、通知来源、专注模式等全部用户偏好的唯一事实来源。任何变更经
 * sanitize → lib/appearance（唯一外观写入端，写 CSS 变量/data-*）→ 350ms
 * 防抖双后端落盘（localStorage + SQLite 镜像）；跨窗口由 cross-window.ts
 * 订阅广播。持久化闸门挂起期间跳过落盘（恢复备份 ack 协议）。
 */

/* C4：`applySettings` 仍从这里透出（测试与少量旧调用点用引擎签名直调），
   但本 store 自身不再调用它——外观写入一律经 lib/appearance 的
   applyAppearanceState / applyAppearance，作用域解析只在一处。 */
export {
  applySettings,
  cancelDeferNextThemeApply,
  deferNextThemeApply,
  PRESETS,
  PRESET_NAMES,
  FX_EFFECT_IDS
} from "../lib/theme-engine";
export type { PresetTokens, FxEffectId } from "../lib/theme-engine";

/**
 * 从完整设置态提取主题引擎所需的动效环境。
 * 调用点显式传参，主题引擎不再反读全局 store（依赖注入，便于测试）。
 *
 * **单点口径（P1-04）**：任何窗口要跑主题引擎，动效环境一律从这里取，不要
 * 手写对象——此前 `SettingsSync`/`FloatingThemeSync` 各手写一份 9 字段并漏了
 * `lowPowerMotion`，导致「低功耗动效」开关显示关、CSS 实际全开。
 * 新增 `ThemeExtra` 字段只改这里（settings-store.test.ts 有穷举断言）。
 *
 * @param s - 设置态的 extra/general 切片。
 * @returns {@link ThemeExtra} 快照。O(1)。
 */
export function themeEnvOf(s: Pick<SettingsState, "extra" | "general">): ThemeExtra {
  return {
    enableAnimations: s.extra.enableAnimations,
    animationMode: s.extra.animationMode,
    animationDuration: s.extra.animationDuration,
    animationSpeed: s.extra.animationSpeed,
    fxToggles: s.extra.fxToggles,
    widgetEntrance: s.extra.widgetEntrance,
    viewTransition: s.extra.viewTransition,
    customEase: s.extra.customEase,
    customEaseEnabled: s.extra.customEaseEnabled,
    // P1-04：低功耗动效是全局设置，缺这一项 = data-low-power-motion 恒 "0"、
    // 四个常驻特效继续全速跑（正是「显示关、实际开」）。
    lowPowerMotion: s.extra.lowPowerMotion
  };
}

/**
 * §4.4 用当前设置态重新跑一遍主题引擎（壁纸派生 token 注入 / 更新后调用）。
 * 设置本身没变，故不落盘、不广播；纯 CSS 变量重写，幂等。
 *
 * C4（外观单一写入端）：本 store 不再直接调 applySettings——作用域解析与
 * 浮窗深浅档覆盖都在 lib/appearance 内部完成（`applyAppearanceState` 显式
 * 收当前 store 现态，不写 store、不触发广播）。
 */
export function reapplyTheme(): void {
  applyAppearanceState(useSettingsStore.getState(), appearanceScopeForWindow());
}
import { subscribeWithSelector } from "zustand/middleware";
import { isTauri } from "../lib/tauri";
import { CORRUPT_QUARANTINE_KEEP, pruneCorruptQuarantineCopies } from "../lib/quarantine-prune";
import { setPopupClickShieldEnabled } from "../lib/click-shield";
import { SETTINGS_KEY } from "../lib/storage-keys";
import { canonicalJson } from "../lib/canonical-json";
import { applyPrefsPatch, isEmptyPrefsPatch } from "../lib/prefs/patch";
import { createPrefsWriter } from "../lib/prefs/writer";
import type { PrefsPatch } from "../lib/prefs/types";

export type ThemePreset = "default" | "retro" | "custom";
export type ThemeMode = "system" | "dark" | "light";

/** 自定义主题的单档配色：底色 + 文字色（其余 token 由引擎派生）。 */
export interface CustomThemePair {
  bg: string;
  ink: string;
}
/** 自定义主题的深 / 浅两档配色。 */
export interface CustomThemeColors {
  dark: CustomThemePair;
  light: CustomThemePair;
}

/**
 * 旧版预设 → 现主题的迁移表：午夜 / 日光 / 玻璃 → 默认（暗档取午夜、
 * 亮档取日光），终端 / 纸张 → retro（显示名「终端」：暗档荧光终端、亮档暖纸陶土）。
 * 旧快照 / DB 镜像里的 preset 字段在 sanitize 时无损映射，主色与玻璃色保留。
 * （自定义已重新成为一等预设：preset = "custom" 直接命中 PRESETS，不再迁移。）
 */
const PRESET_MIGRATION: Record<string, ThemePreset> = {
  default: "default",
  midnight: "default",
  daylight: "default",
  glass: "default",
  retro: "retro",
  terminal: "retro",
  paper: "retro"
};

/** 壁纸「最近使用」缓存条数（对齐 Windows 个性化背景的 5 张最近图像）。 */
export const RECENT_WALLPAPERS_MAX = 5;

/** 自定义主题的出厂配色（取 PRESETS.custom 种子色板；用户改色后存 customColors）。 */
export const DEFAULT_CUSTOM_COLORS: CustomThemeColors = {
  dark: { bg: PRESETS.custom.dark.bg, ink: PRESETS.custom.dark.ink },
  light: { bg: PRESETS.custom.light.bg, ink: PRESETS.custom.light.ink }
};

/**
 * 主题颜色归一化（customColors 各档与 primaryColor 共用）：3/4/6/8 位 hex
 * 与 rgb()/rgba() 一律转小写 #rrggbb（alpha 通道丢弃——主题种子色半透明
 * 无语义）。收口原因：isValidColorValue 放行的 rgb()/4/8 位 hex 会让下游
 * 派生链路（deriveCustomTokens / luminance / deriveAccent2 / mixHex，只认
 * #rrggbb）静默失效——luminance 对非法输入回 0.5，浅色被恒判为暗色档，
 * 明暗极性整体错位；input[type=color] 对非 7 位值回显黑。无法解析返回
 * null（调用方回退出厂值）。
 */
export function normalizeHexColor6(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim().toLowerCase();
  const toHex2 = (n: number) =>
    Number.isFinite(n)
      ? Math.max(0, Math.min(255, Math.round(n)))
          .toString(16)
          .padStart(2, "0")
      : null;
  if (s.startsWith("#")) {
    const h = s.slice(1);
    if (!/^[0-9a-f]+$/.test(h)) return null;
    if (h.length === 3 || h.length === 4) return `#${h[0]}${h[0]}${h[1]}${h[1]}${h[2]}${h[2]}`;
    if (h.length === 6) return `#${h}`;
    if (h.length === 8) return `#${h.slice(0, 6)}`;
    return null;
  }
  if (s.startsWith("rgb(") || s.startsWith("rgba(")) {
    const inner = s.slice(s.indexOf("(") + 1, s.lastIndexOf(")"));
    const parts = inner.split(/[^0-9.%]+/).filter(Boolean);
    if (parts.length < 3) return null;
    const chan = parts.slice(0, 3).map((p) => toHex2(p.endsWith("%") ? (parseFloat(p) / 100) * 255 : parseFloat(p)));
    if (chan.some((c) => c === null)) return null;
    return `#${chan[0]}${chan[1]}${chan[2]}`;
  }
  return null;
}

/** 自定义主题配色清洗：非白名单颜色值回退出厂值，形状缺省补齐。P2-2：口径
 * 与 setCustomColors setter 同源（normalizeHexColor6，收 3/4/6/8 位 hex 与
 * rgb/rgba，一律归一为 #rrggbb）——此前仅认 ^#rrggbb$，setter 放行的 "#fff"
 * 等短 hex 会在下次启动被这里重置回出厂色（两级口径不一致的静默回档）。 */
function sanitizeCustomColors(v: unknown): CustomThemeColors {
  const pair = (p: unknown, fb: CustomThemePair): CustomThemePair => {
    const o = typeof p === "object" && p !== null ? (p as Record<string, unknown>) : {};
    return {
      bg: normalizeHexColor6(o.bg) ?? fb.bg,
      ink: normalizeHexColor6(o.ink) ?? fb.ink
    };
  };
  const c = typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
  return {
    dark: pair(c.dark, DEFAULT_CUSTOM_COLORS.dark),
    light: pair(c.light, DEFAULT_CUSTOM_COLORS.light)
  };
}

/** §4.10 剪贴板历史隐私开关（GeneralPage 隐私区）。Rust 监听线程每次捕获前
 *  从 SQLite 镜像 `app:settings:v1` 读 `general.clipboard`，因此字段名即
 *  线协议：改名必须同步 clipboard.rs 的 parse_clip_config。 */
export type ClipboardPrivacySettings = {
  /** 总开关：关闭后不再记录任何剪贴板内容（已有历史保留，可手动清空）。 */
  enabled: boolean;
  /** 记录图片（截图等）：转存本地 clip 目录；关闭后只记文本。 */
  captureImages: boolean;
  /**/
  captureFiles: boolean;
  /** 记录复制时的来源进程名（默认关，隐私保守项）。 */
  recordSource: boolean;
  /** 一.4 复制纯链接时在灵动岛弹「链接快开」接管条（Rust parse_clip_config
   *  同名字段 linkPopup，默认开）。 */
  linkPopup: boolean;
};

const DEFAULT_CLIPBOARD_PRIVACY: ClipboardPrivacySettings = {
  enabled: true,
  captureImages: true,
  captureFiles: true,
  recordSource: false,
  linkPopup: true
};

/* R2-8（2026-11-07 架构审查 #8）：任务栏切片的类型、默认值、归一与逐显示器覆盖
   全部移入 `lib/taskbar/slice`。此前它们劈成两半（类型在 lib/taskbar-config，
   归一在这里），中间垫了 21 个名字的 import + re-export 中转。

   这里做**显式**再导出而不是 `export *`：后者会让导出面门禁的「零提及 =
   零消费者」前提失真（门禁直接判红，见 lint:exports）。逐名列出也顺便把
   「本文件对外承诺什么」写死在这里——新增切片导出要同步这一行。 */
export {
  TASKBAR_ACCENTS,
  TASKBAR_MATCH_TYPES,
  TASKBAR_MAX_IGNORED_PER_KIND,
  TASKBAR_MAX_MONITOR_OVERRIDES,
  TASKBAR_MAX_RULES_PER_STATE,
  TASKBAR_STATE_KEYS,
  DEFAULT_TASKBAR,
  DEFAULT_TASKBAR_APPEARANCE,
  defaultTaskbarSettings,
  defaultTaskbarStates,
  normalizeTaskbar,
  normalizeTaskbarColor,
  taskbarOverriddenKeys,
  taskbarSlotKey,
  taskbarViewForSlot,
  withTaskbarOverride
} from "../lib/taskbar/slice";
export type {
  TaskbarAccent,
  TaskbarAppearance,
  TaskbarIgnoredWindows,
  TaskbarMatchType,
  TaskbarOverrideKey,
  TaskbarOverridePatch,
  TaskbarRule,
  TaskbarRules,
  TaskbarSettings,
  TaskbarStateAppearance,
  TaskbarStateKey
} from "../lib/taskbar/slice";
/* 再导出不引入作用域——本文件内部用到的符号仍要单独 import。 */
import {
  defaultTaskbarSettings,
  normalizeTaskbar,
  withTaskbarOverride,
  type TaskbarOverridePatch,
  type TaskbarSettings
} from "../lib/taskbar/slice";

export type GeneralSettings = {
  language: string;
  launchOnStartup: boolean;
  showDesktopIcons: boolean;
  pauseDuringGaming: boolean;
  /**/
  desktopDoubleClick: boolean;
  /** §4.6 空闲打断：无键鼠输入 ≥5 分钟自动暂停专注，回来自动恢复（默认保守关闭）。 */
  pauseWhenIdle: boolean;
  reduceEffects: boolean;
  /** §4.10 剪贴板历史隐私开关。 */
  clipboard: ClipboardPrivacySettings;
  /** [TB-CORE] 任务栏自定义（线协议同构 Rust taskbar/mod.rs）。 */
  taskbar: TaskbarSettings;
  /** W-131 媒体监控行为（正在播放/SMTC watcher；变更单向推送到 Rust）。 */
  media: MediaBehaviorSettings;
  /**/
  superPanel: { enabled: boolean; durationMs: number };
  /**/
  doubleTapSummon: { enabled: boolean; key: "ctrl" | "alt" };
  /**/
  hotkeyBlacklist: string[];
};

/**/
export type MediaBehaviorSettings = {
  /** 某播放源开播时自动暂停其余在播播放源（后来者胜）。 */
  pauseOthers: boolean;
  /** 会话黑名单（AUMID 精确匹配）：不参与自动选择、选择器里进「已隐藏」区。 */
  blockedSessions: string[];
  /**/
  focusPause: boolean;
};

export type AnimationSpeed = "slow" | "normal" | "fast";
/**/
export type AnimationMode = "enhanced" | "standard" | "reduced";
/** How widgets animate in when they are added / a view loads. */
export type WidgetEntrance = "fade" | "scale" | "none";
/** How the canvas animates when switching between Home / Work / Focus. */
export type ViewTransition = "slide" | "fade" | "none";

/** 空表共享常量（默认全开态）：sanitize 每次写 extra 都会跑 normalizeFxToggles，
 *  若每次都新建 {}，SettingsSync 的 useShallow 浅比较会看到引用变化——改任何
 *  无关设置（toast / 连接等）都触发一次 applySettings 全量重放（60+ CSS 变量
 *  + Rust invoke）。空结果（绝大多数写入）返回同一引用，浅比较持平即跳过。 */
const FX_TOGGLES_EMPTY: Partial<Record<FxEffectId, boolean>> = {};

/* 单元素缓存（memoize-1）：非空表同样保持引用稳定——用户关过特效后，改无关
 * 设置时 sanitize 的输入仍是 store 现值（引用不变），命中缓存返回上次输出，
 * 字段级浅比较不误触发；真正的开关翻转（toggleFx 展开新对象）输入引用必变，
 * 缓存失效重建。 */
let fxTogglesCacheIn: unknown = null;
let fxTogglesCacheOut: Partial<Record<FxEffectId, boolean>> = FX_TOGGLES_EMPTY;

/** 清洗特效开关表：只保留已知 id 的布尔值，其余丢弃（防脏数据膨胀）。 */
function normalizeFxToggles(v: unknown): Partial<Record<FxEffectId, boolean>> {
  if (v === fxTogglesCacheIn) return fxTogglesCacheOut;
  let out: Partial<Record<FxEffectId, boolean>> = FX_TOGGLES_EMPTY;
  if (typeof v === "object" && v !== null && !Array.isArray(v)) {
    const src = v as Record<string, unknown>;
    const built: Partial<Record<FxEffectId, boolean>> = {};
    let any = false;
    for (const id of FX_EFFECT_IDS) {
      if (typeof src[id] === "boolean") {
        built[id] = src[id] as boolean;
        any = true;
      }
    }
    if (any) out = built;
  }
  fxTogglesCacheIn = v;
  fxTogglesCacheOut = out;
  return out;
}

/** 专注沉浸模式强度（I5）：off=无 / light=番茄钟卡片沉浸（当前行为）/
 *  medium=隐藏其他小组件 / deep=隐藏+锁定交互。 */
export type FocusMode = "off" | "light" | "medium" | "deep";

/** Appearance-independent animation & connection settings. */
/** 天气附加城市。 */
export type WeatherCity = { name: string; lat: number; lon: number };

export type ExtraSettings = {
  enableAnimations: boolean;
  animationSpeed: AnimationSpeed;
  animationMode: AnimationMode;
  /** Fine-grained animation duration multiplier in percent (50–200). */
  animationDuration: number;
  /** 各特效独立开关（缺省 = 开启；只存显式覆盖项）。 */
  fxToggles: Partial<Record<FxEffectId, boolean>>;
  widgetEntrance: WidgetEntrance;
  viewTransition: ViewTransition;
  /** B3 自定义缓动曲线控制点（始终为合法曲线，见 lib/bezier sanitizeBezier）。 */
  customEase: BezierPoints;
  /** 是否让小组件入场 / 预览卡改走自定义曲线（--ease-entrance → --ease-custom）。 */
  customEaseEnabled: boolean;
  focusMode: FocusMode;
  /** #70 空视图引导卡（「当前视图还没有小组件」）的显示开关：桌面空白处
   *  右键可切换。关闭后空视图不再显示引导卡（全局偏好，非按视图）。 */
  hideEmptyGuide: boolean;
  /** U-17：编辑模式网格开关（此前是 WidgetCanvas 本地 state，不随会话保留）。 */
  editGrid: boolean;
  weatherCity: string;
  weatherLat: number;
  weatherLon: number;
  /** 附加天气城市（主城市之外可切换的城市列表）。 */
  weatherCities: WeatherCity[];
  /** §4.7 天气 IP 自动定位（ipwho.is，城市级）。默认关：隐私 opt-in，开启后才会发请求。 */
  weatherAutoLocate: boolean;
  networkTimeout: number;
  /**/
  netRateBits: boolean;
  /** W-167 网速显示：简洁模式（1.2M/s，单位紧跟数字）。 */
  netRateCompact: boolean;
  /** W-167 网速显示：隐藏单位（仅数字）。 */
  netRateHideUnit: boolean;
  /** W-167 网速显示：上下行交换（↑在前）。 */
  netSwapUpDown: boolean;
  /** W-170 网速阈值告警（收发合计超阈值时系统通知，滞回防抖）。 */
  netSpeedAlert: boolean;
  /** W-170 网速告警阈值（Mbps）。 */
  netSpeedAlertMbps: number;
  /** W-170 日流量阈值告警（当日收发合计超阈值通知一次）。 */
  netTrafficAlert: boolean;
  /** W-170 日流量告警阈值（GB）。 */
  netTrafficAlertGB: number;
  /**/
  idleDim: boolean;
  /** P2 空闲降玻璃：presence Idle ≥60s 时挂 data-no-glass 总闸（theme-engine
   *  同款全局关闭 backdrop-filter），人不在桌面时 GPU 不再为毛玻璃保留合成
   *  纹理；恢复 active 由 reapplyTheme 重放归位。 */
  idleGlassOff: boolean;
  /** 低功耗动效：长驻呼吸/旋转/脉冲按静态展示（强制 ambientMotion /
   *  ambientGlow / 流光 / 扫光入 data-fx-off，另禁用热核告警与课表 live
   *  脉冲）。入场与交互反馈不变；默认关，保留既有视觉。 */
  lowPowerMotion: boolean;
  /** 首次启动引导是否已完成（完成/跳过均置 true；常规页「新手引导」可重置
   *  重看）。设置窗首启自动弹出由 Rust 侧 boot 哨兵键独立控制——那边管
   *  「弹窗」，这边管「引导层」。 */
  onboarded: boolean;
  /** Root folder the file-browser widget browses (empty = Desktop). */
  fileBrowserRoot: string;
  /** W-093 小组件回收站保留天数（7–90，默认 30），到期自动清除。 */
  recycleRetentionDays: number;
  /** 更新源 JSON 地址（空 = 不检查更新）。JSON: { version, notes, url }。 */
  updateEndpoint: string;
  /**/
  updateArtifact: string;
  /** 打开更新页时自动检查更新。 */
  autoCheckUpdates: boolean;
  /**/
  updateCheckIntervalHours: number;
  /** 上次后台/前台检查的时间戳（ms，0 = 从未）。 */
  updateLastCheckAt: number;
  /** 用户明确跳过的版本（空 = 无；命中则不再提示该版本）。 */
  updateSkipVersion: string;
  /**/
  updateChannel: string;
  /** 用户是否亲手选过通道：false 时通道跟随构建（版本含 -insider 即 Insider）。 */
  updateChannelSetByUser: boolean;
  /**/
  presetGallerySource: string;
  /** 累计专注统计的起始日期（YYYY-MM-DD），null = 从最早记录起。 */
  analyticsStartDate: string | null;
  /**/
  pomodoroAutomation: AutomationRule[];
  /**/
  virtualMidnightHour: VirtualMidnightHour;
  /**/
  antiCapture: boolean;
  /**/
  popupClickShield: boolean;
  /**/
  hudGiveWay: boolean;
  /**/
  dockCoverBg: boolean;
  /**/
  dockFocusBgPath: string;
  /** [INK-DUR]：主题切换水墨晕开时长（ms，300–3000；默认 1400 ≈ 原窗口
   *  自适应中值）。lib/theme-ink 的 durationMs 注入源；只影响播放时长，
   *  武装 / defer 接管协议不变。 */
  themeInkDurationMs: number;
};

/** 清洗快捷键表：只留 SHORTCUT_ACTIONS 里的已知动作（含 [HOTKEY] toggle-palette 与
 *  [ISLAND-LINK] toggle-dock / open-dock-panel；旧快照缺键的动作回 DEFAULT_SHORTCUTS，
 *  升级后自动获得 Ctrl+Alt+I / Ctrl+Alt+O 默认值）；逐条要求非空 + 至少一个修饰键 +
 *  互不冲突（等价写法按归一化比较，先到先得），非法/冲突项回退默认值。
 *  默认值之间互不冲突（shortcuts.rs 有同款单测），因此正常数据不会被改写。 */
function normalizeShortcuts(v: unknown): ShortcutConfig {
  const src = typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  const out: ShortcutConfig = { ...DEFAULT_SHORTCUTS };
  const taken = new Set<string>();
  for (const action of SHORTCUT_ACTIONS) {
    const hasValue = Object.prototype.hasOwnProperty.call(src, action);
    const raw = typeof src[action] === "string" ? (src[action] as string).trim() : "";
    /* R10-P3：未绑定标记只认「源值确实是字符串且为空串」。此前非字符串脏值
       （null/数字/对象）也被 raw === "" 命中而被静默解绑且不回默认，违背
       函数头「非法值回退默认值」的承诺。 */
    if (hasValue && typeof src[action] === "string" && raw === SHORTCUT_UNBOUND) {
      out[action] = SHORTCUT_UNBOUND;
      continue;
    }
    const candidate = raw && hasModifier(raw) ? raw : DEFAULT_SHORTCUTS[action];
    const norm = normalizeAccelerator(candidate);
    if (norm && !taken.has(norm)) {
      out[action] = candidate;
      taken.add(norm);
      continue;
    }
    // 候选冲突（用户/导入/远端载荷把别的动作改成了本动作的默认值，绕过了
    // 录制器查重）：回退默认前必须再查重——默认也已被前面的动作占用时置为
    // 未绑定，否则两个动作同键，整表下发 Rust 会注册重复热键。
    const def = DEFAULT_SHORTCUTS[action];
    const defNorm = normalizeAccelerator(def);
    if (defNorm && !taken.has(defNorm)) {
      out[action] = def;
      taken.add(defNorm);
    } else {
      out[action] = SHORTCUT_UNBOUND;
    }
  }
  return out;
}

/** 业务通知来源（F-来源门控）：小组件直连通知的逐源开关键，与
 *  lib/notifications 的 sourceNotify/sourceEnabled 配套。 */
export type NotificationSource =
  "habit" | "calendar" | "timetable" | "countdown" | "email" | "weather" | "bluetooth" | "note" | "app";

export const DEFAULT_NOTIFICATION_SOURCES: Record<NotificationSource, boolean> = {
  habit: true,
  calendar: true,
  timetable: true,
  countdown: true,
  email: true,
  weather: true,
  bluetooth: true,
  note: true,
  app: true
};

/** Notification-area preferences for the pomodoro and todo widgets. */
export type NotificationSettings = {
  pomodoroEnabled: boolean;
  pomodoroSound: boolean;
  pomodoroToast: boolean;
  pomodoroModeSwitch: boolean;
  /**/
  pomodoroFocusEndSound: EventSoundId;
  pomodoroFocusEndVolume: number;
  pomodoroBreakEndSound: EventSoundId;
  pomodoroBreakEndVolume: number;
  pomodoroTickSound: TickSoundId;
  pomodoroTickVolume: number;
  todoEnabled: boolean;
  todoSound: boolean;
  todoToast: boolean;
  todoOverdue: boolean;
  /** F-通知来源门控：小组件直连通知逐源开关（缺省 true，向后兼容）。 */
  sources: Record<NotificationSource, boolean>;
  /**/
  systemListener: boolean;
  /** 一.3 本地 HTTP 推送入口（push_server.rs 同名字段）：默认关，开启后监听
   *  127.0.0.1:pushPort 的 POST /api/notify。 */
  pushEnabled: boolean;
  /**/
  pushPort: number;
  /** 日程摄取端点开关（push_server.rs / schedule_ingest.rs 同名字段，默认关，
   *  独立于 pushEnabled）：开启后 POST /api/ingest/plan 可投递结构化日程草稿，
   *  经人工预览确认才写入（docs/specs/schedule-ingest.md）。 */
  ingestEnabled: boolean;
  /** 外部待办镜像总开关（todoist.rs 同名字段，默认关）：开启后轮询线程按
   *  todoistIntervalSec 拉取 Todoist active 任务并镜像进本地待办
   *  （docs/specs/todoist-mirror.md）。token 不走本 store——Rust KV DPAPI
   *  加密存储，与 IMAP 密码同级别。 */
  todoistEnabled: boolean;
  /** 轮询间隔秒数（钳 30–600，默认 60；与 Rust clamp_interval 同口径）。
   *  Todoist 限流约 450–1000 次/15 分钟，60s 轮询仅占 ~3% 预算。 */
  todoistIntervalSec: number;
  /** 人工确认门（默认开）：每轮 diff 进通知中心待确认后写入；关 = 轮询结果
   *  直写本地待办（真实时显示，无确认环节）。 */
  todoistConfirmGate: boolean;
  /** 覆盖策略：`poll-wins`（默认，轮询权威，本地勾选/编辑被下一轮覆盖）/
   *  `local-wins`（本地修改优先保留，镜像跳过覆盖被本地改过的行）。 */
  todoistConflictPolicy: TodoistConflictPolicy;
  /** 写回总闸（Vela → Todoist，默认 **false**）：把本地待办推送/回传到
   *  Todoist。写回是外发动作，必须用户显式开启（docs/specs/todoist-writeback.md §7）。
   *  实际 HTTP/幂等/退避全在 Rust 侧队列，前端只投一条 WriteOp。 */
  todoistPushEnabled: boolean;
  /** 标签前缀过滤：只推送带此前缀标签的待办，空串 = 全推。用于避免把全部
   *  本地待办倒进 Todoist（如只推「工作」标签的行）。 */
  todoistPushLabelPrefix: string;
  /** 删除回传（破坏性且不可撤销，默认 **false**，独立于总闸）：即便开启也
   *  只对「未被本地手工改过」的镜像行生效（规格 §6.2 四条件）。 */
  todoistPushDelete: boolean;
  /** 外部投递上云闸（外部 Agent → Todoist，默认 **false**，独立于总闸）。
   *
   *  外部 Agent 通过 `POST /api/ingest/plan` 投递的 `kind:"task"` 条目，
   *  语义是**用户委托创建的新待办**（区别于 Vela 自家轮询的镜像行），远端尚无
   *  实体，故按新建口径外发 Create。之所以独立于 `todoistPushEnabled`：
   *  外部输入影响云端数据与「我自己改的要不要同步」是两件事，分开管才能在
   *  只想同步手动改动时，单独关掉 Agent 的外发——而不必靠「记得同时关两个
   *  开关」。还需 `todoistPushEnabled` 放行，两闸皆过才推。 */
  ingestPushToTodoist: boolean;
};

/** 覆盖策略取值（规格 §4）。前端落盘侧与 Rust 配置读取共用此口径。 */
export type TodoistConflictPolicy = "poll-wins" | "local-wins";

const DEFAULT_PUSH_PORT = 47310;

/** pushPort 的钳制口径（与 Rust sanitize_port 一致）。 */
function normalizePushPort(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 1 && v <= 65535 ? Math.floor(v) : DEFAULT_PUSH_PORT;
}

/** todoistIntervalSec 的钳制口径（与 Rust clamp_interval 一致）。 */
function normalizeTodoistInterval(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 30 && v <= 600 ? Math.floor(v) : 60;
}

/** todoistConflictPolicy 归一：仅 local-wins 特判，其余（含缺失）回落 poll-wins。 */
function normalizeConflictPolicy(v: unknown): TodoistConflictPolicy {
  return v === "local-wins" ? "local-wins" : "poll-wins";
}

export type SettingsState = {
  preset: ThemePreset;
  themeMode: ThemeMode;
  /**/
  floatingThemeMode: "follow" | "light" | "dark";
  primaryColor: string;
  /** 自定义主题（preset = "custom"）的深 / 浅两档底色与文字色，其余 token 引擎派生。 */
  customColors: CustomThemeColors;
  zoom: number;
  font: string;
  fontSize: number;
  widgetBackground: string;
  widgetOpacity: number;
  cornerRadius: number;
  spacing: number;
  blur: number;
  /** 设置大窗口自身的不透明度（默认 100 完全实心，降低可看到桌面背景）。 */
  settingsWindowOpacity: number;
  /** 壁纸挑选文件夹（样式页「壁纸」区从中列出图片；空 = 未选择）。 */
  wallpaperFolder: string;
  /** 最近应用过的桌面壁纸路径（最新在前，最多 RECENT_WALLPAPERS_MAX 条）。 */
  recentWallpapers: string[];
  settingsOpen: boolean;
  /** The settings sub-page to open (e.g. "widget-config-<id>"). Defaults to "style". */
  settingsPage: string;
  general: GeneralSettings;
  extra: ExtraSettings;
  notifications: NotificationSettings;
  /** §4.5 全局快捷键（动作 → 组合键字符串，见 lib/shortcuts.ts）。 */
  shortcuts: ShortcutConfig;
  /** 应用内快捷键（窗口 keydown：切视图 / 命令面板 / 设置搜索 / 退出编辑），有无 + 键位皆可配。 */
  appShortcuts: AppShortcutConfig;
  setPreset(p: ThemePreset): void;
  setThemeMode(m: ThemeMode): void;
  setFloatingThemeMode(m: "follow" | "light" | "dark"): void;
  /** 更新自定义主题配色（深 / 浅档局部 patch，浅合并）。 */
  setCustomColors(patch: { dark?: Partial<CustomThemePair>; light?: Partial<CustomThemePair> }): void;
  /** 记录壁纸挑选文件夹（空串清除）。 */
  setWallpaperFolder(path: string): void;
  /** 应用壁纸成功后登记「最近使用」：去重置顶，超出上限裁剪。 */
  pushRecentWallpaper(path: string): void;
  setPrimaryColor(c: string): void;
  setZoom(z: number): void;
  setFont(f: string): void;
  setFontSize(s: number): void;
  setWidgetBackground(c: string): void;
  setWidgetOpacity(o: number): void;
  setCornerRadius(v: number): void;
  setSpacing(v: number): void;
  setBlur(v: number): void;
  setSettingsWindowOpacity(o: number): void;
  setSettingsOpen(open: boolean): void;
  setSettingsPage(page: string): void;
  setGeneral(patch: Partial<GeneralSettings>): void;
  /** 连续数值类 general 字段（超级面板长按时长等）滑杆拖动高频触发，与
   *  setExtraDebounced 同款 350ms 尾随防抖落盘，避免逐次整快照持久化。 */
  setGeneralDebounced(patch: Partial<GeneralSettings>): void;
  /** [TB-UI] 任务栏切片 patch：顶层字段浅合并 → sanitize → 350ms 尾随防抖落盘
   *  （外观编辑器的透明度 / 半径滑条高频触发，与 setExtraDebounced 同策略）。 */
  setTaskbar(patch: Partial<TaskbarSettings>): void;
  /** [TB-MONITOR] F-6：只写 `general.taskbar.monitorOverrides[slot]`（见
   *  withTaskbarOverride；null 删除该槽位覆盖），同 setTaskbar 的 sanitize + 防抖落盘。 */
  setTaskbarOverride(slot: string, patch: TaskbarOverridePatch | null): void;
  setExtra(patch: Partial<ExtraSettings>): void;
  setExtraDebounced(patch: Partial<ExtraSettings>): void;
  setNotifications(patch: Partial<NotificationSettings>): void;
  /** §4.5 录制单个动作的新组合（已过查重/修饰键门槛），落盘并同步。 */
  setShortcut(action: ShortcutAction, accel: string): void;
  /** §4.5 批量替换（导入设置用）。 */
  setShortcuts(patch: Partial<ShortcutConfig>): void;
  /** 应用内快捷键：enabled / accel 逐条 patch，落盘（不经 Rust 注册）。 */
  setAppShortcut(id: AppShortcutId, patch: Partial<AppShortcutConfig[AppShortcutId]>): void;
  resetPrimaryColor(): void;
  resetWidgetBackground(): void;
};

/**
 * 判定一段 localStorage 原文是否为「可采纳的设置快照」：JSON 可解析且为
 * 普通对象（P0-1 三态化的共用判据，loadSettings 与 hydrate 各用一次）。
 */
function isParseableSnapshot(raw: string): boolean {
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

// P2-1：`.corrupt-` 隔离副本的清理策略与保留上限统一沉在 lib 层
// （lib/quarantine-prune.ts）——persistence 适配器（local-storage.ts /
// migration.ts）的同款隔离写入也要用，而它们不能反向依赖 store（分层
// 门禁）。此处 re-export 保持既有导入路径稳定。
export { pruneCorruptQuarantineCopies, CORRUPT_QUARANTINE_KEEP };

/**
 * P0-1（隔离击穿修复）：把损坏的原始串隔离到 `${SETTINGS_KEY}.corrupt-<ts>`
 * 副本后删除原键。必须**先写副本成功再删原键**——配额紧张时若先删后写，
 * 副本写失败会让坏串与取证双双丢失。副本键含 `.corrupt-` 片段，
 * local-backup 的 collectLocalStorageEntries 会对之跳过（不进镜像/备份）。
 * P2-1：写新副本前先清同类前缀的旧副本（合计含新副本至多
 * CORRUPT_QUARANTINE_KEEP 份），防 `.corrupt-` 键永久累积。
 */
function quarantineCorruptSettings(raw: string): void {
  try {
    pruneCorruptQuarantineCopies(SETTINGS_KEY, CORRUPT_QUARANTINE_KEEP - 1);
    localStorage.setItem(`${SETTINGS_KEY}.corrupt-${Date.now()}`, raw);
    localStorage.removeItem(SETTINGS_KEY);
  } catch {
    // 隔离副本写失败（配额满）：保留原键，仅记日志。原键的损坏串仍在，
    // 后续 hydrate 的 isParseableSnapshot 判定会把它当「无 LS」处理，
    // DB 兜底照样生效（这正是本修复的核心：坏键不再伪装成「LS 在场」）。
    console.error("[settings] corrupt snapshot quarantine failed (quota?)");
  }
}

function loadSettings(): Partial<SettingsState> {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(SETTINGS_KEY);
  } catch {
    return {};
  }
  if (!raw) return {};
  if (!isParseableSnapshot(raw)) {
    // P0-1：解析失败先隔离再视为「无 LS」——此前静默返回 {} 且不删键，
    // hydrate 的 lsPresent 判定把坏键也算「在场」，DB 兜底快照被整体丢弃，
    // 随后的自愈写再把默认值盖回 DB 好副本（坏 LS 击穿双后端兜底）。
    quarantineCorruptSettings(raw);
    return {};
  }
  return sanitizeSettings(JSON.parse(raw) as Record<string, unknown>);
}

/** Coerce a number field to a finite number within [min,max], else fallback.
 *  Out-of-range values fall back to the default (not clamped) so genuinely
 *  corrupt data resets instead of pinning to an arbitrary boundary value. */
function numOr(v: unknown, fallback: number, min: number, max: number): number {
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return fallback;
  return n >= min && n <= max ? n : fallback;
}

/** Coerce a boolean-ish field to a real boolean, else fallback. */
function boolOr(v: unknown, fallback: boolean): boolean {
  return typeof v === "boolean" ? v : fallback;
}

/** Coerce to a string, else fallback. */
function strOr(v: unknown, fallback: string): string {
  return typeof v === "string" ? v : fallback;
}

/** Coerce a number|string to a raw number if finite, else fallback. */
function numOrNull(v: unknown, fallback: number): number {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/** 清洗剪贴板隐私开关：逐项布尔归一，缺失 / 类型错回默认（开/开/关）。 */
function normalizeClipboardPrivacy(v: unknown): ClipboardPrivacySettings {
  const src = typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  return {
    enabled: boolOr(src.enabled, DEFAULT_CLIPBOARD_PRIVACY.enabled),
    captureImages: boolOr(src.captureImages, DEFAULT_CLIPBOARD_PRIVACY.captureImages),
    captureFiles: boolOr(src.captureFiles, DEFAULT_CLIPBOARD_PRIVACY.captureFiles),
    recordSource: boolOr(src.recordSource, DEFAULT_CLIPBOARD_PRIVACY.recordSource),
    linkPopup: boolOr(src.linkPopup, DEFAULT_CLIPBOARD_PRIVACY.linkPopup)
  };
}

/**/
function normalizeSuperPanel(v: unknown): { enabled: boolean; durationMs: number } {
  const src = typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  const raw = typeof src.durationMs === "number" && Number.isFinite(src.durationMs) ? src.durationMs : 500;
  return {
    enabled: boolOr(src.enabled, false),
    durationMs: Math.min(1000, Math.max(300, Math.round(raw)))
  };
}

/**/
function normalizeDoubleTap(v: unknown): { enabled: boolean; key: "ctrl" | "alt" } {
  const src = typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  return {
    enabled: boolOr(src.enabled, false),
    key: src.key === "alt" ? "alt" : "ctrl"
  };
}

/**/
function normalizeBlacklist(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const item of v as unknown[]) {
    if (typeof item !== "string") continue;
    const s = item.trim().toLowerCase();
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= 64) break;
  }
  return out;
}

/** W-131 清洗媒体监控行为：布尔归一 + 黑名单去非空字符串（AUMID 精确匹配用）。 */
function normalizeMediaBehavior(v: unknown): MediaBehaviorSettings {
  const src = typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  return {
    pauseOthers: boolOr(src.pauseOthers, false),
    blockedSessions: Array.isArray(src.blockedSessions)
      ? (src.blockedSessions as unknown[]).filter((s): s is string => typeof s === "string" && s.trim() !== "")
      : [],
    focusPause: boolOr(src.focusPause, false)
  };
}

/**/
const EVENT_SOUND_IDS: readonly EventSoundId[] = ["soft", "bell", "digital", "marimba", "none"];
const TICK_SOUND_IDS: readonly TickSoundId[] = ["none", "clock", "metronome"];

function normalizeEventSoundId(v: unknown, fallback: EventSoundId): EventSoundId {
  return EVENT_SOUND_IDS.includes(v as EventSoundId) ? (v as EventSoundId) : fallback;
}

function normalizeTickSoundId(v: unknown): TickSoundId {
  return TICK_SOUND_IDS.includes(v as TickSoundId) ? (v as TickSoundId) : "none";
}

function normalizeVolume(v: unknown, fallback: number): number {
  const n = typeof v === "number" && Number.isFinite(v) ? Math.round(v) : fallback;
  return Math.min(100, Math.max(0, n));
}

/* 任务栏切片的归一与槽位覆盖已整体移入 `./settings/taskbar-slice`（R2-8）。
   本文件只剩 `normalizeStringList` 这类跨域助手；改任务栏字段请改切片。 */

/** 字符串列表清洗：非数组 → 空；逐项 trim 后丢弃空/非字符串，按上限截断。 */
function normalizeStringList(v: unknown, cap: number): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const item of v) {
    /* 只判「非空字符串」，**保留原值**（含前后空白）——与 Rust 侧逐字一致，
       调用方（忽略窗口标题）按原样匹配，trim 掉会改变匹配语义。 */
    if (typeof item === "string" && item.trim()) out.push(item);
    if (out.length >= cap) break;
  }
  return out;
}

/** 附加天气城市列表清洗：丢弃字段不全或坐标非法的项，最多 8 个。 */
function normalizeWeatherCities(v: unknown): WeatherCity[] {
  if (!Array.isArray(v)) return [];
  const out: WeatherCity[] = [];
  for (const item of v) {
    if (typeof item !== "object" || item === null) continue;
    const c = item as Record<string, unknown>;
    const name = typeof c.name === "string" ? c.name.trim() : "";
    const lat = Number(c.lat);
    const lon = Number(c.lon);
    if (!name || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) continue;
    out.push({ name, lat, lon });
    if (out.length >= 8) break;
  }
  return out;
}

/**
 * 校验/规范化嵌套设置子对象，保证损坏类型不会把 NaN/undefined 泄漏进
 * CSS 变量或组件读取。回退值跟随解析后的预设（而非硬编码），数值统一
 * 钳制（区间须与 store setter 一致）。
 *
 * @param obj - 任意来源（localStorage/DB/远端同步）的原始设置对象。
 * @returns 补全默认并逐项钳制后的部分设置态。O(字段数)。
 *
 * @example
 * ```ts
 * const safe = sanitizeSettings(JSON.parse(raw));
 * ```
 */
/**
 * 颜色字段统一入口校验：#rgb / #rgba / #rrggbb / #rrggbbaa。颜色值经 CSS
 * 变量下发到全界面，「导入设置」等外部来源若放入任意字符串（url(…) 等），
 * 轻则样式破坏、重则构成追踪像素级的隐私泄露面——在 setter 收口。
 */
function isValidHexColor(c: string): boolean {
  return /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(c);
}

/** 底色类字段的宽松白名单：hex 或 rgb/rgba（widgetBackground 历史上就接受
 *  rgba(255,255,255,.08) 这类预设值，不能收成 hex-only）。 */
function isValidColorValue(c: string): boolean {
  return isValidHexColor(c) || /^rgba?\(\s*[\d.]+%?\s*,\s*[\d.]+%?\s*,\s*[\d.]+%?\s*(,\s*[\d.]+\s*)?\)$/i.test(c);
}

/* F-6：切片清洗——高频 setter（滑条逐事件）此前整表重放 sanitizeSettings
 * 重建 ~200 字段对象（含 normalizeTaskbar 七态规则表 + 快捷键互斥查重）；
 * 三个节构建器从 sanitizeSettings 原样抽出（同一份实现，单一事实源），
 * setter 只重建被写的节，sanitizeSettings 继续委托它们做整表清洗。 */
function sanitizeGeneralSection(input: unknown): GeneralSettings {
  const g =
    typeof input === "object" && input !== null && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  return {
    // 语言枚举白名单（B9 含「跟随系统」档）：导入文件 / 损坏快照带入的
    // 未知语言串不放行——下拉里没有该项（无高亮），effectiveLang 只认
    // 两档实际语言，坏值一律回默认。
    language:
      g.language === "English" || g.language === "简体中文" || g.language === "跟随系统"
        ? g.language
        : DEFAULT_GENERAL.language,
    launchOnStartup: boolOr(g.launchOnStartup, DEFAULT_GENERAL.launchOnStartup),
    showDesktopIcons: boolOr(g.showDesktopIcons, DEFAULT_GENERAL.showDesktopIcons),
    pauseDuringGaming: boolOr(g.pauseDuringGaming, DEFAULT_GENERAL.pauseDuringGaming),
    desktopDoubleClick: boolOr(g.desktopDoubleClick, DEFAULT_GENERAL.desktopDoubleClick),
    pauseWhenIdle: boolOr(g.pauseWhenIdle, DEFAULT_GENERAL.pauseWhenIdle),
    reduceEffects: boolOr(g.reduceEffects, DEFAULT_GENERAL.reduceEffects),
    clipboard: normalizeClipboardPrivacy(g.clipboard),
    taskbar: normalizeTaskbar(g.taskbar),
    media: normalizeMediaBehavior(g.media),
    superPanel: normalizeSuperPanel(g.superPanel),
    doubleTapSummon: normalizeDoubleTap(g.doubleTapSummon),
    hotkeyBlacklist: normalizeBlacklist(g.hotkeyBlacklist)
  };
}

function sanitizeExtraSection(input: unknown): ExtraSettings {
  const e =
    typeof input === "object" && input !== null && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  return {
    enableAnimations: boolOr(e.enableAnimations, DEFAULT_EXTRA.enableAnimations),
    animationSpeed:
      e.animationSpeed === "slow" || e.animationSpeed === "normal" || e.animationSpeed === "fast"
        ? e.animationSpeed
        : DEFAULT_EXTRA.animationSpeed,
    // 旧版本把特效模式存为独立的 fxMode 布尔；迁移：开启过特效的用户直接
    // 落到「增强」档，其余按已存的 animationMode（非法值回退默认）。
    animationMode:
      e.animationMode === "enhanced" || e.animationMode === "standard" || e.animationMode === "reduced"
        ? e.animationMode
        : boolOr((e as { fxMode?: unknown }).fxMode, false)
          ? "enhanced"
          : DEFAULT_EXTRA.animationMode,
    animationDuration: numOr(e.animationDuration, DEFAULT_EXTRA.animationDuration, 50, 200),
    fxToggles: normalizeFxToggles(e.fxToggles),
    widgetEntrance:
      e.widgetEntrance === "fade" || e.widgetEntrance === "scale" || e.widgetEntrance === "none"
        ? e.widgetEntrance
        : DEFAULT_EXTRA.widgetEntrance,
    viewTransition:
      e.viewTransition === "slide" || e.viewTransition === "fade" || e.viewTransition === "none"
        ? e.viewTransition
        : DEFAULT_EXTRA.viewTransition,
    customEase: sanitizeBezier(e.customEase) ?? DEFAULT_EXTRA.customEase,
    customEaseEnabled: boolOr(e.customEaseEnabled, DEFAULT_EXTRA.customEaseEnabled),
    focusMode:
      e.focusMode === "off" || e.focusMode === "light" || e.focusMode === "medium" || e.focusMode === "deep"
        ? e.focusMode
        : DEFAULT_EXTRA.focusMode,
    hideEmptyGuide: boolOr(e.hideEmptyGuide, DEFAULT_EXTRA.hideEmptyGuide),
    editGrid: boolOr(e.editGrid, DEFAULT_EXTRA.editGrid),
    weatherCity: strOr(e.weatherCity, DEFAULT_EXTRA.weatherCity),
    weatherLat: numOrNull(e.weatherLat, DEFAULT_EXTRA.weatherLat),
    weatherLon: numOrNull(e.weatherLon, DEFAULT_EXTRA.weatherLon),
    weatherCities: normalizeWeatherCities(e.weatherCities),
    weatherAutoLocate: boolOr(e.weatherAutoLocate, DEFAULT_EXTRA.weatherAutoLocate),
    networkTimeout: numOr(e.networkTimeout, DEFAULT_EXTRA.networkTimeout, 1, 60),
    netRateBits: boolOr(e.netRateBits, DEFAULT_EXTRA.netRateBits),
    netRateCompact: boolOr(e.netRateCompact, DEFAULT_EXTRA.netRateCompact),
    netRateHideUnit: boolOr(e.netRateHideUnit, DEFAULT_EXTRA.netRateHideUnit),
    netSwapUpDown: boolOr(e.netSwapUpDown, DEFAULT_EXTRA.netSwapUpDown),
    netSpeedAlert: boolOr(e.netSpeedAlert, DEFAULT_EXTRA.netSpeedAlert),
    netSpeedAlertMbps: numOr(e.netSpeedAlertMbps, DEFAULT_EXTRA.netSpeedAlertMbps, 0.1, 10000),
    netTrafficAlert: boolOr(e.netTrafficAlert, DEFAULT_EXTRA.netTrafficAlert),
    netTrafficAlertGB: numOr(e.netTrafficAlertGB, DEFAULT_EXTRA.netTrafficAlertGB, 0.1, 10000),
    idleDim: boolOr(e.idleDim, DEFAULT_EXTRA.idleDim),
    idleGlassOff: boolOr(e.idleGlassOff, DEFAULT_EXTRA.idleGlassOff),
    lowPowerMotion: boolOr(e.lowPowerMotion, DEFAULT_EXTRA.lowPowerMotion),
    onboarded: boolOr(e.onboarded, DEFAULT_EXTRA.onboarded),
    fileBrowserRoot: strOr(e.fileBrowserRoot, DEFAULT_EXTRA.fileBrowserRoot),
    recycleRetentionDays: numOr(e.recycleRetentionDays, DEFAULT_EXTRA.recycleRetentionDays, 7, 90),
    updateEndpoint: strOr(e.updateEndpoint, DEFAULT_EXTRA.updateEndpoint),
    updateArtifact: strOr(e.updateArtifact, DEFAULT_EXTRA.updateArtifact),
    autoCheckUpdates: boolOr(e.autoCheckUpdates, DEFAULT_EXTRA.autoCheckUpdates),
    //
    updateCheckIntervalHours: numOr(e.updateCheckIntervalHours, DEFAULT_EXTRA.updateCheckIntervalHours, 0, 24 * 30),
    updateLastCheckAt: numOr(e.updateLastCheckAt, DEFAULT_EXTRA.updateLastCheckAt, 0, Number.MAX_SAFE_INTEGER),
    updateSkipVersion: strOr(e.updateSkipVersion, DEFAULT_EXTRA.updateSkipVersion),
    presetGallerySource: strOr(e.presetGallerySource, DEFAULT_EXTRA.presetGallerySource),
    // [UPD-CH] 通道白名单清洗：非法值回默认 stable。
    updateChannel: e.updateChannel === "insider" ? "insider" : "stable",
    updateChannelSetByUser: boolOr(e.updateChannelSetByUser, DEFAULT_EXTRA.updateChannelSetByUser),
    analyticsStartDate:
      typeof e.analyticsStartDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(e.analyticsStartDate)
        ? e.analyticsStartDate
        : null,
    pomodoroAutomation: normalizeAutomationRules(e.pomodoroAutomation),
    virtualMidnightHour: e.virtualMidnightHour === 2 || e.virtualMidnightHour === 4 ? e.virtualMidnightHour : 0,
    antiCapture: boolOr(e.antiCapture, DEFAULT_EXTRA.antiCapture),
    popupClickShield: boolOr(e.popupClickShield, DEFAULT_EXTRA.popupClickShield),
    hudGiveWay: boolOr(e.hudGiveWay, DEFAULT_EXTRA.hudGiveWay),
    dockCoverBg: boolOr(e.dockCoverBg, DEFAULT_EXTRA.dockCoverBg),
    dockFocusBgPath: strOr(e.dockFocusBgPath, DEFAULT_EXTRA.dockFocusBgPath),
    // [INK-DUR]：滑条高频拖动 → setter 走 setExtraDebounced，此处清洗钳 300–3000。
    themeInkDurationMs: numOr(e.themeInkDurationMs, DEFAULT_EXTRA.themeInkDurationMs, 300, 3000)
  };
}

function sanitizeNotificationsSection(input: unknown): NotificationSettings {
  const n =
    typeof input === "object" && input !== null && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  return {
    pomodoroEnabled: boolOr(n.pomodoroEnabled, DEFAULT_NOTIFICATIONS.pomodoroEnabled),
    pomodoroSound: boolOr(n.pomodoroSound, DEFAULT_NOTIFICATIONS.pomodoroSound),
    pomodoroToast: boolOr(n.pomodoroToast, DEFAULT_NOTIFICATIONS.pomodoroToast),
    pomodoroModeSwitch: boolOr(n.pomodoroModeSwitch, DEFAULT_NOTIFICATIONS.pomodoroModeSwitch),
    pomodoroFocusEndSound: normalizeEventSoundId(n.pomodoroFocusEndSound, DEFAULT_NOTIFICATIONS.pomodoroFocusEndSound),
    pomodoroFocusEndVolume: normalizeVolume(n.pomodoroFocusEndVolume, DEFAULT_NOTIFICATIONS.pomodoroFocusEndVolume),
    pomodoroBreakEndSound: normalizeEventSoundId(n.pomodoroBreakEndSound, DEFAULT_NOTIFICATIONS.pomodoroBreakEndSound),
    pomodoroBreakEndVolume: normalizeVolume(n.pomodoroBreakEndVolume, DEFAULT_NOTIFICATIONS.pomodoroBreakEndVolume),
    pomodoroTickSound: normalizeTickSoundId(n.pomodoroTickSound),
    pomodoroTickVolume: normalizeVolume(n.pomodoroTickVolume, DEFAULT_NOTIFICATIONS.pomodoroTickVolume),
    todoEnabled: boolOr(n.todoEnabled, DEFAULT_NOTIFICATIONS.todoEnabled),
    todoSound: boolOr(n.todoSound, DEFAULT_NOTIFICATIONS.todoSound),
    todoToast: boolOr(n.todoToast, DEFAULT_NOTIFICATIONS.todoToast),
    todoOverdue: boolOr(n.todoOverdue, DEFAULT_NOTIFICATIONS.todoOverdue),
    // F-来源门控：逐源布尔归一；旧快照缺 sources 时整体回退默认（全开）。
    sources: Object.fromEntries(
      (Object.keys(DEFAULT_NOTIFICATION_SOURCES) as NotificationSource[]).map((k) => [
        k,
        boolOr((n.sources as Partial<Record<NotificationSource, unknown>> | undefined)?.[k], true)
      ])
    ) as Record<NotificationSource, boolean>,
    systemListener: boolOr(n.systemListener, DEFAULT_NOTIFICATIONS.systemListener),
    pushEnabled: boolOr(n.pushEnabled, DEFAULT_NOTIFICATIONS.pushEnabled),
    pushPort: normalizePushPort(n.pushPort),
    ingestEnabled: boolOr(n.ingestEnabled, DEFAULT_NOTIFICATIONS.ingestEnabled),
    todoistEnabled: boolOr(n.todoistEnabled, DEFAULT_NOTIFICATIONS.todoistEnabled),
    todoistIntervalSec: normalizeTodoistInterval(n.todoistIntervalSec),
    todoistConfirmGate: boolOr(n.todoistConfirmGate, DEFAULT_NOTIFICATIONS.todoistConfirmGate),
    todoistConflictPolicy: normalizeConflictPolicy(n.todoistConflictPolicy),
    todoistPushEnabled: boolOr(n.todoistPushEnabled, DEFAULT_NOTIFICATIONS.todoistPushEnabled),
    todoistPushLabelPrefix: strOr(n.todoistPushLabelPrefix, DEFAULT_NOTIFICATIONS.todoistPushLabelPrefix).slice(0, 64),
    todoistPushDelete: boolOr(n.todoistPushDelete, DEFAULT_NOTIFICATIONS.todoistPushDelete),
    ingestPushToTodoist: boolOr(n.ingestPushToTodoist, DEFAULT_NOTIFICATIONS.ingestPushToTodoist)
  };
}

export function sanitizeSettings(obj: Record<string, unknown>): Partial<SettingsState> {
  const preset = obj.preset;
  const themeMode = obj.themeMode;

  const resolvedPreset: ThemePreset =
    typeof preset === "string" && preset in PRESETS
      ? (preset as ThemePreset)
      : typeof preset === "string" && preset in PRESET_MIGRATION
        ? PRESET_MIGRATION[preset]
        : "default";

  // P2-1：改为显式白名单重建（对齐 snapshotFor 的持久化字段集）——旧实现的
  // 顶层 `...base` spread 会把快照里的任意未知键塞进 store：与 action 同名的
  // 数据键（写坏 / 篡改 / 未来版本字段撞名，如 `setZoom: 5`）会把 action 函数
  // 覆盖成数字，调用即 TypeError；其余未知键则随 state 一路穿透进
  // setState/广播载荷。此处逐已知字段构建，未知顶层键一律丢弃（既有快照里的
  // 已知合法字段全保留，只丢未知键与非法色值，向后兼容）。
  return {
    preset: resolvedPreset,
    themeMode:
      themeMode === "system" || themeMode === "dark" || themeMode === "light" ? (themeMode as ThemeMode) : "system",
    // 自定义主题配色（preset = "custom" 时由引擎派生次级 token）。
    customColors: sanitizeCustomColors(obj.customColors),
    floatingThemeMode:
      obj.floatingThemeMode === "light" || obj.floatingThemeMode === "dark" ? obj.floatingThemeMode : "follow",
    // 壁纸挑选偏好：文件夹路径串 + 最近使用路径表（只留非空字符串，上限内）。
    wallpaperFolder: strOr(obj.wallpaperFolder, ""),
    recentWallpapers: normalizeStringList(obj.recentWallpapers, RECENT_WALLPAPERS_MAX),
    // §4.5 快捷键表（normalizeShortcuts 保证形状与互斥）。
    shortcuts: normalizeShortcuts(obj.shortcuts),
    // 应用内快捷键（逐条归一，允许单键如 Escape）。
    appShortcuts: normalizeAppShortcuts(obj.appShortcuts),
    // 回退值跟随解析后的预设（此前硬编码 glass：浅色预设损坏时会得到
    // 「浅色桌面 + 9% 白玻璃卡片」近乎不可见的组合）。P2-1：颜色 / 字体
    // 走与 setter 同源的校验（normalizeHexColor6 / isValidColorValue / 非
    // 空串），此前 strOr 原样放行任意串——url(…) 等非法值会直通 CSS 变量。
    // primaryColor 同 customColors 一样归一为 #rrggbb：短 / 带 alpha 的 hex
    // 会让 input[type=color] 回显黑、luminance/deriveAccent2（只认 6 位）
    // 静默失效（按钮前景、渐变副色极性错判）。
    primaryColor: normalizeHexColor6(obj.primaryColor) ?? PRESETS[resolvedPreset].dark.accent,
    font: typeof obj.font === "string" && obj.font ? obj.font : "系统",
    widgetBackground:
      typeof obj.widgetBackground === "string" && isValidColorValue(obj.widgetBackground)
        ? obj.widgetBackground
        : PRESETS[resolvedPreset].dark.paper,
    // NOTE: these ranges must match the store's setters (100-based zoom/fontSize,
    // 0–100 widgetOpacity / settingsWindowOpacity). Mismatched units here
    // used to corrupt legitimate stored values on every load.
    zoom: numOr(obj.zoom, 100, 60, 160),
    fontSize: numOr(obj.fontSize, 100, 80, 140),
    widgetOpacity: numOr(obj.widgetOpacity, 55, 0, 100),
    settingsWindowOpacity: numOr(obj.settingsWindowOpacity, 100, 0, 100),
    cornerRadius: numOr(obj.cornerRadius, 24, 0, 40),
    spacing: numOr(obj.spacing, 16, 4, 48),
    blur: numOr(obj.blur, 32, 0, 60),
    general: sanitizeGeneralSection(obj.general),
    extra: sanitizeExtraSection(obj.extra),
    notifications: sanitizeNotificationsSection(obj.notifications)
  };
}

/* ------------------------------------------------------------------ */
/* M2：SQLite 权威 + 只读投影                                           */
/* ------------------------------------------------------------------ */

/** 构造持久化快照（字段清单见 domain/settings-schema）。 */
function snapshotFor(s: SettingsState) {
  return pickSettingsFields(s, SETTINGS_PERSIST_FIELDS);
}

function currentSnapshot(): Record<string, unknown> {
  return snapshotFor(useSettingsStore.getState());
}

/**
 * 采纳权威设置（状态机 `host.adopt` 的实现）：字段级 sanitize → 叠加等待期
 * 补丁 → 写 store → 重放外观。
 *
 * @param settings - 后端权威整包（未 sanitize）。
 * @param overlays - 叠在权威之上的本地叶子补丁，**按数组顺序依次应用**（顺序
 *   有意义：先 set 后 delete 同一路径的净结果是删除，合并成一份补丁会反转）。
 * @returns 纯权威基线快照（不含 overlays）——后续补丁的 diff 起点必须取它；
 *   把本地在途编辑提前并进基线会让 diff 恒空，改动看似生效、重启丢失。
 */
function adoptAuthoritative(settings: Record<string, unknown>, overlays: PrefsPatch[]): Record<string, unknown> {
  const sanitized = sanitizeSettings(settings) as Partial<SettingsState>;
  const current = useSettingsStore.getState();
  const dbOnly = { ...current, ...sanitized } as SettingsState;
  const effective = overlays.filter((patch) => !isEmptyPrefsPatch(patch));
  let next = dbOnly;
  if (effective.length > 0) {
    let merged: Record<string, unknown> = snapshotFor(dbOnly);
    for (const patch of effective) merged = applyPrefsPatch(merged, patch);
    next = { ...dbOnly, ...(sanitizeSettings(merged) as Partial<SettingsState>) } as SettingsState;
  }
  // 基线取纯权威快照：等待期补丁必须作为后续 write 发出，不能提前并进基线。
  const baseline = snapshotFor(dbOnly);
  if (canonicalJson(snapshotFor(current)) !== canonicalJson(snapshotFor(next))) {
    useSettingsStore.setState(next as never);
  }
  // 每次投影都按本窗作用域重放外观：作用域是窗口属性（settings / quick-note
  // 浮窗档 vs 桌面层全局档），等值快照也不能跳过——否则窗口以不同作用域
  // 挂载时外观停在上一次写入的档位。
  applyAppearanceState(useSettingsStore.getState(), appearanceScopeForWindow());
  return baseline;
}

/** 无权威时把 pagehide 暂存的补丁叠回本窗（不重放外观、不写首帧缓存）。 */
function applyLocalPrefsPatch(patch: PrefsPatch): void {
  const merged = applyPrefsPatch(currentSnapshot(), patch);
  const next = {
    ...useSettingsStore.getState(),
    ...(sanitizeSettings(merged) as Partial<SettingsState>)
  } as SettingsState;
  useSettingsStore.setState(next as never);
}

/**
 * 设置持久化的复制状态机（R2-8 第二刀）。
 *
 * 此前这里躺着十五个模块级 `let`（同步基线 / 已见 revision / 已水合 / 在飞 /
 * 待写 / 等权威 / 等权威基线 / 延期事件 / 订阅句柄 / 权威确为空 / 权威读不到 /
 * 退避重试 / pagehide 重放 / 防抖计时器）。它们是**设置落盘的唯一写路径**，
 * 漏复位一条就是「设置静默不落盘」——UI 正常、重启回档、无任何报错。
 *
 * 现在状态收进 `lib/prefs/writer` 的一个对象（复位 = 换新对象），本文件只注入
 * 「怎么读快照」与「怎么投影」：
 *  - `adopt`：权威整包 + 等待期补丁 → store（含外观重放）；
 *  - `applyLocal`：无权威时把暂存补丁叠回 store；
 *  - `hasLegacyCache`：启动时是否有旧版整包缓存（决定空库是否迁移）；
 *  - `afterAdopt`：W-170 的 Rust 告警阈值推送（每窗启动一次，幂等）。
 * 写入协议（只发叶子补丁 / 串行化 / 不猜权威）见该模块头注释。
 */
const prefsWriter = createPrefsWriter({
  currentSnapshot,
  adopt: adoptAuthoritative,
  applyLocal: applyLocalPrefsPatch,
  hasLegacyCache: () => hadStoredSettings,
  afterAdopt: () => pushNetAlerts(useSettingsStore.getState().extra)
});

/** 测试用：丢弃模块级写状态（store 单例跨用例复用，在飞 promise 不复位会
 *  让下一条用例的 immediate 写被 inflight 挡掉）。 */
export function resetPrefsWriterForTests(): void {
  prefsWriter.resetForTests();
}

/* ------------------------------------------------------------------ */
/* R4-03：设置写入漏斗                                                   */
/* ------------------------------------------------------------------ */

/**
 * 落盘策略（R4-03）：每个 setter 必须显式声明自己的写语义。
 *  - `immediate`：调用返回前同步落盘（离散操作：切预设 / 改语言 / 改快捷键），
 *    内存与磁盘不留窗口；
 *  - `debounced`：350ms 尾随防抖（滑条等高频连续值，合并成一次全量序列化 +
 *    双后端写）；
 *  - `transient`：只改内存，不进快照（设置窗开关 / 子页等窗口瞬态，重启即
 *    复位是预期行为）。
 */
export type SettingsWritePolicy = "immediate" | "debounced" | "transient";

/**
 * 写入漏斗（R4-03）：所有 setter 的唯一收口点。
 *
 * 迁移前三种外形完全相同的 `set(...)` 尾部分别跟 `saveSettings(get())`、
 * `scheduleSave()` 或不跟任何调用——落盘与 SQLite 镜像语义只藏在每个 setter
 * 的最后一行：新加 setter 漏写就静默不落盘（重启回档），写了但用错（高频
 * 路径用即时写）就在拖动中反复全量序列化。现在策略是显式参数：
 * `SETTINGS_WRITE_POLICY` 用 `SettingsSetterName` 在编译期强制「setter 集合
 * = 策略表键集」，settings-write.test.ts 再逐 setter 实跑断言写次数，两层
 * 一起钉住。
 *
 * 顺序契约：`apply` →（按策略）落盘 → `after`。`after` 用于 Rust 推送
 * （setExtra / setExtraDebounced），「先落盘后推送」是既有行为，不能倒置。
 *
 * `apply` 内可多次 `set`（如 setPreset 的 custom 分支），执行顺序即调用顺序。
 * 落盘取的是 `apply` 之后的最新态——与迁移前 `saveSettings(get())` 等价
 * （`getState()` 与 store 内的 `get()` 同源）。
 *
 * @param apply - 改 state 的函数，不做任何持久化。
 * @param policy - 落盘策略，见 {@link SettingsWritePolicy}。
 * @param after - 落盘完成后的副作用（IPC 推送等），可省略。
 */
function commitSettings(apply: () => void, policy: SettingsWritePolicy, after?: () => void): void {
  /* dev 端口（localStorage 后端）的基线就是 store 启动态：首写直接走 apply
     （同步落 LS），不必先 migrate 再补丁。Tauri 保持 null 走 migrate 判空。 */
  prefsWriter.seedBaselineForDev();
  apply();
  if (policy === "immediate") {
    // 顺序契约：先等本次补丁落库，再跑 Rust 推送（setExtra 的网速阈值）。
    if (after) void prefsWriter.flushNow().then(after);
    else void prefsWriter.flushNow();
  } else if (policy === "debounced") {
    prefsWriter.schedule();
  }
  // transient：只改内存，不进快照（设置窗开关 / 子页）。
  if (policy !== "immediate") after?.();
}

/** `SettingsState` 里的 setter 名（函数叶）。用于写入策略表的穷举约束。 */
export type SettingsSetterName = {
  [K in keyof SettingsState]: SettingsState[K] extends (...args: never[]) => unknown ? K : never;
}[keyof SettingsState];

/**
 * setter → 落盘策略的契约表（R4-03）。
 *
 * `Record<SettingsSetterName, …>` 让两件事变成编译错误：新增 setter 忘登记
 * 策略、表里留下已删除 setter 的键。运行期行为由 settings-write.test.ts
 * 逐项实跑对账（枚举 store 上的函数键与表键比对 + 按策略断言落盘次数），
 * 因此「表改了实现没改」同样会被抓出来。
 */
export const SETTINGS_WRITE_POLICY: Record<SettingsSetterName, SettingsWritePolicy> = {
  // 即时落盘：离散操作，内存与磁盘间不留窗口。
  setPreset: "immediate",
  setThemeMode: "immediate",
  setFloatingThemeMode: "immediate",
  setWallpaperFolder: "immediate",
  pushRecentWallpaper: "immediate",
  setFont: "immediate",
  setGeneral: "immediate",
  setExtra: "immediate",
  setNotifications: "immediate",
  setShortcut: "immediate",
  setShortcuts: "immediate",
  setAppShortcut: "immediate",
  resetPrimaryColor: "immediate",
  resetWidgetBackground: "immediate",
  // 350ms 尾随防抖：滑条 / 取色器等高频连续值。
  setCustomColors: "debounced",
  setPrimaryColor: "debounced",
  setZoom: "debounced",
  setFontSize: "debounced",
  setWidgetBackground: "debounced",
  setWidgetOpacity: "debounced",
  setCornerRadius: "debounced",
  setSpacing: "debounced",
  setBlur: "debounced",
  setSettingsWindowOpacity: "debounced",
  setGeneralDebounced: "debounced",
  setTaskbar: "debounced",
  setTaskbarOverride: "debounced",
  setExtraDebounced: "debounced",
  // 窗口瞬态：只改内存，不进快照。
  setSettingsOpen: "transient",
  setSettingsPage: "transient"
};

/* pagehide / visibilitychange：写首帧缓存 + 暂存未同步补丁 + 最后冲一次。
   收尾顺序与语义由状态机持有（writer.flushBeforeUnload），本文件只挂监听。 */
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => prefsWriter.flushBeforeUnload());
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") prefsWriter.flushBeforeUnload();
  });
}

const DEFAULT_GENERAL: GeneralSettings = {
  language: "简体中文",
  launchOnStartup: false,
  showDesktopIcons: true,
  pauseDuringGaming: false,
  desktopDoubleClick: true,
  pauseWhenIdle: false,
  reduceEffects: false,
  clipboard: { ...DEFAULT_CLIPBOARD_PRIVACY },
  taskbar: defaultTaskbarSettings(),
  media: { pauseOthers: false, blockedSessions: [], focusPause: false },
  superPanel: { enabled: false, durationMs: 500 },
  doubleTapSummon: { enabled: false, key: "ctrl" },
  hotkeyBlacklist: []
};

const DEFAULT_EXTRA: ExtraSettings = {
  enableAnimations: true,
  animationSpeed: "normal",
  animationMode: "standard",
  animationDuration: 100,
  fxToggles: FX_TOGGLES_EMPTY,
  widgetEntrance: "scale",
  /* #61 视图切换默认启用 fade：旧组 fade-out 与新组 fade-in 交叉 150ms，
     已显式保存过 "none" 的用户不受影响（持久化值优先）。 */
  viewTransition: "fade",
  customEase: DEFAULT_CUSTOM_EASE,
  customEaseEnabled: false,
  focusMode: "light",
  hideEmptyGuide: false,
  editGrid: true,
  weatherCity: "北京",
  weatherLat: 39.9042,
  weatherLon: 116.4074,
  weatherCities: [],
  weatherAutoLocate: false,
  networkTimeout: 10,
  netRateBits: false,
  netRateCompact: false,
  netRateHideUnit: false,
  netSwapUpDown: false,
  netSpeedAlert: false,
  netSpeedAlertMbps: 10,
  netTrafficAlert: false,
  netTrafficAlertGB: 5,
  idleDim: false,
  idleGlassOff: false,
  lowPowerMotion: false,
  onboarded: false,
  fileBrowserRoot: "",
  recycleRetentionDays: 30,
  updateEndpoint: "",
  updateArtifact: "Vela-win-Setup.exe",
  autoCheckUpdates: true,
  updateCheckIntervalHours: 24,
  updateLastCheckAt: 0,
  updateSkipVersion: "",
  updateChannel: "stable",
  updateChannelSetByUser: false,
  presetGallerySource: "",
  analyticsStartDate: null,
  pomodoroAutomation: [],
  virtualMidnightHour: 0,
  antiCapture: false,
  popupClickShield: false,
  hudGiveWay: false,
  dockCoverBg: true,
  dockFocusBgPath: "",
  themeInkDurationMs: 1400
};

const DEFAULT_NOTIFICATIONS: NotificationSettings = {
  pomodoroEnabled: true,
  pomodoroSound: true,
  pomodoroToast: true,
  pomodoroModeSwitch: true,
  pomodoroFocusEndSound: "soft",
  pomodoroFocusEndVolume: 80,
  pomodoroBreakEndSound: "bell",
  pomodoroBreakEndVolume: 100,
  pomodoroTickSound: "none",
  pomodoroTickVolume: 50,
  todoEnabled: true,
  todoSound: true,
  todoToast: true,
  todoOverdue: true,
  sources: { ...DEFAULT_NOTIFICATION_SOURCES },
  systemListener: true,
  pushEnabled: false,
  pushPort: DEFAULT_PUSH_PORT,
  ingestEnabled: false,
  todoistEnabled: false,
  todoistIntervalSec: 60,
  todoistConfirmGate: true,
  todoistConflictPolicy: "poll-wins",
  // 写回默认全关：外发动作必须用户显式开启（todoist-writeback.md §7）
  todoistPushEnabled: false,
  todoistPushLabelPrefix: "",
  // 外部投递上云同理默认关，且独立于总闸（外部输入影响云端数据）
  ingestPushToTodoist: false,
  todoistPushDelete: false
};

/** 启动时是否存在旧版 localStorage 设置（决定首次启动是否整包迁移）。 */
const hadStoredSettings = (() => {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    return raw !== null && isParseableSnapshot(raw);
  } catch {
    return false;
  }
})();

const loaded = loadSettings();

export const useSettingsStore = create<SettingsState>()(
  subscribeWithSelector((set, get) => ({
    preset: loaded.preset ?? "default",
    themeMode: loaded.themeMode ?? "system",
    floatingThemeMode: loaded.floatingThemeMode ?? "follow",
    primaryColor: loaded.primaryColor ?? PRESETS.default.dark.accent,
    customColors: loaded.customColors ?? DEFAULT_CUSTOM_COLORS,
    zoom: loaded.zoom ?? 100,
    font: loaded.font ?? "系统",
    fontSize: loaded.fontSize ?? 100,
    widgetBackground: loaded.widgetBackground ?? PRESETS.default.dark.paper,
    widgetOpacity: loaded.widgetOpacity ?? 55,
    settingsWindowOpacity: loaded.settingsWindowOpacity ?? 100,
    wallpaperFolder: loaded.wallpaperFolder ?? "",
    recentWallpapers: loaded.recentWallpapers ?? [],
    cornerRadius: loaded.cornerRadius ?? 24,
    spacing: loaded.spacing ?? 16,
    blur: loaded.blur ?? 32,
    settingsOpen: false,
    settingsPage: "style",
    general: { ...DEFAULT_GENERAL, ...(loaded.general ?? {}) },
    extra: { ...DEFAULT_EXTRA, ...(loaded.extra ?? {}) },
    notifications: {
      ...DEFAULT_NOTIFICATIONS,
      ...(loaded.notifications ?? {}),
      sources: { ...DEFAULT_NOTIFICATION_SOURCES, ...(loaded.notifications?.sources ?? {}) }
    },
    shortcuts: { ...DEFAULT_SHORTCUTS, ...(loaded.shortcuts ?? {}) },
    appShortcuts: normalizeAppShortcuts(loaded.appShortcuts ?? DEFAULT_APP_SHORTCUTS),

    setPreset: (p) => {
      if (!(p in PRESETS)) return;
      if (p === "custom") {
        // 自定义：底色 / 文字由 customColors 提供，主色沿用当前值不强改
        //（主色行本来就是自定义强调色的入口）。
        commitSettings(() => set({ preset: "custom" }), "immediate");
        return;
      }
      // 按当前主题模式取对应档的强调色 / 玻璃色，卡片预览与实际生效一致。
      const mode = get().themeMode;
      const t =
        mode === "light"
          ? PRESETS[p].light
          : mode === "dark"
            ? PRESETS[p].dark
            : resolveEffectiveTokens(p, mode, get().customColors);
      commitSettings(
        () =>
          set({
            preset: p,
            primaryColor: t.accent,
            widgetBackground: t.paper
            // widgetOpacity / zoom / 字体等显示偏好是用户自设值，不随预设切换重置
            // （此前 opacity 每次切主题都被打回预设默认，用户得反复重调）。
          }),
        "immediate"
      );
    },
    setThemeMode: (m) => {
      if (m !== "system" && m !== "dark" && m !== "light") return;
      commitSettings(() => set({ themeMode: m }), "immediate");
    },
    setFloatingThemeMode: (m) => {
      if (m !== "follow" && m !== "dark" && m !== "light") return;
      commitSettings(() => set({ floatingThemeMode: m }), "immediate");
    },
    setCustomColors: (patch) => {
      const cur = get().customColors;
      // 逐字段收口：非白名单颜色值不落（旧值保留），合法值归一为 #rrggbb
      // （与 sanitizeCustomColors 同源，外部来源放不进任意 CSS 串、也放不进
      // 派生链路不认的 rgb()/短 hex）。
      const pick = (v: unknown, fallback: string) => normalizeHexColor6(v) ?? fallback;
      commitSettings(
        () =>
          set({
            customColors: {
              dark: { bg: pick(patch.dark?.bg, cur.dark.bg), ink: pick(patch.dark?.ink, cur.dark.ink) },
              light: { bg: pick(patch.light?.bg, cur.light.bg), ink: pick(patch.light?.ink, cur.light.ink) }
            }
          }),
        "debounced"
      );
    },
    setWallpaperFolder: (path) => {
      commitSettings(() => set({ wallpaperFolder: typeof path === "string" ? path : "" }), "immediate");
    },
    pushRecentWallpaper: (path) => {
      if (typeof path !== "string" || !path) return;
      const next = [path, ...get().recentWallpapers.filter((p) => p !== path)].slice(0, RECENT_WALLPAPERS_MAX);
      commitSettings(() => set({ recentWallpapers: next }), "immediate");
    },
    setPrimaryColor: (c) => {
      // 归一为 #rrggbb（与 sanitize 同口径）：短 / 带 alpha hex 会破坏
      // input[type=color] 回显与 luminance/deriveAccent2 派生链路。
      const n = normalizeHexColor6(c);
      if (!n) return;
      commitSettings(() => set({ primaryColor: n }), "debounced");
    },
    setZoom: (z) => {
      commitSettings(() => set({ zoom: Math.max(60, Math.min(160, z)) }), "debounced");
    },
    setFont: (f) => {
      if (typeof f !== "string" || !f) return;
      commitSettings(() => set({ font: f }), "immediate");
    },
    setFontSize: (s) => {
      commitSettings(() => set({ fontSize: Math.max(80, Math.min(140, s)) }), "debounced");
    },
    setWidgetBackground: (c) => {
      if (typeof c !== "string" || !isValidColorValue(c)) return;
      commitSettings(() => set({ widgetBackground: c }), "debounced");
    },
    setWidgetOpacity: (o) => {
      commitSettings(() => set({ widgetOpacity: Math.max(0, Math.min(100, o)) }), "debounced");
    },
    setCornerRadius: (v) => {
      commitSettings(() => set({ cornerRadius: Math.max(0, Math.min(40, v)) }), "debounced");
    },
    setSpacing: (v) => {
      commitSettings(() => set({ spacing: Math.max(4, Math.min(48, v)) }), "debounced");
    },
    setBlur: (v) => {
      commitSettings(() => set({ blur: Math.max(0, Math.min(60, v)) }), "debounced");
    },
    setSettingsWindowOpacity: (o) => {
      commitSettings(() => set({ settingsWindowOpacity: Math.max(0, Math.min(100, o)) }), "debounced");
    },
    /* 窗口瞬态：只改内存、不进快照（重启回默认是预期行为）。显式声明为
       transient，避免后来者「顺手补一行落盘」把它变成持久状态。 */
    setSettingsOpen: (open) => commitSettings(() => set({ settingsOpen: open }), "transient"),
    setSettingsPage: (page) => commitSettings(() => set({ settingsPage: page }), "transient"),
    setGeneral: (patch) => {
      // 经过 sanitize 再入 state：跨窗口同步 / 旧版本数据带入的非法枚举值
      // 不会进入内存（此前只有 load 时清洗，运行期 patch 可绕过）。F-6：
      // 只重建 general 节（切片清洗），不再整表重放 ~200 字段。
      commitSettings(() => set({ general: sanitizeGeneralSection({ ...get().general, ...patch }) }), "immediate");
    },
    setGeneralDebounced: (patch) => {
      commitSettings(() => set({ general: sanitizeGeneralSection({ ...get().general, ...patch }) }), "debounced");
    },
    setTaskbar: (patch) => {
      const general = get().general;
      // F-6：只有 taskbar 叶被写——直接 normalizeTaskbar，跳过 general 其余
      // 叶的逐项归一（七态规则表只归一被写的表）。
      commitSettings(
        () => set({ general: { ...general, taskbar: normalizeTaskbar({ ...general.taskbar, ...patch }) } }),
        "debounced"
      );
    },
    setTaskbarOverride: (slot, patch) => {
      const general = get().general;
      const taskbar = withTaskbarOverride(general.taskbar, slot, patch);
      if (taskbar === general.taskbar) return;
      commitSettings(() => set({ general: { ...general, taskbar: normalizeTaskbar(taskbar) } }), "debounced");
    },
    setExtra: (patch) => {
      // F-6：切片清洗（同 setGeneral）。
      const merged = sanitizeExtraSection({ ...get().extra, ...patch });
      commitSettings(
        () => set({ extra: merged }),
        "immediate",
        // 落盘之后再推 Rust：顺序与迁移前一致（先持久化、后 IPC）。
        () => pushNetAlertsIfTouched(patch, merged ?? get().extra)
      );
    },
    /** 连续数值类 extra 字段（动画时长倍率等）拖动高频触发，走 350ms 尾随
     *  防抖落盘，避免逐次全量持久化 + 60 条 CSS 变量重写导致卡顿。 */
    setExtraDebounced: (patch) => {
      const merged = sanitizeExtraSection({ ...get().extra, ...patch });
      commitSettings(
        () => set({ extra: merged }),
        "debounced",
        // P1-6：阈值滑条走的是这条防抖路径，此前只落盘不推 Rust——设置页
        // 数字变了、Rust 仍按旧阈值判定，要等下次启动水合才生效。与 setExtra
        // 共用同一推送口径（尾随防抖，避免拖动时逐格发 IPC）。
        () => pushNetAlertsIfTouchedDebounced(patch)
      );
    },
    setNotifications: (patch) => {
      // F-6：切片清洗（通知节低频，但与 general/extra 同一口径）。
      commitSettings(
        () => set({ notifications: sanitizeNotificationsSection({ ...get().notifications, ...patch }) }),
        "immediate"
      );
    },
    /* §4.5：快捷键写入必经 sanitize（互斥/修饰键门槛），查重由录制器在保存前
       拦截；对 Rust 的重注册由设置窗的 ShortcutConfigSync/保存回调驱动。 */
    setShortcut: (action, accel) => {
      // N-17：F-6 同口径窄路径——只归一 shortcuts 节（与 sanitizeSettings 内部
      // 同一 normalizeShortcuts），不再整表重建 ~200 字段 + taskbar 七态表。
      commitSettings(
        () => set({ shortcuts: normalizeShortcuts({ ...get().shortcuts, [action]: accel }) }),
        "immediate"
      );
    },
    setShortcuts: (patch) => {
      commitSettings(() => set({ shortcuts: normalizeShortcuts({ ...get().shortcuts, ...patch }) }), "immediate");
    },
    /* 应用内快捷键：enabled / accel 逐条 patch；窗口内按键无系统级副作用，
       无需修饰键门槛，也不与全局表查重（作用域不同）。 */
    setAppShortcut: (id, patch) => {
      const merged = normalizeAppShortcuts({ ...get().appShortcuts, [id]: { ...get().appShortcuts[id], ...patch } });
      commitSettings(() => set({ appShortcuts: merged }), "immediate");
    },
    resetPrimaryColor: () => {
      const st = get();
      commitSettings(
        () => set({ primaryColor: resolveEffectiveTokens(st.preset, st.themeMode, st.customColors).accent }),
        "immediate"
      );
    },
    resetWidgetBackground: () => {
      const st = get();
      commitSettings(
        () => set({ widgetBackground: resolveEffectiveTokens(st.preset, st.themeMode, st.customColors).paper }),
        "immediate"
      );
    }
  }))
);

/* ------------------------------------------------------------------ */
/* W-170 网络告警阈值 → Rust 记录器同步                                   */
/* ------------------------------------------------------------------ */

/** patch 是否触及网络告警配置（命中才向 Rust 推送，避免每次开关都跑 IPC）。 */
function touchesNetAlerts(patch: Partial<ExtraSettings>): boolean {
  const keys: (keyof ExtraSettings)[] = ["netSpeedAlert", "netSpeedAlertMbps", "netTrafficAlert", "netTrafficAlertGB"];
  return keys.some((k) => k in patch);
}

/**
 * 把网速/日流量告警阈值推给 Rust `TrafficRecorder`（W-170 的判定在记录器
 * 线程，即使没有任何小组件订阅 sys:stats 也会生效）。幂等、fire-and-forget；
 * 应用启动水合（hydrateSettingsFromDb）与设置变更两个入口各推一次。
 *
 * 失败可见性（P1-01）：此前是空的 `.catch(() => {})`——Rust 侧
 * `State<NetAlertConfig>` 与 `manage(Arc<..>)` 类型不一致导致命令恒失败，
 * 结果「界面显示已保存、实际零告警」且全链路无日志。现在每会话首次失败
 * `console.warn` + `logCrash`（诊断区可查）；后续失败静默——阈值滑条拖动
 * 会逐格推送，不能每次都写崩溃日志或弹 toast。
 */
let netAlertsFailureLogged = false;

function reportNetAlertsPushFailure(err: unknown): void {
  if (netAlertsFailureLogged) return;
  netAlertsFailureLogged = true;
  console.warn("[settings] set_net_alerts failed; network alerts stay inactive:", err);
  // 依赖方向：crash-log 只 import lib/tauri，不回引 store，无循环依赖。
  logCrash({
    source: "settings:net-alerts",
    message: `set_net_alerts failed: ${err instanceof Error ? err.message : String(err)}`
  });
}

export function pushNetAlerts(extra: ExtraSettings): void {
  if (!isTauri()) return;
  void import("../lib/tauri").then(({ invoke }) =>
    invoke("set_net_alerts", {
      speedEnabled: extra.netSpeedAlert,
      speedMbps: extra.netSpeedAlertMbps,
      trafficEnabled: extra.netTrafficAlert,
      trafficGb: extra.netTrafficAlertGB
    }).catch(reportNetAlertsPushFailure)
  );
}

function pushNetAlertsIfTouched(patch: Partial<ExtraSettings>, merged: ExtraSettings): void {
  if (touchesNetAlerts(patch)) pushNetAlerts(merged);
}

/** P1-6：防抖推送（300ms 尾随）。拖动阈值滑条时逐格触发，直接推会把 IPC
 *  放大成每帧一次；尾随只发末值。定时器存模块级，同一窗口内的连续拖动共享。 */
let netAlertsTimer: ReturnType<typeof setTimeout> | undefined;
function pushNetAlertsIfTouchedDebounced(patch: Partial<ExtraSettings>): void {
  if (!touchesNetAlerts(patch)) return;
  if (netAlertsTimer !== undefined) clearTimeout(netAlertsTimer);
  netAlertsTimer = setTimeout(() => {
    netAlertsTimer = undefined;
    // 取最新态而不是捕获的 merged：防抖窗口内可能还有后续 patch。
    pushNetAlerts(useSettingsStore.getState().extra);
  }, 300);
}

/**
 * 启动水合：拉取 SQLite 权威快照并投影到 store（各窗口入口共用）。
 *
 * 三态（实现与判定都在 `lib/prefs/writer`，本函数只是各窗口入口的稳定名字）：
 *  (a) 有权威快照 → 整包采纳（`adoptAuthoritative` 用 `sanitizeSettings` 重建
 *      持久化字段），瞬态字段保持；等待期间发生的本地编辑按叶子补丁重放到权威
 *      之上再补发，避免「启动几十 ms 内改的设置被水合回档」。
 *  (b) 无权威快照 + 有旧版 localStorage 缓存 / 等待期间编辑 → 一次性整包
 *      迁移（后端只在无权威时采纳，多窗口并发迁移安全）。
 *  (c) 无权威 + 无缓存 → 保持默认值，不写库。
 *
 * localStorage 从本版本起只是启动首帧缓存：读一次做同步初值，写只发生在
 * 水合/远端投影/pagehide，永不作为「谁是更新的一侧」的判定依据。
 *
 * @returns 完成后 resolve；读取失败时保留启动缓存投影。
 * @throws 无（读取失败只记日志）。
 */
export async function hydrateSettingsFromBackend(): Promise<void> {
  await prefsWriter.hydrate();
}

/**/
useSettingsStore.subscribe((s) => {
  setPopupClickShieldEnabled(s.extra.popupClickShield);
});
