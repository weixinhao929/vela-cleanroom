/**
 * 「实例还活着吗」单一判据（`store/live-instances`）的回归。
 *
 * 六种组合逐条锁定，都是两套旧谓词分歧过的现场：
 *  1) 当前屏作用域（Dock 磁贴）——内存 ∪ 回收站 ∪ 各视图布局；
 *  2) 指定 view 作用域（跟随视图的侧栏）——只认该视图 + 回收站；
 *  3) global 作用域（全局侧栏）——所有视图并集；
 *  4) 回收站实例算存活（可恢复，不触发降级/剔除）；
 *  5) `layoutPending.save` 命中的视图以**缓冲**为准（LS 是陈旧副本）；
 *  6) 已永久删除（内存 / 回收站 / 任何视图布局里都没有）→ 不存活；
 *  7) 用途（purpose）：`bind` / `remind` 回收站算活，`display` 不算——
 *     提醒要响到彻底删除，显示聚合不该再聚已下画的卡片；
 *  8) `isLiveInAnyLayout`：跨屏布局引用防线（主键权威 / `.bak` 兜底 / 保留视图
 *     名与回收站不算引用），purge 前决定数据桶能不能真删。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../lib/tauri", async () => (await import("../../test/tauri-mock")).tauriModuleMock());

import {
  ALL_VIEWS,
  isInstanceLive,
  isLiveInAnyLayout,
  liveInstanceIds,
  listLiveInstanceIdsOfType,
  liveInstanceList,
  purposeCountsTrash,
  shelfLiveScope,
  viewLayout,
  viewScope,
  type LiveInstanceState
} from "./live-instances";
import { layoutKeyFor } from "./persist/keys";
import { layoutPending } from "./persist/pending";
import { currentScreenId } from "./persist/screen";
import type { TrashWidget, WidgetInstance } from "./types";

const inst = (id: string): WidgetInstance => ({ id, type: "notes", x: 0, y: 0, w: 200, h: 160, z: 1 });
const typed = (id: string, type: string): WidgetInstance => ({ ...inst(id), type });
const trashed = (id: string, type = "notes"): TrashWidget => ({
  id,
  type,
  x: 0,
  y: 0,
  w: 200,
  h: 160,
  z: 1,
  view: "home",
  deletedAt: "2026-11-01T00:00:00.000Z"
});

/** 直写某视图的持久化布局（localStorage 权威快照）。 */
function seedLayout(view: string, ids: string[]) {
  localStorage.setItem(layoutKeyFor(currentScreenId(), view), JSON.stringify(ids.map(inst)));
}

/** 直写某视图布局的完整实例表（需要类型时用）。 */
function seedTypedLayout(view: string, items: WidgetInstance[]) {
  localStorage.setItem(layoutKeyFor(currentScreenId(), view), JSON.stringify(items));
}

function state(patch: Partial<LiveInstanceState> = {}): LiveInstanceState {
  return {
    instances: [],
    trash: [],
    views: [
      { id: "home", name: "首页" },
      { id: "work", name: "工作" }
    ],
    activeView: "home",
    ...patch
  };
}

beforeEach(() => {
  localStorage.clear();
  layoutPending.save = null;
  layoutPending.timer = null;
});

afterEach(() => {
  layoutPending.save = null;
  layoutPending.timer = null;
  localStorage.clear();
});

describe("当前屏作用域（ALL_VIEWS）", () => {
  it("内存实例 / 其它视图的持久化布局都算存活", () => {
    seedLayout("work", ["w-other"]);
    const st = state({ instances: [inst("w-mem")] });
    const live = liveInstanceIds(st, ALL_VIEWS);
    expect(live.has("w-mem")).toBe(true);
    expect(live.has("w-other")).toBe(true);
    expect(isInstanceLive("w-other", st, ALL_VIEWS)).toBe(true);
    expect(isInstanceLive("w-gone", st, ALL_VIEWS)).toBe(false);
  });

  it("活动视图磁盘上的残留副本也算存活（hydrate 前内存态可能为空）", () => {
    seedLayout("home", ["w-disk"]);
    const st = state();
    expect(isInstanceLive("w-disk", st, ALL_VIEWS)).toBe(true);
  });
});

