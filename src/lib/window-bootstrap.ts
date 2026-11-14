/**
 * 窗口共享引导（E1；R4-12 起主入口也走同一份）：五个精简入口（launcher /
 * snip / super-panel / taskbar-net / fullscreen）此前各抄一遍同一段
 * 「widget-layer 类 + 可见性闸 + reload 协议 + 崩溃兜底 + 设置水合 +
 * StrictMode/ErrorBoundary 挂载」序言，改一处容易漏（P1-05 的
 * `app:reload-all` 就是在卫星窗上漏掉的）。
 *
 * 第六个入口 `src/main.tsx`（小组件层 / 设置窗 / 速记窗）留着第二份手写副本，
 * 与卫星窗的差异只有两处——挂不挂透明覆盖层、装不装 layer-fade——现在由
 * {@link WindowBootstrapOptions} 的 `layer` / `installLayerFade` 表达，其余逐条
 * 复用。
 *
 * 分工（**入口仍只保留自己的 CSS 列表与渲染调用**）：
 *  - CSS 顺序是静态 import 的产物，必须留在各入口里——`scripts/check-css-layers.mjs`
 *    E6 逐入口校验 tokens → base → component → effects 的层序，集中到这里反而
 *    会让门禁看不见（且 vite 多入口不共享 CSS）；主入口的按窗型动态 chunk
 *    （`loadWindowCss` + Root 的 ready 门控）同理留在 `main.tsx`；
 *  - 本文件只承担「序言」：DOM 类名 / 可见性闸 / reload 监听 / 崩溃兜底
 *    （{@link bootstrapWindow}）、设置水合（{@link useWindowHydration}）与
 *    挂载（{@link mountWindow}）。
 *
 * 时序不变：入口模块体里先 `bootstrapWindow(...)`（所有 import 求值之后、
 * 渲染之前），最后 `mountWindow(Root)`——与重构前逐条语句的顺序一致。
 */
import { createElement, StrictMode, useEffect, type ComponentType } from "react";
import { createRoot } from "react-dom/client";
import { ErrorBoundary } from "../components/ErrorBoundary";
import { hydrateSettingsFromBackend } from "../store/settings-store";
import { installAppVisibilityGate } from "./anim";
import { logCrash, toCrashFields } from "./crash-log";
import { useCrossWindowSettingsSync } from "./cross-window";
import { installReloadAllListener } from "./reload-all";
import { isTauri } from "./tauri";
import { useWallpaperTheme } from "./use-wallpaper-theme";

type WindowBootstrapOptions = {
  /**
   * 崩溃日志来源前缀（`<source>:error` / `<source>:promise`），也用作水合
   * 失败日志的窗口名。每个窗口各不相同，是唯一的必填差异。
   */
  source: string;
  /**
   * 首帧透明层：`widget`（默认）把 `tm-widget-layer` 挂到 body / html，桌面
   * 覆盖窗靠它从第一帧起就是透明底（底色由各窗 CSS 自绘）；`none` 不挂——
   * 设置窗与速记窗是不透明实底窗，既不需要覆盖层语义，也不该吃 body 级文字
   * 极性镜像 token（Q-33）。
   */
  layer?: "widget" | "none";
  /**
   * 是否安装层显隐淡入淡出（`layer:fade-out` / `layer:fade-in`，见
   * `lib/layer-fade.ts`）。只有桌面层窗口需要——Rust 只对 widget-N 标签广播，
   * 卫星窗装了也是空听，默认不装。
   */
  installLayerFade?: boolean;
};

/** 已引导过的窗口来源（同一窗口重复调用不重复挂监听）。 */
const bootstrapped = new Set<string>();

/**
 * 各窗口共同序言（模块体里、`mountWindow` 之前调用一次）。
 *
 * 做五件事，顺序与各入口此前的写法一致：
 *  1. 按 `layer` 决定是否挂 `tm-widget-layer`（首帧即透明，底色由各窗 CSS 自绘）；
 *  2. 按 `installLayerFade` 动态导入并安装层显隐淡入淡出（分包仍按需）；
 *  3. `installAppVisibilityGate()`——隐藏时挂起循环动画（`data-app-hidden`）；
 *  4. `installReloadAllListener()`——恢复 / 重置后的整体 reload 协议；
 *  5. `error` / `unhandledrejection` 兜底写进崩溃日志（带窗口来源前缀）。
 *
 * @param options - `source` 为窗口来源前缀；`layer` / `installLayerFade` 表达
 *                  主入口与卫星入口的差异（默认值 = 卫星入口的既有行为）。
 * @returns 无；非 DOM 环境或同一 source 重复调用时 no-op。
 */
export function bootstrapWindow({ source, layer = "widget", installLayerFade = false }: WindowBootstrapOptions): void {
  if (typeof document === "undefined" || bootstrapped.has(source)) return;
  bootstrapped.add(source);
  if (layer === "widget") {
    document.body.classList.add("tm-widget-layer");
    document.documentElement.classList.add("tm-widget-layer");
  }
  /* 动态导入保持分包：不用淡入淡出的卫星窗不为这一份 chunk 付下载代价。 */
  if (installLayerFade) void import("./layer-fade").then((m) => m.installLayerFade());
  installAppVisibilityGate();
  installReloadAllListener();
  window.addEventListener("error", (e) => {
    const fields = e.error ? toCrashFields(e.error) : { message: e.message };
    logCrash({ source: `${source}:error`, detail: e.filename ? `${e.filename}:${e.lineno}` : undefined, ...fields });
  });
  window.addEventListener("unhandledrejection", (e) => {
    logCrash({ source: `${source}:promise`, ...toCrashFields(e.reason) });
  });
}

/**
 * 卫星窗 Root 的首行水合（序言的一半，必须在组件内调用）：
 * 设置投影订阅（`state:prefs`）+ 壁纸派生 token 跟随 +
 * `is-tauri` 类 + settings-store 水合（主题 / 语言先上默认值，DB 值到达后重应用）。
 *
 * 各窗的就绪握手（`launcher_ready` / 取到冻结帧后 show 等）不在这里——由
 * 各自视图掌握，本函数不阻塞首帧。
 *
 * @param label - 窗口名（只用于水合失败日志）。
 * @returns 无。
 */
export function useWindowHydration(label: string): void {
  useCrossWindowSettingsSync();
  useWallpaperTheme();
  useEffect(() => {
    if (isTauri()) document.body.classList.add("is-tauri");
    void hydrateSettingsFromBackend().catch((err) => console.error(`[Vela] ${label} hydration failed`, err));
  }, [label]);
}

/**
 * 各窗口共同挂载：`#root` + `StrictMode` + 顶层 `ErrorBoundary`。
 *
 * 入口自己那层 `ErrorBoundary` 保留在 Root 内（视图级兜底，与顶层同款）；
 * 这里只承担此前每个入口末段那段一模一样的 `createRoot(...).render(...)`。
 *
 * @param Root - 窗口根组件。
 * @returns 挂载容器元素。
 * @throws Error 当 html 里没有 `#root`（入口与 html 不匹配，属于构建配置错误）。
 */
export function mountWindow(Root: ComponentType): HTMLElement {
  const el = document.getElementById("root");
  if (!el) throw new Error("[window-bootstrap] #root 缺失：html 入口与当前窗口脚本不匹配");
  createRoot(el).render(createElement(StrictMode, null, createElement(ErrorBoundary, null, createElement(Root))));
  return el;
}
