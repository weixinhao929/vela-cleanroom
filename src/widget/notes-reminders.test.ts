/**/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { commitNotes, loadNotes, saveNotes } from "../lib/layout/notes-store";
import type { Note } from "../lib/layout/notes-store";
import {
  dueReminderNotes,
  fireNoteReminder,
  scanNoteReminders,
  noteSummary,
  noteInstanceIds,
  startNoteReminderScheduler,
  REMINDER_SCAN_MS
} from "../lib/layout/notes-reminders";

vi.mock("../lib/notifications", () => ({
  sourceNotify: vi.fn()
}));
import { sourceNotify } from "../lib/notifications";

const n = (id: string, over: Partial<Note> = {}): Note => ({
  id,
  text: `${id} 的内容`,
  updatedAt: "2026-09-01T00:00:00.000Z",
  ...over
});

/* P3：提醒扫描按「实例仍存活」过滤（跨屏布局扫描）——把实例登记进某屏某视图
   的布局主键。不登记的桶 = 已删除组件的数据桶（保留期内），不再参与提醒。 */
const seedLive = (...ids: string[]) => {
  localStorage.setItem(
    "focus-desk.screen.0.widgets.home.v1",
    JSON.stringify(ids.map((id) => ({ id, type: "notes", x: 0, y: 0, w: 200, h: 100, z: 1 })))
  );
};

beforeEach(() => {
  localStorage.clear();
  vi.mocked(sourceNotify).mockClear();
});
afterEach(() => {
  localStorage.clear();
});

describe("dueReminderNotes", () => {
  it("收集到点未发的便签；未来的、无提醒的、损坏时间串的都排除", () => {
    seedLive("w-a");
    saveNotes("w-a", [
      n("past", { remindAt: "2026-09-20T08:00:00.000Z" }),
      n("future", { remindAt: "2999-01-01T00:00:00.000Z" }),
      n("plain"),
      n("bad", { remindAt: "not-a-date" })
    ]);
    const due = dueReminderNotes(new Date("2026-09-24T12:00:00.000Z"));
    expect(due.map((d) => d.note.id)).toEqual(["past"]);
    expect(due[0].instanceId).toBe("w-a");
  });

  it("多实例混合；.trash 回收站键不参与", () => {
    seedLive("w-a", "w-b");
    saveNotes("w-a", [n("a1", { remindAt: "2026-09-01T00:00:00.000Z" })]);
    saveNotes("w-b", [n("b1", { remindAt: "2999-01-01T00:00:00.000Z" })]);
    localStorage.setItem(
      "focus-desk.notes.w-c.trash",
      JSON.stringify([n("t1", { remindAt: "2026-09-01T00:00:00.000Z" })])
    );
    const due = dueReminderNotes(new Date("2026-09-24T00:00:00.000Z"));
    expect(due.map((d) => `${d.instanceId}:${d.note.id}`)).toEqual(["w-a:a1"]);
    // w-c 只有回收站键（.trash 后缀），不枚举为实例。
    expect(noteInstanceIds().sort()).toEqual(["w-a", "w-b"]);
  });
});

describe("fireNoteReminder", () => {
  it("发出通知并清除 remindAt；其他字段与同实例便签保留，updatedAt 不动", () => {
    saveNotes("w-a", [n("r1", { remindAt: "2026-09-24T01:00:00.000Z", pinned: true }), n("r2")]);
    const ok = fireNoteReminder("w-a", "r1");
    expect(ok).toBe(true);
    expect(sourceNotify).toHaveBeenCalledWith("note", expect.any(String), "r1 的内容");
    const list: Note[] = JSON.parse(localStorage.getItem("focus-desk.notes.w-a")!);
    expect(list[0].remindAt).toBeUndefined();
    expect(list[0].pinned).toBe(true);
    expect(list[0].updatedAt).toBe("2026-09-01T00:00:00.000Z");
    expect(list[1].id).toBe("r2");
  });

  it("重复触发（已清除 / 不存在）幂等返回 false，不再发通知", () => {
    saveNotes("w-a", [n("r1", { remindAt: "2026-09-24T01:00:00.000Z" })]);
    expect(fireNoteReminder("w-a", "r1")).toBe(true);
    expect(fireNoteReminder("w-a", "r1")).toBe(false);
    expect(fireNoteReminder("w-a", "ghost")).toBe(false);
    expect(sourceNotify).toHaveBeenCalledTimes(1);
  });
});

