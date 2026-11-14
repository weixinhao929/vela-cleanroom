/**
 * 组件配置的 zod schema 构建层（M4 / ADR-0014）。
 *
 * 字段只在 `config-spec.ts` 声明一次；本文件把声明编译成 zod：
 *  - 错误/越界一律回退默认值（`.catch`），与历史行为逐字段等价；
 *  - `defaultWidgetConfig` / `sanitizeWidgetConfig` / `validateWidgetConfig`
 *    仍从这里导出，消费方无需改路径；
 *  - quick 表与迷你白名单由 config-spec 直接派生，本文件不再维护任何清单。
 */
import { z } from "zod";
import type { WidgetConfig } from "./widget-config";
import {
  SKETCH_BRUSH_MAX,
  SKETCH_BRUSH_MIN,
  WIDGET_CONFIG_SPECS,
  type FieldSpec,
  type SpecShape,
  type WidgetSpecType
} from "./config-spec";

export { SKETCH_BRUSH_MAX, SKETCH_BRUSH_MIN };
export type { WidgetSpecType };

/* ---------------------------- 类型推导 ---------------------------- */

/** 字段声明 → 清洗后的 TS 类型（不依赖 zod 推断，保持类型可读）。 */
type OutField<S> = S extends { t: "bool" }
  ? S extends { opt: true }
    ? boolean | undefined
    : boolean
  : S extends { t: "int" | "float" | "number" }
    ? number
    : S extends { t: "enum"; opts: readonly (infer U)[] }
      ? U
      : S extends { t: "string" }
        ? string
        : S extends { t: "any" }
          ? unknown
          : S extends { t: "obj"; shape: infer SH extends SpecShape }
            ? { [K in keyof SH]: OutField<SH[K]> }
            : S extends { t: "array"; item: infer I }
              ? OutField<I>[]
              : S extends { t: "record"; value: infer V }
                ? Record<string, OutField<V>>
                : never;

type ShapeOut<S extends SpecShape> = { [K in keyof S]: OutField<S[K]> };

/** 某类型配置清洗后的类型：未登记的类型退化为自由键值对。交叉 `WidgetConfig`
 *  保留 schema 未覆盖的前向兼容键（sanitizeWidgetConfig 会原样带出它们）。 */
export type WidgetConfigOf<T extends string> = T extends WidgetSpecType
  ? ShapeOut<(typeof WIDGET_CONFIG_SPECS)[T]["fields"]> & WidgetConfig
  : WidgetConfig;

/* ---------------------------- zod 构建 ---------------------------- */

const enumOf = (opts: readonly string[]) => z.enum(opts as [string, ...string[]]);

/** 严格构建（无 default/catch）：用于数组元素、record 值与 required 字段。
 *  这样单个非法元素仍会让整表/整条按历史语义失败，而不是被逐项填默认。 */
function buildStrict(spec: FieldSpec): z.ZodTypeAny {
  switch (spec.t) {
    case "bool":
      return z.boolean();
    case "int": {
      const base = z.number().int().min(spec.min).max(spec.max);
      return spec.xf ? base.transform(spec.xf) : base;
    }
    case "float":
      return z.number().min(spec.min).max(spec.max);
    case "number":
      return z.number();
    case "enum":
      return enumOf(spec.opts);
    case "string":
      return spec.pattern ? z.string().regex(spec.pattern) : z.string();
    case "any":
      return z.unknown();
    case "obj":
      return buildObject(spec.shape);
    case "array":
      return z.array(buildStrict(spec.item));
    case "record":
      return z.record(z.string(), z.unknown());
    default:
      throw new Error("[config-schemas] unknown field kind");
  }
}

function defaultOf(spec: FieldSpec): unknown {
  switch (spec.t) {
    case "bool":
      return spec.d;
    case "int":
    case "float":
    case "number":
    case "enum":
    case "string":
      return spec.d;
    case "array":
      return [...spec.d];
    case "record":
      return { ...spec.d };
    case "obj":
      return Object.fromEntries(Object.entries(spec.shape).map(([k, v]) => [k, defaultOf(v)]));
    default:
      throw new Error("[config-schemas] unknown field kind");
  }
}

