/**
 * F8-08：`ToastHost` 的倒计时进度条「重播代次」。
 *
 * 五.12 把代次存在 Host 的 `Map<id, gen>` 里（悬停/焦点离开时 +1，进度条换
 * key 重挂）。问题在于条目移除路径（自然过期 / 手动关闭 / 动作后关闭 / 被
 * 新条挤掉）都不删该 Map，而主窗的 Host 常驻——每个被悬停过的 toast 都会
 * 永久留一条，无界增长。修复把代次挪到队列条目上：条目移除即代次消失，
 * 结构上不可能泄漏。
 *
 * 这里守两件事：离开悬停仍会让进度条重挂（手势语义不变），以及队列在
 * 到期 / 关闭后能干净清空（代次不再有独立生命周期）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";

import { ToastHost, pushAppToast } from "./ToastHost";

const stack = () => Array.from(document.querySelectorAll<HTMLElement>(".app-toast"));
const barOf = (toast: HTMLElement | undefined) => toast?.querySelector<HTMLElement>(".app-toast-bar") ?? null;

beforeEach(() => {
  vi.useFakeTimers();
  /* FLIP 走 reduce-motion 的同步分支：假定时器下不推进动画帧，本组用例如
     只关心「进度条是否重挂 / 条目是否移除」。 */
  document.documentElement.setAttribute("data-reduce-motion", "1");
});

afterEach(() => {
  /* 队列是模块级单例、跨用例共享：把本用例留下的 toast 关掉并推进到真正
     移除，否则下一条用例的上限与悬停计数断言会被上一条污染。 */
  const host = render(<ToastHost />);
  act(() => {
    for (const btn of Array.from(document.querySelectorAll<HTMLElement>(".app-toast-close"))) btn.click();
  });
  act(() => {
    vi.advanceTimersByTime(5000);
  });
  host.unmount();
  cleanup();
  vi.useRealTimers();
  document.documentElement.removeAttribute("data-reduce-motion");
});

describe("ToastHost · 倒计时代次（F8-08）", () => {
  it("悬停离开让进度条按代次重挂（手势语义不变）", () => {
    render(<ToastHost />);
    act(() => pushAppToast("已删除", "写周报", "ok"));

    const first = stack()[0];
    const bar0 = barOf(first);
    expect(bar0).toBeTruthy();

    /* 进入 + 离开悬停：计时器重排 + 代次 +1 → key 变化 → 进度条是新节点，
       倒计时动画从满格重播。 */
    act(() => fireEvent.mouseOver(first));
    act(() => fireEvent.mouseOut(first));
    const bar1 = barOf(stack()[0]);
    expect(bar1).not.toBe(bar0);

    act(() => fireEvent.mouseOver(stack()[0]));
    act(() => fireEvent.mouseOut(stack()[0]));
    expect(barOf(stack()[0])).not.toBe(bar1);
  });

  it("条目移除后队列清空：代次随条目一起消失", () => {
    render(<ToastHost />);
    act(() => pushAppToast("A", "", "info"));
    /* 反复悬停制造多代次，再让 toast 自然过期。 */
    for (let i = 0; i < 5; i++) {
      act(() => fireEvent.mouseOver(stack()[0]));
      act(() => fireEvent.mouseOut(stack()[0]));
    }
    act(() => {
      vi.advanceTimersByTime(6000);
    });
    expect(stack()).toHaveLength(0);

    /* 清空后再推一条：新条目从第 0 代开始（没有上一轮的残留代次）。 */
    act(() => pushAppToast("B", "", "info"));
    expect(stack()).toHaveLength(1);
    expect(barOf(stack()[0])).toBeTruthy();
  });

  it("最多保留 3 条，被挤掉的条目退场后从栈里移除", () => {
    render(<ToastHost />);
    act(() => {
      pushAppToast("1", "", "info");
      pushAppToast("2", "", "info");
      pushAppToast("3", "", "info");
      pushAppToast("4", "", "info");
    });
    expect(stack().filter((el) => !el.classList.contains("is-closing"))).toHaveLength(3);
    act(() => {
      vi.advanceTimersByTime(6000);
    });
    expect(stack()).toHaveLength(0);
  });
});
