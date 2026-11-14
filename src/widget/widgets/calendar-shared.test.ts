import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseIcs } from "../../lib/ics";
import { subscriptionSpans } from "./calendar/grid";
import {
  appendCalendarEvents,
  applyCalendarAppend,
  CALENDAR_EXTERNAL_WRITE_EVENT,
  calendarEventsOnDay,
  calendarDateKey,
  collapseIcsAllDaySpans,
  createCalendarEventIndex,
  eventCoversDay,
  hhmmToMin,
  icsDateYearSpan,
  icsToEventDraft,
  layoutTimeline,
  listCalendarEventsOnDayAcrossInstances,
  loadCalendarEvents,
  mergeImportedEvents,
  minToHHMM,
  nextRepeatAfter,
  normalizeCalendarEvent,
  parseCalendarKey,
  repeatMatches,
  splitIcsByRecurrence,
  splitRepeatOnce
} from "./calendar-shared";
import type { CalendarEvent, EventMap } from "./calendar-shared";

/* P1-09：跨窗追加广播的测试替身——Tauri 检测、窗口 label 与发信入口都在
   这里换成可控桩：jsdom 里没有 `__TAURI_INTERNALS__`（isTauri() 恒 false），
   真实 emitWithRetry 又是 no-op，不换桩就观测不到「有没有发、发了什么」。 */
const h = vi.hoisted(() => ({
  tauri: { isTauri: false, label: null as string | null },
  emits: [] as { event: string; payload: unknown }[]
}));

vi.mock("../../lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/tauri")>();
  return {
    ...actual,
    isTauri: () => h.tauri.isTauri,
    currentWindowLabel: () => h.tauri.label
  };
});

vi.mock("../../lib/sync/events", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/sync/events")>();
  return {
    ...actual,
    emitWithRetry: (event: string, payload: unknown) => {
      h.emits.push({ event, payload });
    }
  };
});

/* isTauri() 被桩成 true 时，写盘路径会调 scheduleMirrorSync()（真身会排一个
   防抖定时器再 invoke SQLite）；这里置空，避免用例结束后留下挂起句柄。 */
vi.mock("../../lib/local-backup", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/local-backup")>();
  return { ...actual, scheduleMirrorSync: () => {} };
});

/** W-013 v2 事件结构构造器：repeatMatches / calendarEventsOnDay 按完整
 *  CalendarEvent 契约读取 repeatEvery/repeatUntil/excepted，旧测试传旧版
 *  字符串/半截对象（repeat 分支返回 undefined、excepted.includes 抛错）。 */
const mkEvent = (p: Partial<CalendarEvent> & Pick<CalendarEvent, "id" | "text">): CalendarEvent => ({
  time: "09:00",
  endTime: "",
  color: "",
  repeat: "none",
  repeatEvery: 1,
  repeatUntil: "",
  endDate: "",
  excepted: [],
  remind: 0,
  location: "",
  note: "",
  ...p
});

/**
 * 日历领域层（calendar-shared）：重复展开 / 键解析 / 跨实例聚合。
 * 今日概览的「今日日程」依赖跨实例聚合——按实例分键的事件此前进不了
 * 「今天的事」口径。
 */
