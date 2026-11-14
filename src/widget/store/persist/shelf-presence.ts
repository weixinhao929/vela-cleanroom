/**
 * 环绕球的「分层存在性」快照：Rust 窗口对账与前端内容边沿共用。
 *
 * 环绕配置按 (屏, 视图) 分区，而窗口是按屏 × 层建的：任一视图启用环绕球，
 * 该屏就需要一个窗口承载它；`float` 决定这颗球落在桌面层还是置顶层。所以
 * 这里扫描该屏**所有视图**的 shelf 键，汇总成 `{ bottom, top }`（脏键/坏
 * JSON 静默跳过，扫描失败按“两层都有”保守处理——多养一个空窗无害，
 * 误销毁用户正在用的窗口才是事故）。
 *
 * 不 import widget-store / layout：persist 层的两个方向（布局边沿门控、
 * shelf 落盘镜像）都要读它，保持零依赖避免回连环。
 */
import { shelfKeyPrefixFor } from "./keys";
import { currentScreenId } from "./screen";

type ShelfLayerPresence = { bottom: boolean; top: boolean };

export function shelfLayerPresence(screen = currentScreenId()): ShelfLayerPresence {
  const presence: ShelfLayerPresence = { bottom: false, top: false };
  const prefix = shelfKeyPrefixFor(screen);
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(prefix) || key.endsWith(".bak")) continue;
      const raw = localStorage.getItem(key);
      if (!raw) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const cfg = parsed as Record<string, unknown>;
      if (cfg.enabled !== true) continue;
      if (cfg.float === true) presence.top = true;
      else presence.bottom = true;
    }
  } catch {
    return { bottom: true, top: true };
  }
  return presence;
}
