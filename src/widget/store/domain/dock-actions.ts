/**
 * 灵动岛（dock）域 action（R1 第 3 步：从 widget-store.ts 抽出）。
 *
 * 全部写路径都遵循「先洗白再入盘」：setDock 与 parseDockConfig 同口径钳制，
 * tiles 走 sanitizeDockTiles，删除无实例磁贴时只排延迟清理（撤销窗口）。
 */

import type { ActionContext, WidgetState } from "../state";

import { DOCK_DEFAULTS, DOCK_FONT_SCALE_MAX, DOCK_FONT_SCALE_MIN, DOCK_TOP_INSET_MAX } from "../../dock/dock-logic";
import {
  RETIRED_TYPES,
  clampFloat,
  clampInt,
  clampOffset,
  findDockTileConflict,
  isDockEdge,
  isDockSnap,
  isDockTileObject,
  parseDockAutoHide,
  parseDockMouse,
  parseDockTakeover,
  pickEnum,
  sanitizeDockTiles
} from "../codec";
import { saveDock, scheduleDockTileDataRemoval } from "../persist/dock";
import type { DockConfig } from "../types";

export function createDockActions({
  set,
  get
}: ActionContext): Pick<
  WidgetState,
  | "setDock"
  | "addDockTile"
  | "removeDockTile"
  | "moveDockTile"
  | "setDockPlacement"
  | "setDockTileConfig"
  | "setDockDrag"
  | "clearDockDrag"
