/**
 * DraftSlider（ADR-0015）：拖动期只进本地草稿 + 预览，交互结束一次提交。
 *
 * 这里钉住三条契约：
 *  - 拖动 / 预览期间 onCommit 零调用（store、持久化、IPC 都不动）；
 *  - pointerup 只提交一次，提交值是松手瞬间的读数；
 *  - 拖动中卸载按草稿值提交（与实例透明度滑条的卸载兜底同语义）。
 */
import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { DraftSlider } from "./shared";

/** WakeSlider 的 pointermove 合帧到 rAF：测试里手动推一帧再断言。 */
const nextFrame = () =>
  act(async () => {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  });

/** jsdom 无 PointerEvent 构造器（fireEvent.pointerDown 丢 clientX）。 */
function pointerEvent(type: string, clientX: number, pointerId = 1) {
  const ev = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(ev, { clientX, pointerId });
  return ev;
}

/** jsdom 无布局：给轨道一个可测的 0–100 几何（100px 宽）。 */
function stubTrack(slider: HTMLElement) {
  const track = slider.closest(".wake-slider")?.querySelector(".wake-slider__track") as HTMLElement;
  track.getBoundingClientRect = () =>
    ({ left: 0, top: 0, width: 100, height: 20, right: 100, bottom: 20, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
  return track;
}

function renderSlider(props: Partial<Parameters<typeof DraftSlider>[0]> = {}) {
  const onCommit = vi.fn();
  const onPreview = vi.fn();
  const view = render(
    <DraftSlider
      label="数值"
      value={50}
      min={0}
      max={100}
      step={1}
      onCommit={onCommit}
      onPreview={onPreview}
      {...props}
    />
  );
  const slider = screen.getByRole("slider", { name: "数值" });
  return { ...view, onCommit, onPreview, slider };
}

describe("DraftSlider · 交互结束提交", () => {
  it("拖动期零提交、只发预览；松手一次提交末值", async () => {
    const { onCommit, onPreview, slider } = renderSlider();
    const track = stubTrack(slider);

    fireEvent(track, pointerEvent("pointerdown", 20));
    // 界面跟手（草稿值），但提交仍是零次。
    expect(slider.getAttribute("aria-valuenow")).toBe("20");
    expect(onPreview).toHaveBeenLastCalledWith(20);
    expect(onCommit).not.toHaveBeenCalled();

    fireEvent(track, pointerEvent("pointermove", 80));
    await nextFrame();
    expect(onPreview).toHaveBeenLastCalledWith(80);
    expect(onCommit).not.toHaveBeenCalled();
    expect(slider.getAttribute("aria-valuenow")).toBe("80");

    fireEvent(track, pointerEvent("pointerup", 80));
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith(80);
  });

  it("键盘步进是离散提交：每次步进提交一次", () => {
    const { onCommit, slider } = renderSlider();
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith(51);
  });

  it("拖动中卸载：按草稿值提交，避免「界面跟手了但重启回档」", async () => {
    const { onCommit, slider, unmount } = renderSlider();
    const track = stubTrack(slider);
    fireEvent(track, pointerEvent("pointerdown", 20));
    fireEvent(track, pointerEvent("pointermove", 70));
    await nextFrame();
    expect(onCommit).not.toHaveBeenCalled();

    unmount();
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith(70);
  });

  it("没有拖动时卸载不提交", () => {
    const { onCommit, unmount } = renderSlider();
    unmount();
    expect(onCommit).not.toHaveBeenCalled();
  });
});
