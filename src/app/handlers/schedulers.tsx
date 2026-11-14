/**
 * F7（组合根瘦身）：仅主窗口（widget-0）驱动的周期调度——便签提醒扫描与
 * 更新检查。原为 App.tsx 内的两个 useEffect，收敛成组件后 App 的组合根
 * 只剩一行挂载。
 */
import { useEffect } from "react";
import { startNoteReminderScheduler } from "../../lib/layout/notes-reminders";
import { startHabitReminderScheduler } from "../../widget/habit-reminders";
import { startCalendarReminderScheduler } from "../../widget/calendar-reminders";
import { startDeadlineReminderScheduler } from "../../features/deadlines/deadline-reminders";
import { purgeExpiredNotesTrash } from "../../lib/layout/notes-store";
import { startUpdateScheduler } from "../../lib/update-scheduler";

/**/
export function PrimarySchedulers() {
  useEffect(() => {
    purgeExpiredNotesTrash();
    const stopNotes = startNoteReminderScheduler();
    const stopHabits = startHabitReminderScheduler();
    const stopCalendar = startCalendarReminderScheduler();
    const stopDeadlines = startDeadlineReminderScheduler();
    return () => {
      stopNotes();
      stopHabits();
      stopCalendar();
      stopDeadlines();
    };
  }, []);
  useEffect(() => startUpdateScheduler(), []);
  return null;
}
