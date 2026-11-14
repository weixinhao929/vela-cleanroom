/**
 * 系统类小组件的设置页配置表单（系统状态条 Sysbar：条目勾选 / 顺序 / 刷新档）。
 *
 * R5：从 widget-configs.tsx 搬出（原文件那一段与 `configs/*` 的组织重复）。
 */
import { Check } from "lucide-react";
import { type WidgetConfigFieldProps } from "../widget-configs";
import { defaultWidgetConfig } from "../../../widget/config-schemas";
import { useT } from "../../../i18n-lite";
import { Stepper, Segmented, SettingToggleRow } from "../shared";

import { SettingRow } from "../../../components/ui/settings-row";
const SYSBAR_ITEMS: { id: string; label: string; noTranslate?: boolean }[] = [
  { id: "fps", label: "FPS", noTranslate: true },
  { id: "lat", label: "延迟" },
  { id: "gpu", label: "GPU", noTranslate: true },
  { id: "cpu", label: "CPU", noTranslate: true },
  { id: "mem", label: "内存" },
  { id: "cores", label: "核数" },
  { id: "net", label: "网速" },
  { id: "battery", label: "电池" }
];
/** §2.4：默认数组取 config-spec 单源（此前本页另存一份 SYSBAR_DEFAULT_ITEMS，
 *  改 spec 默认值时表单不会跟随）。 */
const SYSBAR_DEFAULT_ITEMS = defaultWidgetConfig("sysbar").items as string[];

/** 秒表（2026-10-19 全量核查补）：`showCentis` / `lapLimit` 一直只在齿轮弹层
 *  的 QUICK 表里有入口，「更多设置」页没有该类型的配置组件——用户按设置页找
 *  秒表选项必然扑空。读取口径与 StopwatchWidget 一致（`!== false` / 数字兜底）。 */

export function SysbarConfig({ config, update }: WidgetConfigFieldProps<"sysbar">) {
  const tr = useT();
  const valid = (v: string) => SYSBAR_ITEMS.some((i) => i.id === v);
  /* §2.4：字段已是 required（默认值在 config-spec），这里的 `undefined` 判定
     只认「字段缺席」（空配置 / 旧数据），默认数组本身仍来自同一份 spec。 */
  const rawItems: unknown = config.items;
  const saved = Array.isArray(rawItems) ? rawItems.filter(valid) : [];
  /* FSet-05：「未设置」和「用户清空」是两种状态——只有 items === undefined
     才回落默认 6 项，空数组原样保留（此前 `saved.length > 0 ? saved : 默认`
     把两者合并，最后一项点不掉：存储里是 []、界面又显示 6 项）。 */
  const items = rawItems === undefined ? SYSBAR_DEFAULT_ITEMS : saved;
  const setItems = (next: string[]) => update({ items: next.filter(valid) });
  const toggleItem = (id: string) => setItems(items.includes(id) ? items.filter((k) => k !== id) : [...items, id]);
  const moveItem = (i: number, dir: -1 | 1) => {
    const j = i + dir;
    if (j < 0 || j >= items.length) return;
    const next = [...items];
    [next[i], next[j]] = [next[j], next[i]];
    setItems(next);
  };
  return (
    <>
      <SettingRow title={tr("显示项")} desc={tr("勾选启用，箭头调整顺序")}>
        <div className="sysbar-items">
          {SYSBAR_ITEMS.map(({ id, label, noTranslate }) => {
            const idx = items.indexOf(id);
            const on = idx >= 0;
            const text = noTranslate ? label : tr(label);
            return (
              <div key={id} className={`sysbar-item-row${on ? " on" : ""}`}>
                <button
                  type="button"
                  className="sysbar-item-check"
                  aria-pressed={on}
                  aria-label={text}
                  onClick={() => toggleItem(id)}
                >
                  {on && <Check size={11} />}
                </button>
                <span className="sysbar-item-label">{text}</span>
                {on && (
                  <span className="sysbar-item-order">
                    {/* P3-40：行按固定清单渲染、不随 items 重排，只点上下移时
                        看不出任何变化。这里直接显示条上位置（第 N 项），顺序
                        调整立刻可见。 */}
                    <span className="sysbar-item-pos" aria-label={tr("第 {n} 条", { n: idx + 1 })}>
                      {idx + 1}
                    </span>
                    <button
                      type="button"
                      className="sysbar-item-move"
                      disabled={idx === 0}
                      onClick={() => moveItem(idx, -1)}
                      title={tr("上移")}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      className="sysbar-item-move"
                      disabled={idx === items.length - 1}
                      onClick={() => moveItem(idx, 1)}
                      title={tr("下移")}
                    >
                      ↓
                    </button>
                  </span>
                )}
              </div>
            );
          })}
        </div>
        {/* FSet-05：清空到空不再是「静默回弹」——明确告知条上什么都不显示，
            勾回任意一项即可恢复（空数组是真状态，不会再被默认项覆盖）。 */}
        {items.length === 0 && (
          <span className="tm-setting-desc" role="status">
            {tr("已全部取消：系统状态条为空。至少勾选一项才会显示内容。")}
          </span>
        )}
      </SettingRow>
      <SettingRow title={tr("字号")} desc={tr("xs / sm / md")}>
        <Segmented
          value={config.fontSize}
          onChange={(v) => update({ fontSize: v })}
          options={[
            { id: "xs", label: "XS" },
            { id: "sm", label: "SM" },
            { id: "md", label: "MD" }
          ]}
        />
      </SettingRow>
      <SettingRow title={tr("分隔符")} desc={tr("竖线 / 圆点 / 无")}>
        <Segmented
          value={config.separator}
          onChange={(v) => update({ separator: v })}
          options={[
            { id: "bar", label: tr("竖线") },
            { id: "dot", label: tr("圆点") },
            { id: "none", label: tr("无") }
          ]}
        />
      </SettingRow>
      <SettingToggleRow
        title={tr("透明（无底板）")}
        desc={tr("去掉小组件背景，只显示监控文字")}
        on={config.transparent}
        onChange={(v) => update({ transparent: v })}
      />
      <SettingRow title={tr("告警阈值")} desc={tr("CPU/内存高于此值数值变红（%）")}>
        <Stepper
          value={config.alertThreshold}
          suffix="%"
          onChange={(v) => update({ alertThreshold: Math.max(10, Math.min(100, v)) })}
        />
      </SettingRow>
      <SettingRow title={tr("电池低电阈值")} desc={tr("电池低于此值数值变红（%）")}>
        <Stepper
          value={config.battLowThreshold}
          suffix="%"
          onChange={(v) => update({ battLowThreshold: Math.max(5, Math.min(50, v)) })}
        />
      </SettingRow>
      <SettingRow title={tr("刷新间隔")} desc={tr("数据刷新间隔（秒）")}>
        <Stepper
          value={config.refreshInterval}
          suffix="秒"
          onChange={(v) => update({ refreshInterval: Math.max(1, Math.min(10, v)) })}
        />
      </SettingRow>
    </>
  );
}

/** 内置位置全集（与 Rust SYSTEM_LOCATIONS 对齐）。 */
