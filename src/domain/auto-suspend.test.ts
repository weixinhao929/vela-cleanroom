/**
 * C12 自动挂起仲裁器：理由集合 / 控制纪元 / 2h 过期 / 叠加去重的接线契约。
 *
 * 这里的端口用假计时器（running 布尔 + 计数）模拟：`pause` / `resume` 都算一次
 * 用户控制动作，因此会自增纪元——这正是 store `togglePomodoro` 的真实形态。
 */
import { describe, expect, it } from "vitest";
import { AUTO_RESUME_MAX_MS, createAutoSuspendArbiter, type AutoSuspendArbiter } from "./auto-suspend";

interface Harness {
  arbiter: AutoSuspendArbiter;
  /** 模拟用户的「重置 / 停止」：停表 + 自增纪元，但这不是我们的暂停。 */
  userReset: () => void;
  /** 模拟用户手动开始（不经过仲裁器）。 */
  userStart: () => void;
  setRunning: (v: boolean) => void;
  running: () => boolean;
  advance: (ms: number) => void;
  pauses: () => number;
  resumes: () => number;
  epoch: () => number;
}

function harness(opts?: { withEpoch?: boolean; maxSuspendMs?: number }): Harness {
  let running = true;
  let epoch = 1000;
  let t = 1_000_000;
  let pauseCalls = 0;
  let resumeCalls = 0;
  const bump = () => {
    epoch += 1;
  };
  const arbiter = createAutoSuspendArbiter({
    isRunning: () => running,
    pause: () => {
      pauseCalls += 1;
      running = false;
      bump();
    },
    resume: () => {
      resumeCalls += 1;
      running = true;
      bump();
    },
    readEpoch: opts?.withEpoch === false ? undefined : () => epoch,
    now: () => t,
    maxSuspendMs: opts?.maxSuspendMs
  });
  return {
    arbiter,
    userReset: () => {
      running = false;
      bump();
    },
    userStart: () => {
      running = true;
      bump();
    },
    setRunning: (v) => {
      running = v;
    },
    running: () => running,
    advance: (ms) => {
      t += ms;
    },
    pauses: () => pauseCalls,
    resumes: () => resumeCalls,
    epoch: () => epoch
  };
}

describe("自动挂起仲裁器 · 基本暂停 / 续跑", () => {
  it("正常游戏暂停：首次挂起暂停一次，退出后自动续跑", () => {
    const h = harness();
    expect(h.arbiter.beginAutoSuspend("game")).toBe(true);
    expect(h.pauses()).toBe(1);
    expect(h.running()).toBe(false);

    const out = h.arbiter.endAutoSuspend("game");
    expect(out).toMatchObject({ resumed: true, allowed: true, blockedBy: "none" });
    expect(h.resumes()).toBe(1);
    expect(h.running()).toBe(true);
  });

  it("目标未在运行时既不暂停也不登记理由（退出不会凭空开跑）", () => {
    const h = harness();
    h.setRunning(false);
    expect(h.arbiter.beginAutoSuspend("game")).toBe(false);
    expect(h.pauses()).toBe(0);
    expect(h.arbiter.snapshot().suspended).toBe(false);

    const out = h.arbiter.endAutoSuspend("game");
    expect(out).toMatchObject({ resumed: false, allowed: false, blockedBy: "not-suspended" });
    expect(h.resumes()).toBe(0);
  });

  it("同一理由重复登记（presence 每 30s 重发）只暂停一次", () => {
    const h = harness();
    h.arbiter.beginAutoSuspend("idle");
    h.arbiter.beginAutoSuspend("idle");
    h.arbiter.beginAutoSuspend("idle");
    expect(h.pauses()).toBe(1);

    expect(h.arbiter.endAutoSuspend("idle")).toMatchObject({ resumed: true });
    expect(h.resumes()).toBe(1);
  });
});

