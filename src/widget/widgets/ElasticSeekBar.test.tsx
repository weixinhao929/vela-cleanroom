import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { ElasticSeekBar } from "./ElasticSeekBar";

/**/
const state = vi.hoisted(() => ({ seek: vi.fn() }));

/** 「弹性反馈」开关：主题引擎写根节点 data-fx-off，组件与 CSS 读同一份。 */
const setElastic = (on: boolean) => {
  if (on) document.documentElement.removeAttribute("data-fx-off");
  else document.documentElement.setAttribute("data-fx-off", "elastic");
};

const mount = (props: { variant?: "np" | "mi"; seekable?: boolean; bubble?: boolean } = {}) => {
  const { container, unmount } = render(
    <ElasticSeekBar
      variant={props.variant ?? "np"}
      duration={200}
      position={50}
      seekable={props.seekable ?? true}
      onSeek={state.seek}
      ariaLabel="播放进度"
      bubble={props.bubble}
    />
  );
  const hit = container.querySelector(`.${props.variant === "mi" ? "mi" : "np"}-bar-hit`) as HTMLElement;
  /* jsdom 不做布局：轨道固定 200px，指针坐标即可换算成比例。 */
  hit.getBoundingClientRect = () => new DOMRect(0, 0, 200, 20);
  return { container, hit, unmount };
};

beforeEach(() => {
  state.seek.mockClear();
  /* jsdom 没有 PointerEvent（testing-library 会退化成无 clientX 的基础 Event）：
     补一个 MouseEvent 派生壳，让指针坐标与 pointerId 到位。 */
  class PointerEventPolyfill extends MouseEvent {
    readonly pointerId: number;
    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 1;
    }
  }
  (window as unknown as { PointerEvent: typeof PointerEvent }).PointerEvent =
    PointerEventPolyfill as unknown as typeof PointerEvent;
  /* jsdom 未实现指针捕获：组件只用它把拖动会话钉在自己的命中区。 */
  Element.prototype.setPointerCapture = vi.fn();
  Element.prototype.releasePointerCapture = vi.fn();
  setElastic(true);
});

describe("ElasticSeekBar · 点击与拖动", () => {
  it("点击即跳：按下落在中间，填充直接跟到 50%（拖动期不挂过渡）", () => {
    const { container, hit } = mount();
    fireEvent.pointerDown(hit, { clientX: 100, pointerId: 1 });
    expect(hit.className).toContain("is-dragging");
    const fill = container.querySelector(".np-bar-fill") as HTMLElement;
    expect(fill.style.transform).toBe("scaleX(0.5)");
    expect(state.seek).not.toHaveBeenCalled();
  });

  it("松手才下发 seek：拖到 75% → onSeek(150)，并撤掉拖动态", () => {
    const { hit } = mount();
    fireEvent.pointerDown(hit, { clientX: 100, pointerId: 1 });
    fireEvent.pointerMove(hit, { clientX: 150, pointerId: 1 });
    fireEvent.pointerUp(hit, { clientX: 150, pointerId: 1 });
    expect(state.seek).toHaveBeenLastCalledWith(150);
    expect(hit.className).not.toContain("is-dragging");
  });

  it("pointercancel：只收回拖动态，不下发 seek", () => {
    const { hit } = mount();
    fireEvent.pointerDown(hit, { clientX: 100, pointerId: 1 });
    fireEvent.pointerCancel(hit, { clientX: 100, pointerId: 1 });
    expect(state.seek).not.toHaveBeenCalled();
    expect(hit.className).not.toContain("is-dragging");
  });
});

describe("ElasticSeekBar · 端点橡皮拉伸", () => {
  it("拖过右端：挂 data-stretch=end 且写入 >1 的 --seek-sx；松手钳到 100% 并回位", () => {
    const { hit } = mount();
    fireEvent.pointerDown(hit, { clientX: 100, pointerId: 1 });
    fireEvent.pointerMove(hit, { clientX: 240, pointerId: 1 });
    expect(hit.dataset.stretch).toBe("end");
    const sx = Number(hit.style.getPropertyValue("--seek-sx"));
    expect(sx).toBeGreaterThan(1);
    fireEvent.pointerUp(hit, { clientX: 240, pointerId: 1 });
    expect(state.seek).toHaveBeenLastCalledWith(200);
    /* 松手撤掉内联拉伸量 → CSS 弹簧回位；data-stretch 故意留到下一次拖动：
       回弹期间沿用同一个 transform-origin，否则原点回中心会把左端瞬移一截。 */
    expect(hit.style.getPropertyValue("--seek-sx")).toBe("");
    expect(hit.dataset.stretch).toBe("end");
    expect(hit.className).not.toContain("is-dragging");
  });

  it("拖过左端：data-stretch=start，落点钳到 0", () => {
    const { hit } = mount();
    fireEvent.pointerDown(hit, { clientX: 100, pointerId: 1 });
    fireEvent.pointerMove(hit, { clientX: -60, pointerId: 1 });
    expect(hit.dataset.stretch).toBe("start");
    expect(hit.style.getPropertyValue("--seek-sx")).not.toBe("");
  });

  it("弹性反馈关闭（data-fx-off=elastic）：拖出端外只钳制，不做橡皮拉伸", () => {
    setElastic(false);
    const { hit } = mount();
    fireEvent.pointerDown(hit, { clientX: 100, pointerId: 1 });
    fireEvent.pointerMove(hit, { clientX: 240, pointerId: 1 });
    expect(hit.dataset.stretch).toBeUndefined();
    expect(hit.style.getPropertyValue("--seek-sx")).toBe("");
    fireEvent.pointerUp(hit, { clientX: 240, pointerId: 1 });
    expect(state.seek).toHaveBeenLastCalledWith(200);
  });
});

describe("ElasticSeekBar · 变体与能力位", () => {
  it("沉浸页变体：拖动期挂跟随气泡并显示落点时间", () => {
    const { container, hit } = mount({ variant: "mi", bubble: true });
    expect(container.querySelector(".mi-bar-bubble")).toBeNull();
    fireEvent.pointerDown(hit, { clientX: 150, pointerId: 1 });
    const bubble = container.querySelector(".mi-bar-bubble") as HTMLElement;
    expect(bubble).not.toBeNull();
    // 200s * 0.75 = 150s → 2:30
    expect(bubble.textContent).toBe("2:30");
  });

  it("不可 seek：指针不启动拖动，键盘也不下发", () => {
    const { hit } = mount({ seekable: false });
    fireEvent.pointerDown(hit, { clientX: 100, pointerId: 1 });
    expect(hit.className).toContain("is-disabled");
    expect(hit.className).not.toContain("is-dragging");
    fireEvent.keyDown(screen.getByRole("slider"), { key: "ArrowRight" });
    expect(state.seek).not.toHaveBeenCalled();
    expect(hit.getAttribute("aria-disabled")).toBe("true");
  });
});
