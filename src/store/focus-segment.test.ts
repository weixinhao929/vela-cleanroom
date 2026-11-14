import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { focusSegment } from "./focus-segment";

/**
 * focus-segment 单元测试：番茄钟「段」元数据（开始时刻 / 墙钟锚点 / 计划 /
 * 加时 / 暂停时刻）的唯一拥有者。app-store 的各写路径都经由这里，因此本文件
 * 锁住三件事：墙钟走秒的数学与边界、暂停时间不计入、跨窗载荷的逐键形状。
 */

const T0 = new Date(2026, 7, 18, 10, 0, 0).getTime();
const seconds = (n: number) => n * 1000;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(T0));
  focusSegment.clear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("begin / read", () => {
  it("记开始时刻、计划与锚点基准，并把上一段的加时/暂停残值归零", () => {
    // 制造上一段的残值：加时 + 暂停。
    focusSegment.begin({ startedAt: "2026-08-18T01:00:00.000Z", plannedSeconds: 1500, remainingSeconds: 1500 });
    focusSegment.adjust(60, 1560);
    focusSegment.pause();

    focusSegment.begin({ startedAt: "2026-08-18T02:00:00.000Z", plannedSeconds: 1500, remainingSeconds: 1500 });

    expect(focusSegment.read()).toEqual({
      startedAt: "2026-08-18T02:00:00.000Z",
      anchorMs: T0,
      baseSeconds: 1500,
      plannedAtStart: 1500,
      adjustSeconds: 0,
      pausedAt: null
    });
  });

  it("read() 是快照：改动返回值不影响内部状态", () => {
    focusSegment.begin({ startedAt: "2026-08-18T02:00:00.000Z", plannedSeconds: 1500, remainingSeconds: 1500 });
    const snap = focusSegment.read() as { anchorMs: number | null; plannedAtStart: number };
    snap.anchorMs = null;
    snap.plannedAtStart = 1;

    expect(focusSegment.read().anchorMs).toBe(T0);
    expect(focusSegment.plannedSeconds()).toBe(1500);
  });

  it("正计时段无计划时长（plannedSeconds 传 0）", () => {
    focusSegment.begin({ startedAt: "2026-08-18T02:00:00.000Z", plannedSeconds: 0, remainingSeconds: 0 });
    expect(focusSegment.plannedSeconds()).toBeNull();
    expect(focusSegment.read().baseSeconds).toBe(0);
  });
});

describe("pause / resume", () => {
  it("暂停清锚点并记录暂停时刻：冻结的 remaining 不随墙钟前进", () => {
    focusSegment.begin({ startedAt: "2026-08-18T02:00:00.000Z", plannedSeconds: 1500, remainingSeconds: 1500 });
    vi.setSystemTime(new Date(T0 + seconds(100)));
    focusSegment.pause();

    expect(focusSegment.read().anchorMs).toBeNull();
    expect(focusSegment.read().pausedAt).toBe(T0 + seconds(100));

    // 暂停 10 分钟后：无锚点，wallRemaining 回退到调用方给的冻结值。
    vi.setSystemTime(new Date(T0 + seconds(700)));
    expect(focusSegment.wallRemaining({ remainingSeconds: 1400, timerMode: "countdown" })).toBe(1400);
  });

  it("pause(now) 可显式传入暂停时刻", () => {
    focusSegment.begin({ startedAt: "2026-08-18T02:00:00.000Z", plannedSeconds: 1500, remainingSeconds: 1500 });
    focusSegment.pause(T0 + seconds(42));
    expect(focusSegment.read().pausedAt).toBe(T0 + seconds(42));
  });

  it("恢复：只重排锚点 + 清暂停时刻，开始时刻/计划/加时保持不变；暂停时长不计入", () => {
    focusSegment.begin({ startedAt: "2026-08-18T02:00:00.000Z", plannedSeconds: 1500, remainingSeconds: 1500 });
    focusSegment.adjust(60, 1560);
    vi.setSystemTime(new Date(T0 + seconds(100)));
    focusSegment.pause();

    // 暂停 10 分钟后恢复：剩余从暂停时的 1460 秒继续。
    vi.setSystemTime(new Date(T0 + seconds(700)));
    focusSegment.resume(1460);

    const snap = focusSegment.read();
    expect(snap.startedAt).toBe("2026-08-18T02:00:00.000Z");
    expect(snap.plannedAtStart).toBe(1500);
    expect(snap.adjustSeconds).toBe(60);
    expect(snap.pausedAt).toBeNull();
    expect(snap.baseSeconds).toBe(1460);

    // 恢复后 30 秒：只扣 30 秒，暂停的 10 分钟不计入。
    vi.setSystemTime(new Date(T0 + seconds(730)));
    expect(focusSegment.wallRemaining({ remainingSeconds: 1460, timerMode: "countdown" })).toBe(1430);
  });
});

