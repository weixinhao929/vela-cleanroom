/**/
import { startReminderLoop } from "../notify/reminder-loop";
import { clearNoteReminder, liveNoteInstanceIds, loadNotes } from "./notes-store";
import type { Note } from "./notes-store";
import { sourceNotify } from "../notifications";
import { t } from "../../i18n-lite";
import { NOTES_KEY_PREFIX } from "../storage-keys";

/**/
export const REMINDER_SCAN_MS = 30_000;

/** 首行摘要：清单/空行跳过，截 40 字符。 */
export function noteSummary(text: string): string {
  const first = text
    .split("\n")
    .map((l) => l.replace(/^[-*+]\s*\[[ xX]\]\s*/, "").trim())
    .find((l) => l.length > 0);
  const s = first ?? "";
  return s.length > 40 ? `${s.slice(0, 40)}…` : s;
}

/** 枚举所有便签实例 id（含空实例；.trash 键排除）。 */
export function noteInstanceIds(): string[] {
  const ids: string[] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(NOTES_KEY_PREFIX) || key.endsWith(".trash")) continue;
      /* P3-18：`.corrupt-<ts>` 是损坏原文的隔离副本，不是实例键——不排除
         会让每轮（30s）扫描都对同一份损坏原文 JSON.parse 一次。排除口径
         与 notes-store 的 listNoteInstances / pickQuickNoteTarget 一致。 */
      if (key.includes(".corrupt-")) continue;
      ids.push(key.slice(NOTES_KEY_PREFIX.length));
    }
  } catch {
    // localStorage 不可用（极端）时返回空，扫描 no-op。
  }
  return ids;
}

/** 到点未发的便签（remindAt <= now）。 */
export function dueReminderNotes(now: Date): { instanceId: string; note: Note }[] {
  const ts = now.getTime();
  const due: { instanceId: string; note: Note }[] = [];
  /* P3：扫描前按「实例仍存活」过滤——删除便签组件后实例数据桶保留 30 天，
     此前期间 remindAt 到点仍弹通知，而组件已不在桌面上、用户没有任何关闭
     入口。存活口径 = 仍在某个屏 / 视图的布局里（notes-store 的跨屏布局扫描，
     不只看当前屏）；`.trash` / `.corrupt-` 的排除照旧（见 noteInstanceIds）。
     与日历/课表提醒（P2-27 / P2-19）的差别：**回收站中的实例不算存活**——
     便签组件删除正是本条要静默的场景（可恢复的组件恢复后提醒自然回来）。 */
  const live = liveNoteInstanceIds();
  for (const instanceId of noteInstanceIds()) {
    if (!live.has(instanceId)) continue;
    for (const note of loadNotes(instanceId)) {
      const at = note.remindAt ? Date.parse(note.remindAt) : Number.NaN;
      if (Number.isFinite(at) && at <= ts) {
        due.push({ instanceId, note });
      }
    }
  }
  return due;
}

/**
 * 发出并清除一条到期提醒（发出即清除 = 幂等，30s 扫描不会重复打扰）。
 *
 * 清除走 store 的唯一写入口（`clearNoteReminder` → `commitNotes`）：读整表、
 * 只改这一条的 remindAt、落盘都在那一次调用内完成。旧实现在这里自己
 * `loadNotes` 再整表 `saveNotes` 写回——与同窗 NotesWidget 的全表保存互相覆盖：
 * 组件把带 remindAt 的旧内存表写回 → 下一轮扫描把同一条再弹一次。
 *
 * 顺序是「先清除、后通知」：即便两次扫描并发，也只有真正清掉 remindAt 的那次
 * 会发通知（清不掉说明已被别人处理）。
 */
export function fireNoteReminder(instanceId: string, noteId: string, _now?: Date): boolean {
  // updatedAt 不动：设提醒/提醒触发都不该把便签顶到「最近修改」排序的最上面。
  const cleared = clearNoteReminder(instanceId, noteId, { source: "reminder" });
  if (!cleared) return false;
  const body = noteSummary(cleared.text) || t("（无内容）");
  sourceNotify("note", t("便签提醒"), body);
  return true;
}

/** 单轮扫描：发出全部到期提醒。返回发出条数（测试用）。 */
export function scanNoteReminders(now = new Date()): number {
  let fired = 0;
  for (const { instanceId, note } of dueReminderNotes(now)) {
    if (fireNoteReminder(instanceId, note.id, now)) fired++;
  }
  return fired;
}

/**
 * 启动周期扫描（仅主窗口调用一次，D-1 单驱动原则）。立即先扫一轮——
 * 错过补发就发生在这一轮。返回停止函数。
 *
 * F4-12：**有意不加 `document.hidden` 早退**（与 calendar/habit 两个调度器的
 * 现状不同）。便签提醒是 OS 通知，主窗最小化 / 隐藏恰恰是最需要它的时候；
 * 套上隐藏门会让提醒在最小化期间整体停发，方向是反的（复核意见同此）。
 * 隐藏期背景定时器会被 WebView2 节流到 ≥1min，因此改为「回到可见立即补扫
 * 一轮」：既不在隐藏期多花 CPU，也不会因为节流让提醒迟到一轮以上。
 */
export function startNoteReminderScheduler(): () => void {
  /* R2-9：同一段骨架，本类**显式**关掉隐藏门（便签提醒是 OS 通知，最小化恰恰
     最需要它），并保留「回到可见立即补扫」——WebView2 把隐藏期定时器节流到
     ≥1min，靠周期自然补发会迟到一轮以上。 */
  return startReminderLoop({
    scan: scanNoteReminders,
    everyMs: REMINDER_SCAN_MS,
    skipHidden: false,
    catchUpOnVisible: true
  });
}
