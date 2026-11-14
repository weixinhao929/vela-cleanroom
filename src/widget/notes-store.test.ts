import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  NOTES_CAP,
  QUICK_NOTE_FALLBACK_ID,
  absorbQuickNoteOrphan,
  clearNoteReminder,
  commitNotes,
  deleteToTrash,
  emptyTrash,
  exportNotesMarkdown,
  listAllNotesTrash,
  listNoteInstances,
  loadNotes,
  loadTrash,
  parseNotesImport,
  patchNote,
  pickQuickNoteTarget,
  purgeTrash,
  resetNotesPushTimersForTests,
  restoreFromTrash,
  saveNotes,
  saveTrash,
  subscribeNotes
} from "../lib/layout/notes-store";
import { parseNetscapeBookmarks } from "./widgets/BookmarksWidget";

/* P1-04 / M6：权威写入断言。notes-store 的推送走 `lib/tauri` 的 invoke
   （底层 `@tauri-apps/api/core`）；`__TAURI_INTERNALS__` 由用例按需置位。 */
const { invokeMock, tauriState } = vi.hoisted(() => ({
  invokeMock: vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>(async () => null),
  tauriState: { active: false }
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async () => () => {}
}));
vi.mock("../lib/tauri", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../lib/tauri")>();
  return {
    ...mod,
    isTauri: () => tauriState.active,
    invoke: (cmd: string, args?: Record<string, unknown>) => invokeMock(cmd, args)
  };
});

/** 只看便签命令（persistMirrored 的镜像写入同走 invoke）。 */
const notesCalls = (cmd = "layout_set_notes") => invokeMock.mock.calls.filter(([name]) => name === cmd);

afterEach(() => resetNotesPushTimersForTests());

describe("notes export/import roundtrip (W-065)", () => {
  it("导出 → 导入还原 id/正文/颜色/置顶", () => {
    const notes = [
      { id: "a1", text: "第一条\n- [ ] 待办", updatedAt: "2026-08-17T10:00:00.000Z", pinned: true, color: "amber" },
      { id: "b2", text: "第二条", updatedAt: "2026-08-16T09:00:00.000Z" }
    ];
    const parsed = parseNotesImport(exportNotesMarkdown(notes));
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({ id: "a1", pinned: true, color: "amber" });
    expect(parsed[0].text).toBe("第一条\n- [ ] 待办");
    expect(parsed[1]).toMatchObject({ id: "b2", pinned: false });
  });

  it("无标记的纯文本整体作为一条新便签", () => {
    const parsed = parseNotesImport("就是一段随手粘贴的文本");
    expect(parsed).toHaveLength(1);
    expect(parsed[0].text).toBe("就是一段随手粘贴的文本");
    expect(parsed[0].id).toBeTruthy();
  });

  it("空文本导入返回空数组", () => {
    expect(parseNotesImport("   ")).toHaveLength(0);
  });
});