describe("指定 view 作用域（viewScope）", () => {
  it("只认该视图的实例 + 回收站，别的视图的布局不算", () => {
    seedLayout("work", ["w-other"]);
    const st = state({ instances: [inst("w-home")] });
    const live = liveInstanceIds(st, viewScope("home"));
    expect(live.has("w-home")).toBe(true);
    expect(live.has("w-other")).toBe(false);
    expect(isInstanceLive("w-other", st, viewScope("home"))).toBe(false);
  });

  it("可注入该视图的权威实例表（切视图 / 兜底视图对账）", () => {
    const st = state({ instances: [inst("w-stale")] });
    const live = liveInstanceIds(st, viewScope("work", [inst("w-target")]));
    expect(live.has("w-target")).toBe(true);
    expect(live.has("w-stale")).toBe(false);
    expect(isInstanceLive("w-target", st, viewScope("work", [inst("w-target")]))).toBe(true);
  });
});

describe("global 作用域（shelfLiveScope 翻译）", () => {
  it("scope=global → 所有视图并集；scope=view → 只认目标视图", () => {
    seedLayout("work", ["w-other"]);
    const st = state({ instances: [inst("w-home")] });

    const globalLive = liveInstanceIds(st, shelfLiveScope({ scope: "global" }, "home"));
    expect([...globalLive].sort()).toEqual(["w-home", "w-other"]);

    const viewLive = liveInstanceIds(st, shelfLiveScope({ scope: "view" }, "home"));
    expect([...viewLive]).toEqual(["w-home"]);
  });
});

describe("回收站实例算存活", () => {
  it("两个作用域都不因进入回收站而降级 / 剔除", () => {
    const st = state({ trash: [trashed("w-trash")] });
    expect(isInstanceLive("w-trash", st, ALL_VIEWS)).toBe(true);
    expect(isInstanceLive("w-trash", st, viewScope("home"))).toBe(true);
    expect(liveInstanceIds(st, viewScope("home")).has("w-trash")).toBe(true);
  });
});

describe("防抖缓冲（layoutPending.save）", () => {
  it("命中的视图以缓冲为准：磁盘上的陈旧副本不再算存活", () => {
    seedLayout("home", ["w-keep", "w-deleted"]);
    const st = state();
    /* saveInstances 已把「删除后」的快照排进防抖槽，LS 还是删除前那一版。 */
    layoutPending.save = { view: "home", instances: [inst("w-keep")] };

    expect(viewLayout("home").map((i) => i.id)).toEqual(["w-keep"]);
    expect(isInstanceLive("w-deleted", st, ALL_VIEWS)).toBe(false);
    expect(isInstanceLive("w-keep", st, ALL_VIEWS)).toBe(true);
  });

  it("反过来：缓冲里有、磁盘上还没有的实例同样算存活", () => {
    const st = state();
    layoutPending.save = { view: "work", instances: [inst("w-fresh")] };
    expect(isInstanceLive("w-fresh", st, ALL_VIEWS)).toBe(true);
  });

  it("缓冲只对命中的视图生效，其它视图仍读磁盘", () => {
    seedLayout("work", ["w-disk"]);
    layoutPending.save = { view: "home", instances: [] };
    expect(viewLayout("work").map((i) => i.id)).toEqual(["w-disk"]);
  });
});

describe("已永久删除（purge 之后）", () => {
  it("内存 / 回收站 / 任何视图布局里都没有 → 不存活", () => {
    seedLayout("home", ["w-keep"]);
    const st = state({ instances: [inst("w-keep")], views: [{ id: "home", name: "首页" }] });
    expect(isInstanceLive("w-purged", st, ALL_VIEWS)).toBe(false);
    expect(isInstanceLive("w-purged", st, viewScope("home"))).toBe(false);
    expect(isInstanceLive("w-purged", st, shelfLiveScope({ scope: "global" }, "home"))).toBe(false);
  });

  it("磁盘清空后才算真删（对照上一条：同一 id 先存活后消失）", () => {
    seedLayout("work", ["w-x"]);
    const st = state();
    expect(isInstanceLive("w-x", st, ALL_VIEWS)).toBe(true);
    seedLayout("work", []);
    expect(isInstanceLive("w-x", st, ALL_VIEWS)).toBe(false);
  });
});