describe("calendar-shared 领域函数", () => {
  beforeEach(() => localStorage.clear());

  it("dateKey / parseKey 往返；非法键返回 null", () => {
    const d = new Date(2026, 8, 24);
    expect(parseCalendarKey(calendarDateKey(2026, 8, 24))).toEqual(d);
    expect(parseCalendarKey("2026-9-31")).toBeNull(); // 9 月没有 31 日
    expect(parseCalendarKey("abc")).toBeNull();
  });

  it("repeatMatches：weekly 按星期 / monthly 按日 / yearly 按月日；早于锚点不命中", () => {
    const anchor = new Date(2026, 0, 5); // 周一
    const weekly = mkEvent({ id: "w", text: "每周", repeat: "weekly" });
    expect(repeatMatches(anchor, weekly, new Date(2026, 8, 21))).toBe(true); // 周一
    expect(repeatMatches(anchor, weekly, new Date(2026, 8, 24))).toBe(false); // 周四
    expect(repeatMatches(anchor, mkEvent({ id: "m", text: "每月", repeat: "monthly" }), new Date(2026, 4, 5))).toBe(
      true
    );
    expect(repeatMatches(anchor, mkEvent({ id: "y", text: "每年", repeat: "yearly" }), new Date(2027, 0, 5))).toBe(
      true
    );
    expect(repeatMatches(anchor, weekly, new Date(2025, 11, 30))).toBe(false); // 早于锚点
  });

  it("calendarEventsOnDay：锚点当日 + 重复展开 + 按时间排序", () => {
    const events = {
      "2026-09-21": [mkEvent({ id: "b", text: "晚间复盘", time: "20:00" })],
      "2026-01-05": [mkEvent({ id: "r", text: "每周站会", time: "09:30", repeat: "weekly" })]
    };
    const out = calendarEventsOnDay(events, new Date(2026, 8, 21)); // 周一：锚点日 + weekly 命中
    expect(out.map((e) => e.id)).toEqual(["r", "b"]); // 09:30 在 20:00 前
  });

  it("缓存索引：多日、重复间隔/终止与例外同口径，同日复用结果且不重复锚点", () => {
    const events = {
      "bad-key": [mkEvent({ id: "bad", text: "坏锚点", repeat: "daily" })],
      "2026-10-01": [
        mkEvent({ id: "span", text: "假期", time: "", endDate: "2026-10-07", excepted: ["2026-10-03"] }),
        mkEvent({
          id: "daily",
          text: "双日",
          repeat: "daily",
          repeatEvery: 2,
          repeatUntil: "2026-10-05",
          excepted: ["2026-10-03"]
        })
      ],
      "2026-10-05": [mkEvent({ id: "once", text: "单次", time: "12:00" })]
    };
    const index = createCalendarEventIndex(events);
    expect(index(new Date(2026, 9, 1)).map((e) => e.id)).toEqual(["span", "daily"]);
    expect(index(new Date(2026, 9, 3))).toEqual([]);
    expect(index(new Date(2026, 9, 5)).map((e) => e.id)).toEqual(["span", "daily", "once"]);
    expect(index(new Date(2026, 9, 7)).map((e) => e.id)).toEqual(["span"]);
    expect(index(new Date(2026, 9, 8))).toEqual([]);
    for (let day = 1; day <= 8; day++) {
      const date = new Date(2026, 9, day);
      expect(index(date)).toEqual(calendarEventsOnDay(events, date));
      expect(index(new Date(2026, 9, day, 23, 59))).toBe(index(date));
    }
    expect(createCalendarEventIndex({})(new Date(2026, 9, 5))).toEqual([]);
  });

  it("loadCalendarEvents 容错：损坏/旧字符串数组", () => {
    localStorage.setItem("focus-desk.calendar.x.v1", "{bad");
    expect(loadCalendarEvents("x")).toEqual({});
    localStorage.setItem("focus-desk.calendar.y.v1", JSON.stringify({ "2026-09-24": ["旧版纯文本"] }));
    const m = loadCalendarEvents("y");
    expect(m["2026-09-24"]).toHaveLength(1);
    expect(m["2026-09-24"][0].text).toBe("旧版纯文本");
    expect(m["2026-09-24"][0].repeat).toBe("none");
  });

  it("跨实例聚合：平铺全部实例的当日事件并按时间排序", () => {
    localStorage.setItem(
      "focus-desk.calendar.a.v1",
      JSON.stringify({
        "2026-09-24": [{ id: "a1", text: "下午同步", time: "14:00", color: "", repeat: "none" as const, remind: 0 }]
      })
    );
    localStorage.setItem(
      "focus-desk.calendar.b.v1",
      JSON.stringify({
        "2026-09-24": [{ id: "b1", text: "早晨体检", time: "08:00", color: "", repeat: "none" as const, remind: 0 }]
      })
    );
    localStorage.setItem("focus-desk.notes.trash", "[]"); // 干扰键
    const out = listCalendarEventsOnDayAcrossInstances(new Date(2026, 8, 24));
    expect(out.map((x) => x.event.id)).toEqual(["b1", "a1"]);
    expect(out.map((x) => x.instanceId)).toEqual(["b", "a"]);
  });

  it("v2 重复规则：daily / 间隔（每 2 周）/ 终止日", () => {
    const anchor = new Date(2026, 8, 14); // 周一
    const daily = mkEvent({ id: "d", text: "每天", repeat: "daily" });
    expect(repeatMatches(anchor, daily, new Date(2026, 8, 15))).toBe(true);
    expect(repeatMatches(anchor, daily, new Date(2026, 8, 16))).toBe(true);
    const biweekly = mkEvent({ id: "bw", text: "双周", repeat: "weekly", repeatEvery: 2 });
    expect(repeatMatches(anchor, biweekly, new Date(2026, 8, 21))).toBe(false); // 第 1 周
    expect(repeatMatches(anchor, biweekly, new Date(2026, 8, 28))).toBe(true); // 第 2 周
    const until = mkEvent({ id: "u", text: "限时", repeat: "daily", repeatUntil: "2026-09-16" });
    expect(repeatMatches(anchor, until, new Date(2026, 8, 16))).toBe(true); // 终止日当天仍命中
    expect(repeatMatches(anchor, until, new Date(2026, 8, 17))).toBe(false); // 次日不再
  });

  it("全天多日事件（endDate）：跨度内每日命中；excepted 仍可剔除单日", () => {
    const events = {
      "2026-10-01": [
        mkEvent({
          id: "span1",
          text: "国庆假",
          time: "",
          endDate: "2026-10-07",
          excepted: ["2026-10-03"]
        })
      ]
    };
    expect(calendarEventsOnDay(events, new Date(2026, 9, 1)).map((e) => e.id)).toEqual(["span1"]);
    expect(calendarEventsOnDay(events, new Date(2026, 9, 5)).map((e) => e.id)).toEqual(["span1"]);
    expect(calendarEventsOnDay(events, new Date(2026, 9, 7)).map((e) => e.id)).toEqual(["span1"]); // 含末日
    expect(calendarEventsOnDay(events, new Date(2026, 9, 8))).toEqual([]); // 次日不再
    expect(calendarEventsOnDay(events, new Date(2026, 9, 3))).toEqual([]); // excepted 单日剔除
    // eventCoversDay 纯判定：锚点当日 / 跨度内 / 跨度外。
    expect(eventCoversDay("2026-10-01", events["2026-10-01"][0], "2026-10-06")).toBe(true);
    expect(eventCoversDay("2026-10-01", events["2026-10-01"][0], "2026-09-30")).toBe(false);
  });

  it("normalize：定时/重复事件携带的 endDate 在读入层剥离；早于锚点的 endDate 置空", () => {
    const timed = normalizeCalendarEvent({ id: "t", text: "定时多日", time: "10:00", endDate: "2026-10-05" });
    expect(timed?.endDate).toBe("");
    const repeating = normalizeCalendarEvent({ id: "r", text: "重复", repeat: "daily", endDate: "2026-10-05" });
    expect(repeating?.endDate).toBe("");
    const ok = normalizeCalendarEvent({ id: "a", text: "全天多日", endDate: "2026-10-05" });
    expect(ok?.endDate).toBe("2026-10-05");
    localStorage.setItem(
      "focus-desk.calendar.span.v1",
      JSON.stringify({ "2026-10-05": [mkEvent({ id: "bad", text: "倒挂跨度", time: "", endDate: "2026-10-01" })] })
    );
    expect(loadCalendarEvents("span")["2026-10-05"][0].endDate).toBe("");
  });

  it("collapseIcsAllDaySpans：同 uid 连续全天日折叠为单条 endDate；中断/定时不折叠", () => {
    const base = {
      location: "",
      endTime: "",
      remind: 0,
      repeat: "none" as const,
      repeatEvery: 1,
      repeatUntil: ""
    };
    const folded = collapseIcsAllDaySpans([
      { uid: "u1", title: "旅行", date: "2026-10-01", time: "", ...base },
      { uid: "u1", title: "旅行", date: "2026-10-02", time: "", ...base },
      { uid: "u1", title: "旅行", date: "2026-10-03", time: "", ...base },
      // 定时事件即便同 uid 也不折叠。
      { uid: "u2", title: "会议", date: "2026-10-02", time: "10:00", ...base }
    ]);
    expect(folded).toHaveLength(2);
    expect(folded[0]).toMatchObject({ uid: "u1", date: "2026-10-01", endDate: "2026-10-03" });
    expect(folded[1]).toMatchObject({ uid: "u2", date: "2026-10-02", time: "10:00" });
    expect(folded[1].endDate).toBeUndefined();
    // icsToEventDraft 透传 endDate（仅全天不重复）。
    expect(
      icsToEventDraft({
        title: "旅行",
        location: "",
        time: "",
        endTime: "",
        remind: 0,
        repeat: "none",
        repeatEvery: 1,
        repeatUntil: "",
        endDate: "2026-10-03"
      }).endDate
    ).toBe("2026-10-03");
    expect(
      icsToEventDraft({
        title: "会议",
        location: "",
        time: "10:00",
        endTime: "11:00",
        remind: 0,
        repeat: "none",
        repeatEvery: 1,
        repeatUntil: "",
        endDate: "2026-10-03"
      }).endDate
    ).toBe("");
  });

  it("v2 单次例外：excepted 日期上的锚点事件与重复命中都被过滤", () => {
    const events = {
      "2026-09-14": [mkEvent({ id: "r", text: "每周会", repeat: "weekly", excepted: ["2026-09-28"] })],
      "2026-09-20": [mkEvent({ id: "o", text: "单次", excepted: ["2026-09-20"] })]
    };
    expect(calendarEventsOnDay(events, new Date(2026, 8, 21)).map((e) => e.id)).toEqual(["r"]); // 普通周照常
    expect(calendarEventsOnDay(events, new Date(2026, 8, 28))).toEqual([]); // 例外日：重复命中被滤
    expect(calendarEventsOnDay(events, new Date(2026, 8, 20))).toEqual([]); // 例外日：锚点本身被滤
  });

  it("normalize：v1 旧数据读取即迁移（新字段补默认），endTime 早于 time 丢弃，时间补前导零", () => {
    const legacy = normalizeCalendarEvent({
      id: "L",
      text: "旧事件",
      time: "9:00",
      color: "",
      repeat: "weekly",
      remind: 15
    });
    expect(legacy).toMatchObject({
      id: "L",
      time: "09:00",
      endTime: "",
      repeat: "weekly",
      repeatEvery: 1,
      repeatUntil: "",
      excepted: [],
      remind: 15,
      location: "",
      note: ""
    });
    expect(normalizeCalendarEvent({ id: "E", text: "倒挂", time: "10:00", endTime: "09:00" })?.endTime).toBe("");
    expect(normalizeCalendarEvent({ id: "N", text: "正常", time: "10:00", endTime: "11:30" })?.endTime).toBe("11:30");
    expect(
      normalizeCalendarEvent({ id: "B", text: "坏repeat", repeat: "hourly" as unknown as CalendarEvent["repeat"] })
        ?.repeat
    ).toBe("none");
    expect(normalizeCalendarEvent({ id: "W", text: "坏until", repeatUntil: "2026/10/01" })?.repeatUntil).toBe("");
  });

  it("normalize：拒绝非法小时/分钟与开始 24:00，仅结束时间允许 24:00", () => {
    for (const time of ["24:00", "99:00", "12:60", "-1:00", "9:5"]) {
      expect(normalizeCalendarEvent({ text: "非法开始", time, endTime: "24:00" })).toMatchObject({
        time: "",
        endTime: ""
      });
    }
    for (const endTime of ["24:01", "25:00", "10:99", "23:59"]) {
      expect(normalizeCalendarEvent({ text: "非法结束", time: "23:59", endTime })?.endTime).toBe("");
    }
    expect(normalizeCalendarEvent({ text: "至午夜", time: "23:59", endTime: "24:00" })).toMatchObject({
      time: "23:59",
      endTime: "24:00"
    });
    expect(hhmmToMin("24:00", true)).toBe(1440);
    expect(hhmmToMin("24:01", true)).toBeNull();
  });

  it("layoutTimeline：早开始的长事件决定最晚结束，边界钳制后 end 大于 start 且不超过 1440", () => {
    const item = (id: string, startMin: number, endMin: number) => ({
      id,
      kind: "event" as const,
      title: id,
      startMin,
      endMin,
      color: "",
      location: ""
    });
    expect(layoutTimeline([item("long", 8 * 60, 23 * 60), item("short", 20 * 60, 21 * 60)]).hourEnd).toBe(24);
    const result = layoutTimeline([item("late", 1439, 1400), item("overflow", 1500, 1600), item("early", -50, -20)]);
    expect(result.items.map((it) => [it.startMin, it.endMin])).toEqual([
      [0, 5],
      [1439, 1440],
      [1439, 1440]
    ]);
    expect(result.items.every((it) => it.endMin > it.startMin && it.endMin <= 1440)).toBe(true);
  });

  it("hhmmToMin / minToHHMM 往返与非法输入", () => {
    expect(hhmmToMin("09:30")).toBe(570);
    expect(hhmmToMin("9:05")).toBe(545);
    expect(hhmmToMin("24:00")).toBeNull();
    expect(hhmmToMin("abc")).toBeNull();
    expect(minToHHMM(570)).toBe("09:30");
    expect(minToHHMM(1441)).toBe("24:00"); // 钳制到一天末端
  });

  it("layoutTimeline：范围外扩 ±1 小时、重叠贪心分列、组宽回填", () => {
    const items = [
      { id: "a", kind: "event" as const, title: "A", startMin: 9 * 60, endMin: 10 * 60 + 30, color: "", location: "" },
      { id: "b", kind: "event" as const, title: "B", startMin: 10 * 60, endMin: 11 * 60, color: "", location: "" },
      { id: "c", kind: "event" as const, title: "C", startMin: 10 * 60 + 15, endMin: 11 * 60, color: "", location: "" },
      { id: "d", kind: "event" as const, title: "D", startMin: 14 * 60, endMin: 15 * 60, color: "", location: "" }
    ];
    const tl = layoutTimeline(items);
    expect(tl.hourStart).toBe(7); // 默认下界
    expect(tl.hourEnd).toBe(22); // 至少保留默认窗口（稳定轴高），事件外扩不缩小
    const byId = new Map(tl.items.map((it) => [it.id, it]));
    // a/b/c 相互连通重叠（9:00-11:00 链）：a 列 0，b 列 0 与 a 不重叠？b 10:00 vs a 结束 10:30 → 重叠，
    // b 进列 1；c 10:15 与 a(至10:30)/b(至11:00) 都重叠 → 列 2；组宽 3。
    expect(byId.get("a")).toMatchObject({ col: 0, cols: 3 });
    expect(byId.get("b")).toMatchObject({ col: 1, cols: 3 });
    expect(byId.get("c")).toMatchObject({ col: 2, cols: 3 });
    expect(byId.get("d")).toMatchObject({ col: 0, cols: 1 }); // 独立组回填宽度 1
  });

  it("layoutTimeline：空表用默认 7–22 窗口；极早/极晚事件钳到 0–24", () => {
    const empty = layoutTimeline([]);
    expect(empty.hourStart).toBe(7);
    expect(empty.hourEnd).toBe(22);
    const early = layoutTimeline([
      { id: "e", kind: "event" as const, title: "早", startMin: 5 * 60, endMin: 6 * 60, color: "", location: "" },
      { id: "l", kind: "event" as const, title: "晚", startMin: 23 * 60, endMin: 23 * 60 + 30, color: "", location: "" }
    ]);
    expect(early.hourStart).toBe(4);
    expect(early.hourEnd).toBe(24);
  });

  it("icsToEventDraft：提醒吸附最近档位（>60 钳到 60），重复语义直译", () => {
    const d = icsToEventDraft({
      title: "导入会",
      location: "会议室",
      time: "14:00",
      endTime: "15:00",
      remind: 40,
      repeat: "weekly",
      repeatEvery: 2,
      repeatUntil: "2026-12-31"
    });
    expect(d).toMatchObject({
      time: "14:00",
      endTime: "15:00",
      location: "会议室",
      remind: 30,
      repeat: "weekly",
      repeatEvery: 2,
      repeatUntil: "2026-12-31"
    });
    expect(
      icsToEventDraft({
        title: "x",
        location: "",
        time: "",
        endTime: "",
        remind: 90,
        repeat: "none",
        repeatEvery: 1,
        repeatUntil: ""
      }).remind
    ).toBe(60);
  });
});