describe("quick-note 落点与兜底桶吸收（黑洞修复）", () => {
  beforeEach(() => localStorage.clear());

  const mk = (id: string) => ({ id, text: `t-${id}`, updatedAt: "2026-09-24T10:00:00.000Z" });
  /** 种一条布局键：真实运行里「实例存活」只由布局（`…widgets.<view>.v1`）证明。 */
  const seedLayout = (view: string, insts: Array<{ id: string; type?: string }>) =>
    localStorage.setItem(
      `focus-desk.screen.0.widgets.${view}.v1`,
      JSON.stringify(insts.map((x) => ({ type: "notes", ...x })))
    );
  /** 组件回收站凭证（删除后的实例在这里，布局里已无）。 */
  const seedWidgetTrash = (ids: string[]) =>
    localStorage.setItem(
      "focus-desk.screen.0.widgets.trash.v1",
      JSON.stringify(
        ids.map((id) => ({
          id,
          type: "notes",
          x: 0,
          y: 0,
          w: 200,
          h: 160,
          z: 1,
          view: "v1",
          deletedAt: "2026-09-24T10:00:00.000Z"
        }))
      )
    );

  it("没有任何便签实例时速记落到固定兜底桶", () => {
    expect(pickQuickNoteTarget()).toBe(QUICK_NOTE_FALLBACK_ID);
  });

  it("有实例时取便签数最多的实例作为落点", () => {
    seedLayout("v1", [{ id: "a" }, { id: "b" }]);
    saveNotes("a", [mk("1")]);
    saveNotes("b", [mk("2"), mk("3")]);
    expect(pickQuickNoteTarget()).toBe("b");
  });

  it("存活但还没写过便签的实例也能当落点（新组件第一次速记）", () => {
    seedLayout("v1", [{ id: "fresh" }]);
    expect(pickQuickNoteTarget()).toBe("fresh");
  });

  /* P1-09：删除便签组件后数据桶仍在（回收站保留期），只按条数选会把速记写进
     桌面上看不见的死桶。 */
  it("已删除组件的便签桶（条数更多）不再作为落点", () => {
    seedLayout("v1", [{ id: "alive" }]);
    saveNotes("alive", [mk("a1")]);
    saveNotes("dead", [mk("d1"), mk("d2"), mk("d3"), mk("d4"), mk("d5")]);
    seedWidgetTrash(["dead"]);
    expect(pickQuickNoteTarget()).toBe("alive");
  });

  it("没有存活便签实例时回退兜底桶（即使死桶里条数很多）", () => {
    saveNotes("dead", [mk("d1"), mk("d2"), mk("d3")]);
    seedWidgetTrash(["dead"]);
    expect(pickQuickNoteTarget()).toBe(QUICK_NOTE_FALLBACK_ID);
  });

  it("布局里的占位元数据键（views/trash 等保留视图名）不算存活实例", () => {
    localStorage.setItem(
      "focus-desk.screen.0.widgets.views.v1",
      JSON.stringify([{ id: "dead", type: "notes", name: "视图定义" }])
    );
    seedWidgetTrash(["dead"]);
    saveNotes("dead", [mk("d1")]);
    // views 键是视图表不是布局：id 同名也不能把死桶当活的。
    expect(pickQuickNoteTarget()).toBe(QUICK_NOTE_FALLBACK_ID);
  });

  it("absorbQuickNoteOrphan 把孤儿便签搬进实例并删除兜底桶", () => {
    saveNotes(QUICK_NOTE_FALLBACK_ID, [mk("q1"), mk("q2")]);
    saveNotes("real", [mk("r1")]);
    expect(absorbQuickNoteOrphan("real")).toBe(2);
    expect(loadNotes("real").map((n) => n.id)).toEqual(["q1", "q2", "r1"]);
    expect(loadNotes(QUICK_NOTE_FALLBACK_ID)).toHaveLength(0);
  });

  it("已删除组件的便签桶被存活实例吸收（内容回到桌面可见处）", () => {
    seedLayout("v1", [{ id: "alive" }]);
    seedWidgetTrash(["dead"]);
    saveNotes("alive", [mk("a1")]);
    saveNotes("dead", [mk("d1"), mk("d2")]);

    expect(absorbQuickNoteOrphan("alive")).toBe(2);
    expect(loadNotes("alive").map((n) => n.id)).toEqual(["d1", "d2", "a1"]);
    // 死桶清空，不会在下次挂载时重复吸收。
    expect(localStorage.getItem("focus-desk.notes.dead")).toBeNull();
  });

  it("仍在布局里的实例桶不吸收（不串数据）", () => {
    seedLayout("v1", [{ id: "alive" }, { id: "other" }]);
    saveNotes("alive", [mk("a1")]);
    saveNotes("other", [mk("o1")]);
    expect(absorbQuickNoteOrphan("alive")).toBe(0);
    expect(loadNotes("other").map((n) => n.id)).toEqual(["o1"]);
  });

  it("既不在布局也不在回收站的桶不吸收（可能是布局尚未落盘的新实例）", () => {
    saveNotes("alive", [mk("a1")]);
    saveNotes("pending", [mk("p1")]);
    expect(absorbQuickNoteOrphan("alive")).toBe(0);
    expect(loadNotes("pending").map((n) => n.id)).toEqual(["p1"]);
  });

  it("无孤儿时吸收为 no-op；兜底 id 自身不吸收", () => {
    saveNotes("real", [mk("r1")]);
    expect(absorbQuickNoteOrphan("real")).toBe(0);
    expect(loadNotes("real").map((n) => n.id)).toEqual(["r1"]);
    saveNotes(QUICK_NOTE_FALLBACK_ID, [mk("q1")]);
    expect(absorbQuickNoteOrphan(QUICK_NOTE_FALLBACK_ID)).toBe(0);
    expect(loadNotes(QUICK_NOTE_FALLBACK_ID)).toHaveLength(1);
  });
});

