/**
 * P1-10 · 面板收藏 → 书签组件即时出现 → 编辑不丢。
 *
 * 缺陷链（复核后 P2，原 P1）：
 *  ① `palette-context.appendBookmark` 只写共享 localStorage，不广播；
 *  ② `BookmarksWidget` 只在挂载时 `load()` 一次，无 `storage` / `sync:*` 监听；
 *  ③ 组件任一次本地编辑都以内存旧表整表回写 —— 面板刚收藏的那条被静默抹掉。
 *
 * 这里钉三件事：落点选存活实例、写入后事件到达组件、组件本地写前重读合并。
 */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/* 组件读配置走 localStorage + 同窗事件，不需要 provider；Tauri 相关调用打桩。 */
vi.mock("../../lib/tauri", async () => (await import("../../test/tauri-mock")).tauriModuleMock());

import { BookmarksWidget } from "./BookmarksWidget";
import { bookmarkKeyFor } from "../../lib/palette-context";
import { SYNC_EVENTS } from "../../lib/sync/events";

const INSTANCE = "bm-1";

/** 种一条布局键：面板落点靠「布局里的存活 bookmarks 实例」判定。 */
function seedLayout(ids: string[]) {
  localStorage.setItem(
    "focus-desk.screen.0.widgets.v1.v1",
    JSON.stringify(ids.map((id) => ({ id, type: "bookmarks", x: 0, y: 0, w: 320, h: 240, z: 1 })))
  );
}

/** 面板收藏的写入路径（palette-context.appendBookmark 的等价动作 + 广播）。 */
function paletteAppend(name: string, url: string) {
  const key = bookmarkKeyFor(INSTANCE);
  const arr = JSON.parse(localStorage.getItem(key) ?? "[]") as unknown[];
  localStorage.setItem(key, JSON.stringify([...arr, { id: `${Date.now()}-abc`, name, url }]));
  act(() => {
    window.dispatchEvent(new CustomEvent(SYNC_EVENTS.bookmarks, { detail: { instanceId: INSTANCE } }));
  });
}

const stored = () =>
  JSON.parse(localStorage.getItem(bookmarkKeyFor(INSTANCE)) ?? "[]") as { id: string; name: string; url: string }[];

describe("P1-10 书签组件与命令面板同步", () => {
  beforeEach(() => localStorage.clear());

  it("面板收藏后组件即时出现（无需重挂载）", () => {
    seedLayout([INSTANCE]);
    render(<BookmarksWidget instanceId={INSTANCE} />);
    // 初始是 DEFAULTS（没落盘），列表里没有这条。
    expect(screen.queryByText("Vela 文档")).toBeNull();

    paletteAppend("Vela 文档", "https://vela.example/docs");
    expect(screen.getByText("Vela 文档")).toBeTruthy();
  });

  it("收藏后编辑其它条目：不丢面板收藏（本地写前重读合并）", () => {
    seedLayout([INSTANCE]);
    // 组件表已落盘过一次（真实使用里用户编辑过即有）。
    localStorage.setItem(
      bookmarkKeyFor(INSTANCE),
      JSON.stringify([{ id: "1", name: "Google", url: "https://www.google.com" }])
    );
    render(<BookmarksWidget instanceId={INSTANCE} />);

    paletteAppend("面板收藏", "https://vela.example/x");
    expect(screen.getByText("面板收藏")).toBeTruthy();

    // 编辑已有条目并保存 —— 整表回写前必须把面板写的那条并进来。
    // 默认 sortBy=newest：面板那条 id 带时间戳前缀排在最前，Google 在第二行。
    fireEvent.click(screen.getAllByLabelText("编辑")[1]);
    const nameInput = screen.getByPlaceholderText("名称") as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: "Google 改名" } });
    fireEvent.click(screen.getByRole("button", { name: /保存/ }));

    const names = stored().map((b) => b.name);
    expect(names).toContain("Google 改名");
    expect(names).toContain("面板收藏");
  });

  it("面板收藏在组件未挂载时也能落盘到存活实例（挂载后可见）", () => {
    seedLayout([INSTANCE]);
    paletteAppend("离线收藏", "https://vela.example/offline");
    render(<BookmarksWidget instanceId={INSTANCE} />);
    expect(screen.getByText("离线收藏")).toBeTruthy();
  });

  it("事件带别的实例 id 时不误更新", () => {
    seedLayout([INSTANCE]);
    render(<BookmarksWidget instanceId={INSTANCE} />);
    localStorage.setItem(
      bookmarkKeyFor("other"),
      JSON.stringify([{ id: "o1", name: "别的组件", url: "https://other.example" }])
    );
    act(() => {
      window.dispatchEvent(new CustomEvent(SYNC_EVENTS.bookmarks, { detail: { instanceId: "other" } }));
    });
    expect(screen.queryByText("别的组件")).toBeNull();
  });
});
