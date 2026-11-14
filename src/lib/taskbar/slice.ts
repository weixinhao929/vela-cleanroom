/**
 * 任务栏设置切片（R2-8，2026-11-07 架构审查 #8）：类型族 / 出厂默认 / 防御上限
 * / 全部归一与逐显示器覆盖机制，一处一户。
 *
 * 此前同一件事被劈成两半：类型与默认值在 `lib/taskbar-config.ts`（125 行 / 20 个
 * 导出 / 行为 0），归一（222 行）与槽位覆盖在 `store/settings-store.ts`，中间垫了
 * 20 个名字的 import + re-export 中转。删掉独立文件的删除测试给出的答案反了——
 * 合并反而让局部性上升：改一个字段只碰这一个文件。
 *
 * 字段名即线协议：Rust 侧 `taskbar/mod.rs` CONFIG 区 serde 同构（camelCase），
 * `apply_taskbar_config` 整包下发 + 设置镜像 `general.taskbar` 由
 * `parse_taskbar_config` 读取；改名必须两侧同步。归一语义（坏值回默认 /
 * 颜色 #rrggbbaa / 半径 0–750 越界回默认 / 规则坏项丢弃 / 空 pattern 恒不匹配）
 * 与 Rust 逐条一致。
 *
 * 归一是**唯一入口**：`normalizeTaskbar()`。设置水合、跨窗切片推送、覆盖派生
 * 全部经它，不要再在调用方手写字段兜底。
 */

/** accent 五值（§1.1）：normal = 恢复系统默认外观。 */
export type TaskbarAccent = "normal" | "opaque" | "clear" | "blur" | "acrylic";

export type TaskbarAppearance = {
  accent: TaskbarAccent;
  /** 统一 `#rrggbbaa` 小写存储；3/4/6 位输入在 normalize 时归一。 */
  color: string;
  /** 显示桌面按钮（XAML 任务栏能力不可用时 UI 隐藏，值保留）。 */
  showPeek: boolean;
  /** 任务栏顶部 1px 分隔线。 */
  showLine: boolean;
  /** blur 高斯半径 0–750（仅 accent=blur 用）。 */
  blurRadius: number;
};

/** 单态配置：desktop 无 enabled（恒启用），其余六态带开关。 */
export type TaskbarStateAppearance = TaskbarAppearance & { enabled?: boolean };

/** 规则匹配类型：class 精确 / process 文件名大小写不敏感精确 / title 子串。 */
export type TaskbarMatchType = "class" | "title" | "process";

export type TaskbarRule = {
  id: string;
  matchType: TaskbarMatchType;
  pattern: string;
  appearance: TaskbarAppearance;
  /** 命中窗口非前台时用的外观（缺省沿用 appearance）。 */
  inactiveAppearance?: TaskbarAppearance;
};

export type TaskbarStateKey =
  "desktop" | "visibleWindow" | "maximizedWindow" | "startOpened" | "searchOpened" | "taskViewOpened" | "batterySaver";

/** 七态键，按求值优先级的反序（UI 自上而下 = 桌面 → 省电，与 Rust ALL 同序）。 */
export const TASKBAR_STATE_KEYS: readonly TaskbarStateKey[] = [
  "desktop",
  "visibleWindow",
  "maximizedWindow",
  "startOpened",
  "searchOpened",
  "taskViewOpened",
  "batterySaver"
];

export type TaskbarRules = { visibleWindow: TaskbarRule[]; maximizedWindow: TaskbarRule[] };
export type TaskbarIgnoredWindows = { classes: string[]; titles: string[]; processes: string[] };

export type TaskbarSettings = {
  /** 总开关（D1：默认关，F-1）。 */
  enabled: boolean;
  states: Record<TaskbarStateKey, TaskbarStateAppearance>;
  rules: TaskbarRules;
  /** 命中即不参与可见/最大化判定（F-5）；出厂含 Vela 自身。 */
  ignoredWindows: TaskbarIgnoredWindows;
  /** 逐显示器独立配置（P2，F-6）。 */
  perMonitor: boolean;
  /** 显示器稳定槽位 → 顶层字段覆盖（整体替换，不深合并；P2）。 */
  monitorOverrides: Record<string, Partial<TaskbarSettings>>;
};

/** 防御上限（与 Rust MAX_* 常量同值）。 */
export const TASKBAR_MAX_RULES_PER_STATE = 64;
export const TASKBAR_MAX_IGNORED_PER_KIND = 200;
export const TASKBAR_MAX_MONITOR_OVERRIDES = 16;

export const TASKBAR_ACCENTS: readonly TaskbarAccent[] = ["normal", "opaque", "clear", "blur", "acrylic"];
export const TASKBAR_MATCH_TYPES: readonly TaskbarMatchType[] = ["class", "title", "process"];

