/**
 * 工具类小组件的设置页配置表单（计算器、单位换算、秒表、使用统计）。
 *
 * R5：从 widget-configs.tsx 搬出——那里原本 2,267 行、8 个具体类型组件与
 * `configs/*` 的既有组织重复。分派入口留在 widget-configs 的注册表。
 */
import { useSliderDraft } from "../../../lib/use-slider-draft";
import { useSettingsStore } from "../../../store/settings-store";
import type { WidgetConfigFieldProps } from "../widget-configs";
import { useT } from "../../../i18n-lite";
import { DatePicker, Stepper, Segmented, SettingToggleRow } from "../shared";
import { M3Slider as Slider } from "../../../components/ui/M3Slider";
import { ROW_ANALYTICS_START_DATE, ROW_STATS_DAY_BOUNDARY } from "../settings-rows";

import { SettingRow } from "../../../components/ui/settings-row";
export function CalculatorConfig({ config, update }: WidgetConfigFieldProps<"calculator">) {
  const tr = useT();
  return (
    <>
      <SettingToggleRow
        title="切换科学模式"
        desc="启用科学计算功能"
        on={config.scientificMode}
        onChange={(v) => update({ scientificMode: v })}
      />
      <SettingToggleRow
        title="显示算式预览"
        desc="在结果上方显示当前输入的算式，可直接编辑光标处内容"
        on={config.showExpression}
        onChange={(v) => update({ showExpression: v })}
      />
      <SettingToggleRow
        title="历史记录纸带"
        desc="保留最近 50 条计算，点击回填继续算，重启不丢失"
        on={config.showHistory}
        onChange={(v) => update({ showHistory: v })}
      />
      <SettingRow title={tr("角度模式")} desc={tr("三角函数入参使用角度还是弧度")}>
        <Segmented
          value={config.angleMode}
          onChange={(v) => update({ angleMode: v })}
          options={[
            { id: "deg", label: "DEG" },
            { id: "rad", label: "RAD" }
          ]}
        />
      </SettingRow>
    </>
  );
}

export function UnitConverterConfig({ config, update }: WidgetConfigFieldProps<"unitconverter">) {
  return (
    <>
      <SettingToggleRow
        title="显示更多单位"
        desc="在换算器中显示扩展单位列表（面积/压强/鞋码/货币等）"
        on={config.showExtended}
        onChange={(v) => update({ showExtended: v })}
      />
      <SettingToggleRow
        title="记住上次使用的类别"
        desc="切换页面后自动记住上次使用的换算类别"
        on={config.rememberCategory}
        onChange={(v) => update({ rememberCategory: v })}
      />
      <SettingToggleRow
        title="显示全部单位对照表"
        desc="输入后一次列出当前类别所有单位的换算结果，逐行可复制"
        on={config.showAllUnits}
        onChange={(v) => update({ showAllUnits: v })}
      />
      <SettingToggleRow
        title="显示换算历史"
        desc="保留最近 10 条换算记录，点击可回填"
        on={config.showHistory}
        onChange={(v) => update({ showHistory: v })}
      />
    </>
  );
}

/** 系统监控条的显示项目录（id 即 config.items 的存值，label 为设置页文案；
 *  默认项来自 config-spec 单源——`defaultWidgetConfig("sysbar").items`
 *  （见 configs/system.tsx 的 SYSBAR_DEFAULT_ITEMS）。 */
/** `noTranslate: true` = 该 label 是通用缩写/专有名词，不走 i18n 直译。
 *  第十一轮审查 Q-30：此前此处写的是 `label === "FPS" ? "FPS" : tr(label)`——
 *  靠**显示文案相等**判断该不该翻译。改一次文案（比如把 FPS 译成「帧率」）
 *  就会静默失效、变成把「帧率」当 i18n 键去查（查不到退回原文，勉强不炸），
 *  而 `check-i18n` 抓不到这种运行时分支——属隐性维护陷阱。
 *  改为读显式字段：是否翻译是**数据属性**，不靠猜文案。 */

export function StopwatchConfig({ config, update }: WidgetConfigFieldProps<"stopwatch">) {
  const tr = useT();
  return (
    <>
      <SettingToggleRow
        title="显示百分秒"
        desc="计时读数显示到 1/100 秒"
        on={config.showCentis}
        onChange={(v) => update({ showCentis: v })}
      />
      <SettingRow title={tr("计次保留")} desc={tr("分段计次最多保留多少条（3–50）")}>
        <Stepper
          value={config.lapLimit}
          suffix={tr("次")}
          onChange={(v) => update({ lapLimit: Math.max(3, Math.min(50, v)) })}
        />
      </SettingRow>
    </>
  );
}

export function AnalyticsConfig({ config, update }: WidgetConfigFieldProps<"analytics">) {
  const tr = useT();
  const extra = useSettingsStore((s) => s.extra);
  const setExtra = useSettingsStore((s) => s.setExtra);
  /* P2-1：显示天数拖动期草稿、松手一次提交（同 TimetableConfig）。 */
  const days = useSliderDraft((v) => update({ days: v }));
  return (
    <>
      <SettingRow title={tr("显示天数")} desc={tr("趋势图显示的天数范围")}>
        <Slider
          label="显示天数"
          value={days.draft ?? config.days}
          min={3}
          max={30}
          step={1}
          suffix="天"
          onChange={days.slide}
          onCommitEnd={days.commitEnd}
        />
      </SettingRow>
      <SettingToggleRow
        title="显示专注热力图"
        desc="显示本月/本年的专注热力图"
        on={config.showMonthHeatmap}
        onChange={(v) => update({ showMonthHeatmap: v })}
      />
      <SettingRow
        id="widget.config.analytics.start-date"
        title={tr(ROW_ANALYTICS_START_DATE)}
        desc={tr("留空则从最早记录起")}
      >
        <DatePicker
          value={extra.analyticsStartDate ?? ""}
          ariaLabel={tr(ROW_ANALYTICS_START_DATE)}
          onChange={(v) => setExtra({ analyticsStartDate: v || null })}
        />
      </SettingRow>
      {/**/}
      <SettingRow
        id="widget.config.analytics.day-boundary"
        title={tr(ROW_STATS_DAY_BOUNDARY)}
        desc={tr("跨午夜专注按此边界切分归日（熬夜可延到凌晨）")}
      >
        <Segmented
          value={String(extra.virtualMidnightHour ?? 0)}
          options={[
            { id: "0", label: "0 点" },
            { id: "2", label: "2 点" },
            { id: "4", label: "4 点" }
          ]}
          onChange={(v) => setExtra({ virtualMidnightHour: (Number(v) || 0) as 0 | 2 | 4 })}
        />
      </SettingRow>
    </>
  );
}

/* ------------------------------------------------------------------ *
 * 磁贴「表面」配置组（2026-10-19）。
 *
 * 同一份 widget-config 被三种形态读：画布卡片 / 磁贴展开面板 / 磁贴表面
 * （`<Type>Mini`）。只有 `MINI_HONORED_FIELDS` 登记的字段会在磁贴表面生效，
 * 其余字段要展开磁贴才看得到。此前本页把这些字段混在一张长表里，用户改完
 * 表面没变化，报「更多设置无效、右键弹层才有效」。
 *
 * 现在：表面生效的字段单独抽成一组置顶，完整配置收进折叠区（明确标注作用
 * 于画布卡片 / 展开面板）。字段定义与弹层同源（`miniConfigFields`），不会
 * 出现「弹层有、这里没有」。
 * ------------------------------------------------------------------ */

/** 迷你组里的滑条：拖动走草稿，松手一次提交（与设置页其余滑条同纪律）。 */
