/**
 * 系统状态条设置页（SysbarConfig）·「显示项」空态契约（FSet-05）。
 *
 * 历史缺陷：`saved.length > 0 ? saved : 默认 6 项` 把「未设置」和「用户清空」
 * 合并——最后一项点不掉：界面上又变回 6 项、存储里却是 `items: []`。
 * 现在只有 `items === undefined` 才回落默认；清空是真状态，并给出可见提示。
 */
import { describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import { SysbarConfig } from "./system";
import { defaultWidgetConfig, type WidgetConfigOf } from "../../../widget/config-schemas";

/** 设置页读到的配置一定过 schema（默认值单源）：夹具 = spec 默认值 + 本用例补丁。 */
const cfg = <T extends string>(type: T, patch: Record<string, unknown> = {}) =>
  ({ ...defaultWidgetConfig(type), ...patch }) as WidgetConfigOf<T>;

const pressed = () =>
  screen
    .queryAllByRole("button", { pressed: true })
    .map((b) => b.getAttribute("aria-label"))
    .filter(Boolean);

describe("SysbarConfig · 显示项（FSet-05）", () => {
  it("items 未设置时显示默认 6 项，且清空到空后不再回弹", () => {
    const update = vi.fn();
    render(<SysbarConfig instanceId="sysbar-probe" config={cfg("sysbar")} update={update} />);
    expect(pressed()).toEqual(["FPS", "延迟", "GPU", "CPU", "内存", "核数"]);
    cleanup();

    /* 取消最后一项（模拟用户已经清空）：渲染出来的必须是**空**选择。 */
    render(<SysbarConfig instanceId="sysbar-probe" config={cfg("sysbar", { items: [] })} update={vi.fn()} />);
    expect(pressed()).toEqual([]);
    expect(screen.getByRole("status").textContent).toContain("已全部取消");
    cleanup();
  });

  it("空数组状态下勾回一项写回单元素列表（不再被默认项覆盖）", () => {
    const update = vi.fn();
    render(<SysbarConfig instanceId="sysbar-probe" config={cfg("sysbar", { items: [] })} update={update} />);
    fireEvent.click(screen.getByRole("button", { name: "CPU" }));
    expect(update).toHaveBeenCalledWith({ items: ["cpu"] });
    cleanup();
  });

  it("取消最后一项时写回空数组（允许清空，界面给出提示）", () => {
    const update = vi.fn();
    render(<SysbarConfig instanceId="sysbar-probe" config={cfg("sysbar", { items: ["cpu"] })} update={update} />);
    fireEvent.click(screen.getByRole("button", { name: "CPU" }));
    expect(update).toHaveBeenCalledWith({ items: [] });
    cleanup();
  });
});
