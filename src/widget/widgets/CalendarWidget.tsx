/**/
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Download, RefreshCw, Upload } from "lucide-react";
import { openContextMenu } from "../../components/ContextMenu";
import { useT } from "../../i18n-lite";
import { useDelayedUnmount } from "../../lib/anim";
import { animDurations } from "../../lib/durations";
import { useWidgetConfigValues } from "../widget-config";
import { listCountdowns, parseCalendarKey as parseKey } from "./calendar-shared";
import { CalendarCountdownBar } from "./calendar/CalendarCountdownBar";
import {
  SPLIT_LAYOUT_MIN_H,
  TL_HOUR_PX,
  TL_HOUR_PX_COMPACT,
  addDays,
  monthStart,
  sameDay,
  type ViewMode,
  type WeekStart
} from "./calendar/constants";
import { keyOf, ownMultiDaySpans, subscriptionSpans, weekOf } from "./calendar/grid";
import { useCalendarSources } from "./calendar/use-calendar-sources";
import { useCalendarEvents, type EventRef } from "./calendar/use-calendar-events";
import { DeleteSheet, UndoToast } from "./calendar/CalendarOverlays";
import { CalendarHeader } from "./calendar/CalendarHeader";
import { CalendarSearch } from "./calendar/CalendarSearch";
import { CalendarPicker } from "./calendar/CalendarPicker";
import { MonthGrid, WeekdayHeader, type MonthDisplay } from "./calendar/CalendarMonthView";
import { CalendarWeekView } from "./calendar/CalendarWeekView";
import { CalendarDayDetail, type QuickCreate } from "./calendar/CalendarDayDetail";

/** 焦点在可输入控件里时不响应单键快捷键。 */
const isTyping = (el: EventTarget | null) =>
  el instanceof HTMLElement && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));

/** 滚轮翻月：累计位移阈值 + 冷却，避免触控板惯性连翻。 */
const WHEEL_STEP = 60;
const WHEEL_COOLDOWN_MS = 380;