describe("netscape bookmark import (W-072 shape)", () => {
  it("解析嵌套文件夹结构", () => {
    const html = `
      <!DOCTYPE NETSCAPE-Bookmark-file-1>
      <DL><p>
        <DT><A HREF="https://github.com">GitHub</A>
        <DT><H3>工作</H3>
        <DL><p>
          <DT><A HREF="https://example.com/work">工作站</A>
        </DL><p>
      </DL><p>`;
    const out = parseNetscapeBookmarks(html);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ name: "GitHub", url: "https://github.com", group: undefined });
    expect(out[1]).toMatchObject({ name: "工作站", url: "https://example.com/work", group: "工作" });
  });
});

/* ------------------------------------------------------------------ */
/* FW1-01：回收站恢复不得产生同 id 双条                                 */
/* ------------------------------------------------------------------ */

const iso = "2026-10-01T09:00:00.000Z";
const note = (id: string, text = `t-${id}`) => ({ id, text, updatedAt: iso });
const notesKey = (id: string) => `focus-desk.notes.${id}`;
const trashKey = (id: string) => `focus-desk.notes.${id}.trash`;

describe("FW1-01 恢复便签不重复", () => {
  beforeEach(() => localStorage.clear());

  it("restoreFromTrash 后列表只有 1 条，落盘也只有 1 条", () => {
    saveNotes("n1", [note("a")]);
    deleteToTrash("n1", note("a"));
    saveNotes("n1", []); // 删除后列表已空（= 组件内存态回写）
    expect(loadTrash("n1")).toHaveLength(1);

    const restored = restoreFromTrash("n1", "a");
    expect(restored?.id).toBe("a");
    expect(loadNotes("n1").map((n) => n.id)).toEqual(["a"]);
    expect(JSON.parse(localStorage.getItem(notesKey("n1")) ?? "[]")).toHaveLength(1);
    expect(loadTrash("n1")).toHaveLength(0);
  });

  it("重复恢复是幂等的：第二次找不到回收站记录，不再叠一条", () => {
    saveNotes("n2", [note("a")]);
    deleteToTrash("n2", note("a"));
    saveNotes("n2", []);
    restoreFromTrash("n2", "a");
    expect(restoreFromTrash("n2", "a")).toBeNull();
    expect(loadNotes("n2")).toHaveLength(1);
  });

  it("列表里已存在同 id（历史坏数据）时，恢复先剔除旧条而非叠第二条", () => {
    saveTrash("n3", [{ id: "a", text: "t-a", updatedAt: iso, deletedAt: iso }]);
    localStorage.setItem(notesKey("n3"), JSON.stringify([note("a"), note("b")]));
    restoreFromTrash("n3", "a");
    const ids = loadNotes("n3").map((n) => n.id);
    expect(ids.filter((id) => id === "a")).toHaveLength(1);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(["a", "b"]);
  });
});

/* ------------------------------------------------------------------ */
/* FW1-05：损坏 JSON 必须先隔离另存，不能被空写覆盖                     */
/* ------------------------------------------------------------------ */

