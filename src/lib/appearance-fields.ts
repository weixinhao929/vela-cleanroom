/**
 * 外观相关字段公共清单（浅比较 selector 用）：SettingsSync（变更检测）与外观
 * 作用域快照（lib/appearance-scope 的 resolveAppearanceSnapshot）共用同一份——
 * 新增外观字段只改这里，杜绝手写清单漂移（二轮修复 P2：此前两处各抄一份
 * 23 项，靠注释提醒人工同步）。
 *
 * 分两层，因为「主题引擎消费的字段」与「决定生效明暗档的字段」来源不同：
 *  - {@link appearanceSettingsFields}：`applySettings` 的全部入参来源（外观 +
 *    动效环境 + reduceEffects），全部平铺顶层；
 *  - {@link appearanceScopeFields}：作用域叠加维度（浮窗独立明暗档），它不参与
 *    上色本身，只决定「本窗用哪一档」；
 *  - {@link themeInputs}：上两者合并后的**唯一主题输入派生**——变更检测
 *    （SettingsSync selector）与快照解析（resolveAppearanceSnapshot）都用它，
 *    所以浮窗档翻转也会触发本窗重绘（此前不在 selector 里，设置窗切浮窗档
 *    要等下一次外观变化才生效）。
 *
 * 独立 lib 模块而非从 SettingsSync.tsx 导出：react-refresh 门禁要求组件
 * 文件只导出组件（fast refresh 边界）。
 */
import type { SettingsState } from "../store/settings-store";

/** 主题引擎（`applySettings`）消费的字段全集。 */
export function appearanceSettingsFields(s: SettingsState) {
  return {
    preset: s.preset,
    themeMode: s.themeMode,
    primaryColor: s.primaryColor,
    customColors: s.customColors,
    zoom: s.zoom,
    font: s.font,
    fontSize: s.fontSize,
    widgetBackground: s.widgetBackground,
    widgetOpacity: s.widgetOpacity,
    settingsWindowOpacity: s.settingsWindowOpacity,
    cornerRadius: s.cornerRadius,
    spacing: s.spacing,
    blur: s.blur,
    reduceEffects: s.general.reduceEffects,
    enableAnimations: s.extra.enableAnimations,
    animationSpeed: s.extra.animationSpeed,
    animationDuration: s.extra.animationDuration,
    animationMode: s.extra.animationMode,
    widgetEntrance: s.extra.widgetEntrance,
    viewTransition: s.extra.viewTransition,
    // 特效独立开关驱动 applySettings 重写 data-fx-off（CSS 侧门控）。
    // 此前不在此列：当前窗口切换开关后 JS 侧立即生效，但 CSS 门控的
    // 特效（侧栏流光/扫光等）须等重启或改其他外观项才刷新。
    fxToggles: s.extra.fxToggles,
    // B3 自定义曲线：--ease-custom / --ease-entrance 同样由 applySettings 写入。
    customEase: s.extra.customEase,
    customEaseEnabled: s.extra.customEaseEnabled,
    // P1-04：低功耗动效驱动 data-low-power-motion 与 data-fx-off 的强制集。
    // 此前不在此列 → 开关翻转不触发 SettingsSync 的 effect（store 里改了、
    // CSS 一直不变），必须在 selector 字段集里。
    lowPowerMotion: s.extra.lowPowerMotion
  };
}

/** 作用域叠加输入：浮窗是否以自己的明暗档覆盖全局（见 lib/appearance-scope）。 */
function appearanceScopeFields(s: SettingsState) {
  return { floatingThemeMode: s.floatingThemeMode };
}

/**
 * 唯一的「主题输入」派生：外观字段 + 作用域字段。
 *
 * 变更检测与快照解析共用（两处都不许再手写字段清单）：
 *  - `SettingsSync` 的 selector：`useShallow(themeInputs)`；
 *  - `resolveAppearanceSnapshot(scope, state)`：`resolveThemeMode` 只从这份输入
 *    里读 themeMode / floatingThemeMode。
 */
export function themeInputs(s: SettingsState) {
  return { ...appearanceSettingsFields(s), ...appearanceScopeFields(s) };
}

/** 主题输入快照类型（由 themeInputs 单点派生）。 */
export type ThemeInputs = ReturnType<typeof themeInputs>;
