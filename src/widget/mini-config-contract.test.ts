/**
 * 迷你形态配置契约（M4 起由 schema 元数据派生）。
 *
 * 同一份 widget-config 被三种形态读——画布卡片 / 磁贴表面（`<Type>Mini`）/
 * 侧栏与杂项迷你卡（`ShelfMini`）。schema 里的 `scope` 声明字段在哪些形态
 * 生效；这里对**源码文本**立契约（jsdom 渲染不出「弹层缺项」这种行为）：
 *
 *   A. `<Type>Mini` 读取的 config 键 ⊆ `MINI_READ_FIELDS`（scope 含 tile）∪ 数据键；
 *   B. 磁贴私有弹层的字段 ⊆ quick 表 ⊆ schema；
 *   C. 侧栏迷你卡读取的 config 键 ⊆ `SHELF_MINI_FIELDS`（scope 含 mini）。
 */
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { defaultWidgetConfig } from "./config-schemas";
import {
  MINI_HONORED_FIELDS,
  MINI_READ_FIELDS,
  QUICK_CONFIG_FIELDS,
  SHELF_MINI_FIELDS,
  miniConfigFields
} from "./quick-config-fields";

const MINI_DIR = join(process.cwd(), "src", "widget", "widgets", "mini");
/* §3.17：侧栏迷你卡按域拆在 `shelf/mini/views/*.tsx`，契约扫整目录（拼接后按函数切片）。 */
const SHELF_MINI_DIR = join(process.cwd(), "src", "widget", "shelf", "mini", "views");
const read = (file: string): string => readFileSync(join(MINI_DIR, file), "utf8");
const readShelfMiniSources = (): string =>
  readdirSync(SHELF_MINI_DIR)
    .filter((f) => f.endsWith(".tsx") && !f.endsWith(".test.tsx"))
    .map((f) => readFileSync(join(SHELF_MINI_DIR, f), "utf8"))
    .join("\n");

/** Mini 会读、但不是用户可配设置的数据键（组件自己写入的运行态/内容）。 */
const MINI_DATA_KEYS: Record<string, readonly string[]> = {
  misc: ["items"]
};

/** 从源码里抽 `config.X` / `config["X"]` / `const { a, b } = config` 的键。
 *  先剥注释：注释里提到的旧字段（如 `config.city`）不是读取点。 */
function configKeysIn(raw: string): string[] {
  const src = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
  const keys = new Set<string>();
  for (const m of src.matchAll(/\b(?:config|cfg)\??\.([A-Za-z_$][\w$]*)/g)) keys.add(m[1]);
  for (const m of src.matchAll(/\b(?:config|cfg)\[\s*["']([^"']+)["']\s*\]/g)) keys.add(m[1]);
  for (const m of src.matchAll(/const\s*\{([^}]*)\}\s*=\s*(?:config|cfg)\b/gs)) {
    for (const part of m[1].split(",")) {
      const name = part.split(":")[0].split("=")[0].trim();
      if (/^[A-Za-z_$][\w$]*$/.test(name)) keys.add(name);
    }
  }
  return [...keys];
}

/** 取某个顶层函数的源码切片（到下一个顶层 function/const/export function 为止）。 */
function functionSource(src: string, name: string): string {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`源码里找不到 ${name}`);
  const rest = src.slice(start);
  const next = rest.slice(1).search(/\n(?:function|const|export function) /);
  return next < 0 ? rest : rest.slice(0, next + 1);
}

const miniFiles = readdirSync(MINI_DIR).filter((f) => f.endsWith("Mini.tsx") && !f.endsWith(".test.tsx"));

describe("迷你磁贴配置契约", () => {
  it("每个 <Type>Mini 读取的 config 键都在 schema 的 tile 作用域内（或显式数据键）", () => {
    const problems: string[] = [];
    for (const file of miniFiles) {
      const type = file.slice(0, -"Mini.tsx".length).toLowerCase();
      const allowed = new Set([...(MINI_READ_FIELDS[type] ?? []), ...(MINI_DATA_KEYS[type] ?? [])]);
      for (const key of configKeysIn(read(file))) {
        if (!allowed.has(key)) problems.push(`${type}.${key}（${file} 读，但 schema 没标 tile 作用域）`);
      }
    }
    expect(problems, problems.join("\n")).toEqual([]);
  });

  it("磁贴私有弹层的字段 ⊆ quick 表 ⊆ schema", () => {
    const problems: string[] = [];
    for (const [type, keys] of Object.entries(MINI_HONORED_FIELDS)) {
      const quickKeys = new Set((QUICK_CONFIG_FIELDS[type] ?? []).map((f) => f.key));
      const defaults = defaultWidgetConfig(type);
      for (const key of keys) {
        if (!quickKeys.has(key)) problems.push(`${type}.${key} 不在 QUICK_CONFIG_FIELDS（弹层无控件元数据）`);
        if (!(key in defaults)) problems.push(`${type}.${key} 不在 ${type} schema（写入会被 sanitize 改回默认）`);
      }
    }
    expect(problems, problems.join("\n")).toEqual([]);
  });

  it("tile 作用域声明的每个键都在 schema 内（防元数据漂移）", () => {
    const problems: string[] = [];
    for (const [type, keys] of Object.entries(MINI_READ_FIELDS)) {
      const defaults = defaultWidgetConfig(type);
      for (const key of keys) if (!(key in defaults)) problems.push(`${type}.${key}`);
    }
    expect(problems, problems.join("\n")).toEqual([]);
  });

  it("miniConfigFields 顺序与 quick 表一致；未登记类型返回空数组", () => {
    for (const [type, keys] of Object.entries(MINI_HONORED_FIELDS)) {
      const got = miniConfigFields(type).map((f) => f.key);
      expect(got.slice().sort(), type).toEqual([...keys].sort());
      const quickOrder = (QUICK_CONFIG_FIELDS[type] ?? []).map((f) => f.key).filter((k) => keys.includes(k));
      expect(got, `${type} 顺序`).toEqual(quickOrder);
    }
    expect(miniConfigFields("todo")).toEqual([]);
    expect(miniConfigFields("not-a-type")).toEqual([]);
  });
});

describe("侧栏 / 杂项迷你卡配置契约", () => {
  /** 类型 → 读取 widget-config 的 ShelfMini 视图函数。 */
  const SHELF_VIEWS: Record<string, string> = {
    clock: "ClockView",
    calendar: "CalendarView",
    weather: "WeatherView",
    countdown: "CountdownView",
    system: "SystemView"
  };

  it("ShelfMini 读取的 config 键都在 schema 的 mini 作用域内", () => {
    const src = readShelfMiniSources();
    const problems: string[] = [];
    for (const [type, fn] of Object.entries(SHELF_VIEWS)) {
      const allowed = new Set(SHELF_MINI_FIELDS[type] ?? []);
      for (const key of configKeysIn(functionSource(src, fn))) {
        if (!allowed.has(key)) problems.push(`${type}.${key}（${fn} 读，但 schema 没标 mini 作用域）`);
      }
    }
    expect(problems, problems.join("\n")).toEqual([]);
  });
});
