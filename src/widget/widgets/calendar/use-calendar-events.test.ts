/**
 * useCalendarEvents 的 R10 回归（此前 removeFrom「此日及以后」与
 * save 编辑目标丢失路径零测试覆盖——P1-3 的数据丢失正由此存活）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { type CalendarEvent } from "../calendar-shared";
import { useCalendarEvents } from "./use-calendar-events";

/* P1-09：跨窗追加接收链路的替身——`@tauri-apps/api/event` 换成进程内注册表
   （与 presence.test.tsx / focus.test.tsx 同款），Tauri 检测与窗口 label 可控。
   `scheduleMirrorSync` 置空：isTauri() 为 true 时真身会排防抖定时器再 invoke。 */
const h = vi.hoisted(() => ({
  label: "widget-1" as string | null,
  isTauri: true,
  handlers: new Map<string, (e: { payload: unknown }) => void>()
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, cb: (e: { payload: unknown }) => void) => {
    h.handlers.set(name, cb);
    return () => {
      h.handlers.delete(name);
    };
  }),
  emit: vi.fn()
}));

vi.mock("../../../lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../lib/tauri")>();
  return { ...actual, isTauri: () => h.isTauri, currentWindowLabel: () => h.label };
});

vi.mock("../../../lib/local-backup", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../lib/local-backup")>();
  return { ...actual, scheduleMirrorSync: () => {} };
});

const KEY = "focus-desk.calendar.c1.v1";

const baseEvent = (over: Partial<CalendarEvent> = {}): CalendarEvent => ({
  id: "e1",
  text: "周会",
  time: "10:00",
  endTime: "",
  color: "",
  repeat: "weekly",
  repeatEvery: 1,
  repeatUntil: "",
  endDate: "",
  excepted: [],
  remind: 0,
  location: "",
  note: "",
  doneOn: [],
  countdown: false,
  ...over
});

describe("useCalendarEvents · R10 回归", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => vi.useRealTimers());

  const mount = () =>
    renderHook(() => useCalendarEvents("c1", { autoRollover: false, todayKey: "2026-09-14", holVersion: 0 }));

  it("removeFrom：系列截断到查看日前一天；撤销可恢复", () => {
    localStorage.setItem(KEY, JSON.stringify({ "2026-09-14": [baseEvent()] }));
    const { result } = mount();
    act(() => result.current.removeFrom({ key: "2026-09-14", id: "e1", dayKey: "2026-10-05" }));
    expect(result.current.events["2026-09-14"][0].repeatUntil).toBe("2026-10-04");
    act(() => result.current.undoLast());
    expect(result.current.events["2026-09-14"][0].repeatUntil).toBe("");
  });

  it("removeFrom：查看日即锚点时退化为整删系列", () => {
    localStorage.setItem(KEY, JSON.stringify({ "2026-09-14": [baseEvent()] }));
    const { result } = mount();
    act(() => result.current.removeFrom({ key: "2026-09-14", id: "e1", dayKey: "2026-09-14" }));
    expect(result.current.events["2026-09-14"] ?? []).toHaveLength(0);
  });

  it("save：编辑目标已不存在时回退追加（草稿不静默丢弃，P1-3）", () => {
    localStorage.setItem(KEY, JSON.stringify({ "2026-09-14": [baseEvent()] }));
    const { result } = mount();
    const draft = baseEvent({ id: "draft", text: "改过的标题" });
    act(() =>
      result.current.save({ key: "2026-09-14", id: "gone", dayKey: "2026-09-14" }, "2026-09-14", draft, "series")
    );
    const list = result.current.events["2026-09-14"];
    expect(list.some((e) => e.text === "改过的标题")).toBe(true);
  });

  /* F4-05：导入窗口此前固定为「浏览年 ±1」，文件里窗口外的一次性事件被
     parseIcs 静默丢弃（提示只报 added/重复数）。一次性事件现在用文件自身的
     日期年份区间扩窗，2019 的归档事件也能进来。 */
  it("F4-05：窗口外的一次性事件按文件年份扩窗后不再被丢弃", async () => {
    const ics = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VEVENT",
      "UID:old",
      "SUMMARY:归档事件",
      "DTSTART:20190304T090000",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:new",
      "SUMMARY:当下事件",
      "DTSTART:20260910T090000",
      "END:VEVENT",
      "END:VCALENDAR"
    ].join(String.fromCharCode(13, 10));
    const { result } = mount();
    /* jsdom 的 File 没有实现 Blob.text()（WebView2 有）；补一个最小实现。 */
    const file = new File([ics], "x.ics", { type: "text/calendar" });
    Object.defineProperty(file, "text", { value: async () => ics });
    await act(async () => {
      await result.current.importIcs(file, 2026, 2027);
    });
    const keys = Object.keys(result.current.events).sort();
    expect(keys).toEqual(["2019-03-04", "2026-09-10"]);
    expect(result.current.importNotice).toMatchObject({ added: 2, skipped: 0 });
  });

  it("save：编辑目标仍在时走替换（原语义不回归）", () => {
    localStorage.setItem(KEY, JSON.stringify({ "2026-09-14": [baseEvent()] }));
    const { result } = mount();
    const draft = baseEvent({ id: "e1", text: "新标题" });
    act(() =>
      result.current.save({ key: "2026-09-14", id: "e1", dayKey: "2026-09-14" }, "2026-09-14", draft, "series")
    );
    const list = result.current.events["2026-09-14"];
    expect(list).toHaveLength(1);
    expect(list[0].text).toBe("新标题");
  });

  /* P3：撤销定时器只登记不取消——UNDO_MS（5s）内连删两条时，第一条的定时器
     到点就把第二条的撤销条提前清掉，第二次删除变成不可逆。修复后用 ref 先清
     旧再登记：第二条的撤销条从它自己的删除时刻起满 5s 才消失（t=4s 删第二条
     → t=9s 消失；旧实现在 t=5s 就没了）。 */
  it("P3：间隔 4s 连删两条，撤销条在 9s 才消失（旧定时器被清）", () => {
    vi.useFakeTimers();
    localStorage.setItem(KEY, JSON.stringify({ "2026-09-14": [baseEvent(), baseEvent({ id: "e2", text: "第二条" })] }));
    const { result } = mount();

    act(() => result.current.removeWhole("2026-09-14", "e1"));
    expect(result.current.undo?.prev.id).toBe("e1");

    act(() => {
      vi.advanceTimersByTime(4000); // t=4s：仍在第一条的 5s 撤销窗口内
    });
    expect(result.current.undo).not.toBeNull();
    act(() => result.current.removeWhole("2026-09-14", "e2"));
    expect(result.current.undo?.prev.id).toBe("e2");

    // 旧实现：第一条登记的定时器在 t=5s 触发，第二条的撤销条只活了 1s。
    act(() => {
      vi.advanceTimersByTime(4999); // t=8.999s
    });
    expect(result.current.undo).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(1); // t=9s = 第二条删除 + UNDO_MS
    });
    expect(result.current.undo).toBeNull();
  });
});

