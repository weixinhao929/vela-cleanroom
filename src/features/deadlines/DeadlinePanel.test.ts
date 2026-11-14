/**
 * DDL 多档提醒扫描（FF-06 回归）。
 *
 * 旧顺序是「先 markReminded（写 localStorage 去重键）→ 再判在途/退避早退」：
 * 早退那一拍标记已落盘、store 的 `notifiedTiers` 未推进，下一拍 `fresh` 恒空，
 * 但档位仍被写进 `notifiedTiers`——该档位在「localStorage + store」两条通道上
 * 都被判「已发」，永不再提醒。现在顺序为「判在途/退避 → 抢标记 → 通知 →
 * 推进 tiers」，早退路径不写任何标记。
 *
 * 用例直接驱动 `scanDeadlineTiers`（从面板里抽出的纯函数，现已随 primary 单
 * 驱动迁到 `deadline-reminders.ts`，本地存储/通知面可注入），不挂 React 渲染，
 * 时序断言全部同步可见。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Deadline } from "../../domain/schemas";
import { scanDeadlineTiers, type TierNotification, type TierScanDeps } from "./deadline-reminders";

const NOW = new Date("2026-10-24T10:00:00.000Z");
const TODAY = "2026-10-24";
/** DDL 去重键前缀（与组件内的常量同值）。 */
const TIER_PREFIX = "focus-desk.ddl-tier.";

const deadline = (over: Partial<Deadline> = {}): Deadline => ({
  id: "d1",
  title: "交报告",
  dueAt: new Date(NOW.getTime() + 5 * 60 * 1000).toISOString(), // 5 分钟后到期
  notified: false,
  completed: false,
  notifiedTiers: [],
  repeat: "none",
  ...over
});

/** 只做中文直传的翻译桩。 */
const tr = (s: string) => s;

function makeDeps(over: Partial<TierScanDeps> = {}) {
  const notify = vi.fn<(n: TierNotification) => void>();
  const setTiers = vi.fn<(id: string, tiers: string[]) => Promise<void>>(() => Promise.resolve());
  const deps: TierScanDeps = {
    nowMs: NOW.getTime(),
    todayKey: TODAY,
    tr,
    inFlight: new Set<string>(),
    retryAt: new Map<string, number>(),
    retryBackoffMs: 60_000,
    setTiers,
    notify,
    ...over
  };
  return { deps, notify, setTiers };
}

/** 当前已写入的去重键（默认 localStorage 版 markReminded 的痕迹）。 */
const storedKeys = () =>
  Object.keys(localStorage)
    .filter((k) => k.startsWith(TIER_PREFIX))
    .sort();

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("scanDeadlineTiers · FF-06 派发顺序", () => {
  it("在途早退不占标记：同一 id 在途时下一拍照常提醒", async () => {
    const d = deadline();
    const { deps, notify, setTiers } = makeDeps({ inFlight: new Set([d.id]) });

    // 第一拍：该 id 已有派发在途 → 整轮跳过，且绝不写 localStorage 标记。
    scanDeadlineTiers([d], deps);
    expect(notify).not.toHaveBeenCalled();
    expect(setTiers).not.toHaveBeenCalled();
    expect(storedKeys()).toEqual([]);

    // 在途结束（上一拍终于 settle）后，下一拍照常派发到「最高已到点档」。
    deps.inFlight.delete(d.id);
    deps.nowMs = NOW.getTime() + 1000;
    scanDeadlineTiers([d], deps);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(setTiers).toHaveBeenCalledWith(d.id, ["24h", "1h", "10min"]);
    // 标记也在真正派发时才写入（此时才是「已发」）。
    expect(storedKeys()).toHaveLength(3);
    await Promise.resolve();
  });

  it("失败退避早退同样不占标记：退避窗口过后仍能提醒", async () => {
    const d = deadline();
    const retryAt = new Map<string, number>([[d.id, NOW.getTime() + 60_000]]);
    const { deps, notify } = makeDeps({ retryAt });

    scanDeadlineTiers([d], deps);
    expect(notify).not.toHaveBeenCalled();
    expect(storedKeys()).toEqual([]);

    deps.nowMs = NOW.getTime() + 60_000; // 退避到点
    scanDeadlineTiers([d], deps);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("正常派发：只发一条「到期/剩余」通知并推进全部到点档位", async () => {
    const d = deadline({ dueAt: new Date(NOW.getTime() + 2 * 60 * 60 * 1000).toISOString() });
    const { deps, notify, setTiers } = makeDeps();

    scanDeadlineTiers([d], deps);
    expect(notify).toHaveBeenCalledWith({
      overdue: false,
      title: "DDL 即将到期",
      body: "交报告 · 还有 2 小时"
    });
    // 2 小时后只剩 24h 档到点；1h / 10min 未到点，不得提前标记。
    expect(setTiers).toHaveBeenCalledWith(d.id, ["24h"]);
    await Promise.resolve();
    // 持久化成功后清掉在途与退避。
    expect(deps.inFlight.has(d.id)).toBe(false);
    expect(deps.retryAt.has(d.id)).toBe(false);
  });

  it("已到期（remaining ≤ 0）时 overdue=true，正文用「已到期」", () => {
    const d = deadline({ dueAt: new Date(NOW.getTime() - 60_000).toISOString() });
    const { deps, notify } = makeDeps();

    scanDeadlineTiers([d], deps);
    expect(notify).toHaveBeenCalledWith({ overdue: true, title: "DDL 即将到期", body: "交报告 · 已到期" });
  });

  it("跨窗已抢占（mark 全 false）：不重复发声，但 store 仍推进档位", () => {
    const d = deadline();
    const { deps, notify, setTiers } = makeDeps({ mark: () => false });

    scanDeadlineTiers([d], deps);
    expect(notify).not.toHaveBeenCalled();
    expect(setTiers).toHaveBeenCalledWith(d.id, ["24h", "1h", "10min"]);
  });

  it("持久化失败：释放在途并写入退避窗口", async () => {
    const d = deadline();
    const setTiers = vi.fn<(id: string, tiers: string[]) => Promise<void>>(() => Promise.reject(new Error("ipc down")));
    const { deps } = makeDeps({ setTiers });

    scanDeadlineTiers([d], deps);
    await Promise.resolve();
    await Promise.resolve();
    expect(deps.inFlight.has(d.id)).toBe(false);
    expect(deps.retryAt.get(d.id)).toBe(NOW.getTime() + 60_000);
  });

  it("已完成 / 无到点档位 / 到点时间非法：一律不动作", () => {
    const { deps, notify, setTiers } = makeDeps();
    scanDeadlineTiers(
      [
        deadline({ id: "done", completed: true }),
        deadline({ id: "far", dueAt: new Date(NOW.getTime() + 48 * 60 * 60 * 1000).toISOString() }),
        deadline({ id: "bad", dueAt: "not-a-date" }),
        // 已发过全部档位的条目
        deadline({ id: "sent", notifiedTiers: ["24h", "1h", "10min"] })
      ],
      deps
    );
    expect(notify).not.toHaveBeenCalled();
    expect(setTiers).not.toHaveBeenCalled();
    expect(storedKeys()).toEqual([]);
  });
});