describe("adjust", () => {
  it("累加调整量并把锚点重排到新基准（后续走秒从新基准算）", () => {
    focusSegment.begin({ startedAt: "2026-08-18T02:00:00.000Z", plannedSeconds: 1500, remainingSeconds: 1500 });
    vi.setSystemTime(new Date(T0 + seconds(10)));
    focusSegment.adjust(60, 1550);

    expect(focusSegment.read().adjustSeconds).toBe(60);
    expect(focusSegment.read().anchorMs).toBe(T0 + seconds(10));
    expect(focusSegment.read().baseSeconds).toBe(1550);
    expect(focusSegment.plannedSeconds()).toBe(1560);

    // 重排后 10 秒：1550 - 10 = 1540。
    vi.setSystemTime(new Date(T0 + seconds(20)));
    expect(focusSegment.wallRemaining({ remainingSeconds: 1550, timerMode: "countdown" })).toBe(1540);
  });

  it("回拨是负向累加", () => {
    focusSegment.begin({ startedAt: "2026-08-18T02:00:00.000Z", plannedSeconds: 1500, remainingSeconds: 1500 });
    focusSegment.adjust(-120, 1380);
    focusSegment.adjust(-60, 1320);
    expect(focusSegment.read().adjustSeconds).toBe(-180);
    expect(focusSegment.plannedSeconds()).toBe(1320);
  });
});

describe("wallRemaining 墙钟数学", () => {
  it("倒计时按 floor(墙钟差) 递减，无锚点回退存储值", () => {
    focusSegment.begin({ startedAt: "2026-08-18T02:00:00.000Z", plannedSeconds: 1500, remainingSeconds: 1500 });
    expect(focusSegment.wallRemaining({ remainingSeconds: 1500, timerMode: "countdown" })).toBe(1500);

    // 1.9 秒只算 1 秒（与主窗走秒同式 floor，避免显示抖动）。
    vi.setSystemTime(new Date(T0 + 1900));
    expect(focusSegment.wallRemaining({ remainingSeconds: 1500, timerMode: "countdown" })).toBe(1499);

    focusSegment.clearAnchor();
    expect(focusSegment.wallRemaining({ remainingSeconds: 777, timerMode: "countdown" })).toBe(777);
  });

  it("倒计时在计划时长处恰好归零，越过终点钳到 0（不出现负数）", () => {
    focusSegment.begin({ startedAt: "2026-08-18T02:00:00.000Z", plannedSeconds: 60, remainingSeconds: 60 });

    // 终点前 1 毫秒仍是 1 秒。
    vi.setSystemTime(new Date(T0 + seconds(60) - 1));
    expect(focusSegment.wallRemaining({ remainingSeconds: 60, timerMode: "countdown" })).toBe(1);

    // 终点整点：0（tickPomodoro 据此进入完成结算）。
    vi.setSystemTime(new Date(T0 + seconds(60)));
    expect(focusSegment.wallRemaining({ remainingSeconds: 60, timerMode: "countdown" })).toBe(0);

    // 睡过头：钳在 0。
    vi.setSystemTime(new Date(T0 + seconds(600)));
    expect(focusSegment.wallRemaining({ remainingSeconds: 60, timerMode: "countdown" })).toBe(0);
  });

  it("正计时累加已过秒数，永不封顶", () => {
    focusSegment.begin({ startedAt: "2026-08-18T02:00:00.000Z", plannedSeconds: 0, remainingSeconds: 0 });
    vi.setSystemTime(new Date(T0 + seconds(42)));
    expect(focusSegment.wallRemaining({ remainingSeconds: 0, timerMode: "countup" })).toBe(42);

    vi.setSystemTime(new Date(T0 + seconds(7200)));
    expect(focusSegment.wallRemaining({ remainingSeconds: 0, timerMode: "countup" })).toBe(7200);
  });
});

describe("finish / clear / clearAnchor", () => {
  it("finish 返回结算元数据并清在途标识，保留计划与加时（既有完成口径）", () => {
    focusSegment.begin({ startedAt: "2026-08-18T02:00:00.000Z", plannedSeconds: 1500, remainingSeconds: 1500 });
    focusSegment.adjust(60, 1560);

    expect(focusSegment.finish()).toEqual({
      startedAt: "2026-08-18T02:00:00.000Z",
      plannedAtStart: 1500,
      adjustSeconds: 60
    });

    const snap = focusSegment.read();
    expect(snap.startedAt).toBeNull();
    expect(snap.anchorMs).toBeNull();
    expect(snap.plannedAtStart).toBe(1500);
    expect(snap.adjustSeconds).toBe(60);
    expect(focusSegment.hasOpen()).toBe(false);
  });

  it("无在途段时 finish 的开始时刻取当前时刻（补录口径）", () => {
    const finished = focusSegment.finish();
    expect(finished.startedAt).toBe(new Date(T0).toISOString());
    expect(finished.plannedAtStart).toBe(0);
    expect(finished.adjustSeconds).toBe(0);
  });

  it("clear 把六个字段全部归零（共同的重置簇）", () => {
    focusSegment.begin({ startedAt: "2026-08-18T02:00:00.000Z", plannedSeconds: 1500, remainingSeconds: 1500 });
    focusSegment.adjust(60, 1560);
    focusSegment.pause();

    focusSegment.clear();

    expect(focusSegment.read()).toEqual({
      startedAt: null,
      anchorMs: null,
      baseSeconds: 0,
      plannedAtStart: 0,
      adjustSeconds: 0,
      pausedAt: null
    });
    expect(focusSegment.hasOpen()).toBe(false);
    expect(focusSegment.plannedSeconds()).toBeNull();
  });

  it("clearAnchor 只清锚点，段元数据仍可供结算读取", () => {
    focusSegment.begin({ startedAt: "2026-08-18T02:00:00.000Z", plannedSeconds: 1500, remainingSeconds: 1500 });
    focusSegment.clearAnchor();

    const snap = focusSegment.read();
    expect(snap.anchorMs).toBeNull();
    expect(snap.startedAt).toBe("2026-08-18T02:00:00.000Z");
    expect(snap.baseSeconds).toBe(1500);
  });
});

