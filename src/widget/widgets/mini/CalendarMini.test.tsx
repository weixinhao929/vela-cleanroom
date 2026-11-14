import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import { CalendarMini } from "./CalendarMini";
import { getLunarInfo } from "../../../lib/lunar";
import { saveWidgetConfig } from "../../widget-config";

/**
 * CalendarMini 回归：日期数字 + 星期；「下一事件」只读 CalendarWidget 的
 * localStorage 事件表（同 key），取今天尚未开始的最早定时事件（含 weekly 重复
 * 展开），无则取全天事件；已过去的定时事件不算；无实例只显日期。
 */
const KEY = (id: string) => `focus-desk.calendar.${id}.v1`;
const ev = (text: string, time = "", repeat: "none" | "weekly" = "none") => ({
  id: text,
  text,
  time,
  color: "",
  repeat,
  remind: 0
});

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers({ toFake: ["Date"] });
  // 2026-09-16 是周三，10:00。
  vi.setSystemTime(new Date(2026, 8, 16, 10, 0, 0));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("CalendarMini", () => {
  it("日期数字 + 星期短名 + 默认农历（showLunar 默认 true，与 schema 同值）", () => {
    const expected = getLunarInfo(new Date(2026, 8, 16)).lunar;
    render(<CalendarMini active />);
    expect(screen.getByText("16")).toBeInTheDocument();
    expect(document.querySelector(".dock-mini-cal-wd")?.textContent).toBe(`周三 · ${expected}`);
    expect(document.querySelector(".dock-mini-text")).toBeNull();
  });

  it("下一事件：跳过已过去的定时事件，取最早的未开始事件（带时间前缀）；weekly 锚点在上周同天也命中", () => {
    localStorage.setItem(
      KEY("c1"),
      JSON.stringify({
        "2026-09-16": [ev("晨会", "09:00"), ev("周报", "17:30"), ev("午餐", "12:00")],
        "2026-09-09": [ev("例会", "14:00", "weekly")]
      })
    );
    render(<CalendarMini instanceId="c1" active />);
    expect(screen.getByText("12:00 午餐")).toBeInTheDocument();
    expect(screen.queryByText(/晨会/)).toBeNull();
  });

  it("calendar-changed 即时重读：未来定时事件优先多日全天事件，删除后回退全天", () => {
    const span = { ...ev("旅行"), endDate: "2026-09-18" };
    localStorage.setItem(KEY("live"), JSON.stringify({ "2026-09-14": [span] }));
    render(<CalendarMini instanceId="live" active />);
    expect(screen.getByText("旅行")).toBeInTheDocument();
    act(() => {
      localStorage.setItem(
        KEY("live"),
        JSON.stringify({ "2026-09-14": [span], "2026-09-16": [ev("未来会议", "11:00"), ev("已过会议", "09:00")] })
      );
      window.dispatchEvent(new Event("focus-desk:calendar-changed"));
    });
    expect(screen.getByText("11:00 未来会议")).toBeInTheDocument();
    act(() => {
      localStorage.setItem(KEY("live"), JSON.stringify({ "2026-09-14": [span] }));
      window.dispatchEvent(new Event("focus-desk:calendar-changed"));
    });
    expect(screen.getByText("旅行")).toBeInTheDocument();
  });

  it("storage 只响应当前实例或 clear，切换实例后解绑旧实例，卸载后移除监听", () => {
    localStorage.setItem(KEY("a"), JSON.stringify({ "2026-09-16": [ev("A")] }));
    localStorage.setItem(KEY("b"), JSON.stringify({ "2026-09-16": [ev("B")] }));
    const { rerender, unmount } = render(<CalendarMini instanceId="a" active />);
    localStorage.setItem(KEY("a"), JSON.stringify({ "2026-09-16": [ev("A更新")] }));
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: KEY("b") }));
    });
    expect(screen.getByText("A")).toBeInTheDocument();
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: KEY("a") }));
    });
    expect(screen.getByText("A更新")).toBeInTheDocument();
    rerender(<CalendarMini instanceId="b" active />);
    expect(screen.getByText("B")).toBeInTheDocument();
    localStorage.setItem(KEY("b"), JSON.stringify({ "2026-09-16": [ev("B更新")] }));
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: KEY("a") }));
    });
    expect(screen.getByText("B")).toBeInTheDocument();
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: KEY("b") }));
    });
    expect(screen.getByText("B更新")).toBeInTheDocument();
    act(() => {
      localStorage.clear();
      window.dispatchEvent(new StorageEvent("storage", { key: null }));
    });
    expect(document.querySelector(".dock-mini-text")).toBeNull();
    const remove = vi.spyOn(window, "removeEventListener");
    unmount();
    expect(remove).toHaveBeenCalledWith("focus-desk:calendar-changed", expect.any(Function));
    expect(remove).toHaveBeenCalledWith("storage", expect.any(Function));
    remove.mockRestore();
  });

  it("无定时事件时取今天的全天事件；单位数小时的时间也能正确比较", () => {
    localStorage.setItem(KEY("c2"), JSON.stringify({ "2026-09-16": [ev("全天事项"), ev("早课", "8:00")] }));
    render(<CalendarMini instanceId="c2" active />);
    expect(screen.getByText("全天事项")).toBeInTheDocument();
  });
});

describe("CalendarMini · 磁贴配置（2026-10-17）", () => {
  it("showLunar 生效：星期后追加农历日（此前磁贴完全不读配置）", () => {
    const expected = getLunarInfo(new Date(2026, 8, 16)).lunar;
    expect(expected).not.toBe("");
    saveWidgetConfig("dock-tile-cal", { showLunar: true });
    render(<CalendarMini instanceId="dock-tile-cal" active />);
    expect(document.querySelector(".dock-mini-cal-wd")?.textContent).toBe(`周三 · ${expected}`);
  });

  it("显式关掉 showLunar：只显星期（不追加农历）", () => {
    saveWidgetConfig("dock-tile-cal", { showLunar: false });
    render(<CalendarMini instanceId="dock-tile-cal" active={false} />);
    expect(document.querySelector(".dock-mini-cal-wd")?.textContent).toBe("周三");
  });
});