describe("用途（purpose）：回收站算不算活", () => {
  it("只有 display 把回收站排除在外", () => {
    expect(purposeCountsTrash("bind")).toBe(true);
    expect(purposeCountsTrash("remind")).toBe(true);
    expect(purposeCountsTrash("display")).toBe(false);
  });

  it("bind / remind：回收站实例算活（Dock 磁贴不降级、提醒照响）", () => {
    const st = state({ trash: [trashed("w-trash")] });
    for (const purpose of ["bind", "remind"] as const) {
      expect(isInstanceLive("w-trash", st, ALL_VIEWS, purpose)).toBe(true);
      expect(isInstanceLive("w-trash", st, viewScope("home"), purpose)).toBe(true);
      expect(liveInstanceIds(st, ALL_VIEWS, purpose).has("w-trash")).toBe(true);
    }
    // 缺省即 bind（既有调用方不必改）。
    expect(liveInstanceIds(st, ALL_VIEWS).has("w-trash")).toBe(true);
  });

  it("display：回收站实例不算活，但仍认内存实例与其它视图布局", () => {
    seedLayout("work", ["w-other"]);
    const st = state({ instances: [inst("w-mem")], trash: [trashed("w-trash")] });
    const live = liveInstanceIds(st, ALL_VIEWS, "display");
    expect([...live].sort()).toEqual(["w-mem", "w-other"]);
    expect(isInstanceLive("w-trash", st, ALL_VIEWS, "display")).toBe(false);
  });

  it("display 以活动视图的**内存实例**为准：磁盘上的旧副本不进聚合", () => {
    seedLayout("home", ["w-stale"]); // 防抖未落盘前的旧布局
    const st = state({ instances: [] });
    expect(liveInstanceIds(st, ALL_VIEWS, "bind").has("w-stale")).toBe(true);
    expect(listLiveInstanceIdsOfType(st, ALL_VIEWS, "notes")).toEqual([]);
  });

  it("display：同一实例既在布局里又在回收站 → 以回收站为准剔除", () => {
    // removeWidget 到 purge 之间的现场：视图布局还没刷新，条目已在回收站。
    seedLayout("work", ["w-both"]);
    const st = state({ trash: [trashed("w-both")] });
    expect(listLiveInstanceIdsOfType(st, ALL_VIEWS, "notes")).toEqual([]);
    // bind / remind 仍算活（可恢复，磁贴不降级、提醒照响）。
    expect(liveInstanceIds(st, ALL_VIEWS, "bind").has("w-both")).toBe(true);
    expect(listLiveInstanceIdsOfType(st, ALL_VIEWS, "notes", "remind")).toEqual(["w-both"]);
  });
});

describe("listLiveInstanceIdsOfType（按类型的存活口径）", () => {
  it("缺省 display：跨视图聚合、按类型过滤、回收站不算", () => {
    seedTypedLayout("work", [typed("w-tt", "timetable"), typed("w-notes", "notes")]);
    const st = state({
      instances: [typed("w-mem-tt", "timetable")],
      trash: [trashed("w-trash-tt", "timetable")]
    });
    expect(listLiveInstanceIdsOfType(st, ALL_VIEWS, "timetable")).toEqual(["w-mem-tt", "w-tt"]);
    expect(listLiveInstanceIdsOfType(st, ALL_VIEWS, "notes")).toEqual(["w-notes"]);
  });

  it("显式 remind：回收站里的同类型实例也算（提醒要响到彻底删除）", () => {
    const st = state({ trash: [trashed("w-trash-tt", "timetable")] });
    expect(listLiveInstanceIdsOfType(st, ALL_VIEWS, "timetable", "remind")).toEqual(["w-trash-tt"]);
    expect(listLiveInstanceIdsOfType(st, ALL_VIEWS, "timetable", "display")).toEqual([]);
  });

  it("view 作用域只认该视图（可注入权威实例表）", () => {
    seedTypedLayout("work", [typed("w-tt", "timetable")]);
    const st = state({ instances: [typed("w-home-tt", "timetable")] });
    expect(listLiveInstanceIdsOfType(st, viewScope("home"), "timetable")).toEqual(["w-home-tt"]);
    expect(listLiveInstanceIdsOfType(st, viewScope("work", [typed("w-injected", "timetable")]), "timetable")).toEqual([
      "w-injected"
    ]);
  });

  it("liveInstanceList 直接吃布局桶：便签等跨屏扫描共用同一份归约", () => {
    const ids = liveInstanceList(
      "display",
      {
        layouts: [
          [
            { id: "a", type: "notes" },
            { id: "b", type: "clock" }
          ],
          [{ id: "a", type: "notes" }]
        ]
      },
      "notes"
    );
    expect(ids).toEqual(["a"]);
  });
});

