/**
 * 「实例是否还活着」的**唯一判据**（Dock 磁贴 / 编组 / 侧栏成员 / 提醒 / 显示
 * 聚合共用）。
 *
 * 背景（为什么必须有单一入口）：活着的判据有三层，漏一层就会把**可恢复**的
 * 东西当永久删除处理，且几条路径此前各写一份（`dockInstanceExists` 按全屏视图、
 * `shelfLiveIds` 按侧栏作用域、日历的 `liveWidgetInstances`、便签的
 * `liveNoteInstanceIds`），注释里记着因两套谓词不一致出过的 bug：
 *
 *  1. **内存实例**：当前视图的内存态（含尚未落盘的编辑）；
 *  2. **回收站**：`resetView` / `removeView` / 整表导入都只是把实例移进**可恢复**
 *     的回收站（30 天），只有 purge（彻底删除 / 清空回收站 / 逾期）才是永久删除。
 *     回收站里的实例默认算存活——恢复组件后磁贴绑定与侧栏成员身份都还在
 *     （显示聚合是例外，见下「用途」）；
 *  3. **各视图的持久化布局**：非活动视图没有内存态，只有 localStorage 权威快照；
 *     `hydrate` 之前连当前视图的内存态都可能还是空的。某视图若有防抖窗口内未
 *     落盘的布局（`layoutPending.save`），**以缓冲为准**——此时 LS 里还是陈旧
 *     副本，刚删掉的实例还躺在里面（用它判会漏降级），刚拖拽的落位也还没进 LS。
 *
 * 另有一个**只认布局**的单点变体 {@link isLiveInAnyLayout}：跨**屏**扫全部布局键，
 * 供「数据桶能不能真销毁」的引用防线使用（回收站条目本身是待销毁对象，不能
 * 算活）。它复用同一份归约，不另写一套判定。
 *
 * 作用域只有两种，差别只在「读哪些视图的布局」，用显式参数表达，不再有第二份实现：
 *  - {@link viewScope}：**单个视图**（跟随视图的侧栏 / 切视图时的目标视图）。
 *    只认该视图的实例（可由调用方注入权威快照）+ 回收站；
 *  - {@link ALL_VIEWS}：**本屏所有视图的并集**（Dock 磁贴按当前屏、全局作用域的
 *    侧栏跨视图）。内存实例 ∪ 回收站 ∪ 每个视图的布局（含防抖缓冲）。
 *
 * 用途（{@link LiveInstancePurpose}）决定**回收站算不算活**——这是不同消费面
 * 真正分歧的地方，此前各有私有实现：
 *  - `bind`（缺省，Dock 磁贴 / 编组 / 侧栏成员）：回收站算活（可恢复，别降级）；
 *  - `remind`（日历 / 课表 / 待办提醒）：回收站算活（卡片撤了，提醒还得能响到
 *    恢复或彻底删除为止，否则用户删了卡就再也关不掉提醒）；
 *  - `display`（今日概览 / 便签速记落点这类「按存活实例聚合显示」的面）：
 *    **回收站不算活**——画布上已经没有这张卡了，不该继续往显示聚合里塞数据。
 *
 * 本模块只读：不写 store、不落盘、不派发事件。
 */
import { loadInstances } from "./persist/layout";
import { RESERVED_VIEW_IDS } from "./persist/keys";
import { layoutPending } from "./persist/pending";
import type { TrashWidget, ViewDef, WidgetInstance } from "./types";

/** 判据需要的最小 store 快照（`WidgetState` 结构化满足它，测试可传替身）。 */
export type LiveInstanceState = {
  instances: readonly WidgetInstance[];
  trash: readonly TrashWidget[];
  views: readonly ViewDef[];
  activeView: string;
};

/**
 * 存活作用域：
 *  - `view`：单视图。`instances` 可覆盖该视图的内存实例（切视图 / 兜底视图对账时
 *    传入刚读出来的权威快照；缺省 = `state.instances`）；
 *  - `all-views`：本屏所有视图并集。
 */
type LiveInstanceScope = { kind: "view"; view: string; instances?: readonly WidgetInstance[] } | { kind: "all-views" };

/**
 * 存活口径的用途：决定回收站里的实例算不算活（见文件头）。
 *
 *  - `bind`：绑定性存活（Dock 磁贴 / 编组 / 侧栏成员）——回收站算活；
 *  - `remind`：提醒可见性——回收站算活；
 *  - `display`：显示聚合——回收站**不算**活。
 */
type LiveInstancePurpose = "bind" | "remind" | "display";

