/**
 * 字号链条契约测试（2026-10-17，用户实测「字号设置不了」的回归护栏）。
 *
 * 背景：字号的三个入口都**不是**被 JS 断掉的，而是被 CSS 静默压掉的——
 *   ① 时钟卡片：feature-widget-interaction.css 的 `.widget-card .widget-clock-time`
 *      是 (0,2,0) 且后加载，把 widget/clock.css 里带 `--clock-scale` 的同名规则整条
 *      盖住（实测 scale=1.4 仍是 60px）；
 *   ② 灵动岛：岛内字号全靠 `--fs-*` 令牌，而令牌此前不含任何倍率；
 *   ③ 样式页「字号」：--font-scale 只有 body 一处消费，令牌不乘它。
 * 这类「JS 全对、CSS 白干」的失效在 jsdom 里算不出计算样式，只能对样式表
 * 源文本立契约（同 MiscBoardPanel.test.tsx 的 readCss 先例）。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const readCss = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");

/** 覆盖块的宿主前缀。14:28 收编后统一写成 `:is(.widget-card, .widget-group-body)`，
 *  旧式单类直写 `.widget-card` 也应满足同一契约——两种形态都要被查到。 */
const HOST = String.raw`(?::is\(\.widget-card[^)]*\)|\.widget-card)`;

/** 取某选择器（允许前缀正则）命中的全部声明块正文。 */
function ruleBodies(css: string, selectorRe: RegExp): string[] {
  const out: string[] = [];
  for (const m of css.matchAll(selectorRe)) {
    const rest = css.slice(m.index ?? 0);
    const open = rest.indexOf("{");
    const close = rest.indexOf("}", open);
    if (open >= 0 && close > open) out.push(rest.slice(open + 1, close));
  }
  return out;
}

describe("时钟字号：.widget-card 覆盖块必须乘 --clock-scale", () => {
  const css = readCss("./feature-widget-interaction.css");

  it("时间规则带倍率，并排除 compact / loose（那两档交回 widget/clock.css）", () => {
    const bodies = ruleBodies(css, new RegExp(`${HOST}\\s+\\.widget-clock-time[^{}]*\\{`, "g"));
    expect(bodies.length).toBeGreaterThan(0);
    for (const body of bodies) {
      const size = /font-size:\s*([^;]+);/.exec(body)?.[1] ?? "";
      expect(size).toContain("var(--clock-scale");
    }
    const sel = new RegExp(`${HOST}\\s+\\.widget-clock-time([^{}]*)\\{`).exec(css)?.[1] ?? "";
    expect(sel).toContain(":not(.compact)");
    expect(sel).toContain(":not(.loose)");
  });

  it("日期规则带倍率", () => {
    const bodies = ruleBodies(css, new RegExp(`${HOST}\\s+\\.widget-clock-date[^{}]*\\{`, "g"));
    expect(bodies.length).toBeGreaterThan(0);
    for (const body of bodies) {
      const size = /font-size:\s*([^;]+);/.exec(body)?.[1] ?? "";
      expect(size).toContain("var(--clock-scale");
    }
  });

  it("widget/clock.css 的默认档仍按容器宽度缩放（不是硬编码 px）", () => {
    const base = readCss("./widget/clock.css");
    const body = ruleBodies(base, /^\.widget-clock-time\s*\{/gm)[0] ?? "";
    expect(body).toContain("cqw");
    expect(body).toContain("var(--clock-scale");
  });
});

describe("灵动岛字号：.dock 令牌重定义块", () => {
  const css = readCss("./feature-dock.css");

  it("岛体子树重定义 --fs-*，并同时乘全局字号与岛字号", () => {
    const block = ruleBodies(css, /\.dock\s*\{/g).find((b) => b.includes("--dock-font-scale"));
    expect(block, "feature-dock.css 缺少 .dock 的 --dock-font-scale 令牌重定义块").toBeTruthy();
    // 磁贴文字实际用到的几档必须都在块内（时钟 12.5 / 通用名 12.5 / 一般 12/13/11.5）。
    for (const tk of ["--fs-11-5", "--fs-12", "--fs-12-5", "--fs-13"]) {
      const decl = new RegExp(`${tk}:\\s*calc\\([^;]*--dock-font-scale`).test(block ?? "");
      expect(decl, `${tk} 未在 .dock 块内乘 --dock-font-scale`).toBe(true);
    }
    expect(block).toContain("var(--font-scale");
  });
});

describe("样式页「字号」：--fs-* 令牌必须消费 --font-scale", () => {
  const css = readCss("./global.css");

  it("字号令牌在 :root 定义处就乘倍率（缺省 1，求值等于原值）", () => {
    for (const tk of ["--fs-12", "--fs-13", "--fs-14", "--fs-28"]) {
      const m = new RegExp(`^\\s*${tk}:\\s*([^;]+);`, "m").exec(css);
      expect(m, `${tk} 未定义`).toBeTruthy();
      expect(m?.[1]).toContain("var(--font-scale");
    }
  });
});
