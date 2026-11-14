/**
 * P1-05 装配门禁：六个入口都必须安装 `app:reload-all` 监听。
 *
 * 为什么用源码扫描而不是渲染：这些入口是**模块副作用**（`createRoot` 直接
 * 跑、挂到 `document.getElementById("root")`），在 jsdom 里逐条 import 会
 * 互相污染（同一 document 被多次 render）。而这条协议的本质正是「每个
 * WebView 的入口都装了没有」——扫描 import + 调用点是最贴近事实的断言，
 * 也能在新增窗口类型时立刻提醒（新入口忘了调用 → 该窗永不 reload）。
 *
 * R4-12 后的形态：**六个**入口（含主窗 `main.tsx`）都只调用
 * `lib/window-bootstrap.ts::bootstrapWindow()`，安装点随共享序言收在那一处
 * （入口自己再装一遍就是双监听）。本文件因此同时钉住「入口确实走 bootstrap」
 * 与「bootstrap 确实装 reload-all」两侧，任一侧断开都会红。
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/** 全部 WebView 入口（相对 src/）。新增窗口类型时同步这里。 */
const ENTRIES = [
  "main.tsx", // widget-* / settings / quick-note
  "snip-main.tsx",
  "launcher-main.tsx",
  "super-panel-main.tsx",
  "fullscreen-main.tsx",
  "taskbar-net-main.tsx"
];

/** 走共享引导的入口（R4-12 起统一经 bootstrapWindow 安装，含主窗）。 */
const BOOTSTRAPPED = [
  "main.tsx",
  "snip-main.tsx",
  "launcher-main.tsx",
  "super-panel-main.tsx",
  "fullscreen-main.tsx",
  "taskbar-net-main.tsx"
];

/** 去掉注释后的源码（注释里提到函数名不算安装）。 */
function strippedSource(rel: string): string {
  const path = resolve(__dirname, "..", rel);
  return readFileSync(path, "utf-8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

describe("P1-05 reload-all · 入口装配", () => {
  for (const entry of BOOTSTRAPPED) {
    it(`${entry} 经 window-bootstrap 安装（入口不再各写一遍）`, () => {
      const src = strippedSource(entry);
      expect(src).toContain('from "./lib/window-bootstrap"');
      expect(src).toContain("bootstrapWindow({");
      // 入口自己再装一遍 = 双监听。
      expect(src).not.toContain("installReloadAllListener");
    });
  }

  it("lib/window-bootstrap.ts 安装 installReloadAllListener()", () => {
    const src = strippedSource("lib/window-bootstrap.ts");
    expect(src).toContain('from "./reload-all"');
    expect(src).toContain("installReloadAllListener()");
  });

  it("入口清单没有遗漏：全部入口都在 BOOTSTRAPPED 名单里", () => {
    expect([...ENTRIES].sort()).toEqual([...BOOTSTRAPPED].sort());
  });

  it("tray-events 不再自己注册 app:reload-all（避免双监听）", () => {
    const src = strippedSource("lib/tray-events.ts");
    expect(src).not.toContain('listen("app:reload-all"');
  });
});
