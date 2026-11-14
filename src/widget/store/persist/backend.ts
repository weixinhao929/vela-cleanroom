/**
 * M3：layout 后端写路径与事件投影。
 *
 * 职责边界：
 *  - 本地仍是同步内存 + localStorage 启动缓存；
 *  - 持久化权威改为 Rust `layout_*` 命令；实例/编组按 id 合并，其余键整值
 *    （dock 为顶层字段合并）；
 *  - `state:layout` 事件驱动其他窗口投影；本窗带着 pending 时不采纳内存覆盖，
 *    只推进服务端基线，等本次写回执合并后再对齐（不丢本地在途编辑）。
 *
 * 这里不 import widget-store：投影经 `persistRuntime` 注入的 apply* 方法落地。
 */
import {
  layoutApplyGroups,
  layoutApplyInstances,
  layoutSetActiveView,
  layoutSetAppDock,
  layoutSetDock,
  layoutSetShelf,
  layoutSetTemplates,
  layoutSetTrash,
  layoutSetViews,
  layoutSetWidgetConfig,
  subscribeLayout
} from "../../../lib/layout/client";
import type { LayoutEvent, LayoutSnapshot } from "../../../lib/layout/types";
import { isTauri } from "../../../lib/tauri";
import { reportPersistError } from "../../../lib/persist-error";
import { APPDOCK_STORAGE_KEY } from "../../appdock/appdock-model";
import type { AppDockConfig } from "../../appdock/appdock-model";
import type { ShelfConfig } from "../../shelf/shelf-config";
import { widgetConfigKey } from "../../../lib/storage-keys";
import type { WidgetConfig } from "../../widget-config";
import { CHANGE_EVENT } from "../../widget-config";
import type { WidgetGroup } from "../../widget-groups";
import type { DockConfig, LayoutTemplate, TrashWidget, ViewDef, WidgetInstance } from "../types";
import {
  dockKeyFor,
  groupsKeyFor,
  layoutKeyFor,
  shelfKeyFor,
  templatesKeyFor,
  trashKeyFor,
  viewKeyFor,
  viewsKeyFor
} from "./keys";
import { localStorageWriteWithBackup } from "./ls";
import { tryPersistRuntime } from "./runtime";
import { currentScreenId } from "./screen";

const keyOf = (screen: string, view: string): string => `${screen}\u0000${view}`;

/* ---- 服务端基线（最后一次确认的权威值） ---- */
const baseInstances = new Map<string, WidgetInstance[]>();
const baseGroups = new Map<string, WidgetGroup[]>();
// P1-5 / N2：这四类基线必须按屏隔离。此前是每窗口单值，多显示器时其它
// 屏的 `state:layout` 会覆盖本屏基线，导致 writeViews/writeDock 误判
// 「无变化」而漏写，或拿别屏配置做差量补丁。
const baseViews = new Map<string, ViewDef[]>();
const baseActiveViews = new Map<string, string>();
const baseTrash = new Map<string, TrashWidget[]>();
const baseTemplates = new Map<string, LayoutTemplate[]>();
const baseDock = new Map<string, DockConfig>();
const baseShelves = new Map<string, ShelfConfig>();
let baseAppDock: AppDockConfig | null = null;
const baseConfigs = new Map<string, WidgetConfig>();
/** P1-5：按实体记录已采纳 revision，乱序的旧事件直接丢弃（不再回写基线）。 */
const lastLayoutEventRevision = new Map<string, number>();

/* ---- 本地在途状态 ---- */
const localInstances = new Map<string, WidgetInstance[]>();
const localGroups = new Map<string, WidgetGroup[]>();
const removedInstances = new Map<string, Set<string>>();
const removedGroups = new Map<string, Set<string>>();
const inflightInstances = new Set<string>();
const inflightGroups = new Set<string>();
const queuedInstances = new Map<string, WidgetInstance[]>();
const queuedGroups = new Map<string, WidgetGroup[]>();
let pendingViews = false;
let queuedViews: { views: ViewDef[]; activeView?: string } | null = null;
let pendingTrash = false;
let queuedTrash: TrashWidget[] | null = null;
let pendingTemplates = false;
let queuedTemplates: LayoutTemplate[] | null = null;
let pendingDock = false;
let queuedDock: DockConfig | null = null;
const pendingShelf = new Set<string>();
const queuedShelf = new Map<string, ShelfConfig | null>();
let pendingAppDock = false;
let queuedAppDock: AppDockConfig | null = null;
const pendingConfigs = new Set<string>();
const queuedConfigs = new Map<string, WidgetConfig>();

