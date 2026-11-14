/**
 * 日历事件提醒 + 上课提醒（主窗单驱动）：提醒扫描此前挂在 CalendarWidget /
 * TimetableWidget 组件的 useEffect 上——删除小组件/所在视图未挂载即全员
 * 停摆（设置提醒的事件静默不响）。参照 habit-reminders 的「仅主窗口调度」
 * 模式收敛到 App 级，组件只负责展示与编辑。
 *
 * 补发语义：到点窗口为 [开始−提醒, 开始+15 分钟]。睡眠/晚启动错过到点时刻
 * 仍在窗口内时补发一次；免打扰期内不发送也**不标记**（markReminded 留待
 * DND 结束后的下一轮），避免提醒被吞后永久丢失。
 */
import { startReminderLoop } from "../lib/notify/reminder-loop";
import { useEffect } from "react";
import { sourceNotify } from "../lib/notifications";
import { shouldFireNow } from "../lib/notify/reminder-loop";
import { markReminded } from "../lib/remind-dedupe";
import {
  CAL_REMIND_KEY_PREFIX,
  TT_REMIND_KEY_PREFIX as TIMETABLE_REMINDER_KEY_PREFIX,
  WIDGET_CONFIG_KEY_PREFIX,
  calRemindKey
} from "../lib/storage-keys";
import { t } from "../i18n-lite";
import {
  calendarDateKey,
  hhmmToMin,
  isDoneOn,
  listCalendarEventsOnDayAcrossInstances
} from "./widgets/calendar-shared";
import { loadWidgetConfig } from "./widget-config";
import { useWidgetStore } from "./widget-store";
import {
  ALL_VIEWS,
  listLiveInstanceIdsOfType as sharedListLiveIdsOfType,
  liveInstanceIds
} from "./store/live-instances";
import { activeProfileIdOf, loadProfiles, toISODate } from "./timetable";
import { todayClassSlots } from "./timetable-extras";
import { resolveSectionTimes } from "./timetable-clock";

/** 扫描间隔（沿用组件期 30s 粒度）。 */
const CALENDAR_REMINDER_SCAN_MS = 30_000;

/** 事件开始后仍允许补发的窗口（分钟）。 */
const CALENDAR_REMINDER_GRACE_MIN = 15;

/** 单轮扫描：当天带提醒的事件到点推送一次（跨实例；去重键按天）。返回发出条数（测试用）。 */
export function scanCalendarReminders(now = new Date()): number {
  const key = calendarDateKey(now.getFullYear(), now.getMonth(), now.getDate());
  const nowMin = now.getHours() * 60 + now.getMinutes();
  let sent = 0;
  /* P2-27：日历事件按 `focus-desk.calendar.<instanceId>.v1` 键囤着，删除实例
     只是进回收站、数据桶要到 purge 才清；套用模板 / 导入布局这类整表替换更是
     直接把实例抹掉而不清桶。只按键枚举会让「画布上早已不存在」的日历继续弹
     提醒（最长 30 天，用户没有任何关掉入口）。与课表同口径按存活实例过滤：
     回收站中的实例仍算存活（可恢复，提醒照旧），从此处彻底消失后才静默。 */
  const live = liveWidgetInstances();
  for (const { instanceId, event } of listCalendarEventsOnDayAcrossInstances(now)) {
    if (!live.has(instanceId)) continue;
    if (!event.time || event.remind <= 0 || isDoneOn(event, key)) continue;
    const startMin = hhmmToMin(event.time);
    if (startMin == null) continue;
    const fireAt = Math.max(0, startMin - event.remind);
    // 窗口 [fireAt, 开始+宽限]：早于 fireAt 未到点；晚于宽限线视为已错过放弃。
    if (nowMin < fireAt || nowMin > startMin + CALENDAR_REMINDER_GRACE_MIN) continue;
    // DND：不发送也不标记，下一轮（≤30s）在 DND 结束后补发。
    if (!shouldFireNow()) break;
    if (!markReminded(calRemindKey(instanceId, event.id, key), CAL_REMIND_KEY_PREFIX, key)) continue;
    const body = event.time + " " + event.text + (event.location ? ` · ${event.location}` : "");
    void sourceNotify("calendar", t("日历提醒"), body);
    sent++;
  }
  return sent;
}

/**
 * 启动周期扫描（仅主窗口调用一次，D-1 单驱动原则）。首轮立即扫描一次
 * （P3-22：与课表侧 `TimetableReminderHost` 的 `tick()` 对齐）——启动 / 系统
 * 唤醒回来后不必空等一个 30s 周期才补发错过的提醒。文档隐藏时跳过当轮
 * （回来首轮立即补上），返回停止函数。
 */
