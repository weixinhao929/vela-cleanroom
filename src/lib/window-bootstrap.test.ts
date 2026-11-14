/**
 * E1 / R4-12 · 窗口共享引导（window-bootstrap）单元回归。
 *
 * 六个入口共用同一份序言（五个卫星窗 + 主入口 main.tsx）。本文件锁五条：
 *   1. 序言：layer 类名 / 可见性闸 / reload 监听按序生效，重复调用不重复挂监听；
 *   2. 选项：`layer` 决定挂不挂透明覆盖层（设置窗 / 速记窗是 none），
 *      `installLayerFade` 只让桌面层窗口装层显隐编排（卫星窗不装）；
 *   3. 异常路径：`error` / `unhandledrejection` 带窗口来源前缀写崩溃日志；
 *   4. 挂载：`#root` + StrictMode + 顶层 ErrorBoundary（渲染期异常有兜底页），
 *      `#root` 缺失时明确报错而不是白屏；
 *   5. 水合与入口分工：settings 只拉一次，`is-tauri` 类只在 Tauri 下挂；
 *      六个入口仍是「自己的 CSS 清单 + bootstrap + mount」，主入口的手写副本
 *      不再存在（静态 CSS 顺序不倒退，与 scripts/check-css-layers.mjs 的 E6 同口径）。
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  gate: vi.fn(),
  reload: vi.fn(),
  layerFade: vi.fn(),
  logCrash: vi.fn(),
  hydrate: vi.fn(async (): Promise<void> => {}),
  settingsSync: vi.fn(),
  wallpaper: vi.fn()
}));

vi.mock("./anim", async (importOriginal) => {
  const mod = await importOriginal<typeof import("./anim")>();
  return { ...mod, installAppVisibilityGate: h.gate };
});

vi.mock("./reload-all", async (importOriginal) => {
  const mod = await importOriginal<typeof import("./reload-all")>();
  return { ...mod, installReloadAllListener: h.reload };
});

/* 层显隐编排是动态导入（按需分包）——整份替换，才能断言「装没装」。 */
vi.mock("./layer-fade", () => ({ installLayerFade: h.layerFade }));

vi.mock("./crash-log", async (importOriginal) => {
  const mod = await importOriginal<typeof import("./crash-log")>();
  return { ...mod, logCrash: h.logCrash };
});

vi.mock("./cross-window", () => ({ useCrossWindowSettingsSync: h.settingsSync }));
vi.mock("./use-wallpaper-theme", () => ({ useWallpaperTheme: h.wallpaper }));
/* settings-store 是全局单例（i18n-lite / ErrorBoundary 也要读它）——只覆盖
   hydrateSettingsFromBackend，其余导出走原模块。 */
vi.mock("../store/settings-store", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../store/settings-store")>();
  return { ...mod, hydrateSettingsFromBackend: h.hydrate };
});
vi.mock("./tauri", async (importOriginal) => {
  const mod = await importOriginal<typeof import("./tauri")>();
  return { ...mod, isTauri: () => true };
});

import { bootstrapWindow, mountWindow, useWindowHydration } from "./window-bootstrap";

/** 崩溃日志里属于某个窗口来源的记录（监听挂在 window 上、跨用例不会拆，
 *  断言一律按来源过滤，避免前一个用例装的监听串进来）。 */
const crashCallsFor = (source: string) =>
  h.logCrash.mock.calls.filter(([entry]) => (entry as { source: string }).source.startsWith(`${source}:`));