describe("自动挂起仲裁器 · 用户接管", () => {
  it("游戏暂停期间用户「重置」：退出后不自动续跑", () => {
    const h = harness();
    h.arbiter.beginAutoSuspend("game");
    /* 用户回来点重置：停表 + 自增纪元（不是我们的暂停）。 */
    h.userReset();
    const out = h.arbiter.endAutoSuspend("game");
    expect(out).toMatchObject({ resumed: false, allowed: false, blockedBy: "user-takeover" });
    expect(h.resumes()).toBe(0);
    expect(h.running()).toBe(false);
  });

  it("空闲暂停仍按控制纪元判定（F8-03 语义不变）", () => {
    const h = harness();
    h.arbiter.beginAutoSuspend("idle");
    const epochAtSuspend = h.epoch();
    h.advance(60_000);
    /* 用户没动过表：唯一阻断只剩「理由还挂着」（presence 仍 idle）。 */
    expect(h.arbiter.autoResumeDecision()).toMatchObject({ allowed: false, blockedBy: "still-suspended" });
    /* 回到 active：最后一个理由退出即续跑。 */
    expect(h.arbiter.endAutoSuspend("idle")).toMatchObject({ resumed: true, blockedBy: "none" });
    expect(h.epoch()).toBeGreaterThan(epochAtSuspend);

    /* 再挂一次：这次用户动过表（重置）。 */
    h.arbiter.beginAutoSuspend("idle");
    h.userReset();
    expect(h.arbiter.endAutoSuspend("idle")).toMatchObject({ resumed: false, blockedBy: "user-takeover" });
  });

  it("没有纪元语义的目标：已在运行时只放行不反向 toggle", () => {
    const h = harness({ withEpoch: false });
    h.arbiter.beginAutoSuspend("game");
    /* 目标被别处恢复（例如用户点迷你窗的继续按钮）。 */
    h.setRunning(true);
    const out = h.arbiter.endAutoSuspend("game");
    expect(out).toMatchObject({ allowed: true, resumed: false });
    expect(h.resumes()).toBe(0);
    expect(h.running()).toBe(true);
  });
});

describe("自动挂起仲裁器 · 理由叠加", () => {
  it("游戏与空闲同时成立：只暂停一次，退出一个不续跑", () => {
    const h = harness();
    expect(h.arbiter.beginAutoSuspend("game")).toBe(true);
    /* 全屏游戏期间用户当然也没动键鼠：空闲理由叠加，但不能再 toggle。 */
    expect(h.arbiter.beginAutoSuspend("idle")).toBe(false);
    expect(h.pauses()).toBe(1);
    expect(h.arbiter.snapshot().reasons).toEqual(["game", "idle"]);

    /* 退出游戏，人还没回来（presence 仍 idle）：不许续跑。 */
    expect(h.arbiter.endAutoSuspend("game")).toMatchObject({ resumed: false, blockedBy: "still-suspended" });
    expect(h.resumes()).toBe(0);
    expect(h.running()).toBe(false);

    /* 回到键鼠：最后一个理由退出，续跑一次。 */
    expect(h.arbiter.endAutoSuspend("idle")).toMatchObject({ resumed: true });
    expect(h.resumes()).toBe(1);
    expect(h.running()).toBe(true);
  });

  it("退出一个从未登记过的理由不会动目标", () => {
    const h = harness();
    expect(h.arbiter.endAutoSuspend("idle")).toMatchObject({ resumed: false, blockedBy: "not-suspended" });
    expect(h.resumes()).toBe(0);
    expect(h.running()).toBe(true);
  });
});

describe("自动挂起仲裁器 · 过期与复位", () => {
  it("挂起超过 2h 不再自动续跑（与 store 的段过期同口径）", () => {
    const h = harness();
    h.arbiter.beginAutoSuspend("idle");
    h.advance(AUTO_RESUME_MAX_MS + 1);
    expect(h.arbiter.snapshot().expired).toBe(true);
    expect(h.arbiter.autoResumeDecision()).toMatchObject({ allowed: false, blockedBy: "expired" });
    expect(h.arbiter.endAutoSuspend("idle")).toMatchObject({ resumed: false, blockedBy: "expired" });
    expect(h.resumes()).toBe(0);
  });

  it("maxSuspendMs <= 0 表示不设上限", () => {
    const h = harness({ maxSuspendMs: 0 });
    h.arbiter.beginAutoSuspend("idle");
    h.advance(AUTO_RESUME_MAX_MS * 10);
    expect(h.arbiter.snapshot().expired).toBe(false);
    expect(h.arbiter.endAutoSuspend("idle")).toMatchObject({ resumed: true });
  });

  it("resetAutoSuspend 清空状态且不触发任何动作", () => {
    const h = harness();
    h.arbiter.beginAutoSuspend("game");
    h.arbiter.resetAutoSuspend();
    expect(h.arbiter.snapshot()).toMatchObject({ reasons: [], suspended: false, suspendedAt: 0, epochAtSuspend: 0 });
    expect(h.pauses()).toBe(1);
    expect(h.resumes()).toBe(0);
    expect(h.arbiter.endAutoSuspend("game")).toMatchObject({ resumed: false, blockedBy: "not-suspended" });
  });
});