export function startCalendarReminderScheduler(): () => void {
  /* R2-9：节拍 / 隐藏门 / 首轮补扫统一走 startReminderLoop。 */
  return startReminderLoop({ scan: scanCalendarReminders, everyMs: CALENDAR_REMINDER_SCAN_MS });
}

/* ------------------------------------------------------------------ */
/* 上课提醒（FW1-02）：同样收敛为主窗单驱动                            */
/* ------------------------------------------------------------------ */

/** 上课提醒扫描间隔（沿用组件期 30s 节拍）。 */
const TIMETABLE_REMINDER_SCAN_MS = 30_000;
/** 开课前提前量（分钟）：该窗口内推送一次。 */
const TIMETABLE_REMINDER_LEAD_MIN = 30;
/** 已开课补发窗口（分钟）：睡眠/关机期间错过的当节仍补发。 */
const TIMETABLE_REMINDER_GRACE_MIN = 45;

/** 扫描全部课表实例（带课表数据的 widget-config）并推送
 * 到点的上课提醒。返回本轮发出条数（测试用）。
 *
 * FW1-02：驱动此前是 TimetableWidget 组件内的 30s effect——切视图会整体替换
 * 实例并卸载组件，没有课表卡片的视图/时段里提醒整段静默（恢复后过期提醒也
 * 不补发）。这里改为不依赖任何组件实例的纯函数，由 App 级 Host 单驱动：
 * 课表数据本来就在 localStorage 配置里，组件是否挂载无关。
 *
 * 去重键与组件期完全一致（`focus-desk.tt-remind.<sessionId>.<yyyy-mm-dd>`），
 * 因此升级不会重发当天已发过的提醒，两个窗口同时扫描也只会发一次。
 *
 * @param now - 参照时刻（测试注入）。
 * @returns 本轮实际发出的通知条数。
 */
export function scanTimetableReminders(now = new Date()): number {
  const today = toISODate(now);
  const nowMin = now.getHours() * 60 + now.getMinutes();
  let sent = 0;
  /* P2-19（FW1-02 修复不完整）：扫描前按**存活实例**过滤。`removeWidget` 要到
     purge 才删配置，所以被删掉的课表在回收站留存的 30 天里仍会每天提醒——用户
     删了卡却关不掉提醒。存活口径见 liveWidgetInstances（跨视图布局 ∪ 回收站），
     彻底删除后才真正从扫描里消失。
     P1-05：此前只认**活动视图**的内存实例（`st.instances` 由 setActiveView 整体
     替换），课表在别的视图里时被判死——切到另一视图后当天全部上课提醒静默
     失效。现在逐视图枚举持久化布局（在途防抖快照优先），与侧栏 / 日历同步同
     口径。 */
  const live = liveWidgetInstances();
  for (const { instanceId, config } of listTimetableConfigs()) {
    if (!live.has(instanceId)) continue;
    // 用户关掉该实例的「上课提醒」开关即整体跳过（与组件期同口径）。
    if (config.classReminder === false) continue;
    const profiles = loadProfiles(config);
    const active = profiles.find((p) => p.id === activeProfileIdOf(config, profiles)) ?? profiles[0];
    const data = active?.data ?? null;
    if (!data || data.sessions.length === 0) continue;
    /* 节次起止与周视图 / 日历同步 / ICS 同源（resolveSectionTimes）：此前这里
       另写一份「结束表为空则整体 +45」的回退，部分填写的结束时间在提醒里
       被忽略，导致提醒时刻与卡片显示不一致。 */
    const { starts, ends } = resolveSectionTimes({
      sectionTimes: config.sectionTimes,
      sectionTimesEnd: config.sectionTimesEnd
    });
    const slots = todayClassSlots(data, starts, ends, now);
    /* P3：候选按「下一节优先、同槽稳定序」排好**逐个**尝试。此前是两个
       `slots.find` 单候选：同槽两门课（同 day/startSection、不同 session id）
       永远取同一节，markReminded 失败（该节当天已报过）后直接 continue，
       第二节当天永不提醒。现在已报过的候选被去重键自然跳过，第一个标记成功
       的即报即停——每实例每轮仍只报一条，第二节留给下一轮（≤30s）补报。
       slots 已按 startMin 升序（todayClassSlots 内 sort，稳定），「下一节」
       段整体优先于「已开课宽限」段，同槽内保持 sessions 原序。 */
    const candidates = [
      ...slots.filter((s) => s.startMin > nowMin && s.startMin - nowMin <= TIMETABLE_REMINDER_LEAD_MIN),
      ...slots.filter((s) => s.startMin <= nowMin && nowMin - s.startMin <= TIMETABLE_REMINDER_GRACE_MIN)
    ];
    if (candidates.length === 0) continue;
    // DND：不发送也不标记，留待 DND 结束后的下一轮（≤30s）补发。
    if (!shouldFireNow()) break;
    for (const candidate of candidates) {
      /* P2-19：去重键必须带实例维度。课表导入生成的 session id 是每次从 0 开始
         的 `g0/l0`，两套课表撞 id 时 `markReminded` 先到者占位、后者当天静默
         漏报（用户以为是提醒坏了）。 */
      const key = `${TIMETABLE_REMINDER_KEY_PREFIX}${instanceId}.${candidate.session.id}.${today}`;
      if (!markReminded(key, TIMETABLE_REMINDER_KEY_PREFIX, today)) continue;
      const lead = candidate.startMin - nowMin;
      /* F4-14：补发分支（已开课、在宽限窗口内）lead 为负，旧文案 `Math.max(lead, 0)`
         恒输出「0 分钟后上 X」——课已经在上了却说还有 0 分钟。到点/已开课改报
         「正在上 X」（与 TimetableWidget 当前课次文案同键）。 */
      void sourceNotify(
        "timetable",
        t("上课提醒"),
        (lead > 0
          ? t("{n} 分钟后上 {name}", { n: lead, name: candidate.session.name })
          : t("正在上 {name}", { name: candidate.session.name })) +
          (candidate.session.location ? ` · ${candidate.session.location}` : "")
      );
      sent++;
      // 一个实例每轮仍只报一条：同槽多节时其余候选由下一轮按序补报。
      break;
    }
  }
  return sent;
}

