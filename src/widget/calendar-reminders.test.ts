import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { act, render } from "@testing-library/react";
import {
  scanCalendarReminders,
  scanTimetableReminders,
  startCalendarReminderScheduler,
  TimetableReminderHost
} from "./calendar-reminders";
import { sourceNotify } from "../lib/notifications";
import { useWidgetStore } from "./widget-store";

/**
 * 日历提醒调度（主窗单驱动）单轮扫描语义：
 * - 窗口 [开始−提醒, 开始+15 分钟]：到点发、错过仍补发、超宽限放弃；
 * - 全天事件 / remind=0 不提醒；去重键按天（同一天只发一次）；
 * - 重复事件在非锚点日的命中也提醒。
 */
vi.mock("../lib/notifications", () => ({
  sourceNotify: vi.fn()
}));
vi.mock("../lib/dnd", () => ({
  dndSuppressing: () => false
}));

const KEY = (id: string) => `focus-desk.calendar.${id}.v1`;
const ev = (p: Record<string, unknown>) => ({
  id: "e1",
  text: "事项",
  time: "10:00",
  color: "",
  repeat: "none",
  repeatEvery: 1,
  repeatUntil: "",
  excepted: [],
  remind: 30,
  location: "",
  note: "",
  endTime: "",
  ...p
});

const notified = () => (sourceNotify as ReturnType<typeof vi.fn>).mock.calls;

describe("scanCalendarReminders", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    /* P2-27：日历分支按存活实例过滤（跨视图布局 ∪ 回收站）。真实场景里 c1 就是
       画布上的日历卡，这里把它登记为活动视图实例。 */
    useWidgetStore.setState({
      instances: [{ id: "c1", type: "calendar", x: 0, y: 0, w: 320, h: 220, z: 1 }],
      trash: [],
      views: [{ id: "home", name: "Home" }],
      activeView: "home"
    });
  });
  afterEach(() => vi.useRealTimers());

  const at = (h: number, m: number) => new Date(2026, 8, 16, h, m, 0);

  it("到点（开始−提醒）发送一次；早于到点不发送", () => {
    localStorage.setItem(KEY("c1"), JSON.stringify({ "2026-09-16": [ev({})] }));
    expect(scanCalendarReminders(at(9, 29))).toBe(0);
    expect(scanCalendarReminders(at(9, 30))).toBe(1);
    expect(scanCalendarReminders(at(9, 31))).toBe(0); // 同天已去重
    expect(notified()).toHaveLength(1);
    expect(notified()[0][2]).toContain("10:00 事项");
  });

  it("错过到点仍在宽限窗口（开始后 15 分钟内）补发；超宽限放弃", () => {
    localStorage.setItem(KEY("c1"), JSON.stringify({ "2026-09-16": [ev({})] }));
    expect(scanCalendarReminders(at(10, 14))).toBe(1); // 睡眠跨过到点，仍在窗口
    expect(scanCalendarReminders(at(10, 16))).toBe(0); // 超过 开始+15 放弃
  });

  it("全天事件与 remind=0 不发送", () => {
    localStorage.setItem(
      KEY("c1"),
      JSON.stringify({ "2026-09-16": [ev({ time: "", remind: 30 }), ev({ id: "e2", remind: 0 })] })
    );
    expect(scanCalendarReminders(at(10, 0))).toBe(0);
  });

  it("重复事件在非锚点日的命中也提醒；例外日不提醒；去重键按天独立", () => {
    localStorage.setItem(
      KEY("c1"),
      JSON.stringify({ "2026-09-09": [ev({ repeat: "weekly", excepted: ["2026-09-16"] })] })
    );
    expect(scanCalendarReminders(at(9, 30))).toBe(0); // 例外日
    localStorage.setItem(KEY("c1"), JSON.stringify({ "2026-09-09": [ev({ repeat: "weekly" })] }));
    // 预置昨天的去重键：不应影响今天的提醒。
    localStorage.setItem("focus-desk.cal-remind.c1.e1.2026-09-15", "1");
    expect(scanCalendarReminders(at(9, 30))).toBe(1);
  });

  it("提前量跨零点（00:10 事件提前 30 分）钳到 0 点起算", () => {
    localStorage.setItem(KEY("c1"), JSON.stringify({ "2026-09-16": [ev({ time: "00:10", remind: 30 })] }));
    expect(scanCalendarReminders(at(0, 0))).toBe(1);
  });

  /* P2-27：日历事件按 `focus-desk.calendar.<id>.v1` 键囤着，只按键枚举会让
     「画布上早已不存在」的实例继续弹提醒。语义与课表对齐：回收站中的实例仍
     算存活（可恢复），从所有视图与回收站里彻底消失（purge / 整表替换残留）
     后静默。 */
  it("P2-27：回收站中的日历实例仍提醒（可恢复，提醒不变）", () => {
    useWidgetStore.setState({
      instances: [],
      trash: [{ id: "c1", type: "calendar", x: 0, y: 0, w: 320, h: 220, z: 1, view: "home", deletedAt: "2026-09-15" }]
    });
    localStorage.setItem(KEY("c1"), JSON.stringify({ "2026-09-16": [ev({})] }));
    expect(scanCalendarReminders(at(9, 30))).toBe(1);
  });

  it("P2-27：purge 后（实例不在任何视图/回收站）不再提醒——即使数据桶残留", () => {
    // purge 走 removeInstanceData 删桶；整表替换（套模板 / 导入布局）只抹实例
    // 不清桶。两种「实例已不存在」的现场都必须静默。
    useWidgetStore.setState({ instances: [], trash: [] });
    localStorage.setItem(KEY("c1"), JSON.stringify({ "2026-09-16": [ev({})] }));
    expect(scanCalendarReminders(at(9, 30))).toBe(0);
    expect(notified()).toHaveLength(0);
  });

  it("P2-27：日历在非活动视图时仍提醒（跨视图存活口径）", () => {
    useWidgetStore.setState({
      instances: [],
      trash: [],
      views: [
        { id: "home", name: "Home" },
        { id: "work", name: "Work" }
      ],
      activeView: "home"
    });
    localStorage.setItem(
      "focus-desk.screen.0.widgets.work.v1",
      JSON.stringify([{ id: "c1", type: "calendar", x: 0, y: 0, w: 320, h: 220, z: 1 }])
    );
    localStorage.setItem(KEY("c1"), JSON.stringify({ "2026-09-16": [ev({})] }));
    expect(scanCalendarReminders(at(9, 30))).toBe(1);
  });
});

