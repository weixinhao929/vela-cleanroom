/**
 * 外观作用域：哪个窗口用哪份主题快照。
 *
 * 分体主题（浮窗独立明暗档）此前靠「SettingsSync 先写全局、FloatingThemeSync
 * 后写覆盖」的挂载顺序保证优先级；顺序一乱（新增窗口、条件挂载）就会把
 * 浮窗档盖回全局。这里把「窗口 → 作用域 → 快照」抽成纯函数，写入端只有
 * 一个（lib/appearance），优先级不再依赖组件挂载顺序。
 *
 * 作用域判据只读 {@link themeInputs} 里的两个维度（themeMode / floatingThemeMode）
 * ——字段清单在 lib/appearance-fields 单点定义，与变更检测共用，避免解析端
 * 再抄一份。
 */
import { currentWindowLabel } from "./tauri";
import { themeInputs, type ThemeInputs } from "./appearance-fields";
import type { SettingsState } from "../store/settings-store";

export type AppearanceScope = "desktop" | "settings" | "floating";

/** 设置窗与速记窗消费浮窗档；其余窗口（桌面层 / 卫星窗）跟随全局档。 */
export function appearanceScopeForWindow(label: string = currentWindowLabel() ?? ""): AppearanceScope {
  if (label === "settings") return "settings";
  if (label === "quick-note") return "floating";
  return "desktop";
}

/**
 * 按作用域解出生效明暗档（本模块与 lib/appearance 的唯一判据）。
 *
 * @param scope - 窗口作用域。
 * @param inputs - 主题输入切片（至少含 themeMode / floatingThemeMode）。
 * @returns 本窗实际生效的 themeMode（follow / desktop 时即全局档）。
 */
export function resolveThemeMode(
  scope: AppearanceScope,
  inputs: Pick<ThemeInputs, "themeMode" | "floatingThemeMode">
): ThemeInputs["themeMode"] {
  if (scope === "desktop" || inputs.floatingThemeMode === "follow") return inputs.themeMode;
  return inputs.floatingThemeMode;
}

/**
 * 按作用域把设置态换成实际生效的快照（follow / desktop 原样返回同一引用）。
 *
 * @param scope - 窗口作用域。
 * @param state - 当前设置态。
 * @returns 生效快照（仅 themeMode 可能被浮窗档覆盖）。
 */
export function resolveAppearanceSnapshot(scope: AppearanceScope, state: SettingsState): SettingsState {
  const mode = resolveThemeMode(scope, themeInputs(state));
  if (mode === state.themeMode) return state;
  return { ...state, themeMode: mode };
}