export function CalendarWidget({ instanceId }: { instanceId: string }) {
  const tr = useT();
  const { config, update: updateConfig } = useWidgetConfigValues(instanceId, "calendar");

  /* ---------- 配置 ---------- */
  const weekStart: WeekStart = config.firstDayOfWeek;
  const viewMode: ViewMode = config.viewMode;
  const compact = config.compact;
  const display: MonthDisplay = {
    weekStart,
    showLunar: config.showLunar,
    showSolarTerms: config.showSolarTerms,
    showHolidays: config.showHolidays,
    showRestMarks: config.showRestMarks,
    showMemorialMarks: config.showMemorialMarks,
    showEventDots: config.showEventDots,
    showWeekNumber: config.showWeekNumber,
    showCellEvents: config.showCellEvents && !compact
  };
  const icsUrl = config.icsUrl.trim();
  const icsEnabled = config.icsEnabled && /^https?:\/\//.test(icsUrl);
  const showTimetableCourses = config.showTimetableCourses;

  /* ---------- 时钟（30s 节拍：当前时刻线 + 跨零点刷新「今天」） ---------- */
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const id = window.setInterval(() => {
      const n = new Date();
      setNow((prev) => (prev.getHours() === n.getHours() && prev.getMinutes() === n.getMinutes() ? prev : n));
    }, 30_000);
    return () => window.clearInterval(id);
  }, []);
  const todayKey = keyOf(now);

  /* ---------- 导航状态 ---------- */
  const [view, setView] = useState(() => monthStart(new Date()));
  const [weekCursor, setWeekCursor] = useState(() => new Date());
  /* 选中日 = 高亮；矮卡下与 detailOpen 分离（方向键移焦 / 回到今天只改高亮）。 */
  const [selected, setSelected] = useState<string | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const [editing, setEditing] = useState<EventRef | null>(null);
  const [quick, setQuick] = useState<QuickCreate | null>(null);
  const [addNonce, setAddNonce] = useState(0);
  const [searchOpen, setSearchOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const pickerVisible = useDelayedUnmount(pickerOpen, Math.round(animDurations().fxMs));
  /* R10-P3：搜索浮层同样走延迟卸载——此前瞬间消失，与年月面板的淡出退场
     不一致（同位置、同入场动画的兄弟浮层，退场行为应对称）。 */
  const searchVisible = useDelayedUnmount(searchOpen, Math.round(animDurations().fxMs));
  /* 方向化动画：月格 / 周列表用 navDir，详情换天用 dayDir（-1 / 0 / 1）。 */
  const navDir = useRef(0);
  const dayDir = useRef(0);
  const year = view.getFullYear();
  const month = view.getMonth();

  const rootRef = useRef<HTMLDivElement>(null);
  const gridPaneRef = useRef<HTMLElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const searchTriggerRef = useRef<HTMLButtonElement>(null);

  /* ---------- 尺寸感知 ---------- */
  const [box, setBox] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const measure = () => setBox({ w: el.clientWidth, h: el.clientHeight });
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  /* 头部 + 模式条 + 表头 ≈ 128px，其余 6 行平分。 */
  const rowH = (box.h - 128) / 6;
  const gridDensity = box.w === 0 ? "compact" : rowH >= 56 ? "cozy" : rowH >= 42 ? "compact" : "micro";
  const weekRowH = (box.h - 96) / 7;
  const weekDensity = box.w === 0 ? "comfy" : weekRowH >= 64 ? "spacious" : weekRowH >= 42 ? "comfy" : "dense";
  const splitLayout = box.h >= SPLIT_LAYOUT_MIN_H || (box.w >= 720 && box.h >= 380);
  const wideSplit = box.w >= 720;
  const doubleColumns = box.w >= 500;
  const hourPx = compact || (box.h > 0 && box.h < 480) ? TL_HOUR_PX_COMPACT : TL_HOUR_PX;

  /* ---------- 数据 ---------- */
  const yearLo = Math.min(now.getFullYear(), year, weekCursor.getFullYear());
  const yearHi = Math.max(now.getFullYear(), year, weekCursor.getFullYear()) + 1;
  const sources = useCalendarSources({ icsEnabled, icsUrl, showTimetableCourses, yearLo, yearHi });
  const api = useCalendarEvents(instanceId, {
    autoRollover: config.autoRollover,
    todayKey,
    /* R10-P3：节假日远端数据到位后重建重复展开索引（workday 调休判定依赖
       远程缓存，冷缓存首启时索引会先按周一至五建好且不再刷新）。 */
    holVersion: sources.holVersion
  });
  const showCountdowns = config.showCountdowns;
  const countdowns = useMemo(
    () => (showCountdowns ? listCountdowns(api.events, todayKey).slice(0, 3) : []),
    [showCountdowns, api.events, todayKey]
  );
  const spans = useMemo(
    () => [...ownMultiDaySpans(api.events), ...subscriptionSpans(sources.icsEvents)],
    [api.events, sources.icsEvents]
  );
  const weekDays = useMemo(() => weekOf(weekCursor, weekStart), [weekCursor, weekStart]);
  const selectedDate = useMemo(() => (selected ? parseKey(selected) : null), [selected]);
  /* 详情数据引用稳定化（时间线 / 置顶区 useMemo 依赖它们）。 */
  const extOn = sources.day;
  const selectedExt = useMemo(() => (selectedDate ? extOn(selectedDate) : null), [selectedDate, extOn]);

  /* ---------- 导航动作 ---------- */
  const setMonthDir = (target: Date) => {
    const cur = year * 12 + month;
    const dst = target.getFullYear() * 12 + target.getMonth();
    navDir.current = dst === cur ? 0 : dst > cur ? 1 : -1;
  };
  const markDay = (key: string) => {
    dayDir.current = selected == null || key === selected ? 0 : key > selected ? 1 : -1;
    setSelected(key);
  };
  /** 选中并进入日详情（月格 / 周行 / 多日条 / 搜索结果 / 新建）。 */
  const openDay = (key: string) => {
    const d = parseKey(key);
    if (!d) return;
    setMonthDir(d);
    setView(monthStart(d));
    setWeekCursor(d);
    markDay(key);
    setDetailOpen(true);
    api.setDeleteMenu(null);
  };
  /** 详情内换天（前后一日 / 周条）：保持详情打开，编辑器草稿不动。 */
  const selectDetailDay = (d: Date) => {
    markDay(keyOf(d));
    setWeekCursor(d);
    setView(monthStart(d));
  };
  const closeDetail = () => setDetailOpen(false);
  const clearDetail = () => {
    setSelected(null);
    setDetailOpen(false);
  };
  const shift = (delta: number) => {
    navDir.current = delta >= 0 ? 1 : -1;
    /* R10-P3：分栏布局两侧同屏，翻月/滚轮只应浏览月份，不该连带关闭日详情
       （单页布局下翻月即离开，详情必须收）。 */
    if (!splitLayout) clearDetail();
    if (viewMode === "week") setWeekCursor((c) => addDays(c, delta * 7));
    else setView(new Date(year, month + delta, 1));
  };
  const goToday = () => {
    const n = new Date();
    setMonthDir(n);
    setView(monthStart(n));
    setWeekCursor(n);
    // 回位只改高亮、不打断浏览（详情保持关闭）。
    markDay(keyOf(n));
    setDetailOpen(false);
  };
  const jumpTo = (y: number, m: number) => {
    clearDetail();
    setMonthDir(new Date(y, m, 1));
    setView(new Date(y, m, 1));
    setWeekCursor(new Date(y, m, 1));
    setPickerOpen(false);
  };
  /** 月格键盘移焦：跨月时翻页，只改高亮不进详情。 */
  const moveFocus = (target: Date) => {
    const key = keyOf(target);
    if (target.getMonth() !== month || target.getFullYear() !== year) {
      setMonthDir(target);
      setView(monthStart(target));
    }
    markDay(key);
    /* R10-P3：双月视图下同一日期会在两幅网格各出现一次（一幅 in-month、
       一幅 adjacent），限定在主网格窗格内查询并优先非 adjacent 格——否则
       可能聚焦到 tabIndex=-1 的邻月格，键盘焦点视觉消失。 */
    requestAnimationFrame(() => {
      const pane = gridPaneRef.current;
      if (!pane) return;
      const el =
        pane.querySelector<HTMLElement>(`[data-cdate="${key}"]:not(.adjacent)`) ??
        pane.querySelector<HTMLElement>(`[data-cdate="${key}"]`);
      el?.focus();
    });
  };
  const startAdd = () => {
    const base = selectedDate ?? (year === now.getFullYear() && month === now.getMonth() ? now : view);
    openDay(keyOf(base));
    setEditing(null);
    setQuick(null);
    setAddNonce((n) => n + 1);
  };
  const changeMode = (m: ViewMode) => {
    navDir.current = 0;
    if (m === "week") {
      /* 切周保留上下文：选中日（须在浏览月内）> 今天（须在浏览月内）> 该月 1 号。 */
      const inMonth = (d: Date | null): d is Date => !!d && d.getFullYear() === year && d.getMonth() === month;
      setWeekCursor(inMonth(selectedDate) ? selectedDate : inMonth(now) ? now : new Date(year, month, 1));
    }
    setDetailOpen(false);
    updateConfig({ viewMode: m });
  };
  const toggleSearch = () => {
    setPickerOpen(false);
    setSearchOpen((v) => !v);
  };
  const closeSearch = useCallback(() => setSearchOpen(false), []);
  const closePicker = useCallback(() => setPickerOpen(false), []);
  const openMore = (e: React.MouseEvent) =>
    openContextMenu(e, [
      ...(icsEnabled
        ? [{ label: tr("刷新日历订阅"), icon: <RefreshCw size={13} />, onSelect: sources.refreshIcs }]
        : []),
      { label: tr("导入 .ics 文件"), icon: <Upload size={13} />, onSelect: () => fileRef.current?.click() },
      { label: tr("导出为 .ics"), icon: <Download size={13} />, onSelect: () => api.exportIcs(todayKey) }
    ]);

  /* ---------- 删除菜单：卡片外点击关闭 ---------- */
  const { deleteMenu, setDeleteMenu } = api;
  useEffect(() => {
    if (!deleteMenu) return;
    const onDown = (e: MouseEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setDeleteMenu(null);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [deleteMenu, setDeleteMenu]);

  /* ---------- 滚轮翻月（仅月 / 双月网格；网格本身不滚动） ---------- */
  const shiftRef = useRef(shift);
  shiftRef.current = shift;
  useEffect(() => {
    const el = gridPaneRef.current;
    if (!el || viewMode === "week") return;
    let acc = 0;
    let lastFlip = -Infinity;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      e.preventDefault();
      if (e.timeStamp - lastFlip < WHEEL_COOLDOWN_MS) return;
      acc += e.deltaMode === 1 ? e.deltaY * 20 : e.deltaY;
      if (Math.abs(acc) < WHEEL_STEP) return;
      shiftRef.current(acc > 0 ? 1 : -1);
      acc = 0;
      lastFlip = e.timeStamp;
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [viewMode, selected, detailOpen, splitLayout]);

  /* ---------- 卡片级快捷键 ---------- */
  const onRootKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.ctrlKey || e.metaKey || e.altKey || isTyping(e.target)) return;
    const k = e.key;
    if (k === "Escape") {
      if (deleteMenu) setDeleteMenu(null);
      else if (pickerOpen) setPickerOpen(false);
      // R10-P3：搜索浮层在 Esc 逐层关闭链里排 picker 之后（焦点在筛选按钮 /
      // 色板上按 Esc 时应先关搜索，而不是直接落到「关详情」）。
      else if (searchOpen) setSearchOpen(false);
      else if (editing || quick) {
        setEditing(null);
        setQuick(null);
      } else if (selected && (detailOpen || splitLayout)) {
        if (splitLayout) clearDetail();
        else closeDetail();
      } else return;
    } else if (k === "t" || k === "T") goToday();
    else if (k === "/") toggleSearch();
    else if (k === "n" || k === "N") startAdd();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };

  /* ---------- 组装 ---------- */
  const showDetail = !!selectedDate && !!selectedExt && (splitLayout || detailOpen);
  const showPrimary = !selected || !detailOpen || splitLayout;
  const isOnToday =
    viewMode === "week"
      ? weekDays.some((d) => sameDay(d, now))
      : year === now.getFullYear() && month === now.getMonth();
  const gridProps = {
    roomy: gridDensity === "cozy",
    dir: navDir.current,
    display,
    selected,
    todayKey,
    spans,
    ownOn: api.onDay,
    extOn: sources.day,
    onOpen: openDay,
    onMoveFocus: moveFocus
  };

  return (
    <div
      className={`widget-calendar${compact ? " compact" : ""} gd-${gridDensity} wd-${weekDensity} ${
        splitLayout ? "layout-split" : "layout-page"
      }${doubleColumns ? " double-cols" : ""}${wideSplit ? " wide-split" : ""}${showDetail ? " has-detail" : ""}`}
      ref={rootRef}
      onKeyDown={onRootKeyDown}
    >
      <CalendarHeader
        viewMode={viewMode}
        year={year}
        month={month}
        weekRange={[weekDays[0], weekDays[6]]}
        isOnToday={isOnToday}
        pickerOpen={pickerOpen}
        searchOpen={searchOpen}
        searchTriggerRef={searchTriggerRef}
        icsEnabled={icsEnabled}
        icsState={sources.icsState}
        importNotice={api.importNotice}
        onShift={shift}
        onToday={goToday}
        onTogglePicker={() => {
          setSearchOpen(false);
          setPickerOpen((v) => !v);
        }}
        onToggleSearch={toggleSearch}
        onAdd={startAdd}
        onMode={changeMode}
        onRefreshIcs={sources.refreshIcs}
        onMore={openMore}
      />
      <input
        ref={fileRef}
        type="file"
        accept=".ics,text/calendar"
        className="widget-cal-file"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void api.importIcs(f, yearLo, yearHi);
          e.target.value = "";
        }}
      />

      {searchVisible && (
        <CalendarSearch
          open={searchOpen}
          events={api.events}
          sources={sources}
          center={weekCursor}
          triggerRef={searchTriggerRef}
          onPick={openDay}
          onClose={closeSearch}
        />
      )}
      {pickerVisible && (
        <CalendarPicker open={pickerOpen} year={year} month={month} today={now} onJump={jumpTo} onClose={closePicker} />
      )}

      <div className="widget-cal-main">
        {showPrimary && viewMode === "week" && (
          <section className="widget-cal-page" key="week-page">
            <CalendarWeekView
              key={keyOf(weekDays[0])}
              days={weekDays}
              density={weekDensity}
              dir={navDir.current}
              display={display}
              selected={selected}
              todayKey={todayKey}
              ownOn={api.onDay}
              extOn={sources.day}
              onOpen={openDay}
            />
          </section>
        )}
        {showPrimary && viewMode !== "week" && (
          <section className="widget-cal-page" key="grid-page" ref={gridPaneRef}>
            {viewMode === "double" ? (
              <div className={`widget-cal-double${doubleColumns ? " cols" : " rows"}`}>
                {[0, 1].map((off) => {
                  const d0 = new Date(year, month + off, 1);
                  return (
                    <div className="widget-cal-double-month" key={off}>
                      <div className="widget-cal-double-label">
                        {d0.getMonth() + 1}
                        {tr("月")}
                        {off === 1 && d0.getMonth() === 0 ? ` ${d0.getFullYear()}` : ""}
                      </div>
                      <WeekdayHeader weekStart={weekStart} withNum={false} mini />
                      <MonthGrid
                        key={`${d0.getFullYear()}-${d0.getMonth()}`}
                        year={d0.getFullYear()}
                        month={d0.getMonth()}
                        mini
                        {...gridProps}
                      />
                    </div>
                  );
                })}
              </div>
            ) : (
              <>
                <WeekdayHeader weekStart={weekStart} withNum={display.showWeekNumber} />
                <MonthGrid key={`${year}-${month}`} year={year} month={month} mini={false} {...gridProps} />
              </>
            )}
          </section>
        )}
        {showDetail && (
          <section key="detail">
            <CalendarDayDetail
              date={selectedDate}
              split={splitLayout}
              dir={dayDir.current}
              display={display}
              weekStart={weekStart}
              todayKey={todayKey}
              now={now}
              hourPx={hourPx}
              holVersion={sources.holVersion}
              own={api.onDay(selectedDate)}
              ext={selectedExt}
              api={api}
              editing={editing}
              quick={quick}
              addNonce={addNonce}
              onSelectDay={selectDetailDay}
              onBack={closeDetail}
              onClose={clearDetail}
              onAdd={() => {
                setEditing(null);
                setQuick(null);
                setAddNonce((n) => n + 1);
              }}
              onEdit={setEditing}
              onQuick={setQuick}
              onToggleTask={sources.toggleTask}
            />
          </section>
        )}
      </div>
      {countdowns.length > 0 && <CalendarCountdownBar items={countdowns} onOpen={openDay} />}
      {/* R10-P2-4：删除确认与撤销条挂在壳层（不再随日详情换天 / 关闭卸载）。
          分页布局按 Esc 关详情时，5s 撤销窗内仍可点「撤销」——挂在详情区里
          会当场消失，撤销永久不可达。 */}
      {deleteMenu && <DeleteSheet menu={deleteMenu} api={api} />}
      <UndoToast api={api} />
    </div>
  );
}
