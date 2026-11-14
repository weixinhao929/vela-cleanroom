/**/
import type { MouseEvent, RefObject } from "react";
import { ChevronDown, ChevronLeft, ChevronRight, MoreHorizontal, Plus, RefreshCw, Search } from "lucide-react";
import { useT } from "../../../i18n-lite";
import { MONTHS_CN, type ViewMode } from "./constants";
import type { IcsState } from "./use-calendar-sources";
import type { ImportNotice } from "./use-calendar-events";

const MODES: { id: ViewMode; label: string }[] = [
  { id: "month", label: "月" },
  { id: "week", label: "周" },
  { id: "double", label: "双月" }
];

export function CalendarHeader({
  viewMode,
  year,
  month,
  weekRange,
  isOnToday,
  pickerOpen,
  searchOpen,
  searchTriggerRef,
  icsEnabled,
  icsState,
  importNotice,
  onShift,
  onToday,
  onTogglePicker,
  onToggleSearch,
  onAdd,
  onMode,
  onRefreshIcs,
  onMore
}: {
  viewMode: ViewMode;
  year: number;
  month: number;
  weekRange: [Date, Date];
  isOnToday: boolean;
  pickerOpen: boolean;
  searchOpen: boolean;
  searchTriggerRef: RefObject<HTMLButtonElement | null>;
  icsEnabled: boolean;
  icsState: IcsState;
  importNotice: ImportNotice | null;
  onShift: (delta: number) => void;
  onToday: () => void;
  onTogglePicker: () => void;
  onToggleSearch: () => void;
  onAdd: () => void;
  onMode: (m: ViewMode) => void;
  onRefreshIcs: () => void;
  onMore: (e: MouseEvent) => void;
}) {
  const tr = useT();
  const isWeek = viewMode === "week";
  const [w0, w1] = weekRange;
  const modeIdx = MODES.findIndex((m) => m.id === viewMode);
  const icsBad = icsState === "error" || icsState === "stale";

  return (
    <>
      <div className="widget-cal-header">
        <button
          className={`widget-cal-title${pickerOpen ? " open" : ""}`}
          onClick={onTogglePicker}
          aria-label={tr("选择年月")}
          title={tr("{y} 年 {m} 月", { y: year, m: month + 1 })}
          aria-expanded={pickerOpen}
          data-interactive
        >
          {isWeek ? (
            <span className="widget-cal-title-main">
              {tr("{m1} 月 {d1} 日 – {m2} 月 {d2} 日", {
                m1: w0.getMonth() + 1,
                d1: w0.getDate(),
                m2: w1.getMonth() + 1,
                d2: w1.getDate()
              })}
            </span>
          ) : (
            <>
              <span className="widget-cal-title-main">{tr(MONTHS_CN[month])}</span>
              <span className="widget-cal-title-year">{year}</span>
            </>
          )}
          <ChevronDown size={13} className="widget-cal-title-caret" aria-hidden="true" />
        </button>
        <div className="widget-cal-actions">
          <button
            className={`widget-cal-today${isOnToday ? " is-current" : ""}`}
            onClick={onToday}
            aria-label={tr("跳转到今天")}
            title={`${tr("跳转到今天")} (T)`}
            data-interactive
          >
            {tr("今天")}
          </button>
          <button
            ref={searchTriggerRef}
            className={searchOpen ? "on" : ""}
            onClick={onToggleSearch}
            aria-label={tr("搜索事件")}
            title={`${tr("搜索事件")} (/)`}
            data-interactive
          >
            <Search size={15} />
          </button>
          <button
            className="widget-cal-header-add"
            onClick={onAdd}
            aria-label={tr("添加事件")}
            title={`${tr("添加事件")} (N)`}
            data-interactive
          >
            <Plus size={15} />
          </button>
          <span className="widget-cal-nav">
            <button onClick={() => onShift(-1)} aria-label={isWeek ? tr("上一周") : tr("上个月")} data-interactive>
              <ChevronLeft size={16} />
            </button>
            <button onClick={() => onShift(1)} aria-label={isWeek ? tr("下一周") : tr("下个月")} data-interactive>
              <ChevronRight size={16} />
            </button>
          </span>
        </div>
      </div>

      <div className="widget-cal-mode">
        <div className="widget-cal-seg" role="tablist" style={{ ["--seg-idx" as string]: modeIdx }}>
          <span className="widget-cal-seg-thumb" aria-hidden="true" />
          {MODES.map((m) => (
            <button
              key={m.id}
              role="tab"
              aria-selected={viewMode === m.id}
              className={viewMode === m.id ? "active" : ""}
              onClick={() => onMode(m.id)}
              data-interactive
            >
              {tr(m.label)}
            </button>
          ))}
        </div>
        <span className="widget-cal-mode-spacer" />
        {importNotice != null && (
          <span className={`widget-cal-import-note${importNotice.skipped < 0 ? " error" : ""}`} role="status">
            {importNotice.skipped < 0
              ? tr("导入失败")
              : importNotice.skipped > 0
                ? tr("已导入 {n} 条，跳过 {m} 条重复", { n: importNotice.added, m: importNotice.skipped })
                : tr("已导入 {n} 条事件", { n: importNotice.added })}
          </span>
        )}
        {icsEnabled && (
          <button
            className={`widget-cal-io widget-cal-ics${icsBad ? " error" : ""}${icsState === "loading" ? " loading" : ""}`}
            title={
              icsState === "error"
                ? tr("订阅拉取失败，点击重试")
                : icsState === "stale"
                  ? tr("订阅拉取失败，显示上次数据，点击重试")
                  : tr("刷新日历订阅")
            }
            aria-label={tr("刷新日历订阅")}
            onClick={onRefreshIcs}
            data-interactive
          >
            <RefreshCw size={12} />
          </button>
        )}
        <button
          className="widget-cal-io widget-cal-more"
          onClick={onMore}
          aria-label={tr("更多操作")}
          title={tr("更多操作")}
          data-interactive
        >
          <MoreHorizontal size={14} />
        </button>
      </div>
    </>
  );
}
