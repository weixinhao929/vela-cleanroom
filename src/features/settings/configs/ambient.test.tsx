/**
 * 设置页时钟配置（ClockConfig）· 字号入口回归锁（W-005 续）。
 *
 * 「字体大小」此前只存在于卡片齿轮的就地弹层（quick-config-fields），设置页
 * 完全没有入口——用户按「设置里调时钟字号」找不到任何控件。这里钉住：
 *  ① 设置页渲染出「字体大小」滑杆，读数取持久值（缺省 1×，不是 0/NaN）；
 *  ② 键盘步进（离散提交：onChange + onCommitEnd 同拍）落在一次 update 上，
 *     走 useSliderDraft 的草稿值而不是拖动期的旧闭包。
 */
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

import { ClockConfig, SystemMonitorConfig } from "./ambient";
import { defaultWidgetConfig, type WidgetConfigOf } from "../../../widget/config-schemas";

/** 设置页读到的配置一定过 schema（默认值单源）：夹具 = spec 默认值 + 本用例补丁。 */
const cfg = <T extends string>(type: T, patch: Record<string, unknown> = {}) =>
  ({ ...defaultWidgetConfig(type), ...patch }) as WidgetConfigOf<T>;

/** jsdom 没有 PointerEvent 构造器（fireEvent.pointerDown 丢 clientX）：手工合成
 *  带 clientX / pointerId 的冒泡事件，指针拖动才会真正换算数值。 */
function pointerEvent(type: string, clientX: number, pointerId = 1) {
  const ev = new Event(type, { bubbles: true, cancelable: true });
  Object.assign(ev, { clientX, pointerId });
  return ev;
}

