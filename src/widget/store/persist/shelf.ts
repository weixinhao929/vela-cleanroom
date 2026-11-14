/**
 * 组件侧栏持久化（localStorage 权威，含 .bak 备份轮换）。
 *
 * 除配置本身外，每次落盘还顺手更新 SQLite 的**分层存在性镜像**
 * （`widget:shelf:<slot>` = `{bottom, top}`）：Rust 窗口对账据此决定“只有一颗
 * 悬浮球的屏”要不要建桌面层 / 置顶层窗口。镜像内容只随「任一视图是否启用 /
 * 是否置顶」翻转，未翻转时跳过写库与对账。备份/恢复仍能带走配置——`exportLayout`
 * 的快照与桌面副本都在 localStorage 这一层。
 *
 * 所有读写都**显式收 view**：调用方从 store 的 activeView 取，键在调用时拼
 * （与 persist/keys.ts 顶部的不变量一致）。
 */
import { parseShelfConfig, type ShelfConfig } from "../../shelf/shelf-config";
import { SHELF_GLOBAL_VIEW, shelfGlobalKeyFor, shelfKeyFor } from "./keys";
import { loadInstances, scheduleWidgetWindowReconcileOnContentEdge } from "./layout";
import { writeShelf } from "./backend";
import { localStorageWriteWithBackup, notifySaveFailure } from "./ls";
import { isPersistSuspended } from "../../../lib/persist-gate";
import { persistRuntime } from "./runtime";
import { currentScreenId } from "./screen";
import type { ViewDef, WidgetInstance } from "../types";

/** 主键缺失 / 损坏时退回 .bak（与布局读取同口径；合法的空对象不算损坏）。 */
function readShelfKey(key: string): string | null {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(key);
  } catch {
    return null;
  }
  if (raw === null) {
    try {
      raw = localStorage.getItem(`${key}.bak`);
    } catch {
      // ignore
    }
  }
  return raw;
}

/** 该屏是否有生效的全局环绕配置（`scope = "global"` 的保留键）。 */
export function hasGlobalShelf(screen = currentScreenId()): boolean {
  const raw = readShelfKey(shelfGlobalKeyFor(screen));
  if (!raw) return false;
  return parseShelfConfig(raw).scope === "global";
}

/**
 * 读侧栏配置：全局作用域优先（整屏一份），否则读该视图自己的键。
 * 缺键 / 损坏 / 主键坏且备份也坏 → 默认配置。
 */
export function loadShelf(view: string): ShelfConfig {
  const screen = currentScreenId();
  const globalRaw = readShelfKey(shelfGlobalKeyFor(screen));
  if (globalRaw) {
    const global = parseShelfConfig(globalRaw);
    if (global.scope === "global") return global;
  }
  return parseShelfConfig(readShelfKey(shelfKeyFor(screen, view)));
}

/** 该视图是否曾持久化过侧栏（区分「从未设置」与「用户关掉了」）。全局生效时恒真。 */
export function hasPersistedShelf(view: string): boolean {
  if (hasGlobalShelf()) return true;
  try {
    return localStorage.getItem(shelfKeyFor(currentScreenId(), view)) !== null;
  } catch {
    return false;
  }
}

/** 落盘（localStorage 权威 + 写前备份轮换）。恢复备份进行中一律停写。 */
export function saveShelf(view: string, cfg: ShelfConfig): void {
  if (isPersistSuspended()) return;
  const screen = currentScreenId();
  const key = cfg.scope === "global" ? shelfGlobalKeyFor(screen) : shelfKeyFor(screen, view);
  try {
    localStorageWriteWithBackup(key, JSON.stringify(cfg));
  } catch {
    notifySaveFailure();
  }
  writeShelf(screen, cfg.scope === "global" ? SHELF_GLOBAL_VIEW : view, cfg);
  scheduleWidgetWindowReconcileOnContentEdge(persistRuntime().getDock());
}

/** 切回「跟随视图」时移除全局键（含 .bak），让各视图重新读自己的配置。 */
export function removeGlobalShelf(): void {
  const key = shelfGlobalKeyFor(currentScreenId());
  try {
    localStorage.removeItem(key);
    localStorage.removeItem(`${key}.bak`);
  } catch {
    // best-effort
  }
  writeShelf(currentScreenId(), SHELF_GLOBAL_VIEW, null);
  scheduleWidgetWindowReconcileOnContentEdge(persistRuntime().getDock());
}

/**
 * 作用域内的存活实例：跟随视图只取当前视图；全局要跨视图取（成员自带 view）。
 * 当前视图用内存态（含未落盘的编辑），其它视图读 localStorage 权威快照。
 */
export function shelfScopeInstances(
  shelf: Pick<ShelfConfig, "scope">,
  views: readonly ViewDef[],
  activeView: string,
  activeInstances: readonly WidgetInstance[]
): WidgetInstance[] {
  if (shelf.scope !== "global") return [...activeInstances];
  const out = [...activeInstances];
  for (const v of views) {
    if (v.id === activeView) continue;
    out.push(...loadInstances(v.id));
  }
  return out;
}
