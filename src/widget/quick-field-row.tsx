/**
 * quick 字段行的单一实现（§1.1）：同一份 `QuickFieldDef` 的
 * toggle / segment / slider / stepper / color / zones 分派此前在画布卡片弹层、
 * 灵动岛磁贴弹层、磁贴设置页各写一遍（新增控件要改三处 switch）。
 *
 * 两处差异用参数表达，不再各写一份：
 *  - `variant`：外壳用 `wcfg-row`（popover）还是 `SettingRow`（settings 页）；
 *  - `allowZones`：`zones`（世界时钟）只在画布 quick 使用，磁贴私有配置不提供。
 *
 * 依赖方向：只依赖 `components/ui` 与 `widget/quick-config-fields`，
 * **不要 import `features/settings`**——那会形成
 * `quick-field-row → settings/shared → WidgetConfigPopover → Inner → 本文件`
 * 的循环。
 */
import { useState, type ReactNode } from "react";
import { X } from "lucide-react";
import { useT } from "../i18n-lite";
import { Segmented, Stepper, Toggle } from "../components/ui/controls";
import { DraftSlider } from "../components/ui/DraftSlider";
import { SettingRow, SettingToggleRow } from "../components/ui/settings-row";
import { ColorRow } from "../components/ui/color-row";
import type { QuickFieldDef } from "./quick-config-fields";
import { ALL_TIMEZONES, normalizeZoneInput } from "./clock-timezones";

type QuickFieldVariant = "popover" | "settings";

export function QuickFieldRow({
  def,
  value,
  fallback,
  onChange,
  variant = "popover",
  allowZones = true,
  desc = ""
}: {
  def: QuickFieldDef;
  value: unknown;
  /** schema 默认值：读取惯例（`!== false` 还是 `=== true`）与枚举/数值兜底均由它决定。 */
  fallback: unknown;
  onChange: (v: unknown) => void;
  /** 外壳形态：popover（wcfg-row）/ settings（SettingRow）。 */
  variant?: QuickFieldVariant;
  /** zones 字段是否渲染（磁贴私有配置无世界时钟，传 false）。 */
  allowZones?: boolean;
  /** settings 变体：行描述文案（SettingRow/SettingToggleRow 的 desc）。 */
  desc?: string;
}) {
  const tr = useT();
  const settings = variant === "settings";
  const shell = (content: ReactNode, opts?: { stack?: boolean }) => {
    if (settings) {
      return (
        <SettingRow title={def.label} desc={desc}>
          {content}
        </SettingRow>
      );
    }
    return (
      <QuickRow label={tr(def.label)} stack={opts?.stack}>
        {content}
      </QuickRow>
    );
  };

  switch (def.kind) {
    case "toggle": {
      const on = fallback === true ? value !== false : value === true;
      if (settings) {
        return <SettingToggleRow title={def.label} desc={desc} on={on} onChange={onChange} />;
      }
      return (
        <QuickRow label={tr(def.label)}>
          <Toggle on={on} onChange={onChange} ariaLabel={tr(def.label)} />
        </QuickRow>
      );
    }
    case "segment": {
      const v = def.options.some((o) => o.id === value) ? (value as string) : String(fallback);
      return shell(<Segmented value={v} options={def.options} onChange={onChange} />, {
        stack: def.options.length > 3
      });
    }
    case "slider":
    case "stepper": {
      const raw = typeof value === "number" && Number.isFinite(value) ? value : (fallback as number);
      const num = Math.min(Math.max(raw, def.min), def.max);
      if (def.kind === "slider") {
        return shell(
          <DraftSlider
            label={def.label}
            value={num}
            min={def.min}
            max={def.max}
            step={def.step ?? 1}
            suffix={def.suffix ?? ""}
            onCommit={onChange}
          />
        );
      }
      return shell(
        <Stepper
          value={num}
          min={def.min}
          max={def.max}
          suffix={def.suffix ?? ""}
          onChange={(v) => onChange(Math.min(Math.max(Math.round(v), def.min), def.max))}
        />
      );
    }
    case "color": {
      const color = typeof value === "string" ? value : "";
      if (settings) {
        return (
          <SettingRow title={def.label} desc={desc}>
            <ColorRow color={color} onChange={onChange} onReset={() => onChange("")} />
          </SettingRow>
        );
      }
      return (
        <QuickRow label={tr(def.label)}>
          <span className="wcfg-color">
            <input
              type="color"
              className="wcfg-color-input"
              value={color || "#ffffff"}
              onChange={(e) => onChange(e.target.value)}
              aria-label={tr(def.label)}
              data-interactive
            />
            {color && (
              <button type="button" className="wcfg-mini-btn" onClick={() => onChange("")} data-interactive>
                {tr("重置")}
              </button>
            )}
          </span>
        </QuickRow>
      );
    }
    case "zones":
      if (settings || !allowZones) return null;
      return (
        <ZonesEditor
          label={tr(def.label)}
          zones={(Array.isArray(value) ? value : []).filter((z): z is string => typeof z === "string")}
          onChange={onChange}
        />
      );
    default:
      return null;
  }
}

/** popover 外壳（两列：label + control）。实例级行（名称/透明度/穿透）也复用它。 */
export function QuickRow({ label, stack, children }: { label: string; stack?: boolean; children: ReactNode }) {
  return (
    <div className={`wcfg-row${stack ? " wcfg-row-stack" : ""}`}>
      <span className="wcfg-label">{label}</span>
      <span className="wcfg-control">{children}</span>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  世界时钟时区编辑器（时钟 zones 数组字段的专用控件，从时钟遗留弹层迁入）   */
/* ------------------------------------------------------------------ */

function ZonesEditor({ label, zones, onChange }: { label: string; zones: string[]; onChange: (v: string[]) => void }) {
  const tr = useT();
  const [input, setInput] = useState("");
  const add = () => {
    const id = normalizeZoneInput(input);
    if (id && !zones.includes(id)) onChange([...zones, id]);
    setInput("");
  };
  return (
    <div className="wcfg-row wcfg-row-stack wcfg-zones">
      <span className="wcfg-label">{label}</span>
      {zones.length > 0 && (
        <ul className="wcfg-zone-list">
          {zones.map((z) => (
            <li className="wcfg-zone-item" key={z}>
              <span className="wcfg-zone-name">{z}</span>
              <button
                type="button"
                className="wcfg-zone-remove"
                onClick={() => onChange(zones.filter((x) => x !== z))}
                aria-label={tr("移除时区")}
                title={tr("移除")}
                data-interactive
              >
                <X size={11} />
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="wcfg-zone-add">
        {/* W-006 全量时区搜索：datalist 枚举全部 IANA 时区，输入即过滤 */}
        <input
          className="wcfg-input"
          list="wcfg-all-timezones"
          value={input}
          placeholder={tr("输入或选择时区")}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            /* IME 组合期回车是「选字」，不是添加时区。 */
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              add();
            }
          }}
          aria-label={tr("添加时区")}
          data-interactive
        />
        <datalist id="wcfg-all-timezones">
          {ALL_TIMEZONES.map((z) => (
            <option key={z} value={z} />
          ))}
        </datalist>
        <button type="button" className="wcfg-mini-btn" onClick={add} data-interactive>
          {tr("添加")}
        </button>
      </div>
    </div>
  );
}
