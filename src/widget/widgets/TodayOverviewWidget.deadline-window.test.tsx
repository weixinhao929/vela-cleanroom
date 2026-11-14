import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";

/**
 * P2-31：今日概览「今日 / 临期截止」的 24h 窗口此前冻结在 memo 生成时刻
 * （`now = Date.now()`，依赖只有 deadlines / maxDeadlines），30 小时外到期的
 * DDL 进入 24h 窗口后也不会出现，直到用户改动任意 DDL。这里钉住：组件自带的
 * 60s ticker 推进后窗口重算、临期条目自动出现。
 */

import { useAppStore } from "../../store/app-store";
import type { Deadline } from "../../domain/schemas";
import { TodayOverviewWidget } from "./TodayOverviewWidget";

const ID = "today-dl-window";
const NOW = new Date("2026-09-26T10:00:00");

const deadlineAt = (msFromNow: number): Deadline => ({
  id: "dl-1",
  title: "交报告",
  dueAt: new Date(NOW.getTime() + msFromNow).toISOString(),
  notified: false,
  completed: false,
  notifiedTiers: [],
  repeat: "none"
});

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem(`focus-desk.widget-config.${ID}.v1`, JSON.stringify({ showWeather: false }));
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(NOW);
  useAppStore.setState({ deadlines: [] });
});

afterEach(() => {
  useAppStore.setState({ deadlines: [] });
  vi.useRealTimers();
});

describe("TodayOverviewWidget · 临期截止窗口随时间推进（P2-31）", () => {
  it("24h 以外的 DDL 在时间推进 2h 后自动进入临期区", () => {
    useAppStore.setState({ deadlines: [deadlineAt(25 * 60 * 60 * 1000)] });
    const view = render(<TodayOverviewWidget instanceId={ID} />);
    expect(screen.getByText("24h 内无截止任务")).toBeInTheDocument();
    expect(screen.queryByText("交报告")).toBeNull();

    /* 时间推进 2h（25h → 23h）+ 60s ticker 到点：memo 若仍只在 deadlines 变化时
       重算，这里读到的还是旧窗口（断言会失败）。 */
    act(() => {
      vi.setSystemTime(new Date(NOW.getTime() + 2 * 60 * 60 * 1000));
      vi.advanceTimersByTime(60_000);
    });
    expect(screen.queryByText("24h 内无截止任务")).toBeNull();
    expect(screen.getByText("交报告")).toBeInTheDocument();
    view.unmount();
  });
});
