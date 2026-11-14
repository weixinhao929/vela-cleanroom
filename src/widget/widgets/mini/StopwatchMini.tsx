/**
 * 秒表迷你磁贴（ISLAND-MINI）：当前正计时值（运行中）或最后累计值。
 * 只读 StopwatchWidget 的持久化状态（同 key），节拍复用 useNow 共享
 * metronome（500ms 档），不自建 interval；运行中数字着主题色。
 */
import { TimerReset } from "lucide-react";
import { useT } from "../../../i18n-lite";
import { useNow } from "../../../lib/use-now";
import { fmtStopwatch } from "../StopwatchWidget";
import { loadStopwatchState } from "../../../lib/timer-state";
import type { MiniComponentProps } from "../../registry";
import { useWidgetConfigValues } from "../../widget-config";

export function StopwatchMini({ instanceId }: MiniComponentProps) {
  const tr = useT();
  /* 磁贴吃配置（2026-10-17）：showCentis 决定是否显示百分秒——此前恒
     fmtStopwatch(elapsed, false)，磁贴「配置」里的「显示百分秒」永远不生效。 */
  const { config } = useWidgetConfigValues(instanceId ?? "", "stopwatch");
  /* showCentis 的默认值只来自 schema（stopwatchConfigSchema bool(true)）：空配置 = 显示百分秒。 */
  const showCentis = config.showCentis;
  // 运行中需要走秒：挂 1s 共享档驱动重渲（显示粒度是秒，500ms 每秒多一次
  // 必现重渲）；状态每次渲染重读 localStorage（O(1) JSON 解析），elapsed 用
  // Date.now() 现算。
  useNow(1000);
  const state = instanceId ? loadStopwatchState(instanceId) : null;

  const elapsed = state ? state.accumulated + (state.running ? Math.max(0, Date.now() - state.startAt) : 0) : 0;
  if (!state || elapsed <= 0) {
    return (
      <span className="dock-mini dock-mini-stopwatch is-empty">
        <TimerReset size={13} className="dock-mini-ico" />
        <span className="dock-mini-num">00:00</span>
      </span>
    );
  }
  return (
    <span className={`dock-mini dock-mini-stopwatch${state.running ? " is-running" : ""}`}>
      <span className="dock-mini-num">{fmtStopwatch(elapsed, showCentis)}</span>
      <span className="dock-mini-text">{state.running ? tr("计时中") : tr("已暂停")}</span>
    </span>
  );
}
