import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDevPrefsPort } from "./dev-port";
import { applyPrefsPatch, diffPrefs, isEmptyPrefsPatch } from "./patch";
import { SETTINGS_KEY } from "../storage-keys";

/**
 * M2 prefs 端口契约：
 *  - `diffPrefs` 只发变化叶子；原子叶子（fxToggles / sources / monitorOverrides）
 *    整表替换，保证「删键」可表达；
 *  - `applyPrefsPatch` 与 Rust 实现同语义（dev 后端 / 测试共用）；
 *  - dev 端口以 localStorage 为后端，`migrate` 只在空权威时采纳。
 */

describe("diffPrefs", () => {
  it("嵌套对象按叶子 diff，未变化的键不发", () => {
    const patch = diffPrefs(
      { general: { language: "简体中文", taskbar: { enabled: false } }, zoom: 100 },
      { general: { language: "English", taskbar: { enabled: false } }, zoom: 100 }
    );
    expect(patch).toEqual({ set: [{ path: ["general", "language"], value: "English" }], delete: [] });
  });

  it("数组整体替换（不逐元素 diff）", () => {
    const patch = diffPrefs({ recentWallpapers: ["a", "b"] }, { recentWallpapers: ["c"] });
    expect(patch.set).toEqual([{ path: ["recentWallpapers"], value: ["c"] }]);
  });

  it("原子叶子整表替换：fxToggles 空表可传播（删键 = 开启）", () => {
    const patch = diffPrefs(
      { extra: { animationDuration: 100, fxToggles: { starBorder: false } } },
      { extra: { animationDuration: 100, fxToggles: {} } }
    );
    expect(patch).toEqual({ set: [{ path: ["extra", "fxToggles"], value: {} }], delete: [] });
  });

  it("消失的键进入 delete；等值载荷为空", () => {
    const removed = diffPrefs({ general: { language: "English" } }, { general: {} });
    expect(removed.delete).toEqual([["general", "language"]]);
    expect(isEmptyPrefsPatch(diffPrefs({ a: 1 }, { a: 1 }))).toBe(true);
  });
});

describe("applyPrefsPatch", () => {
  it("与应用前对象同义的深度写入与删除", () => {
    const next = applyPrefsPatch(
      { general: { language: "简体中文", taskbar: { enabled: false } }, zoom: 100 },
      {
        set: [
          { path: ["general", "taskbar", "enabled"], value: true },
          { path: ["zoom"], value: 120 }
        ],
        delete: [["general", "language"]]
      }
    );
    expect(next).toEqual({ general: { taskbar: { enabled: true } }, zoom: 120 });
  });

  it("不修改入参（不可变语义）", () => {
    const base = { general: { language: "简体中文" } };
    applyPrefsPatch(base, { set: [{ path: ["general", "language"], value: "English" }], delete: [] });
    expect(base.general.language).toBe("简体中文");
  });
});

describe("dev 端口（浏览器模式的内存/localStorage 后端）", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("apply 写 localStorage、递增 revision 并通知订阅者", async () => {
    const port = createDevPrefsPort();
    const seen: number[] = [];
    const off = port.subscribe((s) => seen.push(s.revision));
    const snap = await port.apply({ set: [{ path: ["zoom"], value: 130 }], delete: [] });
    expect(snap.revision).toBe(1);
    expect(snap.settings?.zoom).toBe(130);
    expect(JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}").zoom).toBe(130);
    await port.apply({ set: [{ path: ["zoom"], value: 140 }], delete: [] });
    expect(seen).toEqual([1, 2]);
    off();
    await port.apply({ set: [{ path: ["zoom"], value: 150 }], delete: [] });
    expect(seen).toEqual([1, 2]);
  });

  it("migrate 只在空权威时采纳；已有内容时原样返回", async () => {
    const port = createDevPrefsPort();
    const first = await port.migrate({ zoom: 110, preset: "retro" });
    expect(first.settings?.zoom).toBe(110);
    const second = await port.migrate({ zoom: 999 });
    expect(second.settings?.zoom).toBe(110);
    expect(second.revision).toBe(first.revision);
  });

  it("snapshot 以 localStorage 为准（外部清除后回到 null）", async () => {
    const port = createDevPrefsPort();
    await port.apply({ set: [{ path: ["zoom"], value: 120 }], delete: [] });
    localStorage.clear();
    const snap = await port.snapshot();
    expect(snap.settings).toBeNull();
  });
});
