/**
 * 便签配置（NotesConfig）回收站区块行为测试（真实 notes-store localStorage 链路）：
 *  - P2-2 外部变更刷新：其他入口（速记删除 / 小组件侧恢复）经 notes-store 的
 *    notifyNotesChanged 广播后，已打开的设置页重读回收站——外部恢复的条目
 *    从列表消失、外部新删的便签出现在列表，无需重开页面。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { NotesConfig, TodayOverviewConfig } from "./notes";
import { deleteToTrash, restoreFromTrash, saveTrash, type TrashNote } from "../../../lib/layout/notes-store";
import { defaultWidgetConfig, type WidgetConfigOf } from "../../../widget/config-schemas";
import { useSettingsStore } from "../../../store/settings-store";

/** 设置页读到的配置一定过 schema（默认值单源）：夹具 = spec 默认值 + 本用例补丁。 */
const cfg = <T extends string>(type: T, patch: Record<string, unknown> = {}) =>
  ({ ...defaultWidgetConfig(type), ...patch }) as WidgetConfigOf<T>;

const ISO = "2026-10-01T08:00:00.000Z";
const T1: TrashNote = { id: "t1", text: "旧便签", updatedAt: ISO, deletedAt: ISO };

beforeEach(() => {
  localStorage.clear();
  saveTrash("n1", [T1]);
  useSettingsStore.setState((s) => ({ extra: { ...s.extra, recycleRetentionDays: 30 } }));
});

describe("NotesConfig · 回收站跟随外部写入刷新（P2-2）", () => {
  it("外部恢复（restoreFromTrash）→ 列表实时变空；外部再删一条（deleteToTrash）→ 新条目实时出现", async () => {
    const user = userEvent.setup();
    render(<NotesConfig config={cfg("notes")} update={vi.fn()} instanceId="n1" />);
    expect(screen.getByText("旧便签")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "清空回收站" })).toBeInTheDocument();

    // 外部入口（小组件侧「恢复」）把唯一条目救回：设置页列表随之清空。
    act(() => {
      restoreFromTrash("n1", "t1");
    });
    expect(screen.getByText("回收站为空")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "清空回收站" })).toBeNull();

    // 外部入口（速记删除）又删了一条：列表实时出现新条目（而非陈旧空态）。
    act(() => {
      deleteToTrash("n1", { id: "n2", text: "新删除的便签", updatedAt: ISO });
    });
    expect(await screen.findByText("新删除的便签")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "清空回收站" })).toBeInTheDocument();

    // 本页操作同样走同一存储：恢复按钮移除条目。
    await user.click(screen.getAllByRole("button", { name: "恢复" })[0]);
    expect(screen.getByText("回收站为空")).toBeInTheDocument();
  });

  it("外部清空（emptyTrash 语义）经 saveTrash 广播 → 列表实时变空", () => {
    render(<NotesConfig config={cfg("notes")} update={vi.fn()} instanceId="n1" />);
    expect(screen.getByText("旧便签")).toBeInTheDocument();
    act(() => {
      saveTrash("n1", []);
    });
    expect(screen.getByText("回收站为空")).toBeInTheDocument();
  });
});

/**
 * FSet-06：自定义问候语此前逐键 `update()`（每键一次 JSON.parse + sanitize +
 * 整包落盘 + 同窗广播）。现在走本地草稿：输入期不落盘，blur / Enter 提交、
 * Esc 还原。
 */
describe("TodayOverviewConfig · 问候语草稿提交（FSet-06）", () => {
  it("输入期只改草稿，失焦才提交一次", async () => {
    const user = userEvent.setup();
    const update = vi.fn();
    render(
      <TodayOverviewConfig
        instanceId="today-probe"
        config={cfg("todayoverview", { greeting: "早上好呀" })}
        update={update}
      />
    );
    const input = screen.getByLabelText("自定义问候语") as HTMLInputElement;
    await user.clear(input);
    await user.type(input, "晚安");
    expect(update).not.toHaveBeenCalled();
    expect(input.value).toBe("晚安");
    await user.tab();
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0][0]).toEqual({ greeting: "晚安" });
  });

  it("Esc 还原草稿且不提交", async () => {
    const user = userEvent.setup();
    const update = vi.fn();
    render(
      <TodayOverviewConfig
        instanceId="today-probe"
        config={cfg("todayoverview", { greeting: "早上好呀" })}
        update={update}
      />
    );
    const input = screen.getByLabelText("自定义问候语") as HTMLInputElement;
    await user.clear(input);
    await user.type(input, "改了一半");
    await user.keyboard("{Escape}");
    expect(update).not.toHaveBeenCalled();
    expect(input.value).toBe("早上好呀");
  });

  /* Esc 之后紧接的 blur（同拍 blur() 或用户随即点别处）不得把刚被丢弃的
     文本再提交一次：settle(true) 只 setDraft 下一次渲染的值，同拍 blur 读到的
     仍是还原前的草稿闭包（旧实现 thus 出现「越取消越写盘」）。 */
  it("Esc 还原后随即失焦：不把被丢弃的草稿补交上去", async () => {
    const user = userEvent.setup();
    const update = vi.fn();
    render(
      <TodayOverviewConfig
        instanceId="today-probe"
        config={cfg("todayoverview", { greeting: "早上好呀" })}
        update={update}
      />
    );
    const input = screen.getByLabelText("自定义问候语") as HTMLInputElement;
    await user.clear(input);
    await user.type(input, "丢弃我");
    await user.keyboard("{Escape}");
    fireEvent.blur(input);
    expect(update).not.toHaveBeenCalled();
    expect(input.value).toBe("早上好呀");
  });

  it("Enter 提交一次（随后 blur 不再重复提交）", async () => {
    const user = userEvent.setup();
    const update = vi.fn();
    render(
      <TodayOverviewConfig
        instanceId="today-probe"
        config={cfg("todayoverview", { greeting: "早上好呀" })}
        update={update}
      />
    );
    const input = screen.getByLabelText("自定义问候语") as HTMLInputElement;
    await user.clear(input);
    await user.type(input, "晚安{Enter}");
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0][0]).toEqual({ greeting: "晚安" });
  });

  it("内容未变时失焦不产生空提交（避免整包落盘 + 广播）", async () => {
    const user = userEvent.setup();
    const update = vi.fn();
    render(
      <TodayOverviewConfig
        instanceId="today-probe"
        config={cfg("todayoverview", { greeting: "早上好呀" })}
        update={update}
      />
    );
    const input = screen.getByLabelText("自定义问候语") as HTMLInputElement;
    await user.click(input);
    await user.tab();
    expect(update).not.toHaveBeenCalled();
  });
});