/** 该用途把回收站里的实例算不算存活。 */
export function purposeCountsTrash(purpose: LiveInstancePurpose): boolean {
  return purpose !== "display";
}

/**
 * 存活判据的**原始材料**：内存实例 / 回收站 / 若干「布局桶」（一个视图或一个屏
 * 的一份实例表）。用途归约与类型过滤都发生在 {@link liveInstanceList} 里，
 * 布局从哪里来（store + `loadInstances`、还是直接扫 localStorage 键）由调用方决定
 * ——便签的跨屏扫描与日历 / Dock 的「本屏各视图」是两种取数方式，但判据只有一套。
 */
type LiveInstanceParts = {
  /** 内存实例（含尚未落盘的编辑）。 */
  instances?: Iterable<{ id: string; type?: string }>;
  /** 回收站条目（`bind` / `remind` 计入，`display` 忽略）。 */
  trash?: Iterable<{ id: string; type?: string }>;
  /** 各视图 / 各屏的布局桶（顺序即输出顺序）。 */
  layouts?: Iterable<Iterable<{ id: string; type?: string }>>;
};

/** 本屏所有视图并集（Dock 磁贴作用域；全局作用域的侧栏同此）。 */
export const ALL_VIEWS: LiveInstanceScope = { kind: "all-views" };

/**
 * 单视图作用域。
 *
 * @param view - 视图 id（作用域标签；缺省实例时按 `state.instances` 取）。
 * @param instances - 该视图的权威实例表（切视图 / 兜底视图对账时注入）。
 */
export function viewScope(view: string, instances?: readonly WidgetInstance[]): LiveInstanceScope {
  return { kind: "view", view, instances };
}

/**
 * 某视图的权威布局：防抖槽里的在途快照优先于磁盘。
 *
 * 这里的「优先」不只是新鲜度问题——`saveInstances` 是尾沿防抖（300ms），窗口内
 * LS 上的副本是**删除之前**的那一版：直接读 LS 会把刚永久删掉的实例判成存活
 * （磁贴该降级却没降级），也会把刚删的实例判成活着（成员该剔除却没剔除）。
 */
export function viewLayout(view: string): readonly WidgetInstance[] {
  return layoutPending.save?.view === view ? layoutPending.save.instances : loadInstances(view);
}

/**
 * 侧栏作用域的存活判据作用域（`ShelfConfig.scope` → 存活作用域的唯一翻译）。
 *
 * 全局作用域跨视图取并集；跟随视图只认目标视图。调用点不要自己写这个三元分支。
 *
 * @param shelf - 被对账的侧栏配置（只看 `scope`）。
 * @param view - 目标视图 id（切视图时是**目标视图**，不是当前活动视图）。
 * @param instances - 目标视图的权威实例表（缺省 = `state.instances`）。
 */
export function shelfLiveScope(
  shelf: { scope: "view" | "global" },
  view: string,
  instances?: readonly WidgetInstance[]
): LiveInstanceScope {
  return shelf.scope === "global" ? ALL_VIEWS : viewScope(view, instances);
}

/**
 * 存活 id 的**核心归约**（有序、去重；唯一一份用途 / 类型过滤实现）。
 *
 * 顺序 = 内存实例 → 回收站（仅 `bind` / `remind`）→ 逐份布局桶。调用方拿
 * 「按当前视图在前」的顺序时，把内存实例放 `instances`、其余视图按顺序放
 * `layouts` 即可。
 *
 * `display` 用途把回收站当**排除名单**：既不当来源，也会把「同时在布局里」的
 * 同 id 剔除（删除后 LS 里的旧布局 / 未落盘缓冲是常见现场）。
 *
 * @param purpose - 存活口径，见 {@link LiveInstancePurpose}。
 * @param parts - 原始材料（内存 / 回收站 / 布局桶），见 {@link LiveInstanceParts}。
 * @param type - 只留该类型的实例（缺省不过滤；回收站条目类型缺失时按命中处理）。
 */
export function liveInstanceList(purpose: LiveInstancePurpose, parts: LiveInstanceParts, type?: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const trash = parts.trash ? [...parts.trash] : [];
  /* display 用途：回收站不是「来源」而是**排除名单**——同一实例可能既躺在某个
     视图的旧布局里又被删进了回收站（removeWidget 到 purge 之间、或防抖未落盘的
     现场），只跳过「把回收站当来源」仍会把它从布局里聚回来。 */
  const dead = purposeCountsTrash(purpose) ? null : new Set(trash.map((t) => t.id));
  const push = (inst: { id: string; type?: string }) => {
    if (type !== undefined && inst.type !== undefined && inst.type !== type) return;
    if (dead?.has(inst.id)) return;
    if (seen.has(inst.id)) return;
    seen.add(inst.id);
    out.push(inst.id);
  };
  for (const inst of parts.instances ?? []) push(inst);
  if (!dead) {
    for (const t of trash) push(t);
  }
  for (const bucket of parts.layouts ?? []) {
    for (const inst of bucket) push(inst);
  }
  return out;
}