describe("scanNoteReminders（错过补发）", () => {
  it("停机期间过期的提醒在首轮扫描即发出（= 启动补发）", () => {
    seedLive("w-a");
    saveNotes("w-a", [
      n("missed", { remindAt: "2026-09-23T09:00:00.000Z" }),
      n("soon", { remindAt: "2999-01-01T00:00:00.000Z" })
    ]);
    const fired = scanNoteReminders(new Date("2026-09-24T10:00:00.000Z"));
    expect(fired).toBe(1);
    expect(sourceNotify).toHaveBeenCalledTimes(1);
    // 再扫一轮：无新增（已清除）。
    expect(scanNoteReminders(new Date("2026-09-24T10:00:30.000Z"))).toBe(0);
  });
});

/**
 * R5：提醒清除不再覆盖同窗其它便签编辑。
 *
 * 旧实现自己在外面 `loadNotes` 再整表 `saveNotes` 写回：扫描「收集到点」与
 * 「真正发通知」之间若有同窗写入（或组件更晚落地的旧内存表），后写的整表会把
 * 先写的结果盖掉——「已清掉的 remindAt 又被写回 → 同一条提醒反复弹」。
 * 修复后清除是一次原子的读-改-写（notes-store 的 clearNoteReminder）。
 */
describe("R5 提醒清除不覆盖同窗其他便签编辑", () => {
  it("收集到点后同窗又写入一条 → 发提醒时两者都在，remindAt 只清这一次", () => {
    seedLive("r5-a");
    saveNotes("r5-a", [n("due", { remindAt: "2026-09-24T09:00:00.000Z" }), n("keep")]);

    const now = new Date("2026-09-24T10:00:00.000Z");
    const due = dueReminderNotes(now);
    expect(due.map((d) => d.note.id)).toEqual(["due"]);

    // 同一窗口在「收集到点」与「发通知」之间写入的编辑（组件走 commitNotes）。
    commitNotes(
      "r5-a",
      [{ id: "concurrent", text: "同窗刚写的一条", updatedAt: now.toISOString() }, ...loadNotes("r5-a")],
      { source: "local" }
    );

    expect(fireNoteReminder("r5-a", "due", now)).toBe(true);

    const stored = loadNotes("r5-a");
    expect(stored.map((x) => x.id)).toEqual(["concurrent", "due", "keep"]);
    expect(stored.find((x) => x.id === "due")?.remindAt).toBeUndefined();
    expect(stored[0].text).toBe("同窗刚写的一条");
    // 幂等：已清掉 → 再扫一轮不再弹同一条。
    expect(scanNoteReminders(new Date(now.getTime() + REMINDER_SCAN_MS))).toBe(0);
    expect(sourceNotify).toHaveBeenCalledTimes(1);
  });

  it("提醒清除不改 updatedAt（不把便签顶到最近修改排序最上面）", () => {
    seedLive("r5-b");
    saveNotes("r5-b", [n("due", { remindAt: "2026-09-24T09:00:00.000Z" })]);
    fireNoteReminder("r5-b", "due");
    expect(loadNotes("r5-b")[0].updatedAt).toBe("2026-09-01T00:00:00.000Z");
  });
});

describe("noteSummary", () => {
  it("取首个非空行；任务清单语法剥离；40 字符截断", () => {
    expect(noteSummary("第一行\n第二行")).toBe("第一行");
    expect(noteSummary("- [ ] 买咖啡\n- [x] 交报告")).toBe("买咖啡");
    expect(noteSummary("啊".repeat(50))).toBe(`${"啊".repeat(40)}…`);
    expect(noteSummary("\n\n")).toBe("");
  });
});

/**
 * P3-18：`.corrupt-<ts>` 是损坏原文的隔离副本，不是便签实例键。不排除会
 * 让每轮（30s）扫描都对同一份损坏原文 JSON.parse 一次。
 */
describe("P3-18 隔离副本不参与实例枚举", () => {
  it("`.corrupt-<ts>` 键不算实例，扫描不再重复解析损坏原文", () => {
    seedLive("w-real");
    saveNotes("w-real", [n("r1", { remindAt: "2026-09-01T00:00:00.000Z" })]);
    const copyKey = "focus-desk.notes.w-bad.corrupt-1700000000000";
    localStorage.setItem(copyKey, "{坏掉的原文");

    expect(noteInstanceIds()).toEqual(["w-real"]);

    const parse = vi.spyOn(JSON, "parse");
    const due = dueReminderNotes(new Date("2026-09-24T00:00:00.000Z"));
    expect(due.map((d) => `${d.instanceId}:${d.note.id}`)).toEqual(["w-real:r1"]);
    // 本轮扫描没有去解析隔离副本里的损坏原文。
    expect(parse.mock.calls.some(([raw]) => typeof raw === "string" && raw.includes("坏掉的原文"))).toBe(false);
    parse.mockRestore();

    // 副本原样保留（仍可人工取证）。
    expect(localStorage.getItem(copyKey)).toBe("{坏掉的原文");
  });
});

