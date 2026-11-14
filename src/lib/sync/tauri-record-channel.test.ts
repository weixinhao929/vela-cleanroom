/**
 * N1 · Tauri 记录事件通道（createTauriRecordChannel）单元回归。
 *
 * 通知历史的五类事件此前在 notification-store 里各写一遍
 * `loadEventApi().then(({listen}) => ...)` + 手写回声过滤，没有统一的去重与
 * 时序判据。本文件锁定工厂的四条契约：
 *   1. 回声抑制：载荷身份字段 = 本窗 → 丢弃；缺身份字段同样丢弃；
 *   2. 重复 id：同一 id 的重复投递只应用一次，不同 id 各应用一次；
 *   3. 乱序：`ts <= 已收到的最新 ts` 的旧包/重复包一律丢弃，只有更新的包通过；
 *   4. 卸载清理：stop() 摘掉 listen 注册，之后的投递不再进回调，可重装。
 * 另锁两条发射侧契约：广播自动盖身份字段、无载荷事件按既有形态 emit 空载荷。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  emitted: [] as { name: string; payload: unknown }[],
  listeners: new Map<string, (e: { payload: unknown }) => void>(),
  listenCalls: 0,
  unlistenCalls: 0
}));

vi.mock("@tauri-apps/api/event", () => ({
  emit: async (name: string, payload?: unknown) => {
    h.emitted.push({ name, payload });
  },
  listen: async (name: string, handler: (e: { payload: unknown }) => void) => {
    h.listenCalls++;
    h.listeners.set(name, handler);
    return () => {
      h.unlistenCalls++;
      h.listeners.delete(name);
    };
  }
}));

vi.mock("../tauri", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../tauri")>();
  return { ...mod, isTauri: () => true };
});

import { createTauriRecordChannel } from "./tauri-record-channel";

/** start() 的 listen 注册走两层 then：空转一个宏任务让注册落进替身。 */
const flush = () => new Promise<void>((r) => setTimeout(r, 0));
const deliver = (event: string, payload: unknown) => h.listeners.get(event)!({ payload });

