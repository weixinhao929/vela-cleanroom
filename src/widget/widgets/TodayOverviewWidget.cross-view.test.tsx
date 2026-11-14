import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";

/**
 * F4-01：今日概览的「今日课程」此前只读**活动视图**的课表实例
 * （`st.instances` 由 setActiveView 整体替换）——课表放在 home、今日概览放在
 * work 时恒显「今天没有课」，而同卡的「今日日程」与提醒侧早已是跨视图口径。
 * 现在跨视图枚举存活实例（活动视图优先、其余视图读持久化布局），回收站里的
 * 实例则明确排除（卡片已不在画布上）。
 */

import { useWidgetStore } from "../widget-store";
import { TodayOverviewWidget } from "./TodayOverviewWidget";

const OV = "today-cross-view";
const TT = "tt-work";
/** 2026-10-05 是周一：学期起点取该日 → 第 1 周、day=1。 */
const NOW = new Date("2026-10-05T10:00:00");
const LAYOUT_WORK = "focus-desk.screen.0.widgets.work.v1";

const instance = (id: string) => ({ id, type: "timetable", x: 0, y: 0, w: 320, h: 220, z: 1 });

function seedWorkTimetable() {
  localStorage.setItem(LAYOUT_WORK, JSON.stringify([instance(TT)]));
  localStorage.setItem(
    `focus-desk.widget-config.${TT}.v1`,
    JSON.stringify({
      data: {
        semesterStart: "2026-10-05",
        totalWeeks: 20,
        importedAt: 1,
        sessions: [
          {
            id: "s1",
            name: "高等数学",
            rawName: "高等数学",
            day: 1,
            startSection: 1,
            endSection: 2,
            weeks: [],
            weeksLabel: "每周",
            location: "教1-101",
            teacher: ""
          }
        ]
      }
    })
  );
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem(`focus-desk.widget-config.${OV}.v1`, JSON.stringify({ showWeather: false }));
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(NOW);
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

afterEach(() => {
  useWidgetStore.setState({ instances: [], trash: [], activeView: "home" });
  vi.useRealTimers();
});

describe("TodayOverviewWidget · 今日课程跨视图（F4-01）", () => {
  it("课表在非活动视图时仍列出今日课程", () => {
    seedWorkTimetable();
    render(<TodayOverviewWidget instanceId={OV} />);
    expect(screen.queryByText("今天没有课")).toBeNull();
    expect(screen.getByText("高等数学")).toBeInTheDocument();
  });

  it("没有任何课表实例时为「今天没有课」", () => {
    render(<TodayOverviewWidget instanceId={OV} />);
    expect(screen.getByText("今天没有课")).toBeInTheDocument();
  });

  it("回收站里的课表实例不参与聚合", () => {
    seedWorkTimetable();
    const view = render(<TodayOverviewWidget instanceId={OV} />);
    expect(screen.getByText("高等数学")).toBeInTheDocument();
    // 同一实例既在布局里又在回收站（removeWidget 到 purge 之间的现场）：布局签名变化触发重算。
    act(() => {
      useWidgetStore.setState({ trash: [{ ...instance(TT), deletedAt: NOW.getTime() } as never] });
    });
    expect(screen.getByText("今天没有课")).toBeInTheDocument();
    expect(screen.queryByText("高等数学")).toBeNull();
    view.unmount();
  });
});
