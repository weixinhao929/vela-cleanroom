import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SKETCH_BRUSH_MAX, SKETCH_BRUSH_MIN, WIDGET_CONFIG_SCHEMAS, defaultWidgetConfig } from "./config-schemas";
import { MINI_HONORED_FIELDS, QUICK_CONFIG_FIELDS, miniConfigFields } from "./quick-config-fields";

/**
 * B1 就地配置弹层的 quick 字段标记表与 zod schema 的一致性守卫：
 * 表只描述呈现，默认值/范围以 schema 为准——这里逐项断言二者不漂移。
 * （schema 全字段带 .default/.catch，parse 恒成功；越界值会被 catch 回默认，
 *  所以「parse(x) === x」即「x 在 schema 合法范围内」。）
 */

/** 用 schema 判定单个字段值是否原样通过（未被 catch/default 改写）。 */
function roundTrip(type: string, key: string, value: unknown): boolean {
  const schema = WIDGET_CONFIG_SCHEMAS[type];
  const parsed = schema.safeParse({ [key]: value });
  if (!parsed.success) return false;
  return (parsed.data as Record<string, unknown>)[key] === value;
}

/**
 * M4：quick 表由 schema 派生后，**展示顺序**必须与历史弹层完全一致
 * （派生只改变来源，不改变用户已经熟悉的位置）。这份期望表是测试夹具，
 * 不是生产清单；生产顺序由 config-spec 的字段声明 + QUICK_FIELD_ORDER 决定。
 */
const EXPECTED_ORDER: Record<string, string[]> = {
  clock: ["face", "showSeconds", "hour12", "style", "dateStyle", "fontScale", "color", "zones"],
  todo: ["showCompleted", "showCount", "showFilter", "sortOrder"],
  pomodoro: ["spinRing"],
  deadlines: ["showCompleted", "showOverdue", "showUrgency", "sortOrder"],
  analytics: ["days", "showMonthHeatmap"],
  notes: ["showSearch", "showCount", "markdown", "sortBy"],
  sketch: ["defaultBrushSize", "bgMode", "defaultColor"],
  system: ["compactMode", "showTrend", "networkMode", "alertThreshold", "refreshInterval"],
  hardware: ["showTrend", "showStaticInfo", "showUptimeProcess", "refreshInterval"],
  calendar: ["viewMode", "showLunar", "firstDayOfWeek", "showCellEvents", "compact"],
  weather: ["unit", "showForecast", "showHourly", "refreshInterval"],
  sysbar: ["fontSize", "separator", "transparent", "refreshInterval"],
  shortcuts: ["showLabels", "folderPreview", "columns"],
  files: ["showHidden", "sortBy", "sortOrder", "nameDisplay", "viewMode"],
  calculator: ["scientificMode", "showHistory", "angleMode"],
  unitconverter: ["showExtended", "showHistory", "rememberCategory"],
  colorpicker: ["autoCopy", "showHistory", "historyCap"],
  bookmarks: ["layout", "sortBy", "showFavicon"],
  music: ["layout", "mode", "visualStyle", "colorMode", "showStatusText"],
  nowplaying: ["showSeekbar", "centerTitle", "showModeButtons", "wheelVolume"],
  bluetooth: ["layout", "showDisconnected", "autoRefreshSeconds"],
  gallery: ["columns", "thumbShape", "driftWall"],
  habit: ["showCompleted", "showStreak", "showCount"],
  countdown: ["defaultPreset", "loopAfterComplete", "notifyOnEnd"],
  email: ["showUnreadOnly", "notifyNewMail", "refreshInterval"],
  timetable: ["layout", "compact", "showLocation"],
  todayoverview: ["showTasks", "showWeather", "showGreeting", "showEvents", "maxTasks"],
  stopwatch: ["showCentis", "lapLimit"]
};

describe("QUICK_CONFIG_FIELDS 派生顺序", () => {
  it("与历史弹层顺序逐项一致", () => {
    for (const [type, keys] of Object.entries(EXPECTED_ORDER)) {
      expect(
        (QUICK_CONFIG_FIELDS[type] ?? []).map((f) => f.key),
        type
      ).toEqual(keys);
    }
  });
});

