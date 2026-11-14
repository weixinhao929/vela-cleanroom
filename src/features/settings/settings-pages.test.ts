import { describe, expect, it } from "vitest";
import {
  renderSettingsPage,
  SETTINGS_NAV_ITEMS,
  SETTINGS_PAGES,
  settingsPageParam,
  type SettingsPageContext
} from "./settings-pages";

const ctx: SettingsPageContext = {
  monitors: [],
  navigate: () => {},
  openMonitorManage: () => {},
  reloadMonitors: () => {}
};

const matches = (page: string) => SETTINGS_PAGES.filter((p) => p.match(page));

describe("settings-pages 目录表", () => {
  it("侧栏条目与表同源：10 项、id 唯一、桌面常驻面成组相邻", () => {
    expect(SETTINGS_NAV_ITEMS.map((i) => i.id)).toEqual([
      "general",
      "style",
      "animation",
      "connection",
      "appdock",
      "dock",
      "shelf",
      "taskbar",
      "license",
      "update"
    ]);
    expect(new Set(SETTINGS_PAGES.map((p) => p.id)).size).toBe(SETTINGS_PAGES.length);
    const ids = SETTINGS_NAV_ITEMS.map((i) => i.id);
    expect(ids.indexOf("appdock")).toBe(ids.indexOf("dock") - 1);
  });

  it("每个侧栏条目都有可命中的页面定义", () => {
    for (const item of SETTINGS_NAV_ITEMS) expect(matches(item.id)).toHaveLength(1);
  });

  it("静态页与动态页各自唯一命中（dock-tile-item 先于 dock-tile）", () => {
    const samples = [
      "style",
      "general",
      "display",
      "display-2",
      "widgets",
      "gallery",
      "view-work",
      "widget-config-abc",
      "group-config-g1",
      "dock-tile-9",
      "dock-tile-item-9:3"
    ];
    for (const page of samples) expect(matches(page), page).toHaveLength(1);
    expect(matches("dock-tile-item-9:3")[0].id).toBe("dock-tile-item");
    expect(matches("dock-tile-9")[0].id).toBe("dock-tile");
  });

  it("动态页参数提取与渲染分派", () => {
    expect(settingsPageParam("view-work", "view")).toBe("work");
    expect(settingsPageParam("widget-config-abc", "widget-config")).toBe("abc");
    expect(settingsPageParam("group-config-g1", "group-config")).toBe("g1");
    expect(settingsPageParam("dock-tile-9", "dock-tile")).toBe("9");
    expect(settingsPageParam("dock-tile-item-9:3", "dock-tile-item")).toBe("9");
    expect(settingsPageParam("style", "view")).toBeNull();

    expect(renderSettingsPage("style", ctx)).toBeTruthy();
    expect(renderSettingsPage("dock-tile-item-9:3", ctx)).toBeTruthy();
    expect(renderSettingsPage("nope", ctx)).toBeNull();
  });
});
