/**
 * 今日概览小组件：聚合今日任务/截止/课程/习惯打卡的统一面板，
 * 60s 低频刷新派生数据，点击条目跳转对应小组件。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlarmClock,
  CalendarCheck2,
  CheckCircle2,
  CalendarDays,
  Flame,
  ListTodo,
  Plus,
  Repeat,
  Timer,
  Zap
} from "lucide-react";
import { useAppStore } from "../../store/app-store";
import { useHabitsStore, habitTodayKey, habitWeekStart, habitWeekCount } from "../../store/habits-store";
import { useSettingsStore } from "../../store/settings-store";
import { useT } from "../../i18n-lite";
import { useWidgetConfigValues } from "../widget-config";
import { loadWidgetConfig, CHANGE_EVENT } from "../widget-config";
import { useWidgetStore } from "../widget-store";
import { sanitizeTimetableData, sessionsInWeek, weekNumberFor, type TimetableData } from "../timetable";
import { listLiveInstanceIdsOfType } from "../calendar-reminders";
import { useSafeTimeout } from "../../lib/use-safe-timeout";
import { useNow } from "../../lib/use-now";
import { splitSessionsByDay, todayTotals } from "../../domain/analytics";
import { deadlineDueBadge } from "./task-overview-shared";
import { listCalendarEventsOnDayAcrossInstances } from "./calendar-shared";
import { fetchJsonShared, weatherIcon, weatherTodayBriefUrl } from "./weather-shared";
import { writeCurrentWeatherSlot } from "./weather-cache";
import { useWeatherSlot } from "./use-weather-slot";

const WEEKDAY_CN = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

/* W-042 复用天气组件的缓存槽（槽位解析 / 新鲜度 / 补拉节奏都在 use-weather-slot，
   与卡片、天气站、磁贴同一份实现）。 */
type WeatherSlotBrief = {
  weather?: { temperature?: number; weathercode?: number };
  forecast?: { temperature_2m_max?: number[]; temperature_2m_min?: number[] } | null;
};

/** W-040 按时段问候语。 */
function greetingByHour(hour: number): string {
  if (hour >= 5 && hour < 11) return "早上好";
  if (hour >= 11 && hour < 13) return "中午好";
  if (hour >= 13 && hour < 18) return "下午好";
  if (hour >= 18 && hour < 23) return "晚上好";
  return "夜深了";
}

