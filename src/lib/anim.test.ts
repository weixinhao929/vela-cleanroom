import { afterEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import {
  DUR_CARD_REFLOW_MS,
  DUR_ELEMENT_MOVE_MS,
  EASE_CARD_REFLOW,
  EASE_ELEMENT_MOVE,
  SMALL_INCREMENT_PX,
  flipReorder,
  pickSpatialEase,
  useCountUp,
  waapiEase
} from "./anim";
import { animDurations } from "./durations";

/**
 * A3 小增量降档：pickSpatialEase 阈值边界（19 / 20 / 21px）、负值按绝对值、
 * NaN / ±Infinity 回默认档；flipReorder 按每个元素的实际位移量分别选档，
 * reduce-motion 下直接 mutate 不写过渡。
 */
describe("pickSpatialEase（A3 小增量降档）", () => {
  it("阈值常量为 20px，两档别名指向 CSS 语义别名", () => {
    expect(SMALL_INCREMENT_PX).toBe(20);
    expect(EASE_ELEMENT_MOVE).toBe("var(--ease-element-move)");
    expect(EASE_CARD_REFLOW).toBe("var(--ease-card-reflow)");
    expect(DUR_ELEMENT_MOVE_MS).toBe(350);
    expect(DUR_CARD_REFLOW_MS).toBe(500);
  });

  it("19px → elementMove 快档 350ms", () => {
    expect(pickSpatialEase(19)).toEqual({ ease: "var(--ease-element-move)", durMs: 350 });
  });

  it("20px（阈值含等号）→ elementMove 快档", () => {
    expect(pickSpatialEase(20)).toEqual({ ease: "var(--ease-element-move)", durMs: 350 });
  });

  it("21px → cardReflow 默认档 500ms", () => {
    expect(pickSpatialEase(21)).toEqual({ ease: "var(--ease-card-reflow)", durMs: 500 });
  });

  it("负值按绝对值比较：-20 快档、-21 默认档", () => {
    expect(pickSpatialEase(-20).ease).toBe("var(--ease-element-move)");
    expect(pickSpatialEase(-21).ease).toBe("var(--ease-card-reflow)");
  });

  it("0 与小数边界：0 / 19.9 快档，20.01 默认档", () => {
    expect(pickSpatialEase(0).durMs).toBe(350);
    expect(pickSpatialEase(19.9).durMs).toBe(350);
    expect(pickSpatialEase(20.01).durMs).toBe(500);
  });

  it("NaN / ±Infinity 等非有限值回默认档 cardReflow（测量失败不走快档）", () => {
    expect(pickSpatialEase(Number.NaN)).toEqual({ ease: "var(--ease-card-reflow)", durMs: 500 });
    expect(pickSpatialEase(Number.POSITIVE_INFINITY).ease).toBe("var(--ease-card-reflow)");
    expect(pickSpatialEase(Number.NEGATIVE_INFINITY).ease).toBe("var(--ease-card-reflow)");
  });
});

/**
 * WAAPI 的 `easing` 不接受 `var(--x)`：传别名的直接后果是 TypeError，而抛错
 * 那行跑在 layout effect 里——侧栏拖动排序会整块崩进错误边界（实测）。这里
 * 断言别名能被解析成字面量，解析不出来时也有兜底而不是抛错。
 */
describe("waapiEase（WAAPI 缓动字面量解析）", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** 伪造 :root 计算值表（jsdom 不解析自定义属性）。 */
  function stubVars(map: Record<string, string>) {
    vi.spyOn(window, "getComputedStyle").mockReturnValue({
      getPropertyValue: (name: string) => map[name] ?? ""
    } as unknown as CSSStyleDeclaration);
  }

  it("字面量（关键字 / cubic-bezier）原样返回", () => {
    expect(waapiEase("ease-out")).toBe("ease-out");
    expect(waapiEase("linear")).toBe("linear");
    expect(waapiEase("cubic-bezier(0.38, 1.21, 0.22, 1)")).toBe("cubic-bezier(0.38, 1.21, 0.22, 1)");
  });

  it("var() 别名解析成 :root 上的实际曲线（去首尾空白）", () => {
    stubVars({ "--ease-card-reflow": " cubic-bezier(0.38, 1.21, 0.22, 1) " });
    expect(waapiEase("var(--ease-card-reflow)")).toBe("cubic-bezier(0.38, 1.21, 0.22, 1)");
  });

  it("间接链 var() → var() → 曲线，展开后可用", () => {
    stubVars({ "--ease-alias": "var(--ease-spatial)", "--ease-spatial": "cubic-bezier(0.42, 1.67, 0.21, 0.9)" });
    expect(waapiEase("var(--ease-alias)")).toBe("cubic-bezier(0.42, 1.67, 0.21, 0.9)");
  });

  it("token 未定义 / 解析不出曲线 → 回落 ease-out，绝不抛错", () => {
    stubVars({});
    // 拼出假 token：测试数据里的未定义别名不是产品消费，不应触发
    // check-css-tokens 的未定义 token 扫描。
    const missing = "--ease-missing";
    expect(waapiEase(`var(${missing})`)).toBe("ease-out");
    stubVars({ "--ease-weird": "not-a-curve" });
    expect(waapiEase("var(--ease-weird)")).toBe("ease-out");
  });
});

