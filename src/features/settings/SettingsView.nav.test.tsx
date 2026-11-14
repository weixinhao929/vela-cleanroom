/**
 * 设置窗口主视图 · 外部导航与搜索跳转（FSet-04 / FSet-02）。
 *
 * FSet-04：此前 `if (open && targetPage && targetPage !== "style") navigate(...)`
 * 把**所有请求样式页**的导航无条件丢弃——命令面板 / 搜索里 12+ 条样式词条在
 * 「面板已开在别的页」这一最常见场景下全部空跳，pending 行级跳转还会残留到
 * 之后某次进样式页才闪一行。现在 navigate 回写 settingsPage，且只有目标页与
 * 当前页不同才导航。
 *
 * FSet-02：词条与行标题脱节时行级定位落空，旧实现静默放弃（用户被丢在一个
 * 页面上、没有任何高亮）。现在落空给一次可见提示；pageOnly 词条只跳页。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

const h = vi.hoisted(() => ({ toastMock: vi.fn() }));

vi.mock("../../lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/tauri")>();
  return { ...actual, isTauri: () => false, invoke: vi.fn().mockResolvedValue(null) };
});

vi.mock("../../components/ToastHost", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../components/ToastHost")>();
  return { ...actual, pushAppToast: (...args: unknown[]) => h.toastMock(...args) };
});

import { SettingsView } from "./SettingsView";
import { useSettingsStore } from "../../store/settings-store";
import { SETTINGS_JUMP_EVENT, requestSettingsJump } from "./settings-jump";

/** jsdom 不实现 scrollIntoView（行级定位会调用）。 */
beforeEach(() => {
  localStorage.clear();
  h.toastMock.mockReset();
  Element.prototype.scrollIntoView = vi.fn();
  useSettingsStore.setState({ settingsOpen: true, settingsPage: "general" });
});

const navItem = (name: RegExp) => screen.getByRole("button", { name });

describe("SettingsView · 页面导航（FSet-04）", () => {
  it("面板已开在常规页时，请求样式页真正切过去（不再被 `!== style` 丢弃）", async () => {
    render(<SettingsView />);
    expect(navItem(/常规/)).toHaveAttribute("aria-current", "page");

    act(() => {
      useSettingsStore.getState().setSettingsPage("style");
    });
    await waitFor(() => expect(navItem(/样式/)).toHaveAttribute("aria-current", "page"));
    expect(navItem(/常规/)).not.toHaveAttribute("aria-current");
  });

  it("navigate 回写 settingsPage：侧栏切页后 store 与界面同步（否则 targetPage 永远停在旧请求页）", async () => {
    useSettingsStore.setState({ settingsPage: "style" });
    render(<SettingsView />);
    expect(useSettingsStore.getState().settingsPage).toBe("style");

    fireEvent.click(navItem(/常规/));
    await waitFor(() => expect(useSettingsStore.getState().settingsPage).toBe("general"));
    expect(navItem(/常规/)).toHaveAttribute("aria-current", "page");

    /* 回写后「请求样式页」与当前页不同 → 仍能导航回去（旧实现此时已经被吞掉）。 */
    act(() => {
      useSettingsStore.getState().setSettingsPage("style");
    });
    await waitFor(() => expect(navItem(/样式/)).toHaveAttribute("aria-current", "page"));
  });
});