describe("系列分裂 / 下一命中 / 导入合并（v3）", () => {
  beforeEach(() => localStorage.clear());

  it("nextRepeatAfter：weekly 相位保持；monthly 31 日溢出周期跳过；已终止返回 null", () => {
    const weekly = mkEvent({ id: "w", text: "周会", repeat: "weekly" });
    const anchor = new Date(2026, 8, 14); // 周一
    const next = nextRepeatAfter(anchor, weekly, new Date(2026, 8, 21));
    expect(next && next.getTime()).toBe(new Date(2026, 8, 28).getTime()); // 下周一
    const every2 = mkEvent({ id: "e2", text: "双周", repeat: "weekly", repeatEvery: 2 });
    const next2 = nextRepeatAfter(anchor, every2, new Date(2026, 8, 21));
    expect(next2 && next2.getTime()).toBe(new Date(2026, 8, 28).getTime()); // 9-28 > 9-21 且双周相位命中
    const until = mkEvent({ id: "u", text: "止", repeat: "daily", repeatUntil: "2026-09-16" });
    expect(nextRepeatAfter(new Date(2026, 8, 14), until, new Date(2026, 8, 16))).toBeNull();
    // monthly 31 日：10-31 后的下一命中是 12-31（11 月无 31 日）。
    const m31 = mkEvent({ id: "m31", text: "月31", repeat: "monthly" });
    const nm = nextRepeatAfter(new Date(2026, 9, 31), m31, new Date(2026, 9, 31));
    expect(nm && nm.getTime()).toBe(new Date(2026, 11, 31).getTime());
  });

  it("splitRepeatOnce：原系列止于前日 + 当日单次 + 续系列（新锚点键/相位/未来例外保留）", () => {
    const ev = mkEvent({
      id: "r1",
      text: "每周会",
      repeat: "weekly",
      excepted: ["2026-10-26"]
    });
    const events = { "2026-09-14": [ev] };
    const draft = mkEvent({ id: "r1", text: "每周会（改）", time: "10:00", repeat: "weekly" });
    const next = splitRepeatOnce(events, "2026-09-14", "r1", "2026-10-05", draft);
    // 当日单次：改后的字段、不重复。
    expect(next["2026-10-05"]).toHaveLength(1);
    expect(next["2026-10-05"][0]).toMatchObject({ text: "每周会（改）", time: "10:00", repeat: "none" });
    // 原锚点键：只剩原系列（终止 10-04）。
    expect(next["2026-09-14"]).toHaveLength(1);
    expect(next["2026-09-14"][0]).toMatchObject({ id: "r1", repeatUntil: "2026-10-04" });
    // 续系列：存到新锚点键 10-12（而非原键——否则编辑日前双份显示）。
    const tail = next["2026-10-12"];
    expect(tail).toHaveLength(1);
    expect(tail[0]).toMatchObject({ repeat: "weekly" });
    expect(tail[0].id).not.toBe("r1");
    expect(tail[0].excepted).toEqual(["2026-10-26"]); // 未来例外延续
    // 展开验证：10-12 显示续系列（改前字段），10-26 例外隐藏，9-28 原系列照旧。
    expect(calendarEventsOnDay(next, new Date(2026, 9, 12)).some((e) => e.text === "每周会")).toBe(true);
    expect(calendarEventsOnDay(next, new Date(2026, 9, 26))).toEqual([]);
    expect(calendarEventsOnDay(next, new Date(2026, 8, 28)).some((e) => e.id === "r1")).toBe(true);
  });

  it("splitRepeatOnce：编辑锚点日本身 → 原系列退役（不产生永不显示的死数据）", () => {
    const ev = mkEvent({ id: "r2", text: "每周", repeat: "weekly" });
    const next = splitRepeatOnce({ "2026-09-14": [ev] }, "2026-09-14", "r2", "2026-09-14", {
      ...ev,
      text: "单改"
    });
    expect(next["2026-09-14"]).toHaveLength(1); // 只剩当日的单次新事件
    expect(calendarEventsOnDay(next, new Date(2026, 8, 14)).map((e) => e.text)).toEqual(["单改"]);
    // 续系列在新锚点键 9-21 下，从 9-21 起照常。
    expect(next["2026-09-21"]).toHaveLength(1);
    expect(calendarEventsOnDay(next, new Date(2026, 8, 21)).some((e) => e.text === "每周")).toBe(true);
  });

  it("splitRepeatOnce：非重复事件原样返回（防御）", () => {
    const ev = mkEvent({ id: "n1", text: "单次" });
    const events = { "2026-09-14": [ev] };
    expect(splitRepeatOnce(events, "2026-09-14", "n1", "2026-09-15", ev)).toBe(events);
  });

  it("ZW-1：编辑日已有事件时不得变异输入数组——updater 纯度（StrictMode 双调用）", () => {
    const ev = mkEvent({ id: "r3", text: "周例", repeat: "weekly" });
    const other = mkEvent({ id: "o1", text: "占位", time: "08:00" });
    // 编辑非锚点日 10-05，且该日已有其他事件——变异分支的触发形态。
    const events: Record<string, (typeof ev)[]> = { "2026-09-14": [ev], "2026-10-05": [other] };
    const dayList = events["2026-10-05"];
    const draft = mkEvent({ id: "r3", text: "周例（改）", time: "10:00", repeat: "weekly" });
    const next = splitRepeatOnce(events, "2026-09-14", "r3", "2026-10-05", draft);
    // 输入数组不被原地 push（调用方 state 保持 1 条）。
    expect(dayList).toHaveLength(1);
    expect(events["2026-10-05"]).toHaveLength(1);
    // 结果里当日 = 原事件 + 单次新事件。
    expect(next["2026-10-05"]).toHaveLength(2);
    // StrictMode 双调用模拟：同一 base state 连续两次调用，均不得重复累加。
    const again = splitRepeatOnce(events, "2026-09-14", "r3", "2026-10-05", draft);
    expect(again["2026-10-05"]).toHaveLength(2);
    expect(events["2026-10-05"]).toHaveLength(1);
  });

  it("R-前端-1：「仅此日」分裂后 once 换新 id——与残系列/续系列全表 id 唯一", () => {
    const ev = mkEvent({ id: "r4", text: "每周例", repeat: "weekly" });
    // 编辑器 submit 的 draft 复用原系列 id（editing?.id ?? randomUUID）。
    const draft = mkEvent({ id: "r4", text: "每周例（改）", time: "10:00", repeat: "weekly" });
    const next = splitRepeatOnce({ "2026-09-14": [ev] }, "2026-09-14", "r4", "2026-10-05", draft);
    const allIds = Object.values(next)
      .flat()
      .map((e) => e.id);
    expect(new Set(allIds).size).toBe(allIds.length); // 全表无重复 id
    expect(next["2026-10-05"][0].id).not.toBe("r4"); // once 不复用系列 id
    expect(next["2026-09-14"][0].id).toBe("r4"); // 残系列保有原 id
  });

  it("R-前端-2：锚点远超 500 周期的 daily 系列——续系列不再静默丢失", () => {
    // 锚点 2 年前（730 天 > 旧实现 500 步上限），daily every=1，编辑今日。
    const anchor = new Date(2024, 9, 1);
    const ev = mkEvent({ id: "r5", text: "日报", repeat: "daily" });
    const nextOcc = nextRepeatAfter(anchor, ev, new Date(2026, 9, 8));
    expect(nextOcc).not.toBeNull();
    expect(nextOcc && nextOcc.getTime()).toBe(new Date(2026, 9, 9).getTime());
    // weekly 长寿命（锚点 10 年）同样起跳正确：编辑日后首个同相位日。
    const wAnchor = new Date(2016, 9, 3); // 周一
    const weekly = mkEvent({ id: "r6", text: "周报", repeat: "weekly" });
    const wNext = nextRepeatAfter(wAnchor, weekly, new Date(2026, 9, 8)); // 周四
    expect(wNext && wNext.getTime()).toBe(new Date(2026, 9, 12).getTime()); // 下周一
  });

  it("mergeImportedEvents：锚点级与展开级重复都跳过；批内重复去重", () => {
    const existing = {
      "2026-09-14": [mkEvent({ id: "a", text: "组会", time: "09:00" })],
      "2026-09-07": [mkEvent({ id: "b", text: "周会", time: "10:00", repeat: "weekly" })]
    };
    const draft = (date: string, text: string, time: string) => ({
      date,
      event: mkEvent({ id: `d-${date}-${text}`, text, time })
    });
    const out = mergeImportedEvents(existing, [
      draft("2026-09-14", "组会", "09:00"), // 锚点级重复
      draft("2026-09-21", "周会", "10:00"), // 展开级重复（weekly 命中日）
      draft("2026-09-21", "周会", "10:00"), // 批内重复
      draft("2026-09-22", "新事", "14:00") // 真新增
    ]);
    expect(out.added).toBe(1);
    expect(out.skipped).toBe(3);
    expect(out.events["2026-09-22"]).toHaveLength(1);
    expect(out.events["2026-09-14"]).toHaveLength(1); // 未追加
  });

  it("loadCalendarEvents：终止日早于锚点日读入时置空（防事件静默消失）", () => {
    localStorage.setItem(
      "focus-desk.calendar.g.v1",
      JSON.stringify({
        "2026-09-14": [mkEvent({ id: "bad", text: "坏终止", repeat: "weekly", repeatUntil: "2026-09-01" })]
      })
    );
    const m = loadCalendarEvents("g");
    expect(m["2026-09-14"][0].repeatUntil).toBe("");
  });

  it("WD-3：同 id 双事件（R-前端-1 修复窗口期的存量数据）读入时保留首现、丢弃后续", () => {
    localStorage.setItem(
      "focus-desk.calendar.g.v1",
      JSON.stringify({
        // 修复前的 splitRepeatOnce 曾以同一 id 落「截断残系列 + once」两条。
        "2026-09-14": [
          mkEvent({ id: "dup", text: "残系列", repeat: "weekly", repeatUntil: "2026-09-14" }),
          mkEvent({ id: "dup", text: "当日单次", repeat: "none" })
        ],
        "2026-09-21": [mkEvent({ id: "keep", text: "正常事件" })]
      })
    );
    const m = loadCalendarEvents("g");
    expect(m["2026-09-14"]).toHaveLength(1);
    expect(m["2026-09-14"][0].text).toBe("残系列");
    expect(m["2026-09-21"]).toHaveLength(1);
    expect(m["2026-09-21"][0].id).toBe("keep");
  });
});

