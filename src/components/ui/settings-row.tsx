/**
 * 三段式设置行（A-2 / §1.1）：可选 leading 图标芯片 + title/description + trailing。
 *
 * 从 `features/settings/shared.tsx` 下沉到 `components/ui`——`widget/quick-field-row`
 * 的 settings 变体与磁贴配置页都要用它，若留在 settings feature 会形成
 * `quick-field-row → settings/shared → WidgetConfigPopover → …` 的循环依赖。
 * 行身份（`data-setting-id`）与旧两段式兼容语义原样保留。
 */
import type { ReactNode } from "react";
import { Sun } from "lucide-react";
import { Toggle } from "./controls";
import { useT } from "../../i18n-lite";

/** B2 行规范：40px 圆角图标芯片（可选 leading 段）。 */
export function SettingLeading({ icon: Icon }: { icon: typeof Sun }) {
  return (
    <span className="tm-setting-leading" aria-hidden="true">
      <Icon size={18} />
    </span>
  );
}

/**
 * B2 三段式设置行：可选 leading 图标芯片 + title/subtitle + trailing 控件，行高 56。
 * children 作为 trailing 段。旧的两段式裸结构（div.tm-setting-text + 控件）继续兼容。
 *
 * 行身份：`id` 原样写到 `data-setting-id`，是搜索词条定位这一行的唯一锚点
 * （`settings-search` 的 `rowId` 与它同名）。**不从标题派生**——标题是展示
 * 文案，改文案 / 换语言 / 同页同名行都不该改变身份。没登记的旧行没有该属性，
 * 跳转按标题文本兜底。
 */
export function SettingRow({
  id,
  title,
  desc,
  icon,
  highlighted,
  stack,
  children
}: {
  /** 稳定行身份（`<page>.<slug>`）；缺省 = 该行不参与身份定位（只按标题兜底）。 */
  id?: string;
  /** 主文案；纯说明行（只有描述）可省略。 */
  title?: string;
  /** 次要文案；单行控件（滑条/步进器，标题已说明用途）可省略。 */
  desc?: string;
  /** 可选 leading 图标（lucide 组件）。 */ icon?: typeof Sun;
  /** 芯片转 accent 强调态（选中/激活语义）。 */ highlighted?: boolean;
  /** 纵向堆叠：标题/描述占一行，控件（chips / 编辑器 / 色板）独占整行。 */
  stack?: boolean;
  children?: ReactNode;
}) {
  const tr = useT();
  return (
    <div
      className={`tm-setting-row${stack ? " tm-setting-row-stack" : ""}${highlighted ? " highlighted" : ""}`}
      data-setting-id={id}
    >
      {title || desc ? (
        <div className="tm-setting-main">
          {icon && <SettingLeading icon={icon} />}
          <div className="tm-setting-text">
            {title && <span className="tm-setting-title">{tr(title)}</span>}
            {desc && <span className="tm-setting-desc">{tr(desc)}</span>}
          </div>
        </div>
      ) : null}
      {children && <div className="tm-setting-trailing">{children}</div>}
    </div>
  );
}

export function SettingToggleRow({
  id,
  title,
  desc,
  icon,
  on,
  onChange,
  disabled
}: {
  /** 稳定行身份（`<page>.<slug>`）；缺省 = 该行不参与身份定位（只按标题兜底）。 */
  id?: string;
  title: string;
  desc: string;
  /** 可选 leading 图标（lucide 组件）。 */ icon?: typeof Sun;
  on: boolean;
  onChange: (v: boolean) => void;
  /** 禁用整行开关（例：当前系统不支持该能力）。 */ disabled?: boolean;
}) {
  const tr = useT();
  return (
    <div
      className={`tm-setting-row${disabled ? " is-disabled" : ""}`}
      aria-disabled={disabled || undefined}
      data-setting-id={id}
    >
      <div className="tm-setting-main">
        {icon && <SettingLeading icon={icon} />}
        <div className="tm-setting-text">
          <span className="tm-setting-title">{tr(title)}</span>
          <span className="tm-setting-desc">{tr(desc)}</span>
        </div>
      </div>
      <Toggle on={on} onChange={onChange} ariaLabel={tr(title)} disabled={disabled} />
    </div>
  );
}