type LayoutCacheSnapshot = {
  views?: ViewDef[];
  activeView?: string;
  layouts: Record<string, WidgetInstance[]>;
  groups: Record<string, WidgetGroup[]>;
  trash?: TrashWidget[];
  templates?: LayoutTemplate[];
  dock?: DockConfig;
  shelves: Record<string, ShelfConfig>;
  appDock?: AppDockConfig;
  widgetConfigs: Record<string, WidgetConfig>;
};

const asArray = <T>(value: unknown): T[] | null => (Array.isArray(value) ? (value as T[]) : null);
const asRecord = <T>(value: unknown): Record<string, T> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, T>) : null;
const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** 从快照建立基线；同时把权威值写回 localStorage 启动缓存。 */
export function adoptLayoutSnapshot(screen: string, snap: LayoutSnapshot): LayoutCacheSnapshot {
  const views = asArray<ViewDef>(snap.views) ?? undefined;
  if (views) {
    baseViews.set(screen, views);
    cacheKey(viewsKeyFor(screen), views);
  }
  const activeView = typeof snap.activeView === "string" ? snap.activeView : undefined;
  if (activeView) {
    baseActiveViews.set(screen, activeView);
    cacheRaw(viewKeyFor(screen), activeView);
  }
  const layouts = asRecord<WidgetInstance[]>(snap.layouts) ?? {};
  for (const [view, list] of Object.entries(layouts)) {
    if (!Array.isArray(list)) continue;
    baseInstances.set(keyOf(screen, view), list);
    cacheKey(layoutKeyFor(screen, view), list);
  }
  const groups = asRecord<WidgetGroup[]>(snap.groups) ?? {};
  for (const [view, list] of Object.entries(groups)) {
    if (!Array.isArray(list)) continue;
    baseGroups.set(keyOf(screen, view), list);
    cacheKey(groupsKeyFor(screen, view), list);
  }
  const trash = asArray<TrashWidget>(snap.trash) ?? undefined;
  if (trash) {
    baseTrash.set(screen, trash);
    cacheKey(trashKeyFor(screen), trash);
  }
  const templates = asArray<LayoutTemplate>(snap.templates) ?? undefined;
  if (templates) {
    baseTemplates.set(screen, templates);
    cacheKey(templatesKeyFor(screen), templates);
  }
  const dock = asRecord<unknown>(snap.dock) ? (snap.dock as DockConfig) : undefined;
  if (dock) {
    baseDock.set(screen, dock);
    cacheKey(dockKeyFor(screen), dock);
  }
  const shelves = asRecord<ShelfConfig>(snap.shelves) ?? {};
  for (const [view, cfg] of Object.entries(shelves)) {
    if (!cfg || typeof cfg !== "object") continue;
    baseShelves.set(keyOf(screen, view), cfg);
    cacheKey(shelfKeyFor(screen, view), cfg);
  }
  const appDock = asRecord<unknown>(snap.appDock) ? (snap.appDock as AppDockConfig) : undefined;
  if (appDock) {
    baseAppDock = appDock;
    cacheKey(APPDOCK_STORAGE_KEY, appDock);
  }
  const configs = asRecord<WidgetConfig>(snap.widgetConfigs) ?? {};
  for (const [id, cfg] of Object.entries(configs)) {
    if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) continue;
    baseConfigs.set(id, cfg);
    cacheKey(widgetConfigKey(id), cfg);
  }
  return {
    views,
    activeView,
    layouts,
    groups,
    trash,
    templates,
    dock,
    shelves,
    appDock,
    widgetConfigs: configs
  };
}

function cacheKey(key: string, value: unknown): void {
  try {
    localStorageWriteWithBackup(key, JSON.stringify(value));
  } catch {
    // 启动缓存写失败只影响下次首帧；权威在 SQLite。
  }
}