/* R10-P2-1：此前折叠/聚链只见合成同 uid 数据，与 parseIcs 的真实输出
   （逐日 `${uid}:${date}`）从未串联，缺陷被测试盲区掩盖。 */
describe("R10-P2-1：parseIcs 逐日 uid 的折叠与聚链", () => {
  const multiday = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    "UID:holiday-1",
    "SUMMARY:国庆假期",
    "DTSTART;VALUE=DATE:20261001",
    "DTEND;VALUE=DATE:20261008",
    "END:VEVENT",
    "END:VCALENDAR"
  ].join("\r\n");

  it("collapseIcsAllDaySpans 把真实 parseIcs 输出折叠为单条 endDate 事件", () => {
    const parsed = parseIcs(multiday, new Date(2026, 8, 1), new Date(2026, 10, 30));
    expect(parsed).toHaveLength(7); // 10-01 … 10-07 逐日铺开（DTEND 排他）
    const collapsed = collapseIcsAllDaySpans(parsed);
    expect(collapsed).toHaveLength(1);
    expect(collapsed[0].date).toBe("2026-10-01");
    expect(collapsed[0].endDate).toBe("2026-10-07");
  });

  it("subscriptionSpans 按基 uid 聚回跨列条", () => {
    const parsed = parseIcs(multiday, new Date(2026, 8, 1), new Date(2026, 10, 30));
    const spans = subscriptionSpans(parsed);
    expect(spans).toHaveLength(1);
    expect(spans[0].start).toBe("2026-10-01");
    expect(spans[0].end).toBe("2026-10-07");
  });
});

