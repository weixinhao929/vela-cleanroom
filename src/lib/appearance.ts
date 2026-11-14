/**
 * 外观写入的唯一入口。
 *
 * 此前 10 个调用点各自重复 `applySettings(x, themeEnvOf(store), reduceEffects)`
 * 三参握手；层级优先级靠 SettingsSync / FloatingThemeSync 的挂载顺序；水墨
 * 过渡由 StylePage 手动 arm 两枚 defer 标志、再在墨层回调里手工重放。
 *
 * 现在调用方只说「哪个作用域、要不要水墨」：
 *   applyAppearance("desktop")            // 桌面层窗口
 *   applyAppearance("settings")           // 设置窗（含浮窗深浅覆盖）
 *   applyAppearance("floating")           // 浮窗（速记等）
 *   applyAppearance("settings", { transition: "ink" })  // 主题切换水墨
 * 快照解析、defer/replay、墨层兜底全部在本模块内部完成。
 *
 * C4（单一写入端）：`applySettings` 只在本模块被调用一次（applySnapshot）。
 * 设置同步采纳、DB 水合、LS 回读等「非用户编辑」的静默写入路径同样经
 * {@link applyAppearanceState} / `applyAppearance`——它们读当前 store 现态但
 * **不写 store**，所以 `withRemoteApply` 的静默语义不受影响（不产生广播）。
 */
import { applySettings, deferNextThemeApply, cancelDeferNextThemeApply, resolveEffectiveTokens } from "./theme-engine";
import { consumeThemeInkArm, playThemeInk } from "./theme-ink";
import { themeEnvOf, useSettingsStore, type SettingsState } from "../store/settings-store";
import { appearanceScopeForWindow, resolveAppearanceSnapshot, type AppearanceScope } from "./appearance-scope";

export type { AppearanceScope } from "./appearance-scope";
export { appearanceScopeForWindow } from "./appearance-scope";

type AppearanceRequest = {
  /** 水墨过渡：只在有点击落点（arm）时接管；同步写入会被 defer 吞掉，覆盖满后上色。 */
  transition?: "ink";
};

/** 用给定快照直接落一次主题（defer/墨层内部用）。 */
function applySnapshot(snapshot: SettingsState): void {
  applySettings(snapshot, themeEnvOf(snapshot), snapshot.general.reduceEffects);
}

function reducedMotion(snapshot: SettingsState): boolean {
  return (
    !!window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ||
    !snapshot.extra.enableAnimations ||
    snapshot.extra.animationMode === "reduced"
  );
}

/** 水墨接管：arm 不存在（非点击路径）时返回 false，调用方无需重复应用。 */
function applyWithInk(snapshot: SettingsState): boolean {
  const origin = consumeThemeInkArm();
  if (!origin) return false;
  if (reducedMotion(snapshot)) {
    applySnapshot(snapshot);
    return true;
  }
  const container = document.querySelector<HTMLElement>(".tm-settings-window");
  if (!container) {
    applySnapshot(snapshot);
    return true;
  }
  deferNextThemeApply();
  const inkDur = snapshot.extra.themeInkDurationMs;
  const rect = container.getBoundingClientRect();
  const tokens = resolveEffectiveTokens(snapshot.preset, snapshot.themeMode, snapshot.customColors);
  let covered = false;
  /* 兜底：onCovered 依赖 rAF/transition 推进，窗口隐藏 / 系统节流 / 动画被
     打断时可能永不触发——defer 标志会一直武装，把之后每一次主题应用都吞掉
     （主题卡旧色直到下一次变更）。限时（时长 + 800ms 余量）未覆盖即取消
     接管立即上色。 */
  const failsafe = window.setTimeout(() => {
    if (covered) return;
    covered = true;
    cancelDeferNextThemeApply();
    applySnapshot(snapshot);
  }, inkDur + 800);
  let started = false;
  try {
    started = playThemeInk({
      container,
      origin: {
        // 无点击落点（键盘触发）时回退窗口中心。
        x: origin.x < 0 ? rect.width / 2 : origin.x - rect.left,
        y: origin.y < 0 ? rect.height / 2 : origin.y - rect.top
      },
      colors: {
        bg: tokens.bg,
        ink: tokens.ink,
        accent: /^#[0-9a-f]{3,8}$/i.test(snapshot.primaryColor) ? snapshot.primaryColor : tokens.accent
      },
      opacity: snapshot.settingsWindowOpacity / 100,
      durationMs: inkDur,
      onCovered: () => {
        if (covered) return;
        covered = true;
        window.clearTimeout(failsafe);
        applySnapshot(snapshot);
      }
    });
  } catch (err) {
    // 墨层装配抛错：吞掉异常走兜底，绝不留下已设置的 defer 让主题卡旧色。
    console.warn("[theme-ink] play failed:", err);
    started = false;
  }
  if (!started) {
    window.clearTimeout(failsafe);
    covered = true;
    cancelDeferNextThemeApply();
    applySnapshot(snapshot);
  }
  return true;
}

/**
 * 用**显式给定的设置态**落一次外观（不读 store）。
 *
 * 供 settings-store 的静默写入路径（reapplyTheme / DB 水合 / LS 回读）使用：
 * 调用方手里已有刚定稿的 store 现态，传进来即可；本函数不写 store，因此
 * 天然不触发跨窗广播（withRemoteApply 的静默语义不受影响）。
 *
 * @param state - 已定稿的设置态（调用方保证 themeMode / floatingThemeMode 最新）。
 * @param scope - 作用域（默认按当前窗口 label 解析）。
 * @param request - 过渡请求（水墨）。
 * @returns 是否实际写入 / 已接管（`transition: "ink"` 且无点击落点时为 false）。
 */
export function applyAppearanceState(
  state: SettingsState,
  scope: AppearanceScope = appearanceScopeForWindow(),
  request: AppearanceRequest = {}
): boolean {
  const snapshot = resolveAppearanceSnapshot(scope, state);
  if (request.transition === "ink") return applyWithInk(snapshot);
  applySnapshot(snapshot);
  return true;
}

/**
 * 应用当前窗口作用域的外观（读 store 现态）。
 *
 * @param scope - 作用域（默认按当前窗口 label 解析）。
 * @param request - 过渡请求（水墨）。
 * @returns 是否实际写入 / 已接管（`transition: "ink"` 且无点击落点时为 false）。
 */
export function applyAppearance(
  scope: AppearanceScope = appearanceScopeForWindow(),
  request: AppearanceRequest = {}
): boolean {
  return applyAppearanceState(useSettingsStore.getState(), scope, request);
}

/**
 * 滑条拖动期的零写入预览（ADR-0015）：以 store 现态叠加临时字段落一次外观，
 * 不写 store、不产生跨窗广播。会话结束由调用方把最终值交给 setter，下一次
 * 正常外观应用会覆盖这里的临时值；拖动中卸载则调用方负责补一次权威重放。
 */
export function previewAppearance(
  patch: Partial<SettingsState>,
  scope: AppearanceScope = appearanceScopeForWindow()
): void {
  applyAppearanceState({ ...useSettingsStore.getState(), ...patch }, scope);
}
