/**
 * widget-store 的领域共享件（R1 第 3 步 · domain 层）。
 *
 * 只收「多个域都要用」的纯逻辑与小状态：
 *  - 网格几何（GRID / snapToGrid / ARROW_DELTA / clampAxis / clampFree）；
 *  - z 序计数器与重排（实例与编组共用同一 z 空间）；
 *  - 组墓碑（远端迟到包的复活过滤）；
 *  - 退场窗口的定向删除（removeInstancesInViewNow）；
 *  - 入场/脉冲标记与成员补丁合并。
 *
 * 刻意不收：任何依赖 create() 闭包内 set/get 的 action——它们在
 * domain/*-actions.ts 里以工厂形式接收 ActionContext。
 */

import { originLimit } from "../../../lib/layout-frame";
import { stripGroupId, type WidgetGroup } from "../../widget-groups";
import type { TrashWidget, WidgetInstance } from "../types";
import { loadGroups, loadInstances, writeGroupsNow, writeInstancesNow } from "../persist/layout";
import { persistRuntime } from "../persist/runtime";
import { purgeExpiredTrash, saveTrash } from "../persist/views-trash";
import { widgetStoreApi } from "./api";

/** Grid snap size in px for drag alignment. */
export const GRID = 20;

/**
 * 网格吸附的**唯一实现**（第十一轮审查 Q-24）。
 *
 * 此前这个三行公式在四处各写一遍：`WidgetCard.tsx` 的模块级 `snap`、
 * `GroupCard.tsx:1534` 的局部函数、`widget-groups.ts:149` 的局部函数，以及本
 * 文件 `clampAxis` 里的内联版。吸附语义是布局一致性的地基——四处任一被改
 * （或有人只改其中一处），就会出现「卡片吸附到格、组不吸附」这类用户可见的
 * 布局分叉，且门禁完全无法捕获。
 *
 * 收敛到此处后，各处一律 `import { snapToGrid } from "./widget-store"`。
 */
export function snapToGrid(v: number): number {
  return Math.round(v / GRID) * GRID;
}

/**
 * 方向键位移表（第十一轮审查 Q-25）。
 *
 * 此前三处各写一份字面量（`WidgetCard.tsx` / `GroupCard.tsx` / `WidgetCanvas.tsx`），
 * 每次按键都新建对象与 Record，且 `GroupCard` 与 `WidgetCanvas` 的类型标注还
 * 不一致（后者缺 `| null`）——改键位需同步三处，漏改即行为分叉。
 *
 * 模块级常量：零分配，且三处共用同一事实源。`Readonly` + `as const` 让误改
 * 在类型层即被拦下。
 */
export const ARROW_DELTA: Readonly<Record<string, readonly [number, number]>> = {
  ArrowUp: [0, -GRID],
  ArrowDown: [0, GRID],
  ArrowLeft: [-GRID, 0],
  ArrowRight: [GRID, 0]
};