> {
  return {
    setDock: (patch) => {
      const cur = get().dock;
      const next: DockConfig = { ...cur, ...patch, version: 2 };
      /* P2：mouse/takeover/panel 三个子对象做**叶子合并**而非整包替换——
         两窗口并发编辑不同子字段（如设置窗改接管开关 vs 桌面层改鼠标动作）
         时，调用方渲染闭包里的旧子对象不再把对端刚改的字段回滚
         （后端 dock 顶层字段合并的主要伤害面）。tiles/scalar 维持原语义。 */
      if (patch.mouse) next.mouse = { ...cur.mouse, ...patch.mouse };
      if (patch.takeover) next.takeover = { ...cur.takeover, ...patch.takeover };
      if (patch.panel) next.panel = { ...cur.panel, ...patch.panel };
      if (patch.tiles) next.tiles = sanitizeDockTiles(patch.tiles);
      /* P3：setDock 是最后一个未过校验的入盘口（offset:7 / density:99 /
         durationMs:999 一类非法值此前可直接入盘）——与解析侧同口径洗白，
         两条路径永不漂移（复用 parse 系列的钳制 / 枚举守卫）。 */
      next.enabled = typeof next.enabled === "boolean" ? next.enabled : DOCK_DEFAULTS.enabled;
      next.edge = isDockEdge(next.edge) ? next.edge : DOCK_DEFAULTS.edge;
      next.offset = clampOffset(next.offset, DOCK_DEFAULTS.offset);
      next.snap = isDockSnap(next.snap) ? next.snap : DOCK_DEFAULTS.snap;
      next.style = pickEnum(next.style, ["pill", "bangs"] as const, DOCK_DEFAULTS.style);
      next.mouse = parseDockMouse(next.mouse);
      next.takeover = parseDockTakeover(next.takeover);
      next.autoHide = parseDockAutoHide(next.autoHide);
      next.panel = { mode: pickEnum(next.panel.mode, ["carousel", "grid"] as const, DOCK_DEFAULTS.panel.mode) };
      next.density =
        next.density === 36 || next.density === 48 ? next.density : next.density === 42 ? 42 : DOCK_DEFAULTS.density;
      next.topInset = clampInt(next.topInset, 0, DOCK_TOP_INSET_MAX, DOCK_DEFAULTS.topInset);
      /* ISLAND-FONT：小数倍率不能用 clampInt（.round() 会把 0.85 吸回 1）。
         与 parseDockConfig 同口径（clampFloat + 同一对区间常量），入盘即洗白。 */
      next.fontScale = clampFloat(next.fontScale, DOCK_FONT_SCALE_MIN, DOCK_FONT_SCALE_MAX, DOCK_DEFAULTS.fontScale);
      next.iconOnly = typeof next.iconOnly === "boolean" ? next.iconOnly : DOCK_DEFAULTS.iconOnly;
      next.viewArrows = typeof next.viewArrows === "boolean" ? next.viewArrows : DOCK_DEFAULTS.viewArrows;
      set({ dock: next });
      saveDock(next);
    },

    addDockTile: (tile, index) => {
      if (!isDockTileObject(tile)) return;
      /* P2：retired 类型在此挡下——isDockTileObject 不查 RETIRED_TYPES，
         sanitizeDockTiles 会把它滤掉，`[copy]` 解构空数组得 undefined 直插
         tiles（内存渲染崩溃的潜伏路径；守卫口径与 sanitize 对齐）。 */
      if (RETIRED_TYPES.has(tile.type)) return;
      const cur = get().dock.tiles;
      if (cur.some((t) => t.id === tile.id)) return;
      // 入岛去重（findDockTileConflict）：同实例 / 同类型无实例磁贴已在岛上则忽略。
      if (findDockTileConflict(cur, tile)) return;
      const at = index === undefined ? cur.length : Math.min(cur.length, Math.max(0, Math.floor(index)));
      const [copy] = sanitizeDockTiles([tile]);
      if (!copy) return;
      const next: DockConfig = { ...get().dock, tiles: [...cur.slice(0, at), copy, ...cur.slice(at)] };
      set({ dock: next });
      saveDock(next);
    },

    removeDockTile: (id) => {
      const cur = get().dock.tiles;
      const gone = cur.find((t) => t.id === id);
      if (!gone) return;
      const next: DockConfig = { ...get().dock, tiles: cur.filter((t) => t.id !== id) };
      set({ dock: next });
      saveDock(next);
      /* P0-3：无实例磁贴的合成配置键（focus-desk.widget-config.dock-tile-<id>.v1
         及其数据桶）改为**延迟清理**——「已从灵动岛移除 · 撤销」的 undo 只回插
         tile，组件此前写进合成键的用户数据（课程表 data/profiles、便签、图库
         ——磁盘副本被 evict 后不可恢复）会随同步清理永久丢失。有撤销 toast 的
         调用方（DockTiles.removeWithUndo / DockTile 右键）挂 onDismiss 提前
         finalize、undo run 先 cancel；其余调用方走兜底延迟。绑定实例的数据
         属于实例自身生命周期，不在此清。 */
      if (!gone.instanceId) scheduleDockTileDataRemoval(gone);
    },

    moveDockTile: (id, toIndex) => {
      const cur = get().dock.tiles;
      const from = cur.findIndex((t) => t.id === id);
      if (from < 0) return;
      const rest = cur.filter((t) => t.id !== id);
      const at = Math.min(rest.length, Math.max(0, Math.floor(toIndex)));
      if (at === from) return;
      const next: DockConfig = { ...get().dock, tiles: [...rest.slice(0, at), cur[from], ...rest.slice(at)] };
      set({ dock: next });
      saveDock(next);
    },

    setDockPlacement: ({ edge, offset, snap }) => {
      const cur = get().dock;
      const next: DockConfig = {
        ...cur,
        edge: isDockEdge(edge) ? edge : cur.edge,
        offset: clampOffset(offset, cur.offset),
        snap: isDockSnap(snap) ? snap : cur.snap
      };
      if (next.edge === cur.edge && next.offset === cur.offset && next.snap === cur.snap) return;
      set({ dock: next });
      saveDock(next);
    },

    setDockTileConfig: (id, patch) => {
      const cur = get().dock.tiles;
      if (!cur.some((t) => t.id === id)) return;
      const next: DockConfig = {
        ...get().dock,
        tiles: cur.map((t) => (t.id === id ? { ...t, config: { ...(t.config ?? {}), ...patch } } : t))
      };
      set({ dock: next });
      saveDock(next);
    },

    setDockDrag: (drag) => set({ dockDrag: drag }),

    clearDockDrag: () => {
      if (get().dockDrag !== null) set({ dockDrag: null });
    }
  };
}