/**
 * P3：已删除的便签组件不再提醒——删除便签小组件后实例数据桶保留 30 天，
 * 此前期间 remindAt 到点仍弹通知，而组件已不在桌面上、用户没有任何关闭入口。
 * 修复后扫描前按「实例仍在某屏 / 某视图布局里」过滤（跨屏扫描，不只看当前屏）。
 */
describe("P3 已删便签组件不再提醒（存活过滤）", () => {
  it("无对应布局实例的 notes 键 + 过期 remindAt → 0 条", () => {
    // 数据桶还在（保留期内），但实例不在任何布局里（组件已删除/整表替换抹掉）。
    saveNotes("w-gone", [n("g1", { remindAt: "2026-09-23T09:00:00.000Z" })]);
    expect(noteInstanceIds()).toEqual(["w-gone"]); // 枚举仍能看到桶（口径不变）
    expect(scanNoteReminders(new Date("2026-09-24T10:00:00.000Z"))).toBe(0);
    expect(sourceNotify).not.toHaveBeenCalled();
  });

  it("存活实例（登记在另一块屏的布局里）→ 1 条", () => {
    saveNotes("w-live", [n("l1", { remindAt: "2026-09-23T09:00:00.000Z" })]);
    // 跨屏：不在 screen.0，而在 screen.1 的 work 视图布局里。
    localStorage.setItem(
      "focus-desk.screen.1.widgets.work.v1",
      JSON.stringify([{ id: "w-live", type: "notes", x: 0, y: 0, w: 200, h: 100, z: 1 }])
    );
    expect(scanNoteReminders(new Date("2026-09-24T10:00:00.000Z"))).toBe(1);
    expect(sourceNotify).toHaveBeenCalledTimes(1);
  });

  it("组件回收站里的实例（已删除、可恢复）同样不提醒；恢复进布局后提醒回来", () => {
    saveNotes("w-trashed", [n("t1", { remindAt: "2026-09-23T09:00:00.000Z" })]);
    localStorage.setItem(
      "focus-desk.screen.0.widgets.trash.v1",
      JSON.stringify([{ id: "w-trashed", type: "notes", x: 0, y: 0, w: 200, h: 100, z: 1, view: "home" }])
    );
    expect(scanNoteReminders(new Date("2026-09-24T10:00:00.000Z"))).toBe(0);
    // 恢复组件（重新进布局）→ 下一轮扫描补发。
    seedLive("w-trashed");
    expect(scanNoteReminders(new Date("2026-09-24T10:00:30.000Z"))).toBe(1);
  });
});

/**
 * F4-12：便签调度**有意**不带 `document.hidden` 门（另两个调度器有）。
 *
 * 便签提醒是 OS 通知，主窗最小化/隐藏恰恰最需要它；复核意见也指出「给 notes
 * 补 hidden 门」方向是反的。锁定的两条语义：
 *  1) 文档隐藏期间照常扫描（最小化不停发）；
 *  2) 回到可见立即补扫一轮（隐藏期背景定时器被节流时不至于迟到一轮以上）。
 */
describe("F4-12 调度器可见性语义", () => {
  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
  });

  const hide = (v: boolean) => Object.defineProperty(document, "hidden", { configurable: true, get: () => v });

  it("文档隐藏期间照常扫描（不加 hidden 门，最小化不停发）", () => {
    vi.useFakeTimers();
    hide(true);
    seedLive("w-hide");
    const stop = startNoteReminderScheduler();
    // 首轮无到点便签；随后在隐藏期新增一条已到点的提醒。
    saveNotes("w-hide", [n("h1", { remindAt: "2026-09-24T09:00:00.000Z" })]);
    vi.advanceTimersByTime(REMINDER_SCAN_MS);
    expect(sourceNotify).toHaveBeenCalledTimes(1);
    stop();
  });

  it("回到可见时立即补扫一轮", () => {
    vi.useFakeTimers();
    hide(true);
    seedLive("w-hide");
    const stop = startNoteReminderScheduler();
    saveNotes("w-hide", [n("h2", { remindAt: "2026-09-24T09:00:00.000Z" })]);
    hide(false);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(sourceNotify).toHaveBeenCalledTimes(1);
    stop();
  });
});
