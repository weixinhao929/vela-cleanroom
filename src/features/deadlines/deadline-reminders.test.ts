/**
 * DDL 多档提醒的 primary 单驱动（R4-07）。
 *
 * 扫描此前挂在 `DeadlinePanel` 的 useEffect 上（面板自己的 30s `useNow` 节拍）：
 * 面板不在画布上 / 未挂载时提醒整体静默。这里验的是**调度层**：
 * - 总开关（实例配置 `multiTierRemind`，任一存活实例开着即扫；画布无面板按默认开）；
 * - 到点派发（notify + `setDeadlineTiers` 同步推进）；
 * - 同档位第二轮不重复；
 * - `document.hidden` 跳过当轮，回来后下一轮补上。
 *
 * 扫描器本身的 FF-06 顺序（判在途 → 抢标记 → 通知 → 推进）由
 * `DeadlinePanel.test.ts` 直驱 `scanDeadlineTiers` 覆盖。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Deadline } from "../../domain/schemas";
import { useAppStore } from "../../store/app-store";
import { useWidgetStore } from "../../widget/widget-store";
import {
  DEADLINE_REMINDER_SCAN_MS,
  deadlineTierRemindEnabled,
  runDeadlineReminderTick,
  startDeadlineReminderScheduler,
  type TierNotification
} from "./deadline-reminders";

const NOW = new Date("2026-10-24T10:00:00.000Z");

/** 5 分钟后到期（三个档位全部到点）。 */
const deadline = (over: Partial<Deadline> = {}): Deadline => ({
  id: "d1",
  title: "交报告",
  dueAt: new Date(NOW.getTime() + 5 * 60 * 1000).toISOString(),
  notified: false,
  completed: false,
  notifiedTiers: [],
  repeat: "none",
  ...over
});

const configKey = (id: string) => `focus-desk.widget-config.${id}.v1`;

/** 把一张 DDL 面板登记到活动视图（存活），并按需写实例配置。 */
function seedDeadlinePanel(instanceId: string, config: Record<string, unknown> = {}): void {
  useWidgetStore.setState((s) => ({
    instances: [
      ...s.instances.filter((i) => i.id !== instanceId),
      { id: instanceId, type: "deadlines", x: 0, y: 0, w: 320, h: 220, z: 1 }
    ]
  }));
  if (Object.keys(config).length > 0) localStorage.setItem(configKey(instanceId), JSON.stringify(config));
}

const tiersOf = (id: string) => useAppStore.getState().deadlines.find((d) => d.id === id)?.notifiedTiers ?? [];

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  useAppStore.setState({ deadlines: [] });
  useWidgetStore.setState({ instances: [], trash: [], views: [{ id: "home", name: "Home" }], activeView: "home" });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("deadlineTierRemindEnabled（实例配置总开关）", () => {
  it("实例显式关掉「启用多档提醒」→ 本轮不扫描、不发通知", () => {
    seedDeadlinePanel("ddl1", { multiTierRemind: false });
    const notify = vi.fn<(n: TierNotification) => void>();
    const setTiers = vi.fn<(id: string, tiers: string[]) => Promise<void>>(() => Promise.resolve());

    expect(deadlineTierRemindEnabled()).toBe(false);
    expect(runDeadlineReminderTick(NOW, { deadlines: [deadline()], notify, setTiers })).toBe(false);
    expect(notify).not.toHaveBeenCalled();
    expect(setTiers).not.toHaveBeenCalled();
  });

  it("多实例取并集：一个关掉、另一个没动（默认开）→ 照常提醒", () => {
    seedDeadlinePanel("ddl1", { multiTierRemind: false });
    seedDeadlinePanel("ddl2");
    expect(deadlineTierRemindEnabled()).toBe(true);
  });

  it("画布上一个 DDL 面板都没有时按默认开（提醒不随面板挂载消失）", () => {
    expect(useWidgetStore.getState().instances).toHaveLength(0);
    expect(deadlineTierRemindEnabled()).toBe(true);
  });
});

