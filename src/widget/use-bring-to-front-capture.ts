/**
 * 捕获级「点到即置顶」（WidgetCanvas / TopWidgetCanvas 共用）。
 *
 * 在 window 的捕获相位监听 pointerdown / mousedown：卡片内部内容
 * stopPropagation 也拦不住；id 从 `.widget-card` 的 `data-widget-id` 读取
 * （单一真源）。两种事件都挂，兼容只投递其中一种的平台。
 *
 * 编辑模式下不提升 z（编辑操作的命中语义由各画布自己的手势接管）。
 */
import { useEffect } from "react";
import { useWidgetStore } from "./widget-store";

export function useBringToFrontCapture() {
  useEffect(() => {
    const bringFront = (e: Event) => {
      if (useWidgetStore.getState().editMode) return;
      const card = (e.target as HTMLElement | null)?.closest?.(".widget-card") as HTMLElement | null;
      const id = card?.dataset.widgetId;
      if (id) useWidgetStore.getState().bringToFront(id);
    };
    window.addEventListener("pointerdown", bringFront, true);
    window.addEventListener("mousedown", bringFront, true);
    return () => {
      window.removeEventListener("pointerdown", bringFront, true);
      window.removeEventListener("mousedown", bringFront, true);
    };
  }, []);
}