describe("flipReorder 消费 pickSpatialEase", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    document.documentElement.removeAttribute("data-reduce-motion");
  });

  /** 用可变坐标伪造布局：mutate 改坐标后 Last 测量即读到新值（jsdom 无真实布局）。 */
  function makeRow(container: HTMLElement, pos: { left: number; top: number }) {
    const el = document.createElement("div");
    el.className = "row";
    el.getBoundingClientRect = () =>
      ({
        left: pos.left,
        top: pos.top,
        right: pos.left + 100,
        bottom: pos.top + 20,
        width: 100,
        height: 20,
        x: pos.left,
        y: pos.top,
        toJSON: () => ({})
      }) as DOMRect;
    container.appendChild(el);
    return el;
  }

  it("同一次重排里按各元素位移量分别选档：8px 走快档、120px 走默认档", () => {
    vi.useFakeTimers();
    // 同步 rAF：双 rAF 立即执行，Play 阶段在 flipReorder 返回前完成。
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
    const container = document.createElement("div");
    const posA = { left: 0, top: 0 };
    const posB = { left: 0, top: 40 };
    const a = makeRow(container, posA);
    const b = makeRow(container, posB);

    flipReorder(container, ".row", () => {
      posA.top = 8; // 小步进
      posB.top = 160; // 大位移
    });

    expect(a.style.transition).toBe("transform 350ms var(--ease-element-move)");
    expect(b.style.transition).toBe("transform 500ms var(--ease-card-reflow)");
    // 清理时序随各自档位：350+60ms 后 a 清空，b 仍在过渡；500+60ms 后全部清空。
    vi.advanceTimersByTime(410);
    expect(a.style.transition).toBe("");
    expect(b.style.transition).toBe("transform 500ms var(--ease-card-reflow)");
    vi.advanceTimersByTime(150);
    expect(b.style.transition).toBe("");
  });

  it("显式 duration 只覆盖时长，曲线仍按位移量选档", () => {
    vi.useFakeTimers();
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
    const container = document.createElement("div");
    const pos = { left: 0, top: 0 };
    const el = makeRow(container, pos);
    flipReorder(
      container,
      ".row",
      () => {
        pos.top = 300;
      },
      { duration: 240 }
    );
    expect(el.style.transition).toBe("transform 240ms var(--ease-card-reflow)");
  });

  it("位移 <1px 的元素不写过渡", () => {
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
    const container = document.createElement("div");
    const pos = { left: 0, top: 0 };
    const el = makeRow(container, pos);
    flipReorder(container, ".row", () => {
      pos.top = 0.5;
    });
    expect(el.style.transition).toBe("");
  });

  it("data-reduce-motion=1 时直接执行 mutate，不写任何 transition", () => {
    document.documentElement.setAttribute("data-reduce-motion", "1");
    const raf = vi.fn();
    vi.stubGlobal("requestAnimationFrame", raf);
    const container = document.createElement("div");
    const pos = { left: 0, top: 0 };
    const el = makeRow(container, pos);
    const mutate = vi.fn(() => {
      pos.top = 200;
    });
    flipReorder(container, ".row", mutate);
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(raf).not.toHaveBeenCalled();
    expect(el.style.transition).toBe("");
  });
});