/** 活动视图键存的是裸字符串（loadView 不做 JSON.parse）。 */
function cacheRaw(key: string, value: string): void {
  try {
    localStorageWriteWithBackup(key, value);
  } catch {
    // best-effort
  }
}

/* ------------------------------------------------------------------ */
/* 本地编辑入口                                                          */
/* ------------------------------------------------------------------ */

/** 每次本地布局数组变化时调用：累计「本地删除了哪些 id」，供下笔写用。 */
export function noteLocalInstances(screen: string, view: string, list: WidgetInstance[]): void {
  const key = keyOf(screen, view);
  const prev = localInstances.get(key) ?? baseInstances.get(key) ?? [];
  const ids = new Set(list.map((x) => x.id));
  const removed = removedInstances.get(key) ?? new Set<string>();
  for (const item of prev) if (!ids.has(item.id)) removed.add(item.id);
  removedInstances.set(key, removed);
  localInstances.set(key, list);
  if (inflightInstances.has(key)) queuedInstances.set(key, list);
}

export function noteLocalGroups(screen: string, view: string, list: WidgetGroup[]): void {
  const key = keyOf(screen, view);
  const prev = localGroups.get(key) ?? baseGroups.get(key) ?? [];
  const ids = new Set(list.map((x) => x.id));
  const removed = removedGroups.get(key) ?? new Set<string>();
  for (const item of prev) if (!ids.has(item.id)) removed.add(item.id);
  removedGroups.set(key, removed);
  localGroups.set(key, list);
  if (inflightGroups.has(key)) queuedGroups.set(key, list);
}

/* ------------------------------------------------------------------ */
/* 写命令                                                               */
/* ------------------------------------------------------------------ */

export function writeInstances(screen: string, view: string, list: WidgetInstance[]): void {
  noteLocalInstances(screen, view, list);
  if (!isTauri()) {
    baseInstances.set(keyOf(screen, view), list);
    removedInstances.delete(keyOf(screen, view));
    return;
  }
  const key = keyOf(screen, view);
  if (inflightInstances.has(key)) {
    queuedInstances.set(key, list);
    return;
  }
  const base = baseInstances.get(key) ?? [];
  const baseById = new Map(base.map((x) => [x.id, x]));
  const localIds = new Set(list.map((x) => x.id));
  const upserts = list.filter((item) => {
    const prev = baseById.get(item.id);
    return !prev || !sameJson(prev, item);
  });
  const removes = [...(removedInstances.get(key) ?? [])].filter((id) => !localIds.has(id));
  if (upserts.length === 0 && removes.length === 0) {
    baseInstances.set(key, list);
    removedInstances.delete(key);
    return;
  }
  inflightInstances.add(key);
  const sent = list;
  layoutApplyInstances(screen, view, upserts, removes)
    .then((result) => {
      const merged = asArray<WidgetInstance>(result?.instances);
      if (merged) {
        baseInstances.set(key, merged);
        const latest = localInstances.get(key);
        if (latest === sent) {
          // 无更新编辑：把后端合并结果（可能含对端新增/修改）落到内存。
          tryPersistRuntime()?.applyRemoteInstances(view, merged);
        }
      }
      removedInstances.delete(key);
    })
    .catch(reportPersistError("saveLayout"))
    .finally(() => {
      inflightInstances.delete(key);
      const queued = queuedInstances.get(key);
      if (queued && queued !== sent) {
        queuedInstances.delete(key);
        writeInstances(screen, view, queued);
      }
    });
}

/** 整表替换（导入专用）：旧条目未出现在 list 中即删除。 */
export function replaceInstances(screen: string, view: string, list: WidgetInstance[]): void {
  localInstances.set(keyOf(screen, view), list);
  removedInstances.delete(keyOf(screen, view));
  if (!isTauri()) {
    baseInstances.set(keyOf(screen, view), list);
    return;
  }
  layoutApplyInstances(screen, view, list, [], true)
    .then((result) => {
      const merged = asArray<WidgetInstance>(result?.instances);
      if (merged) baseInstances.set(keyOf(screen, view), merged);
    })
    .catch(reportPersistError("importLayout"));
}

