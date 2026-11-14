/**
 * P1-02 回归：落盘窗的回执判据必须是 Rust 下发的 `commitRequired`，
 * 不能再用 `source === "todoist"` 推断「这是直投、没有计划要释放」。
 *
 * 事故成因：两条通道的载荷 `source` 都是 `todoist`——
 *  - 确认门开：`apply_ingest_plan` → `emit_apply`（计划已登记，**必须**回执）；
 *  - 确认门关：`todoist.rs::deliver` → `emit_apply`（计划不存在，**不该**回执）。
 * 旧代码用 source 判通道，把前者也一起跳过回执 → 计划永远停在 `Fresh`，
 * 下一轮 diff 把同一批再投一次，用户反复看到同一张待确认卡、点同意也「无效」。
 *
 * 本文件只渲染 `<ScheduleIngestHost/>` + 手工投递 `ingest:apply` 事件，
 * 断言真正发给 Rust 的 `commit_ingest_plan` 参数——即生产路径本身。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, waitFor } from "@testing-library/react";

const h = vi.hoisted(() => ({
  handlers: new Map<string, (e: { payload: unknown }) => void>(),
  invokeMock: vi.fn(async (_cmd: string, _args?: unknown) => null),
  applyMock: vi.fn(async (_items: unknown, _tt: unknown, _x: unknown, _src: unknown, _tz: unknown, _sync: unknown) => ({
    written: 1,
    skipped: 0,
    error: ""
  })),
  toastMock: vi.fn()
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, cb: (e: { payload: unknown }) => void) => {
    h.handlers.set(name, cb);
    return () => h.handlers.delete(name);
  })
}));

vi.mock("../../lib/tauri", () => ({
  isTauri: () => true,
  invoke: (cmd: string, args?: unknown) => h.invokeMock(cmd, args)
}));

vi.mock("../../components/ToastHost", () => ({
  pushAppToast: (...args: unknown[]) => h.toastMock(...args)
}));

vi.mock("./ingest-writer", () => ({
  applyIngestItems: (
    items: unknown,
    timetable: unknown,
    excluded: unknown,
    source: unknown,
    timezone: unknown,
    sync: unknown
  ) => h.applyMock(items, timetable, excluded, source, timezone, sync)
}));

import { ScheduleIngestHost } from "./ScheduleIngestHost";

/** 一条合法的最小批次（event 条目，无需 timetable）。 */
function applyPayload(over: Record<string, unknown> = {}) {
  return {
    planId: "plan-1",
    batchId: "batch-1",
    source: "todoist",
    timezone: "Asia/Shanghai",
    timetable: null,
    items: [{ kind: "event", title: "组会", date: "2026-11-02", startTime: "09:00" }],
    itemsDigest: "digest-1",
    syncToTodoist: [],
    ...over
  };
}

/** 投递一条 `ingest:apply` 并等到回调里的异步落盘/回执跑完。 */
async function fireApply(payload: Record<string, unknown>) {
  await waitFor(() => expect(h.handlers.has("ingest:apply")).toBe(true));
  const handler = h.handlers.get("ingest:apply")!;
  await act(async () => {
    handler({ payload });
    await Promise.resolve();
  });
}

function commitCalls() {
  return h.invokeMock.mock.calls.filter(([cmd]) => cmd === "commit_ingest_plan");
}

describe("P1-02 ScheduleIngestHost · 回执判据", () => {
  beforeEach(() => {
    h.handlers.clear();
    h.invokeMock.mockClear();
    h.applyMock.mockClear();
    h.toastMock.mockClear();
  });

  it("commitRequired=true 时回执 committed——即便 source 是 todoist（确认门路径）", async () => {
    render(<ScheduleIngestHost />);
    await fireApply(applyPayload({ commitRequired: true }));

    await waitFor(() => expect(commitCalls()).toHaveLength(1));
    const [, args] = commitCalls()[0];
    expect(args).toMatchObject({
      payload: { planId: "plan-1", batchId: "batch-1", status: "committed", written: 1, skipped: 0 }
    });
  });

  it("commitRequired=false 时不回执——直投路径没有计划可释放", async () => {
    render(<ScheduleIngestHost />);
    await fireApply(applyPayload({ planId: "todoist:abc", commitRequired: false }));

    // 落盘仍然发生（直投要写数据），只是不回执。
    await waitFor(() => expect(h.applyMock).toHaveBeenCalledTimes(1));
    expect(commitCalls()).toHaveLength(0);
  });

  it("落盘失败时回执 rejected（计划据此结束，不再重投）", async () => {
    h.applyMock.mockResolvedValueOnce({ written: 0, skipped: 0, error: "写入失败" });
    render(<ScheduleIngestHost />);
    await fireApply(applyPayload({ commitRequired: true }));

    await waitFor(() => expect(commitCalls()).toHaveLength(1));
    const [, args] = commitCalls()[0];
    expect(args).toMatchObject({ payload: { status: "rejected", error: "写入失败" } });
  });

  it("批次校验失败时也回执 rejected——否则确认门下的坏批次会永久挂在待确认", async () => {
    render(<ScheduleIngestHost />);
    // 批次级失败（source 为空）→ 整批拒绝；条目级失败只会进 rejected 列表。
    await fireApply(applyPayload({ commitRequired: true, source: "" }));

    await waitFor(() => expect(commitCalls()).toHaveLength(1));
    const [, args] = commitCalls()[0];
    expect(args).toMatchObject({ payload: { status: "rejected" } });
    // 校验没通过就不该进写路径。
    expect(h.applyMock).not.toHaveBeenCalled();
  });

  it("旧载荷缺 commitRequired 时不回执（保守方向，与旧行为一致）", async () => {
    render(<ScheduleIngestHost />);
    await fireApply(applyPayload({ planId: "legacy", source: "agent:x" }));

    await waitFor(() => expect(h.applyMock).toHaveBeenCalledTimes(1));
    expect(commitCalls()).toHaveLength(0);
  });
});
