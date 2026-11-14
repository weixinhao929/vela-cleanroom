/**
 * 专注记录的账本：会话与中断的身份、追加、并集与上限只在这里定义。
 *
 * 此前这三条规则散在 store / 跨窗同步 / 聚合读取三侧：
 *  - `tail([...list, rec], CAP)` 出现在 9 个写入点，500/300 字面量与常量并存；
 *  - 中断没有 id，`startedAt|endedAt|reason` 三元组在 6 处各自拼；
 *  - 水合并集的「远端为底、本地补缺、截尾」只写在 app-store 的局部函数里，
 *    跨窗模块只能重写裁剪表达式。
 *
 * 这里只暴露数组进出的纯函数，身份函数保持私有——调用方不再知道中断用什么
 * 作键，也不会再出现少了 reason 的旧键。
 */
import type { PomodoroInterruption, PomodoroSessionRecord } from "./pomodoro";

/** 会话记录的内存 / 本地日志上限（SQLite 落库保留全量）。 */
export const SESSIONS_CAP = 500;
/** 中断记录的内存 / 本地日志上限。 */
export const INTERRUPTIONS_CAP = 300;

type FocusLedger = {
  sessions: PomodoroSessionRecord[];
  interruptions: PomodoroInterruption[];
};

/** 中断没有 id：起止 + 原因是唯一身份（同刻不同原因必须算两条）。 */
function interruptionIdentity(i: PomodoroInterruption): string {
  return `${i.startedAt}|${i.endedAt}|${i.reason}`;
}

function sessionIdentity(s: PomodoroSessionRecord): string {
  return s.id;
}

function tail<T>(list: T[], cap: number): T[] {
  return list.length <= cap ? list : list.slice(list.length - cap);
}

/** 追加一条会话并截到上限（只影响内存统计窗口）。 */
export function appendSession(list: PomodoroSessionRecord[], record: PomodoroSessionRecord): PomodoroSessionRecord[] {
  return tail([...list, record], SESSIONS_CAP);
}

/** 批量追加会话（导入 / 水合回填）：保持传入顺序，超出上限丢最旧。 */
export function appendSessions(
  list: PomodoroSessionRecord[],
  records: PomodoroSessionRecord[]
): PomodoroSessionRecord[] {
  if (records.length === 0) return list;
  return tail([...list, ...records], SESSIONS_CAP);
}

export function appendInterruption(list: PomodoroInterruption[], record: PomodoroInterruption): PomodoroInterruption[] {
  return tail([...list, record], INTERRUPTIONS_CAP);
}

/** 批量追加中断（浏览器模式导入备份）。 */
export function appendInterruptions(
  list: PomodoroInterruption[],
  records: PomodoroInterruption[]
): PomodoroInterruption[] {
  if (records.length === 0) return list;
  return tail([...list, ...records], INTERRUPTIONS_CAP);
}

/** 列表是否已包含该会话（跨窗增量去重）。 */
export function hasSession(list: PomodoroSessionRecord[], id: string): boolean {
  return list.some((s) => sessionIdentity(s) === id);
}

/** 列表是否已包含该中断（跨窗增量去重；身份口径与并集一致）。 */
export function hasInterruption(list: PomodoroInterruption[], record: PomodoroInterruption): boolean {
  const key = interruptionIdentity(record);
  return list.some((i) => interruptionIdentity(i) === key);
}

/** 稳定标签：只用于「尾条是否变化」的比较与缓存刷新键，不承担去重语义。 */
export function interruptionTag(record: PomodoroInterruption): string {
  return interruptionIdentity(record);
}

/** 读取 / 导入时把任意长度的记录裁到上限（返回原数组引用如果已在上限内）。 */
export function trimSessions(list: PomodoroSessionRecord[]): PomodoroSessionRecord[] {
  return tail(list, SESSIONS_CAP);
}

export function trimInterruptions(list: PomodoroInterruption[]): PomodoroInterruption[] {
  return tail(list, INTERRUPTIONS_CAP);
}

/** 水合并集：远端为底，本地补上远端没有的记录，再按上限截尾。 */
export function mergeLedger(remote: FocusLedger, local: FocusLedger): FocusLedger {
  const sessionSeen = new Set(remote.sessions.map(sessionIdentity));
  const sessions = remote.sessions.slice();
  for (const s of local.sessions) if (!sessionSeen.has(sessionIdentity(s))) sessions.push(s);

  const interruptionSeen = new Set(remote.interruptions.map(interruptionIdentity));
  const interruptions = remote.interruptions.slice();
  for (const i of local.interruptions) {
    if (!interruptionSeen.has(interruptionIdentity(i))) interruptions.push(i);
  }

  return { sessions: trimSessions(sessions), interruptions: trimInterruptions(interruptions) };
}

/** 单侧并集（导入备份等只涉及一侧的场景）。 */
export function mergeSessions(
  remote: PomodoroSessionRecord[],
  local: PomodoroSessionRecord[]
): PomodoroSessionRecord[] {
  return mergeLedger({ sessions: remote, interruptions: [] }, { sessions: local, interruptions: [] }).sessions;
}

export function mergeInterruptions(
  remote: PomodoroInterruption[],
  local: PomodoroInterruption[]
): PomodoroInterruption[] {
  return mergeLedger({ sessions: [], interruptions: remote }, { sessions: [], interruptions: local }).interruptions;
}