function buildField(spec: FieldSpec): z.ZodTypeAny {
  if (spec.opt) return buildStrict(spec).optional();
  if (spec.req) return buildStrict(spec);

  switch (spec.t) {
    case "bool":
      return z.boolean().default(spec.d).catch(spec.d);
    case "int": {
      /* 顺序与历史一致：default/catch 先补齐，再跑字段变换（cellWidth 吸附）。 */
      const base = z.number().int().min(spec.min).max(spec.max).default(spec.d).catch(spec.d);
      return spec.xf ? base.transform(spec.xf) : base;
    }
    case "float":
      return z.number().min(spec.min).max(spec.max).default(spec.d).catch(spec.d);
    case "number":
      return z.number().default(spec.d).catch(spec.d);
    case "enum":
      return enumOf(spec.opts).default(spec.d).catch(spec.d);
    case "string": {
      const base = spec.pattern ? z.string().regex(spec.pattern) : z.string();
      return base.default(spec.d).catch(spec.d);
    }
    case "obj": {
      const fallback = defaultOf(spec) as Record<string, unknown>;
      return buildObject(spec.shape).default(fallback).catch(fallback);
    }
    case "array": {
      const fallback = [...spec.d];
      if (spec.item.t === "obj") {
        const itemSchema = buildField(spec.item);
        return z
          .array(z.unknown())
          .default(fallback)
          .catch(fallback)
          .transform((arr) =>
            arr.flatMap((item) => {
              const parsed = itemSchema.safeParse(item);
              return parsed.success ? [parsed.data] : [];
            })
          );
      }
      /* 原始值数组：元素严格校验，任一非法即整表回退（历史 .catch 语义）。 */
      return z.array(buildStrict(spec.item)).default(fallback).catch(fallback);
    }
    case "record": {
      const fallback = { ...spec.d };
      const valueSchema = buildStrict(spec.value);
      return z
        .record(z.string(), z.unknown())
        .default(fallback)
        .catch(fallback)
        .transform((obj) => {
          const out: Record<string, unknown> = {};
          for (const [key, value] of Object.entries(obj)) {
            const parsed = valueSchema.safeParse(value);
            if (parsed.success) out[key] = parsed.data;
          }
          return out;
        });
    }
    default:
      throw new Error("[config-schemas] unknown field kind");
  }
}

function buildObject(shape: SpecShape): z.ZodObject<z.ZodRawShape> {
  const out: Record<string, z.ZodTypeAny> = {};
  for (const [key, spec] of Object.entries(shape)) out[key] = buildField(spec);
  return z.object(out);
}

function buildSchema<S extends SpecShape>(shape: S): z.ZodType<ShapeOut<S>> {
  return buildObject(shape) as unknown as z.ZodType<ShapeOut<S>>;
}

/* ---------------------------- 对外 schema ---------------------------- */

export const sketchConfigSchema = buildSchema(WIDGET_CONFIG_SPECS.sketch.fields);
const musicConfigSchema = buildSchema(WIDGET_CONFIG_SPECS.music.fields);

/** 类型 → schema。nowplaying 与 music 共用同一份字段声明（构建一次即可）。 */
export const WIDGET_CONFIG_SCHEMAS: Record<string, z.ZodTypeAny> = Object.fromEntries(
  (Object.keys(WIDGET_CONFIG_SPECS) as WidgetSpecType[]).map((type) => [
    type,
    type === "nowplaying" ? musicConfigSchema : buildSchema(WIDGET_CONFIG_SPECS[type].fields)
  ])
);

/* ---------------------------- 读写 API ---------------------------- */

/** 返回某类型小组件的默认配置（无字段的类型返回空对象）。 */
export function defaultWidgetConfig(type: string): WidgetConfig {
  const schema = WIDGET_CONFIG_SCHEMAS[type];
  if (!schema) return {};
  return schema.parse({}) as WidgetConfig;
}

/**
 * 清洗并补全一份配置：类型错误字段回退到默认、缺失字段补默认值、未知字段
 * 保留。用于加载时保证设置页与校验读到的都是合法数据。
 */
export function sanitizeWidgetConfig(type: string, config: unknown): WidgetConfig {
  const schema = WIDGET_CONFIG_SCHEMAS[type];
  if (!schema) return (config && typeof config === "object" ? config : {}) as WidgetConfig;
  const input = (config && typeof config === "object" ? config : {}) as Record<string, unknown>;
  const { data } = schema.safeParse(input);
  // zod 默认丢弃未知字段；这里把 schema 未覆盖的键拼回来，避免合法数据被清除。
  return { ...input, ...(data as Record<string, unknown>) } as WidgetConfig;
}

/**/
export function sanitizeWidgetConfigStrict(type: string, config: unknown): WidgetConfig {
  const schema = WIDGET_CONFIG_SCHEMAS[type];
  if (!schema) return {};
  const input = (config && typeof config === "object" ? config : {}) as Record<string, unknown>;
  const { data } = schema.safeParse(input);
  return (data ?? {}) as Record<string, unknown> as WidgetConfig;
}

/**
 * 校验配置是否合法。因所有 schema 均带 `.default()`/`.catch()`，解析恒成功，
 * 返回类型固定为 `{ success: true; data: WidgetConfig }`。
 */
export function validateWidgetConfig(type: string, config: unknown): { success: true; data: WidgetConfig } {
  if (!WIDGET_CONFIG_SCHEMAS[type]) {
    return { success: true, data: (config && typeof config === "object" ? config : {}) as WidgetConfig };
  }
  // 非对象输入（字符串/数字/数组）直接落空对象：顶层裸 z.object 无 .catch()，
  // safeParse 失败时 data 为 undefined，强转会把 undefined 当合法配置外泄。
  const input = config && typeof config === "object" ? config : {};
  const parsed = WIDGET_CONFIG_SCHEMAS[type].safeParse(input);
  return { success: true, data: parsed.data as WidgetConfig };
}