/* FL-11（P3）：useCountUp 的补间时长曾硬编码 420ms，游离在「JS 动效时长
   单一真源」（durations.ts::animDurations，跟随 设置→动效 速度档）之外——
   用户切慢/快档后数字滚动与同屏动效不同步。修复后缺省读 fxSlowMs，
   调用方仍可用 duration 显式覆盖。 */
describe("useCountUp 时长跟随动效速度档（FL-11）", () => {
  /** 逐个手动驱动的 rAF 队列（jsdom 默认按真实帧率跑，无法精确断言时长）。 */
  function stubFrames() {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      frames.push(cb);
      return frames.length;
    });
    vi.stubGlobal("cancelAnimationFrame", () => {});
    return frames;
  }

  function stubClock(start = 1000) {
    const clock = { now: start };
    vi.spyOn(performance, "now").mockImplementation(() => clock.now);
    return clock;
  }

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.documentElement.style.removeProperty("--anim-dur-slow");
    document.documentElement.removeAttribute("data-reduce-motion");
  });

  it("缺省时长 = animDurations().fxSlowMs：慢档 800ms → fxSlow 480ms 补间", () => {
    document.documentElement.style.setProperty("--anim-dur-slow", "0.8s");
    expect(animDurations().fxSlowMs).toBe(480);
    const frames = stubFrames();
    const clock = stubClock();

    const { result, rerender } = renderHook(({ v }: { v: number }) => useCountUp(v, { decimals: 1 }), {
      initialProps: { v: 0 }
    });
    rerender({ v: 100 });
    expect(frames).toHaveLength(1);

    // 半程（240ms / 480ms）：outCubic(0.5) = 0.875 → 87.5。
    // 若仍用旧的硬编码 420ms，这里会是 92.1。
    clock.now = 1240;
    act(() => {
      frames.shift()?.(clock.now);
    });
    expect(result.current).toBe("87.5");

    // 480ms 到点：锁定终值。420ms 的实现此处已结束，但半程断言已足以区分。
    clock.now = 1480;
    act(() => {
      frames.shift()?.(clock.now);
    });
    expect(result.current).toBe("100.0");
  });

  it("未写入速度档 token 时回落标准档 fxSlowMs（500×0.6 = 300ms）", () => {
    expect(animDurations().fxSlowMs).toBe(300);
    const frames = stubFrames();
    const clock = stubClock();
    const { result, rerender } = renderHook(({ v }: { v: number }) => useCountUp(v, { decimals: 1 }), {
      initialProps: { v: 0 }
    });
    rerender({ v: 100 });
    clock.now = 1150; // 半程
    act(() => {
      frames.shift()?.(clock.now);
    });
    expect(result.current).toBe("87.5");
    clock.now = 1300;
    act(() => {
      frames.shift()?.(clock.now);
    });
    expect(result.current).toBe("100.0");
  });

  it("调用方显式 duration 仍优先生效", () => {
    document.documentElement.style.setProperty("--anim-dur-slow", "0.8s");
    const frames = stubFrames();
    const clock = stubClock();
    const { result, rerender } = renderHook(({ v }: { v: number }) => useCountUp(v, { decimals: 1, duration: 200 }), {
      initialProps: { v: 0 }
    });
    rerender({ v: 100 });
    clock.now = 1100; // 200ms 补间的一半
    act(() => {
      frames.shift()?.(clock.now);
    });
    expect(result.current).toBe("87.5");
    clock.now = 1200;
    act(() => {
      frames.shift()?.(clock.now);
    });
    expect(result.current).toBe("100.0");
  });

  it("禁用动画（--anim-dur-slow: 0s）时直接跳变，不排 rAF", () => {
    document.documentElement.style.setProperty("--anim-dur-slow", "0s");
    expect(animDurations().fxSlowMs).toBe(0);
    const frames = stubFrames();
    stubClock();
    const { result, rerender } = renderHook(({ v }: { v: number }) => useCountUp(v, { decimals: 1 }), {
      initialProps: { v: 0 }
    });
    rerender({ v: 100 });
    expect(result.current).toBe("100.0");
    expect(frames).toHaveLength(0);
  });
});