/* ------------------------------------------------------------------ */
/* FW1-02：上课提醒上移为 App 级单驱动（不依赖课表组件是否挂载）        */
/* ------------------------------------------------------------------ */

/** 2026-10-05 是周一：学期起点 = 该日 → 第 1 周、day=1。 */
const SEMESTER_START = "2026-10-05";
const ttConfigKey = (id: string) => `focus-desk.widget-config.${id}.v1`;

/**
 * 写入一份「今天有课」的课表配置。
 * 默认：周一第 3 节（10:00–10:45），weeks=[] 视为每周。
 */
function seedTimetableConfig(
  instanceId: string,
  opts: {
    extra?: Record<string, unknown>;
    sessions?: Record<string, unknown>[];
    /* P2-19：扫描只认**存活实例**（画布 ∪ 回收站）。默认把实例登记到画布，
       模拟真实场景；传 false 表示「已彻底删除」——配置键还在（purge 才删），
       但实例既不在地上也不在回收站里。 */
    live?: boolean;
  } = {}
): void {
  if (opts.live !== false) {
    useWidgetStore.setState((s) => ({
      instances: [
        ...s.instances.filter((i) => i.id !== instanceId),
        { id: instanceId, type: "timetable", x: 0, y: 0, w: 320, h: 220, z: 1 }
      ]
    }));
  }
  const sessions = opts.sessions ?? [
    {
      id: "s1",
      name: "高等数学",
      rawName: "高等数学",
      day: 1,
      startSection: 3,
      endSection: 3,
      weeks: [],
      weeksLabel: "每周",
      location: "教1-101",
      teacher: ""
    }
  ];
  localStorage.setItem(
    ttConfigKey(instanceId),
    JSON.stringify({
      data: { semesterStart: SEMESTER_START, totalWeeks: 20, sessions, importedAt: 1 },
      ...opts.extra
    })
  );
}

