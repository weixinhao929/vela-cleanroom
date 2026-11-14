/**
 * FC-09 回归：批量套用样式预设不写「组 id」的配置键。
 *
 * 背景（docs/issues-2026-10-24-global-review.md · FC-09）：`selectedIds` 是实例 ∪
 * 组的同池集合（框选 / Ctrl 点选可同时含组 id），批量套预设此前不区分类型就
 * 对每个 id 调 `saveWidgetConfig`——给不存在的实例留下一条永远没人读的配置键，
 * 多选含组时还多一次落盘 + 跨窗广播。现在循环前只留真实存在的实例。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

/* 配置读写只做记账：不关心 localStorage 真实内容。 */
const cfgCalls = vi.hoisted(() => ({ saved: [] as string[] }));
vi.mock("./widget-config", () => ({
  loadWidgetConfig: () => ({}),
  saveWidgetConfig: (id: string) => {
    cfgCalls.saved.push(id);
  }
}));

/* 预设表打桩：一个适用于 clock 的预设，套用即「原样写回」。 */
vi.mock("../lib/style-presets", () => ({
  listStylePresets: (type: string) =>
    type === "clock" ? [{ id: "p1", name: "暖色", widgetType: "clock", createdAt: 0, config: {}, opacity: null }] : [],
  mergeStyleConfig: (cur: unknown) => cur
}));

import { WidgetCanvas } from "./WidgetCanvas";
import { useWidgetStore, type WidgetInstance } from "./widget-store";

const LAYOUT_KEY = "focus-desk.screen.0.widgets.home.v1";

const mkInst = (id: string, over: Partial<WidgetInstance> = {}): WidgetInstance => ({
  id,
  type: "clock",
  x: 0,
  y: 0,
  w: 200,
  h: 120,
  z: 1,
  ...over
});
const INSTANCES = [mkInst("a"), mkInst("b", { x: 300 })];

const pristine = useWidgetStore.getState();
const UI_WAIT_MS = 8000;

beforeAll(() => {
  const w = window as unknown as { PointerEvent?: unknown };
  if (!w.PointerEvent) w.PointerEvent = MouseEvent;
});

describe("FC-09：批量套预设跳过组 id", () => {
  beforeEach(() => {
    cfgCalls.saved = [];
    localStorage.clear();
    /* 预写布局键：hydrate 直接读这两个实例，跳过默认种子播种。 */
    localStorage.setItem(LAYOUT_KEY, JSON.stringify(INSTANCES));
    useWidgetStore.setState({ ...pristine, editMode: false, selectedIds: [], selectedId: null }, true);
  });

  afterEach(() => {
    useWidgetStore.setState(pristine, true);
    localStorage.clear();
  });

  it("选中集合含组 id 时只为实例保存配置，并正常套用", async () => {
    render(<WidgetCanvas />);
    useWidgetStore.getState().setEditMode(true);
    /* 选区 = 两张同类型卡 + 一个组 id（组在实机上与实例同池）。 */
    useWidgetStore.setState({ selectedIds: ["a", "b", "g1"], selectedId: "g1" });

    const trigger = await screen.findByRole("button", { name: "批量套用样式预设" }, { timeout: UI_WAIT_MS });
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole("menuitem", { name: "暖色" }, { timeout: UI_WAIT_MS }));

    await waitFor(() => expect(cfgCalls.saved).toHaveLength(2));
    expect(cfgCalls.saved.sort()).toEqual(["a", "b"]);
    /* 组 id 一条配置键都不写（此前会留下永久孤儿键）。 */
    expect(cfgCalls.saved).not.toContain("g1");
  });
});
