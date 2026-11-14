/**
 * 便签组件级回归（FW1-01 / FW1-10 / P1-04）。
 *
 * FW1-01：`restoreFromTrash` 内部已经 `saveNotes([restored, ...])` 并 notify，
 * 调用方（撤销删除 / 回收站恢复）随后又 `setNotes(list => [restored, ...list])`，
 * 两次 updater 叠加 → 内存出现两张同 id 便签，保存 effect 再整表写回持久层。
 * 修复后调用方只回读存储，恢复后列表与落盘都只有 1 条。
 *
 * FW1-10：删除有 220ms 退场期，期间行仍可点击；连点会提交两个定时器各调一次
 * `deleteToTrash`（纯 append）→ 回收站出现同 id 幽灵条目。修复后只入站一条。
 *
 * P1-04：设置页是独立 WebView，恢复便签只落共享 LS + 广播 sync:notes；桌面
 * 组件必须把事件载荷吸收进内存，否则其下一次编辑用旧内存整表覆写共享 LS，
 * 恢复的便签被再次抹掉（回收站记录已删，不可逆）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("@tauri-apps/api/core", async () => (await import("../../test/tauri-mock")).noopCoreMock());
/* 事件 mock 可断言：listen 注册的 handler 收进登记表（用例据此把「设置页发出的
   sync:notes」投递给桌面组件），emit 是 spy（断言外部写路径的广播次数）。 */
const { emitMock, syncHandlers } = vi.hoisted(() => ({
  emitMock: vi.fn<(event: string, payload: unknown) => Promise<void>>(async () => {}),
  syncHandlers: new Map<string, ((e: { payload: unknown }) => void)[]>()
}));
vi.mock("@tauri-apps/api/event", () => ({
  emit: emitMock,
  listen: async (event: string, cb: (e: { payload: unknown }) => void) => {
    const list = syncHandlers.get(event) ?? [];
    list.push(cb);
    syncHandlers.set(event, list);
    return () => {
      const cur = syncHandlers.get(event);
      const i = cur?.indexOf(cb) ?? -1;
      if (cur && i >= 0) cur.splice(i, 1);
    };
  }
}));

import { NotesWidget } from "./NotesWidget";
import {
  applyRemoteNotes,
  loadNotes,
  loadNotesDraft,
  loadTrash,
  restoreFromTrash,
  saveNotes,
  saveTrash
} from "../../lib/layout/notes-store";
import { fireNoteReminder } from "../../lib/layout/notes-reminders";
import { appendQuickNote } from "../../lib/palette-payload";

const ID = "notes-ut";
const ISO = "2026-10-01T09:00:00.000Z";
const noteSheets = (root: HTMLElement) => root.querySelectorAll(".widget-note");

const setTauri = (on: boolean) => {
  if (on) (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  else delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
};

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  syncHandlers.clear();
  // 浏览器模式（无 Tauri）：persistMirrored 的镜像走 no-op，localStorage 仍是真值。
  setTauri(false);
});

describe("FW1-01：恢复便签不产生同 id 双条", () => {
  it("删除后点「撤销」→ 列表回到 1 条，落盘也只有 1 条", async () => {
    saveNotes(ID, [{ id: "n1", text: "买牛奶", updatedAt: "2026-10-01T09:00:00.000Z" }]);
    const user = userEvent.setup();
    const { container } = render(<NotesWidget instanceId={ID} />);
    expect(noteSheets(container)).toHaveLength(1);

    await user.click(screen.getByRole("button", { name: "删除" }));
    // 220ms 退场后才真正入站并出现撤销条（bug 的触发时机）。
    const undo = await screen.findByRole("button", { name: "撤销" }, { timeout: 3000 });
    expect(loadTrash(ID)).toHaveLength(1);
    expect(noteSheets(container)).toHaveLength(0);

    await user.click(undo);

    await waitFor(() => expect(noteSheets(container)).toHaveLength(1));
    // 关键断言：内存里没有第二张同 id 便签（旧实现会叠成 2 张）。
    expect(loadNotes(ID)).toHaveLength(1);
    expect(loadNotes(ID)[0].id).toBe("n1");
    expect(container.querySelectorAll('.widget-note[data-note-id="n1"]')).toHaveLength(1);
    expect(screen.getAllByText("买牛奶")).toHaveLength(1);
  });

  it("回收站面板「恢复」→ 列表回到 1 条，落盘也只有 1 条", async () => {
    saveNotes(ID, [{ id: "n2", text: "写周报", updatedAt: "2026-10-01T09:00:00.000Z" }]);
    const user = userEvent.setup();
    const { container } = render(<NotesWidget instanceId={ID} />);

    await user.click(screen.getByRole("button", { name: "删除" }));
    await screen.findByRole("button", { name: "撤销" }, { timeout: 3000 });

    // 打开组件内回收站面板并恢复。
    await user.click(screen.getByRole("button", { name: "回收站" }));
    const panel = container.querySelector<HTMLElement>(".widget-notes-trash");
    expect(panel).not.toBeNull();
    await user.click(within(panel!).getByRole("button", { name: "恢复" }));

    await waitFor(() => expect(noteSheets(container)).toHaveLength(1));
    expect(loadNotes(ID)).toHaveLength(1);
    expect(loadTrash(ID)).toHaveLength(0);
    expect(screen.getAllByText("写周报")).toHaveLength(1);
  });
});

