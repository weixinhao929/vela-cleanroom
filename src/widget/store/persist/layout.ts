/**
 * 实例/编组布局的落盘机器（R1 拆分第 2 步，零行为变化）。
 *
 * 含：读取侧（loadInstances / loadGroups 主备两段 + DB 兜底合并）、写入侧
 * （writeInstancesNow / writeGroupsNow 真落盘 + 300ms 尾沿防抖 + z-only 2s
 * 合批）、以及窗口对账边沿门控（screenHasContentNow /
 * scheduleWidgetWindowReconcileOnContentEdge）。
 *
 * 与 widget-store 的边界：内存态读取（过期快照守卫）、后端基线推进一律经
 * ./runtime 注入缝（widget-store 创建后注册单例），避免 persist → widget-store
 * 回连环。键在调用时经 currentScreenId() 派生。
 */
import { isPersistSuspended } from "../../../lib/persist-gate";
import { scheduleWidgetWindowReconcile } from "../../window-reconcile";
import { loadWidgetConfig } from "../../widget-config";
import { isValidGroup, type WidgetGroup } from "../../widget-groups";
import { RETIRED_TYPES, isValidInstance } from "../codec";
import type { DockConfig, WidgetInstance } from "../types";
import { groupsKeyFor, layoutKeyFor } from "./keys";
import { localStorageWriteWithBackup, notifySaveFailure } from "./ls";
import { noteLocalGroups, noteLocalInstances, writeGroups, writeInstances } from "./backend";
import { groupsPending, layoutPending } from "./pending";
import { persistRuntime } from "./runtime";
import { currentScreenId } from "./screen";
import { shelfLayerPresence } from "./shelf-presence";
import { loadViews } from "./views";

export function isLiveInstance(v: unknown): v is WidgetInstance {
  return isValidInstance(v) && !RETIRED_TYPES.has((v as WidgetInstance).type);
}

/**
 * 布局读取时的就地迁移（localStorage 与 SQLite 镜像两条读取路径共用）：
 * - 「编码哈希」并入计算器（计算 / 编码 / 哈希三页签）：encoder 实例改为
 *   calculator，位置尺寸原样保留；
 * - 「贴图」收编为截图钉图专属（注册表 hidden，任何添加入口不再列出）：
 *   无 config.src 的空贴图实例剔除——正常钉出的贴图在创建后立即写 src。
 */
export function sanitizeInstances(list: WidgetInstance[]): WidgetInstance[] {
  return list
    .map((v) => (v.type === "encoder" ? ({ ...v, type: "calculator" } as WidgetInstance) : v))
    .filter((v) => v.type !== "pin" || typeof loadWidgetConfig(v.id).src === "string");
}

/**/
export function loadInstances(view: string): WidgetInstance[] {
  /** @returns null = 载荷损坏；数组 = 合法（含合法空数组）。 */
  const parseOutcome = (raw: string | null): WidgetInstance[] | null => {
    if (raw === null) return null;
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return sanitizeInstances(parsed.filter(isLiveInstance));
    } catch {
      // fallthrough：交给调用方试备份
    }
    return null;
  };
  const key = layoutKeyFor(currentScreenId(), view);
  try {
    const main = parseOutcome(localStorage.getItem(key));
    if (main !== null) return main;
    const bak = parseOutcome(localStorage.getItem(`${key}.bak`));
    if (bak !== null) return bak;
  } catch {
    // ignore
  }
  return [];
}

/**
 * 该视图是否**曾经落过盘**（含刻意的空布局 `[]`）。
 *
 * P3-16（全局审查修复）：判定必须与读取侧同口径——`loadInstances` 在主键缺失/
 * 损坏时回退 `<key>.bak`，所以 `.bak` 也是「曾经落过盘」的证据。此前首播判定
 * 只认主键：只剩备份时（写一半损坏 / 主键被外部清掉）读取侧恢复出了布局，
 * 判定却认为「从未落过盘」，用户会看到「布局回来了，但凭空多了一排默认组件」。
 * 与 `loadInstances` 放在一起，两处共用同一份键构建。
 */
export function hasStoredLayout(view: string): boolean {
  try {
    const key = layoutKeyFor(currentScreenId(), view);
    return localStorage.getItem(key) !== null || localStorage.getItem(`${key}.bak`) !== null;
  } catch {
    return false;
  }
}

/** #75 布局保存失败通知见 ./store/persist/ls 的 notifySaveFailure（R1 迁移）。 */

/** 尾沿防抖窗口：拖拽/缩放等连续路径会把 setTimeout 反复重置，直到最后一帧
 *  停止 300ms 后才真正序列化落盘，把 60 次/秒的写压到一次。 */
