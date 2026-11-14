/**/
import { configureOcclusionGate, isOccluded, setPresenceCovered, subscribeOccluded } from "./occlusion";
import { ensurePresenceFacts, PRESENCE_GATE_APPLIES, subscribePresence } from "./presence-facts";
import { isTauri } from "./tauri";

/** presence covered 只在 widget-* 画布窗生效（全屏窗是遮挡源本身，必须继续走拍）。 */
configureOcclusionGate(PRESENCE_GATE_APPLIES);

let installed = false;

function install(): void {
  if (installed || !isTauri()) return;
  installed = true;
  /* 单监听在 presence-facts：这里只订阅派生事实（本窗 coveredHere 已按
     covered_slots 认领，非 widget 窗读全局 covered）。U-18：监听失败兜底由
     presence-facts 负责。 */
  ensurePresenceFacts();
  subscribePresence((facts) => setPresenceCovered(facts.coveredHere));
}

/** tick / rAF / 采样循环的门：true = 本窗口看不见，跳过本拍工作。 */
export function coveredTickGate(): boolean {
  install();
  return isOccluded();
}

/** 幂等安装 presence 监听（本模块的其它出口都会顺手装）。
 *
 *  给「不在 covered 门作用域、但需要知道自己被前台全屏盖住」的消费者用：
 *  设置窗的装饰性 rAF（rb.tsx 的 ParticleText，F9-11）读的是原始
 *  `isPresenceCovered()`，若不显式安装监听，该窗口根本收不到 presence:state，
 *  原始覆盖态恒 false——门等于没加。 */
export function ensureCoveredWatching(): void {
  install();
}

/** 变更订阅（use-now 恢复补拍 / anim 维护属性用）。 */
export function subscribeCoveredChange(fn: (occluded: boolean) => void): () => void {
  install();
  return subscribeOccluded(fn);
}

export { isOccluded, setLayerHidden } from "./occlusion";