describe("FW1-10：连点删除只写一条回收站记录", () => {
  it("退场期内连点两次删除 → 回收站只有 1 条同 id 记录", async () => {
    saveNotes(ID, [{ id: "n3", text: "连点测试", updatedAt: "2026-10-01T09:00:00.000Z" }]);
    const { container } = render(<NotesWidget instanceId={ID} />);
    const del = screen.getByRole("button", { name: "删除" });

    // 同一事件循环内连点：两个 220ms 定时器若都提交，就会写两条 trash。
    fireEvent.click(del);
    fireEvent.click(del);

    await screen.findByRole("button", { name: "撤销" }, { timeout: 3000 });
    await waitFor(() => expect(noteSheets(container)).toHaveLength(0));
    const trash = loadTrash(ID);
    expect(trash).toHaveLength(1);
    expect(trash[0].id).toBe("n3");
  });

  it("撤销恢复后同一张便签仍可再次删除（守卫不残留）", async () => {
    saveNotes(ID, [{ id: "n4", text: "再来一次", updatedAt: "2026-10-01T09:00:00.000Z" }]);
    const user = userEvent.setup();
    const { container } = render(<NotesWidget instanceId={ID} />);

    await user.click(screen.getByRole("button", { name: "删除" }));
    await user.click(await screen.findByRole("button", { name: "撤销" }, { timeout: 3000 }));
    await waitFor(() => expect(noteSheets(container)).toHaveLength(1));

    await user.click(screen.getByRole("button", { name: "删除" }));
    await screen.findByRole("button", { name: "撤销" }, { timeout: 3000 });
    await waitFor(() => expect(noteSheets(container)).toHaveLength(0));
    expect(loadTrash(ID)).toHaveLength(1);
  });
});

describe("P1-04：设置页恢复后，桌面组件编辑不再覆写恢复的便签", () => {
  it("恢复落盘 → 组件吸收恢复的便签；随后本窗新增不再把它写没", async () => {
    setTauri(true);
    try {
      const user = userEvent.setup();
      // 设置页视角：一条便签躺在回收站里，桌面组件内存为空（旧数组）。
      saveTrash(ID, [{ id: "r1", text: "设置页恢复的便签", updatedAt: ISO, deletedAt: ISO }]);
      const { container } = render(<NotesWidget instanceId={ID} />);

      // 设置页（另一 WebView）点「恢复」：写库 + `state:layout` 事件 →
      // 各窗缓存被 `applyRemoteNotes` 更新并 notify。本用例在同进程直接调
      // 恢复入口，等价于缓存/通知链已经落地（widget 的 subscribeNotes 生效）。
      act(() => {
        restoreFromTrash(ID, "r1");
      });
      expect(await screen.findByText("设置页恢复的便签")).toBeInTheDocument();
      expect(noteSheets(container)).toHaveLength(1);

      // 关键：桌面组件随后照常记一条 → 整表写回。
      await user.type(screen.getByPlaceholderText(/记点什么/), "桌面新增的便签{Enter}");
      await waitFor(() => expect(noteSheets(container)).toHaveLength(2));

      const stored = loadNotes(ID);
      expect(stored.map((n) => n.text).sort()).toEqual(["桌面新增的便签", "设置页恢复的便签"].sort());
      // 恢复的便签仍在存储里（旧实现会被整表覆写抹掉）。
      expect(stored.some((n) => n.id === "r1")).toBe(true);
      expect(loadTrash(ID)).toHaveLength(0);
    } finally {
      setTauri(false);
    }
  });
});

/* ------------------------------------------------------------------ */
/* P2：命令面板「存为便签」跨窗不丢（appendQuickNote 落盘 + 广播，目标窗
   吸收 sync:notes 后内存不再陈旧，后续编辑整表写回不会抹掉新便签）      */
