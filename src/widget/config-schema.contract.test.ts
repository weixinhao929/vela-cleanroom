/**
 * M4 / ADR-0014 配置声明契约（机器门禁）。
 *
 * 三条不可退让的规则：
 *   A. 34 个注册类型都有一份配置声明（无字段也保留空声明）；
 *   B. 倍率类字段必须声明真实消费点（CSS 变量/源码令牌），且令牌在**非测试
 *      源码**里存在——挡住「声明了倍率但没有任何消费点」；
 *   C. quick 表只能是同一份声明的派生结果（quick-config-fields.ts 里不得再
 *      出现字段字面量或手写白名单）。
 */
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { WIDGET_CONFIG_SPECS, type FieldSpec, type SpecShape } from "./config-spec";
import { QUICK_CONFIG_FIELDS } from "./quick-config-fields";
import { WIDGET_REGISTRY } from "./registry";

const SRC = join(process.cwd(), "src");

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(p));
    else if (/\.(ts|tsx|css)$/.test(entry.name)) out.push(p);
  }
  return out;
}

/** 去掉注释，避免「消费点只写在注释里」也算数。 */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const consumerSources = walk(SRC)
  .filter((file) => !file.endsWith("config-spec.ts"))
  .filter((file) => !/\.test\.(ts|tsx)$/.test(file))
  .filter((file) => !file.includes(`${join("src", "types")}`))
  .map((file) => stripComments(readFileSync(file, "utf8")))
  .join("\n");

function fieldsOf(spec: { fields: unknown }): [string, FieldSpec][] {
  return Object.entries(spec.fields as SpecShape);
}

describe("配置声明单源（M4）", () => {
  it("每个注册类型都有配置声明（含空声明）", () => {
    const registered = WIDGET_REGISTRY.map((w) => w.type).sort();
    const declared = Object.keys(WIDGET_CONFIG_SPECS).sort();
    expect(declared).toEqual(registered);
  });

  it("倍率字段必须声明消费点，且消费点在源码里真实存在", () => {
    const problems: string[] = [];
    for (const [type, spec] of Object.entries(WIDGET_CONFIG_SPECS)) {
      for (const [key, field] of fieldsOf(spec)) {
        const meta = field.m;
        if (meta?.multiplier && !(meta.consumes?.length ?? 0)) {
          problems.push(`${type}.${key}：标记为倍率但没有 consumes`);
        }
        for (const token of meta?.consumes ?? []) {
          if (!consumerSources.includes(token)) {
            problems.push(`${type}.${key}：消费点 ${token} 在非测试源码中不存在`);
          }
        }
      }
    }
    expect(problems, problems.join("\n")).toEqual([]);
  });

  it("quick 表不再手写：派生文件里没有字段字面量/白名单", () => {
    const src = readFileSync(join(SRC, "widget", "quick-config-fields.ts"), "utf8");
    expect(src).not.toMatch(/\bkind:\s*["'](?:toggle|segment|slider|stepper|color|zones)["']/);
    expect(src).not.toMatch(/MINI_HONORED_FIELDS\s*:\s*Record/);
    expect(src).not.toMatch(/QUICK_CONFIG_FIELDS\s*:\s*Record/);
  });

  it("声明自身合法：数值默认值在区间内、枚举默认值在枚举内、quick 选项属于枚举", () => {
    const problems: string[] = [];
    const check = (type: string, key: string, field: FieldSpec): void => {
      const label = `${type}.${key}`;
      if (field.t === "int" || field.t === "float") {
        if (field.d < field.min || field.d > field.max) problems.push(`${label}：默认值 ${field.d} 越界`);
      }
      if (field.t === "enum" && !field.opts.includes(field.d)) {
        problems.push(`${label}：默认值 ${field.d} 不在枚举内`);
      }
      const quick = field.m?.quick;
      if (quick?.kind === "segment") {
        for (const option of quick.options ?? []) {
          if (field.t !== "enum" || !field.opts.includes(option.id)) {
            problems.push(`${label}：quick 选项 ${option.id} 不在 schema 枚举内`);
          }
        }
      }
      if (field.t === "obj") {
        for (const [childKey, child] of Object.entries(field.shape)) check(`${label}`, childKey, child);
      }
    };
    for (const [type, spec] of Object.entries(WIDGET_CONFIG_SPECS)) {
      for (const [key, field] of fieldsOf(spec)) check(type, key, field);
    }
    expect(problems, problems.join("\n")).toEqual([]);
  });

  it("quick 字段都有 label（弹层不出现空标签）", () => {
    const problems: string[] = [];
    for (const [type, fields] of Object.entries(QUICK_CONFIG_FIELDS)) {
      for (const field of fields) {
        if (!field.label.trim()) problems.push(`${type}.${field.key}`);
      }
    }
    expect(problems, problems.join("\n")).toEqual([]);
  });
});
