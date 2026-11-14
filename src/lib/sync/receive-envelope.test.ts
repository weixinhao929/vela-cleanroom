/**
 * R4-01 · 跨窗接收信封（createRevSeen / subscribeApply）单元回归。
 *
 * 这一层此前的形态是 cross-window.ts 里逐段手抄的七份接收侧协议（回声跳过、
 * 按发送方拒旧、begin/endChannelApply、catch console.error）。本文件只测信封
 * 本身（listen 用替身注入、通道门闩用 sync-gate 的真实现），锁定六条契约：
 *   1. 回声一律拒收，且不吃掉该 sender 的基线；
 *   2. 同一 sender 的 rev 严格递增才采纳（旧 rev 与重发的同 rev 都拒）；
 *   3. 跨 sender 各自记基线，互不压制；
 *   4. rev=0（旧版本载荷）放行，退回后到者胜的兼容行为；
 *   5. accept 拒绝时不进入采纳区段、不调 apply；
 *   6. apply 抛错也要配对 endChannelApply，并调 onError；onApplied 始终最后跑
 *      （widgets 的对账 / 幽灵视图补切依赖这一点）。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { isChannelApplying, resetSyncGateForTests } from "../sync-gate";
import { createRevSeen, subscribeApply, type EnvelopeListen } from "./receive-envelope";

const SELF = "win-self";

/** listen 替身：记录回调与事件名，返回的退订函数把回调摘掉。 */
function fakeListen() {
  const handlers = new Map<string, (e: { payload: unknown }) => void>();
  const listen: EnvelopeListen = async <T>(event: string, cb: (e: { payload: T }) => void) => {
    handlers.set(event, cb as (e: { payload: unknown }) => void);
    return () => {
      handlers.delete(event);
    };
  };
  return {
    listen,
    handlers,
    /** 模拟对端一包到达（payload 可显式给 undefined 验空载荷分支）。 */
    fire(event: string, payload: unknown) {
      handlers.get(event)?.({ payload });
    }
  };
}

beforeEach(() => {
  resetSyncGateForTests();
});

describe("createRevSeen", () => {
  it("回声直接拒收，且不推进该 sender 的基线", () => {
    const seen = createRevSeen(SELF);
    expect(seen({ instanceId: SELF, rev: 99 })).toBe(false);
    // 回声不占用基线：对端同一 sender 名下的低 rev 仍可采纳。
    expect(seen({ instanceId: "peer", rev: 5 })).toBe(true);
    expect(seen({ instanceId: SELF, rev: 1 })).toBe(false);
    expect(seen({ instanceId: "peer", rev: 1 })).toBe(false);
  });

  it("同一 sender 只采纳严格递增的 rev：旧包与重发同 rev 都拒", () => {
    const seen = createRevSeen(SELF);
    expect(seen({ instanceId: "peer", rev: 5 })).toBe(true);
    expect(seen({ instanceId: "peer", rev: 3 })).toBe(false);
    expect(seen({ instanceId: "peer", rev: 5 })).toBe(false);
    expect(seen({ instanceId: "peer", rev: 6 })).toBe(true);
  });

  it("跨 sender 各自记基线：两个窗口交替编辑互不压制", () => {
    const seen = createRevSeen(SELF);
    expect(seen({ instanceId: "peer-a", rev: 5 })).toBe(true);
    // peer-b 的 rev 从 1 起，不该被 peer-a 的 5 挡住。
    expect(seen({ instanceId: "peer-b", rev: 1 })).toBe(true);
    expect(seen({ instanceId: "peer-a", rev: 6 })).toBe(true);
    expect(seen({ instanceId: "peer-b", rev: 2 })).toBe(true);
    expect(seen({ instanceId: "peer-b", rev: 2 })).toBe(false);
  });

  it("rev=0 / 缺 rev（旧版本载荷）放行，退回后到者胜", () => {
    const seen = createRevSeen(SELF);
    expect(seen({ instanceId: "old-build" })).toBe(true);
    expect(seen({ instanceId: "old-build" })).toBe(true);
    expect(seen({ instanceId: "old-build", rev: 0 })).toBe(true);
    expect(seen({ instanceId: "old-build", rev: 0 })).toBe(true);
    // 缺 instanceId 的老包归入 "legacy" 一档，彼此之间同样不因 rev=0 被挡。
    expect(seen({})).toBe(true);
    expect(seen({ rev: 0 })).toBe(true);
    // rev=0 不抬基线：同 sender 随后的正常 rev 仍从 0 起算。
    expect(seen({ instanceId: "peer-zero", rev: 0 })).toBe(true);
    expect(seen({ instanceId: "peer-zero", rev: 1 })).toBe(true);
  });
});

