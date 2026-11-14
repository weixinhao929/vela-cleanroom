/**
 * 侧栏迷你卡的分派口：**每个可进侧栏的类型**都在 `SHELF_MINI_VIEWS` 里有一张卡。
 *
 * 为什么不在抽屉里直接渲染完整组件：完整组件按 300px 宽设计，抽屉只有 140–190px
 * 一格，塞进去会重排成一堆挤在一起的文字（用户反馈的「比例不对 / 没用的文字」）。
 * 迷你卡是一格一件事，点开才进详情看完整组件（详情页仍然复用同一套组件）。
 */
import type { ComponentType } from "react";
import { getWidgetMeta } from "../../registry";
import { SHELF_MINI_VIEWS, ShelfMiniFallback } from "./shelf-mini-views";

export function ShelfMini({ type, instanceId }: { type: string; instanceId: string }) {
  const View = SHELF_MINI_VIEWS[type] as ComponentType<{ instanceId: string }> | undefined;
  if (View) return <View instanceId={instanceId} />;
  const meta = getWidgetMeta(type);
  if (!meta) return null;
  return <ShelfMiniFallback meta={meta} instanceId={instanceId} />;
}