/* 「数据桶能不能真销毁」的最后一道防线（原 views-trash.isInstanceLiveInAnyLayout）：
   跨屏扫全部布局键，主键权威 / `.bak` 只在主键不可用时算引用。这里逐条锁定把它
   迁到 live-instances 后语义未变的那几个点。 */
describe("isLiveInAnyLayout（跨屏布局引用防线）", () => {
  /** 显式屏号的布局键（跨屏扫描与 currentScreenId 无关）。 */
  const keyFor = (screen: string, view: string) => layoutKeyFor(screen, view);
  const seed = (key: string, ids: string[]) => localStorage.setItem(key, JSON.stringify(ids.map(inst)));

  it("任一屏 / 任一视图的布局引用都算存活；哪里都没有 → 不存活", () => {
    seed(keyFor("1", "v1"), ["w-a"]);
    seed(keyFor("2", "home"), ["w-b"]);
    expect(isLiveInAnyLayout("w-a")).toBe(true);
    expect(isLiveInAnyLayout("w-b")).toBe(true); // 别的屏也算（复制布局保留 id）
    expect(isLiveInAnyLayout("w-gone")).toBe(false);
  });

  it("主键权威：主键可解析时 `.bak` 的旧快照不算引用（否则永久删除永不生效）", () => {
    seed(keyFor("1", "v1"), []); // 删除后的新布局
    seed(`${keyFor("1", "v1")}.bak`, ["w-old"]); // E18 轮换出的删除前旧快照
    expect(isLiveInAnyLayout("w-old")).toBe(false);
  });

  it("主键缺失 / 损坏时回退 `.bak`：备份里的引用照样算存活", () => {
    seed(`${keyFor("1", "v2")}.bak`, ["w-bak"]); // 主键缺失
    expect(isLiveInAnyLayout("w-bak")).toBe(true);

    localStorage.setItem(keyFor("1", "v3"), "{corrupt!!");
    seed(`${keyFor("1", "v3")}.bak`, ["w-bak2"]);
    expect(isLiveInAnyLayout("w-bak2")).toBe(true);
  });

  it("元数据键（views / trash / templates）不算布局：回收站条目本身不是引用", () => {
    // 与布局键同命名空间的保留视图名（RESERVED_VIEW_IDS）。
    for (const reserved of ["views", "view", "trash", "templates"]) {
      seed(keyFor("1", reserved), ["w-reserved"]);
    }
    expect(isLiveInAnyLayout("w-reserved")).toBe(false);

    // 真回收站键：条目带 id，但「在回收站里」正是这次要销毁的对象。
    seed("focus-desk.screen.1.widgets.trash.v1", ["w-trash"]);
    expect(isLiveInAnyLayout("w-trash")).toBe(false);
  });

  it("excludeLayoutKeys：指定的主键与其 `.bak` 一并退出扫描（删除中的视图）", () => {
    const main = keyFor("1", "v9");
    seed(main, ["w-excl"]);
    seed(`${main}.bak`, ["w-excl-bak"]);
    const excludeLayoutKeys = new Set([main]);
    expect(isLiveInAnyLayout("w-excl", { excludeLayoutKeys })).toBe(false);
    expect(isLiveInAnyLayout("w-excl-bak", { excludeLayoutKeys })).toBe(false);
    // 未排除时两处都命中。
    expect(isLiveInAnyLayout("w-excl")).toBe(true);
  });

  it("存储故障按存活处理（多留一份数据无害，误删才是事故）", () => {
    seed(keyFor("1", "v1"), ["w-other"]); // 让扫描真的进入键遍历
    const spy = vi.spyOn(Storage.prototype, "key").mockImplementation(() => {
      throw new Error("storage unavailable");
    });
    try {
      expect(isLiveInAnyLayout("w-any")).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});
