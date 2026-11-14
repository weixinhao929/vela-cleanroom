import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";

/**
 * F9-11：ParticleText 的绘制循环此前只判 document.hidden。唯一消费方是设置窗
 * 的许可证粒子画布——它不在 covered gate 的作用域内（gateApplies 只认
 * widget-*），被前台全屏应用盖住时 presence covered=true 却仍逐帧 fillRect。
 * 现在门 = document.hidden ∪ 融合遮挡门 ∪ 原始 presence covered。
 */
const gates = { occluded: false, presence: false };
const watching = { calls: 0 };

vi.mock("./anim", () => ({ prefersReducedMotion: () => false }));
vi.mock("./occlusion", () => ({
  isOccluded: () => gates.occluded,
  isPresenceCovered: () => gates.presence
}));
/* 安装 presence 监听：不装则设置窗读不到原始 covered（门等于没加）。 */
vi.mock("./use-covered", () => ({
  ensureCoveredWatching: () => {
    watching.calls++;
  }
}));

import { ParticleText } from "./rb";

const draw = { clear: 0 };
const rafQueue: FrameRequestCallback[] = [];

function fakeCtx() {
  return {
    clearRect: () => {
      draw.clear++;
    },
    fillRect: () => {},
    setTransform: () => {},
    fillText: () => {},
    getImageData: () => ({ data: new Uint8ClampedArray(4) }),
    font: "",
    textAlign: "",
    textBaseline: "",
    fillStyle: ""
  };
}

beforeEach(() => {
  draw.clear = 0;
  rafQueue.length = 0;
  gates.occluded = false;
  gates.presence = false;
  watching.calls = 0;
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    rafQueue.push(cb);
    return rafQueue.length;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    }
  );
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    () => fakeCtx() as unknown as CanvasRenderingContext2D
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** 跑一帧（loop 会把下一帧重新排进队列）。 */
function runFrame(): void {
  const cb = rafQueue.shift();
  if (cb) act(() => cb(performance.now()));
}

describe("ParticleText · 遮挡门（F9-11）", () => {
  it("可见时逐帧绘制；presence covered / 融合门挂起后停止绘制，恢复即续画", () => {
    render(<ParticleText text="Vela" height={150} />);
    expect(rafQueue.length).toBeGreaterThan(0);
    // 设置窗自己不会经过 coveredTickGate，必须由本组件确保 presence 监听装上。
    expect(watching.calls).toBe(1);

    runFrame();
    const visibleDraws = draw.clear;
    expect(visibleDraws).toBeGreaterThan(0);

    // 设置窗被前台全屏应用盖住：presence covered 为真、covered gate 不生效。
    gates.presence = true;
    for (let i = 0; i < 3; i++) runFrame();
    expect(draw.clear).toBe(visibleDraws);
    // rAF 仍在排帧（恢复无重排延迟）。
    expect(rafQueue.length).toBeGreaterThan(0);

    gates.presence = false;
    gates.occluded = true;
    for (let i = 0; i < 2; i++) runFrame();
    expect(draw.clear).toBe(visibleDraws);

    gates.occluded = false;
    runFrame();
    expect(draw.clear).toBe(visibleDraws + 1);
  });
});