describe("R10-P3：日期键日历有效性 + 跨键同 id 自愈", () => {
  it("2026-02-30 这类不存在的日期键在读入层被拒（不再参与字符串比较）", () => {
    const ev = normalizeCalendarEvent({ text: "x", repeat: "weekly", repeatUntil: "2026-02-30" });
    expect(ev?.repeatUntil).toBe("");
    const ev2 = normalizeCalendarEvent({ text: "x", excepted: ["2026-02-30", "2026-02-28"] });
    expect(ev2?.excepted).toEqual(["2026-02-28"]);
  });

  it("跨日期键的同 id 双事件整表保留首现（幽灵事件自愈）", () => {
    localStorage.setItem(
      "focus-desk.calendar.h.v1",
      JSON.stringify({
        "2026-09-14": [mkEvent({ id: "same", text: "首现" })],
        "2026-09-21": [mkEvent({ id: "same", text: "幽灵" })]
      })
    );
    const m = loadCalendarEvents("h");
    expect(m["2026-09-14"]).toHaveLength(1);
    expect(m["2026-09-14"][0].text).toBe("首现");
    expect(m["2026-09-21"] ?? []).toHaveLength(0);
  });
});

/**
 * FW1-05：事件表 JSON 损坏时，读入层此前直接返回 `{}`，而 useCalendarEvents
 * 的写盘 effect 挂载首帧就把 `{}` 覆盖回同一键——原始事件不可逆丢失。现在
 * 必须先按仓库约定另存 `<key>.corrupt-<ts>` 副本、移除原键，再返回空表。
 */