describe("scanTimetableReminders（实例存活即触发，无需渲染）", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    // P2-19：扫描按实例存活判定，用例间必须清干净（否则上一个用例的实例会让
    // 本用例的「已删除」断言误通过）。
    // P1-05：存活集合是**跨视图**的（逐视图 loadInstances ∪ 回收站），视图表也
    // 一并复位，避免上一用例写进其它视图布局键的实例串场。
    useWidgetStore.setState({
      instances: [],
      trash: [],
      views: [
        { id: "home", name: "Home" },
        { id: "work", name: "Work" }
      ],
      activeView: "home"
    });
  });
  afterEach(() => vi.useRealTimers());

  const at = (h: number, m: number) => new Date(2026, 9, 5, h, m, 0);

  it("课表组件从未渲染（实例在布局里但未挂载）时仍按下节课提醒", () => {
    seedTimetableConfig("tt1");
    // 09:40：距 10:00 的课还有 20 分钟 ≤ 30 → 发送。
    expect(scanTimetableReminders(at(9, 40))).toBe(1);
    expect(notified()).toHaveLength(1);
    expect(notified()[0][1]).toBe("上课提醒");
    expect(notified()[0][2]).toContain("高等数学");
    expect(notified()[0][2]).toContain("教1-101");
  });

  it("两个窗口同时扫描（同一时刻两轮）只发一次——去重键与组件期一致", () => {
    seedTimetableConfig("tt1");
    expect(scanTimetableReminders(at(9, 40))).toBe(1);
    expect(scanTimetableReminders(at(9, 40))).toBe(0);
    expect(notified()).toHaveLength(1);
  });

  it("已开课当节在 45 分钟宽限内补发；超宽限/尚早都不发", () => {
    seedTimetableConfig("tt1");
    expect(scanTimetableReminders(at(9, 0))).toBe(0); // 提前 60 分钟，未到点
    expect(scanTimetableReminders(at(10, 20))).toBe(1); // 已上 20 分钟，宽限内补发
    /* F4-14：补发分支 lead 为负，旧文案 `Math.max(lead, 0)` 恒输出「0 分钟后上 X」
       （课已经在上了却说还有 0 分钟）。到点/已开课应报「正在上 X」。 */
    expect(String(notified()[0][2])).toContain("正在上");
    expect(String(notified()[0][2])).not.toContain("0 分钟后上");
    localStorage.clear();
    seedTimetableConfig("tt1");
    expect(scanTimetableReminders(at(10, 50))).toBe(0); // 已过 50 分钟，超宽限
  });

  /* P2-19（FW1-02 修复不完整）：`removeWidget` 要到 purge 才删配置键，所以
     「彻底删除」前的 30 天里配置仍在。此前 App 级扫描只按配置键枚举，删掉的
     课表仍每天提醒（用户删了卡却关不掉提醒）。现在按实例存活（画布 ∪ 回收站）
     过滤，彻底删除后立即静默。 */
  it("P2-19：实例已彻底删除（配置键还在）→ 不再提醒", () => {
    seedTimetableConfig("tt1", { live: false });
    expect(scanTimetableReminders(at(9, 40))).toBe(0);
    expect(notified()).toHaveLength(0);
  });

  it("P2-19：实例在回收站里仍算存活（可恢复，提醒不变）", () => {
    seedTimetableConfig("tt1", { live: false });
    useWidgetStore.setState((s) => ({
      trash: [
        ...s.trash,
        {
          id: "tt1",
          type: "timetable",
          x: 0,
          y: 0,
          w: 320,
          h: 220,
          z: 1,
          view: "v1",
          deletedAt: new Date().toISOString()
        }
      ]
    }));
    expect(scanTimetableReminders(at(9, 40))).toBe(1);
  });

  /* P1-05：`st.instances` 只是**活动视图**的实例表（setActiveView 整体替换）。
     课表在别的视图里时此前被判「不存活」→ 当天所有上课提醒静默失效。 */
  it("P1-05：课表在非活动视图（持久化布局里）时仍提醒", () => {
    localStorage.setItem(
      "focus-desk.screen.0.widgets.work.v1",
      JSON.stringify([{ id: "tt1", type: "timetable", x: 0, y: 0, w: 320, h: 220, z: 1 }])
    );
    seedTimetableConfig("tt1", { live: false });
    expect(useWidgetStore.getState().instances).toHaveLength(0); // 活动视图里确实没有
    expect(scanTimetableReminders(at(9, 40))).toBe(1);
    expect(notified()).toHaveLength(1);
  });

  /* P2-28：重复 / 空白 session id 曾经每轮 sanitize 都重生随机串，而提醒去重键
     含 sessionId 且扫描每 30s 重读配置不回写 → 同一节课每 30s 重发一次。派生
     改为确定性哈希后，两轮扫描只发一条。 */
  it("P2-28：空白 session id 的课表两轮扫描只发一次（派生 id 稳定）", () => {
    seedTimetableConfig("tt1", {
      sessions: [
        {
          id: "  ",
          name: "高等数学",
          rawName: "高等数学",
          day: 1,
          startSection: 3,
          endSection: 3,
          weeks: [],
          weeksLabel: "每周",
          location: "",
          teacher: ""
        }
      ]
    });
    expect(scanTimetableReminders(at(9, 40))).toBe(1);
    // 09:41 仍在「提前 30 分钟」窗口内：去重键稳定 → 不重发。
    expect(scanTimetableReminders(at(9, 41))).toBe(0);
    expect(notified()).toHaveLength(1);
  });

  /* P2-19：导入生成的 session id 每次从 0 开始（g0/l0），两套课表撞 id 时
     去重键必须先到者占位、后者当天静默漏报。键加实例维度后各报各的。 */
  it("P2-19：两套课表同日同 id 的课也各报一条（去重键带实例维度）", () => {
    seedTimetableConfig("tt1");
    seedTimetableConfig("tt2", {
      sessions: [
        {
          id: "s1",
          name: "线性代数",
          rawName: "线性代数",
          day: 1,
          startSection: 3,
          endSection: 3,
          weeks: [],
          weeksLabel: "每周",
          location: "",
          teacher: ""
        }
      ]
    });
    expect(scanTimetableReminders(at(9, 40))).toBe(2);
    const names = notified().map((c) => String(c[2]));
    expect(names.some((n) => n.includes("高等数学"))).toBe(true);
    expect(names.some((n) => n.includes("线性代数"))).toBe(true);
  });

  /* P3：同槽两门课（同 day/startSection、不同 session id）此前永远只报第一节
     ——两个 `slots.find` 恒取同一候选，markReminded 失败（该节已报）后直接
     continue，第二节当天静默。修复后候选按「下一节优先、同槽稳定序」逐个尝试：
     首轮报第一节，下一轮（≤30s）补报第二节，第三轮 0 条。 */
  it("P3：同 day/startSection 两节不同 id——首轮 1 条、次轮补报第二节、第三轮 0", () => {
    seedTimetableConfig("tt1", {
      sessions: [
        {
          id: "s1",
          name: "高等数学",
          rawName: "高等数学",
          day: 1,
          startSection: 3,
          endSection: 3,
          weeks: [],
          weeksLabel: "每周",
          location: "",
          teacher: ""
        },
        {
          id: "s2",
          name: "线性代数",
          rawName: "线性代数",
          day: 1,
          startSection: 3,
          endSection: 3,
          weeks: [],
          weeksLabel: "每周",
          location: "",
          teacher: ""
        }
      ]
    });
    // 首轮：只报一条，同槽稳定序 = sessions 原序（高等数学在前）。
    expect(scanTimetableReminders(at(9, 40))).toBe(1);
    expect(String(notified()[0][2])).toContain("高等数学");
    // 次轮（09:41 仍在提前 30 分钟窗口）：s1 已被去重键占位，补报 s2。
    expect(scanTimetableReminders(at(9, 41))).toBe(1);
    expect(String(notified()[1][2])).toContain("线性代数");
    // 第三轮：两节当天都已报过 → 0 条。
    expect(scanTimetableReminders(at(9, 42))).toBe(0);
    expect(notified()).toHaveLength(2);
  });

  it("实例关掉「上课提醒」开关即跳过", () => {
    seedTimetableConfig("tt1", { extra: { classReminder: false } });
    expect(scanTimetableReminders(at(9, 40))).toBe(0);
    expect(notified()).toHaveLength(0);
  });

  it("没有课表数据的实例不误报（其它小组件配置同在一个 key 空间）", () => {
    localStorage.setItem(ttConfigKey("clock1"), JSON.stringify({ showSeconds: true }));
    expect(scanTimetableReminders(at(9, 40))).toBe(0);
  });

  it("多个课表实例各报各的（不同课程各一条）", () => {
    seedTimetableConfig("tt1");
    seedTimetableConfig("tt2", {
      sessions: [
        {
          id: "s2",
          name: "线性代数",
          rawName: "线性代数",
          day: 1,
          startSection: 3,
          endSection: 3,
          weeks: [],
          weeksLabel: "每周",
          location: "",
          teacher: ""
        }
      ]
    });
    expect(scanTimetableReminders(at(9, 40))).toBe(2);
    expect(notified()).toHaveLength(2);
  });
});