describe("FW1-05 损坏存储隔离（<key>.corrupt-<ts>）", () => {
  beforeEach(() => localStorage.clear());

  it("便签 JSON 损坏：原文另存 .corrupt-<ts>，原键移除，读取返回空数组", () => {
    localStorage.setItem(notesKey("bad"), "{not json");
    expect(loadNotes("bad")).toEqual([]);
    const corruptKeys = Object.keys(localStorage).filter((k) => k.startsWith(`${notesKey("bad")}.corrupt-`));
    expect(corruptKeys).toHaveLength(1);
    expect(localStorage.getItem(corruptKeys[0])).toBe("{not json");
    expect(localStorage.getItem(notesKey("bad"))).toBeNull();
  });

  it("便签结构损坏（合法 JSON 但非数组）同样隔离", () => {
    localStorage.setItem(notesKey("bad2"), JSON.stringify({ unexpected: true }));
    expect(loadNotes("bad2")).toEqual([]);
    expect(Object.keys(localStorage).some((k) => k.startsWith(`${notesKey("bad2")}.corrupt-`))).toBe(true);
  });

  it("回收站 JSON 损坏同样隔离，不静默丢原文", () => {
    localStorage.setItem(trashKey("bad3"), "oops");
    expect(loadTrash("bad3")).toEqual([]);
    const corruptKeys = Object.keys(localStorage).filter((k) => k.startsWith(`${trashKey("bad3")}.corrupt-`));
    expect(corruptKeys).toHaveLength(1);
    expect(localStorage.getItem(corruptKeys[0])).toBe("oops");
  });

  it("缺键（从未写过）不产生隔离副本", () => {
    expect(loadNotes("fresh")).toEqual([]);
    expect(loadTrash("fresh")).toEqual([]);
    expect(Object.keys(localStorage).some((k) => k.includes(".corrupt-"))).toBe(false);
  });

  it("隔离副本不被当实例枚举，也不会被二次隔离（原文留在副本里）", () => {
    localStorage.setItem(notesKey("bad4"), "{oops");
    expect(loadNotes("bad4")).toEqual([]);
    const copy = Object.keys(localStorage).find((k) => k.startsWith(`${notesKey("bad4")}.corrupt-`));
    expect(copy).toBeTruthy();

    // 命令面板内容搜索 / 速记落点都会枚举 focus-desk.notes.* —— 副本不得入选。
    expect(listNoteInstances().some((x) => x.instanceId.includes(".corrupt-"))).toBe(false);
    expect(pickQuickNoteTarget().includes(".corrupt-")).toBe(false);
    // 反复枚举后副本仍是原文、仍是同一把键（没有链式改名）。
    expect(localStorage.getItem(copy!)).toBe("{oops");
    expect(Object.keys(localStorage).filter((k) => k.includes(".corrupt-"))).toHaveLength(1);
  });
});

/* ------------------------------------------------------------------ */
/* FW1-08：标记行转义次序（导入必须先判标记、再剥 ZWSP）                */
/* ------------------------------------------------------------------ */

describe("FW1-08 正文形似标记行的 round-trip", () => {
  it("正文含开/闭标记行时导出再导入：条数与正文都不变（不切出伪便签）", () => {
    const markerLike = [
      "上面一行",
      "<!-- /vela-note -->",
      "中间一行",
      "<!-- vela-note id=zz at=2026-01-01T00:00:00.000Z -->",
      "下面一行"
    ].join("\n");
    const notes = [
      { id: "a1", text: markerLike, updatedAt: "2026-10-01T09:00:00.000Z" },
      { id: "b2", text: "第二条", updatedAt: "2026-10-01T08:00:00.000Z" }
    ];
    const parsed = parseNotesImport(exportNotesMarkdown(notes));
    expect(parsed).toHaveLength(2);
    expect(parsed[0].id).toBe("a1");
    expect(parsed[0].text).toBe(markerLike);
    expect(parsed[1].id).toBe("b2");
    expect(parsed[1].text).toBe("第二条");
  });

  it("正文行尾的 ZWSP（非转义副作用）在导入时仍被还原剥离", () => {
    // 手写/外部文件里的行尾 ZWSP 无意义，导入后应消失（组件期既有语义）。
    const parsed = parseNotesImport("正文\u200B");
    expect(parsed).toHaveLength(1);
    expect(parsed[0].text).toBe("正文");
  });
});

/* ------------------------------------------------------------------ */
/* FW1-10：连点删除不得向回收站写入同 id 两条                            */
/* ------------------------------------------------------------------ */

describe("FW1-10 回收站按 id 去重", () => {
  beforeEach(() => localStorage.clear());

  it("deleteToTrash 连调两次只留一条（saveTrash 去重兜底）", () => {
    saveNotes("n4", [note("a")]);
    deleteToTrash("n4", note("a"));
    deleteToTrash("n4", note("a"));
    expect(loadTrash("n4")).toHaveLength(1);
    expect(loadTrash("n4")[0].id).toBe("a");
  });

  it("saveTrash 直接收到同 id 数组时去重（保留首条）", () => {
    saveTrash("n5", [
      { id: "x", text: "first", updatedAt: iso, deletedAt: iso },
      { id: "x", text: "second", updatedAt: iso, deletedAt: iso }
    ]);
    expect(loadTrash("n5")).toHaveLength(1);
    expect(loadTrash("n5")[0].text).toBe("first");
  });

  it("不同 id 的正常多条不受影响", () => {
    saveTrash("n6", [
      { id: "x", text: "x", updatedAt: iso, deletedAt: iso },
      { id: "y", text: "y", updatedAt: iso, deletedAt: iso }
    ]);
    expect(loadTrash("n6").map((t) => t.id)).toEqual(["x", "y"]);
  });
});

