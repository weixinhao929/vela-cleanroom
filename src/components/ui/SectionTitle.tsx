/**
 * 设置页分区标题（§2.6）：`tm-section-title` 的统一出口。
 *
 * 此前 19 个文件手写 62 次 `<div className="tm-section-title">`，三种写法混用：
 * 纯文本 `{tr("…")}`、动画文本 `<FxText text={tr("…")} />`、带
 * `data-setting-id`（供设置项深链定位）。本组件把这三种统一收口，DOM 结构与
 * 旧写法逐字节一致（类名 / data-setting-id / style），因此不改变任何版面。
 */
import type { CSSProperties, ReactNode } from "react";
import { FxText } from "../../lib/fx";

export function SectionTitle({
  /** 标题文案（已翻译）。传 `fx` 时走动画文本。 */
  text,
  /** 设置项深链 id（`data-setting-id`）。 */
  id,
  /** 用 FxText 渲染（标题进场动效）。 */
  fx,
  /** 外边距等局部微调（沿用调用点原有的内联样式）。 */
  style,
  /** 复合内容（「已添加」· N 这类标题），优先于 text。 */
  children
}: {
  text?: string;
  id?: string;
  fx?: boolean;
  style?: CSSProperties;
  children?: ReactNode;
}) {
  return (
    <div className="tm-section-title" data-setting-id={id} style={style}>
      {children ?? (fx ? <FxText text={text ?? ""} /> : text)}
    </div>
  );
}
