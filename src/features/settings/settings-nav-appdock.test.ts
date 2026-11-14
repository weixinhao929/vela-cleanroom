/**
 * 设置页导航结构的契约测试（结构断言版）。
 *
 * 页面目录已从 SettingsView 抽到 settings-pages：这里直接读表，不再扫源码
 * 正则。守的仍是用户明确要求的两条：
 *  1. 「应用 Dock 栏」紧贴在「灵动岛」**正上方**（中间不允许插别的页）；
 *  2. 两者属于同一组（`group: "desktop-surface"`），渲染时画出连接轨道。
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";
import { renderSettingsPage, SETTINGS_NAV_ITEMS, SETTINGS_PAGES } from "./settings-pages";

const SOURCE = readFileSync(resolve(__dirname, "settings-view/sidebar-app-nav.tsx"), "utf8");

describe("设置页导航 · 应用 Dock 栏与灵动岛成组", () => {
  it("「应用 Dock 栏」紧贴在「灵动岛」上一项", () => {
    const ids = SETTINGS_NAV_ITEMS.map((i) => i.id);
    const appdock = ids.indexOf("appdock");
    const dock = ids.indexOf("dock");
    expect(appdock).toBeGreaterThan(-1);
    expect(dock).toBeGreaterThan(-1);
    expect(appdock).toBe(dock - 1);
  });

  it("两项属于同一组 desktop-surface", () => {
    const appdock = SETTINGS_NAV_ITEMS.find((i) => i.id === "appdock");
    const dock = SETTINGS_NAV_ITEMS.find((i) => i.id === "dock");
    expect(appdock?.group).toBe("desktop-surface");
    expect(dock?.group).toBe("desktop-surface");
  });

  it("渲染分派已注册 appdock 页（页面定义存在且可渲染）", () => {
    const def = SETTINGS_PAGES.find((p) => p.id === "appdock");
    expect(def).toBeTruthy();
    expect(def?.match("appdock")).toBe(true);
    expect(
      renderSettingsPage("appdock", {
        monitors: [],
        navigate: () => {},
        openMonitorManage: () => {},
        reloadMonitors: () => {}
      })
    ).toBeTruthy();
  });

  it("分组标记类在渲染时计算（is-group-start / is-group-end）", () => {
    expect(SOURCE).toContain("tm-nav-group");
    expect(SOURCE).toContain("is-group-start");
    expect(SOURCE).toContain("is-group-end");
  });
});
