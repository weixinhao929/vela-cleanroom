/**/
import { persistMirrored } from "./local-backup";
import { STYLE_PRESETS_KEY as KEY } from "./storage-keys";
import { sanitizeWidgetConfig, sanitizeWidgetConfigStrict } from "../widget/config-schemas";
import type { WidgetConfig } from "../widget/widget-config";

export type StylePreset = {
  id: string;
  name: string;
  /** 预设适用的组件类型（registry type）；跨类型不套用。 */
  widgetType: string;
  createdAt: number;
  /** 剥离内容字段后的样式配置（已过 zod schema 清洗）。 */
  config: WidgetConfig;
  /** 实例级不透明度（可选；0 是合法值，用 null 表示未记录）。 */
  opacity: number | null;
};

/** 各组件类型中「内容 / 导航状态」字段的剥离清单：这些不随预设走。 */
const CONTENT_FIELDS: Record<string, string[]> = {
  shortcuts: ["customShortcuts", "positions", "order", "layoutCols"],
  files: ["lastPath"]
};

function loadAll(): StylePreset[] {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (p): p is StylePreset =>
        !!p &&
        typeof p === "object" &&
        typeof (p as StylePreset).id === "string" &&
        typeof (p as StylePreset).name === "string" &&
        typeof (p as StylePreset).widgetType === "string" &&
        (p as StylePreset).config != null &&
        typeof (p as StylePreset).config === "object"
    );
  } catch {
    return [];
  }
}

function storeAll(list: StylePreset[]) {
  persistMirrored(KEY, JSON.stringify(list));
}

/** 列出预设；带 widgetType 时只列该类型。 */
export function listStylePresets(widgetType?: string): StylePreset[] {
  const all = loadAll();
  return widgetType ? all.filter((p) => p.widgetType === widgetType) : all;
}

/**
 * 剥离内容字段：预设只携带样式。未登记的类型原样保留（其配置本身即纯样式）。
 */
export function stripContentFields(widgetType: string, config: WidgetConfig): WidgetConfig {
  const drop = CONTENT_FIELDS[widgetType];
  if (!drop) return config;
  const next: WidgetConfig = {};
  for (const [k, v] of Object.entries(config)) {
    if (!drop.includes(k)) next[k] = v;
  }
  return next;
}

/**/
export function saveStylePreset(input: {
  widgetType: string;
  name: string;
  config: WidgetConfig;
  opacity?: number | null;
}): StylePreset {
  const name = input.name.trim() || suggestPresetName(input.widgetType);
  const config = stripContentFields(input.widgetType, sanitizeWidgetConfig(input.widgetType, input.config));
  const list = loadAll();
  const existing = list.find((p) => p.widgetType === input.widgetType && p.name === name);
  const preset: StylePreset = existing
    ? { ...existing, config, opacity: input.opacity ?? null }
    : {
        id: crypto.randomUUID(),
        name,
        widgetType: input.widgetType,
        createdAt: Date.now(),
        config,
        opacity: input.opacity ?? null
      };
  storeAll(existing ? list.map((p) => (p.id === preset.id ? preset : p)) : [...list, preset]);
  return preset;
}

/** 删除预设（按 id）。 */
export function deleteStylePreset(id: string) {
  storeAll(loadAll().filter((p) => p.id !== id));
}

/**
 * 套用合并：预设样式覆盖到目标当前配置上。预设已剥内容字段，内容自然
 * 保留目标自己的；纯函数，不落盘（调用方决定 sanitize 与持久化时机）。
 */
export function mergeStyleConfig(current: WidgetConfig, preset: StylePreset): WidgetConfig {
  return { ...current, ...preset.config };
}

/** 自动编号「预设 N」：取当前类型已有预设名未占用的最小序号。 */
export function suggestPresetName(widgetType: string): string {
  const taken = new Set(listStylePresets(widgetType).map((p) => p.name));
  for (let i = 1; i <= 999; i++) {
    const cand = `预设 ${i}`;
    if (!taken.has(cand)) return cand;
  }
  return `预设 ${Date.now()}`;
}

/**/
export function exportPresetsJson(): string {
  return JSON.stringify(loadAll());
}

/**
 * 导入预设包（presets.json 文本 → 合并入库）：
 * - 每条重新过 sanitizeWidgetConfig + 剥内容字段（包是外部输入，配置不可信）；
 * - id 重新生成（防与本地冲突、防外部 id 注入）；
 * - 同类型同名跳过（覆盖本地预设的意图由用户在本地操作，导入只增量）。
 */
export function importPresetsFromPackage(raw: string): { added: number; skipped: number } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { added: 0, skipped: 0 };
  }
  if (!Array.isArray(parsed)) return { added: 0, skipped: 0 };
  const list = loadAll();
  const taken = new Set(list.map((p) => `${p.widgetType}\u0000${p.name}`));
  let added = 0;
  let skipped = 0;
  for (const v of parsed) {
    if (!v || typeof v !== "object") {
      skipped++;
      continue;
    }
    const o = v as Record<string, unknown>;
    const name = typeof o.name === "string" ? o.name.trim() : "";
    const widgetType = typeof o.widgetType === "string" ? o.widgetType : "";
    if (!name || !widgetType || o.config == null || typeof o.config !== "object") {
      skipped++;
      continue;
    }
    const key = `${widgetType}\u0000${name}`;
    if (taken.has(key)) {
      skipped++;
      continue;
    }
    // 严格清洗：外部包只保留 schema 已知键（未登记类型得空配置，等效废条目但不炸）。
    const config = stripContentFields(widgetType, sanitizeWidgetConfigStrict(widgetType, o.config));
    const opacity = typeof o.opacity === "number" && o.opacity >= 0 && o.opacity <= 1 ? o.opacity : null;
    list.push({ id: crypto.randomUUID(), name, widgetType, createdAt: Date.now(), config, opacity });
    taken.add(key);
    added++;
  }
  if (added > 0) storeAll(list);
  return { added, skipped };
}
