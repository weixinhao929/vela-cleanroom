/**
 * 覆盖层 Esc 分层（K1）集成测试：真实组件 + 全局 `escLayers` 栈。
 *
 * 场景对应历史缺陷：PromptDialog 输入框里右键弹出编辑菜单时，第一下 Esc
 * 必须只关菜单——此前靠三处各自 `document.querySelector(".ctx-menu")` 的
 * DOM 嗅探实现，现在由「后打开的层在上」表达。第二下 Esc 才关对话框。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { ContextMenuHost, openContextMenu } from "./ContextMenu";
import { PromptDialogHost, promptDialog } from "./PromptDialog";

/** dispatch 原生 keydown（isComposing 需手动 define，KeyboardEvent 构造器不认）。 */
const keyDown = (el: EventTarget, key: string, isComposing = false) => {
  const ev = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  if (isComposing) Object.defineProperty(ev, "isComposing", { value: true });
  act(() => {
    el.dispatchEvent(ev);
  });
};

const mount = () =>
  render(
    <>
      <PromptDialogHost />
      <ContextMenuHost />
    </>
  );

beforeEach(() => {
  /* 模块级单例：前一个用例残留的菜单/对话框不能带到下一个。 */
  vi.restoreAllMocks();
});

describe("Esc 分层 · 先关最内层", () => {
  it("对话框上叠右键菜单：第一下 Esc 只关菜单，第二下才关对话框", async () => {
    mount();
    let result: string | null | undefined;
    await act(async () => {
      void promptDialog({ title: "重命名视图" }).then((v) => (result = v));
    });
    expect(await screen.findByRole("dialog", { name: "重命名视图" })).toBeTruthy();

    /* 对话框内的右键菜单（编辑菜单 / 业务菜单同一条 openContextMenu 路径）。 */
    act(() => {
      openContextMenu({ clientX: 20, clientY: 20, preventDefault: () => {}, stopPropagation: () => {} }, [
        { label: "复制" }
      ]);
    });
    expect(await screen.findByRole("menu")).toBeTruthy();

    /* 第一下：只关菜单。 */
    keyDown(window, "Escape");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(screen.queryByRole("dialog", { name: "重命名视图" })).toBeTruthy();
    expect(result).toBeUndefined();

    /* 第二下：对话框关闭并按「取消」结算（null）。 */
    keyDown(window, "Escape");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "重命名视图" })).toBeNull());
    await waitFor(() => expect(result).toBeNull());
  });

  it("组合期 Esc 不关任何层（输入法取消候选词）", async () => {
    mount();
    await act(async () => {
      void promptDialog({ title: "组合期" });
    });
    expect(await screen.findByRole("dialog", { name: "组合期" })).toBeTruthy();

    keyDown(window, "Escape", true);
    /* 等一拍确认没有被异步关掉。 */
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByRole("dialog", { name: "组合期" })).toBeTruthy();

    keyDown(window, "Escape");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "组合期" })).toBeNull());
  });

  it("组合期回车不提交输入框（选字不是确认）", async () => {
    mount();
    let result: string | null | undefined;
    await act(async () => {
      void promptDialog({ title: "输入" }).then((v) => (result = v));
    });
    const input = await screen.findByRole("dialog", { name: "输入" }).then((d) => d.querySelector("input")!);
    act(() => {
      fireEvent.change(input, { target: { value: "草稿" } });
    });

    keyDown(input, "Enter", true);
    await new Promise((r) => setTimeout(r, 30));
    expect(result).toBeUndefined(); // 没有提交
    expect(screen.queryByRole("dialog", { name: "输入" })).toBeTruthy();

    keyDown(input, "Enter");
    await waitFor(() => expect(result).toBe("草稿"));
  });
});