/* ------------------------------------------------------------------ */

describe("P2：appendQuickNote 后桌面组件吸收写入，编辑不覆写新便签", () => {
  it("面板存为便签 → 缓存/通知落地 → 本窗再记一条，三条都在存储里", async () => {
    setTauri(true);
    try {
      const user = userEvent.setup();
      saveNotes(ID, [{ id: "n1", text: "已有便签", updatedAt: ISO }]);
      // 布局登记本实例：appendQuickNote 的 pickQuickNoteTarget 按存活布局选落点。
      localStorage.setItem(
        "focus-desk.screen.0.widgets.home.v1",
        JSON.stringify([{ id: ID, type: "notes", x: 0, y: 0, w: 200, h: 100, z: 1 }])
      );
      const { container } = render(<NotesWidget instanceId={ID} />);

      // 命令面板（另一 WebView）执行「存为便签」：写缓存 + 推后端。
      act(() => {
        appendQuickNote("面板存入的便签");
      });
      expect(await screen.findByText("面板存入的便签")).toBeInTheDocument();

      // 关键：目标窗随后任意编辑（旧实现此时内存仍是旧表，整表写回会抹掉新便签）。
      await user.type(screen.getByPlaceholderText(/记点什么/), "桌面又记一条{Enter}");
      await waitFor(() => expect(noteSheets(container)).toHaveLength(3));

      const stored = loadNotes(ID).map((n) => n.text);
      expect(stored).toContain("面板存入的便签");
      expect(stored).toContain("已有便签");
      expect(stored).toContain("桌面又记一条");
    } finally {
      setTauri(false);
    }
  });
});

/* ------------------------------------------------------------------ */
/* P3：撤销定时器不清旧——3s 撤销窗口内连删两条便签时，第一条的定时器
   会把第二条的撤销条提前清掉（第二次删除变成不可逆）                   */
/* ------------------------------------------------------------------ */