export const DEFAULT_TASKBAR_APPEARANCE: TaskbarAppearance = {
  accent: "clear",
  color: "#00000000",
  showPeek: false,
  showLine: false,
  blurRadius: 30
};

function taskbarAppearance(accent: TaskbarAccent, showPeek: boolean, showLine: boolean): TaskbarAppearance {
  return { accent, color: "#00000000", showPeek, showLine, blurRadius: 30 };
}

/** D2：七态出厂默认（需求 §1.1 表 / 标杆 config.hpp:40-46；taskView 默认关，
 *  见需求 §7 开放问题 1 建议）。与 Rust default_states() 逐字段一致。 */
export function defaultTaskbarStates(): Record<TaskbarStateKey, TaskbarStateAppearance> {
  return {
    desktop: taskbarAppearance("clear", false, false),
    visibleWindow: { ...taskbarAppearance("clear", true, false), enabled: false },
    maximizedWindow: { ...taskbarAppearance("acrylic", true, true), enabled: false },
    startOpened: { ...taskbarAppearance("normal", true, true), enabled: false },
    searchOpened: { ...taskbarAppearance("normal", true, true), enabled: false },
    taskViewOpened: { ...taskbarAppearance("normal", false, true), enabled: false },
    batterySaver: { ...taskbarAppearance("opaque", true, false), enabled: false }
  };
}

/** D3：出厂忽略列表含 Vela 自身——`Tauri Window` 是 tauri-runtime-wry 给全部
 *  窗口的注册类名（设置窗 + widget 窗），`Vela.exe` 发布版 / `focus-desk.exe`
 *  开发版进程名。与 Rust default_ignored_windows() 一致。 */
function defaultTaskbarIgnoredWindows(): TaskbarIgnoredWindows {
  return { classes: ["Tauri Window"], titles: [], processes: ["Vela.exe", "focus-desk.exe"] };
}

/** 每次调用返回全新对象（嵌套结构不能靠 spread 浅拷贝共享）。 */
export function defaultTaskbarSettings(): TaskbarSettings {
  return {
    enabled: false,
    states: defaultTaskbarStates(),
    rules: { visibleWindow: [], maximizedWindow: [] },
    ignoredWindows: defaultTaskbarIgnoredWindows(),
    perMonitor: false,
    monitorOverrides: {}
  };
}

export const DEFAULT_TASKBAR: TaskbarSettings = defaultTaskbarSettings();

/* ── 私有助手（刻意复制自 settings-store，避免切片反向依赖 store）── */

/** 非对象 = null（数组也算非对象），与 store 侧同语义。 */
function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function boolOr(v: unknown, fallback: boolean): boolean {
  return typeof v === "boolean" ? v : fallback;
}

function strOr(v: unknown, fallback: string): string {
  return typeof v === "string" ? v : fallback;
}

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

export function normalizeTaskbarColor(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  if (!t.startsWith("#")) return null;
  const hex = t.slice(1).toLowerCase();
  if (!/^[0-9a-f]+$/.test(hex)) return null;
  switch (hex.length) {
    case 3:
      return `#${hex[0]}${hex[0]}${hex[1]}${hex[1]}${hex[2]}${hex[2]}ff`;
    case 4:
      return `#${hex[0]}${hex[0]}${hex[1]}${hex[1]}${hex[2]}${hex[2]}${hex[3]}${hex[3]}`;
    case 6:
      return `#${hex}ff`;
    case 8:
      return `#${hex}`;
    default:
      return null;
  }
}

function normalizeTaskbarAppearance(v: unknown, def: TaskbarAppearance): TaskbarAppearance {
  const src = asRecord(v) ?? {};
  const radius = typeof src.blurRadius === "number" ? src.blurRadius : Number(src.blurRadius);
  return {
    accent: TASKBAR_ACCENTS.includes(src.accent as TaskbarAccent) ? (src.accent as TaskbarAccent) : def.accent,
    color: normalizeTaskbarColor(src.color) ?? def.color,
    showPeek: boolOr(src.showPeek, def.showPeek),
    showLine: boolOr(src.showLine, def.showLine),
    // 越界 / 非整数回默认而非钳制（同 numOr 语义与 Rust as_u64 过滤）。
    blurRadius: Number.isInteger(radius) && radius >= 0 && radius <= 750 ? radius : def.blurRadius
  };
}

function normalizeTaskbarState(v: unknown, def: TaskbarStateAppearance, desktop: boolean): TaskbarStateAppearance {
  const appearance = normalizeTaskbarAppearance(v, def);
  if (desktop) return appearance;
  const src = asRecord(v) ?? {};
  return { ...appearance, enabled: boolOr(src.enabled, def.enabled ?? false) };
}

