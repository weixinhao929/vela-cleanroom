/**
 * 侧栏色相芯片：`--h` 色相 + `--h-ink` 前景墨色。
 *
 * 色块芯片（--h）上的前景按亮度选择（同 theme-engine --btn-fg 口径）：固定
 * 色板里的绿/琥珀等中亮色上写死白字只有 ≈1.9:1，settings.css 消费 --h-ink。
 * --h 传 CSS 值（var(--accent)）时无法测亮度，直接借用引擎按主色亮度算好
 * 的 --btn-fg。
 */
import type { CSSProperties } from "react";

import { luminance } from "../../../lib/color";

/** 动态「显示器」分区的芯片色。 */
export const MONITOR_HUE = "#14b8a6";
/** 「视图」节点芯片色。 */
export const VIEW_HUE = "#a78bfa";
/** 「编辑小组件」芯片色。 */
export const EDIT_HUE = "#0ea5e9";

export function hueChipStyle(hue: string): CSSProperties {
  const ink = hue.startsWith("var(") ? "var(--btn-fg)" : luminance(hue) > 0.55 ? "#0a0e1a" : "#ffffff";
  return { "--h": hue, "--h-ink": ink } as CSSProperties;
}