export const SAVE_DEBOUNCE_MS = 300;

/** 挂起态单例见 ./store/persist/pending（R1 第 2 步）：layoutPending.save /
 *  layoutPending.timer 承载原模块级 pendingSave / saveTimer 的单槽防抖语义。 */

/** 真正执行一次布局落盘（localStorage 启动缓存 + Rust 权威写），同一份 JSON 只序列化一次。 */
export function writeInstancesNow(view: string, instances: WidgetInstance[]) {
  // B-恢复 ack 协议：备份整表替换期间，其他窗口的在飞落盘一律丢弃，
  // 否则旧状态会覆盖刚恢复的数据。
  if (isPersistSuspended()) return;
  // C-2（审查修复）：防抖快照过期守卫——快照记录后远端包可能已直写并更新
  // 了内存态（applyRemoteWidgets）。此时把旧快照落盘会造成「内存 B / 持久层 A」
  // 分叉，若用户未再编辑即退出，重启回档丢 B。丢弃过期快照，落盘当前内存态。
  const rt = persistRuntime();
  const latest = view === rt.getActiveView() && instances !== rt.getInstances() ? rt.getInstances() : instances;
  // A-30：同一份布局只序列化一次，localStorage 与 SQLite 镜像复用同一字符串，
  // 避免对齐/批量路径对数组做两次全量 JSON.stringify。
  const json = JSON.stringify(latest);
  try {
    // E18：写前把上一份好数据轮换进 `.bak`（内容变化才写）。
    localStorageWriteWithBackup(layoutKeyFor(currentScreenId(), view), json);
  } catch {
    notifySaveFailure();
  }
  // M3：SQLite 权威写（按 id 合并的 upsert/remove）；localStorage 只是启动缓存。
  writeInstances(currentScreenId(), view, latest);
  /* 内容边沿门控：置顶层窗口的建/销仍由本窗按缓存快照触发（Rust 命令已先写
     库；对账读到的就是新值）。连续拖动时门控只在对账内容翻转时排一次。 */
  scheduleWidgetWindowReconcileOnContentEdge(rt.getDock());
}

/**
 * 若存在未触发的防抖保存，立即落盘并清空定时器。
 * 使用场景：视图切换 / 退出 / 导入前需要确定性落盘时调用。
 *
 * @returns 无。
 */
export function flushWidgetLayoutSync() {
  if (layoutPending.timer !== null) {
    window.clearTimeout(layoutPending.timer);
    layoutPending.timer = null;
  }
  if (layoutPending.save) {
    const { view, instances } = layoutPending.save;
    layoutPending.save = null;
    if (!isPersistSuspended()) writeInstancesNow(view, instances);
  }
  flushGroupsSave();
}

/** 读取某视图的编组（元素级校验；缺键/损坏返回空数组）。
 *  E18 与 loadInstances 同口径：主键**缺失或解析失败**时退回 `.bak`；主键是
 *  合法的空数组（用户刚解散全部编组）不算损坏——不用备份顶替，防「解散复活」。 */
export function loadGroups(view: string): WidgetGroup[] {
  const key = groupsKeyFor(currentScreenId(), view);
  for (const k of [key, `${key}.bak`]) {
    try {
      const raw = localStorage.getItem(k);
      if (raw === null) continue;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.filter(isValidGroup);
    } catch {
      // 主键损坏 → 试备份
    }
  }
  return [];
}

/** 编组落盘（300ms 尾沿防抖，与布局同款；镜像进 SQLite 随备份走）。
 *  挂起态单例见 ./store/persist/pending 的 groupsPending。 */

export function writeGroupsNow(view: string, groups: WidgetGroup[]) {
  if (isPersistSuspended()) return;
  // T-3（第三轮审查修复）：C-2 同款过期守卫——防抖快照记录后远端包可能已
  // 直写并更新内存态，旧快照落盘会造成「内存新 / 持久层旧」分叉。过期时
  // 落当前内存态，与 writeInstancesNow 口径对齐。
  const rt = persistRuntime();
  const latest = view === rt.getActiveView() && groups !== rt.getGroups() ? rt.getGroups() : groups;
  const json = JSON.stringify(latest);
  try {
    // E18 同款写前 .bak 轮换（与布局/跨窗路径同一口径——此前三处写组里只有
    // applyRemoteWidgets 用备份轮换，本地保存损坏即全组蒸发）。
    localStorageWriteWithBackup(groupsKeyFor(currentScreenId(), view), json);
  } catch {
    notifySaveFailure();
  }
  writeGroups(currentScreenId(), view, latest);
}

