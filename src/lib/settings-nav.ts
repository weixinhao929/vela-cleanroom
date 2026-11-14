/**
 * 设置页直达导航（2026-10-19，从 `DockTile.tsx` 抽出）。
 *
 * 场景：托盘「独立置顶设置…」、磁贴「更多设置」等入口需要打开设置窗口并
 * **直达某一页**，而不是让用户落在上次停留的页面上自己找。
 *
 * 双通道保证「窗口刚重建时也能落在目标页」：
 *  ① localStorage `focus-desk.pending-nav`：设置窗启动时读取（冷启动兜底）；
 *  ② Tauri 事件 `app:navigate-settings`：窗口已存在时实时切换。
 * 载荷带 screenId，让对端先切到对应显示器的管理分区。
 */
import { PENDING_NAV_KEY } from "./storage-keys";
import { isTauri, openSettingsWindow } from "./tauri";
import { currentScreenId } from "../widget/widget-store";
import { useSettingsStore } from "../store/settings-store";

/**
 * 打开设置窗口并直达指定页面。
 *
 * @param page - 设置页 id（如 `"widgets"`、`"dock-tile-<tileId>"`）。
 * @returns 无（副作用型；浏览器模式下只置 `settingsOpen`）。
 */
export function openSettingsPageTo(page: string): void {
  const screenId = currentScreenId();
  useSettingsStore.getState().setSettingsPage(page);
  try {
    localStorage.setItem(PENDING_NAV_KEY, JSON.stringify({ page, screenId }));
  } catch {
    // best-effort：隐私模式 / 配额满时仅失去冷启动兜底，事件通道仍可用。
  }
  if (isTauri()) {
    void openSettingsWindow();
    void import("@tauri-apps/api/event").then(({ emit }) => emit("app:navigate-settings", { page, screenId }));
  } else {
    useSettingsStore.getState().setSettingsOpen(true);
  }
}