describe("FW1-05 损坏事件表隔离（<key>.corrupt-<ts>）", () => {
  beforeEach(() => localStorage.clear());

  it("JSON 解析失败：原文另存副本、原键移除、读取返回空表", () => {
    localStorage.setItem("focus-desk.calendar.c1.v1", "{bad json");
    expect(loadCalendarEvents("c1")).toEqual({});
    const corrupt = Object.keys(localStorage).filter((k) => k.startsWith("focus-desk.calendar.c1.v1.corrupt-"));
    expect(corrupt).toHaveLength(1);
    expect(localStorage.getItem(corrupt[0])).toBe("{bad json");
    expect(localStorage.getItem("focus-desk.calendar.c1.v1")).toBeNull();
  });

  it("合法 JSON 但结构不是对象（数组/原始值）同样隔离", () => {
    localStorage.setItem("focus-desk.calendar.c2.v1", JSON.stringify([1, 2, 3]));
    expect(loadCalendarEvents("c2")).toEqual({});
    expect(Object.keys(localStorage).some((k) => k.startsWith("focus-desk.calendar.c2.v1.corrupt-"))).toBe(true);
  });

  it("缺键不产生隔离副本（避免把「从未写过」当损坏）", () => {
    expect(loadCalendarEvents("never")).toEqual({});
    expect(Object.keys(localStorage).some((k) => k.includes(".corrupt-"))).toBe(false);
  });

  it("完好数据不隔离，且不再每次读取都另存副本（原键已移除）", () => {
    localStorage.setItem(
      "focus-desk.calendar.ok.v1",
      JSON.stringify({ "2026-09-14": [mkEvent({ id: "k", text: "x" })] })
    );
    expect(loadCalendarEvents("ok")).toHaveProperty("2026-09-14");
    expect(Object.keys(localStorage).some((k) => k.includes(".corrupt-"))).toBe(false);
  });
});

