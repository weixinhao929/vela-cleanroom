/**
 * 「本窗口看不见」的统一状态源（零依赖，不 import Tauri）。
 *
 * 三个输入：
 *  - presence `covered`：前台全屏 / 单屏前台最大化（仅 widget-* 画布窗，
 *    由 use-covered 在模块初始化时配置 gate）；
 *  - `layerHidden`：用户经热键/托盘隐藏小组件层（layer-fade 写入）；
 *  - document.hidden 由 anim.ts 在消费侧自行并上，不进本模块。
 *
 * 独立成模块的原因：anim.ts（所有窗口都静态加载）与 layer-fade.ts 只需要
 * 读/写这个布尔，不该因此把 @tauri-apps/api/event 和窗口标签一起拖进模块图
 * （否则大量只测动画/设置的单测都要补 Tauri mock）。
 */

let gateApplies = false;
let presenceCovered = false;
let layerHidden = false;
let occluded = false;
const listeners = new Set<(occluded: boolean) => void>();

function recompute(): void {
  const next = (gateApplies && presenceCovered) || layerHidden;
  if (next === occluded) return;
  occluded = next;
  for (const fn of [...listeners]) fn(next);
}

/** use-covered 在模块初始化时调用：presence covered 是否对当前窗口生效。 */
export function configureOcclusionGate(applies: boolean): void {
  gateApplies = applies;
  recompute();
}

/** presence 快照的 covered 写入（use-covered 消费）。
 *
 *  F9-11：写入的是**原始** covered，`gateApplies` 只在 recompute 里相乘——
 *  此前写入侧先 `gateApplies &&` 再落库，非 widget-* 窗口（设置窗）连原始
 *  覆盖态都拿不到，装饰性 rAF（rb.tsx 的 ParticleText）只能靠
 *  document.hidden 判断，被前台全屏应用盖住时仍逐帧绘制。 */
export function setPresenceCovered(covered: boolean): void {
  presenceCovered = covered;
  recompute();
}

/** 当前 presence 原始覆盖态（不乘 gateApplies）：给「不在遮挡门作用域、
 *  但仍需知道自己被前台全屏盖住」的窗口内装饰动画用（F9-11）。 */
export function isPresenceCovered(): boolean {
  return presenceCovered;
}

/** 层显隐写入（layer-fade 消费）：隐藏期与 covered 同权。 */
export function setLayerHidden(hidden: boolean): void {
  layerHidden = hidden;
  recompute();
}

/** 层是否处于「用户隐藏」态（layer-fade 的自愈轮询判据，F9-04/R1-05）。 */
export function isLayerHidden(): boolean {
  return layerHidden;
}

/** 当前是否看不见（tick / rAF / CSS 动画门）。 */
export function isOccluded(): boolean {
  return occluded;
}

/** 遮挡翻转订阅（恢复可见补拍 / 维护 data-app-hidden 用）。 */
export function subscribeOccluded(fn: (occluded: boolean) => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
