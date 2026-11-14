/**
 * 启动台展示模型的单测：分组、搜索、键盘索引、透明度、邻近放大。
 *
 * 这里守的是「面板上看到的顺序」——它同时决定键盘选中项与 Enter 启动谁，
 * 一旦分组与扁平化口径不一致，用户会按回车打开另一个应用。
 */
import { beforeEach, describe, expect, it } from "vitest";

import type { AppInfo } from "../../lib/spotlight";
import {
  LAUNCHER_ALPHA_DEFAULT,
  LAUNCHER_ALPHA_MAX,
  LAUNCHER_ALPHA_MIN,
  LAUNCHER_MAG_AMP,
  LAUNCHER_MAG_SPREAD,
  LAUNCHER_STORAGE_KEY,
  buildLauncherSections,
  clampLauncherAlpha,
  enterTarget,
  flattenSections,
  gridColumns,
  groupKeyOf,
  launcherAlphaVar,
  launcherSections,
  loadLauncherSettings,
  moveGridFocus,
  saveLauncherSettings,
  tileMagnify
} from "./launcher-model";

const app = (name: string, path = `C:\\Apps\\${name}.exe`): AppInfo => ({ name, path });

beforeEach(() => {
  localStorage.clear();
});

describe("launcher-model · 透明度", () => {
  it("钳到 45–100，非法值回默认", () => {
    expect(clampLauncherAlpha(undefined)).toBe(LAUNCHER_ALPHA_DEFAULT);
    expect(clampLauncherAlpha("80")).toBe(LAUNCHER_ALPHA_DEFAULT);
    expect(clampLauncherAlpha(10)).toBe(LAUNCHER_ALPHA_MIN);
    expect(clampLauncherAlpha(999)).toBe(LAUNCHER_ALPHA_MAX);
    expect(clampLauncherAlpha(72.4)).toBe(72);
  });

  it("落盘后可读回；损坏配置回默认", () => {
    saveLauncherSettings({ alpha: 66 });
    expect(loadLauncherSettings()).toEqual({ alpha: 66 });
    expect(JSON.parse(localStorage.getItem(LAUNCHER_STORAGE_KEY) ?? "{}")).toEqual({ alpha: 66 });

    localStorage.setItem(LAUNCHER_STORAGE_KEY, "{not json");
    expect(loadLauncherSettings()).toEqual({ alpha: LAUNCHER_ALPHA_DEFAULT });
  });

  it("CSS 变量值是两位小数的 0–1", () => {
    expect(launcherAlphaVar(82)).toBe("0.82");
    expect(launcherAlphaVar(100)).toBe("1.00");
  });
});

describe("launcher-model · 字母分组", () => {
  it("中文按拼音首字母，英文取首字符，其余进 #", () => {
    expect(groupKeyOf("微信")).toBe("W");
    expect(groupKeyOf("网易云音乐")).toBe("W");
    expect(groupKeyOf("VS Code")).toBe("V");
    expect(groupKeyOf("7-Zip")).toBe("#");
    /* 前导符号/空格被跳过，取第一个可索引的字符（“★ 收藏” → 收 shou → S）。 */
    expect(groupKeyOf("★ 收藏")).toBe("S");
    expect(groupKeyOf("!!!")).toBe("#");
  });
});