describe("P3：连删两条便签，第二条撤销条不被旧定时器提前清掉", () => {
  it("间隔 2.5s 连删两条 → 第二条撤销条满 3s 才消失", () => {
    vi.useFakeTimers();
    try {
      saveNotes(ID, [
        { id: "u1", text: "第一条", updatedAt: ISO },
        { id: "u2", text: "第二条", updatedAt: ISO }
      ]);
      const { container } = render(<NotesWidget instanceId={ID} />);
      const delBtn = (nid: string) =>
        container.querySelector<HTMLElement>(`[data-note-id="${nid}"] button[aria-label="删除"]`)!;

      fireEvent.click(delBtn("u1"));
      act(() => {
        vi.advanceTimersByTime(220); // 退场期结束：入站 + 撤销条出现（旧定时器 → t=3220）
      });
      expect(screen.queryByRole("button", { name: "撤销" })).not.toBeNull();

      act(() => {
        vi.advanceTimersByTime(2500); // t=2720：仍在第一条的 3s 撤销窗口内
      });
      fireEvent.click(delBtn("u2"));
      act(() => {
        vi.advanceTimersByTime(220); // t=2940：第二条入站，新定时器 → t=5940
      });

      // 旧实现：第一条的 t=3220 定时器到点即清掉第二条的撤销条（仅出现 280ms）。
      act(() => {
        vi.advanceTimersByTime(2999); // t=5939
      });
      expect(screen.queryByRole("button", { name: "撤销" })).not.toBeNull();
      act(() => {
        vi.advanceTimersByTime(1); // t=5940 = 第二条入站 + 3s
      });
      expect(screen.queryByRole("button", { name: "撤销" })).toBeNull();
      // 两条都已入站（撤销窗口过期，不可逆的只有窗口本身，不是数据）。
      expect(
        loadTrash(ID)
          .map((t) => t.id)
          .sort()
      ).toEqual(["u1", "u2"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

/* ------------------------------------------------------------------ */
/* P2-26：输入草稿按实例 id 落盘（切视图 / 卸载 / 重启不丢正文）         */
/* ------------------------------------------------------------------ */

/** dispatch 原生 keydown（fireEvent 不支持 isComposing 初始化，手动 define）。 */
const keyDown = (el: Element, key: string, isComposing = false) => {
  const ev = new KeyboardEvent("keydown", { key, bubbles: true });
  Object.defineProperty(ev, "isComposing", { value: isComposing });
  el.dispatchEvent(ev);
};

describe("P2-26：新建框与内联编辑草稿按实例落盘", () => {
  const boxOf = () => screen.getByPlaceholderText(/记点什么/) as HTMLTextAreaElement;

  it("新建框写一半即卸载 → 草稿落盘，重挂载恢复；提交后草稿清空", async () => {
    const user = userEvent.setup();
    const first = render(<NotesWidget instanceId={ID} />);
    fireEvent.change(boxOf(), { target: { value: "写到一半的正文" } });
    first.unmount();

    // 卸载兜底已提交：按实例 id 落盘（不是组件态）。
    expect(loadNotesDraft(ID).text).toBe("写到一半的正文");

    const second = render(<NotesWidget instanceId={ID} />);
    expect(boxOf()).toHaveValue("写到一半的正文");

    await user.type(boxOf(), "{Enter}");
    await waitFor(() => expect(loadNotes(ID).map((n) => n.text)).toEqual(["写到一半的正文"]));
    // 已落成便签：输入框与落盘草稿都清空。
    expect(boxOf()).toHaveValue("");
    expect(loadNotesDraft(ID).text).toBeUndefined();

    second.unmount();
    render(<NotesWidget instanceId={ID} />);
    expect(boxOf()).toHaveValue("");
  });

  it("IME 组合期的 Enter 不提交，草稿留在输入框里", () => {
    render(<NotesWidget instanceId={ID} />);
    const box = boxOf();
    fireEvent.change(box, { target: { value: "pinyin zhong" } });
    keyDown(box, "Enter", true);
    expect(loadNotes(ID)).toHaveLength(0);
    expect(box).toHaveValue("pinyin zhong");
  });

  it("内联编辑改一半即卸载 → 重挂载回到编辑态并恢复草稿；保存后清空", async () => {
    saveNotes(ID, [{ id: "e1", text: "原正文", updatedAt: ISO }]);
    const user = userEvent.setup();
    const first = render(<NotesWidget instanceId={ID} />);
    await user.click(screen.getByRole("button", { name: "编辑" }));
    const ta = first.container.querySelector<HTMLTextAreaElement>(".widget-note-edit textarea");
    expect(ta).not.toBeNull();
    fireEvent.change(ta!, { target: { value: "改到一半的正文" } });
    first.unmount();

    expect(loadNotesDraft(ID)).toMatchObject({ editId: "e1", editText: "改到一半的正文" });

    const second = render(<NotesWidget instanceId={ID} />);
    const editor = second.container.querySelector<HTMLElement>(".widget-note-edit");
    expect(editor).not.toBeNull();
    expect(editor!.querySelector("textarea")).toHaveValue("改到一半的正文");

    await user.click(within(editor!).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(loadNotes(ID)[0].text).toBe("改到一半的正文"));
    expect(second.container.querySelector(".widget-note-edit")).toBeNull();
    // 编辑已提交：编辑目标与正文草稿一起清掉（不会再回到编辑态）。
    expect(loadNotesDraft(ID)).toEqual({});
    second.unmount();
    const third = render(<NotesWidget instanceId={ID} />);
    expect(third.container.querySelector(".widget-note-edit")).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* F3-10：内联编辑把正文清空后保存 = 真的清空（不静默回退成原文）        */
/* ------------------------------------------------------------------ */

describe("F3-10：清空正文保存不回退", () => {
  it("正文删光后保存 → 便签正文变空并落盘", async () => {
    saveNotes(ID, [{ id: "c1", text: "原来的正文", updatedAt: ISO }]);
    const user = userEvent.setup();
    const { container } = render(<NotesWidget instanceId={ID} />);

    await user.click(screen.getByRole("button", { name: "编辑" }));
    const ta = container.querySelector<HTMLTextAreaElement>(".widget-note-edit textarea")!;
    fireEvent.change(ta, { target: { value: "" } });
    await user.click(container.querySelector<HTMLElement>(".widget-note-edit")!.querySelector("button")!);

    await waitFor(() => expect(loadNotes(ID)[0].text).toBe(""));
    expect(loadNotes(ID)).toHaveLength(1);
    expect(screen.queryByText("原来的正文")).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* F3-09：组件内回收站不再硬截 12 条（「显示更多」逐批展开）             */
/* ------------------------------------------------------------------ */

describe("F3-09：回收站面板可翻出第 13 条以后", () => {
  const seedTrash = (n: number) => {
    saveTrash(
      ID,
      Array.from({ length: n }, (_, i) => ({
        id: `t${i}`,
        text: `废弃便签 ${i}`,
        updatedAt: ISO,
        deletedAt: ISO
      }))
    );
  };

  it("14 条时先显示 12 条 + 「显示更多」，点开后全部可见", async () => {
    seedTrash(14);
    const user = userEvent.setup();
    const { container } = render(<NotesWidget instanceId={ID} />);

    await user.click(screen.getByRole("button", { name: "回收站" }));
    const panel = container.querySelector<HTMLElement>(".widget-notes-trash")!;
    // 条目行（「显示更多」按钮也借用 row 的样式，按正文列数计条目）。
    const rows = () => panel.querySelectorAll(".widget-notes-trash-text").length;
    expect(rows()).toBe(12);

    const more = within(panel).getByRole("button", { name: /显示更多/ });
    await user.click(more);

    await waitFor(() => expect(rows()).toBe(14));
    // 第 13 条起现在可恢复/可彻底删除（行内两个按钮都在）。
    expect(within(panel).getAllByRole("button", { name: "恢复" })).toHaveLength(14);
    expect(within(panel).queryByRole("button", { name: /显示更多/ })).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* R5：便签表唯一写入口——组件三条写入路径的行为锁定                     */
/*                                                                     */
/* 旧实现：组件靠「notes 变化 → effect 全表 saveNotes」落盘，接收侧靠    */
/* JSON.stringify 比对兜底。收敛后：本地编辑在事件处理器里同步 commit、   */
/* 远端采纳走 commitNotes(source="remote")（不回播）、提醒清除走 store    */
/* 动作（读-改-写都在 commitNotes 内）。                                 */
/* ------------------------------------------------------------------ */

describe("R5 便签表唯一写入口", () => {
  it("挂载不做整表落盘（旧保存 effect 会写一条空表）", () => {
    render(<NotesWidget instanceId={ID} />);
    expect(localStorage.getItem(`focus-desk.notes.${ID}`)).toBeNull();
  });

  it("本地编辑同步落盘（缓存即内存真值）", async () => {
    setTauri(true);
    try {
      const user = userEvent.setup();
      const { container } = render(<NotesWidget instanceId={ID} />);
      await user.type(screen.getByPlaceholderText(/记点什么/), "本地新增{Enter}");
      await waitFor(() => expect(noteSheets(container)).toHaveLength(1));

      // 落盘在事件处理器内完成，不依赖「notes → effect → saveNotes」。
      expect(loadNotes(ID).map((n) => n.text)).toEqual(["本地新增"]);
    } finally {
      setTauri(false);
    }
  });

  it("远端投影（applyRemoteNotes）只写缓存并通知，不回推", async () => {
    setTauri(true);
    try {
      saveNotes(ID, [{ id: "local", text: "本窗旧便签", updatedAt: ISO }]);
      const { container } = render(<NotesWidget instanceId={ID} />);
      emitMock.mockClear();

      act(() => {
        applyRemoteNotes(ID, [{ id: "remote", text: "远端便签", updatedAt: ISO }]);
      });

      // 缓存已更新（提醒扫描 / 其它订阅方立刻看到同一份表）。
      expect(loadNotes(ID).map((n) => n.id)).toEqual(["remote"]);
      expect(noteSheets(container)).toHaveLength(1);
      // 投影路径不回推（emit 与 invoke 都不应被调用）。
      expect(emitMock).not.toHaveBeenCalled();
    } finally {
      setTauri(false);
    }
  });

  it("提醒到点清除 remindAt 后，本窗再编辑不会把它写回、也不丢其它便签", async () => {
    const user = userEvent.setup();
    saveNotes(ID, [
      { id: "bell", text: "带提醒的便签", updatedAt: ISO, remindAt: "2026-10-01T08:00:00.000Z" },
      { id: "plain", text: "普通便签", updatedAt: ISO }
    ]);
    const { container } = render(<NotesWidget instanceId={ID} />);
    expect(screen.getByRole("button", { name: "取消提醒" })).toBeInTheDocument();

    // 提醒扫描器到点清除：走 notes-store 的 clearNoteReminder（原子读-改-写）。
    act(() => {
      fireNoteReminder(ID, "bell");
    });
    await waitFor(() => expect(screen.queryByRole("button", { name: "取消提醒" })).toBeNull());
    expect(loadNotes(ID).find((n) => n.id === "bell")?.remindAt).toBeUndefined();

    // 随后本窗再编辑：旧实现会用带 remindAt 的旧内存表整表写回（提醒复活）。
    await user.type(screen.getByPlaceholderText(/记点什么/), "提醒之后新增{Enter}");
    await waitFor(() => expect(noteSheets(container)).toHaveLength(3));

    const stored = loadNotes(ID);
    expect(stored.find((n) => n.id === "bell")?.remindAt).toBeUndefined();
    expect(stored.map((n) => n.text).sort()).toEqual(["带提醒的便签", "普通便签", "提醒之后新增"].sort());
  });
});
