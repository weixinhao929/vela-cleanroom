/**
 * dock 持久化机器（R1 拆分第 2 步，零行为变化）。
 *
 * 含：默认配置（DEFAULT_DOCK / freshDefaultDock）、载荷解析与损坏判定
 * （parseDockConfig / isLegacyDockPayload / dockRawCorrupt）、读写
 * （loadDock / hasPersistedDock / saveDock）、以及磁贴私有数据的延迟清理
 * （schedule / cancel / finalizeDockTileDataRemoval，撤销窗口内可恢复）。
 *
 * 对账门控（scheduleWidgetWindowReconcileOnContentEdge）在 ./layout——镜像
 * 写完成后才排，与布局落盘同口径。
 */
import { isPersistSuspended } from "../../../lib/persist-gate";
import { removeInstanceData } from "../../instance-data";
import {
  DOCK_DEFAULTS,
  DOCK_FONT_SCALE_MAX,
  DOCK_FONT_SCALE_MIN,
  DOCK_TOP_INSET_MAX,
  cloneDockDefaults,
  dockTileInstanceId,
  migrateDockConfig
} from "../../dock/dock-logic";
import {
  clampFloat,
  clampInt,
  clampOffset,
  isDockSnap,
  parseDockAutoHide,
  parseDockMouse,
  parseDockTakeover,
  pickEnum,
  sanitizeDockTiles
} from "../codec";
import type { DockConfig, DockTile } from "../types";
import { dockKeyFor } from "./keys";
import { writeDock } from "./backend";
import { localStorageWriteWithBackup, notifySaveFailure } from "./ls";
import { scheduleWidgetWindowReconcileOnContentEdge } from "./layout";
import { currentScreenId } from "./screen";

/** 兜底延迟（ms）：无撤销 toast 的 removeDockTile 调用方（设置页磁贴芯片 ×、
 *  DockConfigPanel）在此时长后真正清理数据；有撤销 toast 的调用方由
 *  onDismiss → finalizeDockTileDataRemoval 提前执行（窗口含悬停暂停的
 *  全部时长，比固定值精确）。 */
const DOCK_TILE_DATA_REMOVAL_FALLBACK_MS = 15_000;

const dockTileDataRemovals = new Map<string, { timer: number; instanceKey: string }>();

/* F2-09：待清理任务此前只活在**窗口**内存里——定时器随窗口销毁：设置窗移除
   磁贴后 15s 内关窗（或整个应用在窗口内退出），`removeInstanceData` 永不执行，
   磁贴私有数据（课程表 data/profiles、图库磁盘副本——evict 后不可恢复）永久
   滞留，且启动时没有任何补偿清扫。这里把「待清理 + 到期时刻」落进 localStorage
   （跨窗口共享）：启动时扫一遍，已到期的立即清理，未到期的按剩余时长重新登记。
   到期时刻语义不变——撤销窗口内（未到期）绝不提前删。 */
const PENDING_REMOVAL_KEY = "vela:widget-tile-data-removals.v1";

type PendingRemovalEntry = { instanceKey: string; due: number };

function readPendingRemovals(): Record<string, PendingRemovalEntry> {
  try {
    const raw = localStorage.getItem(PENDING_REMOVAL_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, PendingRemovalEntry> = {};
    for (const [tileId, v] of Object.entries(parsed as Record<string, unknown>)) {
      const e = v as Partial<PendingRemovalEntry> | null;
      if (!e || typeof e.instanceKey !== "string" || typeof e.due !== "number" || !Number.isFinite(e.due)) continue;
      out[tileId] = { instanceKey: e.instanceKey, due: e.due };
    }
    return out;
  } catch {
    return {};
  }
}

function writePendingRemovals(map: Record<string, PendingRemovalEntry>): void {
  try {
    if (Object.keys(map).length === 0) localStorage.removeItem(PENDING_REMOVAL_KEY);
    else localStorage.setItem(PENDING_REMOVAL_KEY, JSON.stringify(map));
  } catch {
    // best-effort：登记失败只影响「窗口先关」这一条补偿路径，内存定时器照常
  }
}

function forgetPendingRemoval(tileId: string): void {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(PENDING_REMOVAL_KEY);
  } catch {
    return;
  }
  // 快路径：登记表为空时（绝大多数调用）不做 JSON 解析——applyRemoteDock 每包
  // 都会对全部磁贴调一次 cancel。
  if (!raw) return;
  const map = readPendingRemovals();
  if (!(tileId in map)) return;
  delete map[tileId];
  writePendingRemovals(map);
}