describe("launcher-model · 分区", () => {
  it("无查询时按字母分组，# 排最后", () => {
    const sections = buildLauncherSections([app("微信"), app("Chrome"), app("7-Zip"), app("Zoom")], "", {}, []);
    expect(sections.map((s) => s.key)).toEqual(["C", "W", "Z", "#"]);
    expect(sections.every((s) => s.kind === "letter")).toBe(true);
  });

  it("有启动记录的应用进「常用」区，且排在最前", () => {
    const apps = [app("微信", "a"), app("Chrome", "b"), app("Zoom", "c")];
    const stats = { b: { count: 4, last: 2 }, a: { count: 1, last: 1 } };
    const sections = buildLauncherSections(apps, "", stats, []);
    expect(sections[0].kind).toBe("frequent");
    expect(sections[0].apps.map((x) => x.name)).toEqual(["Chrome", "微信"]);
    // 字母区仍包含全部应用（常用是「快捷入口」，不是去重集合）
    expect(flattenSections(sections).filter((x) => x.path === "b")).toHaveLength(2);
  });

  it("没有启动记录时省略「常用」区（不留空标题）", () => {
    const sections = buildLauncherSections([app("微信")], "", {}, []);
    expect(sections.some((s) => s.kind === "frequent")).toBe(false);
  });

  it("有查询时只返回单一搜索结果区，无命中返回空数组", () => {
    const apps = [app("微信"), app("Chrome")];
    const hit = buildLauncherSections(apps, "wx", {}, []);
    expect(hit).toHaveLength(1);
    expect(hit[0].kind).toBe("search");
    expect(hit[0].apps.map((a) => a.name)).toEqual(["微信"]);

    expect(buildLauncherSections(apps, "zzz-nope", {}, [])).toEqual([]);
  });

  it("扁平顺序与分区顺序一致", () => {
    const sections = buildLauncherSections([app("Chrome"), app("微信")], "", {}, []);
    expect(flattenSections(sections).map((a) => a.name)).toEqual(sections.flatMap((s) => s.apps.map((a) => a.name)));
  });
});

describe("launcher-model · 键盘索引", () => {
  it("按列数上下移动，越界收边不回绕", () => {
    expect(moveGridFocus(0, "ArrowDown", 4, 10)).toBe(4);
    expect(moveGridFocus(8, "ArrowDown", 4, 10)).toBe(9);
    expect(moveGridFocus(1, "ArrowUp", 4, 10)).toBe(0);
    expect(moveGridFocus(3, "ArrowRight", 4, 10)).toBe(4);
    expect(moveGridFocus(0, "ArrowLeft", 4, 10)).toBe(0);
    expect(moveGridFocus(5, "Home", 4, 10)).toBe(0);
    expect(moveGridFocus(5, "End", 4, 10)).toBe(9);
  });

  it("未选中（-1）时任意方向都落到第一项", () => {
    expect(moveGridFocus(-1, "ArrowUp", 6, 5)).toBe(0);
    expect(moveGridFocus(-1, "End", 6, 5)).toBe(0);
  });

  it("空列表返回 -1", () => {
    expect(moveGridFocus(0, "ArrowDown", 6, 0)).toBe(-1);
  });
});

describe("launcher-model · 邻近放大", () => {
  const W = 128;

  it("端点：正对中心为 1，超过半径恰为 0", () => {
    expect(tileMagnify(0, W)).toBe(1);
    expect(tileMagnify(W * LAUNCHER_MAG_SPREAD, W)).toBe(0);
    expect(tileMagnify(W * LAUNCHER_MAG_SPREAD + 40, W)).toBe(0);
  });

  it("对称：左右等距得到同一个系数", () => {
    expect(tileMagnify(-60, W)).toBeCloseTo(tileMagnify(60, W), 10);
  });

  it("邻格有可见联动，隔一格归零", () => {
    /* 中心间距 ≈ 1.05×宽：邻格要拿到非零且明显小于 1 的值（Dock 同款波形）。 */
    const neighbor = tileMagnify(W * 1.05, W);
    expect(neighbor).toBeGreaterThan(0.15);
    expect(neighbor).toBeLessThan(0.45);
    expect(tileMagnify(W * 2.2, W)).toBe(0);
  });

  it("非法输入不把 NaN 当入 transform", () => {
    expect(tileMagnify(Number.NaN, W)).toBe(0);
    expect(tileMagnify(10, 0)).toBe(0);
    expect(tileMagnify(10, Number.NaN)).toBe(0);
  });

  it("峰值定在 0.24（图标 72px → 放大后约 89px，不碰邻格）", () => {
    expect(LAUNCHER_MAG_AMP).toBe(0.24);
  });
});

describe("launcher-model · 列数", () => {
  it("按可用宽度算列并钳到 3–12", () => {
    expect(gridColumns(1120)).toBeGreaterThanOrEqual(3);
    expect(gridColumns(120)).toBe(3);
    expect(gridColumns(99999)).toBe(12);
    expect(gridColumns(Number.NaN)).toBe(6);
  });
});

