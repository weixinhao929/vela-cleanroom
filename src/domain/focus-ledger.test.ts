import { describe, expect, it } from "vitest";
import {
  appendInterruption,
  appendSession,
  appendSessions,
  hasInterruption,
  hasSession,
  INTERRUPTIONS_CAP,
  mergeInterruptions,
  mergeLedger,
  mergeSessions,
  SESSIONS_CAP,
  trimInterruptions,
  trimSessions
} from "./focus-ledger";
import type { PomodoroInterruption, PomodoroSessionRecord } from "./pomodoro";

const session = (id: string): PomodoroSessionRecord => ({
  id,
  type: "focus",
  mode: "focus",
  startedAt: "2026-11-04T01:00:00.000Z",
  endedAt: "2026-11-04T01:25:00.000Z",
  plannedSeconds: 1500,
  completed: true
});

const interruption = (startedAt: string, reason: PomodoroInterruption["reason"] = "manual"): PomodoroInterruption => ({
  startedAt,
  endedAt: "2026-11-04T02:00:00.000Z",
  reason,
  mode: "focus",
  elapsedSeconds: 60
});

describe("focus-ledger", () => {
  it("appendSession 追加并只保留最近 SESSIONS_CAP 条", () => {
    const list = Array.from({ length: SESSIONS_CAP }, (_, i) => session(`s${i}`));
    const next = appendSession(list, session("new"));
    expect(next).toHaveLength(SESSIONS_CAP);
    expect(next[0].id).toBe("s1");
    expect(next.at(-1)?.id).toBe("new");
    expect(list).toHaveLength(SESSIONS_CAP); // 纯函数，不改输入
  });

  it("appendSessions 保持顺序；空批次返回原引用", () => {
    const list = [session("a")];
    const next = appendSessions(list, [session("b"), session("c")]);
    expect(next.map((s) => s.id)).toEqual(["a", "b", "c"]);
    expect(appendSessions(list, [])).toBe(list);
  });

  it("appendInterruption 上限 300 且身份含 reason", () => {
    const list = Array.from({ length: INTERRUPTIONS_CAP - 1 }, (_, i) =>
      interruption(`2026-11-04T03:${String(i % 60).padStart(2, "0")}:00.000Z`)
    );
    const next = appendInterruption(list, interruption("2026-11-04T04:00:00.000Z"));
    expect(next).toHaveLength(INTERRUPTIONS_CAP);
    expect(hasInterruption(next, interruption("2026-11-04T04:00:00.000Z"))).toBe(true);
    // 同一时刻不同原因必须算两条。
    expect(hasInterruption(next, interruption("2026-11-04T04:00:00.000Z", "flag"))).toBe(false);
  });

  it("hasSession / hasInterruption 用私有身份判定", () => {
    const sessions = [session("a")];
    expect(hasSession(sessions, "a")).toBe(true);
    expect(hasSession(sessions, "b")).toBe(false);
    const ints = [interruption("2026-11-04T01:00:00.000Z")];
    expect(hasInterruption(ints, interruption("2026-11-04T01:00:00.000Z"))).toBe(true);
  });

  it("mergeLedger：远端为底、本地补缺、按身份去重、截尾", () => {
    const remote = {
      sessions: [session("r1"), session("r2")],
      interruptions: [interruption("2026-11-04T01:00:00.000Z")]
    };
    const local = {
      sessions: [session("r2"), session("l1")],
      interruptions: [interruption("2026-11-04T01:00:00.000Z"), interruption("2026-11-04T01:00:00.000Z", "flag")]
    };
    const merged = mergeLedger(remote, local);
    expect(merged.sessions.map((s) => s.id)).toEqual(["r1", "r2", "l1"]);
    expect(merged.interruptions).toHaveLength(2);
  });

  it("单侧并集：mergeSessions / mergeInterruptions 与 mergeLedger 同口径", () => {
    expect(mergeSessions([session("a")], [session("a"), session("b")]).map((s) => s.id)).toEqual(["a", "b"]);
    const ints = mergeInterruptions(
      [interruption("2026-11-04T01:00:00.000Z")],
      [interruption("2026-11-04T01:00:00.000Z"), interruption("2026-11-04T02:00:00.000Z")]
    );
    expect(ints).toHaveLength(2);
  });

  it("trim 只截头；上限内返回原引用", () => {
    const short = [session("a")];
    expect(trimSessions(short)).toBe(short);
    const long = Array.from({ length: SESSIONS_CAP + 5 }, (_, i) => session(`s${i}`));
    expect(trimSessions(long)).toHaveLength(SESSIONS_CAP);
    expect(trimSessions(long)[0].id).toBe("s5");
    expect(trimInterruptions([])).toEqual([]);
  });
});