beforeEach(() => {
  h.emitted = [];
  h.listeners.clear();
  h.listenCalls = 0;
  h.unlistenCalls = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("createTauriRecordChannel · 回声抑制", () => {
  it("缺身份字段或身份 = 本窗时丢弃，只有对端的包进回调", async () => {
    const ch = createTauriRecordChannel<{ origin?: unknown; ids?: unknown }>({
      event: "app:notification-deleted",
      identityField: "origin",
      selfId: () => "widget-0"
    });
    const applied: unknown[] = [];
    ch.start((p) => applied.push(p.ids));
    await flush();

    deliver("app:notification-deleted", { origin: "widget-1", ids: ["a"] });
    deliver("app:notification-deleted", { origin: "widget-0", ids: ["b"] }); // 自己的回声
    deliver("app:notification-deleted", { ids: ["c"] }); // 缺身份
    deliver("app:notification-deleted", null); // 空载荷

    expect(applied).toEqual([["a"]]);
    ch.stop();
  });

  it("不配身份字段时不做回声过滤（生产方是 Rust / 载荷只有数据）", async () => {
    const ch = createTauriRecordChannel<{ id?: unknown }>({ event: "app:notification" });
    const applied: unknown[] = [];
    ch.start((p) => applied.push(p.id));
    await flush();

    deliver("app:notification", { id: "x" });
    deliver("app:notification", { id: "x" }); // 无 id 去重配置：重复也放行
    expect(applied).toEqual(["x", "x"]);
    ch.stop();
  });
});

describe("createTauriRecordChannel · 按 id 去重", () => {
  it("同一 id 的重复投递只应用一次，不同 id 各应用一次", async () => {
    const ch = createTauriRecordChannel<{ id?: unknown }>({
      event: "app:notification",
      idOf: (p) => (typeof p.id === "string" ? p.id : undefined)
    });
    const applied: unknown[] = [];
    ch.start((p) => applied.push(p.id));
    await flush();

    deliver("app:notification", { id: "a" });
    deliver("app:notification", { id: "a" });
    deliver("app:notification", { id: "b" });
    deliver("app:notification", { id: "" }); // 空 id 不参与去重，按无键放行
    deliver("app:notification", { id: "" });

    expect(applied).toEqual(["a", "b", "", ""]);
    ch.stop();
  });

  it("去重表有上限：超出后最旧的 id 被挤出（不会无界增长）", async () => {
    const ch = createTauriRecordChannel<{ id?: unknown }>({
      event: "app:notification",
      idOf: (p) => (typeof p.id === "string" ? p.id : undefined),
      seenLimit: 2
    });
    const applied: unknown[] = [];
    ch.start((p) => applied.push(p.id));
    await flush();

    deliver("app:notification", { id: "a" });
    deliver("app:notification", { id: "b" });
    deliver("app:notification", { id: "c" }); // 挤出 a
    deliver("app:notification", { id: "a" }); // a 已被挤出：重新放行

    expect(applied).toEqual(["a", "b", "c", "a"]);
    ch.stop();
  });
});

describe("createTauriRecordChannel · 时序守卫（旧 ts 不覆盖新）", () => {
  it("旧包与重复包丢弃，只有更新的 ts 通过", async () => {
    const ch = createTauriRecordChannel<{ ts?: unknown }>({
      event: "app:sync-record",
      timestampOf: (p) => (typeof p.ts === "number" ? p.ts : undefined)
    });
    const applied: unknown[] = [];
    ch.start((p) => applied.push(p.ts));
    await flush();

    deliver("app:sync-record", { ts: 200 });
    deliver("app:sync-record", { ts: 100 }); // 迟到的旧包
    deliver("app:sync-record", { ts: 200 }); // 同一 ts 的重复投递
    deliver("app:sync-record", { ts: 300 });
    deliver("app:sync-record", {}); // 无 ts：不参与时序判定，照常放行

    expect(applied).toEqual([200, 300, undefined]);
    ch.stop();
  });
});

describe("createTauriRecordChannel · 安装与卸载", () => {
  it("start 幂等（listen 只装一次），stop 摘掉注册且之后不再进回调，可重装", async () => {
    const ch = createTauriRecordChannel<{ origin?: unknown; ids?: unknown }>({
      event: "app:notification-cleared",
      identityField: "origin",
      selfId: () => "widget-0"
    });
    const applied: unknown[] = [];
    ch.start((p) => applied.push(p.ids));
    ch.start(() => applied.push("second")); // 幂等：不装第二份、不换回调
    await flush();
    expect(h.listenCalls).toBe(1);
    expect(ch.active).toBe(true);

    deliver("app:notification-cleared", { origin: "widget-1", ids: ["a"] });
    ch.stop();
    expect(ch.active).toBe(false);
    expect(h.unlistenCalls).toBe(1);
    expect(h.listeners.has("app:notification-cleared")).toBe(false);

    // 摘除后引擎侧已无回调；即便有陈旧引用直接调用也不再落到业务回调。
    const afterStop = applied.length;
    ch.stop(); // 幂等
    expect(h.unlistenCalls).toBe(1);
    expect(applied.length).toBe(afterStop);

    ch.start((p) => applied.push(p.ids));
    await flush();
    expect(h.listenCalls).toBe(2);
    deliver("app:notification-cleared", { origin: "widget-1", ids: ["b"] });
    expect(applied).toEqual([["a"], ["b"]]);
    ch.stop();
  });
});

describe("createTauriRecordChannel · 发射侧", () => {
  it("广播自动盖身份字段，其余载荷字段原样透传", async () => {
    const ch = createTauriRecordChannel<{ origin?: unknown; ids?: unknown }>({
      event: "app:notification-deleted",
      identityField: "origin",
      selfId: () => "widget-0"
    });
    ch.broadcast({ ids: ["a"] });
    await flush();
    expect(h.emitted).toEqual([{ name: "app:notification-deleted", payload: { origin: "widget-0", ids: ["a"] } }]);
    ch.stop();
  });

  it("无载荷广播按既有形态 emit 空载荷（app:notification-read 的既有协议）", async () => {
    const ch = createTauriRecordChannel({ event: "app:notification-read" });
    ch.broadcast();
    await flush();
    expect(h.emitted).toEqual([{ name: "app:notification-read", payload: undefined }]);
    ch.stop();
  });
});
