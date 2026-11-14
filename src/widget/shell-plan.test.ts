/**
 * 外壳挂载计划（`shell-plan`）的回归。
 *
 * 锁四件事：
 *  1) 互斥：非编辑态下两层对同一份输入必须互补（岛 / 悬浮球各只有一层渲染），
 *     否则会「双岛 / 双悬浮球」；
 *  2) 编辑态：顶层整层不渲染，底层接管（否则编辑时置顶壳既看不见又拖不到）；
 *  3) `alwaysOnTop` / `float` / `enabled` 的组合逐项落位；
 *  4) 应用 Dock 只有主屏的底层一份。
 *
 * 刻意保留的两条不对称在文件里写明原因（`dock.enabled` / `shelf.enabled` 不参与
 * 底层挂载：被挂载组件自管启停与首次开启提示），这里也锁定它们不被「顺手统一」。
 */
import { describe, expect, it } from "vitest";
import { shellMounts, type ShellMountInput } from "./shell-plan";

const input = (patch: Partial<ShellMountInput> = {}): ShellMountInput => ({
  layer: "bottom",
  editing: false,
  dock: { alwaysOnTop: false },
  shelf: { enabled: true, float: false },
  primaryWindow: true,
  ...patch
});

const both = (patch: Partial<Omit<ShellMountInput, "layer">> = {}) => ({
  bottom: shellMounts(input({ ...patch, layer: "bottom" })),
  top: shellMounts(input({ ...patch, layer: "top" }))
});

describe("两层的互斥（非编辑态）", () => {
  it.each([
    ["岛默认在底层", { dock: { alwaysOnTop: false } }, false],
    ["岛置顶时搬去顶层", { dock: { alwaysOnTop: true } }, true]
  ])("%s：dock 两层互补", (_label, patch, onTop) => {
    const m = both(patch);
    expect(m.bottom.dock).toBe(!onTop);
    expect(m.top.dock).toBe(onTop);
  });

  it.each([
    ["悬浮球默认在底层", false, false],
    ["悬浮球「悬浮最上方」时搬去顶层", true, true]
  ])("%s：shelf 两层互补", (_label, float, top) => {
    const m = both({ shelf: { enabled: true, float } });
    expect(m.top.shelf).toBe(top);
    expect(m.bottom.shelf).toBe(!top);
  });

  it("任意组合下都不会两层同时渲染同一个外壳", () => {
    for (const alwaysOnTop of [false, true]) {
      for (const float of [false, true]) {
        for (const editing of [false, true]) {
          const m = both({ editing, dock: { alwaysOnTop }, shelf: { enabled: true, float } });
          expect(m.bottom.dock && m.top.dock).toBe(false);
          expect(m.bottom.shelf && m.top.shelf).toBe(false);
        }
      }
    }
  });
});

describe("编辑态", () => {
  it("顶层整层不渲染（即使岛 / 球都置顶）", () => {
    const top = shellMounts(
      input({ layer: "top", editing: true, dock: { alwaysOnTop: true }, shelf: { enabled: true, float: true } })
    );
    expect(top).toEqual({ dock: false, shelf: false, appdock: false });
  });

  it("底层接管置顶的岛 / 球（编辑时可拖动，不会凭空消失）", () => {
    const bottom = shellMounts(
      input({ layer: "bottom", editing: true, dock: { alwaysOnTop: true }, shelf: { enabled: true, float: true } })
    );
    expect(bottom.dock).toBe(true);
    expect(bottom.shelf).toBe(true);
  });
});

describe("alwaysOnTop / float / enabled 组合", () => {
  it.each([
    // [说明, 输入, 期望 { bottom, top }]
    [
      "都默认",
      {},
      { bottom: { dock: true, shelf: true, appdock: true }, top: { dock: false, shelf: false, appdock: false } }
    ],
    [
      "岛置顶 + 球悬浮",
      { dock: { alwaysOnTop: true }, shelf: { enabled: true, float: true } },
      { bottom: { dock: false, shelf: false, appdock: true }, top: { dock: true, shelf: true, appdock: false } }
    ],
    [
      "球关掉且悬浮：两层都不画（顶层查 enabled）",
      { shelf: { enabled: false, float: true } },
      { bottom: { dock: true, shelf: false, appdock: true }, top: { dock: false, shelf: false, appdock: false } }
    ],
    [
      "球关掉且不悬浮：底层宿主仍挂着（ShelfShell 自管 enabled 与首次开启提示）",
      { shelf: { enabled: false, float: false } },
      { bottom: { dock: true, shelf: true, appdock: true }, top: { dock: false, shelf: false, appdock: false } }
    ],
    [
      "岛 enabled=false：挂载计划不变（DockShell 自管收出动画与热键）",
      { dock: { alwaysOnTop: false }, shelf: { enabled: true, float: false } },
      { bottom: { dock: true, shelf: true, appdock: true }, top: { dock: false, shelf: false, appdock: false } }
    ]
  ])("%s", (_label, patch, expected) => {
    const m = both(patch);
    expect(m).toEqual(expected);
  });

  it("应用 Dock 只在主屏底层一份（副屏 / 顶层恒 false）", () => {
    const primary = both({ primaryWindow: true });
    expect(primary.bottom.appdock).toBe(true);
    expect(primary.top.appdock).toBe(false);

    const secondary = both({ primaryWindow: false });
    expect(secondary.bottom.appdock).toBe(false);
    expect(secondary.top.appdock).toBe(false);
  });

  it("top 层省略 primaryWindow 也能算（应用 Dock 与它无关）", () => {
    const top = shellMounts({ layer: "top", editing: false, dock: {}, shelf: { enabled: true, float: true } });
    expect(top).toEqual({ dock: false, shelf: true, appdock: false });
  });
});