/**
 * P3-17：跨实例聚合时 `loadCalendarEvents` 命中损坏会隔离（移除原键）。
 * 边删边按下标枚举会让紧随其后的键左移进已处理槽位而被跳过——那个实例的
 * 当日事件本轮就静默消失（今日概览漏掉「今天的事」）。修复是枚举前快照键名。
 */
describe("P3-17 隔离损坏键后仍聚合其它实例", () => {
  beforeEach(() => localStorage.clear());

  it("首个实例事件表损坏 → 其后实例的当日事件仍被聚合", () => {
    const day = new Date(2026, 8, 24);
    localStorage.setItem("focus-desk.calendar.bad.v1", "{坏掉的事件表");
    localStorage.setItem(
      "focus-desk.calendar.a.v1",
      JSON.stringify({ "2026-09-24": [mkEvent({ id: "a1", text: "A 的事件", time: "09:00" })] })
    );
    localStorage.setItem(
      "focus-desk.calendar.b.v1",
      JSON.stringify({ "2026-09-24": [mkEvent({ id: "b1", text: "B 的事件", time: "10:00" })] })
    );

    const out = listCalendarEventsOnDayAcrossInstances(day);
    expect(out.map((x) => `${x.instanceId}:${x.event.id}`)).toEqual(["a:a1", "b:b1"]);
    // 损坏键已隔离（原键移除）。
    expect(localStorage.getItem("focus-desk.calendar.bad.v1")).toBeNull();
  });
});

/**
 * F4-07：无 id 事件的 id 不再每轮重派随机值。
 *
 * 旧行为：`normalizeCalendarEvent` 对缺 id 的事件现场 `crypto.randomUUID()`，
 * 而 `loadCalendarEvents` 不回写；提醒调度的去重键含 `event.id`，于是每 30s
 * 重读一次就换一次身份——同一件事在提醒窗口内被反复推送。
 */
describe("F4-07 缺 id 事件的确定性 id", () => {
  beforeEach(() => localStorage.clear());

  const KEY = "focus-desk.calendar.c1.v1";
  const readIds = () => {
    const map = loadCalendarEvents("c1");
    return Object.values(map).flatMap((list) => list.map((e) => e.id));
  };

  it("字符串形态（v1 旧数据）与对象形态缺 id：跨轮读入 id 恒定", () => {
    localStorage.setItem(
      KEY,
      JSON.stringify({ "2026-09-14": ["买牛奶"], "2026-09-15": [{ text: "写周报", time: "10:00" }] })
    );
    const first = readIds();
    const second = readIds();
    expect(first).toHaveLength(2);
    expect(second).toEqual(first);
  });

  it("显式 id 原样保留，不被派生规则改写", () => {
    localStorage.setItem(KEY, JSON.stringify({ "2026-09-14": [{ id: "keep-me", text: "有 id" }] }));
    expect(readIds()).toEqual(["keep-me"]);
  });

  it("同一天两条同内容的无 id 事件：id 仍互不相同，且跨轮稳定", () => {
    localStorage.setItem(KEY, JSON.stringify({ "2026-09-14": ["重复条目", "重复条目"] }));
    const first = readIds();
    expect(first).toHaveLength(2);
    expect(new Set(first).size).toBe(2);
    expect(readIds()).toEqual(first);
  });

  it("不同锚点日的同内容事件 id 不同（种子含锚点日）", () => {
    localStorage.setItem(KEY, JSON.stringify({ "2026-09-14": ["买牛奶"], "2026-09-15": ["买牛奶"] }));
    const ids = readIds();
    expect(ids).toHaveLength(2);
    expect(ids[0]).not.toBe(ids[1]);
  });
});

/**
 * F4-05：.ics 导入窗口。一次性事件用「文件自身日期年份区间」扩窗，
 * 重复事件仍按可见年窗口展开（避免长系列爆量）。
 */
describe("F4-05 ICS 导入窗口辅助", () => {
  const ics = (events: string[]) => ["BEGIN:VCALENDAR", "VERSION:2.0", ...events, "END:VCALENDAR"].join("\r\n");

  it("icsDateYearSpan 只统计 VEVENT 内带日期的属性行", () => {
    const text = ics([
      "BEGIN:VEVENT",
      "UID:20260101-abc",
      "SUMMARY:无年份属性",
      "DTSTART;VALUE=DATE:20190304",
      "DTEND;VALUE=DATE:20190305",
      "END:VEVENT",
      // VTIMEZONE 的规则 DTSTART 不该把窗口拉到 1970。
      "BEGIN:VTIMEZONE",
      "TZID:Asia/Shanghai",
      "BEGIN:STANDARD",
      "DTSTART:19700101T000000",
      "END:STANDARD",
      "END:VTIMEZONE"
    ]);
    expect(icsDateYearSpan(text)).toEqual({ min: 2019, max: 2019 });
    expect(icsDateYearSpan("BEGIN:VCALENDAR\r\nEND:VCALENDAR")).toBeNull();
  });

  it("splitIcsByRecurrence 按 RRULE 拆成两段，互不混入", () => {
    const text = ics([
      "BEGIN:VEVENT",
      "UID:once",
      "SUMMARY:一次性",
      "DTSTART:20190304T090000",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:rep",
      "SUMMARY:每周",
      "DTSTART:20260907T090000",
      "RRULE:FREQ=WEEKLY",
      "END:VEVENT"
    ]);
    const { oneOff, recurring } = splitIcsByRecurrence(text);
    expect(oneOff).toContain("SUMMARY:一次性");
    expect(oneOff).not.toContain("SUMMARY:每周");
    expect(recurring).toContain("SUMMARY:每周");
    expect(recurring).not.toContain("SUMMARY:一次性");
    // 两段都能被真实解析器读成各自的 1 条事件。
    const w = [new Date(2025, 0, 1), new Date(2028, 11, 31)] as const;
    expect(parseIcs(oneOff, w[0], w[1])).toHaveLength(0); // 2019 在可见窗口外
    expect(parseIcs(oneOff, new Date(2018, 0, 1), w[1])).toHaveLength(1); // 扩窗后可见
    expect(parseIcs(recurring, w[0], w[1]).length).toBeGreaterThan(0);
  });
});

