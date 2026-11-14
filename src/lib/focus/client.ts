/**
 * Focus 上下文客户端（M6）：读快照 / 写配置与习惯 / 订阅投影事件。
 *
 * 权威在 Rust 的 focus 域服务（SQLite 任务 / 截止 / 专注记录 + 两个 JSON
 * 键）；任务与截止的行级写命令仍在 `commands.rs`（写成功后服务端广播
 * `state:focus`），本文件只负责「前端怎么读写这条端口」，不含业务规则。
 */

import { invoke } from "../tauri";
import type { FocusSnapshot } from "../../types/bindings/FocusSnapshot";
import type { FocusState } from "../../types/bindings/FocusState";

/** 投影变更事件名（与 `focus::service::STATE_EVENT` 同源）。 */
export const FOCUS_STATE_EVENT = "state:focus";

/** 启动 / 重连 / 丢包时整量重拉一次。 */
export function fetchFocusSnapshot(): Promise<FocusSnapshot> {
  return invoke<FocusSnapshot>("focus_snapshot");
}

/**
 * 本窗 focus 写的串行队列（P1-2）：配置 / 习惯 / 控制态共用一条链。
 *
 * 三个命令各自 `spawn_blocking`，仅靠 Rust 写锁只能保证「谁先拿到锁谁先
 * 写」；本窗快速连续操作时，IPC 到达顺序本身不保证，最终库中可能是旧值。
 * 链在客户端收口顺序，失败不阻塞后续（每次都是整值写，后一次即最新）。
 */
let writeChain: Promise<unknown> = Promise.resolve();

function enqueueWrite<T>(fn: () => Promise<T>): Promise<T> {
  const run = writeChain.then(fn, fn);
  writeChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

/** 番茄配置整对象写入（字段级兜底在 `normalizeConfig`）。 */
export function focusSetPomodoroConfig(config: unknown): Promise<void> {
  return enqueueWrite(() => invoke("focus_set_pomodoro_config", { config }));
}

/** 习惯整表写入。 */
export function focusSetHabits(habits: unknown): Promise<void> {
  return enqueueWrite(() => invoke("focus_set_habits", { habits }));
}

/** 番茄钟控制态写入（`PomodoroSyncSnapshot`；滴答不写）。 */
export function focusSetPomodoroControl(control: unknown): Promise<void> {
  return enqueueWrite(() => invoke("focus_set_pomodoro_control", { control }));
}

/**
 * 订阅投影事件；返回注销函数。
 *
 * 监听注册是异步的，调用方应先等本 Promise resolve 再拉快照——否则快照与
 * 监听之间落地的写入会被漏掉（与 M3 的 `startLayoutEventProjection` 同序）。
 */
export async function listenFocusState(handler: (state: FocusState) => void): Promise<() => void> {
  const { listen } = await import("@tauri-apps/api/event");
  return listen<FocusState>(FOCUS_STATE_EVENT, (event) => {
    if (event.payload) handler(event.payload);
  });
}
