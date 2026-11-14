/**
 * 设置页滑条的单一实现（ADR-0015 / §1.1）：拖动期只写本组件草稿（+ 可选 CSS
 * 预览），pointerup / 键盘步进结束才把最终值交给 store → 叶补丁落库一次。
 *
 * 此前有四个副本：`features/settings/shared.tsx`（commitOnUnmount=true）、
 * `WidgetConfigPopoverInner`（false）、`DockTileConfigPopover`（false）、
 * `dock-tile-config-page`（false）。提交时机是**真实差异**，因此做成显式
 * prop：默认 `false`（quick/磁贴弹层），设置页调用方传 `true`（弹层关闭时
 * 提交草稿）。不要把默认值改成 true——所有快捷滑条卸载都会多写一次。
 */
import { M3Slider } from "./M3Slider";
import { useSliderDraft } from "../../lib/use-slider-draft";

export type DraftSliderProps = {
  value: number;
  min: number;
  max: number;
  step?: number;
  suffix?: string;
  label?: string;
  defaultValue?: number;
  disabled?: boolean;
  /** M3Slider 形态（mini = 灵动岛紧凑档）。 */
  variant?: "default" | "mini";
  /** 结束会话时提交一次（pointerup / 键盘步进结束 / 卸载兜底）。 */
  onCommit: (v: number) => void;
  /** 拖动期零写入预览（外观类滑条直接改 CSS 变量）。 */
  onPreview?: (v: number) => void;
  /** 卸载时是否提交未结束的草稿；默认 false。 */
  commitOnUnmount?: boolean;
};

export function DraftSlider({ commitOnUnmount = false, onCommit, onPreview, ...rest }: DraftSliderProps) {
  const draft = useSliderDraft(onCommit, { commitOnUnmount });
  return (
    <M3Slider
      {...rest}
      value={draft.draft ?? rest.value}
      onChange={(v) => {
        draft.slide(v);
        onPreview?.(v);
      }}
      onCommitEnd={draft.commitEnd}
    />
  );
}