/** jsdom 无布局：给轨道一个可测的 0–100 几何。 */
function stubTrack(slider: HTMLElement, width = 100) {
  const track = slider.closest(".wake-slider")?.querySelector(".wake-slider__track") as HTMLElement;
  track.getBoundingClientRect = () =>
    ({ left: 0, top: 0, width, height: 20, right: width, bottom: 20, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
  return track;
}

/**
 * FSet-06：仍有滑条逐帧提交——`onChange` 直连 `update()`，拖一次 = 数十次
 * JSON.parse + sanitize + 整包落盘 + 广播。这里钉住「拖动只写草稿、松手才落盘」。
 */
describe("SystemMonitorConfig · 告警阈值草稿提交（FSet-06）", () => {
  it("拖动只写草稿（update 零次），松手才提交一次", () => {
    const update = vi.fn();
    render(
      <SystemMonitorConfig instanceId="system-probe" config={cfg("system", { alertThreshold: 80 })} update={update} />
    );
    const slider = screen.getByRole("slider", { name: "告警阈值" });
    const track = stubTrack(slider);

    fireEvent(track, pointerEvent("pointerdown", 50));
    // 10 + 50% × (100-10) = 55：界面已跟手（草稿），但还没有落盘。
    expect(slider.getAttribute("aria-valuenow")).toBe("55");
    expect(update).not.toHaveBeenCalled();

    fireEvent(track, pointerEvent("pointermove", 85));
    // 拖动中继续只写草稿（rAF 合帧 → 手动推进一帧）。
    expect(update).not.toHaveBeenCalled();

    fireEvent(track, pointerEvent("pointerup", 85));
    expect(update).toHaveBeenCalledTimes(1);
    // 10 + 85% × 90 = 86.5 → 按 step 5 吸附 = 85：松手一次提交这次拖动会话的值。
    expect((update.mock.calls[0][0] as { alertThreshold?: number }).alertThreshold).toBe(85);
  });
});

describe("ClockConfig · 字体大小滑杆", () => {
  it("渲染字号滑杆并取当前配置值，方向键步进提交 fontScale", () => {
    const update = vi.fn();
    render(<ClockConfig instanceId="clock-probe" config={cfg("clock", { fontScale: 1 })} update={update} />);
    const slider = screen.getByRole("slider", { name: "字体大小" });
    expect(slider).toHaveAttribute("aria-valuenow", "1");
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    expect(update).toHaveBeenCalledTimes(1);
    const patch = update.mock.calls[0][0] as { fontScale?: number };
    // 步长 0.05：一次方向键应落在 (1, 1.6]，且必须是数字（字符串会被 zod 洗回 1）。
    expect(typeof patch.fontScale).toBe("number");
    expect(patch.fontScale as number).toBeGreaterThan(1);
    expect(patch.fontScale as number).toBeLessThanOrEqual(1.6);
  });

  it("配置缺 fontScale 时回落 1×（滑杆不可显示 NaN）", () => {
    render(<ClockConfig instanceId="clock-probe" config={cfg("clock")} update={vi.fn()} />);
    expect(screen.getByRole("slider", { name: "字体大小" })).toHaveAttribute("aria-valuenow", "1");
  });

  /* 2026-10-17：双击「回到 1×」此前只调 onChange（= useSliderDraft.slide，仅写
     草稿），不触发 onCommitEnd → 不落盘。视觉上数值回到 1×，实际配置还是旧值，
     重渲染即弹回——与「字号设置不了」同族。这里钉住「双击 = 一次完整提交」。 */
  it("双击滑条恢复默认即提交（body 侧拿到 1，而不是只改草稿）", () => {
    const update = vi.fn();
    render(<ClockConfig instanceId="clock-probe" config={cfg("clock", { fontScale: 1.4 })} update={update} />);
    const slider = screen.getByRole("slider", { name: "字体大小" });
    expect(slider).toHaveAttribute("aria-valuenow", "1.4");
    const wrap = slider.closest(".tm-slider-reset-wrap") as HTMLElement;
    fireEvent.doubleClick(wrap);
    expect(update).toHaveBeenCalledTimes(1);
    expect((update.mock.calls[0][0] as { fontScale?: number }).fontScale).toBe(1);
  });
});

/**
 * W-005 续（2026-10-19 用户反馈「字体颜色改不了」）：clock.color 早就存在于
 * schema / ClockWidget / ClockMini 的读取链上，但设置页的 ClockConfig 没有
 * 入口 —— 只能在卡片齿轮或磁贴右键弹层里改。这里钉住设置页必须给出入口，
 * 且「重置」写回空串（= 跟随主题），不是写死一个白色 hex。
 */
describe("ClockConfig · 文字颜色", () => {
  it("渲染取色器并取当前值，改色提交 color", () => {
    const update = vi.fn();
    render(<ClockConfig instanceId="clock-probe" config={cfg("clock", { color: "#ff8800" })} update={update} />);
    const input = screen.getByLabelText("选择颜色") as HTMLInputElement;
    expect(input.value).toBe("#ff8800");
    fireEvent.change(input, { target: { value: "#00ff00" } });
    expect(update).toHaveBeenCalledWith({ color: "#00ff00" });
  });

  it("重置回「跟随主题」= 空串，而不是某个具体颜色", () => {
    const update = vi.fn();
    render(<ClockConfig instanceId="clock-probe" config={cfg("clock", { color: "#ff8800" })} update={update} />);
    fireEvent.click(screen.getByText("重置"));
    expect(update).toHaveBeenCalledWith({ color: "" });
  });

  it("未设置时 input 取合法占位值（空串会让 React 告警并回落黑）", () => {
    render(<ClockConfig instanceId="clock-probe" config={cfg("clock")} update={vi.fn()} />);
    const input = screen.getByLabelText("选择颜色") as HTMLInputElement;
    expect(input.value).toBe("#ffffff");
    expect(input.closest(".tm-color-row")?.querySelector(".tm-color-swatch")?.className).toContain("is-empty");
  });
});

/**
 * 2026-10-19 全量设置项核查补的入口：`clock.face / dateStyle / zones` 三个字段
 * 此前只在卡片齿轮弹层（WidgetConfigPopoverInner）里能改，设置页完全没有控件。
 * 用户按「设置里找表盘 / 日期格式 / 世界时钟」必然扑空。
 */
describe("ClockConfig · 表盘 / 日期格式 / 世界时钟", () => {
  it("表盘样式切换提交 face", () => {
    const update = vi.fn();
    render(<ClockConfig instanceId="clock-probe" config={cfg("clock", { face: "digital" })} update={update} />);
    fireEvent.click(screen.getByText("模拟表盘"));
    expect(update).toHaveBeenCalledWith({ face: "analog" });
  });

  it("日期格式切换提交 dateStyle", () => {
    const update = vi.fn();
    render(<ClockConfig instanceId="clock-probe" config={cfg("clock", { dateStyle: "auto" })} update={update} />);
    fireEvent.click(screen.getByText("yyyy/MM/dd"));
    expect(update).toHaveBeenCalledWith({ dateStyle: "slash" });
  });

  it("世界时钟：已选城市渲染为芯片，点击移除写回 zones", () => {
    const update = vi.fn();
    const { container } = render(
      <ClockConfig instanceId="clock-probe" config={cfg("clock", { zones: ["Asia/Tokyo"] })} update={update} />
    );
    const chip = container.querySelector(".tm-zone-chip") as HTMLElement;
    expect(chip).toBeTruthy();
    fireEvent.click(chip);
    expect(update).toHaveBeenCalledWith({ zones: [] });
  });

  it("世界时钟：点「添加」把下拉当前城市追加进 zones", () => {
    const update = vi.fn();
    render(<ClockConfig instanceId="clock-probe" config={cfg("clock", { zones: [] })} update={update} />);
    fireEvent.click(screen.getByText("添加"));
    expect(update).toHaveBeenCalledTimes(1);
    const patch = update.mock.calls[0][0] as { zones?: string[] };
    expect(patch.zones).toHaveLength(1);
    expect(typeof patch.zones?.[0]).toBe("string");
  });

  it("世界时钟：非字符串脏数据被忽略，不崩", () => {
    const { container } = render(
      <ClockConfig
        instanceId="clock-probe"
        config={cfg("clock", { zones: ["Asia/Tokyo", 42, null] })}
        update={vi.fn()}
      />
    );
    expect(container.querySelectorAll(".tm-zone-chip")).toHaveLength(1);
  });
});
