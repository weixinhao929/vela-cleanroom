/**
 * 时钟迷你磁贴（ISLAND-CORE：自 DockContainer.ClockTile 迁出）：HH:MM[:SS]，
 * **读时钟配置**。只订阅 lib/use-now 的共享节拍器（全窗口同 interval 共享一个
 * 定时器），不自建轮询；标签没变就不提交 state（HH:MM 每分钟才变一次，此前
 * 每秒重渲一次，一小时 3600 次里 3540 次是无效渲染）。
 *
 * 2026-10-17：此前本组件**完全不看配置**——磁贴「配置」里写的字号 / 12 小时制
 * / 显示秒 / 时区 / 文字颜色全部被忽略，用户看到的是「设置改了完全没反应」。
 * 现在与完整卡片同源读 `widget-config`（无实例磁贴由 DockTile 以
 * `dock-tile-<id>` 合成 id 落种），迷你形态能表达的字段一律生效：
 *   - timeZone：跟随系统或指定 IANA 时区（跨时区磁贴）；
 *   - hour12 / showSeconds：与完整卡片同一套格式语义；
 *   - fontScale：注入 `--clock-scale`（样式侧 .dock-clock 按它缩放）；
 *   - color：文字颜色。
 * 表盘样式 / 日期 / 世界时钟属完整卡片专有形态，迷你磁贴没有承载位置。
 */
import { useEffect, useState } from "react";
import { useNow } from "../../../lib/use-now";
import { useSettingsStore } from "../../../store/settings-store";
import type { MiniComponentProps } from "../../registry";
import { useWidgetConfigValues } from "../../widget-config";
import { clockTimeText } from "../surface/clock";

export function ClockMini({ instanceId }: MiniComponentProps) {
  const { config } = useWidgetConfigValues(instanceId ?? "", "clock");
  const lang = useSettingsStore((s) => s.general.language);
  const now = useNow(1000);

  const locale = lang === "English" ? "en-US" : "zh-CN";
  /* showSeconds / timeZone 默认值只来自 schema（clockConfigSchema）：空配置 =
     显示秒 + 跟随系统时区、24 小时制，与弹层显示一致。 */
  const label = clockTimeText(now, locale, {
    hour12: config.hour12,
    showSeconds: config.showSeconds,
    timeZone: config.timeZone
  });
  /* 标签没变不提交 state（HH:MM 每分钟才变；开「显示秒」后每秒变）。 */
  const [shown, setShown] = useState(label);
  useEffect(() => {
    setShown((prev) => (prev === label ? prev : label));
  }, [label]);

  const fontScale = config.fontScale;
  const color = config.color || undefined;
  return (
    <span className="dock-clock" style={{ "--clock-scale": fontScale, color } as React.CSSProperties}>
      {shown}
    </span>
  );
}
