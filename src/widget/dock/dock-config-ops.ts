/**
 * 灵动岛配置的共享写语义（§2.2）：设置页（DockPage）与就地面板
 * （DockConfigPanel）此前各写一份 setMouse / setTakeover / setSnap（连注释也
 * 复制），一处修另一处漏就会「面板改得、设置页改不得」。
 *
 * 这些 helper 仍走 store 的 `setDock` / `setDockPlacement`，但补丁一律从
 * `getState()` 取**当前**兄弟字段——渲染闭包在滑条连续回调 / 跨窗投影后会
 * 陈旧，把旧子对象整包展开会把对端刚写的字段回滚（P1-1 事故点）。
 */
import { useWidgetStore } from "../widget-store";
import type { DockConfig } from "../store/types";

type DockSnap = DockConfig["snap"];

export function patchDockMouse(patch: Partial<DockConfig["mouse"]>): void {
  const st = useWidgetStore.getState();
  st.setDock({ mouse: { ...st.dock.mouse, ...patch } });
}

export function patchDockTakeover(patch: Partial<DockConfig["takeover"]>): void {
  const st = useWidgetStore.getState();
  st.setDock({ takeover: { ...st.dock.takeover, ...patch } });
}

/** 吸附位置：非 free 档同时把 offset 推到该档的标准偏移（与两页原语义一致）。 */
export function setDockSnap(snap: DockSnap, offsets: Record<Exclude<DockSnap, "free">, number>): void {
  const st = useWidgetStore.getState();
  if (snap === "free") st.setDockPlacement({ snap });
  else st.setDockPlacement({ snap, offset: offsets[snap] });
}
