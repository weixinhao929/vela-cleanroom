import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  boostPreferred,
  normalizePrefQuery,
  preferredIdFor,
  recordSelection,
  resetPreferenceForTest
} from "./palette-preference";
import { appendQuickNote, isAbsolutePath, isPureUrl } from "./palette-payload";
import { classifyForeground, titleFromUrl } from "./palette-context";
import { MS_SETTINGS, msSettingMatches, searchMsSettings } from "./ms-settings";

/* P2「存为便签」跨窗广播用例的 IPC mock：emitNotesSync 走动态
   import("@tauri-apps/api/event")，sqlite 镜像/命令走 @tauri-apps/api/core。 */
const { emitSpy, invokeSpy } = vi.hoisted(() => ({
  emitSpy: vi.fn<(event: string, payload?: unknown) => Promise<void>>(async () => {}),
  invokeSpy: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(async () => null)
}));
vi.mock("@tauri-apps/api/event", () => ({ emit: emitSpy, listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/api/core", async () => (await import("../test/tauri-mock")).coreMock(invokeSpy));

import { loadNotes, resetNotesPushTimersForTests, saveNotes } from "./layout/notes-store";

/* ── #6 搜索偏好 ── */

describe("palette-preference", () => {
  afterEach(() => resetPreferenceForTest());

  it("同词上次选中置顶且不改其余相对序", () => {
    const items = [{ id: "a" }, { id: "b" }, { id: "c" }];
    expect(boostPreferred(items, "词")).toEqual(items);
    recordSelection("词", "c");
    expect(preferredIdFor("词")).toBe("c");
    expect(boostPreferred(items, "词")).toEqual([{ id: "c" }, { id: "a" }, { id: "b" }]);
    // 查询词归一：大小写 / 首尾空白 / 连续空格等价。
    expect(boostPreferred(items, "  词  ")).toEqual([{ id: "c" }, { id: "a" }, { id: "b" }]);
    expect(boostPreferred(items, "他词")).toEqual(items);
    // 已在首位时原样返回（同引用）。
    const first = [{ id: "c" }, { id: "a" }];
    expect(boostPreferred(first, "词")).toBe(first);
  });

  it("空词不记录；LRU 上限 100", () => {
    recordSelection("", "x");
    expect(preferredIdFor("")).toBeNull();
    for (let i = 0; i < 120; i++) recordSelection(`q${i}`, `id${i}`);
    expect(preferredIdFor("q0")).toBeNull(); // 最旧被挤出
    expect(preferredIdFor("q119")).toBe("id119");
    expect(normalizePrefQuery("  A   B ")).toBe("a b");
  });
});

/* ── #1 粘贴态判定 ── */

describe("palette-payload 判定", () => {
  it("isPureUrl：整段 URL 才算", () => {
    expect(isPureUrl("https://example.com/a?b=1")).toBe(true);
    expect(isPureUrl("http://a.b")).toBe(true);
    expect(isPureUrl("www.example.com")).toBe(true);
    expect(isPureUrl("看这个 https://a.com 很棒")).toBe(false);
    expect(isPureUrl("https://a.com https://b.com")).toBe(false);
    expect(isPureUrl("")).toBe(false);
  });

  it("isAbsolutePath：盘符 / UNC", () => {
    expect(isAbsolutePath("C:\\Users\\me")).toBe(true);
    expect(isAbsolutePath("D:/Docs")).toBe(true);
    expect(isAbsolutePath('"C:\\Program Files"')).toBe(true);
    expect(isAbsolutePath("\\\\server\\share")).toBe(true);
    expect(isAbsolutePath("relative/path")).toBe(false);
    expect(isAbsolutePath("https://a.com")).toBe(false);
  });
});

/* ── #2 窗口上下文 ── */

describe("palette-context", () => {
  it("classifyForeground：Explorer / 浏览器 / 其他", () => {
    expect(classifyForeground("explorer.exe")).toBe("explorer");
    expect(classifyForeground("EXPLORER.EXE")).toBe("explorer");
    expect(classifyForeground("chrome.exe")).toBe("browser");
    expect(classifyForeground("msedge.exe")).toBe("browser");
    expect(classifyForeground("firefox.exe")).toBe("browser");
    expect(classifyForeground("Code.exe")).toBeNull();
    expect(classifyForeground("")).toBeNull();
  });

  it("titleFromUrl：host + 首段路径", () => {
    expect(titleFromUrl("https://example.com")).toBe("example.com");
    expect(titleFromUrl("https://example.com/articles/123?x=1")).toBe("example.com/articles");
    expect(titleFromUrl("not a url")).toBe("not a url");
  });
});

/* ── #3 ms-settings 深链 ── */

describe("ms-settings", () => {
  it("表无重复页 id 且分类合法", () => {
    const pages = new Set(MS_SETTINGS.map((e) => e.page));
    expect(pages.size).toBe(MS_SETTINGS.length);
    expect(pages.size).toBeGreaterThanOrEqual(80);
    for (const e of MS_SETTINGS) expect(MS_SETTINGS_CATEGORIES_SET.has(e.cat)).toBe(true);
  });

  it("中文 / 英文 / 拼音首字母三级匹配", () => {
    expect(searchMsSettings("蓝牙").map((e) => e.page)).toContain("bluetooth");
    expect(searchMsSettings("bluetooth").map((e) => e.page)).toContain("bluetooth");
    // 拼音首字母：蓝牙 = ly；屏幕显示 = pmxs。
    expect(searchMsSettings("ly").map((e) => e.page)).toContain("bluetooth");
    expect(searchMsSettings("pmxs").map((e) => e.page)).toContain("display");
    expect(searchMsSettings("Update").map((e) => e.page)).toContain("windowsupdate");
    expect(searchMsSettings("")).toEqual([]);
    expect(searchMsSettings("绝对不存在的东西")).toEqual([]);
    expect(msSettingMatches(MS_SETTINGS[0], "")).toBe(false);
  });

  it("limit 生效", () => {
    expect(searchMsSettings("e", 3).length).toBeLessThanOrEqual(3);
  });
});

const MS_SETTINGS_CATEGORIES_SET = new Set<string>([
  "系统",
  "蓝牙和其他设备",
  "网络和 Internet",
  "个性化",
  "应用",
  "账户",
  "时间和语言",
  "游戏",
  "辅助功能",
  "隐私和安全性",
  "Windows 更新"
]);

/* ── P2：「存为便签」跨窗广播（appendQuickNote 落盘后必须 emit sync:notes，
   否则目标窗 NotesWidget 内存陈旧，下次任意编辑整表写回，新便签静默消失） ── */

describe("appendQuickNote 跨窗广播（P2）", () => {
  const setTauri = (on: boolean) => {
    if (on) (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    else delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  };

  beforeEach(() => {
    localStorage.clear();
    emitSpy.mockClear();
    resetNotesPushTimersForTests();
    setTauri(true);
    // 布局里登记一个存活便签实例：pickQuickNoteTarget 按跨屏布局键解析落点。
    localStorage.setItem(
      "focus-desk.screen.0.widgets.home.v1",
      JSON.stringify([{ id: "nw1", type: "notes", x: 0, y: 0, w: 200, h: 100, z: 1 }])
    );
  });
  afterEach(() => {
    setTauri(false);
    localStorage.clear();
  });

  it("落盘后立即推后端（layout_set_notes），载荷 = 写入后的整表（新便签在前）", async () => {
    saveNotes("nw1", [{ id: "old", text: "旧便签", updatedAt: "2026-10-01T09:00:00.000Z" }]);
    appendQuickNote("粘贴的内容");

    // 存储已是新表（saveNotes 只写缓存，冲刷由 appendQuickNote 负责）。
    expect(loadNotes("nw1").map((n) => n.text)).toEqual(["粘贴的内容", "旧便签"]);

    await vi.waitFor(() => expect(invokeSpy).toHaveBeenCalledWith("layout_set_notes", expect.anything()));
    const call = invokeSpy.mock.calls.find(([cmd]) => cmd === "layout_set_notes")!;
    const payload = call[1] as { instanceId: string; notes: { id: string; text: string }[] };
    expect(payload.instanceId).toBe("nw1");
    expect(payload.notes.map((n) => n.text)).toEqual(["粘贴的内容", "旧便签"]);
    // 载荷与落盘一致（目标窗吸收后内存 = 存储，后续编辑整表写回不再丢新条）。
    expect(payload.notes.map((n) => n.id)).toEqual(loadNotes("nw1").map((n) => n.id));
  });

  it("后端写入失败 best-effort：不抛出、不回滚已落盘的数据", async () => {
    invokeSpy.mockImplementationOnce(async (cmd: string) => {
      if (cmd === "layout_set_notes") throw new Error("ipc down");
      return null;
    });
    expect(() => appendQuickNote("写入失败也要留住")).not.toThrow();
    await vi.waitFor(() => expect(invokeSpy).toHaveBeenCalledWith("layout_set_notes", expect.anything()));
    expect(loadNotes("nw1").map((n) => n.text)).toEqual(["写入失败也要留住"]);
  });
});
