import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { useAppStore } from "../../store/app-store";
/**
 * CalendarWidget 组件级回归（渲染 / 编辑流 / 删除语义 / 时间线交互）：
 * 纯函数层（shared/ics/reminders）已有单测，这里覆盖组件把它们串起来的
 * 行为——2026-10 重构后默认落地月历页（选中日默认 null）、点格进日详情、
 * 自研时/分输入、常驻删除菜单、拖拽移动/改时长、仅此日编辑分裂、
 * 空白点击预填、搜索跳转（友好日期）、月格方向键移焦。
 * holiday-update mock（杜绝测试内网络）；定时器 fake（Date 固定在
 * 2026-10-08 周四 10:00）。
 */
vi.mock("../../lib/holiday-update", () => ({
  ensureHolidayData: () => Promise.resolve(),
  subscribeRemoteHolidays: () => () => {},
  remoteHoliday: () => null,
  remoteHolidayVersion: () => 0
}));

import { CalendarWidget } from "./CalendarWidget";

const KEY = (id: string) => `focus-desk.calendar.${id}.v1`;
const flush = () => act(async () => {});

/** v2 事件构造器（与 calendar-shared 契约一致）。 */
const ev = (p: Record<string, unknown>): Record<string, unknown> => ({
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

const readEvents = (id: string) => JSON.parse(localStorage.getItem(KEY(id)) ?? "{}");

/** 点月格进入某天的日详情页（默认只渲染月历页）。 */
const openDay = (y: number, m: number, d: number) =>
  fireEvent.click(screen.getByRole("button", { name: new RegExp(`${y}年${m}月${d}日`) }));
const openToday = () => openDay(2026, 10, 8);

/** 自研 TimeField：分别填时/分（两位补齐后 onChange 提交 "HH:MM"）。 */
const setClock = (hLabel: string, mLabel: string, h: string, m: string) => {
  fireEvent.change(screen.getByLabelText(hLabel), { target: { value: h } });
  fireEvent.change(screen.getByLabelText(mLabel), { target: { value: m } });
};

beforeEach(() => {
  localStorage.clear();
  useAppStore.setState({ tasks: [], deadlines: [] });
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  vi.setSystemTime(new Date(2026, 9, 8, 10, 0, 0)); // 2026-10-08 周四 10:00
});
afterEach(() => vi.useRealTimers());

/** 时间线滚动容器的 getBoundingClientRect mock（固定像素网格，52px/小时）。 */
const mockRects = () => {
  const spy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect");
  spy.mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains("widget-cal-tl-canvas")) {
      return { top: 0, left: 0, width: 300, height: 780, right: 300, bottom: 780, x: 0, y: 0, toJSON: () => ({}) };
    }
    return { top: 0, left: 0, width: 300, height: 100, right: 300, bottom: 100, x: 0, y: 0, toJSON: () => ({}) };
  });
  return spy;
};