describe("TimetableReminderHost（App 级单驱动宿主）", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 9, 5, 9, 40, 0));
  });
  afterEach(() => vi.useRealTimers());

  it("挂载即扫一轮；周期 tick 不重复发（去重键兜住双窗口）", () => {
    seedTimetableConfig("tt1");
    const tree = () =>
      createElement("div", null, createElement(TimetableReminderHost), createElement(TimetableReminderHost));
    // 两个 Host = 两个 widget 窗口各自挂载（去重键在共享 localStorage 上）。
    render(tree());
    expect(sourceNotify).toHaveBeenCalledTimes(1);
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(sourceNotify).toHaveBeenCalledTimes(1);
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(sourceNotify).toHaveBeenCalledTimes(1);
  });

  it("文档隐藏时跳过 tick（不当作错过补发）", () => {
    seedTimetableConfig("tt1");
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    render(createElement(TimetableReminderHost));
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(sourceNotify).not.toHaveBeenCalled();
    hidden.mockRestore();
  });
});

/* P3-22：日历调度器此前只在 30s 周期回调里扫描——启动 / 系统唤醒回来后，
   窗口 [开始−提醒, 开始+宽限] 内的事件要空等最多 30s 才补发（临近关机前最
   后一刻的事件常被宽限窗口吃掉）。首轮立即扫描，与课表侧 Host 的 tick() 对齐。 */
describe("startCalendarReminderScheduler（P3-22 首轮立即扫描）", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 8, 16, 9, 30, 0));
    useWidgetStore.setState({
      instances: [{ id: "c1", type: "calendar", x: 0, y: 0, w: 320, h: 220, z: 1 }],
      trash: [],
      views: [{ id: "home", name: "Home" }],
      activeView: "home"
    });
  });
  afterEach(() => vi.useRealTimers());

  it("启动时立即扫一轮（不等 30s），之后按 30s 节拍且去重", () => {
    localStorage.setItem(KEY("c1"), JSON.stringify({ "2026-09-16": [ev({})] }));
    const stop = startCalendarReminderScheduler();
    // 未推进任何定时器：启动当下就补发了错过的提醒。
    expect(sourceNotify).toHaveBeenCalledTimes(1);
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(sourceNotify).toHaveBeenCalledTimes(1); // 同天已去重
    stop();
  });

  it("文档隐藏时首轮也跳过（不当作错过补发）", () => {
    localStorage.setItem(KEY("c1"), JSON.stringify({ "2026-09-16": [ev({})] }));
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    const stop = startCalendarReminderScheduler();
    expect(sourceNotify).not.toHaveBeenCalled();
    hidden.mockRestore();
    stop();
  });
});
