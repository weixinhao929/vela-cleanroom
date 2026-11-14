/**
 * 课程表弹层共享件：星期名、弹层键盘处理与导入预览数据形状。
 * 独立于组件文件，避免 react-refresh 对「组件文件导出非组件」的告警。
 */

import { trapTabKey } from "../../components/ui/use-focus-trap";

export const DAY_NAMES = ["一", "二", "三", "四", "五", "六", "日"];

/**
 * 弹层通用键盘处理（B-16）：Escape 取消 + Tab 焦点圈定在弹层内。
 *
 * R2-6：Tab 圈交给 `trapTabKey`（唯一实现）——本函数此前自带一份
 * querySelectorAll，缺 IME 组合期守卫（组合期按 Tab 会抢候选词选择），
 * 选择器里也没有 `a[href]` 与 `[contenteditable]`。Esc 仍在这里处理，
 * 因为它要在冒泡阶段吃掉**本弹层**的 Esc，与分层栈的分工不同。
 */
export function dialogKeyDown(
  e: {
    key: string;
    shiftKey: boolean;
    isComposing?: boolean;
    preventDefault(): void;
    stopPropagation(): void;
    currentTarget: EventTarget & HTMLElement;
  },
  onCancel: () => void
): void {
  if (e.isComposing) return;
  if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    onCancel();
    return;
  }
  trapTabKey(e, e.currentTarget);
}

export type Preview = {
  rows: string[][];
  sessions: import("../timetable").TimetableSession[];
  mode: "grid" | "list";
  semesterStart: string;
  totalWeeks: number;
  /** 解析时丢弃的行/条目：预览中如实列出，避免脏行被静默丢弃。 */
  skipped: import("../timetable").SkippedRow[];
  /** 用户取消勾选的课程 id（空数组 = 全部导入）。 */
  excluded: string[];
  /** 学期起止是否为推断值：用户改动对应字段后清除，界面据此提示「请确认」。 */
  inferred: { semesterStart: boolean; totalWeeks: boolean };
};
