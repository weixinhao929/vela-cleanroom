import { beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";

/**
 * ClockMini 回归（2026-10-17）：灵动岛时钟磁贴**必须读时钟配置**。
 *
 * 此前本组件完全不看 config——磁贴「配置」里的字号 / 12 小时制 / 显示秒 /
 * 时区 / 文字颜色全部被忽略，用户侧表现就是「设置改了没反应」。这里钉住四条
 * 已接线的字段，防止再退化。
 */
vi.mock("../../../lib/tauri", async (importOriginal) =>
  (await import("../../../test/tauri-mock")).tauriModuleMock(importOriginal, { isTauri: false })
);

import { ClockMini } from "./ClockMini";
import { saveWidgetConfig } from "../../widget-config";

const ID = "dock-tile-clock";

beforeEach(() => localStorage.clear());

const root = () => document.querySelector(".dock-clock") as HTMLElement;

describe("ClockMini · 配置生效", () => {
  it("fontScale 注入 --clock-scale（字号滑杆对磁贴同样生效）", () => {
    saveWidgetConfig(ID, { fontScale: 1.5 });
    render(<ClockMini instanceId={ID} active />);
    expect(root().style.getPropertyValue("--clock-scale")).toBe("1.5");
  });

  it("缺省配置回落 schema 默认：字号 1×、显示秒（showSeconds 默认 true）", () => {
    saveWidgetConfig(ID, {});
    render(<ClockMini instanceId={ID} active />);
    expect(root().style.getPropertyValue("--clock-scale")).toBe("1");
    expect(root().textContent).toMatch(/^\d{1,2}:\d{2}:\d{2}$/);
  });

  it("showSeconds 生效：HH:MM:SS；显式关掉后回落 HH:MM", () => {
    saveWidgetConfig(ID, { showSeconds: true });
    const { unmount } = render(<ClockMini instanceId={ID} active />);
    expect(root().textContent).toMatch(/^\d{1,2}:\d{2}:\d{2}$/);
    unmount();
    saveWidgetConfig(ID, { showSeconds: false });
    render(<ClockMini instanceId={ID} active />);
    expect(root().textContent).toMatch(/^\d{1,2}:\d{2}$/);
  });

  it("hour12 + 指定时区生效：输出含上午/下午（中文 locale）且不再是 24h 直读", () => {
    saveWidgetConfig(ID, { hour12: true, timeZone: "Asia/Tokyo", showSeconds: false });
    render(<ClockMini instanceId={ID} active />);
    const text = root().textContent ?? "";
    // zh-CN + hour12 → 「下午3:04」形态；核心断言是出现了时段词。
    expect(text).toMatch(/上午|下午/);
  });

  it("color 生效；非法时区不抛错（回落本地时区）", () => {
    saveWidgetConfig(ID, { color: "#ff8800", timeZone: "Not/AZone" });
    render(<ClockMini instanceId={ID} active />);
    expect(root().style.color).toBe("rgb(255, 136, 0)");
    expect(root().textContent).toMatch(/^\d{1,2}:\d{2}:\d{2}$/);
  });
});
