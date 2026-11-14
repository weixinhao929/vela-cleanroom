/**
 * FC-01 回归：懒加载配置弹层的**本地**错误边界。
 *
 * 背景（docs/issues-2026-10-24-global-review.md · FC-01）：编组配置面板与
 * 就地配置弹层此前只有 `<Suspense>`，实现 chunk 拉取失败（更新窗口期旧 chunk
 * 404 / 杀软锁文件）或渲染崩溃会一路冒泡到 main.tsx 的根边界，把整屏小组件
 * 换成一页错误。现在两处都用 WidgetErrorBoundary 包住（对齐 WidgetCanvas 里
 * DockConfigPanel 的接线），失败只牺牲这一个弹层，并在弹层位给「重试」。
 *
 * 注：`make-resettable-lazy` 对**一次性**拉取失败会自愈（失败后弃缓存，
 * Suspense 重挂时重新 import），所以这里用「持续失败直到放行」的 mock 才能
 * 稳定打到错误边界；重试路径断言 reset() 后重新 import 并渲染成功。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

/* 实现模块的加载闸门：fail=true 时 import 直接拒绝（模拟 chunk 拉取失败）。 */
const innerCtl = vi.hoisted(() => ({ fail: true, loads: 0 }));
vi.mock("./WidgetConfigPopoverInner", () => {
  innerCtl.loads += 1;
  if (innerCtl.fail) throw new Error("chunk-load-failed: WidgetConfigPopoverInner");
  return { WidgetConfigPopoverInner: () => <div data-testid="inner-ok">inner</div> };
});

const groupCtl = vi.hoisted(() => ({ fail: true, loads: 0 }));
vi.mock("./GroupConfigPanel", () => {
  groupCtl.loads += 1;
  if (groupCtl.fail) throw new Error("chunk-load-failed: GroupConfigPanel");
  return { GroupConfigPanel: () => <div data-testid="group-cfg-ok">panel</div> };
});

vi.mock("@tauri-apps/api/event", () => ({
  emit: vi.fn(async () => {}),
  listen: vi.fn(async () => () => {})
}));

vi.mock("../lib/tauri", async (importOriginal) =>
  (await import("../test/tauri-mock")).tauriModuleMock(importOriginal, {
    isTauri: false,
    invoke: vi.fn(async () => null)
  })
);

/* 右键菜单由 App 级 Host 渲染：这里只捕获菜单项，直接调「配置」的 onSelect。 */
vi.mock("../components/ContextMenu", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../components/ContextMenu")>();
  return { ...mod, openContextMenu: vi.fn() };
});

import { openContextMenu } from "../components/ContextMenu";
import { GroupCard } from "./GroupCard";
import { WidgetConfigPopover } from "./WidgetConfigPopover";
import { useWidgetStore, type WidgetGroup, type WidgetInstance } from "./widget-store";

const ANCHOR = { x: 120, y: 200, w: 220, h: 120 };

/** 打开最近一次右键菜单里的某一项（GroupCard 的菜单项是纯数据）。 */
function pickMenu(label: string) {
  const calls = vi.mocked(openContextMenu).mock.calls;
  const items = calls[calls.length - 1][1] as { label: string; onSelect?: () => void }[];
  const item = items.find((x) => x.label === label);
  expect(item).toBeTruthy();
  act(() => item!.onSelect?.());
}

/** 排空 lazy 的 rejects → Suspense 重挂 → 错误边界 fallback 这条异步链的尾部
 *  更新（包在 act 里，否则 React 会在断言之外更新状态并打 act 警告）。 */
const flushLazyRejection = () =>
  act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 30));
  });

const mkInst = (id: string): WidgetInstance => ({ id, type: "clock", x: 0, y: 0, w: 200, h: 120, z: 1, groupId: "g1" });
const mkGroup = (): WidgetGroup => ({
  id: "g1",
  x: 0,
  y: 0,
  w: 400,
  h: 200,
  z: 2,
  memberIds: ["a", "b"],
  activeId: "a"
});

const prev = {
  instances: useWidgetStore.getState().instances,
  groups: useWidgetStore.getState().groups,
  editMode: useWidgetStore.getState().editMode
};

beforeEach(() => {
  innerCtl.fail = true;
  innerCtl.loads = 0;
  groupCtl.fail = true;
  groupCtl.loads = 0;
  vi.mocked(openContextMenu).mockClear();
  useWidgetStore.setState({ instances: [mkInst("a"), mkInst("b")], groups: [mkGroup()], editMode: false });
});

afterEach(() => {
  useWidgetStore.setState(prev);
});

describe("FC-01：就地配置弹层（WidgetConfigPopover）的本地错误边界", () => {
  it("实现 chunk 拉不到：只显示局部「重试」条，画布其余部分照旧，重试后恢复", async () => {
    render(
      <>
        {/* 同屏的另一部分：若错误顶穿到根，这棵树会随整个应用一起消失。 */}
        <div data-testid="canvas-rest" />
        <WidgetConfigPopover instanceId="w1" widgetType="clock" anchor={ANCHOR} open onClose={() => {}} />
      </>
    );

    /* 错误被本地边界接住，换成弹层位的迷你重试条（portal 到 body、fixed）。 */
    const retry = await screen.findByRole("button", { name: "重试" }, { timeout: 3000 });
    expect(screen.getByText("配置弹层未能加载")).toBeTruthy();
    expect(retry.closest(".widget-shell-error")).not.toBeNull();
    /* 剩余 UI 未受影响（根边界路径会把兄弟节点一起卸载）。 */
    expect(screen.getByTestId("canvas-rest")).toBeTruthy();
    expect(innerCtl.loads).toBeGreaterThan(0);

    /* 放行 chunk（模拟网络恢复）后点「重试」：reset 弃缓存 → 重新 import → 渲染。 */
    innerCtl.fail = false;
    const loadsBefore = innerCtl.loads;
    fireEvent.click(retry);
    expect(await screen.findByTestId("inner-ok", {}, { timeout: 3000 })).toBeTruthy();
    expect(innerCtl.loads).toBeGreaterThan(loadsBefore);
    expect(screen.queryByText("配置弹层未能加载")).toBeNull();
    await flushLazyRejection();
  });
});

describe("FC-01：编组配置面板（GroupCard）的本地错误边界", () => {
  it("面板 chunk 拉不到：组卡与成员内容照常，局部重试条可恢复", async () => {
    const { container } = render(<GroupCard group={mkGroup()} />);
    const tabs = container.querySelector<HTMLElement>(".widget-group-tabs")!;
    const firstTab = container.querySelector<HTMLElement>(".widget-group-tab")!;
    /* 右键标签 → 「配置」（与实现同一条打开路径，cfgArmed 只在打开后翻真）。 */
    fireEvent.contextMenu(firstTab);
    pickMenu("配置");

    const retry = await screen.findByRole("button", { name: "重试" }, { timeout: 3000 });
    expect(screen.getByText("编组配置面板未能加载")).toBeTruthy();
    /* 组壳仍在（编辑器/标签条/组体都没被错误页替换）。 */
    expect(tabs.isConnected).toBe(true);
    expect(container.querySelector(".widget-group-body")).not.toBeNull();
    expect(groupCtl.loads).toBeGreaterThan(0);

    groupCtl.fail = false;
    fireEvent.click(retry);
    expect(await screen.findByTestId("group-cfg-ok", {}, { timeout: 3000 })).toBeTruthy();
    await waitFor(() => expect(screen.queryByText("编组配置面板未能加载")).toBeNull());
    await flushLazyRejection();
  });
});
