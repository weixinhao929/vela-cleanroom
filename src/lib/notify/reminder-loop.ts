/**
 * 提醒调度骨架（R2-9，2026-11-07 架构审查 #9）：四类提醒共用一段 tick。
 *
 * 缺陷形态：便签 / 习惯 / 日历 / 课程表 / DDL 五处调度各写一遍
 * `setInterval` + `if (document.hidden) return` + 首轮立即扫，差异只有节拍与
 * 「要不要隐藏门」。抄出来的不只是代码，还有**顺序不变量**：
 *
 *   「DND 期不发，也**不得**标记已发——标记必须发生在确认能发之后，
 *     否则提醒被吞掉且永久丢失。」
 *
 * 这句话在三处注释里各写了一遍，而 deadline 那条已经悄悄换了口径（第 4 种）。
 * 现在它是一条可调用的判据（{@link shouldFireNow}），不是一个约定。
 *
 * 分工：本模块只管**什么时候扫**；扫什么、怎么去重、怎么发通知，仍归各提醒
 * 模块（`scanHabitReminders` / `scanCalendarReminders` / …）。删了本模块，
 * 每个调用点要重新抄一遍节拍与隐藏门——这是它值得存在的理由。
 */

import { dndSuppressing } from "../dnd";

/** 调度参数。 */
type ReminderLoopOptions = {
  /** 一轮扫描。返回值不参与调度（扫描方自己决定要不要发通知）。 */
  scan: () => unknown;
  /** 周期间隔（毫秒）。 */
  everyMs: number;
  /**
   * 文档隐藏时跳过当轮。默认 `true`。
   *
   * 设 `false` 的唯一正当理由是「最小化时更该提醒」——便签提醒就是这种情况
   * （OS 通知，主窗最小化恰恰是它最该出现的时刻）。
   */
  skipHidden?: boolean;
  /** 启动即扫一轮（承担错过补发）。默认 `true`。 */
  immediate?: boolean;
  /**
   * 文档重新可见时补扫一轮。默认 `false`。
   *
   * 需要它的场景：WebView2 会把隐藏期定时器节流到 ≥1min，靠周期自然补发会
   * 迟到一轮以上。`skipHidden: true` 的调度器不必开（回来那一轮本来就会跑）。
   */
  catchUpOnVisible?: boolean;
};

/**
 * 启动周期扫描，返回停止函数。
 *
 * 停止函数幂等：重复调用只清一次定时器与监听。组件卸载 / 主窗销毁时调用。
 */
export function startReminderLoop(opts: ReminderLoopOptions): () => void {
  const { scan, everyMs, skipHidden = true, immediate = true, catchUpOnVisible = false } = opts;
  const run = (): void => {
    if (skipHidden && document.hidden) return;
    scan();
  };
  if (immediate) run();
  const timer = window.setInterval(run, everyMs);
  const onVisible = catchUpOnVisible
    ? () => {
        if (!document.hidden) scan();
      }
    : null;
  if (onVisible) document.addEventListener("visibilitychange", onVisible);
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    window.clearInterval(timer);
    if (onVisible) document.removeEventListener("visibilitychange", onVisible);
  };
}

/**
 * 本轮允许发通知吗（勿扰期返回 false）。
 *
 * **调用顺序的不变量**：任何「标记已发 / 推进去重基线 / 消费删除凭证」都必须
 * 发生在本判据返回 true **之后**。反过来的写法（先标记再发、发的时候再判 DND）
 * 会在勿扰期把提醒永久吞掉——历史上真的这么坏过，注释里记了三遍。
 *
 * 参数 `now` 供测试注入固定时刻。
 */
export function shouldFireNow(now?: Date): boolean {
  return !dndSuppressing(now);
}
