/**
 * 亮度迷你磁贴（ISLAND-MINI）：M3Slider 紧凑档控「当前屏」亮度。
 * 与完整卡片共用 `lib/brightness` store：同一份枚举、乐观值、写失败回标，
 * 并自动获得 120ms 合并写 + 尾发。当前屏 = 首个 supported 显示器。
 * 滑条位于磁贴 <button> 内：pointer / click / key 一律 stopPropagation，避免
 * 拖动触发磁贴展开或方向键冒泡到磁贴层。紧凑尺寸由 MINI 区段样式覆盖。
 */
import type { SyntheticEvent } from "react";
import { SunDim } from "lucide-react";
import { M3Slider } from "../../../components/ui/M3Slider";
import { useBrightness } from "../../../lib/brightness";
import type { MiniComponentProps } from "../../registry";

const stop = (e: SyntheticEvent) => e.stopPropagation();

export function BrightnessMini({ active }: MiniComponentProps) {
  const { monitors, values, setValue } = useBrightness(active);
  const monitor = monitors?.find((m) => m.supported) ?? null;
  const value = monitor ? (values[monitor.key] ?? monitor.current ?? 100) : null;

  const onChange = (v: number) => {
    if (monitor) setValue(monitor.key, v);
  };

  return (
    <span className="dock-mini dock-mini-brightness">
      <SunDim size={13} className="dock-mini-ico" />
      {monitor ? (
        <span className="dock-mini-slider" onClick={stop} onPointerDown={stop} onKeyDown={stop} data-interactive>
          <M3Slider
            variant="mini"
            value={Math.round(value ?? 100)}
            min={0}
            max={100}
            step={1}
            suffix="%"
            label="亮度"
            onChange={onChange}
          />
        </span>
      ) : (
        <span className="dock-mini-num">—</span>
      )}
    </span>
  );
}