/** F5 今日概览：聚合"今日课程 + 待办 + 截止日期 + 天气"，一屏掌握。 */
export function TodayOverviewWidget({ instanceId }: { instanceId: string }) {
  const tr = useT();
  const safeTimeout = useSafeTimeout();
  const tasks = useAppStore((s) => s.tasks);
  const deadlines = useAppStore((s) => s.deadlines);
  const sessions = useAppStore((s) => s.sessions);
  const addTask = useAppStore((s) => s.addTask);
  const toggleTask = useAppStore((s) => s.toggleTask);
  const habits = useHabitsStore((s) => s.habits);
  const toggleHabit = useHabitsStore((s) => s.toggleHabit);
  /* F4-01：课表可能在**别的视图**里。`s.instances` 只是活动视图的实例表
     （setActiveView 整体替换），此前只认它 → 课表放在 home、今日概览放在
     work 时恒显「今天没有课」。这里只订阅一个跨视图布局签名当失效信号
     （字符串比较，避免任何布局/z 序变化都触发下方配置 JSON.parse），真正
     的取值在下面的 memo 里经 listLiveInstanceIdsOfType 逐视图读配置。 */
  const layoutSig = useWidgetStore((s) =>
    [
      s.activeView,
      ...s.instances.map((i) => `${i.id}:${i.type}`),
      ...s.views.map((v) => v.id),
      s.trash?.length ?? 0
    ].join("|")
  );
  const { config } = useWidgetConfigValues(instanceId, "todayoverview");
  const showTasks = config.showTasks;
  const showDeadlines = config.showDeadlines;
  const showWeather = config.showWeather;
  const showTimetable = config.showTimetable;
  /* W-038 今日专注统计开关；W-040 问候语开关与自定义文本；W-041 各区块条数上限。 */
  const showFocus = config.showFocus;
  const showGreeting = config.showGreeting;
  const customGreeting = config.greeting.trim();
  const maxTasks = config.maxTasks;
  const maxCourses = config.maxCourses;
  const maxDeadlines = config.maxDeadlines;
  /* 今日日程（跨实例聚合日历事件）：补齐「今天的事」口径——待办/DDL/习惯
     都是全局数据，日历事件按实例分键，此前进不了今日概览。 */
  const showEvents = config.showEvents;
  const maxEvents = config.maxEvents;

  /* 跨零点后标题日期/问候/今日课程/习惯键/专注统计跟随真实日期：此前
     useMemo(() => new Date(), []) 把日期冻结在挂载时刻，常驻桌面跨天即
     陈旧（TimetableWidget 的同类问题已改 useNow，对齐）。共享低频 ticker，
     60s 粒度足够（仅日期边界需要变化）。 */
  const today = useNow(60_000);
  const todayDay = ((today.getDay() + 6) % 7) + 1; // 1=周一…7=周日

  /* ---- 今日课程：从画布上任一"课程表"小组件的配置读取最新数据 ----
     课表导入 / 编辑只改课表小组件自己的配置（instances 不变），必须同时
     订阅配置变更事件，否则"今日课程"要等画布重建才刷新。 */
  const [cfgVersion, setCfgVersion] = useState(0);
  useEffect(() => {
    const onChanged = () => setCfgVersion((v) => v + 1);
    window.addEventListener(CHANGE_EVENT, onChanged);
    return () => window.removeEventListener(CHANGE_EVENT, onChanged);
  }, []);

  const timetableData = useMemo(() => {
    /* F4-01：跨视图取课表——活动视图的实例优先，其后按视图表顺序；取第一份
       **有课程数据**的配置（空课表继续往后找），都空时退回第一份能读出的。
       不做多实例合并：同一份课表被复制成两张卡时会重复列出同一节课，而
       「今日日程」的跨实例聚合靠事件 id 天然去重，口径不同。 */
    let fallback: TimetableData | null = null;
    for (const id of listLiveInstanceIdsOfType("timetable")) {
      const data = sanitizeTimetableData(loadWidgetConfig(id).data);
      if (!data) continue;
      if (data.sessions.length > 0) return data;
      fallback ??= data;
    }
    return fallback;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- cfgVersion / layoutSig 是刻意引入的失效信号
  }, [cfgVersion, layoutSig]);

  const todaySessions = useMemo(() => {
    if (!timetableData) return [];
    /* 周号用 weekNumberFor 的 `clamp: false`（不钳制）口径：钳制会把学期前/后
       压进 [1,totalWeeks]，寒暑假显示第 1 周的课为「今日课程」。越界在此拒绝
       ——与 timetable-extras.sessionsOnDate / 上课提醒同源（曾各自实现一份
       含 DST round 修正的周号计算）。 */
    const week = weekNumberFor(today, timetableData.semesterStart, { clamp: false });
    if (week === null || week < 1 || week > timetableData.totalWeeks) return [];
    return sessionsInWeek(timetableData.sessions, week).filter((s) => s.day === todayDay);
  }, [timetableData, today, todayDay]);

  /* ---- 今日待办（未完成） ---- */
  // 与 TodoMini「今日剩余」同口径：无截止或截止不晚于今日日末才算今日待办，
  // 未来截止的任务不混入（此前全量计数，两处数字对不上）。
  const pendingTasks = useMemo(() => {
    const dayEnd = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1).getTime();
    return tasks.filter((t) => {
      if (t.completed) return false;
      if (!t.dueAt) return true;
      const due = new Date(t.dueAt).getTime();
      return Number.isNaN(due) || due < dayEnd;
    });
  }, [tasks, today]);

  /* ---- 今日习惯（置顶优先） ---- */
  const todayKeyStr = habitTodayKey();
  const todayHabits = useMemo(() => [...habits.filter((h) => h.pinned), ...habits.filter((h) => !h.pinned)], [habits]);
  const doneHabitCount = useMemo(() => habits.filter((h) => h.done[todayKeyStr]).length, [habits, todayKeyStr]);

  /* W-039 快捷添加：回车即入列，复用 addTask。 */
  const [quickTitle, setQuickTitle] = useState("");
  const submitQuick = () => {
    const title = quickTitle.trim();
    if (!title) return;
    addTask(title);
    setQuickTitle("");
  };

  // 统计日界（0/2/4）：今日专注的归日口径与统计/番茄钟面板共用。
  const vmHour = useSettingsStore((s) => s.extra.virtualMidnightHour ?? 0);

  /* W-038 今日专注：当天专注段的轮数与总时长。F-3：与统计/番茄钟面板同
     口径——先按虚拟午夜切分、按**片起始**的虚拟日归属（秒数按片分摊，
     尊重统计日界 0/2/4；此前对原始会话整段归起始日，跨午夜段在三个组件
     算出不同的「今天」）；轮数仅计完成片（splitSessionsByDay 已把非首片
     completed 置 false，与 SQL 聚合的首片口径一致，A-36）；分钟为实际净
     专注时长（含未完成段）。 */
  const focusStats = useMemo(() => {
    // 跨午夜段先按统计日界切片（splitSessionsByDay 会把非首片的 completed
    // 置 false），再交给 domain 的唯一今日口径——与番茄钟 / 统计面板同源。
    const totals = todayTotals(splitSessionsByDay(sessions, vmHour), today, vmHour);
    return { rounds: totals.count, minutes: totals.minutes };
  }, [sessions, today, vmHour]);

  /* #105 勾选完成后行退场：被移除的待办保留 240ms 播收拢淡出，后续行随收拢平滑上移 */
  const [closingTaskIds, setClosingTaskIds] = useState<string[]>([]);
  const prevPendingRef = useRef<string[]>([]);
  useEffect(() => {
    const cur = pendingTasks.map((t) => t.id);
    const prev = prevPendingRef.current;
    const gone = prev.filter((id) => !cur.includes(id));
    prevPendingRef.current = cur;
    if (gone.length) {
      setClosingTaskIds((old) => [...new Set([...old, ...gone])]);
      safeTimeout(() => {
        setClosingTaskIds((old) => old.filter((id) => cur.includes(id)));
      }, 250);
    }
  }, [pendingTasks, safeTimeout]);
  const closingTasks = useMemo(
    () =>
      closingTaskIds.map((id) => tasks.find((t) => t.id === id)).filter((t): t is NonNullable<typeof t> => Boolean(t)),
    [closingTaskIds, tasks]
  );

  /* ---- 今日日程（全部日历实例，含重复规则展开）----
     刷新信号：挂载 / 跨天（today）/ 同窗日历编辑（focus-desk:calendar-changed）
     / 组件配置变化（cfgVersion）。 */
  const [calVersion, setCalVersion] = useState(0);
  useEffect(() => {
    const onChanged = () => setCalVersion((v) => v + 1);
    window.addEventListener("focus-desk:calendar-changed", onChanged);
    return () => window.removeEventListener("focus-desk:calendar-changed", onChanged);
  }, []);
  const todayEvents = useMemo(
    () => listCalendarEventsOnDayAcrossInstances(today).slice(0, maxEvents),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- calVersion/cfgVersion 是刻意引入的失效信号
    [today, maxEvents, calVersion, cfgVersion]
  );

  /* ---- 今日 / 临期截止日期 ---- */
  /* P2-31：24h 窗口必须随时间推进——`now` 取自 memo 执行时刻，此前依赖只有
     deadlines / maxDeadlines，30 小时外到期的 DDL 进入窗口后也不会出现（要等
     用户改动任意 DDL）。用 60s ticker 的 `today` 刻度作依赖，窗口每拍重算一次。 */
  const todayMs = today.getTime();
  const todayDeadlines = useMemo(() => {
    return deadlines
      .filter((d) => !d.completed)
      .map((d) => ({ d, dueMs: new Date(d.dueAt).getTime() }))
      .filter((x) => Number.isFinite(x.dueMs))
      .sort((a, b) => a.dueMs - b.dueMs)
      .filter((x) => x.dueMs <= todayMs + 24 * 60 * 60 * 1000) // 已到期或 24h 内
      .slice(0, maxDeadlines);
  }, [deadlines, maxDeadlines, todayMs]);

  /* ---- 今日天气（W-042 读天气共享槽；缓存缺失或超过 1h 未更新时后台补拉） ---- */
  const lat = useSettingsStore((s) => s.extra.weatherLat);
  const lon = useSettingsStore((s) => s.extra.weatherLon);
  const city = useSettingsStore((s) => s.extra.weatherCity);
  /* 卡片在运行时槽位恒新鲜，本组件不发包；卡片不在（如只放了今日概览）时超 1h
     视为过期→后台补拉一次（期间继续显示旧值），失败退避 5min（hook 默认）。
     读槽 / 新鲜度 / 补拉 / 跨窗订阅都在 use-weather-slot，这里只提供「怎么拉」。 */
  const weatherSlot = useWeatherSlot<WeatherSlotBrief>({
    lat,
    lon,
    refreshMs: 60 * 60 * 1000,
    requestKey: "brief",
    enabled: showWeather,
    fetcher: async ({ lat: fLat, lon: fLon, signal }) => {
      const data = await fetchJsonShared<{
        current_weather?: { temperature?: number; weathercode?: number; windspeed?: number };
        daily?: {
          time?: string[];
          weathercode?: number[];
          temperature_2m_max?: number[];
          temperature_2m_min?: number[];
        };
      }>(
        // P3-37：URL 收敛到 weather-shared（参数即共享槽的合并键，别再手拼）。
        weatherTodayBriefUrl(fLat, fLon),
        { retries: 1, signal }
      );
      if (data?.current_weather?.temperature == null) return;
      const code = data.current_weather.weathercode ?? 0;
      const d = data.daily;
      // 回写共享槽：同坐标的天气磁贴 / 天气站可直接复用；带上当日 hi/lo
      // 的最小预报面，卡片不在运行时高低温不再停留旧值。
      // FW2-01：这里只有 1 天预报（forecast_days=1），writeCurrentWeatherSlot
      // 会按日合并进槽位已有的多天预报，卡片写的 5 天面不会被整块覆盖。
      writeCurrentWeatherSlot(
        fLat,
        fLon,
        {
          temperature: data.current_weather.temperature,
          weathercode: code,
          windspeed: data.current_weather.windspeed ?? 0
        },
        d?.time && d.time.length > 0
          ? {
              forecast: {
                time: d.time,
                weathercode: d.weathercode ?? [],
                temperature_2m_max: d.temperature_2m_max ?? [],
                temperature_2m_min: d.temperature_2m_min ?? []
              }
            }
          : undefined
      );
    }
  });
  /* 展示面从槽位记录派生：data 身份只在缓存内容变化时才变，投影对象同理——
     不会因为每拍重读而让整卡每分钟重渲（原先靠逐字段比较手写这层稳定）。 */
  const weather = useMemo(() => {
    const w = weatherSlot.data?.weather;
    if (!w || w.temperature == null) return null;
    return {
      temp: w.temperature,
      code: w.weathercode ?? 0,
      hi: weatherSlot.data?.forecast?.temperature_2m_max?.[0] ?? null,
      lo: weatherSlot.data?.forecast?.temperature_2m_min?.[0] ?? null
    };
  }, [weatherSlot.data]);

  const WIcon = weather ? weatherIcon(weather.code) : null;
  const doneCount = tasks.filter((t) => t.completed).length;
  const greeting = customGreeting || tr(greetingByHour(today.getHours()));

  return (
    <div className="today-overview">
      {/* 日期标题 */}
      <div className="today-overview-head">
        <div className="today-overview-date">
          <strong>
            {/* Q-29（第四轮审查修复）：日期整句走 tr() 模板键（此前裸拼
                「{m}月{d}日」落在 i18n 门禁盲区，英文模式仍显示中文）。 */}
            {tr("{m} 月 {d} 日", { m: today.getMonth() + 1, d: today.getDate() })}
          </strong>
          <span>{tr(WEEKDAY_CN[today.getDay()])}</span>
        </div>
        {showWeather && weather && WIcon && (
          <div className="today-overview-weather" title={tr("今日高 / 低温")}>
            <WIcon size={18} />
            <span>{Math.round(weather.temp)}°</span>
            {weather.hi != null && weather.lo != null && (
              <em className="today-overview-hilo">
                {Math.round(weather.hi)}°/{Math.round(weather.lo)}°
              </em>
            )}
            {city && <em>{tr(city)}</em>}
          </div>
        )}
      </div>

      {/* W-040 问候语 */}
      {showGreeting && <div className="today-overview-greeting">{greeting}</div>}

      {/* W-038 今日专注统计 */}
      {showFocus && (
        <section className="today-overview-block today-overview-focus">
          <div className="today-overview-block-head">
            <span className="today-overview-block-title">
              <Flame size={13} /> {tr("今日专注")}
            </span>
            <span className="today-overview-block-meta" key={focusStats.rounds}>
              {focusStats.rounds} {tr("轮")} · {focusStats.minutes} {tr("分钟")}
            </span>
          </div>
        </section>
      )}

      {/* 待办进度 */}
      {showTasks && (
        <section className="today-overview-block">
          <div className="today-overview-block-head">
            <span className="today-overview-block-title">
              <ListTodo size={13} /> {tr("今日待办")}
            </span>
            <span className="today-overview-block-meta" key={doneCount}>
              {doneCount}/{tasks.length} ·{" "}
              {pendingTasks.length === 0 ? tr("全部完成") : tr("剩余 {n} 项", { n: pendingTasks.length })}
            </span>
          </div>
          <div className="today-overview-tasks">
            {pendingTasks.length === 0 && closingTasks.length === 0 ? (
              <span className="today-overview-empty">{tr("没有未完成任务")}</span>
            ) : (
              <>
                {pendingTasks.slice(0, maxTasks).map((t, i) => (
                  <div className="today-overview-task" key={t.id} style={{ ["--sti" as string]: i }}>
                    {/* W-037 行内勾选：概览里直接完成待办 */}
                    <button
                      className="today-overview-check"
                      onClick={() => toggleTask(t.id)}
                      aria-label={tr("完成待办")}
                      aria-pressed={t.completed}
                      title={tr("完成待办")}
                      data-interactive
                    />
                    <span className="today-overview-task-title">{t.title}</span>
                  </div>
                ))}
                {/* #105 退场帧：勾选完成的行收拢淡出，后续行随高度收拢平滑上移 */}
                {closingTasks.map((t) => (
                  <div className="today-overview-task is-closing" key={`closing-${t.id}`}>
                    <CheckCircle2 size={13} className="today-overview-dot" />
                    <span className="today-overview-task-title">{t.title}</span>
                  </div>
                ))}
                {pendingTasks.length > maxTasks && (
                  <span className="today-overview-empty">
                    {tr("还有 {n} 项未显示", { n: pendingTasks.length - maxTasks })}
                  </span>
                )}
              </>
            )}
          </div>
          {/* W-039 快捷添加待办 */}
          <div className="today-overview-quickadd">
            <input
              value={quickTitle}
              onChange={(e) => setQuickTitle(e.target.value)}
              /* Q-6（第四轮审查修复）：IME 组合期 Enter（确认候选词）不当作提交。 */
              onKeyDown={(e) => e.key === "Enter" && !e.nativeEvent.isComposing && submitQuick()}
              placeholder={tr("快速添加待办…")}
              data-interactive
            />
            <button onClick={submitQuick} aria-label={tr("添加待办")} data-interactive>
              <Plus size={13} />
            </button>
          </div>
        </section>
      )}

      {/* 今日习惯 */}
      {habits.length > 0 && (
        <section className="today-overview-block">
          <div className="today-overview-block-head">
            <span className="today-overview-block-title">
              <Repeat size={13} /> {tr("今日习惯")}
            </span>
            <span className="today-overview-block-meta" key={doneHabitCount}>
              {doneHabitCount}/{habits.length}
            </span>
          </div>
          <div className="today-overview-tasks">
            {todayHabits.slice(0, maxTasks).map((h, i) => {
              const done = !!h.done[todayKeyStr];
              const perWeek = h.perWeek ?? 0;
              const weekNow = perWeek > 0 ? habitWeekCount(h, habitWeekStart(new Date())) : 0;
              return (
                <div className="today-overview-task" key={h.id} style={{ ["--sti" as string]: i }}>
                  <button
                    className={`today-overview-check${done ? " done" : ""}`}
                    onClick={() => toggleHabit(h.id, todayKeyStr)}
                    aria-label={done ? tr("取消打卡") : tr("打卡")}
                    aria-pressed={done}
                    title={done ? tr("取消打卡") : tr("打卡")}
                    data-interactive
                  />
                  <span className={`today-overview-task-title${done ? " done" : ""}`}>{h.name}</span>
                  {perWeek > 0 && (
                    <span className="today-overview-task-extra">
                      {weekNow}/{perWeek} {tr("次")}
                    </span>
                  )}
                </div>
              );
            })}
            {todayHabits.length > maxTasks && (
              <span className="today-overview-empty">
                {tr("还有 {n} 项未显示", { n: todayHabits.length - maxTasks })}
              </span>
            )}
          </div>
        </section>
      )}

      {/* 今日课程 */}
      {showTimetable && (
        <section className="today-overview-block">
          <div className="today-overview-block-head">
            <span className="today-overview-block-title">
              <CalendarCheck2 size={13} /> {tr("今日课程")}
            </span>
            <span className="today-overview-block-meta" key={todaySessions.length}>
              {todaySessions.length} {tr("节")}
            </span>
          </div>
          <div className="today-overview-tasks">
            {todaySessions.length === 0 ? (
              <span className="today-overview-empty">{tr("今天没有课")}</span>
            ) : (
              todaySessions.slice(0, maxCourses).map((s, i) => (
                <div className="today-overview-task" key={s.id} style={{ ["--sti" as string]: i }}>
                  <Timer size={13} className="today-overview-dot" />
                  <span className="today-overview-task-title">{s.name}</span>
                  <span className="today-overview-task-extra">
                    {/* Q-29（第四轮审查修复）：节次复用课表词典既有键
                        「第 {n} 节」「第 {a}-{b} 节」（模板字符串直拼落在
                        i18n 门禁盲区，英文模式仍显示中文）。 */}
                    {s.startSection === s.endSection
                      ? tr("第 {n} 节", { n: s.startSection })
                      : tr("第 {a}-{b} 节", { a: s.startSection, b: s.endSection })}
                    {s.location ? ` · ${s.location}` : ""}
                  </span>
                </div>
              ))
            )}
          </div>
        </section>
      )}

      {/* 今日日程（跨实例日历聚合） */}
      {showEvents && (
        <section className="today-overview-block">
          <div className="today-overview-block-head">
            <span className="today-overview-block-title">
              <CalendarDays size={13} /> {tr("今日日程")}
            </span>
            <span className="today-overview-block-meta" key={todayEvents.length}>
              {todayEvents.length} {tr("项")}
            </span>
          </div>
          <div className="today-overview-tasks">
            {todayEvents.length === 0 ? (
              <span className="today-overview-empty">{tr("今天没有日程")}</span>
            ) : (
              todayEvents.map(({ event }, i) => (
                <div className="today-overview-task" key={`${event.id}-${i}`} style={{ ["--sti" as string]: i }}>
                  <CalendarDays
                    size={13}
                    className="today-overview-dot"
                    style={event.color ? { color: event.color } : undefined}
                  />
                  <span className="today-overview-task-title">{event.text}</span>
                  <span className="today-overview-task-extra">
                    {event.time ? (event.endTime ? `${event.time}–${event.endTime}` : event.time) : tr("全天")}
                  </span>
                </div>
              ))
            )}
          </div>
        </section>
      )}
      {/* 截止日期 */}
      {showDeadlines && (
        <section className="today-overview-block">
          <div className="today-overview-block-head">
            <span className="today-overview-block-title">
              <AlarmClock size={13} /> {tr("截止日期")}
            </span>
          </div>
          <div className="today-overview-tasks">
            {todayDeadlines.length === 0 ? (
              <span className="today-overview-empty">{tr("24h 内无截止任务")}</span>
            ) : (
              todayDeadlines.map(({ d, dueMs }, i) => {
                /* 日界 / 逾期 / 文案与任务看板共用 task-overview-shared：
                   23:00 输入「3小时后」（次日 02:00 到期）在 24h 窗口内，
                   按日历日翻「明天」而不是纯时长差。 */
                const { overdue, label } = deadlineDueBadge(dueMs, todayMs, tr);
                return (
                  <div
                    className={`today-overview-task${overdue ? " overdue" : ""}`}
                    key={d.id}
                    style={{ ["--sti" as string]: i }}
                  >
                    <Zap size={13} className="today-overview-dot" />
                    <span className="today-overview-task-title">{d.title}</span>
                    <span className="today-overview-task-extra">{label}</span>
                  </div>
                );
              })
            )}
          </div>
        </section>
      )}
    </div>
  );
}