/** 按作用域取出判据材料：单视图只认该视图的实例，全视图再逐视图读布局。 */
function liveInstanceParts(
  state: LiveInstanceState,
  scope: LiveInstanceScope,
  purpose: LiveInstancePurpose = "bind"
): LiveInstanceParts {
  if (scope.kind === "view") {
    return { instances: scope.instances ?? state.instances, trash: state.trash };
  }
  return {
    instances: state.instances,
    trash: state.trash,
    // 逐视图读一次布局（在途防抖快照优先），与旧实现同序：先内存，再各视图。
    // display 用途跳过活动视图：它的内存实例就是权威（含未落盘编辑），磁盘上
    // 那一份是「删除之前」的旧版，算进显示聚合会把刚删的卡片聚回来
    // （bind / remind 仍读它——hydrate 之前内存态可能还是空的，见文件头）。
    layouts: state.views.filter((v) => purpose !== "display" || v.id !== state.activeView).map((v) => viewLayout(v.id))
  };
}

/**
 * 存活实例 id 集合（判据见文件头注）。
 *
 * @param state - 内存实例 / 回收站 / 视图表。
 * @param scope - 作用域，见 {@link LiveInstanceScope}。
 * @param purpose - 存活口径（回收站算不算活），缺省 `bind`。
 */
export function liveInstanceIds(
  state: LiveInstanceState,
  scope: LiveInstanceScope,
  purpose: LiveInstancePurpose = "bind"
): ReadonlySet<string> {
  return new Set(liveInstanceList(purpose, liveInstanceParts(state, scope, purpose)));
}

/**
 * 某类型的存活实例 id（**有序**，内存实例在前）。
 *
 * 消费面：今日概览 / 待办提醒这类「按存活实例跨视图聚合」的读口。缺省用途
 * `display`（回收站不算活）——卡片已不在画布上就不该继续聚合它的数据；
 * 提醒侧需要把回收站算活时显式传 `remind`。
 *
 * @param state - 内存实例 / 回收站 / 视图表。
 * @param scope - 作用域（跨视图聚合传 {@link ALL_VIEWS}）。
 * @param type - 小组件类型（`timetable` / `deadlines` / `notes` …）。
 * @param purpose - 存活口径，缺省 `display`。
 */
export function listLiveInstanceIdsOfType(
  state: LiveInstanceState,
  scope: LiveInstanceScope,
  type: string,
  purpose: LiveInstancePurpose = "display"
): string[] {
  return liveInstanceList(purpose, liveInstanceParts(state, scope, purpose), type);
}

/**
 * 单点判定：该实例在给定作用域内是否仍存活。
 *
 * 实现直接走 {@link liveInstanceIds}——单点与批量共用同一份归约，不会出现
 * 「批量说活、单点说死」的分歧。一次判定会读一轮布局，循环里请改用批量集合。
 *
 * @param instanceId - 待判定的实例 id。
 * @param state - 内存实例 / 回收站 / 视图表。
 * @param scope - 作用域，见 {@link LiveInstanceScope}。
 * @param purpose - 存活口径，缺省 `bind`。
 */
export function isInstanceLive(
  instanceId: string,
  state: LiveInstanceState,
  scope: LiveInstanceScope,
  purpose: LiveInstancePurpose = "bind"
): boolean {
  return liveInstanceIds(state, scope, purpose).has(instanceId);
}

/* ------------------------------------------------------------------ *
 * 跨屏布局引用扫描（数据销毁前的最后一道防线）
 * ------------------------------------------------------------------ */

/** 布局主键：`focus-desk.screen.<N>.widgets.<viewId>.v1`（viewId 为 uuid / 保留名）。 */
const LAYOUT_MAIN_RE = /^focus-desk\.screen\.\d+\.widgets\.(.+?)\.v1$/;
/** E18 写前轮换出的备份键（与主键同前缀，尾缀 `.bak`）。 */
const LAYOUT_BAK_RE = /^focus-desk\.screen\.\d+\.widgets\..+?\.v1\.bak$/;

