import { describe, expect, it } from "vitest";
import { WINDOW_HOSTS, type PlanKey } from "./window-plan";

const ids = (key: PlanKey) => WINDOW_HOSTS[key].map((h) => h.id);

describe("window-plan", () => {
  it("每种形态的 host id 唯一（渲染 key 与表锚点前提）", () => {
    for (const key of Object.keys(WINDOW_HOSTS) as PlanKey[]) {
      const list = ids(key);
      expect(new Set(list).size, `${key} 存在重复 host id`).toBe(list.length);
    }
  });

  it("设置窗挂齐装配契约要求的 host", () => {
    const list = ids("settings");
    for (const required of [
      "settings-sync",
      "standby-pomodoro",
      "pomodoro-notifier",
      "widget-hydrate",
      "shortcut-sync",
      "system-prefs-sync",
      "taskbar-sync",
      "system-feedback",
      "settings-view",
      "toast",
      "prompt",
      "context-menu",
      "theme-tooltip",
      "shortcut-cheatsheet"
    ]) {
      expect(list, `settings 缺少 ${required}`).toContain(required);
    }
  });

  it("主题写入不再依赖第二个同步 host（作用域由 lib/appearance 解析）", () => {
    for (const key of ["quick-note", "settings"] as const) {
      expect(ids(key)).toContain("settings-sync");
      expect(ids(key)).not.toContain("floating-theme");
    }
  });

  it("桌面层 primary / standby 分工明确", () => {
    const hosts = WINDOW_HOSTS.widget;
    const primaryOnly = hosts.filter((h) => h.when === "primary").map((h) => h.id);
    const standbyOnly = hosts.filter((h) => h.when === "standby").map((h) => h.id);
    expect(primaryOnly).toContain("global-pomodoro");
    expect(primaryOnly).toContain("pin-on-snip");
    expect(primaryOnly).toContain("schedule-ingest");
    expect(standbyOnly).toEqual(["standby-pomodoro"]);
    expect(primaryOnly).not.toContain("pomodoro-notifier");
  });

  it("置顶层只挂浮在应用之上的内容", () => {
    const list = ids("widget-top");
    expect(list).toContain("top-widget-canvas");
    expect(list).not.toContain("widget-canvas");
    expect(list).not.toContain("command-palette");
    expect(list).not.toContain("global-pomodoro");
  });

  it("taskbar-net 防御分支为空表", () => {
    expect(WINDOW_HOSTS["taskbar-net"]).toEqual([]);
  });
});
