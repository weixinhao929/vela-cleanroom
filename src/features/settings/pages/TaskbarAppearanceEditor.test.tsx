/**
 * 任务栏外观编辑器 · 颜色与透明度的 8bit alpha 守恒（FSet-07）。
 *
 * 切片存 `#rrggbbaa`，UI 把 alpha 拆成**四舍五入的百分比**给滑条显示。旧实现
 * 在「只改颜色」时也用这个百分比反向重组 alpha：
 *  - 1–2/255 的极低透明度显示为 0% → 改色后直接归零（整条变得完全透明）；
 *  - 其它档位逐次漂移 ±1–2/255（2/255 显示 1% → 重组 3/255）。
 * 现在只改色时原样回写 alpha 字节，百分比仅用于滑条显示。
 */
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

import { AppearanceEditor } from "./TaskbarAppearanceEditor";
import { DEFAULT_TASKBAR_APPEARANCE, type TaskbarAppearance } from "../../../store/settings-store";

function mount(color: string) {
  const onChange = vi.fn();
  const value: TaskbarAppearance = { ...DEFAULT_TASKBAR_APPEARANCE, color };
  const utils = render(<AppearanceEditor value={value} onChange={onChange} caps={null} />);
  const picker = screen.getByLabelText("选择颜色") as HTMLInputElement;
  return { ...utils, onChange, picker };
}

describe("AppearanceEditor · 改颜色保留 alpha 字节（FSet-07）", () => {
  it("byte=1（约 0.4%，滑条显示 0%）改色后仍是 byte 1，不归零", () => {
    const { onChange, picker } = mount("#ff880001");
    // 取色器只认 #rrggbb：alpha 不出现在这里。
    expect(picker.value).toBe("#ff8800");
    fireEvent.change(picker, { target: { value: "#00ff00" } });
    expect(onChange).toHaveBeenCalledWith({ color: "#00ff0001" });
  });

  it("byte=2（显示 1%）改色后仍是 byte 2，不漂到 3", () => {
    const { onChange, picker } = mount("#ff880002");
    fireEvent.change(picker, { target: { value: "#123456" } });
    expect(onChange).toHaveBeenCalledWith({ color: "#12345602" });
  });

  it("多个低透明度档位逐一守恒（1 / 2 / 3 / 0x7f）", () => {
    for (const byte of ["01", "02", "03", "7f"]) {
      const { onChange, picker, unmount } = mount(`#ff8800${byte}`);
      fireEvent.change(picker, { target: { value: "#abcdef" } });
      expect(onChange, `byte=${byte}`).toHaveBeenCalledWith({ color: `#abcdef${byte}` });
      unmount();
    }
  });

  it("完全不透明（ff）与全透明（00）改色后同样守恒", () => {
    const full = mount("#ff8800ff");
    fireEvent.change(full.picker, { target: { value: "#000000" } });
    expect(full.onChange).toHaveBeenCalledWith({ color: "#000000ff" });
    full.unmount();

    const none = mount("#ff880000");
    fireEvent.change(none.picker, { target: { value: "#000000" } });
    expect(none.onChange).toHaveBeenCalledWith({ color: "#00000000" });
  });

  it("取色器仍只显示 #rrggbb（带 alpha 的 8 位值会让原生控件回落黑）", () => {
    const { picker } = mount("#336699cc");
    expect(picker.value).toBe("#336699");
  });

  it("透明度滑条仍按百分比写回（这条路径本来就该改 alpha）", () => {
    const { onChange } = mount("#336699cc");
    const slider = screen.getByRole("slider", { name: "透明度" });
    // 0xcc = 204 → 显示 80%。
    expect(slider.getAttribute("aria-valuenow")).toBe("80");
    fireEvent.keyDown(slider, { key: "Home" });
    expect(onChange).toHaveBeenLastCalledWith({ color: "#33669900" });
    fireEvent.keyDown(slider, { key: "End" });
    expect(onChange).toHaveBeenLastCalledWith({ color: "#336699ff" });
  });

  it("重置写回该状态的默认色（不被 alpha 守恒逻辑拦下）", () => {
    const { onChange } = mount("#ff880001");
    fireEvent.click(screen.getByRole("button", { name: "重置" }));
    expect(onChange).toHaveBeenCalledWith({ color: DEFAULT_TASKBAR_APPEARANCE.color });
  });
});