/**
 * P1-09：跨窗追加接收（`sync:calendar-append`）。
 *
 * 场景：副屏的日历卡收不到 primary 那边的 window 事件（摄取宿主只在 primary
 * 挂载），必须靠这条跨窗通道把新增事件合并进内存，且合并是**追加**语义——
 * 不整表替换、不丢本窗已有事件（否则用户下一次编辑整表回写会覆盖摄取结果）。
 */
describe("useCalendarEvents · P1-09 跨窗追加接收", () => {
  beforeEach(() => {
    localStorage.clear();
    h.handlers.clear();
    h.label = "widget-1";
    h.isTauri = true;
  });
  afterEach(() => vi.useRealTimers());

  const mount = () =>
    renderHook(() => useCalendarEvents("c1", { autoRollover: false, todayKey: "2026-09-14", holVersion: 0 }));

  /** 等到动态 import + listen 注册完成，再按真实载荷形状派发一条事件。 */
  const deliver = async (payload: unknown) => {
    await act(async () => {});
    const cb = h.handlers.get("sync:calendar-append");
    expect(cb, "sync:calendar-append 未注册").toBeTruthy();
    act(() => cb!({ payload }));
  };

  const appendPayload = (drafts: { date: string; event: CalendarEvent }[], origin = "widget-0", instanceId = "c1") => ({
    instanceId,
    origin,
    drafts
  });

  it("挂载后注册 sync:calendar-append 监听；浏览器模式不注册", async () => {
    mount();
    await act(async () => {});
    expect(h.handlers.has("sync:calendar-append")).toBe(true);

    h.handlers.clear();
    h.isTauri = false;
    mount();
    await act(async () => {});
    expect(h.handlers.has("sync:calendar-append")).toBe(false);
  });

  it("跨窗 drafts 合并进内存：本窗已有事件不丢，且已写回 localStorage", async () => {
    localStorage.setItem(KEY, JSON.stringify({ "2026-09-14": [baseEvent()] }));
    const { result } = mount();
    await deliver(
      appendPayload([{ date: "2026-09-20", event: baseEvent({ id: "x1", text: "摄取事件", time: "08:00" }) }])
    );
    expect(result.current.events["2026-09-20"]?.[0]?.text).toBe("摄取事件");
    expect(result.current.events["2026-09-14"]?.[0]?.text).toBe("周会");
    // 持久化 effect 把合并结果写回同一键（下次冷启动/其它窗口读得到）。
    const stored = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<string, CalendarEvent[]>;
    expect(Object.keys(stored).sort()).toEqual(["2026-09-14", "2026-09-20"]);
  });

  it("origin 与本窗相同 → 跳过（本窗写入已由 window 事件重读）", async () => {
    localStorage.setItem(KEY, JSON.stringify({ "2026-09-14": [baseEvent()] }));
    const { result } = mount();
    await deliver(
      appendPayload([{ date: "2026-09-20", event: baseEvent({ id: "x1", text: "回声事件" }) }], "widget-1")
    );
    expect(result.current.events["2026-09-20"]).toBeUndefined();
  });

  it("instanceId 不匹配 → 跳过（别家日历实例的追加）", async () => {
    const { result } = mount();
    await deliver(
      appendPayload([{ date: "2026-09-20", event: baseEvent({ id: "x1", text: "别家实例" }) }], "widget-0", "c9")
    );
    expect(result.current.events["2026-09-20"]).toBeUndefined();
  });

  it("同一载荷重复投递只加一次（按 id/签名去重）", async () => {
    const { result } = mount();
    const payload = appendPayload([{ date: "2026-09-20", event: baseEvent({ id: "x1", text: "摄取事件" }) }]);
    await deliver(payload);
    await deliver(payload);
    expect(result.current.events["2026-09-20"]).toHaveLength(1);
  });
});
