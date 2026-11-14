import { describe, expect, it } from "vitest";
import { applySettingsPatch, parseSettingsDocument } from "./settings-document";
import { SETTINGS_PERSIST_FIELDS } from "../../domain/settings-schema";
import { useSettingsStore } from "../../store/settings-store";

const validSamples: Record<(typeof SETTINGS_PERSIST_FIELDS)[number], unknown> = {
  preset: "glass",
  themeMode: "dark",
  floatingThemeMode: "light",
  primaryColor: "#3366ff",
  customColors: {},
  zoom: 110,
  font: "系统",
  fontSize: 100,
  widgetBackground: "#ffffff",
  widgetOpacity: 80,
  settingsWindowOpacity: 90,
  wallpaperFolder: "C:/walls",
  recentWallpapers: ["C:/walls/a.png"],
  cornerRadius: 20,
  spacing: 12,
  blur: 24,
  general: {},
  extra: {},
  notifications: {},
  shortcuts: {},
  appShortcuts: {}
};

const parse = (data: unknown) => parseSettingsDocument(JSON.stringify(data));

describe("settings-document parse", () => {
  it("非法 JSON / 非对象 / 空对象 / 无已知键 → fail", () => {
    expect(parseSettingsDocument("{")).toEqual({ ok: false });
    expect(parseSettingsDocument("[]")).toEqual({ ok: false });
    expect(parseSettingsDocument("null")).toEqual({ ok: false });
    expect(parseSettingsDocument("{}")).toEqual({ ok: false });
    expect(parse({ foo: 1 })).toEqual({ ok: false });
  });

  it("清单内每个字段都被接受（防字段清单漂移）", () => {
    const r = parse(validSamples);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    for (const field of SETTINGS_PERSIST_FIELDS) expect(r.patch).toHaveProperty(field);
    expect(r.warnings).toEqual([]);
  });

  it("类型不符的已知字段记 warning 并跳过，其余字段照常导入", () => {
    const r = parse({ zoom: "big", themeMode: "dark", extra: [], general: null });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.patch.zoom).toBeUndefined();
    expect(r.patch.themeMode).toBe("dark");
    expect(r.patch.extra).toBeUndefined();
    expect(r.patch.general).toBeUndefined();
    expect(r.warnings).toEqual([
      "zoom: type mismatch, ignored",
      "general: type mismatch, ignored",
      "extra: type mismatch, ignored"
    ]);
  });

  it("布局键：screens / viewsList / views / groups / activeView 原样带出；坏形状记 warning", () => {
    const r = parse({
      preset: "glass",
      screens: { "0": { views: [] } },
      viewsList: [{ id: "home", name: "主页" }],
      views: { home: [] },
      groups: { home: [] },
      activeView: "home",
      widgetLayout: { instances: [] }
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.layout.screens).toEqual({ "0": { views: [] } });
    expect(r.layout.viewsList).toEqual([{ id: "home", name: "主页" }]);
    expect(r.layout.views).toEqual({ home: [] });
    expect(r.layout.groups).toEqual({ home: [] });
    expect(r.layout.activeView).toBe("home");
    expect(r.layout.widgetLayout).toEqual({ instances: [] });

    const bad = parse({ preset: "glass", screens: [], viewsList: {}, activeView: 3 });
    expect(bad.ok).toBe(true);
    if (!bad.ok) return;
    expect(bad.layout.screens).toBeUndefined();
    expect(bad.layout.viewsList).toBeUndefined();
    expect(bad.layout.activeView).toBeUndefined();
    expect(bad.warnings).toHaveLength(3);
  });

  it("缺 version 按 v1 兼容；版本号只做记录", () => {
    expect(parse({ preset: "glass" })).toMatchObject({ ok: true, version: 1 });
    expect(parse({ version: 2, preset: "glass" })).toMatchObject({ ok: true, version: 2 });
  });
});

describe("settings-document apply", () => {
  it("逐字段 setter：数值字段落库，未知字段忽略", () => {
    const before = useSettingsStore.getState().zoom;
    applySettingsPatch({ zoom: 120, nope: 1 } as never);
    expect(useSettingsStore.getState().zoom).toBe(120);
    useSettingsStore.getState().setZoom(before);
  });
});