/** 跨屏布局扫描的选项。 */
type AnyLayoutScanOptions = {
  /** 不参与扫描的布局键（主键或其 `.bak`）；缺省扫全部。 */
  excludeLayoutKeys?: ReadonlySet<string>;
};

/** 读一个布局键的实例桶；缺键 / 非数组 / 解析失败一律 `null`（不可用）。
 *  `null` 与「空桶」必须区分：前者才允许回退 `.bak`（与 `loadInstances` 同口径）。 */
function layoutBucketAt(key: string): { id: string; type?: string }[] | null {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(key);
  } catch {
    return null;
  }
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const bucket: { id: string; type?: string }[] = [];
  for (const x of parsed) {
    if (!x || typeof x !== "object") continue;
    const { id, type } = x as { id?: unknown; type?: unknown };
    if (typeof id !== "string") continue;
    bucket.push(typeof type === "string" ? { id, type } : { id });
  }
  return bucket;
}

/**
 * 跨屏「任一布局」引用判定：该实例是否还躺在**某个屏的某个视图布局**里。
 *
 * 这是「数据桶能不能真销毁」的最后一道防线（回收站 purge / 清空 / 逾期清除
 * 之前调用）：布局按 (屏, 视图) 分区，本屏回收站里没有不代表别处没有——复制
 * 布局、回归导入、副屏同 id 都会让同一实例在别的分区继续出现。
 *
 * 口径（与 {@link liveInstanceIds} 同源，但**只认布局**）：
 *  - 回收站**不是**存活来源：本函数判的是「还有没有布局引用」，回收站条目本身
 *    正是这次要销毁的对象（把它算活会让 purge 永不生效，见 FS-10）；
 *  - 内存实例与 `layoutPending.save` 也**不**参与：判据只看落盘布局（跨屏扫描
 *    在别的窗口的防抖槽之外，那边在途的写入本窗口读不到）；
 *  - 布局主键**权威**，`.bak` 只在主键缺失 / 损坏时才算引用——与 `loadInstances`
 *    的回退口径一致。E18 写前轮换会把「仍含被删实例的上一份布局」写进 `.bak`，
 *    主键与 `.bak` 等价会让「永久删除」永不生效（数据桶与磁盘副本永久留存）；
 *    反过来，主键缺失 / 损坏时 `.bak` 是**唯一**可用布局，它引用的实例照样算
 *    存活，否则删掉数据后主键修不好、卡片在内容空；
 *  - `views` / `view` / `trash` / `templates` 等元数据键与布局键同命名空间
 *    （见 `RESERVED_VIEW_IDS`），一律不算布局（否则「布局里」永远命中）。
 *
 * @param instanceId - 待判定的实例 id。
 * @param options - 扫描选项，见 {@link AnyLayoutScanOptions}。
 * @returns 任一布局仍引用它 → `true`；DOMException 等存储故障也返回 `true`
 *   （保守：多留一份数据无害，误删用户数据才是事故）。
 */
export function isLiveInAnyLayout(instanceId: string, options: AnyLayoutScanOptions = {}): boolean {
  try {
    const excluded = (key: string) => options.excludeLayoutKeys?.has(key) === true;
    const mains: string[] = [];
    const baks: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key) continue;
      if (LAYOUT_BAK_RE.test(key)) baks.push(key);
      else if (LAYOUT_MAIN_RE.test(key)) mains.push(key);
    }
    const buckets: { id: string; type?: string }[][] = [];
    const usableMain = new Set<string>();
    for (const key of mains) {
      const viewId = LAYOUT_MAIN_RE.exec(key)?.[1] ?? "";
      if (RESERVED_VIEW_IDS.has(viewId) || excluded(key)) continue;
      const bucket = layoutBucketAt(key);
      if (bucket === null) continue; // 主键缺/坏 → 留给下面 .bak 兜底
      usableMain.add(key);
      buckets.push(bucket);
    }
    for (const key of baks) {
      const mainKey = key.slice(0, -".bak".length);
      const viewId = LAYOUT_MAIN_RE.exec(mainKey)?.[1] ?? "";
      if (RESERVED_VIEW_IDS.has(viewId) || excluded(key) || excluded(mainKey)) continue;
      if (usableMain.has(mainKey)) continue; // 主键权威：.bak 是写前旧快照
      const bucket = layoutBucketAt(key);
      if (bucket) buckets.push(bucket);
    }
    // 归约（去重 / 类型过滤）交回 liveInstanceList，单点与批量不会分歧。
    return liveInstanceList("bind", { layouts: buckets }).includes(instanceId);
  } catch {
    return true;
  }
}
