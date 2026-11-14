/**
 * 习惯打卡迷你磁贴（ISLAND-MINI）：今日打卡 x/y 小环。
 * 数据与进度口径统一在 `widgets/surface/habit`（§1.9：磁贴 / 侧栏 / 卡片同源），
 * 本组件只留布局；「今日」键由 lib/use-now 共享节拍器的 dayKeyOf 驱动，
 * 跨零点自动翻新。环复用 PomodoroMini.PomodoroRing（stroke-dashoffset
 * 合成器动画）；全部完成时 .is-complete 切 success 配色。
 */
import { useHabitSurface } from "../surface/habit";
import type { MiniComponentProps } from "../../registry";
import { useWidgetConfigValues } from "../../widget-config";
import { PomodoroRing } from "./PomodoroMini";

export function HabitMini({ instanceId }: MiniComponentProps) {
  /* 磁贴吃配置（2026-10-17）：showCount 关掉时只留进度环，不再显 x/y 数字。
     此前磁贴完全不读 config，磁贴「配置」里的开关形同虚设。 */
  const { config } = useWidgetConfigValues(instanceId ?? "", "habit");
  const showCount = config.showCount;
  const { done, total, ratio, complete } = useHabitSurface();
  return (
    <span className={`dock-mini dock-mini-habit${complete ? " is-complete" : ""}`}>
      <PomodoroRing progress={ratio} size={16} stroke={2.4} mode="habit" />
      {showCount && (
        <span className="dock-mini-num">
          {done}/{total}
        </span>
      )}
    </span>
  );
}