describe("CalendarWidget 组件级回归", () => {
  it("默认落在月历页（无详情）；点日期进入日详情：周条 + 空时间线骨架", () => {
    render(<CalendarWidget instanceId="cw1" />);
    // 默认没有日详情。
    expect(document.querySelector(".widget-cal-detail")).toBeNull();
    expect(document.querySelector(".widget-cal-weekstrip")).toBeNull();
    openToday();
    // 详情标题：今天日期 + 星期四。
    expect(screen.getByText("2026年10月 星期四", { exact: false })).toBeTruthy();
    const strip = document.querySelector(".widget-cal-weekstrip");
    expect(strip?.querySelectorAll(".widget-cal-weekstrip-day")).toHaveLength(7);
    expect(strip?.querySelector(".today")?.getAttribute("data-wsdate")).toBe("2026-10-08");
    expect(document.querySelectorAll(".widget-cal-tl-hours span").length).toBeGreaterThanOrEqual(15);
    expect(screen.getByText(/暂无安排/)).toBeTruthy();
  });

  it("月格返回键可关闭详情回到月历；月格保持选中高亮", () => {
    render(<CalendarWidget instanceId="cw1b" />);
    openToday();
    expect(document.querySelector(".widget-cal-detail")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "返回月历" }));
    expect(document.querySelector(".widget-cal-detail")).toBeNull();
    expect(document.querySelector('[data-cdate="2026-10-08"].today.selected')).toBeTruthy();
  });

  it("点月格换天：详情切换 + 周条选中移动", () => {
    render(<CalendarWidget instanceId="cw1c" />);
    fireEvent.click(screen.getByRole("button", { name: /2026年10月10日 星期六/ }));
    expect(screen.getByText("2026年10月 星期六", { exact: false })).toBeTruthy();
    const strip = document.querySelector(".widget-cal-weekstrip");
    expect(strip?.querySelector(".selected")?.getAttribute("data-wsdate")).toBe("2026-10-10");
  });

  it("添加定时事件：时/分输入提交 → localStorage 落盘 + 时间线出块 + 空态消失", async () => {
    render(<CalendarWidget instanceId="cw2" />);
    openToday();
    // 添加行默认全天态，先切回定时再填时刻。
    fireEvent.click(screen.getByRole("button", { name: "全天" }));
    setClock("开始小时", "开始分钟", "14", "00");
    fireEvent.change(screen.getByPlaceholderText("添加事件…"), { target: { value: "下午评审" } });
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    await flush();
    const stored = readEvents("cw2");
    expect(stored["2026-10-08"]).toHaveLength(1);
    expect(stored["2026-10-08"][0]).toMatchObject({ text: "下午评审", time: "14:00" });
    expect(screen.getByRole("button", { name: /14:00.*下午评审/ })).toBeTruthy();
    expect(screen.queryByText(/暂无安排/)).toBeNull();
  });

  it("时间逐位键入：第二位不被拒收；首位 3–9 直接成立；结束跟随开始保持时长", async () => {
    render(<CalendarWidget instanceId="cw2t" />);
    openToday();
    fireEvent.click(screen.getByRole("button", { name: "全天" }));
    const h = screen.getByLabelText("开始小时") as HTMLInputElement;
    const m = screen.getByLabelText("开始分钟") as HTMLInputElement;
    // 回归：旧实现键入 "1" 即补零成 "01"，maxLength=2 拒收第二位。
    fireEvent.change(h, { target: { value: "1" } });
    expect(h.value).toBe("1");
    fireEvent.change(h, { target: { value: "14" } });
    expect(h.value).toBe("14");
    fireEvent.change(m, { target: { value: "3" } });
    expect(m.value).toBe("3");
    fireEvent.change(m, { target: { value: "30" } });
    // 结束 15:00 → 开始改到 9 点（单个 9 直接成立），结束平移保持 30 分钟时长。
    setClock("结束小时", "结束分钟", "15", "00");
    fireEvent.change(h, { target: { value: "9" } });
    fireEvent.blur(h);
    expect(h.value).toBe("09");
    expect((screen.getByLabelText("结束小时") as HTMLInputElement).value).toBe("10");
    expect((screen.getByLabelText("结束分钟") as HTMLInputElement).value).toBe("00");
    fireEvent.change(screen.getByPlaceholderText("添加事件…"), { target: { value: "晨会" } });
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    await flush();
    expect(readEvents("cw2t")["2026-10-08"][0]).toMatchObject({ time: "09:30", endTime: "10:00" });
  });

  it("添加全天事件：进置顶区而非时间轴（全天开关默认开）", async () => {
    render(<CalendarWidget instanceId="cw3" />);
    openToday();
    fireEvent.change(screen.getByPlaceholderText("添加事件…"), { target: { value: "全天事项" } });
    fireEvent.click(screen.getByRole("button", { name: "添加" }));
    await flush();
    const chip = document.querySelector(".widget-cal-allday-chip.event");
    expect(chip?.textContent).toContain("全天事项");
    expect(readEvents("cw3")["2026-10-08"][0].time).toBe("");
  });

  it("全天开关切回定时：时刻字段恢复（结束日字段让位给结束时间）", () => {
    render(<CalendarWidget instanceId="cw3b" />);
    openToday();
    expect(screen.queryByLabelText("开始小时")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "全天" }));
    expect(screen.getByLabelText("开始小时")).toBeTruthy();
  });

  it("删除非重复事件：删除菜单常驻——点删除按钮 → 弹层确认 → 落删 → 撤销恢复", async () => {
    localStorage.setItem(
      KEY("cw4"),
      JSON.stringify({ "2026-10-08": [ev({ id: "d1", text: "临时会", time: "15:00" })] })
    );
    render(<CalendarWidget instanceId="cw4" />);
    openToday();
    // 第一次点删除 → 常驻确认菜单（不再有 2s 倒计时）。
    fireEvent.click(screen.getByTitle("删除事件"));
    const menu = document.querySelector(".widget-cal-delmenu");
    expect(menu).toBeTruthy();
    expect(within(menu as HTMLElement).getByText("删除事件？")).toBeTruthy();
    fireEvent.click(within(menu as HTMLElement).getByRole("button", { name: "删除" }));
    await flush();
    expect(readEvents("cw4")["2026-10-08"]).toBeUndefined();
    expect(screen.getByText(/已删除.*临时会/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "撤销" }));
    await flush();
    expect(readEvents("cw4")["2026-10-08"]).toHaveLength(1);
  });

  it("删除菜单：点击外部关闭（不删除任何事件）", async () => {
    localStorage.setItem(
      KEY("cw4b"),
      JSON.stringify({ "2026-10-08": [ev({ id: "d1", text: "临时会", time: "15:00" })] })
    );
    render(<CalendarWidget instanceId="cw4b" />);
    openToday();
    fireEvent.click(screen.getByTitle("删除事件"));
    expect(document.querySelector(".widget-cal-delmenu")).toBeTruthy();
    fireEvent.mouseDown(document.body);
    expect(document.querySelector(".widget-cal-delmenu")).toBeNull();
    expect(readEvents("cw4b")["2026-10-08"]).toHaveLength(1);
  });

  it("删除重复事件：三选一菜单，「仅此日」把查看日写进例外", async () => {
    localStorage.setItem(
      KEY("cw5"),
      JSON.stringify({ "2026-10-01": [ev({ id: "r1", text: "每周会", time: "09:00", repeat: "weekly" })] })
    );
    render(<CalendarWidget instanceId="cw5" />);
    openToday();
    fireEvent.click(screen.getByTitle("删除事件"));
    fireEvent.click(screen.getByRole("button", { name: "仅此日" }));
    await flush();
    const stored = readEvents("cw5");
    expect(stored["2026-10-01"][0].excepted).toContain("2026-10-08");
    expect(screen.queryByRole("button", { name: /09:00.*每周会/ })).toBeNull();
  });

  it("编辑重复事件：仅此日保存触发系列分裂（当日单次 + 新锚点续系列）", async () => {
    localStorage.setItem(
      KEY("cw6"),
      JSON.stringify({ "2026-10-08": [ev({ id: "r2", text: "每周例会", time: "09:00", repeat: "weekly" })] })
    );
    render(<CalendarWidget instanceId="cw6" />);
    openToday();
    fireEvent.click(screen.getByRole("button", { name: /09:00.*每周例会/ }));
    const editor = document.querySelector(".widget-cal-pop-add") as HTMLElement;
    expect(within(editor).getByRole("button", { name: "整个系列" })).toBeTruthy();
    fireEvent.change(within(editor).getByPlaceholderText("修改事件…"), { target: { value: "每周例会（改）" } });
    fireEvent.click(within(editor).getByRole("button", { name: "仅此日" }));
    fireEvent.click(within(editor).getByRole("button", { name: "保存" }));
    await flush();
    const stored = readEvents("cw6");
    expect(stored["2026-10-08"][0]).toMatchObject({ text: "每周例会（改）", repeat: "none" });
    expect(stored["2026-10-15"]).toHaveLength(1);
    expect(stored["2026-10-15"][0]).toMatchObject({ text: "每周例会", repeat: "weekly" });
  });

  it("时间轴空白点击：15 分钟吸附预填添加行（时/分同步）", () => {
    const spy = mockRects();
    try {
      render(<CalendarWidget instanceId="cw7" />);
      openToday();
      const canvas = document.querySelector(".widget-cal-tl-canvas") as HTMLElement;
      fireEvent.click(canvas, { clientY: 150 }); // 150/52≈2.88h → 10:00
      expect((screen.getByLabelText("开始小时") as HTMLInputElement).value).toBe("10");
      expect((screen.getByLabelText("开始分钟") as HTMLInputElement).value).toBe("00");
    } finally {
      spy.mockRestore();
    }
  });

  it("快速创建已打开时再点时间轴空白：不覆盖已选时刻（防丢草稿）", () => {
    const spy = mockRects();
    try {
      render(<CalendarWidget instanceId="cw7b" />);
      openToday();
      const canvas = document.querySelector(".widget-cal-tl-canvas") as HTMLElement;
      fireEvent.click(canvas, { clientY: 150 }); // 10:00
      fireEvent.click(canvas, { clientY: 300 }); // ~13:00，应被忽略
      expect((screen.getByLabelText("开始小时") as HTMLInputElement).value).toBe("10");
    } finally {
      spy.mockRestore();
    }
  });

  it("搜索：友好日期（M月D日 周X）命中、点击跳转并选中该日", async () => {
    localStorage.setItem(
      KEY("cw8"),
      JSON.stringify({
        "2026-09-20": [ev({ id: "s1", text: "秋游", time: "08:00" })],
        "2026-10-08": [ev({ id: "s2", text: "日常站会", time: "09:00" })]
      })
    );
    render(<CalendarWidget instanceId="cw8" />);
    fireEvent.click(screen.getByRole("button", { name: "搜索事件" }));
    fireEvent.change(screen.getByPlaceholderText("搜索事件 / 地点 / 备注…"), { target: { value: "秋游" } });
    fireEvent.click(screen.getByRole("option", { name: /9月20日 星期日/ }));
    await flush();
    expect(screen.getByText("2026年9月 星期日", { exact: false })).toBeTruthy();
    expect(screen.getByRole("button", { name: /08:00.*秋游/ })).toBeTruthy();
  });

  it("搜索：方向键循环高亮、Enter 激活（键盘导航）", () => {
    localStorage.setItem(
      KEY("cw8b"),
      JSON.stringify({
        "2026-10-08": [ev({ id: "a", text: "网球", time: "08:00" })],
        "2026-10-09": [ev({ id: "b", text: "网络会议", time: "09:00" })]
      })
    );
    render(<CalendarWidget instanceId="cw8b" />);
    fireEvent.click(screen.getByRole("button", { name: "搜索事件" }));
    const input = screen.getByPlaceholderText("搜索事件 / 地点 / 备注…");
    fireEvent.change(input, { target: { value: "网" } });
    const options = document.querySelectorAll(".widget-cal-search-results button");
    expect(options.length).toBe(2);
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(options[1].className).toContain("active");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(options[0].className).toContain("active"); // 回绕
    fireEvent.keyDown(input, { key: "Enter" });
    // 激活第一条（10-08 网球，按日期排序）。
    expect(screen.getByText("2026年10月 星期四", { exact: false })).toBeTruthy();
  });

  it("月格方向键：ArrowRight 移焦下一天（不跨月、不打断浏览跳进详情）", () => {
    render(<CalendarWidget instanceId="cw9" />);
    const cell = document.querySelector('[data-cdate="2026-10-08"]') as HTMLElement;
    cell.focus();
    fireEvent.keyDown(cell, { key: "ArrowRight" });
    expect(document.querySelector('[data-cdate="2026-10-09"].selected')).toBeTruthy();
    // 仍停留在月历页。
    expect(document.querySelector(".widget-cal-detail")).toBeNull();
  });

  it("拖拽调时刻：pointer 下移 78px（1.5h → 吸附 90min）落盘新时刻、时长保持", () => {
    const spy = mockRects();
    try {
      localStorage.setItem(
        KEY("cw10"),
        JSON.stringify({ "2026-10-08": [ev({ id: "g1", text: "可拖会", time: "09:00", endTime: "10:00" })] })
      );
      render(<CalendarWidget instanceId="cw10" />);
      openToday();
      const block = screen.getByRole("button", { name: /09:00–10:00 可拖会/ });
      const ptr = (type: string, init: { clientY?: number } = {}) =>
        new MouseEvent(type, { button: 0, bubbles: true, clientY: init.clientY });
      fireEvent(block, ptr("pointerdown", { clientY: 100 }));
      fireEvent(block, ptr("pointermove", { clientY: 178 }));
      fireEvent(block, ptr("pointerup"));
      const stored = readEvents("cw10")["2026-10-08"][0];
      expect(stored).toMatchObject({ time: "10:30", endTime: "11:30" });
    } finally {
      spy.mockRestore();
    }
  });

  it("拖底边改时长：resize pointer 下移 52px（+60min）只改结束时间", () => {
    const spy = mockRects();
    try {
      localStorage.setItem(
        KEY("cw10b"),
        JSON.stringify({ "2026-10-08": [ev({ id: "g1b", text: "拉伸会", time: "09:00", endTime: "10:00" })] })
      );
      render(<CalendarWidget instanceId="cw10b" />);
      openToday();
      const handle = document.querySelector(".widget-cal-tl-ev-resize") as HTMLElement;
      const ptr = (type: string, clientY?: number) => new MouseEvent(type, { button: 0, bubbles: true, clientY });
      fireEvent(handle, ptr("pointerdown", 100));
      fireEvent(handle, ptr("pointermove", 152)); // +52px = +60min
      fireEvent(handle, ptr("pointerup"));
      expect(readEvents("cw10b")["2026-10-08"][0]).toMatchObject({ time: "09:00", endTime: "11:00" });
    } finally {
      spy.mockRestore();
    }
  });

  it("Alt+方向键：Alt+↓ 增加 15 分钟时长；普通 ↓ 仍移动时刻", () => {
    localStorage.setItem(
      KEY("cw12b"),
      JSON.stringify({ "2026-10-08": [ev({ id: "g3b", text: "时长会", time: "09:00", endTime: "09:30" })] })
    );
    render(<CalendarWidget instanceId="cw12b" />);
    openToday();
    const block = screen.getByRole("button", { name: /09:00–09:30 时长会/ });
    fireEvent.keyDown(block, { key: "ArrowDown", altKey: true });
    expect(readEvents("cw12b")["2026-10-08"][0]).toMatchObject({ time: "09:00", endTime: "09:45" });
  });

  it("拖拽阈值内（≤4px）视为点击：进编辑而非改时刻", () => {
    localStorage.setItem(
      KEY("cw11"),
      JSON.stringify({ "2026-10-08": [ev({ id: "g2", text: "点击会", time: "09:00" })] })
    );
    render(<CalendarWidget instanceId="cw11" />);
    openToday();
    const block = screen.getByRole("button", { name: /09:00.*点击会/ });
    const ptr = (type: string, clientY?: number) => new MouseEvent(type, { button: 0, bubbles: true, clientY });
    fireEvent(block, ptr("pointerdown", 100));
    fireEvent(block, ptr("pointermove", 103));
    fireEvent(block, ptr("pointerup"));
    fireEvent.click(block);
    expect(screen.getByPlaceholderText("修改事件…")).toBeTruthy();
    expect(readEvents("cw11")["2026-10-08"][0].time).toBe("09:00");
  });

  it("带截止时间的待办：月格计数/置顶区显示时刻/行内勾选完成/搜索可命中", async () => {
    act(() =>
      useAppStore.setState({
        tasks: [
          {
            id: "t1",
            title: "交实验报告",
            completed: false,
            createdAt: "2026-10-01T08:00:00.000Z",
            dueAt: new Date(2026, 9, 8, 18, 0).toISOString(),
            priority: 0,
            tags: [],
            sortOrder: 0
          }
        ]
      })
    );
    render(<CalendarWidget instanceId="cw-task" />);
    // 月格 aria 计数含待办。
    expect(screen.getByRole("button", { name: /2026年10月8日.*1 条安排/ })).toBeTruthy();
    openToday();
    // 置顶区出现待办 chip（琥珀类）与截止时刻。
    const chip = document.querySelector(".widget-cal-allday-chip.task");
    expect(chip?.textContent).toContain("交实验报告");
    expect(chip?.textContent).toContain("18:00");
    // 搜索命中。
    fireEvent.click(screen.getByRole("button", { name: "搜索事件" }));
    fireEvent.change(screen.getByPlaceholderText("搜索事件 / 地点 / 备注…"), { target: { value: "实验报告" } });
    expect(screen.getByRole("option", { name: /实验报告/ })).toBeTruthy();
    fireEvent.keyDown(screen.getByPlaceholderText("搜索事件 / 地点 / 备注…"), { key: "Escape" });
    // 行内勾选：任务完成后从日历消失（与今日概览同口径，只收未完成）。
    fireEvent.click(screen.getByRole("button", { name: "完成待办" }));
    await flush();
    expect(document.querySelector(".widget-cal-allday-chip.task")).toBeNull();
    expect(useAppStore.getState().tasks[0].completed).toBe(true);
  });

  it("无截止时间的待办 / 已完成待办：不进日历", () => {
    act(() =>
      useAppStore.setState({
        tasks: [
          {
            id: "t-nodue",
            title: " someday 无截止",
            completed: false,
            createdAt: "2026-10-01T08:00:00.000Z",
            dueAt: "",
            priority: 0,
            tags: [],
            sortOrder: 0
          },
          {
            id: "t-done",
            title: "已完成",
            completed: true,
            createdAt: "2026-10-01T08:00:00.000Z",
            dueAt: new Date(2026, 9, 8, 12, 0).toISOString(),
            priority: 0,
            tags: [],
            sortOrder: 0
          }
        ]
      })
    );
    render(<CalendarWidget instanceId="cw-task2" />);
    expect(screen.queryByRole("button", { name: /条安排/ })).toBeNull();
    openToday();
    expect(document.querySelector(".widget-cal-allday-chip.task")).toBeNull();
  });

  it("DDL 截止日：月格计数 + 置顶区红色 chip（含完成划线）", () => {
    act(() =>
      useAppStore.setState({
        deadlines: [
          {
            id: "dl1",
            title: "论文初稿",
            dueAt: new Date(2026, 9, 8, 23, 59).toISOString(),
            notified: false,
            completed: false,
            notifiedTiers: [],
            repeat: "none"
          }
        ]
      })
    );
    render(<CalendarWidget instanceId="cw-ddl" />);
    expect(screen.getByRole("button", { name: /2026年10月8日.*1 条安排/ })).toBeTruthy();
    openToday();
    const chip = document.querySelector(".widget-cal-allday-chip.ddl");
    expect(chip?.textContent).toContain("论文初稿");
  });

  it("块上方向键：ArrowDown ±15 分钟落盘（Shift=±60）", () => {
    localStorage.setItem(
      KEY("cw12"),
      JSON.stringify({ "2026-10-08": [ev({ id: "g3", text: "键盘会", time: "09:00", endTime: "09:30" })] })
    );
    render(<CalendarWidget instanceId="cw12" />);
    openToday();
    const block = screen.getByRole("button", { name: /09:00–09:30 键盘会/ });
    fireEvent.keyDown(block, { key: "ArrowDown" });
    expect(readEvents("cw12")["2026-10-08"][0]).toMatchObject({ time: "09:15", endTime: "09:45" });
    fireEvent.keyDown(block, { key: "ArrowUp", shiftKey: true });
    expect(readEvents("cw12")["2026-10-08"][0]).toMatchObject({ time: "08:15", endTime: "08:45" });
  });
});

