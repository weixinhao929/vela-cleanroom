/**
 * 待确认外部日程的数据面（FF-07 回归）。
 *
 * `acceptPlan` / `declinePlan` / `listPendingPlans` 走 `invokeWithTimeout`
 * （10s）：主窗忙/挂起时裸 `invoke` 永不 settle，卡片 busy 只能等 `finally`
 * 复位，同意/拒绝按钮全 disabled → 整批日程卡死。用例断言三条命令都带超时、
 * 超时以可识别的错误 reject（`isIngestTimeout`），且成功路径载荷透传不变。
 *
 * 走真实 `@tauri-apps/api/core` 的 mock 而非替掉 `lib/tauri` 的
 * `invokeWithTimeout`：后者是包装器，模块内引用的是**原始** invoke，
 * mock 掉包装器就测不到超时实现本身。
 *
 * 适配器工厂在本文件必须**同步**返回（所以适配器在 `vi.hoisted` 里先取）：
 * `lib/tauri.invoke` 内部是 `await import("@tauri-apps/api/core")`，异步
 * 工厂会让这次 import 在假定时器下排到 10s 超时之后——超时用例就再也
 * 看不到「命令确实发出去了」。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { tauriMock, coreInvoke } = await vi.hoisted(async () => ({
  tauriMock: await import("../../test/tauri-mock"),
  coreInvoke: vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>()
}));

vi.mock("@tauri-apps/api/core", () => tauriMock.coreMock((cmd, args) => coreInvoke(cmd, args)));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ label: "widget-0" })
}));

import {
  acceptPlan,
  declinePlan,
  isIngestTimeout,
  listPendingPlans,
  rememberResolved,
  RESOLVED_PLANS_CAP
} from "./pending-ingest";
import type { IngestPlanPayload } from "../../domain/schedule-ingest";

const win = window as unknown as Record<string, unknown>;

const payload: IngestPlanPayload = {
  planId: "p1",
  batchId: "b1",
  source: "agent",
  timezone: "Asia/Shanghai",
  timetable: null,
  items: [],
  itemsDigest: "abc",
  expiresAt: Date.now() + 60_000
};

/** 永不 settle 的 IPC：模拟主窗挂起。 */
const hangForever = () => new Promise<never>(() => {});

/** 推进假定时器到超时之后，等 reject 落地。 */
async function expectTimeout(p: Promise<unknown>) {
  const caught = p.then(
    () => ({ ok: true as const }),
    (err: unknown) => ({ ok: false as const, err })
  );
  await vi.advanceTimersByTimeAsync(10_000);
  const r = await caught;
  expect(r.ok).toBe(false);
  if (!r.ok) {
    expect(r.err).toBeInstanceOf(Error);
    expect((r.err as Error).message).toMatch(/timed out after 10000ms/);
    expect(isIngestTimeout(r.err)).toBe(true);
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  coreInvoke.mockReset();
  win.__TAURI_INTERNALS__ = {};
});

afterEach(() => {
  vi.useRealTimers();
  delete win.__TAURI_INTERNALS__;
});

describe("pending-ingest · FF-07 IPC 超时", () => {
  it("acceptPlan 超时：10s 后 reject，错误可识别为超时（调用方可复位 busy 重试）", async () => {
    coreInvoke.mockImplementation(hangForever);
    await expectTimeout(acceptPlan(payload, [], undefined));
    expect(coreInvoke).toHaveBeenCalledWith("apply_ingest_plan", expect.anything());
  });

  it("declinePlan 超时：回执同样不被无限等待", async () => {
    coreInvoke.mockImplementation(hangForever);
    await expectTimeout(declinePlan(payload));
    expect(coreInvoke).toHaveBeenCalledWith("commit_ingest_plan", expect.anything());
  });

  it("listPendingPlans 超时：拉取不会永久挂着（调用方渲染重试入口）", async () => {
    coreInvoke.mockImplementation(hangForever);
    await expectTimeout(listPendingPlans());
    expect(coreInvoke).toHaveBeenCalledWith("list_pending_ingest_plans", undefined);
  });

  it("成功路径不受超时影响：处置结果与载荷原样透传", async () => {
    coreInvoke.mockResolvedValue({ kind: "applied" });
    const r = await acceptPlan(payload, [], undefined, new Set([0]));
    expect(r).toEqual({ kind: "applied" });
    const [cmd, args] = coreInvoke.mock.calls[0];
    expect(cmd).toBe("apply_ingest_plan");
    expect(args).toEqual({
      payload: {
        planId: "p1",
        batchId: "b1",
        source: "agent",
        timezone: "Asia/Shanghai",
        timetable: null,
        items: [],
        itemsDigest: "abc",
        syncToTodoist: [0]
      }
    });
    // 定时器已被 clear：超时不会在成功后再掷错。
    expect(vi.getTimerCount()).toBe(0);
  });

  it("Rust 侧拒绝原样透出，不被误判为超时", async () => {
    coreInvoke.mockRejectedValue("计划已过期");
    await expect(declinePlan(payload)).rejects.toBe("计划已过期");
    expect(isIngestTimeout(new Error("计划已过期"))).toBe(false);
  });

  it("浏览器模式（无 Tauri 运行时）不触达 IPC", async () => {
    delete win.__TAURI_INTERNALS__;
    await expect(listPendingPlans()).resolves.toEqual([]);
    expect(coreInvoke).not.toHaveBeenCalled();
  });
});

/* F8-09：通知中心的「已处置 planId」集合此前只增不减——挂住期间每次处置都
   留一条，Agent 频繁投递时缓慢泄漏。记入走上限，超限丢最早一条。 */
describe("已处置 planId 的有界集合（F8-09）", () => {
  it("未超上限时逐条记录、不误删", () => {
    const set = new Set<string>();
    rememberResolved(set, "p1");
    rememberResolved(set, "p2");
    expect([...set]).toEqual(["p1", "p2"]);
  });

  it("超过上限后丢最早一条，容量恒定", () => {
    const set = new Set<string>();
    for (let i = 0; i < RESOLVED_PLANS_CAP + 2; i++) rememberResolved(set, `p${i}`);
    expect(set.size).toBe(RESOLVED_PLANS_CAP);
    // 最早的 p0/p1 被挤掉，最新的仍在（按插入顺序丢）。
    expect(set.has("p0")).toBe(false);
    expect(set.has("p1")).toBe(false);
    expect(set.has(`p${RESOLVED_PLANS_CAP + 1}`)).toBe(true);
  });
});
