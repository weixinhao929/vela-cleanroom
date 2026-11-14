/**
 * 根节点特效闸的合并写入器。
 *
 * `data-fx-off` 此前有两个写者：主题引擎按设置重写整表，presence 处理器
 * 按空闲/遮挡往字符串尾部追加 `ambientMotion`。主题引擎任何时候重放外观
 * 都会把追加项抹掉，只能等 presence 下一次 30s 补发再挂回去；反过来，两个
 * 写者并发时也可能丢掉对方刚写的 token。
 *
 * 这里把「设置产生的基线」与「运行时产生的临时 token」分开记账，统一写
 * 根属性：setBaseFxOff 只改基线，setAmbientMotionOff 只改临时位，最终属性
 * 永远是两者的并集。
 */

let baseTokens: string[] = [];
let ambientMotionOff = false;
let initialized = false;

/** 首次写入前承认根节点上既有的 token（兼容测试/旧调用方直接写属性）。 */
function ensureBase(): void {
  if (initialized) return;
  initialized = true;
  const cur = document.documentElement.getAttribute("data-fx-off") ?? "";
  baseTokens = cur.split(/\s+/).filter(Boolean);
}

function writeAttribute(): void {
  const root = document.documentElement;
  const tokens =
    ambientMotionOff && !baseTokens.includes("ambientMotion") ? [...baseTokens, "ambientMotion"] : baseTokens;
  if (tokens.length > 0) root.setAttribute("data-fx-off", tokens.join(" "));
  else root.removeAttribute("data-fx-off");
}

/** 主题引擎的基线 token（用户关闭的特效 ∪ 低功耗强制集）。 */
export function setBaseFxOff(tokens: readonly string[]): void {
  initialized = true;
  baseTokens = [...tokens];
  writeAttribute();
}

/** 空闲 / 遮挡期间的常驻动效闸；只是临时位，主题重放不会清掉它。 */
export function setAmbientMotionOff(off: boolean): void {
  ensureBase();
  if (ambientMotionOff === off) {
    writeAttribute();
    return;
  }
  ambientMotionOff = off;
  writeAttribute();
}

/** 强制按当前账本重写一次（外部直接把属性改掉后的自愈）。 */
export function rewriteFxOff(): void {
  ensureBase();
  writeAttribute();
}