export function replaceGroups(screen: string, view: string, list: WidgetGroup[]): void {
  localGroups.set(keyOf(screen, view), list);
  removedGroups.delete(keyOf(screen, view));
  if (!isTauri()) {
    baseGroups.set(keyOf(screen, view), list);
    return;
  }
  layoutApplyGroups(screen, view, list, [], true)
    .then((result) => {
      const merged = asArray<WidgetGroup>(result?.groups);
      if (merged) baseGroups.set(keyOf(screen, view), merged);
    })
    .catch(reportPersistError("importGroups"));
}

export function writeGroups(screen: string, view: string, list: WidgetGroup[]): void {
  noteLocalGroups(screen, view, list);
  if (!isTauri()) {
    baseGroups.set(keyOf(screen, view), list);
    removedGroups.delete(keyOf(screen, view));
    return;
  }
  const key = keyOf(screen, view);
  if (inflightGroups.has(key)) {
    queuedGroups.set(key, list);
    return;
  }
  const base = baseGroups.get(key) ?? [];
  const baseById = new Map(base.map((x) => [x.id, x]));
  const localIds = new Set(list.map((x) => x.id));
  const upserts = list.filter((item) => {
    const prev = baseById.get(item.id);
    return !prev || !sameJson(prev, item);
  });
  const removes = [...(removedGroups.get(key) ?? [])].filter((id) => !localIds.has(id));
  if (upserts.length === 0 && removes.length === 0) {
    baseGroups.set(key, list);
    removedGroups.delete(key);
    return;
  }
  inflightGroups.add(key);
  const sent = list;
  layoutApplyGroups(screen, view, upserts, removes)
    .then((result) => {
      const merged = asArray<WidgetGroup>(result?.groups);
      if (merged) {
        baseGroups.set(key, merged);
        if (localGroups.get(key) === sent) tryPersistRuntime()?.applyRemoteGroups(view, merged);
      }
      removedGroups.delete(key);
    })
    .catch(reportPersistError("saveGroups"))
    .finally(() => {
      inflightGroups.delete(key);
      const queued = queuedGroups.get(key);
      if (queued && queued !== sent) {
        queuedGroups.delete(key);
        writeGroups(screen, view, queued);
      }
    });
}

export function writeViews(screen: string, views: ViewDef[], activeView?: string): void {
  if (!isTauri()) {
    baseViews.set(screen, views);
    if (activeView) baseActiveViews.set(screen, activeView);
    return;
  }
  if (pendingViews) {
    queuedViews = { views, activeView };
    return;
  }
  const base = baseViews.get(screen);
  const unchanged =
    base !== undefined &&
    sameJson(base, views) &&
    (activeView === undefined || activeView === baseActiveViews.get(screen));
  if (unchanged) return;
  pendingViews = true;
  layoutSetViews(screen, views, activeView)
    .then(() => {
      baseViews.set(screen, views);
      if (activeView) baseActiveViews.set(screen, activeView);
    })
    .catch(reportPersistError("saveViews"))
    .finally(() => {
      pendingViews = false;
      const queued = queuedViews;
      queuedViews = null;
      if (queued && (!sameJson(queued.views, views) || queued.activeView !== activeView)) {
        writeViews(screen, queued.views, queued.activeView);
      }
    });
}

export function writeActiveView(screen: string, view: string): void {
  if (!isTauri()) {
    baseActiveViews.set(screen, view);
    return;
  }
  // 事件投影回写 activeView 时会经 setActiveView 再调一次；同屏同值即回声。
  if (baseActiveViews.get(screen) === view) return;
  baseActiveViews.set(screen, view);
  layoutSetActiveView(screen, view).catch(reportPersistError("saveActiveView"));
}

export function writeTrash(screen: string, trash: TrashWidget[]): void {
  if (!isTauri()) {
    baseTrash.set(screen, trash);
    return;
  }
  if (pendingTrash) {
    queuedTrash = trash;
    return;
  }
  const base = baseTrash.get(screen);
  if (base && sameJson(base, trash)) return;
  pendingTrash = true;
  layoutSetTrash(screen, trash)
    .then(() => {
      baseTrash.set(screen, trash);
    })
    .catch(reportPersistError("saveTrash"))
    .finally(() => {
      pendingTrash = false;
      const queued = queuedTrash;
      queuedTrash = null;
      if (queued && !sameJson(queued, trash)) writeTrash(screen, queued);
    });
}