/** 登记表里这条清理是否仍然有效（另一窗口的撤销会注销登记）。
 *  以登记表为准：撤销优先于到期——宁可少删一次（数据滞留，可再清），也不
 *  能在对端撤销后的窗口内把数据桶删掉（磁盘图库副本不可恢复）。 */
function pendingRemovalLive(tileId: string): boolean {
  return tileId in readPendingRemovals();
}

/** 登记延迟清理任务（removeDockTile 内部调用）：同 tileId 的旧任务先取消
 *  （移除 → 撤销 → 再移除的往返不误删第二次撤销窗口内的数据）。 */
export function scheduleDockTileDataRemoval(tile: DockTile): void {
  cancelDockTileDataRemoval(tile.id);
  const instanceKey = dockTileInstanceId(tile);
  const due = Date.now() + DOCK_TILE_DATA_REMOVAL_FALLBACK_MS;
  const timer = window.setTimeout(() => {
    dockTileDataRemovals.delete(tile.id);
    // F2-09：撤销（本窗或对端窗口）会注销登记——注销后到期也不得删。
    if (!pendingRemovalLive(tile.id)) return;
    forgetPendingRemoval(tile.id);
    removeInstanceData(instanceKey);
  }, DOCK_TILE_DATA_REMOVAL_FALLBACK_MS);
  dockTileDataRemovals.set(tile.id, { timer, instanceKey });
  const map = readPendingRemovals();
  map[tile.id] = { instanceKey, due };
  writePendingRemovals(map);
}

/** 撤销路径取消清理（undo 动作 run 的第一步调用）。 */
export function cancelDockTileDataRemoval(tileId: string): void {
  const e = dockTileDataRemovals.get(tileId);
  if (e) {
    window.clearTimeout(e.timer);
    dockTileDataRemovals.delete(tileId);
  }
  forgetPendingRemoval(tileId);
}

/** 撤销窗口关闭（撤销 toast 的 onDismiss）：立即执行未取消的清理。
 *  与兜底 timer 互斥——谁先到谁执行，另一方随即 no-op。 */
export function finalizeDockTileDataRemoval(tileId: string): void {
  const e = dockTileDataRemovals.get(tileId);
  forgetPendingRemoval(tileId);
  if (!e) return;
  window.clearTimeout(e.timer);
  dockTileDataRemovals.delete(tileId);
  removeInstanceData(e.instanceKey);
}

/**
 * F2-09：启动补偿清扫。读中转登记表——已过期的立即清理，未过期的按剩余
 * 时长重新登记（窗口先关 / 应用先退的那条定时器已在旧进程里蒸发）。
 * 幂等：多窗口各自跑一遍只是重复登记同一 tileId（schedule 会先取消旧的）。
 *
 * @returns 本次真正清理掉的条数（诊断/测试用）。
 */
export function sweepDockTileDataRemovals(): number {
  const map = readPendingRemovals();
  const now = Date.now();
  let purged = 0;
  let changed = false;
  for (const [tileId, entry] of Object.entries(map)) {
    const remain = entry.due - now;
    if (remain <= 0) {
      delete map[tileId];
      changed = true;
      purged += 1;
      removeInstanceData(entry.instanceKey);
      continue;
    }
    if (dockTileDataRemovals.has(tileId)) continue;
    const timer = window.setTimeout(() => {
      dockTileDataRemovals.delete(tileId);
      // 同 schedule：撤销注销登记后到期也不得删（另一窗口的撤销对这里可见）。
      if (!pendingRemovalLive(tileId)) return;
      forgetPendingRemoval(tileId);
      removeInstanceData(entry.instanceKey);
    }, remain);
    dockTileDataRemovals.set(tileId, { timer, instanceKey: entry.instanceKey });
  }
  if (changed) writePendingRemovals(map);
  return purged;
}