/**
 * P1-09：外部日程摄取的跨窗追加（`sync:calendar-append`）。
 *
 * 缺陷：`appendCalendarEvents` 只派发本窗 CustomEvent，而摄取宿主只在 primary
 * 挂载——其它屏的日历卡收不到，内存停在旧表，用户下一次编辑整表回写就把摄取
 * 结果覆盖掉。修复：写盘成功后另发一条跨窗**增量**（只带本次新增的 drafts，
 * 50ms 防抖合并），接收端按 id 合并进内存（不整表替换）。
 */
describe("P1-09 跨窗追加广播（sync:calendar-append）", () => {
  const draft = (date: string, text: string, time = "09:00") => ({
    date,
    event: mkEvent({ id: `${date}-${text}`, text, time })
  });
  type AppendPayload = {
    instanceId: string;
    origin: string | null;
    drafts: { date: string; event: CalendarEvent }[];
  };
  const lastPayload = () => {
    expect(h.emits).toHaveLength(1);
    expect(h.emits[0].event).toBe("sync:calendar-append");
    return h.emits[0].payload as AppendPayload;
  };

  beforeEach(() => {
    localStorage.clear();
    h.emits.length = 0;
    h.tauri.isTauri = true;
    h.tauri.label = "widget-0";
  });
  afterEach(() => vi.useRealTimers());

  it("连续 3 次 append → 50ms 内合并成 1 次跨窗发信（本窗事件照旧每次都发）", () => {
    vi.useFakeTimers();
    const local: string[] = [];
    window.addEventListener(CALENDAR_EXTERNAL_WRITE_EVENT, (e) => local.push((e as CustomEvent<string>).detail));
    appendCalendarEvents("c1", [draft("2026-11-02", "摄取 A")]);
    vi.advanceTimersByTime(10);
    appendCalendarEvents("c1", [draft("2026-11-03", "摄取 B")]);
    vi.advanceTimersByTime(10);
    appendCalendarEvents("c1", [draft("2026-11-04", "摄取 C")]);
    // 防抖窗口内不发；本窗重读信号按既有语义每次写盘都发。
    expect(h.emits).toHaveLength(0);
    expect(local).toEqual(["c1", "c1", "c1"]);
    vi.advanceTimersByTime(50);
    const payload = lastPayload();
    expect(payload.instanceId).toBe("c1");
    expect(payload.origin).toBe("widget-0");
    // 载荷是三次写入合并后的新增条目（按写入顺序），不是全表。
    expect(payload.drafts.map((d) => `${d.date}|${d.event.text}`)).toEqual([
      "2026-11-02|摄取 A",
      "2026-11-03|摄取 B",
      "2026-11-04|摄取 C"
    ]);
  });

  it("被去重跳过的重复项不进载荷（只发实际新增）", () => {
    vi.useFakeTimers();
    appendCalendarEvents("c1", [draft("2026-11-02", "摄取 A")]);
    const again = appendCalendarEvents("c1", [draft("2026-11-02", "摄取 A"), draft("2026-11-02", "摄取 B")]);
    expect(again).toEqual({ added: 1, skipped: 1 });
    vi.advanceTimersByTime(60);
    const payload = lastPayload();
    expect(payload.drafts.map((d) => d.event.text)).toEqual(["摄取 A", "摄取 B"]);
  });

  it("浏览器模式（isTauri 为 false）完全跳过：不入队、不发信", () => {
    vi.useFakeTimers();
    h.tauri.isTauri = false;
    appendCalendarEvents("c1", [draft("2026-11-02", "浏览器写入")]);
    vi.advanceTimersByTime(500);
    expect(h.emits).toHaveLength(0);
    // 切回「桌面」后只发后续那条：证明浏览器期那次没有残留在待发队列里。
    //（注：jsdom 的 localStorage.setItem 自身会排一个定时器，故不按
    //  vi.getTimerCount() 断言队列有无。）
    h.tauri.isTauri = true;
    appendCalendarEvents("c1", [draft("2026-11-03", "桌面写入")]);
    vi.advanceTimersByTime(60);
    expect(lastPayload().drafts.map((d) => d.event.text)).toEqual(["桌面写入"]);
  });

  it("applyCalendarAppend：并入内存、不丢本窗事件、不动入参、异实例忽略", () => {
    const local: EventMap = { "2026-11-01": [mkEvent({ id: "local", text: "本窗事件" })] };
    const payload: AppendPayload = { instanceId: "c1", origin: "widget-0", drafts: [draft("2026-11-05", "副屏追加")] };
    const merged = applyCalendarAppend(local, "c1", payload);
    expect(merged.added).toBe(1);
    expect(merged.events["2026-11-01"][0].text).toBe("本窗事件");
    expect(merged.events["2026-11-05"][0].text).toBe("副屏追加");
    expect(local["2026-11-05"]).toBeUndefined(); // 纯函数：不改入参（updater 可重放）
    const other = applyCalendarAppend(local, "c2", payload);
    expect(other.added).toBe(0);
    expect(other.events).toBe(local); // 无变化返回原引用，调用方据此跳过 setState
  });

  it("applyCalendarAppend：重复投递只加一次；坏日期/空正文的草案整条丢弃", () => {
    const payload: AppendPayload = { instanceId: "c1", origin: "widget-0", drafts: [draft("2026-11-05", "副屏追加")] };
    const first = applyCalendarAppend({}, "c1", payload);
    expect(first.added).toBe(1);
    const second = applyCalendarAppend(first.events, "c1", payload);
    expect(second.added).toBe(0);
    expect(second.events).toBe(first.events);
    expect(second.events["2026-11-05"]).toHaveLength(1);
    const dirty = applyCalendarAppend({}, "c1", {
      instanceId: "c1",
      origin: "widget-0",
      drafts: [
        { date: "2026-02-30", event: mkEvent({ id: "bad1", text: "坏日期" }) },
        { date: "2026-11-06", event: { id: "bad2", text: "   " } as CalendarEvent }
      ]
    });
    expect(dirty.added).toBe(0);
    expect(dirty.events).toEqual({});
  });
});