describe("SettingsView · 搜索跳转（FSet-02 / FSet-04）", () => {
  it("搜索样式词条 → 落到样式页并按行标题闪中「主题切换动效」", async () => {
    useSettingsStore.setState({ settingsPage: "general" });
    render(<SettingsView />);
    const search = screen.getByRole("combobox", { name: "搜索设置" });
    fireEvent.change(search, { target: { value: "主题切换动效" } });

    const option = await screen.findByRole("option", { name: /主题切换动效/ });
    fireEvent.click(option);

    await waitFor(() => expect(navItem(/样式/)).toHaveAttribute("aria-current", "page"));
    /* 行级定位：StylePage 是 lazy 页，闪行执行器短轮询等它渲染完成。 */
    await waitFor(() => expect(document.querySelector(".tm-settings-window .tm-row-flash")).not.toBeNull(), {
      timeout: 3000
    });
    expect(document.querySelector(".tm-settings-window .tm-row-flash")?.textContent).toContain("主题切换动效");
  });

  it("pageOnly 词条（磁贴表面设置）只跳页：不闪行、也不报「未定位到设置行」", async () => {
    render(<SettingsView />);
    const search = screen.getByRole("combobox", { name: "搜索设置" });
    fireEvent.change(search, { target: { value: "磁贴表面设置" } });
    fireEvent.click(await screen.findByRole("option", { name: /磁贴表面设置/ }));
    /* 落在灵动岛页（pageOnly 词条不做行级定位，pending 不写入）。 */
    await waitFor(() => expect(useSettingsStore.getState().settingsPage).toBe("dock"));
    /* 落空提示的轮询上限约 2.4s：等够再断言「没提示」。 */
    await new Promise((r) => setTimeout(r, 2600));
    expect(h.toastMock).not.toHaveBeenCalled();
  }, 10_000);

  it("行级定位落空时给一次可见提示（不再静默把用户丢在页面上）", async () => {
    render(<SettingsView />);
    act(() => {
      requestSettingsJump("general", "这一行并不存在");
      window.dispatchEvent(new CustomEvent(SETTINGS_JUMP_EVENT));
    });
    await waitFor(() => expect(h.toastMock).toHaveBeenCalledTimes(1), { timeout: 4000 });
    expect(h.toastMock.mock.calls[0][0]).toContain("未定位到该设置行");
  }, 10_000);

  /* P2-39：命中集与搜索框此刻的值同源——Enter 时 deferred 落后一拍也要按
     当前输入现算（此前跳的是上一轮查询的第 0 项，落错页）。 */
  it("搜索框内按 Enter 跳到当前输入命中的页面", async () => {
    useSettingsStore.setState({ settingsPage: "general" });
    render(<SettingsView />);
    const search = screen.getByRole("combobox", { name: "搜索设置" });
    fireEvent.change(search, { target: { value: "主题模式" } });
    fireEvent.keyDown(search, { key: "Enter" });
    await waitFor(() => expect(useSettingsStore.getState().settingsPage).toBe("style"));
    /* 跳转后搜索框清空（与点击结果行同语义）。 */
    expect((search as HTMLInputElement).value).toBe("");
  });
});

/**
 * P2-38：侧栏折叠行是 `div[role=button]`，里面嵌着**真按钮**箭头（button 套
 * button 是非法 HTML）。外层 onKeyDown 不判 target 时，箭头的 Enter / Space
 * 冒泡上来被 preventDefault 掉原生 click，反而 navigate 到折叠行对应的页面
 * ——键盘用户既展不开子列表，还会被拽走。
 */
describe("SettingsView · 侧栏折叠箭头键盘（P2-38）", () => {
  const dockRow = () => document.querySelector<HTMLElement>(".tm-sidebar-view [role='button']") as HTMLElement | null;

  it("焦点在箭头上按 Enter：不跳到灵动岛页（冒泡被外层行忽略）", async () => {
    useSettingsStore.setState({ settingsPage: "general" });
    render(<SettingsView />);
    const row = dockRow();
    expect(row).toBeTruthy();
    const chevron = row?.querySelector<HTMLButtonElement>("button.tm-sidebar-chevron-btn");
    expect(chevron).toBeTruthy();

    chevron?.focus();
    fireEvent.keyDown(chevron as HTMLButtonElement, { key: "Enter" });

    /* 关键回归：外层行的 handler 不得接管（此前这里会变成 "dock"）。 */
    await waitFor(() => expect(useSettingsStore.getState().settingsPage).toBe("general"));
    expect(chevron).toHaveAttribute("aria-expanded", "false");
  });

  it("焦点在行本身按 Enter：仍按原语义进入灵动岛页", async () => {
    useSettingsStore.setState({ settingsPage: "general" });
    render(<SettingsView />);
    const row = dockRow() as HTMLElement;
    row.focus();
    fireEvent.keyDown(row, { key: "Enter" });
    await waitFor(() => expect(useSettingsStore.getState().settingsPage).toBe("dock"));
  });
});
