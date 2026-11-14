/**
 * 屏幕分区状态（R1 拆分第 2 步，零行为变化）。
 *
 * `currentScreen` 是 widget-store 的分区模块态：桌面小组件窗终身绑定 URL hash
 * 里的屏号，只有设置窗会改写（switchScreen → setCurrentScreen）。所有持久化
 * 键在**调用时**从这里取屏号派生（见文件下半的「分区绑定键」），分区
 * retarget 才能即刻生效——这个不变量别破坏。
 */
import { SETTINGS_SCREEN_KEY, groupsKeyFor, layoutKeyFor, shelfKeyFor, trashKeyFor, viewKeyFor } from "./keys";

export function getScreenId(): string {
  if (typeof window === "undefined") return "0";
  const m = /#screen=(\d+)/.exec(window.location.hash);
  return m ? m[1] : "0";
}

let currentScreen = getScreenId();

/** Current widget partition id. */
export function currentScreenId(): string {
  return currentScreen;
}

/** 设置窗切换分区时改写（switchScreen 专用；调用前先冲刷广播）。 */
export function setCurrentScreen(screen: string): void {
  currentScreen = screen;
}

/** 恢复设置窗口上次管理的屏幕分区（不存在/不合法时保持默认 "0"）。 */
export function readPersistedSettingsScreen(): string {
  try {
    const v = localStorage.getItem(SETTINGS_SCREEN_KEY);
    return v && /^\d+$/.test(v) ? v : "0";
  } catch {
    return "0";
  }
}

/* ---- 分区绑定键（R1 第 3 步：从 widget-store.ts 迁来） ----
   keys.ts 的 *For 变体一律显式收 screen；这里在**调用时**取 currentScreenId()
   再派生，retarget（设置窗切屏）因此立刻对全部键生效。导入/导出走 *For 变体
   直取任意分区，绕过这一层。

   R2-3（2026-11-07 导出面审计）：这里曾有 7 个零调用的便利包装（viewsKey /
   dockKey / dbDockKey / dbViewsKey / dbTrashKey / dbGroupsKey / dbLayoutKey），
   调用方一律直接用 `*KeyFor(currentScreenId())`。留着它们让「键怎么派生」看起来
   有两套写法，已删除。

   多屏隔离的来历（原 dbViewsKey 上方注释，别丢）：SQLite mirror 键必须按屏
   分区——每块显示器的小组件窗只拥有自己那份持久副本。早期版本用全局键
   `widget:layout:<view>`，多屏下 A 屏水合会采纳 B 屏的布局、并在下一次保存时
   覆盖回去。读路径保留旧键兜底，已有安装的布局不丢。 */

export function viewKey(): string {
  return viewKeyFor(currentScreenId());
}

export function trashKey(): string {
  return trashKeyFor(currentScreenId());
}

/** Each view gets an independent layout key derived from its id (scoped by screen). */
export function layoutKey(view: string): string {
  return layoutKeyFor(currentScreenId(), view);
}

/**/
export function groupsKey(view: string): string {
  return groupsKeyFor(currentScreenId(), view);
}

/** 组件侧栏配置键（含成员表）：与布局键同构，按 (屏, 视图) 分区。 */
export function shelfKey(view: string): string {
  return shelfKeyFor(currentScreenId(), view);
}
