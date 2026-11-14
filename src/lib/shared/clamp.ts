/**
 * 数值钳制（数值型配置字段共用一份）：非数值 / 非有限数一律回落 fallback，
 * 合法值钳到 [min, max]——shelf 与 widget codec 各自曾有一份逐字相同的副本。
 */

/** 有限数取整并钳到 [min, max]；非数值回落 fallback。 */
export function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : fallback;
}

/** 有限数钳到 [min, max] 并保留小数（滑杆型字段用；clampInt 的 .round() 会把
 *  0.05 步进的倍率静默吸成整数）。非数值回落 fallback。 */
export function clampFloat(v: unknown, min: number, max: number, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;
}

/** 比例钳到 [0, 1]：shelf 的 `clampRatio` 与 dock codec 的 `clampOffset` 逐字相同。 */
export function clampUnit(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : fallback;
}