/**
 * FF-02：Enter 的启动目标必须与「此刻的输入」同源。
 *
 * 关键用例是「deferred 结果集落后一拍」：面板上还挂着空查询的全量列表，
 * 输入框已是 "chr"，此刻回车必须启动 Chrome，而不是全量列表第一项。
 */
describe("launcher-model · Enter 目标（FF-02）", () => {
  const wechat = app("微信");
  const chrome = app("Chrome");
  const apps = [wechat, chrome];

  it("查询一致时复用已渲染的结果集（不多算一遍）", () => {
    const rendered = launcherSections(apps, "chrome", {}, []);
    const target = enterTarget({
      apps,
      query: "chrome",
      deferredQuery: "chrome",
      renderedFlat: flattenSections(rendered),
      focusIndex: -1,
      stats: {},
      pinned: []
    });
    expect(target?.name).toBe("Chrome");
  });

  it("deferred 落后一拍：用同步 query 现算，不用旧结果集的 flat[0]", () => {
    /* 旧结果集 = 空查询的全量列表（面板此刻还显示着它）。 */
    const staleFlat = flattenSections(launcherSections(apps, "", {}, []));
    const target = enterTarget({
      apps,
      query: "chr",
      deferredQuery: "",
      renderedFlat: staleFlat,
      focusIndex: -1, // 刚打完字：输入即把高亮置 -1
      stats: {},
      pinned: []
    });
    expect(target?.name).toBe("Chrome");
  });

  it("有高亮项时按高亮项；越界回第一项", () => {
    const flat = flattenSections(launcherSections(apps, "", {}, []));
    const second = enterTarget({
      apps,
      query: "",
      deferredQuery: "",
      renderedFlat: flat,
      focusIndex: 1,
      stats: {},
      pinned: []
    });
    expect(second?.name).toBe(flat[1].name);

    const outOfRange = enterTarget({
      apps,
      query: "",
      deferredQuery: "",
      renderedFlat: flat,
      focusIndex: 99,
      stats: {},
      pinned: []
    });
    expect(outOfRange?.name).toBe(flat[0].name);
  });

  /* F8-06：deferred 落后时现算出来的列表与已渲染列表项/顺序都可能不同，
     旧下标在新列表里指向另一条应用。高亮存在时宁可退回第一项，也不能
     启动一个与高亮无关的应用。 */
  it("deferred 落后且存在高亮：不复用旧列表下标索引新列表", () => {
    /* 已渲染列表 = 空查询、无置顶时的字母序：[Chrome, Chromium]，
       高亮第 2 项（下标 1）= Chromium。此刻输入框已是 "chr"，且 Chromium
       已置顶 → 现算结果 = [Chromium, Chrome]。旧下标 1 会命中 Chrome
       （与用户高亮的 Chromium 无关），修复后应退回现算结果第一项。 */
    const chromium = app("Chromium");
    const listApps = [app("Chrome"), chromium];
    const staleFlat = flattenSections(launcherSections(listApps, "", {}, []));
    expect(staleFlat[1].name).toBe("Chromium");
    const target = enterTarget({
      apps: listApps,
      query: "chr",
      deferredQuery: "",
      renderedFlat: staleFlat,
      focusIndex: 1,
      stats: {},
      pinned: [chromium.path]
    });
    expect(target?.name).toBe("Chromium");
    expect(target?.name).not.toBe("Chrome");
  });

  it("同步查询无命中时返回 undefined（不退回旧列表）", () => {
    const staleFlat = flattenSections(launcherSections(apps, "", {}, []));
    const target = enterTarget({
      apps,
      query: "zzz-nope",
      deferredQuery: "",
      renderedFlat: staleFlat,
      focusIndex: -1,
      stats: {},
      pinned: []
    });
    expect(target).toBeUndefined();
  });

  it("「常用」分区口径与渲染一致", () => {
    const stats = { [chrome.path]: { count: 3, last: 1 } };
    const sections = launcherSections(apps, "", stats, [], "frequent");
    expect(sections.map((s) => s.kind)).toEqual(["frequent"]);
    expect(flattenSections(sections).map((a) => a.name)).toEqual(["Chrome"]);
  });
});