function normalizeTaskbarStates(v: unknown, defs: Record<TaskbarStateKey, TaskbarStateAppearance>) {
  const src = asRecord(v) ?? {};
  const out = {} as Record<TaskbarStateKey, TaskbarStateAppearance>;
  for (const key of TASKBAR_STATE_KEYS) {
    out[key] = normalizeTaskbarState(src[key], defs[key], key === "desktop");
  }
  return out;
}

/** 单条规则：非对象 / id 空白 / matchType 非法 → 丢弃（null）；pattern 缺失
 *  按空串保留（恒不匹配，UI 可继续编辑）。 */
function normalizeTaskbarRule(v: unknown): TaskbarRule | null {
  const src = asRecord(v);
  if (!src) return null;
  const id = typeof src.id === "string" ? src.id : "";
  if (!id.trim()) return null;
  if (!TASKBAR_MATCH_TYPES.includes(src.matchType as TaskbarMatchType)) return null;
  const inactive = asRecord(src.inactiveAppearance);
  const rule: TaskbarRule = {
    id,
    matchType: src.matchType as TaskbarMatchType,
    pattern: strOr(src.pattern, ""),
    appearance: normalizeTaskbarAppearance(src.appearance, DEFAULT_TASKBAR_APPEARANCE)
  };
  if (inactive) rule.inactiveAppearance = normalizeTaskbarAppearance(inactive, DEFAULT_TASKBAR_APPEARANCE);
  return rule;
}

function normalizeTaskbarRuleList(v: unknown): TaskbarRule[] {
  if (!Array.isArray(v)) return [];
  const out: TaskbarRule[] = [];
  for (const item of v) {
    const rule = normalizeTaskbarRule(item);
    if (rule) out.push(rule);
    if (out.length >= TASKBAR_MAX_RULES_PER_STATE) break;
  }
  return out;
}

function normalizeTaskbarRules(v: unknown): TaskbarRules {
  const src = asRecord(v) ?? {};
  return {
    visibleWindow: normalizeTaskbarRuleList(src.visibleWindow),
    maximizedWindow: normalizeTaskbarRuleList(src.maximizedWindow)
  };
}

/** 字符串数组：只留非空白字符串（不裁剪，title 允许有意的首尾空格），上限 cap。 */

/** 三组键都缺失 / 非对象 → 保留默认（含 Vela 自身过滤）；出现任一键即按
 *  「显式配置」整体重建（缺席组 = 空）。 */
function normalizeTaskbarIgnored(v: unknown, def: TaskbarIgnoredWindows): TaskbarIgnoredWindows {
  const src = asRecord(v);
  if (!src || (src.classes === undefined && src.titles === undefined && src.processes === undefined)) {
    return { classes: [...def.classes], titles: [...def.titles], processes: [...def.processes] };
  }
  return {
    classes: normalizeStringList(src.classes, TASKBAR_MAX_IGNORED_PER_KIND),
    titles: normalizeStringList(src.titles, TASKBAR_MAX_IGNORED_PER_KIND),
    processes: normalizeStringList(src.processes, TASKBAR_MAX_IGNORED_PER_KIND)
  };
}

/** 显示器覆盖：仅顶层字段、只收合法且在场的键；不递归 monitorOverrides。 */
function normalizeTaskbarOverride(v: unknown): Partial<TaskbarSettings> | null {
  const src = asRecord(v);
  if (!src) return null;
  const out: Partial<TaskbarSettings> = {};
  if (typeof src.enabled === "boolean") out.enabled = src.enabled;
  if (asRecord(src.states)) out.states = normalizeTaskbarStates(src.states, defaultTaskbarStates());
  if (asRecord(src.rules)) out.rules = normalizeTaskbarRules(src.rules);
  if (asRecord(src.ignoredWindows)) {
    out.ignoredWindows = normalizeTaskbarIgnored(src.ignoredWindows, { classes: [], titles: [], processes: [] });
  }
  if (typeof src.perMonitor === "boolean") out.perMonitor = src.perMonitor;
  return out;
}

/* ---------------- [TB-MONITOR] F-6 显示器覆盖：槽位键 / 编辑视图 / 只写 monitorOverrides[slot] ---------------- */

/** 覆盖表键 = 显示器稳定槽位（`list_monitors` 的 `id`，monitor.rs `monitor:slots`）
 *  的十进制字串，与 Rust `taskbar::slot_key` 同口径；不用 HMONITOR（重排会变）。 */
export function taskbarSlotKey(slot: number): string {
  return String(slot);
}

/** 覆盖可携带的顶层字段（覆盖 = 顶层整体替换，不深合并；perMonitor 不进覆盖）。 */
const TASKBAR_OVERRIDE_KEYS = ["enabled", "states", "rules", "ignoredWindows"] as const;
export type TaskbarOverrideKey = (typeof TASKBAR_OVERRIDE_KEYS)[number];
export type TaskbarOverridePatch = Partial<Pick<TaskbarSettings, TaskbarOverrideKey>>;