/** 默认三磁贴（稳定、可断言）；运行时新增磁贴一律走 createDockTile 取 uuid。 */
export const DEFAULT_DOCK: DockConfig = {
  ...cloneDockDefaults(),
  tiles: [
    { id: "dock-tile-clock", type: "clock" },
    { id: "dock-tile-pomodoro", type: "pomodoro" },
    { id: "dock-tile-notifications", type: "notifications" }
  ]
};

/** 深拷贝一份默认配置（子对象与 tiles 逐枚新建，绝不与常量共享引用）。
 *  P3：非主屏的默认磁贴 id 加屏号后缀——widget-config 合成键
 *  （focus-desk.widget-config.dock-tile-<id>.v1）全局共享，此前两块屏的
 *  默认磁贴共用同一合成键互相污染 tile.config 播种；主屏保持原 id，
 *  既有用户数据连续性不受影响。 */
function freshDefaultDock(): DockConfig {
  const sfx = currentScreenId() === "0" ? "" : `-${currentScreenId()}`;
  return {
    ...cloneDockDefaults(),
    tiles: DEFAULT_DOCK.tiles.map((t) => ({ ...t, id: `${t.id}${sfx}` }))
  };
}

/**
 * 解析持久化 dock 配置。
 *  - v1（无 version 字段；tiles 为字符串数组）→ dock-logic.migrateDockConfig
 *    无损迁移（enabled 保留，磁贴换成 {id,type}，其余回默认）；
 *  - v2 → 字段级校验，损坏 / 缺省逐项回落默认；磁贴剔除非法项并按 id 去重；
 *  - 整体损坏 → 默认配置。
 *  - edge 一律归为 top：贴底边选项已从设置页移除（没有使用价值），旧载荷里的
 *    bottom / left / right 不再按原边渲染。
 *  - autoHide 旧三态折算成布尔（never → false，fullscreen / idle → true）。
 * 持久化键名不变（`.dock.v1` 是历史命名），内容以 `version` 区分。
 */
export function parseDockConfig(raw: string | null | undefined): DockConfig {
  if (!raw) return freshDefaultDock();
  try {
    const p = JSON.parse(raw) as unknown;
    if (!p || typeof p !== "object" || Array.isArray(p)) return freshDefaultDock();
    const o = p as Record<string, unknown>;
    // v1 从不写 version；v2 起必带 version:2。以此判别（而非磁贴形状），v1 载荷里
    // 混入的非字符串垃圾项交给 migrateDockConfig 自己过滤。
    const looksV1 = !(typeof o.version === "number" && o.version >= 2);
    if (looksV1) {
      /* P3：迁移 id 确定性生成（`dock-tile-<type>`，非主屏加屏号后缀）——
         随机 uuid 在多窗口并发迁移同一 v1 键时各造一套，先后落盘 + 后端
         合并后展开 id / 合成配置键全部漂移；屏号后缀同时避免与其它屏的
         默认磁贴共用同一个 widget-config 合成键。edge 归 top 由迁移函数
         自身完成（不再调用点覆盖成死代码）。 */
      const sfx = currentScreenId() === "0" ? "" : `-${currentScreenId()}`;
      return migrateDockConfig(o, (t) => `dock-tile-${t}${sfx}`);
    }
    const rawTiles = o.tiles;
    const d = DOCK_DEFAULTS;
    const panel = o.panel && typeof o.panel === "object" ? (o.panel as Record<string, unknown>) : {};
    return {
      version: 2,
      enabled: typeof o.enabled === "boolean" ? o.enabled : d.enabled,
      hideOnHover: o.hideOnHover === true,
      alwaysOnTop: o.alwaysOnTop === true,
      edge: "top",
      offset: clampOffset(o.offset, d.offset),
      snap: isDockSnap(o.snap) ? o.snap : d.snap,
      style: pickEnum(o.style, ["pill", "bangs"] as const, d.style),
      tiles: Array.isArray(rawTiles) ? sanitizeDockTiles(rawTiles) : freshDefaultDock().tiles,
      mouse: parseDockMouse(o.mouse),
      takeover: parseDockTakeover(o.takeover),
      autoHide: parseDockAutoHide(o.autoHide),
      panel: { mode: pickEnum(panel.mode, ["carousel", "grid"] as const, d.panel.mode) },
      density: o.density === 36 || o.density === 48 ? o.density : o.density === 42 ? 42 : d.density,
      topInset: clampInt(o.topInset, 0, DOCK_TOP_INSET_MAX, d.topInset),
      fontScale: clampFloat(o.fontScale, DOCK_FONT_SCALE_MIN, DOCK_FONT_SCALE_MAX, d.fontScale),
      iconOnly: typeof o.iconOnly === "boolean" ? o.iconOnly : d.iconOnly,
      viewArrows: typeof o.viewArrows === "boolean" ? o.viewArrows : d.viewArrows
    };
  } catch {
    return freshDefaultDock();
  }
}

