/**
 * 番茄钟「控制纪元」：本窗口最后一次用户控制动作的单调票据（M6 本地语义）。
 *
 * 跨窗仲裁已随 `state:focus` 下沉后端而消失——控制态写入由 Rust 串行落库、
 * 按 revision 广播，不再需要按墙钟/纪元比较谁的控制包更新。纪元只剩一个
 * 本地用途：自动挂起（游戏 / 空闲）判定「自动暂停之后用户是否接管过」，
 * 接管（开始 / 暂停 / 重置 / 切换阶段…）即抬升，退出自动暂停时不再凭空续跑。
 */

/** 纪元基线取启动墙钟：reload 后新窗口天然更大，单调抬升不会回退。 */
let controlEpoch = Date.now();

/**
 * 记一次用户控制动作：纪元抬到 `max(+1, now)`。
 *
 * @param now - 当前墙钟（测试可注入）。
 */
export function bumpPomodoroControlEpoch(now: number = Date.now()): void {
  controlEpoch = Math.max(controlEpoch + 1, now);
}

/** 当前控制纪元（自动挂起仲裁读取）。 */
export function getPomodoroControlEpoch(): number {
  return controlEpoch;
}
