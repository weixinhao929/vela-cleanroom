/**
 * 任务栏网速条域 API（P2-7）：开关 / 心跳 / 宽度上报。
 * 采样与渲染仍由 TaskbarNetView 消费 system-stats。
 */
import { invoke, isTauri } from "./tauri";

export function getTaskbarNetEnabled(): Promise<boolean> {
  if (!isTauri()) return Promise.resolve(false);
  return invoke<boolean>("get_taskbar_net_enabled");
}

export function setTaskbarNetEnabled(enabled: boolean): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  return invoke("set_taskbar_net_enabled", { enabled });
}

export function taskbarNetHeartbeat(): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  return invoke("taskbar_net_heartbeat");
}

export function setTaskbarNetWidth(width: number): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  return invoke("set_taskbar_net_width", { width });
}