describe("subscribeApply", () => {
  it("按事件名装监听；accept 通过即在通道采纳区段内 apply，结束后门闩复位", async () => {
    const { listen, fire } = fakeListen();
    const apply = vi.fn();
    let applyingInside: boolean | null = null;
    await subscribeApply<{ instanceId?: string; rev?: number; n: number }>(listen, {
      event: "sync:widgets",
      channel: "pomodoro",
      accept: createRevSeen(SELF),
      apply: (payload) => {
        applyingInside = isChannelApplying("pomodoro");
        apply(payload.n);
      }
    });

    fire("sync:widgets", { instanceId: "peer", rev: 1, n: 7 });
    expect(apply).toHaveBeenCalledWith(7);
    expect(applyingInside).toBe(true);
    expect(isChannelApplying("pomodoro")).toBe(false);
  });

  it("accept 拒绝：不进入采纳区段、不调 apply、不调 onApplied", async () => {
    const { listen, fire } = fakeListen();
    const apply = vi.fn();
    const onApplied = vi.fn();
    await subscribeApply(listen, {
      event: "sync:habits",
      channel: "gallery",
      accept: (payload: { ok: boolean }) => payload.ok,
      apply,
      onApplied
    });

    fire("sync:habits", { ok: false });
    expect(apply).not.toHaveBeenCalled();
    expect(onApplied).not.toHaveBeenCalled();
    expect(isChannelApplying("gallery")).toBe(false);

    fire("sync:habits", { ok: true });
    expect(apply).toHaveBeenCalledTimes(1);
    expect(onApplied).toHaveBeenCalledTimes(1);
  });

  it("空载荷丢弃（旧实现各段首行的 if (!e.payload) return）", async () => {
    const { listen, fire } = fakeListen();
    const apply = vi.fn();
    const accept = vi.fn(() => true);
    await subscribeApply(listen, { event: "sync:dock", channel: "pomodoro", accept, apply });

    fire("sync:dock", undefined);
    fire("sync:dock", null);
    expect(accept).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
  });

  it("apply 抛错：仍配对 endChannelApply，调 onError，且 onApplied 照常收尾", async () => {
    const { listen, fire } = fakeListen();
    const boom = new Error("malformed");
    const onError = vi.fn();
    /** onApplied 时刻的同通道门闩状态（收尾必须已退出采纳区段）。 */
    let applyingAtOnApplied: boolean | null = null;
    const order: string[] = [];
    await subscribeApply(listen, {
      event: "sync:widgets",
      channel: "pomodoro",
      apply: () => {
        order.push("apply");
        throw boom;
      },
      onError: (err) => {
        order.push("onError");
        onError(err);
      },
      onApplied: () => {
        order.push("onApplied");
        applyingAtOnApplied = isChannelApplying("pomodoro");
      }
    });

    expect(() => fire("sync:widgets", { instanceId: "peer", rev: 1 })).not.toThrow();
    expect(onError).toHaveBeenCalledWith(boom);
    expect(order).toEqual(["apply", "onError", "onApplied"]);
    // widgets 的对账 / 补切在 apply 失败后也必须跑，且此时门闩已复位。
    expect(applyingAtOnApplied).toBe(false);
    expect(isChannelApplying("pomodoro")).toBe(false);
  });

  it("onApplied 在 apply 之后调用（顺序由 apply → end → onApplied 保证）", async () => {
    const { listen, fire } = fakeListen();
    const order: string[] = [];
    await subscribeApply(listen, {
      event: "sync:shelf",
      channel: "gallery",
      apply: () => order.push("apply"),
      onApplied: () => order.push("onApplied")
    });

    fire("sync:shelf", { instanceId: "peer", rev: 1 });
    expect(order).toEqual(["apply", "onApplied"]);
  });

  it("默认错误文案沿用历史口径（sync:<事件> apply failed），不叠两层 sync:", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { listen, fire } = fakeListen();
      const boom = new Error("bad payload");
      await subscribeApply(listen, {
        event: "sync:z-order",
        channel: "pomodoro",
        apply: () => {
          throw boom;
        }
      });

      fire("sync:z-order", { instanceId: "peer", rev: 1 });
      expect(errSpy).toHaveBeenCalledWith("sync:z-order apply failed", boom);
    } finally {
      errSpy.mockRestore();
    }
  });

  it("返回的退订函数与 listen 同形：调用后不再响应事件", async () => {
    const { listen, fire, handlers } = fakeListen();
    const apply = vi.fn();
    const unlisten = await subscribeApply(listen, { event: "sync:appdock", channel: "gallery", apply });
    expect(handlers.has("sync:appdock")).toBe(true);

    unlisten();
    expect(handlers.has("sync:appdock")).toBe(false);
    fire("sync:appdock", { instanceId: "peer", rev: 1, config: {} });
    expect(apply).not.toHaveBeenCalled();
  });

  it("只看本通道门闩：采纳 widgets 包期间其它通道仍可广播", async () => {
    const { listen, fire } = fakeListen();
    /** apply 时刻的两条门闩快照（在 apply 内断言会被信封的 catch 吞掉，故先取值）。 */
    let sameChannel: boolean | null = null;
    let otherChannel: boolean | null = null;
    await subscribeApply(listen, {
      event: "sync:widgets",
      channel: "pomodoro",
      apply: () => {
        sameChannel = isChannelApplying("pomodoro");
        otherChannel = isChannelApplying("gallery");
      }
    });

    fire("sync:widgets", { instanceId: "peer", rev: 1 });
    // 采纳 widgets 时 endChannelApply 尚未执行 → 同通道为 true；dock 通道不受牵连。
    expect(sameChannel).toBe(true);
    expect(otherChannel).toBe(false);
  });
});