export function writeTemplates(screen: string, templates: LayoutTemplate[]): void {
  if (!isTauri()) {
    baseTemplates.set(screen, templates);
    return;
  }
  if (pendingTemplates) {
    queuedTemplates = templates;
    return;
  }
  const base = baseTemplates.get(screen);
  if (base && sameJson(base, templates)) return;
  pendingTemplates = true;
  layoutSetTemplates(screen, templates)
    .then(() => {
      baseTemplates.set(screen, templates);
    })
    .catch(reportPersistError("saveTemplates"))
    .finally(() => {
      pendingTemplates = false;
      const queued = queuedTemplates;
      queuedTemplates = null;
      if (queued && !sameJson(queued, templates)) writeTemplates(screen, queued);
    });
}

export function writeDock(screen: string, dock: DockConfig): void {
  if (!isTauri()) {
    baseDock.set(screen, dock);
    return;
  }
  if (pendingDock) {
    queuedDock = dock;
    return;
  }
  const base = baseDock.get(screen);
  const patch: Record<string, unknown> = { ...dock };
  if (base) {
    // 只发变化字段：并发窗口改不同开关时不互相覆盖。
    for (const key of Object.keys(patch)) {
      if (sameJson((base as unknown as Record<string, unknown>)[key], patch[key])) delete patch[key];
    }
  }
  if (Object.keys(patch).length === 0) return;
  pendingDock = true;
  layoutSetDock(screen, patch)
    .then((result) => {
      const merged = asRecord<unknown>(result?.dock) ? (result?.dock as DockConfig) : null;
      if (merged) baseDock.set(screen, merged);
      else baseDock.set(screen, dock);
    })
    .catch(reportPersistError("saveDock"))
    .finally(() => {
      pendingDock = false;
      const queued = queuedDock;
      queuedDock = null;
      if (queued && !sameJson(queued, dock)) writeDock(screen, queued);
    });
}

export function writeShelf(screen: string, view: string, cfg: ShelfConfig | null): void {
  if (!isTauri()) {
    if (cfg) baseShelves.set(keyOf(screen, view), cfg);
    else baseShelves.delete(keyOf(screen, view));
    return;
  }
  const key = keyOf(screen, view);
  if (pendingShelf.has(key)) {
    queuedShelf.set(key, cfg);
    return;
  }
  const base = baseShelves.get(key);
  if (cfg === null ? !base : base && sameJson(base, cfg)) return;
  pendingShelf.add(key);
  layoutSetShelf(screen, view, cfg)
    .then(() => {
      if (cfg) baseShelves.set(key, cfg);
      else baseShelves.delete(key);
    })
    .catch(reportPersistError("saveShelf"))
    .finally(() => {
      pendingShelf.delete(key);
      const queued = queuedShelf.get(key);
      queuedShelf.delete(key);
      if (queued !== undefined && !sameJson(queued, cfg)) writeShelf(screen, view, queued);
    });
}

export function writeAppDock(cfg: AppDockConfig): void {
  if (!isTauri()) {
    baseAppDock = cfg;
    return;
  }
  if (pendingAppDock) {
    queuedAppDock = cfg;
    return;
  }
  if (baseAppDock && sameJson(baseAppDock, cfg)) return;
  pendingAppDock = true;
  layoutSetAppDock(cfg)
    .then(() => {
      baseAppDock = cfg;
    })
    .catch(reportPersistError("saveAppDock"))
    .finally(() => {
      pendingAppDock = false;
      const queued = queuedAppDock;
      queuedAppDock = null;
      if (queued && !sameJson(queued, cfg)) writeAppDock(queued);
    });
}

export function writeWidgetConfig(instanceId: string, config: WidgetConfig): void {
  if (!isTauri()) {
    baseConfigs.set(instanceId, config);
    return;
  }
  if (pendingConfigs.has(instanceId)) {
    queuedConfigs.set(instanceId, config);
    return;
  }
  if (baseConfigs.has(instanceId) && sameJson(baseConfigs.get(instanceId), config)) return;
  pendingConfigs.add(instanceId);
  layoutSetWidgetConfig(instanceId, config)
    .then(() => {
      baseConfigs.set(instanceId, config);
    })
    .catch(reportPersistError("saveWidgetConfig"))
    .finally(() => {
      pendingConfigs.delete(instanceId);
      const queued = queuedConfigs.get(instanceId);
      queuedConfigs.delete(instanceId);
      if (queued && !sameJson(queued, config)) writeWidgetConfig(instanceId, queued);
    });
}

