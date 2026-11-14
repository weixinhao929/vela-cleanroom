/**
 * FC-06 回归：图库模态的焦点契约。
 *
 * 背景（docs/issues-2026-10-24-global-review.md · FC-06）：图库是全屏模态，但
 * 无 role="dialog" / aria-modal / 焦点圈；打开入口又已先进编辑模式，背后每张
 * 卡片根节点都占一个 Tab 停靠点——裸 Tab 会走进遮罩后的卡片并触发选中/置顶，
 * 关闭后焦点跌回 body。现在复刻 WidgetExpandOverlay：Tab 在面板内循环（漂到
 * 面板外拉回、首尾互绕），关闭时用 useFocusReturn 归还触发元素。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

/* 图库只读注册表的名/描述/分类与图标（lucide 元素无需真实渲染）。 */
vi.mock("./registry", () => {
  const meta = (type: string, name: string, category: string) => ({
    type,
    name,
    desc: `${name}描述`,
    category,
    icon: () => null,
    defaultSize: { w: 200, h: 120 }
  });
  const list = [meta("clock", "时钟", "system"), meta("todo", "待办", "focus")];
  return {
    preloadWidgets: () => {},
    useTranslatedWidgetRegistry: () => list,
    useCategoryNames: () => ({ focus: "专注", tools: "工具", system: "系统", online: "在线" })
  };
});

vi.mock("@tauri-apps/api/event", () => ({
  emit: vi.fn(async () => {}),
  listen: vi.fn(async () => () => {})
}));

vi.mock("../lib/tauri", async (importOriginal) =>
  (await import("../test/tauri-mock")).tauriModuleMock(importOriginal, {
    isTauri: false,
    invoke: vi.fn(async () => null)
  })
);

import { WidgetGallery } from "./WidgetGallery";

const panel = () => screen.getByRole("dialog");
const focusables = () =>
  [...panel().querySelectorAll<HTMLElement>("button, input, [tabindex]:not([tabindex='-1'])")].filter(
    (el) => !el.hasAttribute("disabled")
  );

describe("FC-06：图库模态的焦点环与焦点归还", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("面板是模态对话框（role=dialog + aria-modal + 可编程聚焦）", () => {
    render(<WidgetGallery onClose={() => {}} />);
    const el = panel();
    expect(el.getAttribute("aria-modal")).toBe("true");
    expect(el.getAttribute("aria-label")).toBe("添加小组件");
    expect(el.tabIndex).toBe(-1);
    /* 打开即聚焦搜索框（主路径），焦点确实落在面板内。 */
    expect(el.contains(document.activeElement)).toBe(true);
  });

  it("Tab 在面板内循环：末尾 → 首个，首个 Shift+Tab → 末尾", () => {
    render(<WidgetGallery onClose={() => {}} />);
    const list = focusables();
    expect(list.length).toBeGreaterThan(2);
    const first = list[0];
    const last = list[list.length - 1];

    last.focus();
    fireEvent.keyDown(document.activeElement!, { key: "Tab" });
    expect(document.activeElement).toBe(first);

    first.focus();
    fireEvent.keyDown(document.activeElement!, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);
  });

  it("焦点漂到面板外（背后画布）时拉回面板里", () => {
    const behind = document.createElement("button");
    behind.textContent = "背后卡片";
    document.body.appendChild(behind);
    try {
      render(<WidgetGallery onClose={() => {}} />);
      behind.focus();
      fireEvent.keyDown(document.activeElement!, { key: "Tab" });
      expect(panel().contains(document.activeElement)).toBe(true);
    } finally {
      behind.remove();
    }
  });

  /* P3-27：卡片根节点也处理 Enter/Space（添加整卡），但卡内的「添加到灵动岛」
     按钮必须自己接管——键盘用户按它时不该顺带加一张卡到画布。 */
  it("卡内按钮的 Enter 不触发整卡添加", async () => {
    const { useWidgetStore } = await import("./widget-store");
    render(<WidgetGallery onClose={() => {}} />);
    const before = useWidgetStore.getState().instances.length;
    const dockBtn = screen.getAllByRole("button", { name: "添加到灵动岛" })[0];
    fireEvent.keyDown(dockBtn, { key: "Enter" });
    fireEvent.click(dockBtn);
    expect(useWidgetStore.getState().instances.length).toBe(before);
  });

  it("关闭（返回）把焦点归还给打开前的元素", async () => {
    const trigger = document.createElement("button");
    trigger.textContent = "编辑工具栏按钮";
    document.body.appendChild(trigger);
    trigger.focus();

    try {
      const { unmount } = render(<WidgetGallery onClose={() => unmount()} />);
      expect(panel().contains(document.activeElement)).toBe(true);
      fireEvent.click(screen.getByRole("button", { name: "返回" }));
      /* 退场态翻真即归还（不等 ~250ms 延迟卸载）。 */
      await waitFor(() => expect(document.activeElement).toBe(trigger));
    } finally {
      trigger.remove();
    }
  });
});