/** 枚举带课表数据的实例配置（无课表数据的配置在 loadProfiles 后自然为空）。 */
function listTimetableConfigs(): { instanceId: string; config: Record<string, unknown> }[] {
  const out: { instanceId: string; config: Record<string, unknown> }[] = [];
  const prefix = WIDGET_CONFIG_KEY_PREFIX;
  const suffix = ".v1";
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(prefix) || !key.endsWith(suffix)) continue;
      const instanceId = key.slice(prefix.length, key.length - suffix.length);
      if (!instanceId) continue;
      const config = loadWidgetConfig(instanceId);
      if (loadProfiles(config).length === 0) continue;
      out.push({ instanceId, config });
    }
  } catch {
    // best-effort：存储不可读时本轮无提醒可发。
  }
  return out;
}

/**
 * 跨视图枚举**某类型的存活实例 id**（今日概览 / 待办提醒等「显示型跨视图聚合」消费面）。
 *
 * F4-01：`st.instances` 只是**活动视图**的实例表（setActiveView 整体替换），
 * 只看它会让「课表在别的视图」时今日概览恒显「今天没有课」。顺序：活动视图
 * 在前（内存实例，含未落盘编辑），其余视图按视图表顺序、在途防抖快照优先。
 *
 * 实现已收口到 `store/live-instances`（`display` 用途）：回收站里的实例**不返回**
 * ——提醒侧把回收站算活（可恢复，提醒照发），但卡片已不在画布上，不该继续往
 * 显示聚合里塞数据。本函数保留原签名供既有调用方（今日概览 / 待办提醒）。
 *
 * @param type - 小组件类型（`timetable` / `deadlines` …）。
 */
export function listLiveInstanceIdsOfType(type: string): string[] {
  return sharedListLiveIdsOfType(useWidgetStore.getState(), ALL_VIEWS, type, "display");
}

/**
 * 仍然「活着」的小组件实例 id：**跨视图**枚举——当前视图的内存实例（含未
 * 落盘编辑）∪ 其余视图的持久化布局（该视图有防抖窗口内的在途快照时以它为准，
 * 否则读 localStorage）∪ 回收站（可恢复，仍算存活）。
 *
 * P1-05：`st.instances` 只是**活动视图**的实例表（setActiveView 整体替换），
 * 只认它会把「课表 / 日历在别的视图」判死。口径已收口到 `store/live-instances`
 * 的 `remind` 用途（回收站算活，见文件头注）：提醒要一直响到实例被彻底删除。
 */
function liveWidgetInstances(): ReadonlySet<string> {
  return liveInstanceIds(useWidgetStore.getState(), ALL_VIEWS, "remind");
}

/**
 * 上课提醒宿主（App 级挂载一次，仅 primary 渲染）。文档隐藏时跳过当轮，
 * 首轮立即扫描一次——启动/切回窗口时把睡眠期间错过的提醒补上。
 */
export function TimetableReminderHost(): null {
  useEffect(
    /* R2-9：与其余三类同一段骨架（此前是同一文件里第二份手写 tick）。 */
    () => startReminderLoop({ scan: scanTimetableReminders, everyMs: TIMETABLE_REMINDER_SCAN_MS }),
    []
  );
  return null;
}
