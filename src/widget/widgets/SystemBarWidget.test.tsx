/**
 * 系统状态条（SystemBarWidget）与设置页「显示项」的一致性契约（FSet-05）。
 *
 * 设置页把「未设置」（items === undefined）与「用户清空」（items: []）合并成
 * 同一状态：`saved.length > 0 ? saved : 默认 6 项`。于是最后一项永远点不掉——
 * 存储里是 `items: []`，组件又渲染回默认 6 项，导出 / 预设 / 设置页三处口径
 * 不一致。这里钉住组件侧：只有 undefined 才回落默认，空数组就是空条。
 */
import { describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";

const h = vi.hoisted(() => ({ config: {} as Record<string, unknown> }));

vi.mock("../../lib/tauri", async (importOriginal) =>
  (await import("../../test/tauri-mock")).tauriModuleMock(importOriginal, { isTauri: false })
);

vi.mock("../widget-config", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../widget-config")>();
  const { sanitizeWidgetConfig } = await import("../config-schemas");
  return {
    ...mod,
    useWidgetConfigValues: (_id: string, type: string) => ({
      config: sanitizeWidgetConfig(type, h.config),
      raw: h.config,
      update: () => undefined
    })
  };
});

vi.mock("../../lib/system-stats", () => ({
  useSystemBroadcast: () => null,
  useNetRate: () => ({ fmt: (n: number) => `${n} B/s`, swap: false }),
  selectNetworkRows: () => ({ up: [], down: [] }),
  fmtUptime: (s: number) => `${s}s`
}));

import { SystemBarWidget } from "./SystemBarWidget";

function mount(config: Record<string, unknown>) {
  h.config = config;
  const utils = render(<SystemBarWidget instanceId="probe-sysbar" />);
  const root = utils.container.querySelector(".widget-sysbar") as HTMLElement;
  return { ...utils, text: () => (root.textContent ?? "").trim() };
}

describe("SystemBarWidget · 显示项（FSet-05）", () => {
  it("items 未设置（undefined）时回落默认 6 项", () => {
    const { text } = mount({});
    expect(text()).toContain("FPS");
    expect(text()).toContain("CPU");
    cleanup();
  });

  it("items 为空数组时保持为空，不再回弹 6 个默认项", () => {
    const { container, text } = mount({ items: [] });
    expect(text()).toBe("");
    expect(container.querySelectorAll(".sep")).toHaveLength(0);
    cleanup();
  });

  it("items 只勾一项时只渲染该项", () => {
    const { text, container } = mount({ items: ["cpu"] });
    expect(text()).toContain("CPU");
    expect(text()).not.toContain("FPS");
    expect(container.querySelectorAll(".sep")).toHaveLength(0);
    cleanup();
  });
});

describe("SystemBarWidget · FPS 采样 effect 依赖稳定（P1-07）", () => {
  /** 手动排帧：把 rAF 请求记进队列，由用例逐帧推进（fake timers 下不自动跑）。 */
  const rafQueue: FrameRequestCallback[] = [];
  const flushFrame = (t: number) => {
    for (const cb of rafQueue.splice(0)) act(() => cb(t));
  };

  it("配置不变时重渲不重启采样；1s 定时到点才再排帧", () => {
    vi.useFakeTimers();
    const rafRequest = vi.fn((cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal("requestAnimationFrame", rafRequest);
    vi.stubGlobal("cancelAnimationFrame", () => undefined);
    try {
      mount({}); // 默认 6 项含 fps/lat
      // 挂载即排首帧（effect 末尾的 sample()）。
      expect(rafRequest).toHaveBeenCalledTimes(1);
      flushFrame(16);
      expect(rafRequest).toHaveBeenCalledTimes(2);

      /* 第二帧写回 fps/now → 必然重渲。修复前 items 是每次渲染新建的数组，
         effect 依赖永不相等 → 重跑并立刻 sample()（自续循环，本断言会变成 3）；
         修复后 items 按内容指纹 memo，重渲不再重启采样。 */
      flushFrame(32);
      expect(rafRequest).toHaveBeenCalledTimes(2);

      // 1s 定时器生效：到点排下一轮采样帧。
      act(() => vi.advanceTimersByTime(1000));
      expect(rafRequest).toHaveBeenCalledTimes(3);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
      cleanup();
    }
  });
});