/* ------------------------------------------------------------------ */
/* P1-04：外部写路径（回收站恢复/删除/彻底删除/清空）跨窗广播 sync:notes  */
/* ------------------------------------------------------------------ */

/** 置位/还原 Tauri 运行时标记（isTauri 的特性检测口径）。 */
const setTauri = (on: boolean) => {
  tauriState.active = on;
  if (on) (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  else delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
};

describe("M6 便签外部写路径推后端（SQLite 权威）", () => {
  beforeEach(() => {
    localStorage.clear();
    invokeMock.mockClear();
    setTauri(true);
  });
  afterEach(() => setTauri(false));

  it("restoreFromTrash 立即推便签表与回收站（含恢复的这条）", async () => {
    saveTrash("p1", [{ id: "r1", text: "被恢复的便签", updatedAt: iso, deletedAt: iso }]);
    restoreFromTrash("p1", "r1");

    await vi.waitFor(() => expect(notesCalls()).toHaveLength(1));
    const [, args] = notesCalls()[0];
    expect(args).toMatchObject({ instanceId: "p1" });
    expect((args as { notes: { id: string }[] }).notes.map((n) => n.id)).toEqual(["r1"]);
    // 回收站也要同步推（恢复后为空）。
    expect(notesCalls("layout_set_notes_trash").length).toBeGreaterThanOrEqual(1);
  });

  it("普通编辑（saveNotes）不立即推——400ms 防抖后才写库", async () => {
    saveNotes("p2", [note("a")]);
    saveNotes("p2", [note("a"), note("b")]);
    expect(notesCalls()).toHaveLength(0);
    expect(loadNotes("p2")).toHaveLength(2);
    await vi.waitFor(() => expect(notesCalls().length).toBeGreaterThanOrEqual(1), { timeout: 2_000 });
  });

  it("deleteToTrash 立即推：便签表排除被删项，回收站含该项", async () => {
    saveNotes("p3", [note("keep"), note("gone")]);
    deleteToTrash("p3", note("gone"));

    await vi.waitFor(() => expect(notesCalls().length).toBeGreaterThanOrEqual(1));
    const notesArgs = notesCalls().at(-1)![1] as { notes: { id: string }[] };
    expect(notesArgs.notes.map((n) => n.id)).toEqual(["keep"]);
    const trashArgs = notesCalls("layout_set_notes_trash").at(-1)![1] as { trash: { id: string }[] };
    expect(trashArgs.trash.map((n) => n.id)).toEqual(["gone"]);
  });

  it("purgeTrash / emptyTrash 同样立即推（其它窗口回收站徽标/面板跟随）", async () => {
    saveTrash("p4", [
      { id: "x", text: "x", updatedAt: iso, deletedAt: iso },
      { id: "y", text: "y", updatedAt: iso, deletedAt: iso }
    ]);
    purgeTrash("p4", "x");
    await vi.waitFor(() => expect(notesCalls("layout_set_notes_trash").length).toBeGreaterThanOrEqual(1));
    expect((notesCalls("layout_set_notes_trash").at(-1)![1] as { instanceId: string }).instanceId).toBe("p4");

    invokeMock.mockClear();
    emptyTrash("p4");
    await vi.waitFor(() => expect(notesCalls("layout_set_notes_trash").length).toBeGreaterThanOrEqual(1));
    expect(loadTrash("p4")).toHaveLength(0);
  });

  it("非 Tauri 环境（浏览器/jsdom）不产生 IPC", async () => {
    setTauri(false);
    saveTrash("p5", [{ id: "x", text: "x", updatedAt: iso, deletedAt: iso }]);
    restoreFromTrash("p5", "x");
    await Promise.resolve();
    await Promise.resolve();
    expect(notesCalls()).toHaveLength(0);
  });
});

/* ------------------------------------------------------------------ */
/* P2-22：删除→恢复保留置顶/颜色/手动排序（remindAt 仍剥离）             */
/* ------------------------------------------------------------------ */

describe("P2-22 回收站保留便签属性", () => {
  beforeEach(() => {
    localStorage.clear();
    setTauri(false);
  });

  it("deleteToTrash 存下 pinned/color/order，restoreFromTrash 原样回填", () => {
    const original = {
      id: "z1",
      text: "置顶的琥珀色便签",
      updatedAt: iso,
      pinned: true,
      color: "amber",
      order: 7,
      // 删除即取消提醒：旧行为与新行为都必须剥掉。
      remindAt: "2030-01-01T09:00:00.000Z"
    };
    deleteToTrash("p22", original);
    const trashed = loadTrash("p22")[0];
    expect(trashed).toMatchObject({ pinned: true, color: "amber", order: 7 });
    expect("remindAt" in trashed).toBe(false);

    const restored = restoreFromTrash("p22", "z1");
    expect(restored).toMatchObject({ id: "z1", pinned: true, color: "amber", order: 7 });
    expect(restored?.remindAt).toBeUndefined();
    expect(loadNotes("p22")[0]).toMatchObject({ pinned: true, color: "amber", order: 7 });
    expect(loadTrash("p22")).toHaveLength(0);
  });

  it("无这三维度的便签恢复后仍是干净对象（不掺 undefined 键）", () => {
    deleteToTrash("p23", note("plain"));
    const restored = restoreFromTrash("p23", "plain");
    expect(restored && Object.keys(restored).sort()).toEqual(["id", "text", "updatedAt"]);
  });
});

/* ------------------------------------------------------------------ */
/* P3-17：枚举期隔离损坏键不得跳过后续实例                              */
/* ------------------------------------------------------------------ */

/**
 * `loadNotes` / `loadTrash` 命中损坏会 `removeItem` 原键；边删边按下标枚举
 * 会让紧随其后的键左移进已处理槽位而被跳过——本轮漏聚合 / 漏搜索命中。
 * 修复是枚举前先快照键名。
 */
describe("P3-17 隔离损坏键后仍枚举到其它实例", () => {
  beforeEach(() => localStorage.clear());

  it("首个实例回收站损坏 → 其余实例的回收站条目仍被聚合", () => {
    localStorage.setItem(trashKey("bad"), "{坏掉的回收站");
    localStorage.setItem(
      trashKey("a"),
      JSON.stringify([{ id: "t-a", text: "A 的回收站", updatedAt: iso, deletedAt: iso }])
    );
    localStorage.setItem(
      trashKey("b"),
      JSON.stringify([{ id: "t-b", text: "B 的回收站", updatedAt: iso, deletedAt: iso }])
    );

    const refs = listAllNotesTrash();
    expect(refs.map((r) => `${r.instanceId}:${r.note.id}`).sort()).toEqual(["a:t-a", "b:t-b"]);
    // 损坏键已被隔离（原键移除），不再反复参与枚举。
    expect(localStorage.getItem(trashKey("bad"))).toBeNull();
  });

  it("首个实例便签表损坏 → 其余实例仍被枚举（命令面板内容搜索不漏）", () => {
    localStorage.setItem(notesKey("bad"), "{坏掉的便签表");
    saveNotes("a", [note("a1")]);
    saveNotes("b", [note("b1")]);

    expect(
      listNoteInstances()
        .map((x) => x.instanceId)
        .sort()
    ).toEqual(["a", "b"]);
  });
});

/* ------------------------------------------------------------------ */
/* R5：便签表唯一写入口 commitNotes（source 决定是否广播）              */
/*                                                                     */
/* 此前有两条对称的整表写路径（组件保存 effect 与提醒扫描器的读-改-写），  */
/* 只靠「saveNotes 不广播」的注释纪律维持。收敛后：落盘/通知/广播都由     */
/* commitNotes 决定，调用方只声明来源。                                  */
/* ------------------------------------------------------------------ */

describe("R5 commitNotes 唯一写入口", () => {
  beforeEach(() => {
    localStorage.clear();
    invokeMock.mockClear();
    setTauri(true);
  });
  afterEach(() => setTauri(false));

  it("source=local：落盘 + 通知本窗订阅方，推送走防抖（不立即 IPC）", async () => {
    const seen: string[][] = [];
    const unsubscribe = subscribeNotes(() => seen.push(loadNotes("r5a").map((x) => x.id)));
    const kept = commitNotes("r5a", [note("a"), note("b")], { source: "local" });
    unsubscribe();

    expect(kept.map((x) => x.id)).toEqual(["a", "b"]);
    expect(loadNotes("r5a").map((x) => x.id)).toEqual(["a", "b"]);
    // 通知在落盘之后同步发出：订阅方读到的已是新表。
    expect(seen).toEqual([["a", "b"]]);
    expect(notesCalls()).toHaveLength(0);
    await vi.waitFor(() => expect(notesCalls().length).toBeGreaterThanOrEqual(1), { timeout: 2_000 });
  });

  it("source=remote：只写缓存，即使显式 broadcast 也不回推", async () => {
    commitNotes("r5b", [note("a")], { source: "remote", broadcast: true });
    expect(loadNotes("r5b").map((x) => x.id)).toEqual(["a"]);

    await new Promise((res) => setTimeout(res, 450));
    expect(notesCalls()).toHaveLength(0);
  });

  it("source=external + broadcast：立即推一次，载荷即落盘现值（含溢出裁剪）", async () => {
    const many = Array.from({ length: NOTES_CAP + 1 }, (_, i) => ({
      id: `c${i}`,
      text: `c${i}`,
      // 下标越大越旧：溢出的是最后一条。
      updatedAt: new Date(Date.parse(iso) - i * 1000).toISOString()
    }));
    const kept = commitNotes("r5c", many, { source: "external", broadcast: true });
    expect(kept).toHaveLength(NOTES_CAP);

    await vi.waitFor(() => expect(notesCalls()).toHaveLength(1));
    const args = notesCalls()[0][1] as { instanceId: string; notes: { id: string }[] };
    expect(args.instanceId).toBe("r5c");
    // 推送的是裁剪后的表，不是调用方传进来的原表。
    expect(args.notes).toHaveLength(NOTES_CAP);
    expect(args.notes).toEqual(loadNotes("r5c"));
  });

  it("saveNotes 是 commitNotes(source=legacy) 的兼容包装：落盘值一致且不立即推送", async () => {
    commitNotes("r5d", [note("a")], { source: "legacy" });
    expect(loadNotes("r5d")).toEqual([note("a")]);

    saveNotes("r5d", [note("a", "改过")]);
    expect(loadNotes("r5d")[0].text).toBe("改过");
    expect(notesCalls()).toHaveLength(0);
  });
});

describe("R5 patchNote / clearNoteReminder 原子读-改-写", () => {
  beforeEach(() => localStorage.clear());

  it("只替换目标条：同表其它便签（含同窗新写入的那条）原样保留", () => {
    saveNotes("r5e", [note("a", "原始"), note("b")]);
    // 模拟同窗另一入口刚写入的编辑（commitNotes 直接落盘）。
    commitNotes("r5e", [note("b"), note("a", "原始"), note("new", "同窗新写")], { source: "local" });

    const updated = patchNote("r5e", "a", (x) => ({ ...x, text: "改过" }), { source: "local" });
    expect(updated?.text).toBe("改过");

    const stored = loadNotes("r5e");
    expect(stored.map((x) => x.id)).toEqual(["b", "a", "new"]);
    expect(stored.find((x) => x.id === "new")?.text).toBe("同窗新写");
  });

  it("目标不存在 / patch 返回 null → 不落盘也不通知", () => {
    saveNotes("r5f", [note("a")]);
    let notified = 0;
    const unsubscribe = subscribeNotes(() => notified++);

    expect(patchNote("r5f", "ghost", (x) => x)).toBeNull();
    expect(patchNote("r5f", "a", () => null)).toBeNull();
    unsubscribe();

    expect(notified).toBe(0);
    expect(loadNotes("r5f")).toEqual([note("a")]);
  });

  it("clearNoteReminder 只剥 remindAt：updatedAt / 其它字段 / 同表其它便签都不动", () => {
    saveNotes("r5g", [{ ...note("a"), remindAt: "2026-01-01T00:00:00.000Z", pinned: true, color: "amber" }, note("b")]);

    const cleared = clearNoteReminder("r5g", "a", { source: "reminder" });
    expect(cleared).toMatchObject({ id: "a", pinned: true, color: "amber", updatedAt: iso });
    expect(cleared?.remindAt).toBeUndefined();

    const stored = loadNotes("r5g");
    expect(stored[0]).toMatchObject({ id: "a", pinned: true, color: "amber", updatedAt: iso });
    expect(stored[0].remindAt).toBeUndefined();
    expect(stored[1]).toEqual(note("b"));

    // 幂等：已清过 / 不存在都返回 null，不产生任何写入。
    expect(clearNoteReminder("r5g", "a")).toBeNull();
    expect(clearNoteReminder("r5g", "ghost")).toBeNull();
  });
});