export function saveGroups(view: string, groups: WidgetGroup[]) {
  if (layoutWritesSuppressed > 0) return;
  /* M3：本地删除的组 id 立即记账——flush 时按 id 发 remove，不会被对端并发
     新增/修改整表覆盖。 */
  noteLocalGroups(currentScreenId(), view, groups);
  groupsPending.save = { view, groups };
  if (groupsPending.timer !== null) window.clearTimeout(groupsPending.timer);
  groupsPending.timer = window.setTimeout(() => {
    groupsPending.timer = null;
    if (groupsPending.save) {
      const { view: v, groups: g } = groupsPending.save;
      groupsPending.save = null;
      writeGroupsNow(v, g);
    }
  }, SAVE_DEBOUNCE_MS);
}

/**
 * FS-07（全局审查修复）：内存布局与 localStorage 主键是否已一致。
 *
 * `setActiveView` 此前在 `flushWidgetLayoutSync()`（已确定性落盘）之后**无条件**
 * 再 `writeInstancesNow`，无待落盘编辑时也执行——频繁切视图变成纯写放大
 * （整表序列化 + `.bak` 轮换 + 镜像 IPC + Rust 对账）。切视图前用它判断，
 * 等值时跳过补写。
 */
export function isLayoutPersisted(view: string, instances: WidgetInstance[]): boolean {
  try {
    const raw = localStorage.getItem(layoutKeyFor(currentScreenId(), view));
    return raw !== null && raw === JSON.stringify(instances);
  } catch {
    // 读失败按「需要补写」处理（宁可多写一次，不可留下内存/磁盘分叉）。
    return false;
  }
}

/** 冲刷编组防抖保存（flushWidgetLayoutSync 一并调用）。 */
export function flushGroupsSave() {
  if (groupsPending.timer !== null) {
    window.clearTimeout(groupsPending.timer);
    groupsPending.timer = null;
  }
  if (groupsPending.save) {
    const { view, groups } = groupsPending.save;
    groupsPending.save = null;
    if (!isPersistSuspended()) writeGroupsNow(view, groups);
  }
}

/**
 * P1-9：仅 z 序变化判定（纯函数，导出给跨窗同步复用）。
 *
 * `bringToFront` 由「鼠标悬停 140ms」触发（WidgetCard），是**最高频**的
 * 用户手势。旧实现改完 z 就整表落盘 + 整包广播，一次扫过一叠卡片 =
 * 本窗 1 读 2 写 + 每个对端 4 读 8 写。z 序是纯视图态，重启后的视觉影响
 * 极小，不值得承担这个成本。
 *
 * 判定口径：长度相同、逐项 id 相同、且除 `z` 外逐字段引用相等。
 */
export function isZOnlyChange(prev: WidgetInstance[], next: WidgetInstance[]): boolean {
  if (prev === next) return true;
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i];
    const b = next[i];
    if (a === b) continue;
    if (a.id !== b.id) return false;
    // z 变了：其余字段必须完全一致（引用比较足够——更新都是新建对象）。
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    keys.delete("z");
    for (const k of keys) {
      if ((a as Record<string, unknown>)[k] !== (b as Record<string, unknown>)[k]) return false;
    }
  }
  return true;
}

/** 自动布局回收（reclamp）期间临时抑制落盘：环境视口可能只是瞬态，不能
 *  把“救回来”的坐标写成用户的新布局。同步作用域，计数器支持嵌套。 */
let layoutWritesSuppressed = 0;

export function withLayoutWritesSuppressed<T>(fn: () => T): T {
  layoutWritesSuppressed += 1;
  try {
    return fn();
  } finally {
    layoutWritesSuppressed -= 1;
  }
}

/**
 * F1-02 / F2-02：当前是否处于「瞬态布局抑制」区段。
 *
 * 同一个开关必须同时管住两条外泄路径：本窗落盘（saveInstances / saveGroups）
 * 与**跨窗广播**（cross-window 的 widgets 订阅）。只压前者时，store 的
 * `set({instances})` 仍会经 80ms 防抖整包发出，对端 `applyRemoteWidgets` 把
 * 瞬态夹取坐标直接写进共享 localStorage（权威源）——重启后照样固化。
 */
export function isLayoutWritesSuppressed(): boolean {
  return layoutWritesSuppressed > 0;
}

