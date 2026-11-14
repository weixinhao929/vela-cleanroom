/**
 * 颜色行（取色器 + hex 精确输入 + 重置脉冲）。
 *
 * §1.1 从 `features/settings/shared.tsx` 下沉到 `components/ui`：磁贴配置页的
 * quick 字段渲染器（`widget/quick-field-row`）的 settings 变体也要用它，
 * 而 quick-field-row 不能反向 import settings feature（会成环）。
 * 设置页调用点仍从 `shared` 取 `ColorRow`（那里再导出），路径不变。
 */
import { useEffect, useState } from "react";
import { useT } from "../../i18n-lite";

export function ColorRow({
  color,
  onChange,
  onReset
}: {
  color: string;
  onChange: (c: string) => void;
  onReset: () => void;
}) {
  const tr = useT();
  /* #86 应用生效脉冲：取色板关闭（blur）或点「重置」时色块做一次 scale 脉冲。
     取色拖动过程中 onChange 连续触发，不脉冲，避免抖动噪音。 */
  const [pulse, setPulse] = useState(false);
  const firePulse = () => {
    setPulse(false);
    requestAnimationFrame(() => setPulse(true));
  };
  /* hex 精确输入：值是 #rrggbb 时展示可编辑文本框（粘贴设计稿色值直接用，
     不必在取色板里眯眼调）。rgba 值（widgetBackground 玻璃色）无对应 hex
     表示，不展示——不造假输入面。非法输入失焦/回退原值。 */
  const hexEditable = /^#[0-9a-f]{6}$/i.test(color);
  const [hexDraft, setHexDraft] = useState(color);
  useEffect(() => setHexDraft(color), [color]);
  /* 空串 = 「未设置」（例：时钟文字颜色留空表示跟随主题）。此时色块画成
     虚框空槽，取色器仍可打开；`<input type="color">` 不接受 "" 作 value
     （React 会告警并回落黑色），空态按白色传，选完即写出真实 hex。 */
  const empty = !color;
  const commitHex = () => {
    const v = hexDraft.trim();
    if (hexEditable && /^#[0-9a-f]{6}$/i.test(v)) {
      const next = v.toLowerCase();
      if (next !== color.toLowerCase()) onChange(next);
    } else {
      setHexDraft(color);
    }
  };
  return (
    <div className={`tm-color-row${pulse ? " swatch-pulse" : ""}`}>
      <label className="tm-color-picker" title={tr("点击打开取色板")}>
        <span
          className={`tm-color-swatch${empty ? " is-empty" : ""}`}
          style={empty ? undefined : { background: color }}
        />
        <input
          type="color"
          value={empty ? "#ffffff" : color}
          onChange={(e) => onChange(e.target.value)}
          onBlur={firePulse}
          aria-label={tr("选择颜色")}
        />
      </label>
      {hexEditable && (
        <input
          className="tm-color-hex"
          value={hexDraft}
          spellCheck={false}
          aria-label={tr("十六进制色值")}
          onChange={(e) => setHexDraft(e.target.value)}
          onBlur={commitHex}
          onKeyDown={(e) => {
            /* IME 组合期回车是「选字」，不是提交色值。 */
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              commitHex();
            }
          }}
          data-interactive
        />
      )}
      <button
        className="tm-btn-reset"
        onClick={() => {
          onReset();
          firePulse();
        }}
      >
        {tr("重置")}
      </button>
    </div>
  );
}