/** Element-wise equality for the (short) align-guide arrays. */
export function sameNumbers(a: number[], b: number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** 画布几何的视口上限（布局单位）：布局视口减去 40px 抓边。
 *
 *  P1-05（FC-05 写几何侧）：实例/组坐标是布局单位（`position:fixed` 同空间），
 *  而 `window.innerWidth/innerHeight` 是视觉 px——直接相减在缩放 ≠100% 时
 *  上界差 1/zoom 倍（>100% 可把卡片拖出屏且 reclamp 救不回，<100% 右侧/底部
 *  留出拖不到的死区）。C3：上限统一取 `layout-frame.originLimit(40)`（与
 *  卡片/编组拖拽的钳制同一口径），只在这里算一次，clampAxis / clampFree 共用。 */
function axisLimit(axis: "x" | "y"): number {
  const limit = originLimit(40);
  return axis === "x" ? limit.x : limit.y;
}

/**
 * Snaps a widget coordinate to the grid, then clamps it so at least a 40px
 * grabbable strip of the card stays inside the viewport. Keeps the clamped
 * value grid-aligned so edge-docked widgets still line up.
 */
export function clampAxis(v: number, axis: "x" | "y"): number {
  const snapped = snapToGrid(v);
  if (typeof window === "undefined") return snapped;
  const gridLimit = Math.floor(axisLimit(axis) / GRID) * GRID;
  return Math.min(Math.max(0, snapped), gridLimit);
}

/** 只夹取、不网格化（对齐 alignMoveWidget 的口径）：智能对齐（WidgetCard snap）
 *  会给出 ≤8px 的非网格落点，提交时若再走 clampAxis 的 20px 网格吸附，松手
 *  瞬间卡片会横跳回网格（importLayout 导入的非网格布局一拖即现）。 */
export function clampFree(v: number, axis: "x" | "y"): number {
  if (typeof window === "undefined") return Math.max(0, v);
  return Math.min(Math.max(0, v), axisLimit(axis));
}

/**
 * Monotonic z-index counter. Every "bring to front" bumps this, so the most
 * recently clicked widget is always strictly above every other widget — no
 * matter how many times the same widget is re-clicked.
 *
 * NOTE: this must stay well below CSS's z-index ceiling (2^31-1). An earlier
 * build seeded the counter from Date.now() (~1.7e12), which the browser clamps
 * to the same maximum for every widget — silently collapsing all widgets onto
 * one layer so "bring to front" appeared to do nothing. We now start from 0 and
 * re-sequence any oversized persisted values on load.
 */
let zCounter = 0;
export const nextZ = () => ++zCounter;

/** CSS clamps z-index at 2^31-1; keep our counter far below that ceiling.
 *  导出供拖拽层取"必然高于所有卡片"的值（MAX_Z + 1）；沉浸/模态层在 CSS 里
 *  用 2_100_000 起跳，天然仍在其上。 */
export const MAX_Z = 2_000_000;

/**
 * Raises the counter above the highest persisted z so new widgets stay on top,
 * and re-sequences any oversized (legacy Date.now-based) z values that would
 * otherwise collapse the stacking order.
 *
 * 编组容器与卡片共享同一 z 序空间（GroupCard 与 WidgetCard 平铺在同一画布），
 * 极值/重排必须取 instances ∪ groups——只看实例会让重启后 zCounter 低于组 z，
 * 随后的 bringToFront 只抬到与组平级（DOM 序组在后 → 卡片仍被组盖住）。
 */
export function syncZCounter(instances: WidgetInstance[], groups: WidgetGroup[] = []) {
  const maxZ = Math.max(
    instances.reduce((m, i) => Math.max(m, i.z), 0),
    groups.reduce((m, g) => Math.max(m, g.z), 0)
  );
  if (maxZ >= zCounter) zCounter = maxZ + 1;
  if (zCounter > MAX_Z) {
    const ranked = [
      ...instances.map((i) => ({ z: i.z, set: (z: number) => (i.z = z) })),
      ...groups.map((g) => ({ z: g.z, set: (z: number) => (g.z = z) }))
    ].sort((a, b) => a.z - b.z);
    ranked.forEach((r, idx) => r.set(idx + 1));
    zCounter = ranked.length + 1;
  }
}

/**
 * Guarantees the module-level counter is strictly above the current max z so
 * the next z produced by `nextZ()` is always the highest. Called before any
 * operation that assigns a fresh z (add, duplicate, bring-to-front) so the
 * counter can never drift below persisted values — the root cause of "clicking
 * a widget doesn't bring it to front". 组与卡片同空间：极值同样取并集。
 */
export function ensureCounterAbove(instances: WidgetInstance[], groups: WidgetGroup[] = []) {
  const maxZ = Math.max(
    instances.reduce((m, i) => Math.max(m, i.z), 0),
    groups.reduce((m, g) => Math.max(m, g.z), 0)
  );
  if (zCounter <= maxZ) zCounter = maxZ + 1;
}

/**
 * Compacts z values back to 1..N (preserving order) once they drift past MAX_Z.
 * Called from bringToFront/sendToBack so a long session of stacking operations
 * can't push z unboundedly toward the CSS 2^31-1 ceiling. Returns a new pair;
 * the inputs are not mutated（实例与组一起重排，保持并集内的相对层序）.
 */
export function renormalizeZ(
  instances: WidgetInstance[],
  groups: WidgetGroup[]
): {
  instances: WidgetInstance[];
  groups: WidgetGroup[];
} {
  const maxZ = Math.max(
    instances.reduce((m, i) => Math.max(m, i.z), 0),
    groups.reduce((m, g) => Math.max(m, g.z), 0)
  );
  if (maxZ <= MAX_Z) return { instances, groups };
  const order = [
    ...instances.map((i, idx) => ({ z: i.z, kind: "i" as const, idx })),
    ...groups.map((g, idx) => ({ z: g.z, kind: "g" as const, idx }))
  ].sort((a, b) => a.z - b.z);
  const nextInstances = [...instances];
  const nextGroups = [...groups];
  order.forEach(({ kind, idx }, rank) => {
    if (kind === "i") nextInstances[idx] = { ...nextInstances[idx], z: rank + 1 };
    else nextGroups[idx] = { ...nextGroups[idx], z: rank + 1 };
  });
  zCounter = order.length + 1;
  return { instances: nextInstances, groups: nextGroups };
}

/** 把模块级 z 计数器抬到 z 之上（下一次 nextZ() 严格高于 z）。置顶/置底与
 *  组置顶共用——此前是本文件内两处 `if (zCounter <= z) zCounter = z + 1;`
 *  的直写。 */
export function liftZCounterAbove(z: number): void {
  if (zCounter <= z) zCounter = z + 1;
}

/* ---- hydrate 顺序号 ----
   hydrate（view-actions）与 repullWidgetsFromDb（仍在 widget-store）共用同一条
   单调序号：在飞的 SQLite 读回来时，只要期间又发起过新一轮读，就必须放弃，
   否则旧快照会盖掉更新的状态。序号本身是模块态，跨模块共享故放在这里。 */
let hydrateSeq = 0;

/** 取下一个 hydrate 序号（发起新一轮异步读时调用）。 */
export function nextHydrateSeq(): number {
  return ++hydrateSeq;
}

/** 当前序号（异步读回来时比对；不一致即放弃本次写入）。 */
export function currentHydrateSeq(): number {
  return hydrateSeq;
}

/** Q-19（第四轮审查修复）：退场定时器（≈220ms）到点时用户已 Ctrl+数字切走
 *  视图的定向删除——删除必须作用于「删除发生时组件所在的视图」，与新活动
 *  视图无关。此前回调在（新视图的）内存实例表 find 不到目标 → 静默 return →
 *  旧视图组件「删了又复活」。本函数绕开内存态（内存此时属于新视图，绝不能
 *  碰），直接对捕获视图的持久层操作：loadInstances(view) 过滤后
 *  writeInstancesNow(view,…) 立即落盘（Q-1 跨视图恢复的立即写同口径；切视图
 *  时 setActiveView 已把含退场中组件的旧视图布局冲刷进 LS，此处读到的是
 *  权威现状）。trash 凭证在两个分支里等价：内存路径由 removeWidget 在到期时
 *  写入（view=当前活动视图=捕获视图），本函数统一在此写入（view=捕获视图，
 *  恢复时经 Q-1 路径回到原视图）。成员被删时同步在 loadGroups(view) 上摘除
 *  成员关系（剩 <2 人整组解散、幸存者解绑——removeGroupMember 同语义，
 *  作用域换成目标视图）。 */
export function removeInstancesInViewNow(view: string, ids: string[]): void {
  const idSet = new Set(ids);
  const current = loadInstances(view);
  const removed = current.filter((i) => idSet.has(i.id));
  if (!removed.length) return;
  let instances = current.filter((i) => !idSet.has(i.id));
  const hitGroups = new Set(removed.filter((i) => i.groupId).map((i) => i.groupId as string));
  if (hitGroups.size) {
    const freed: string[] = [];
    const groups = loadGroups(view)
      .filter((g) => {
        if (!hitGroups.has(g.id)) return true;
        const rest = g.memberIds.filter((m) => !idSet.has(m));
        if (rest.length >= 2) return true; // 仍 ≥2 人：保留，成员表在下方回写。
        if (rest.length === 1) freed.push(rest[0]); // 剩 1 人：整组解散，幸存者解绑。
        return false;
      })
      .map((g) => (hitGroups.has(g.id) ? { ...g, memberIds: g.memberIds.filter((m) => !idSet.has(m)) } : g));
    if (freed.length) {
      const freedSet = new Set(freed);
      instances = instances.map((i) => (freedSet.has(i.id) ? { ...i, groupId: undefined } : i));
    }
    writeGroupsNow(view, groups);
  }
  /* F2-05：这条退场窗口的定向删除是**绕开 saveInstances 的直写**——不记提交
     时刻的话，对端 80ms 尾包（删除前的旧布局）到达时仲裁闸没有基准，非活动
     视图分支更是不看它，刚删掉的组件会被整包写回内存与布局键（「删了又复活」
     且与回收站同 id 并存）。记的是被删视图自己的时刻（提交时刻表按 (屏,视图)
     分键）。 */
  writeInstancesNow(view, instances);
  const entries: TrashWidget[] = removed.map((inst) => ({
    ...stripGroupId([inst])[0],
    view,
    deletedAt: new Date().toISOString()
  }));
  const rt = persistRuntime();
  const nextTrash = purgeExpiredTrash([...entries, ...rt.getTrash()]);
  rt.setTrash(nextTrash);
  saveTrash(nextTrash);
  // 删除的实例可能绑定岛上磁贴：与 removeWidget 的收尾对账同口径。
  rt.reconcileDockTiles();
}

/** 把 buildGroupFromMembers/Anchor 产出的成员补丁（挂好 groupId 的成员副本）
 *  合并回实例表：Map 查找代替「每实例 × 每成员 findIndex」的嵌套扫描，
 *  两处建组路径（选中编组 / 拖拽合并）共用同一实现。 */
/** 磁贴收尾对账（新增/删除/恢复实例后可能改变岛上磁贴的绑定与降级）——
 *  实现仍在 widget-store（要读 dock 与实例表），domain 侧经 persistRuntime
 *  的注入缝调用，避免 domain → widget-store 的回环。 */
export function reconcileDockTiles(): void {
  persistRuntime().reconcileDockTiles();
}

export function applyMemberPatches(instances: WidgetInstance[], members: WidgetInstance[]): WidgetInstance[] {
  const patch = new Map(members.map((m) => [m.id, m]));
  return instances.map((i) => patch.get(i.id) ?? i);
}

/** 入场动画标记（卡片/编组同池，restoreWidget 同款窗口）：ids 挂
 *  enteringIds + pulseIds，750ms 后清理——覆盖 fly-in（0.42s）与落位脉冲
 *  （0.7s）两者的 CSS 字面量时长（A2：此前 550ms 会把脉冲在 79% 处掐尾）。
 *  导出供组件层复用（GroupCard 摘出致解散的成员回场，同 markPulse 的
 *  复用理由：避免各处手工复刻 setState + 定时清理造成时长/语义漂移）。 */
export function markEntering(ids: string[]) {
  if (!ids.length) return;
  widgetStoreApi().setState((s) => ({
    enteringIds: [...s.enteringIds, ...ids.filter((x) => !s.enteringIds.includes(x))],
    pulseIds: [...s.pulseIds, ...ids.filter((x) => !s.pulseIds.includes(x))]
  }));
  window.setTimeout(() => {
    widgetStoreApi().setState((s) => ({
      enteringIds: s.enteringIds.filter((x) => !ids.includes(x)),
      pulseIds: s.pulseIds.filter((x) => !ids.includes(x))
    }));
  }, 750);
}

/** 单脉冲标记（编组并入/摘出落位等无入场的反馈）：ids 挂 pulseIds，
 *  750ms 后清理。GroupCard 标签摘出等组件层路径也复用（导出），避免各处
 *  手工复刻 setState + 定时清理造成时长/语义漂移。 */
export function markPulse(ids: string[]) {
  if (!ids.length) return;
  widgetStoreApi().setState((s) => ({
    pulseIds: [...s.pulseIds, ...ids.filter((x) => !s.pulseIds.includes(x))]
  }));
  window.setTimeout(() => {
    widgetStoreApi().setState((s) => ({ pulseIds: s.pulseIds.filter((x) => !ids.includes(x)) }));
  }, 750);
}