describe("QUICK_CONFIG_FIELDS 与 schema 一致", () => {
  it("每个 quick 条目都有对应 schema，且字段存在于 schema shape", () => {
    for (const [type, fields] of Object.entries(QUICK_CONFIG_FIELDS)) {
      expect(WIDGET_CONFIG_SCHEMAS[type], `widget type ${type} 缺少 schema`).toBeTruthy();
      const defaults = defaultWidgetConfig(type);
      for (const f of fields) {
        expect(f.key in defaults, `${type}.${f.key} 不在 ${type} schema 的字段集中`).toBe(true);
      }
    }
  });

  it("toggle 字段默认值为 boolean", () => {
    for (const [type, fields] of Object.entries(QUICK_CONFIG_FIELDS)) {
      const defaults = defaultWidgetConfig(type);
      for (const f of fields) {
        if (f.kind === "toggle") {
          expect(typeof defaults[f.key], `${type}.${f.key}`).toBe("boolean");
        }
      }
    }
  });

  it("segment 字段：schema 默认值在选项内，且每个选项 id 均可通过 schema 解析", () => {
    for (const [type, fields] of Object.entries(QUICK_CONFIG_FIELDS)) {
      const defaults = defaultWidgetConfig(type);
      for (const f of fields) {
        if (f.kind !== "segment") continue;
        const ids = f.options.map((o) => o.id);
        expect(
          ids.includes(defaults[f.key] as string),
          `${type}.${f.key} 的 schema 默认值 ${String(defaults[f.key])} 不在 quick 选项 [${ids.join(",")}] 内`
        ).toBe(true);
        for (const id of ids) {
          expect(roundTrip(type, f.key, id), `${type}.${f.key} 选项 ${id} 被 schema 拒绝`).toBe(true);
        }
      }
    }
  });

  it("slider/stepper 字段：min/max/step 均在 schema 范围内，默认值落在区间内", () => {
    for (const [type, fields] of Object.entries(QUICK_CONFIG_FIELDS)) {
      const defaults = defaultWidgetConfig(type);
      for (const f of fields) {
        if (f.kind !== "slider" && f.kind !== "stepper") continue;
        const label = `${type}.${f.key}`;
        expect(roundTrip(type, f.key, f.min), `${label} min=${f.min} 越界`).toBe(true);
        expect(roundTrip(type, f.key, f.max), `${label} max=${f.max} 越界`).toBe(true);
        if (f.step !== undefined) {
          expect(roundTrip(type, f.key, f.min + f.step), `${label} min+step 越界（step 与 schema 范围不匹配）`).toBe(
            true
          );
        }
        const d = defaults[f.key] as number;
        expect(d >= f.min && d <= f.max, `${label} 默认值 ${d} 不在 [${f.min},${f.max}]`).toBe(true);
      }
    }
  });

  it("color 字段默认值为 string；zones 字段默认值为数组", () => {
    for (const [type, fields] of Object.entries(QUICK_CONFIG_FIELDS)) {
      const defaults = defaultWidgetConfig(type);
      for (const f of fields) {
        if (f.kind === "color") expect(typeof defaults[f.key], `${type}.${f.key}`).toBe("string");
        if (f.kind === "zones") expect(Array.isArray(defaults[f.key]), `${type}.${f.key}`).toBe(true);
      }
    }
  });

  it("quick 条目数克制：非时钟类型 ≤ 5 项（时钟因承接遗留弹层独有字段豁免）", () => {
    for (const [type, fields] of Object.entries(QUICK_CONFIG_FIELDS)) {
      const cap = type === "clock" ? 8 : 5;
      expect(fields.length, `${type} 有 ${fields.length} 个 quick 字段`).toBeLessThanOrEqual(cap);
    }
  });
});

/**
 * FW1-11：画笔粗细三处一致（schema 1–20 / 设置页快捷滑杆 1–20 / 画布内滑杆
 * 1–20）。此前画布内滑杆写死 max=14，设置里选的 15–20 一拖就被降级——这里
 * 对 quick 表与 **SketchWidget 源码文本**同时立契约（jsdom 里画布取不到
 * 2D context，无法渲染断言，同 mini-config-contract 的 readCss 先例）。
 */
describe("FW1-11 画笔粗细三处一致", () => {
  it("quick 滑杆边界与 schema 常量一致", () => {
    const field = (QUICK_CONFIG_FIELDS.sketch ?? []).find((f) => f.key === "defaultBrushSize");
    expect(field, "sketch.defaultBrushSize 不在 quick 表").toBeTruthy();
    const slider = field as { kind: string; min: number; max: number };
    expect(slider.kind).toBe("slider");
    expect(slider.min).toBe(SKETCH_BRUSH_MIN);
    expect(slider.max).toBe(SKETCH_BRUSH_MAX);
  });

  it("SketchWidget 画布滑杆引用同一组常量（不再写死 14）", () => {
    const src = readFileSync(join(process.cwd(), "src", "widget", "widgets", "SketchWidget.tsx"), "utf8");
    const range = src.slice(src.indexOf('className="widget-range"'));
    expect(range.slice(0, 400)).toContain("max={SKETCH_BRUSH_MAX}");
    expect(range.slice(0, 400)).toContain("min={SKETCH_BRUSH_MIN}");
    expect(src).not.toMatch(/max=\{14\}/);
  });
});

/**
 * 迷你形态白名单一致性（2026-10-17）：MINI_HONORED_FIELDS 是「磁贴配置弹层
 * 只渲染这些」与「对应 Mini 组件要读这些」之间的契约——键拼错、字段被改名、
 * 或登记了 quick 表里不存在的 key，都会让磁贴重新出现「配置了没反应」，
 * 这里逐条钉住。
 */
describe("MINI_HONORED_FIELDS 与 quick 表一致", () => {
  it("登记的每个 key 都存在于该类型的 quick 字段表", () => {
    for (const [type, keys] of Object.entries(MINI_HONORED_FIELDS)) {
      const quickKeys = new Set((QUICK_CONFIG_FIELDS[type] ?? []).map((f) => f.key));
      expect(quickKeys.size, `${type} 没有 quick 字段表`).toBeGreaterThan(0);
      for (const key of keys) expect(quickKeys.has(key), `${type}.${key} 不在 quick 表`).toBe(true);
    }
  });

  it("miniConfigFields 只返回登记过的字段，且顺序与 quick 表一致", () => {
    for (const [type, keys] of Object.entries(MINI_HONORED_FIELDS)) {
      const got = miniConfigFields(type).map((f) => f.key);
      expect(got.slice().sort(), type).toEqual(keys.slice().sort());
      const quickOrder = (QUICK_CONFIG_FIELDS[type] ?? []).map((f) => f.key).filter((k) => keys.includes(k));
      expect(got, `${type} 顺序`).toEqual(quickOrder);
    }
  });

  it("未登记的类型返回空数组（= 磁贴无配置项，菜单置灰）", () => {
    expect(miniConfigFields("todo")).toEqual([]);
    expect(miniConfigFields("music")).toEqual([]);
    expect(miniConfigFields("not-a-type")).toEqual([]);
  });
});
