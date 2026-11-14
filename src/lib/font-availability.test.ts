/**
 * 字体可用性探测（2026-10-19）：Windows 上未安装的跨平台字体要让用户看见，
 * 而不是选完静默回落。
 *
 * 判定靠 canvas 宽度比对，jsdom 没有真实测量能力，所以这里 mock getContext
 * 直接控制宽度，验证三条语义：宽度一致=不可用、宽度不同=可用、测量失败=不误标。
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { isFontAvailable, resetFontAvailabilityCache } from "./font-availability";

type CtxStub = { font: string; measureText: (t: string) => { width: number } };

/** 让 canvas 按 font 里的字体名返回不同宽度（模拟「命中字体 / 回落」）。 */
function mockCanvas(widths: Record<string, number>, fallbackWidth = 100) {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation((() => {
    const ctx: CtxStub = {
      font: "32px monospace",
      measureText: () => ({ width: widths[ctx.font] ?? fallbackWidth })
    };
    return ctx as unknown as CanvasRenderingContext2D;
  }) as unknown as HTMLCanvasElement["getContext"]);
}

afterEach(() => {
  vi.restoreAllMocks();
  resetFontAvailabilityCache();
});

describe("isFontAvailable", () => {
  it("宽度与 monospace 一致 → 判定未安装", () => {
    mockCanvas({ '32px "Ghost Font", monospace': 100, "32px monospace": 100 });
    expect(isFontAvailable("Ghost Font")).toBe(false);
  });

  it("宽度不同 → 判定已安装", () => {
    mockCanvas({ '32px "Segoe UI", monospace': 143, "32px monospace": 100 });
    expect(isFontAvailable("Segoe UI")).toBe(true);
  });

  it("测量异常 / 无 2d context → 返回 true（宁可漏标，不可误标）", () => {
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    expect(isFontAvailable("Any Font")).toBe(true);
  });

  it("结果按字体名缓存：第二次不再触碰 canvas", () => {
    mockCanvas({ '32px "Cached", monospace': 100, "32px monospace": 100 });
    const spy = vi.spyOn(HTMLCanvasElement.prototype, "getContext");
    const first = isFontAvailable("Cached");
    const callsAfterFirst = spy.mock.calls.length;
    expect(isFontAvailable("Cached")).toBe(first);
    expect(spy.mock.calls.length).toBe(callsAfterFirst);
  });
});
