/**
 * 主入口的旧 hash 重定向单测（FF-05）。
 *
 * 守的是「重定向后**不再初始化**」：此前 `location.replace` 只是排队导航，
 * 紧随其后的可见性门、主窗标记探测、layer-fade 动态导入与 `createRoot()` 全部
 * 照常执行，Root 的 effect 还会在即将销毁的文档里跑一遍 hydrateApp /
 * hydrateSettingsFromBackend（含一次性迁移写），随后目标入口再跑一遍。
 *
 * jsdom 不会真的导航（只报一句 "Not implemented: navigation"），这正好够用：
 *  - 重定向目标是纯函数，直接断言映射表；
 *  - 「是否短路」用被 mock 的初始化副作用（可见性门 / 主窗探测）断言。
 *
 * 以旧 hash 导入一次主入口即可覆盖两项断言；`App` 与两个 store 换成轻量桩，
 * 否则本用例会为了跑一次入口把整棵桌面层依赖都加载进来。
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const gateMock = vi.hoisted(() => vi.fn());
const primaryMock = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("./app/App", () => ({ App: () => null }));
vi.mock("./store/app-store", () => ({ hydrateApp: vi.fn(async () => {}) }));
/* R4-12：主入口改走 lib/window-bootstrap 后，模块图经 cross-window 牵到
   widget-store（其模块体读 settings-store 的 useSettingsStore）——裸工厂 mock
   会让那条链在 import 期就拿不到导出。这里只替掉水合函数，其余导出走原模块。 */
vi.mock("./store/settings-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./store/settings-store")>()),
  hydrateSettingsFromBackend: vi.fn(async () => {})
}));
vi.mock("./lib/anim", () => ({ installAppVisibilityGate: gateMock }));
vi.mock("./lib/tauri", async (importOriginal) => {
  const mod = await importOriginal<typeof import("./lib/tauri")>();
  return { ...mod, isTauri: () => true, resolvePrimaryWidget: primaryMock };
});

/** 旧 hash → 目标入口（Rust 建窗已直连新 html，这里兜住浏览器开发与旧链接）。 */
const CASES: Array<[string, string]> = [
  ["#taskbar-net", "taskbar-net.html"],
  ["#snip", "snip.html"],
  ["#super-panel", "super-panel.html"],
  ["#fullscreen&kind=clock", "fullscreen.html#fullscreen&kind=clock"]
];

let entry: typeof import("./main");

beforeAll(async () => {
  /* 以旧 hash 加载主入口：模块级逻辑只跑一次，正好用于观察短路行为。 */
  window.location.hash = "#snip";
  document.body.innerHTML = '<div id="root"></div>';
  entry = await import("./main");
});

describe("main 入口 · 旧 hash 重定向（FF-05）", () => {
  it("旧 hash 映射到独立入口，设置窗 / 桌面层 / 速记窗不重定向", () => {
    for (const [hash, target] of CASES) expect(entry.legacyEntryTarget(hash)).toBe(target);
    expect(entry.legacyEntryTarget("")).toBeNull();
    expect(entry.legacyEntryTarget("#/settings")).toBeNull();
    expect(entry.legacyEntryTarget("#quick-note")).toBeNull();
  });

  it("重定向入口不再跑整包初始化（可见性门 / 主窗探测都未执行）", () => {
    expect(gateMock).not.toHaveBeenCalled();
    expect(primaryMock).not.toHaveBeenCalled();
  });
});

describe("main 入口 · 按窗型装载样式 chunk（P1-12）", () => {
  it("速记窗（#quick-note）加载含 .quick-note* 规则的 panels.css", async () => {
    /* 此前速记窗落在三元表达的 else 分支（Promise.resolve()）——整块
       `.quick-note*` 样式（styles/widget/panels.css）不加载，窗口裸奔。 */
    expect(entry.windowCssSpecifiers("#quick-note")).toEqual(["./styles/widget/panels.css"]);
    // specifier 指向的文件真的定义着 .quick-note 骨架（防清单指错文件）。
    const css = readFileSync(join(process.cwd(), "src/styles/widget/panels.css"), "utf8");
    expect(css).toMatch(/\.quick-note\s*\{/);
    expect(css).toMatch(/\.quick-note-head\s*\{/);
    // 清单里的每条 specifier 都必须有装载器：缺一条就是静默无样式。
    await expect(entry.loadWindowCss("#quick-note")).resolves.toBeDefined();
    await expect(entry.loadWindowCss("#/settings")).resolves.toBeDefined();
  });

  it("设置窗两片；当前入口（旧 #snip 重定向页）不需额外 chunk", () => {
    expect(entry.windowCssSpecifiers("#/settings")).toEqual(["./styles/settings.css", "./styles/feature-views.css"]);
    // 其余瞬时小窗走空数组分支（本用例的 location.hash 是 #snip）。
    expect(entry.windowCssSpecifiers("#snip")).toEqual([]);
  });
});