/** 持久化载荷是否为可解析的 v1（对象且无 version:2）——需一次性回写为 v2。 */
function isLegacyDockPayload(raw: string): boolean {
  try {
    const p = JSON.parse(raw) as unknown;
    return !!p && typeof p === "object" && !Array.isArray(p) && (p as Record<string, unknown>).version !== 2;
  } catch {
    return false;
  }
}

/** dock 载荷的「结构性损坏」判定：JSON 解析失败，或 version≥2 但 tiles 非数组
 *  （v1 的 tiles 存在且非数组同理）——这类载荷经 parseDockConfig 会**静默回默认
 *  三磁贴**并固化为权威值，必须在 loadDock 里走 .bak / DB 镜像回退而不是放行。 */
function dockRawCorrupt(raw: string | null): boolean {
  if (!raw) return false;
  try {
    const o: unknown = JSON.parse(raw);
    if (!o || typeof o !== "object" || Array.isArray(o)) return true;
    const rec = o as Record<string, unknown>;
    if (rec.version !== undefined && rec.version !== 2 && typeof rec.version !== "number") return true;
    if (rec.tiles !== undefined && !Array.isArray(rec.tiles)) return true;
    return false;
  } catch {
    return true;
  }
}

/**
 * 读取当前屏的 dock 配置（localStorage 权威；缺键/损坏回落默认）。
 * v1 载荷在此迁移并立即回写 v2：迁移生成的磁贴 uuid 首次启动即固定，
 * 不会每次启动重生成（展开 id / 逐磁贴配置都以 tile.id 为键）。
 * P2：主键结构性损坏时先试 `<key>.bak`（E18 两段判定的读取侧，布局同款）；
 * .bak 也坏则删掉主键让 hydrate 的 SQLite 镜像分支有机会采纳——而不是
 * parseDockConfig 静默回默认磁贴把用户配置固化丢失。
 */
export function loadDock(): DockConfig {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(dockKeyFor(currentScreenId()));
  } catch {
    return parseDockConfig(null);
  }
  if (dockRawCorrupt(raw)) {
    let bak: string | null = null;
    try {
      bak = localStorage.getItem(`${dockKeyFor(currentScreenId())}.bak`);
    } catch {
      // ignore
    }
    if (bak && !dockRawCorrupt(bak)) {
      const cfg = parseDockConfig(bak);
      saveDock(cfg);
      return cfg;
    }
    try {
      localStorage.removeItem(dockKeyFor(currentScreenId()));
    } catch {
      // ignore
    }
    return parseDockConfig(null);
  }
  const cfg = parseDockConfig(raw);
  if (raw && isLegacyDockPayload(raw)) saveDock(cfg);
  return cfg;
}

/** dock 配置是否曾持久化（首运行播种需要区分「从未设置」与「用户关掉了」）。 */
export function hasPersistedDock(): boolean {
  try {
    return localStorage.getItem(dockKeyFor(currentScreenId())) !== null;
  } catch {
    return false;
  }
}

/** 持久化 dock 配置：localStorage 启动缓存 + Rust 权威（顶层字段补丁）。 */
export function saveDock(cfg: DockConfig) {
  /* P1：B-恢复 ack 协议闸门——恢复备份进行中（pause→导入→resume），布局 /
     编组 / settings / lsmirror 全部停写，dock 不能把恢复前的旧配置写回
     LS+权威库覆盖刚导入的数据（与 writeInstancesNow 同口径）。 */
  if (isPersistSuspended()) return;
  const json = JSON.stringify(cfg);
  try {
    localStorageWriteWithBackup(dockKeyFor(currentScreenId()), json);
  } catch {
    notifySaveFailure();
  }
  writeDock(currentScreenId(), cfg);
  scheduleWidgetWindowReconcileOnContentEdge(cfg);
}