describe("runDeadlineReminderTick（单轮派发）", () => {
  it("到点 DDL：发一条通知并推进全部到点档位", () => {
    const d = deadline();
    useAppStore.setState({ deadlines: [d] });
    const notify = vi.fn<(n: TierNotification) => void>();
    const setTiers = vi.fn<(id: string, tiers: string[]) => Promise<void>>(() => Promise.resolve());

    expect(runDeadlineReminderTick(NOW, { notify, setTiers })).toBe(true);
    expect(notify).toHaveBeenCalledWith({
      overdue: false,
      title: "DDL 即将到期",
      body: "交报告 · 还有 5 分钟"
    });
    expect(setTiers).toHaveBeenCalledWith(d.id, ["24h", "1h", "10min"]);
  });

  it("同档位第二轮不重复提醒；store 推进后彻底静默", async () => {
    const d = deadline();
    useAppStore.setState({ deadlines: [d] });
    const notify = vi.fn<(n: TierNotification) => void>();
    const setTiers = vi.fn<(id: string, tiers: string[]) => Promise<void>>(() => Promise.resolve());

    runDeadlineReminderTick(NOW, { notify, setTiers });
    await Promise.resolve(); // 等第一轮 setTiers settle（清在途）
    // 第二轮：跨窗档位标记挡掉重复通知，但 store 推进照旧（失败补写通道）。
    runDeadlineReminderTick(NOW, { notify, setTiers });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(setTiers).toHaveBeenCalledTimes(2);

    // store 已推进到最高档：第三轮不再派发、不再写库。
    useAppStore.setState((s) => ({
      deadlines: s.deadlines.map((x) => (x.id === d.id ? { ...x, notifiedTiers: ["24h", "1h", "10min"] } : x))
    }));
    setTiers.mockClear();
    runDeadlineReminderTick(NOW, { notify, setTiers });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(setTiers).not.toHaveBeenCalled();
  });

  it("已完成 / 远未到点的 DDL 不派发", () => {
    useAppStore.setState({
      deadlines: [
        deadline({ id: "done", completed: true }),
        deadline({ id: "far", dueAt: new Date(NOW.getTime() + 48 * 60 * 60 * 1000).toISOString() })
      ]
    });
    const notify = vi.fn<(n: TierNotification) => void>();
    const setTiers = vi.fn<(id: string, tiers: string[]) => Promise<void>>(() => Promise.resolve());

    runDeadlineReminderTick(NOW, { notify, setTiers });
    expect(notify).not.toHaveBeenCalled();
    expect(setTiers).not.toHaveBeenCalled();
  });
});

describe("startDeadlineReminderScheduler（主窗单驱动）", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  it("首轮立即扫描（不等 30s），之后按 30s 节拍且去重", () => {
    useAppStore.setState({ deadlines: [deadline({ id: "s1" })] });
    const stop = startDeadlineReminderScheduler();
    // 未推进任何定时器：启动当下就把到点档位写进 store（面板是否挂载无关）。
    expect(tiersOf("s1")).toEqual(["24h", "1h", "10min"]);
    const before = useAppStore.getState().deadlines;
    vi.advanceTimersByTime(DEADLINE_REMINDER_SCAN_MS);
    // 同档位已发：后续节拍不再改 store。
    expect(useAppStore.getState().deadlines).toBe(before);
    stop();
  });

  it("document.hidden 时跳过当轮；回到可见后下一轮补上", () => {
    useAppStore.setState({ deadlines: [deadline({ id: "s2" })] });
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    const stop = startDeadlineReminderScheduler();
    expect(tiersOf("s2")).toEqual([]); // 首轮也被隐藏门挡住
    vi.advanceTimersByTime(DEADLINE_REMINDER_SCAN_MS);
    expect(tiersOf("s2")).toEqual([]);
    // 回到可见：下一个 30s 节拍照常派发（隐藏期不算错过）。
    hidden.mockReturnValue(false);
    vi.advanceTimersByTime(DEADLINE_REMINDER_SCAN_MS);
    expect(tiersOf("s2")).toEqual(["24h", "1h", "10min"]);
    hidden.mockRestore();
    stop();
  });

  it("停止后不再扫描（cleanup 与挂载成对）", () => {
    useAppStore.setState({ deadlines: [deadline({ id: "s3" })] });
    const stop = startDeadlineReminderScheduler();
    stop();
    useAppStore.setState({ deadlines: [deadline({ id: "s4" })] });
    vi.advanceTimersByTime(DEADLINE_REMINDER_SCAN_MS * 3);
    expect(tiersOf("s4")).toEqual([]);
  });
});
