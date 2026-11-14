/**
 * 年月快速跳转浮层（卡片内绝对定位，不顶推月历）。年份可直接输入；
 * 当前浏览月实心高亮、今天所在月描边提示。
 */
import { useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useT } from "../../../i18n-lite";
import { MONTHS_CN } from "./constants";

export function CalendarPicker({
  open,
  year,
  month,
  today,
  onJump,
  onClose
}: {
  /** false = 退场动画中（父层延迟卸载）。 */
  open: boolean;
  year: number;
  month: number;
  today: Date;
  onJump: (y: number, m: number) => void;
  onClose: () => void;
}) {
  const tr = useT();
  const [pickerYear, setPickerYear] = useState(year);
  /* R10-P3：年份输入做本地缓冲——旧实现逐位输 "2026" 时前三位 <1000 被拒，
     输入框视觉上前三位不动、第四位才跳；min/max 属性也不被执行。缓冲原始
     串，失焦 / 回车时钳到 [1900, 2100] 再提交。 */
  const [yearText, setYearText] = useState<string | null>(null);
  const commitYear = () => {
    if (yearText === null) return;
    const v = Number(yearText);
    if (yearText && Number.isFinite(v)) setPickerYear(Math.round(Math.max(1900, Math.min(2100, v))));
    setYearText(null);
  };
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      // IME 组合期 Esc 是取消候选词，不关闭浮层。
      if (e.key === "Escape" && !e.isComposing) onClose();
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open, onClose]);

  return (
    <div className={`widget-cal-picker${open ? "" : " is-closing"}`} ref={ref}>
      <div className="widget-cal-picker-year">
        <button
          onClick={() => {
            setYearText(null);
            setPickerYear((y) => y - 1);
          }}
          aria-label={tr("上一年")}
          data-interactive
        >
          <ChevronLeft size={14} />
        </button>
        <input
          className="widget-cal-picker-year-input"
          type="text"
          inputMode="numeric"
          value={yearText ?? String(pickerYear)}
          onChange={(e) => setYearText(e.target.value.replace(/[^\d]/g, "").slice(0, 4))}
          onBlur={commitYear}
          onKeyDown={(e) => {
            // IME 组合期回车是选字，不提交年份。
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              commitYear();
            }
          }}
          aria-label={tr("年份")}
          data-interactive
        />
        <button
          onClick={() => {
            setYearText(null);
            setPickerYear((y) => y + 1);
          }}
          aria-label={tr("下一年")}
          data-interactive
        >
          <ChevronRight size={14} />
        </button>
      </div>
      <div className="widget-cal-picker-months">
        {MONTHS_CN.map((name, i) => {
          const active = i === month && pickerYear === year;
          const current = i === today.getMonth() && pickerYear === today.getFullYear();
          return (
            <button
              key={name}
              className={`${active ? "active" : ""}${current ? " current" : ""}`}
              aria-pressed={active}
              onClick={() => onJump(pickerYear, i)}
              data-interactive
            >
              {tr(name)}
            </button>
          );
        })}
      </div>
    </div>
  );
}
