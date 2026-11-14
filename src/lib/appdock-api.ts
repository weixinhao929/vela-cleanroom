/**
 * AppDock 域 API（P2-7）：能力协商 / 路径解析 / 启动 / 定位 / 运行态 / 任务栏自隐藏。
 *
 * 仅封装 IPC；Dock 模型与启动策略（不拼命令行）仍留在 `widget/appdock`。
 */
import { invoke, isTauri } from "./tauri";

export type AppDockCapabilities = { snapshot: boolean; reason?: string };
type ResolvedAppDockPath = { label: string; path: string; kind: string; args?: string };

export function getAppDockCapabilities(): Promise<AppDockCapabilities> {
  if (!isTauri()) return Promise.resolve({ snapshot: false });
  return invoke<AppDockCapabilities>("appdock_capabilities");
}

export function resolveAppDockPaths(paths: string[]): Promise<ResolvedAppDockPath[]> {
  if (!isTauri()) return Promise.resolve([]);
  return invoke<ResolvedAppDockPath[]>("appdock_resolve", { paths });
}

export function launchAppDockItem(item: { path: string; kind: string; args?: string | null }): Promise<void> {
  if (!isTauri()) return Promise.reject(new Error("启动应用需要桌面版"));
  return invoke("appdock_launch", { path: item.path, kind: item.kind, args: item.args ?? null });
}

export function revealAppDockItem(path: string): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  return invoke("appdock_reveal", { path });
}

export function listRunningAppDock(): Promise<string[]> {
  if (!isTauri()) return Promise.resolve([]);
  return invoke<string[]>("appdock_running");
}

export function setTaskbarAutohide(enabled: boolean): Promise<boolean> {
  if (!isTauri()) return Promise.resolve(false);
  return invoke<boolean>("taskbar_set_autohide", { enabled });
}