describe("hasOpen / plannedSeconds", () => {
  it("空闲 → 运行中 → 暂停中 → 完成 的状态流转", () => {
    expect(focusSegment.hasOpen()).toBe(false);
    expect(focusSegment.plannedSeconds()).toBeNull();

    focusSegment.begin({ startedAt: "2026-08-18T02:00:00.000Z", plannedSeconds: 1500, remainingSeconds: 1500 });
    expect(focusSegment.hasOpen()).toBe(true);
    expect(focusSegment.plannedSeconds()).toBe(1500);

    // 暂停：锚点清了但段仍在途（中断入口启发式依赖这一点）。
    focusSegment.pause();
    expect(focusSegment.read().anchorMs).toBeNull();
    expect(focusSegment.hasOpen()).toBe(true);

    focusSegment.finish();
    expect(focusSegment.hasOpen()).toBe(false);
  });

  it("暂停后仅清完成时刻（老 bug 形态）：残值 pausedAt 会让 hasOpen 恒真", () => {
    /* 回归 FS-4 的判据：残值不清时跨窗快照广播后对端 hasOpen 恒真。
       本用例锁住「只有 clear()/finish() 才能把 pausedAt 收回去」的语义。 */
    focusSegment.begin({ startedAt: "2026-08-18T02:00:00.000Z", plannedSeconds: 1500, remainingSeconds: 1500 });
    focusSegment.pause();
    focusSegment.clearAnchor();
    expect(focusSegment.hasOpen()).toBe(true);
    focusSegment.clear();
    expect(focusSegment.hasOpen()).toBe(false);
  });
});

describe("restore / 跨窗载荷往返", () => {
  it("toSyncSnapshot 保持既有线上键名与取值", () => {
    focusSegment.begin({ startedAt: "2026-08-18T02:00:00.000Z", plannedSeconds: 1500, remainingSeconds: 1440 });
    focusSegment.adjust(60, 1500);
    focusSegment.pause();

    expect(focusSegment.toSyncSnapshot()).toEqual({
      segmentAnchorMs: null,
      segmentBaseSeconds: 1500,
      segmentStartedAt: "2026-08-18T02:00:00.000Z",
      segmentPlannedAtStart: 1500,
      segmentAdjustSeconds: 60,
      pausedAtMs: T0
    });
  });

  it("fromSyncSnapshot(toSyncSnapshot()) 往返一致（逐字段）", () => {
    focusSegment.begin({ startedAt: "2026-08-18T02:00:00.000Z", plannedSeconds: 1500, remainingSeconds: 1440 });
    focusSegment.adjust(60, 1500);
    const wire = focusSegment.toSyncSnapshot();
    const expected = focusSegment.read();

    // 另一个「窗口」：本窗先处于完全不同的段，再采纳远端语义。
    focusSegment.clear();
    focusSegment.begin({ startedAt: "2026-08-18T09:00:00.000Z", plannedSeconds: 300, remainingSeconds: 300 });
    focusSegment.fromSyncSnapshot(wire);

    expect(focusSegment.read()).toEqual(expected);
  });

  it("restore 忽略缺失键（undefined），但显式 null 必须生效", () => {
    focusSegment.begin({ startedAt: "2026-08-18T02:00:00.000Z", plannedSeconds: 1500, remainingSeconds: 1500 });
    focusSegment.pause();

    // 旧版本载荷只带部分键：缺失键保留本地值。
    focusSegment.restore({ plannedAtStart: 900 });
    expect(focusSegment.read().plannedAtStart).toBe(900);
    expect(focusSegment.read().startedAt).toBe("2026-08-18T02:00:00.000Z");
    expect(focusSegment.read().pausedAt).toBe(T0);

    // 对端「重置」后的包：显式 null 是合法值，不能被当成缺失键跳过。
    focusSegment.fromSyncSnapshot({
      segmentAnchorMs: null,
      segmentBaseSeconds: 0,
      segmentStartedAt: null,
      segmentPlannedAtStart: 0,
      segmentAdjustSeconds: 0,
      pausedAtMs: null
    });
    expect(focusSegment.read()).toEqual({
      startedAt: null,
      anchorMs: null,
      baseSeconds: 0,
      plannedAtStart: 0,
      adjustSeconds: 0,
      pausedAt: null
    });
    expect(focusSegment.hasOpen()).toBe(false);
  });
});