/** 空权威 + 有启动缓存：把本地整套布局写进后端（只写非空/非默认项）。 */
export function migrateLocalLayout(
  screen: string,
  data: {
    views: ViewDef[];
    activeView: string;
    layouts: Record<string, WidgetInstance[]>;
    groups: Record<string, WidgetGroup[]>;
    trash: TrashWidget[];
    templates: LayoutTemplate[];
    dock: DockConfig;
    shelves: Record<string, ShelfConfig>;
    appDock?: AppDockConfig;
    widgetConfigs?: Record<string, WidgetConfig>;
  }
): void {
  if (!isTauri()) return;
  // 服务端现在拒绝「activeView 不在 views 中」：迁移前按本地缓存修正，
  // 避免一份陈旧 active 让整屏迁移写入失败。
  const activeView = data.views.some((v) => v.id === data.activeView) ? data.activeView : data.views[0]?.id;
  writeViews(screen, data.views, activeView);
  for (const view of Object.keys(data.layouts)) {
    const list = data.layouts[view];
    if (list.length > 0) writeInstances(screen, view, list);
  }
  for (const view of Object.keys(data.groups)) {
    const list = data.groups[view];
    if (list.length > 0) writeGroups(screen, view, list);
  }
  writeTrash(screen, data.trash);
  writeTemplates(screen, data.templates);
  writeDock(screen, data.dock);
  for (const view of Object.keys(data.shelves)) writeShelf(screen, view, data.shelves[view]);
  if (data.appDock) writeAppDock(data.appDock);
  for (const id of Object.keys(data.widgetConfigs ?? {})) {
    writeWidgetConfig(id, data.widgetConfigs![id]);
  }
}

/* ------------------------------------------------------------------ */
/* 事件投影                                                             */
/* ------------------------------------------------------------------ */

