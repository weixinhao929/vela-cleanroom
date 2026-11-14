/**
 * html 级 UI 缩放系数（--ui-zoom，theme-engine 写用户档位；--dpi-fit，
 * useDpiFit 写 WebView DPI 补偿）。global.css 的 `html { zoom }` 消费两者
 * 的乘积。设置窗口「界面缩放」≠100% 时所有窗口生效。
 *
 * --dpi-fit 的存在原因：Windows 待机/锁屏唤醒后 WebView2 可能卡在错误
 * DPR（实测窗口/系统 150%，WebView CSS 视口却是 1280×720 = 200%）。按
 * “实际视口 / 应有视口”给页面叠一个补偿 zoom，布局坐标系就回到正确尺寸；
 * 命中换算仍用实际上报视口，二者互不依赖。
 *
 * CSS zoom 下的坐标模型（ShortcutFolderPopup 拖拽幽灵已在实机 Chromium 验证）：
 *  - clientX/Y 与 getBoundingClientRect() 是**视觉**坐标（已含缩放）；
 *  - position:fixed 的 left/top 是**布局**单位，渲染时再乘 zoom；
 *  - window.innerWidth/innerHeight 是未缩放视口尺寸。
 * 因此把指针/矩形视觉坐标交给 fixed 定位（或与画布布局坐标做命中比较）前，
 * 必须除回本系数；读不到内联值（测试环境 / 未应用主题）按 1 处理。
 */
export function uiZoom(): number {
  const style = document.documentElement.style;
  const user = parseFloat(style.getPropertyValue("--ui-zoom"));
  const fit = parseFloat(style.getPropertyValue("--dpi-fit"));
  const z = (Number.isFinite(user) && user > 0 ? user : 1) * (Number.isFinite(fit) && fit > 0 ? fit : 1);
  return Number.isFinite(z) && z > 0 ? z : 1;
}

/** 视口尺寸（布局单位）：`position:fixed` 的 left/top、画布几何（instances /
 *  groups）、`offsetWidth/Height` 都在这个坐标系里。 */
type ViewportSize = { w: number; h: number };

/**
 * 布局视口尺寸（**单一事实源**，FC-05）。
 *
 * `window.innerWidth/innerHeight` 是**视觉** px（html 级 zoom 只缩放内容，视口
 * 数值不变），而 fixed left/top 与画布几何是**布局** px——把视觉值当布局空间
 * 用，缩放 <100% 时可用区域会被算大 1/zoom（弹层贴边偏出屏、沉浸面板右侧/
 * 底部越界），>100% 时又算小。凡是「布局坐标要跟视口比较」的地方一律走这里：
 * ShelfShell 的环绕球、WidgetConfigPopoverInner / GroupConfigPanel 的弹层定位、
 * WidgetExpandOverlay 的沉浸矩形。
 *
 * @returns 布局单位的视口宽高（= innerWidth / uiZoom、innerHeight / uiZoom）。
 */
export function layoutViewport(): ViewportSize {
  const z = uiZoom();
  return { w: window.innerWidth / z, h: window.innerHeight / z };
}

/**
 * 视觉视口尺寸（视觉 px = `innerWidth/innerHeight` 原值）。
 *
 * 给「上报/比较视觉坐标」的调用方用：getBoundingClientRect、clientX/Y 以及
 * 原生命中矩形的全屏占位（useClickThrough 的 overlay 矩形，Rust 侧按逻辑 px
 * 与 gBCR 同空间比较）。与 {@link layoutViewport} 是同一坐标模型的两端，
 * 不要在调用点再手写 `innerWidth * uiZoom()` 之类的换算。
 *
 * @returns 视觉单位的视口宽高。
 */
export function visualViewport(): ViewportSize {
  return { w: window.innerWidth, h: window.innerHeight };
}