/** 2026-10-09 第七轮审查修复回归：WD-1（编辑器冻结分裂日）、WD-4（仅此日
 *  删除撤销与系列分裂正交）、WD-8（换天草稿存活）。 */
describe("CalendarWidget · WD-1 / WD-4 / WD-8（2026-10）", () => {
  it("WD-1：编辑器打开后换天再「仅此日」保存——分裂发生在打开编辑器那天", async () => {
    localStorage.setItem(
      KEY("w1"),
      JSON.stringify({ "2026-10-08": [ev({ id: "w1r", text: "每周例会", time: "09:00", repeat: "weekly" })] })
    );
    render(<CalendarWidget instanceId="w1" />);
    openToday();
    fireEvent.click(screen.getByRole("button", { name: /09:00.*每周例会/ }));
    expect(document.querySelector(".widget-cal-pop-add")).toBeTruthy();
    // 编辑器常驻期间换天（点周条周五 10-09）。
    fireEvent.click(document.querySelector('[data-wsdate="2026-10-09"]') as HTMLElement);
    const editor = document.querySelector(".widget-cal-pop-add") as HTMLElement;
    fireEvent.change(within(editor).getByPlaceholderText("修改事件…"), { target: { value: "每周例会（改）" } });
    fireEvent.click(within(editor).getByRole("button", { name: "仅此日" }));
    fireEvent.click(within(editor).getByRole("button", { name: "保存" }));
    await flush();
    const stored = readEvents("w1");
    expect(stored["2026-10-08"][0]).toMatchObject({ text: "每周例会（改）", repeat: "none" });
    expect(Object.keys(stored)).not.toContain("2026-10-09");
    expect(stored["2026-10-15"]).toHaveLength(1);
  });

  it("WD-4：仅此日删除 → 仅此日编辑叠加后撤销——例外移回、分裂产物保留", async () => {
    localStorage.setItem(
      KEY("w2"),
      JSON.stringify({ "2026-10-05": [ev({ id: "w2r", text: "晨会", time: "09:00", repeat: "daily" })] })
    );
    render(<CalendarWidget instanceId="w2" />);
    openToday(); // 10-08（daily 命中）
    fireEvent.click(screen.getByTitle("删除事件"));
    fireEvent.click(screen.getByRole("button", { name: "仅此日" }));
    await flush();
    expect(readEvents("w2")["2026-10-05"][0].excepted).toContain("2026-10-08");
    fireEvent.click(document.querySelector('[data-wsdate="2026-10-09"]') as HTMLElement);
    fireEvent.click(screen.getByRole("button", { name: /09:00.*晨会/ }));
    const editor = document.querySelector(".widget-cal-pop-add") as HTMLElement;
    fireEvent.change(within(editor).getByPlaceholderText("修改事件…"), { target: { value: "晨会（改）" } });
    fireEvent.click(within(editor).getByRole("button", { name: "仅此日" }));
    fireEvent.click(within(editor).getByRole("button", { name: "保存" }));
    await flush();
    expect(readEvents("w2")["2026-10-05"][0]).toMatchObject({ repeatUntil: "2026-10-08" });
    expect(readEvents("w2")["2026-10-09"][0]).toMatchObject({ text: "晨会（改）", repeat: "none" });
    expect(readEvents("w2")["2026-10-10"]).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "撤销" }));
    await flush();
    const stored = readEvents("w2");
    expect(stored["2026-10-05"][0].excepted).not.toContain("2026-10-08");
    expect(stored["2026-10-05"][0].repeatUntil).toBe("2026-10-08");
    expect(stored["2026-10-09"][0].text).toBe("晨会（改）");
    expect(stored["2026-10-10"]).toHaveLength(1);
  });

  it("搜索 combobox 使用唯一结果 ID，并点击后关闭且焦点回到触发器", () => {
    render(<CalendarWidget instanceId="aria-search" />);
    const trigger = screen.getByRole("button", { name: "搜索事件" });
    fireEvent.click(trigger);
    const input = screen.getByRole("combobox");
    expect(input.getAttribute("aria-controls")).toMatch(/-results$/);
    expect(input.getAttribute("aria-controls")).not.toBe("widget-cal-search-list");
    fireEvent.keyDown(input, { key: "Escape" });
    expect(document.activeElement).toBe(trigger);
  });

  it("月格 Home/End 与 PageDown 跨月移动并保持焦点游标", () => {
    render(<CalendarWidget instanceId="month-keys" />);
    const cell = document.querySelector('[data-cdate="2026-10-08"]') as HTMLElement;
    cell.focus();
    fireEvent.keyDown(cell, { key: "End" });
    expect(document.querySelector('[data-cdate="2026-10-31"].selected')).toBeTruthy();
    const end = document.querySelector('[data-cdate="2026-10-31"]') as HTMLElement;
    fireEvent.keyDown(end, { key: "PageDown" });
    expect(document.querySelector('[data-cdate="2026-11-30"].selected')).toBeTruthy();
  });

  it("时间轴空白竖拖框选：预填开始 + 结束时刻（15 分钟吸附），松手不再触发单击创建", () => {
    const spy = mockRects();
    try {
      render(<CalendarWidget instanceId="sweep" />);
      openToday();
      const canvas = document.querySelector(".widget-cal-tl-canvas") as HTMLElement;
      const ptr = (type: string, clientY: number) => new MouseEvent(type, { button: 0, bubbles: true, clientY });
      // hourStart 由 layoutTimeline 决定（空日 7 点起）；156px = 3h → 10:00，260px = 5h → 12:00。
      fireEvent(canvas, ptr("pointerdown", 156));
      fireEvent(canvas, ptr("pointermove", 200));
      expect(document.querySelector(".widget-cal-tl-ghost")).toBeTruthy();
      fireEvent(canvas, ptr("pointermove", 260));
      fireEvent(canvas, ptr("pointerup", 260));
      fireEvent.click(canvas, { clientY: 260 });
      expect((screen.getByLabelText("开始小时") as HTMLInputElement).value).toBe("10");
      expect((screen.getByLabelText("开始分钟") as HTMLInputElement).value).toBe("00");
      expect((screen.getByLabelText("结束小时") as HTMLInputElement).value).toBe("12");
      expect(document.querySelector(".widget-cal-tl-ghost")).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  it("快捷键：T 回到今天（只高亮不进详情）、/ 打开搜索、Esc 关闭详情、N 新建", () => {
    render(<CalendarWidget instanceId="keys" />);
    const root = document.querySelector(".widget-calendar") as HTMLElement;
    fireEvent.click(screen.getByRole("button", { name: "下个月" }));
    expect(document.querySelector('[data-cdate="2026-11-15"]:not(.adjacent)')).toBeTruthy();
    fireEvent.keyDown(root, { key: "t" });
    expect(document.querySelector('[data-cdate="2026-10-08"].today.selected')).toBeTruthy();
    expect(document.querySelector(".widget-cal-detail")).toBeNull();
    fireEvent.keyDown(root, { key: "/" });
    expect(screen.getByRole("combobox")).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Escape" });
    fireEvent.keyDown(root, { key: "n" });
    expect(document.querySelector(".widget-cal-detail")).toBeTruthy();
    fireEvent.keyDown(root, { key: "Escape" });
    expect(document.querySelector(".widget-cal-detail")).toBeNull();
  });

  it("快捷键在输入框内不生效（输入 t 不跳转）", () => {
    render(<CalendarWidget instanceId="keys-typing" />);
    openToday();
    const input = screen.getByPlaceholderText("添加事件…");
    fireEvent.keyDown(input, { key: "t" });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(document.querySelector(".widget-cal-detail")).toBeTruthy();
  });

  it("滚轮翻月：累计超过阈值翻一页，冷却期内的惯性不连翻", () => {
    render(<CalendarWidget instanceId="wheel" />);
    const pane = document.querySelector(".widget-cal-page") as HTMLElement;
    const wheel = (deltaY: number) =>
      pane.dispatchEvent(new WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true }));
    act(() => {
      wheel(30);
      wheel(40);
    });
    expect(screen.getByRole("button", { name: "选择年月" }).textContent).toContain("2026");
    expect(document.querySelector('[data-cdate="2026-11-15"]:not(.adjacent)')).toBeTruthy();
    act(() => {
      wheel(200);
    });
    expect(document.querySelector('[data-cdate="2026-11-15"]:not(.adjacent)')).toBeTruthy();
  });

  it("WD-8：编辑中换天（点周条）——编辑器草稿不随详情重挂丢失", () => {
    localStorage.setItem(
      KEY("wd8"),
      JSON.stringify({ "2026-10-08": [ev({ id: "d1", text: "草稿会", time: "09:00" })] })
    );
    render(<CalendarWidget instanceId="wd8" />);
    openToday();
    fireEvent.click(screen.getByRole("button", { name: /09:00.*草稿会/ }));
    let editor = document.querySelector(".widget-cal-pop-add") as HTMLElement;
    const input = within(editor).getByPlaceholderText("修改事件…");
    fireEvent.change(input, { target: { value: "改到一半的标题" } });
    fireEvent.click(document.querySelector('[data-wsdate="2026-10-09"]') as HTMLElement);
    editor = document.querySelector(".widget-cal-pop-add") as HTMLElement;
    expect(editor).toBeTruthy();
    expect((within(editor).getByPlaceholderText("修改事件…") as HTMLInputElement).value).toContain("改到一半");
  });
});