/** 应用 `state:layout`：更新基线 + 本地缓存，并在无在途编辑时投影到内存。 */
function handleLayoutEvent(event: LayoutEvent): void {
  const rt = tryPersistRuntime();
  const screen = typeof event.screen === "string" ? event.screen : null;
  const eventRevision = Number(event.revision);
  if (Number.isFinite(eventRevision) && eventRevision > 0) {
    const revKey = [event.kind, screen ?? "", event.view ?? "", event.instanceId ?? ""].join("\u0000");
    const prev = lastLayoutEventRevision.get(revKey) ?? 0;
    if (eventRevision <= prev) return;
    lastLayoutEventRevision.set(revKey, eventRevision);
  }
  const onCurrentScreen = screen === null || screen === currentScreenId();
  switch (event.kind) {
    case "instances": {
      if (!screen || !event.view) return;
      const list = asArray<WidgetInstance>(event.instances);
      if (!list) return;
      const key = keyOf(screen, event.view);
      baseInstances.set(key, list);
      cacheKey(layoutKeyFor(screen, event.view), list);
      if (onCurrentScreen && !inflightInstances.has(key) && !queuedInstances.has(key)) {
        rt?.applyRemoteInstances(event.view, list);
      }
      return;
    }
    case "groups": {
      if (!screen || !event.view) return;
      const list = asArray<WidgetGroup>(event.groups);
      if (!list) return;
      const key = keyOf(screen, event.view);
      baseGroups.set(key, list);
      cacheKey(groupsKeyFor(screen, event.view), list);
      if (onCurrentScreen && !inflightGroups.has(key) && !queuedGroups.has(key)) {
        rt?.applyRemoteGroups(event.view, list);
      }
      return;
    }
    case "views": {
      if (!screen) return;
      const views = asArray<ViewDef>(event.views);
      if (!views) return;
      // 空数组是合法状态（用户删光了视图）：不能当作坏载荷丢弃，否则
      // 其他窗口会永远保留已删除的视图。
      baseViews.set(screen, views);
      cacheKey(viewsKeyFor(screen), views);
      if (typeof event.activeView === "string") {
        baseActiveViews.set(screen, event.activeView);
        cacheRaw(viewKeyFor(screen), event.activeView);
      }
      if (onCurrentScreen && !pendingViews) rt?.applyRemoteViews(views, event.activeView);
      return;
    }
    case "active-view": {
      if (!screen || typeof event.activeView !== "string") return;
      baseActiveViews.set(screen, event.activeView);
      cacheRaw(viewKeyFor(screen), event.activeView);
      if (onCurrentScreen) rt?.applyRemoteActiveView(event.activeView);
      return;
    }
    case "trash": {
      if (!screen) return;
      const trash = asArray<TrashWidget>(event.trash);
      if (!trash) return;
      baseTrash.set(screen, trash);
      cacheKey(trashKeyFor(screen), trash);
      if (onCurrentScreen && !pendingTrash) rt?.applyRemoteTrash(trash);
      return;
    }
    case "templates": {
      if (!screen) return;
      const templates = asArray<LayoutTemplate>(event.templates);
      if (!templates) return;
      baseTemplates.set(screen, templates);
      cacheKey(templatesKeyFor(screen), templates);
      if (onCurrentScreen && !pendingTemplates) rt?.applyRemoteTemplates(templates);
      return;
    }
    case "dock": {
      if (!screen) return;
      const dock = asRecord<unknown>(event.dock) ? (event.dock as DockConfig) : null;
      if (!dock) return;
      baseDock.set(screen, dock);
      cacheKey(dockKeyFor(screen), dock);
      if (onCurrentScreen && !pendingDock) rt?.applyRemoteDock(dock);
      return;
    }
    case "shelf": {
      if (!screen || !event.view) return;
      const key = keyOf(screen, event.view);
      // P1-6：null 是「删除」而不是坏载荷。丢弃它会让其他窗口保留旧侧栏，
      // 后续任意保存都会把删除复活。
      if (event.shelf === null) {
        baseShelves.delete(key);
        try {
          const storageKey = shelfKeyFor(screen, event.view);
          localStorage.removeItem(storageKey);
          localStorage.removeItem(`${storageKey}.bak`);
        } catch {
          // 缓存清理 best-effort；权威已删除。
        }
        if (onCurrentScreen && !pendingShelf.has(key)) rt?.applyRemoteShelf(event.view, null);
        return;
      }
      const cfg = asRecord<unknown>(event.shelf) ? (event.shelf as ShelfConfig) : null;
      if (!cfg) return;
      baseShelves.set(key, cfg);
      cacheKey(shelfKeyFor(screen, event.view), cfg);
      if (onCurrentScreen && !pendingShelf.has(key)) {
        rt?.applyRemoteShelf(event.view, cfg);
      }
      return;
    }
    case "appdock": {
      const cfg = asRecord<unknown>(event.appdock) ? (event.appdock as AppDockConfig) : null;
      if (!cfg) return;
      baseAppDock = cfg;
      cacheKey(APPDOCK_STORAGE_KEY, cfg);
      if (!pendingAppDock) rt?.applyRemoteAppDock(cfg);
      return;
    }
    case "widget-config": {
      if (!event.instanceId) return;
      const cfg = asRecord<unknown>(event.config) ? (event.config as WidgetConfig) : null;
      if (!cfg) return;
      baseConfigs.set(event.instanceId, cfg);
      cacheKey(widgetConfigKey(event.instanceId), cfg);
      try {
        window.dispatchEvent(new CustomEvent(CHANGE_EVENT, { detail: event.instanceId }));
      } catch {
        // ignore
      }
      return;
    }
  }
}

let unsubLayoutProjection: (() => void) | null = null;

/**
 * 启动 `state:layout` 的本窗投影（幂等）。必须在水合取快照**之前**调用：
 * 空库首启的播种/迁移可能由另一个窗口在 App effect 注册监听之前写入，
 * 只靠 `useCrossWindowSync` 的 effect 订阅会漏掉这批事件（订阅晚于子组件
 * 的 hydrate effect）。监听就绪后 `layoutSnapshotStable` 再按 revision 追平。
 */
export function startLayoutEventProjection(): void {
  if (unsubLayoutProjection || !isTauri()) return;
  unsubLayoutProjection = subscribeLayout(handleLayoutEvent);
}