/** 某槽位的编辑视图：统一配置被该槽位覆盖**浅合并**后的结果（states / rules /
 *  ignoredWindows 各自整体替换，与 Rust `effective_for_slot` 同语义）。不看
 *  perMonitor——编辑视图始终展示覆盖内容，是否生效由页面提示。返回新对象，
 *  `monitorOverrides` 保留原表（页面仍需知道哪些槽位有覆盖）。 */
export function taskbarViewForSlot(taskbar: TaskbarSettings, slot: string): TaskbarSettings {
  const ov = taskbar.monitorOverrides[slot];
  if (!ov) return taskbar;
  return {
    ...taskbar,
    enabled: typeof ov.enabled === "boolean" ? ov.enabled : taskbar.enabled,
    states: ov.states ?? taskbar.states,
    rules: ov.rules ?? taskbar.rules,
    ignoredWindows: ov.ignoredWindows ?? taskbar.ignoredWindows
  };
}

/** 只写 `monitorOverrides[slot]`：patch 内出现的字段各自**整体**写入该槽位覆盖
 *  （其余覆盖字段与统一配置不动）；`patch === null` 删除该槽位覆盖。写入时顺带
 *  `perMonitor = true`（否则覆盖不生效，用户会以为改了没反应）；覆盖条数受
 *  TASKBAR_MAX_MONITOR_OVERRIDES 限制——已满且是新槽位时原样返回。 */
export function withTaskbarOverride(
  taskbar: TaskbarSettings,
  slot: string,
  patch: TaskbarOverridePatch | null
): TaskbarSettings {
  const key = slot.trim();
  if (!key) return taskbar;
  const overrides = { ...taskbar.monitorOverrides };
  if (patch === null) {
    if (!(key in overrides)) return taskbar;
    delete overrides[key];
    return { ...taskbar, monitorOverrides: overrides };
  }
  const isNew = !(key in overrides);
  if (isNew && Object.keys(overrides).length >= TASKBAR_MAX_MONITOR_OVERRIDES) return taskbar;
  const next: Partial<TaskbarSettings> = { ...(overrides[key] ?? {}) };
  for (const k of TASKBAR_OVERRIDE_KEYS) {
    if (patch[k] !== undefined) (next as Record<string, unknown>)[k] = patch[k];
  }
  overrides[key] = next;
  return { ...taskbar, perMonitor: true, monitorOverrides: overrides };
}

/** 该槽位覆盖里已出现的字段（页面徽标用；无覆盖 → 空数组）。 */
export function taskbarOverriddenKeys(taskbar: TaskbarSettings, slot: string): TaskbarOverrideKey[] {
  const ov = taskbar.monitorOverrides[slot];
  if (!ov) return [];
  return TASKBAR_OVERRIDE_KEYS.filter((k) => ov[k] !== undefined);
}

/** 清洗任务栏切片：任何缺失 / 类型错逐字段回出厂默认（D1/D2/D3），解析永不
 * 抛错；与 Rust TaskbarSettings::from_json_value 输出同构。
 * B4（审计修复）：monitorOverrides 按槽位键排序输出——TaskbarConfigSync 用
 * JSON.stringify(normalizeTaskbar(x)) 对账比较，而 Rust 侧 HashMap 的序列化
 * 键序是随机构建序；不排序时 ≥2 个覆盖槽位大概率「假性不等」，每次切片
 * 变化都整包重 apply（还会顺手打断钉住的预览）。 */
export function normalizeTaskbar(v: unknown): TaskbarSettings {
  const def = defaultTaskbarSettings();
  const src = asRecord(v);
  if (!src) return def;
  const overridesUnsorted: Record<string, Partial<TaskbarSettings>> = {};
  const rawOverrides = asRecord(src.monitorOverrides);
  if (rawOverrides) {
    for (const [slot, ov] of Object.entries(rawOverrides)) {
      if (!slot.trim() || Object.keys(overridesUnsorted).length >= TASKBAR_MAX_MONITOR_OVERRIDES) continue;
      const parsed = normalizeTaskbarOverride(ov);
      if (parsed) overridesUnsorted[slot] = parsed;
    }
  }
  const overrides: Record<string, Partial<TaskbarSettings>> = {};
  for (const slot of Object.keys(overridesUnsorted).sort()) {
    overrides[slot] = overridesUnsorted[slot];
  }
  return {
    enabled: boolOr(src.enabled, def.enabled),
    states: normalizeTaskbarStates(src.states, def.states),
    rules: normalizeTaskbarRules(src.rules),
    ignoredWindows: normalizeTaskbarIgnored(src.ignoredWindows, def.ignoredWindows),
    perMonitor: boolOr(src.perMonitor, def.perMonitor),
    monitorOverrides: overrides
  };
}
