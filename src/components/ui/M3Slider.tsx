/**/
import WakeSlider from "../WakeSlider";
import { useT } from "../../i18n-lite";

export function M3Slider({
  value,
  min,
  max,
  step = 1,
  suffix = "",
  label,
  variant = "default",
  onChange,
  onCommitEnd,
  defaultValue,
  disabled
}: {
  value: number;
  min: number;
  max: number;
  step?: number;
  suffix?: string;
  /** 可访问名称：与所在设置行标题同文案（读屏依赖）。 */
  label?: string;
  /** mini：灵动岛迷你磁贴紧凑档（12 条 / 24px 轨道 / 6px 静息高）。 */
  variant?: "default" | "mini";
  onChange: (v: number) => void;
  /** 提交会话结束（松手 / 键盘步进后），透传 WakeSlider。 */
  onCommitEnd?: () => void;
  /** 双击恢复的默认值（提供即启用双击重置；外观滑条防「调乱回不去」）。 */
  defaultValue?: number;
  /** FSet-01：真正的禁用（`fieldset[disabled]` 管不住 div 指针面）——
   *  指针按下 / 键盘早退 + aria-disabled + tabIndex=-1，双击重置同样失效。 */
  disabled?: boolean;
}) {
  const tr = useT();
  const shownSuffix = suffix ? tr(suffix) : "";
  const mini = variant === "mini";
  const slider = (
    <WakeSlider
      className="tm-slider-row"
      value={value}
      min={min}
      max={max}
      step={step}
      bars={mini ? 12 : 26}
      height={mini ? 24 : 26}
      restHeight={mini ? 6 : 10}
      gap={mini ? 1 : 2}
      fillColor="var(--accent)"
      trackColor="var(--track)"
      showValue
      formatValue={(v) => `${v}${shownSuffix}`}
      ariaLabel={label ? tr(label) : tr("数值")}
      onChange={onChange}
      onCommitEnd={onCommitEnd}
      disabled={disabled}
    />
  );
  if (defaultValue === undefined) return slider;
  return (
    <div
      className="tm-slider-reset-wrap"
      title={tr("双击恢复默认")}
      /* 双击重置必须把「预览」变成「提交」：用 useSliderDraft 的调用方（时钟字号 /
         岛字号）onChange 只写草稿，不调 onCommitEnd 就等于双击后数值看着回到 1×、
         落盘仍是旧值，下次重渲染又弹回去——2026-10-17 与字号失效同批修复。
         顺序不能反：slide 先写草稿，commitEnd 才读得到这个值。 */
      onDoubleClick={() => {
        if (disabled) return;
        onChange(defaultValue);
        onCommitEnd?.();
      }}
    >
      {slider}
    </div>
  );
}