export function saveInstances(view: string, instances: WidgetInstance[], delayMs = SAVE_DEBOUNCE_MS) {
  if (layoutWritesSuppressed > 0) return;
  /* P2-5：布局修订号在落盘入口统一推进——所有布局写路径（拖拽/置顶/增删/
     导入/远端采纳）最终都会调用本函数，比在 20+ 个 set() 里各加一次更不
     容易漏。订阅方（设置窗侧栏计数）只需读这个整数，不必订阅整表。
     用函数式更新避免读到过期快照。 */
  persistRuntime().bumpLayoutRev();
  /* M3：本地删除的实例 id 立即记账（flush 时按 id 发 remove）。z-only 合批
     同样记账——z 也是 upsert 的一部分，2s 尾沿一次提交。 */
  noteLocalInstances(currentScreenId(), view, instances);
  // PERF-1：拖拽/缩放每帧调用，只记录最新 (view, instances)，尾沿防抖后才落盘。
  layoutPending.save = { view, instances };
  if (layoutPending.timer !== null) window.clearTimeout(layoutPending.timer);
  layoutPending.timer = window.setTimeout(() => {
    layoutPending.timer = null;
    if (layoutPending.save) {
      const { view: v, instances: ins } = layoutPending.save;
      layoutPending.save = null;
      writeInstancesNow(v, ins);
    }
  }, delayMs);
}

/**
 * P1-9：仅 z 序变化的落盘（长延迟合批）。
 *
 * 置顶/置底不改任何其它字段，重启后影响的只是叠放顺序——不值得每悬停一次
 * 就走「整表序列化 + LS 轮换备份 + SQLite 镜像 + 跨窗整包广播」。
 * 这里用 2s 尾沿合批：连续扫过多张卡片只落一次盘；真正的确定性强制落盘
 * 仍由 `flushWidgetLayoutSync`（切视图 / pagehide / 退出编辑）兜住。
 */
export const Z_ONLY_SAVE_DELAY_MS = 2000;

let screenHadContent: string | null = null;
/** 上一次快照里「本屏有无置顶层内容」（null = 还没建立快照）。 */
let screenHadTop: boolean | null = null;

/** 与 monitor.rs screen_has_content 同口径：dock（enabled 且有磁贴）、任一视图
 *  布局非空、或任一视图启用了环绕球（含置顶）即有内容。读 localStorage 权威
 *  源（落盘顺序先 LS 后镜像，判定不会早于本窗写入）；layoutPending.save 的
 *  在途布局优先于磁盘上的陈旧副本（dockInstanceExists 同款口径）。读失败宁可
 *  误判有内容——多对账一次无害，误销毁正在使用的桌面层窗口才是事故。 */
function screenHasContentNow(cfg: DockConfig): boolean {
  if (cfg.enabled && cfg.tiles.length > 0) return true;
  const shelf = shelfLayerPresence();
  if (shelf.bottom || shelf.top) return true;
  try {
    return loadViews().some((v) => {
      const list = layoutPending.save?.view === v.id ? layoutPending.save.instances : loadInstances(v.id);
      return list.length > 0;
    });
  } catch {
    return true;
  }
}

/** 内容快照与缓存比对：翻转（或首跑）才排一次对账，并把缓存推进到本次快照。
 *
 *  「本屏有无置顶层内容」翻转是唯一由用户操作直接决定、且会**立刻把组件从
 *  桌面层搬到置顶层**的变化：bottom 画布按 alwaysOnTop 过滤后不再渲染它，
 *  而 top 窗要等对账才建出来。延后 1.2s 防抖 → 组件在两层都不显示（用户
 *  报的「设置置顶后组件消失了」）。因此这一路立即对账；其余内容边沿继续
 *  防抖（连续拖拽/批量落盘只对账尾沿一次）。 */
export function scheduleWidgetWindowReconcileOnContentEdge(cfg: DockConfig): void {
  const hasTop =
    shelfLayerPresence().top ||
    (cfg.enabled && cfg.tiles.length > 0 && cfg.alwaysOnTop === true) ||
    loadViews().some((view) => {
      const list = layoutPending.save?.view === view.id ? layoutPending.save.instances : loadInstances(view.id);
      return list.some((instance) => instance.alwaysOnTop === true);
    });
  /* 首跑（快照为 null）且已有顶层内容也按翻转处理：置顶窗可能还没建出来
     （例如本窗刚打开、或刚把环绕球切到「悬浮最上方」），等 1.2s 防抖会让
     组件/球在两层都看不见。首跑且无顶层内容则继续走防抖（保住启动时的合批）。 */
  const layerFlipped = screenHadTop === null ? hasTop : screenHadTop !== hasTop;
  screenHadTop = hasTop;
  const has = `${currentScreenId()}:${screenHasContentNow(cfg)}:${hasTop}`;
  if (screenHadContent === has) return;
  screenHadContent = has;
  scheduleWidgetWindowReconcile(layerFlipped);
}