beforeEach(() => {
  h.gate.mockClear();
  h.reload.mockClear();
  h.layerFade.mockClear();
  h.logCrash.mockClear();
  h.hydrate.mockClear();
  h.settingsSync.mockClear();
  h.wallpaper.mockClear();
  document.body.className = "";
  document.documentElement.className = "";
  document.body.innerHTML = '<div id="root"></div>';
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("bootstrapWindow · 共享序言", () => {
  it("默认（layer=widget）挂 widget-layer 类并安装可见性闸 + reload 监听", () => {
    bootstrapWindow({ source: "t-window-a" });
    expect(document.body.classList.contains("tm-widget-layer")).toBe(true);
    expect(document.documentElement.classList.contains("tm-widget-layer")).toBe(true);
    expect(h.gate).toHaveBeenCalledTimes(1);
    expect(h.reload).toHaveBeenCalledTimes(1);
  });

  it("同一来源重复调用不重复挂监听（一次 error 只写一条崩溃记录）", () => {
    bootstrapWindow({ source: "t-window-b" });
    bootstrapWindow({ source: "t-window-b" });
    expect(h.gate).toHaveBeenCalledTimes(1);

    window.dispatchEvent(new ErrorEvent("error", { message: "boom", filename: "a.ts", lineno: 3 }));
    expect(crashCallsFor("t-window-b")).toHaveLength(1);
  });

  it("layer=widget 显式传入时同样挂两级类", () => {
    bootstrapWindow({ source: "t-layer-widget", layer: "widget" });
    expect(document.body.classList.contains("tm-widget-layer")).toBe(true);
    expect(document.documentElement.classList.contains("tm-widget-layer")).toBe(true);
  });

  it("layer=none（设置窗 / 速记窗）不挂透明层，但闸与 reload 照装", () => {
    bootstrapWindow({ source: "t-layer-none", layer: "none" });
    expect(document.body.classList.contains("tm-widget-layer")).toBe(false);
    expect(document.documentElement.classList.contains("tm-widget-layer")).toBe(false);
    expect(h.gate).toHaveBeenCalledTimes(1);
    expect(h.reload).toHaveBeenCalledTimes(1);
  });
});

describe("bootstrapWindow · 层显隐编排（installLayerFade）", () => {
  it("默认不装（卫星窗不为一份用不上的 chunk 付代价）", async () => {
    bootstrapWindow({ source: "t-fade-off" });
    // 动态导入是异步的：留一个整轮宏任务，避免「装晚了」被误判成「没装」。
    await new Promise((r) => setTimeout(r, 0));
    expect(h.gate).toHaveBeenCalledTimes(1);
    expect(h.layerFade).not.toHaveBeenCalled();
  });

  it("installLayerFade=true 时装一次，重复调用不再装", async () => {
    bootstrapWindow({ source: "t-fade-on", installLayerFade: true });
    await vi.waitFor(() => expect(h.layerFade).toHaveBeenCalledTimes(1));
    bootstrapWindow({ source: "t-fade-on", installLayerFade: true });
    await new Promise((r) => setTimeout(r, 0));
    expect(h.gate).toHaveBeenCalledTimes(1);
    expect(h.layerFade).toHaveBeenCalledTimes(1);
  });
});

describe("bootstrapWindow · 异常路径", () => {
  it("window error → 崩溃日志带 `<source>:error` 与文件名行号", () => {
    bootstrapWindow({ source: "t-err" });
    window.dispatchEvent(new ErrorEvent("error", { message: "boom", filename: "a.ts", lineno: 3 }));
    expect(crashCallsFor("t-err")).toEqual([[{ source: "t-err:error", detail: "a.ts:3", message: "boom" }]]);
  });

  it("unhandledrejection → 崩溃日志带 `<source>:promise` 与异常字段", () => {
    bootstrapWindow({ source: "t-rej" });
    const ev = new Event("unhandledrejection") as Event & { reason?: unknown };
    ev.reason = new Error("nope");
    window.dispatchEvent(ev);
    expect(crashCallsFor("t-rej")).toEqual([[expect.objectContaining({ source: "t-rej:promise", message: "nope" })]]);
  });

  it("主入口来源是 widget：两条钩子都写 `widget:*`（不再是 global）", () => {
    bootstrapWindow({ source: "widget" });
    window.dispatchEvent(new ErrorEvent("error", { message: "boom", filename: "a.ts", lineno: 3 }));
    const ev = new Event("unhandledrejection") as Event & { reason?: unknown };
    ev.reason = new Error("nope");
    window.dispatchEvent(ev);
    expect(crashCallsFor("widget")).toEqual([
      [expect.objectContaining({ source: "widget:error", detail: "a.ts:3" })],
      [expect.objectContaining({ source: "widget:promise", message: "nope" })]
    ]);
  });
});

describe("mountWindow · 挂载", () => {
  it("渲染到 #root 并返回容器（StrictMode + 顶层 ErrorBoundary 之下）", () => {
    let el!: HTMLElement;
    act(() => {
      el = mountWindow(() => createElement("span", null, "satellite-root"));
    });
    expect(el.id).toBe("root");
    expect(screen.getByText("satellite-root")).toBeInTheDocument();
  });

  it("渲染期异常被顶层 ErrorBoundary 接住（出兜底页而不是整窗白屏）", () => {
    const Boom = () => {
      throw new Error("render-fail");
    };
    vi.spyOn(console, "error").mockImplementation(() => {});
    act(() => {
      mountWindow(Boom as unknown as Parameters<typeof mountWindow>[0]);
    });
    // ErrorBoundary 的错误页有「重试 / 重新加载」类动作按钮，且崩溃日志已记。
    expect(h.logCrash).toHaveBeenCalled();
  });

  it("#root 缺失时明确报错（入口与 html 不匹配属于配置错误）", () => {
    document.body.innerHTML = "";
    expect(() => mountWindow(() => null)).toThrow(/#root 缺失/);
  });
});

describe("useWindowHydration · 设置水合", () => {
  function Probe() {
    useWindowHydration("t-hydrate");
    return createElement("i", null, "ok");
  }

  it("跨窗设置同步 + 壁纸主题 + settings 水合各一次，并挂 is-tauri 类", async () => {
    await act(async () => {
      render(createElement(Probe));
    });
    expect(h.settingsSync).toHaveBeenCalledTimes(1);
    expect(h.wallpaper).toHaveBeenCalledTimes(1);
    expect(h.hydrate).toHaveBeenCalledTimes(1);
    expect(document.body.classList.contains("is-tauri")).toBe(true);
  });

  it("水合失败只记录（带窗口名），不影响首帧渲染", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    h.hydrate.mockImplementationOnce(async () => {
      throw new Error("db locked");
    });
    await act(async () => {
      render(createElement(Probe));
    });
    expect(screen.getByText("ok")).toBeInTheDocument();
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("t-hydrate hydration failed"), expect.any(Error));
  });
});

/* ── 入口仍是「自己的 CSS 列表 + bootstrap + mount」 ── */
describe("卫星入口 · CSS 层序与序言收敛", () => {
  const ENTRIES = ["launcher", "snip", "super-panel", "taskbar-net", "fullscreen"] as const;
  /* 与 scripts/check-css-layers.mjs 的 LAYER_RANK 同口径的窄集（只覆盖入口里
     真实出现的样式）：tokens → base → component → effects。 */
  const LAYER_RANK = new Map([
    ["fonts.css", 0],
    ["global.css", 1],
    ["launcher.css", 2],
    ["feature-taskbar-net.css", 2],
    ["feature-animations.css", 3],
    ["feature-fx.css", 3]
  ]);

  const sourceOf = (name: string) => readFileSync(resolve(process.cwd(), "src", `${name}-main.tsx`), "utf8");

  it.each(ENTRIES)("%s 入口：fonts/global 底座 + 层序不倒置", (name) => {
    const css = [...sourceOf(name).matchAll(/^\s*import\s+["']([^"']+\.css)["'];?$/gm)].map((m) =>
      m[1].split("/").pop()!
    );
    expect(css.slice(0, 2)).toEqual(["fonts.css", "global.css"]);
    let prev = -1;
    for (const file of css) {
      const rank = LAYER_RANK.get(file);
      expect(rank, `未登记的入口样式：${file}`).toBeTypeOf("number");
      expect(rank!).toBeGreaterThanOrEqual(prev);
      prev = rank!;
    }
  });

  it.each(ENTRIES)("%s 入口：序言只出现在 window-bootstrap 一处", (name) => {
    const src = sourceOf(name);
    expect(src).toMatch(/bootstrapWindow\(\{ source: "[a-z-]+" \}\);/);
    expect(src).toMatch(/mountWindow\(Root\);/);
    // 序言不再各写一份（P1-05 就漏过卫星窗的 app:reload-all）。
    expect(src).not.toContain("installAppVisibilityGate");
    expect(src).not.toContain("installReloadAllListener");
    expect(src).not.toContain('addEventListener("unhandledrejection"');
    expect(src).not.toContain("hydrateSettingsFromBackend");
    expect(src).not.toContain('createRoot(document.getElementById("root")!)');
  });
});

/* ── 第六个入口：主入口也走同一份引导（R4-12） ── */
describe("主入口 · 序言收敛到 window-bootstrap", () => {
  /** main.tsx 去掉注释后的代码（注释里仍会提到旧实现，不能当证据）。 */
  const mainCode = () =>
    readFileSync(resolve(process.cwd(), "src", "main.tsx"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");

  it("bootstrap() 调共享引导：透明层与 layer-fade 走选项（不再手写）", () => {
    const code = mainCode();
    expect(code).toContain("bootstrapWindow({");
    expect(code).toMatch(/source: "widget"/);
    // 设置窗 / 速记窗不挂透明层：同一条判据同时决定 layer 与 layer-fade。
    expect(code).toMatch(/layer: desktopLayer \? "widget" : "none"/);
    expect(code).toMatch(/installLayerFade: desktopLayer/);
    expect(code).toContain("mountWindow(Root);");
    // 首帧透明类名规则由 layer 选项承载，入口不再直接摸类名。
    expect(code).not.toContain("tm-widget-layer");
  });

  it("入口只留自己那份：CSS 清单 / 主窗标记 / react-mount 打点", () => {
    const code = mainCode();
    expect(code).toContain("windowCssReady = loadWindowCss(window.location.hash)");
    expect(code).toContain("void resolvePrimaryWidget()");
    expect(code).toContain('markBoot("react-mount")');
  });

  it("手写序言的痕迹清零（闸 / reload / 崩溃钩子 / createRoot / layer-fade 导入）", () => {
    const code = mainCode();
    expect(code).not.toContain("installAppVisibilityGate");
    expect(code).not.toContain("installReloadAllListener");
    expect(code).not.toContain('addEventListener("unhandledrejection"');
    expect(code).not.toContain("logCrash");
    expect(code).not.toContain("createRoot");
    expect(code).not.toContain("StrictMode");
    expect(code).not.toContain("ErrorBoundary");
    expect(code).not.toContain("layer-fade");
  });
});
