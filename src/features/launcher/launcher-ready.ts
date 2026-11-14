/**
 * 启动台「就绪握手」的重试策略（FF-04）。
 *
 * 窗口由 Rust 以 `visible(false)` 建出，前端画完两帧再发 `launcher_ready`，
 * Rust 收到才显示/聚焦；而且 Rust 的**复用路径以 READY 为门**
 * （`launcher.rs`：`if !READY { return Ok(()) }`）。
 *
 * 此前这里是「单次 + `.catch(() => {})`」：首次唤起时握手一旦丢失/失败，1.6s
 * 兜底仍会把窗亮出来，但此后每次点开始按钮都被 Rust 静默忽略——无重试、
 * 无日志，问题也无从排查。现在改为有限重试（300ms / 1000ms 各补一次），
 * 最终仍失败则落一条崩溃日志（设置页诊断区可见）。
 *
 * 独立成模块是为了可单测（注入 `send` 与 `delays`，不碰真 IPC 与真时钟）。
 */
import { logCrash, toCrashFields } from "../../lib/crash-log";
import { invoke } from "../../lib/tauri";

/** 首次之外的补发间隔（ms）：首次立刻发，之后 300ms、1000ms 各补一次。 */
export const LAUNCHER_READY_RETRY_MS = [300, 1000] as const;

type LauncherReadyDeps = {
  /** 发送一次握手（默认 `invoke("launcher_ready")`）。 */
  send?: () => Promise<unknown>;
  /** 补发间隔（默认 {@link LAUNCHER_READY_RETRY_MS}）。 */
  delays?: readonly number[];
  /** 全部重试都失败后的收口（默认 `logCrash`）。 */
  onGiveUp?: (err: unknown) => void;
};

/**
 * 发起就绪握手（首帧后调用）。
 *
 * @param deps - 可注入的发送函数 / 间隔 / 失败回调（单测用）。
 * @returns 取消函数：清掉待发的重试（组件卸载时调用，避免卸载后再打 IPC）。
 */
export function sendLauncherReady(deps: LauncherReadyDeps = {}): () => void {
  const send = deps.send ?? (() => invoke("launcher_ready"));
  const delays = deps.delays ?? LAUNCHER_READY_RETRY_MS;
  const giveUp = deps.onGiveUp ?? ((err: unknown) => logCrash({ source: "launcher:ready", ...toCrashFields(err) }));
  let timer = 0;
  let cancelled = false;

  const attempt = (round: number): void => {
    void send().catch((err: unknown) => {
      if (cancelled) return;
      if (round < delays.length) {
        timer = window.setTimeout(() => {
          timer = 0;
          attempt(round + 1);
        }, delays[round]);
        return;
      }
      /* 有限重试用尽：Rust 侧 READY 可能永远为 false（点开始无反应），
         必须留痕。 */
      giveUp(err);
    });
  };

  attempt(0);
  return () => {
    cancelled = true;
    if (timer) {
      window.clearTimeout(timer);
      timer = 0;
    }
  };
}
