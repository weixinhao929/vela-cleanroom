import { isTauri } from "../tauri";
import { createDevPrefsPort } from "./dev-port";
import { createIpcPrefsPort } from "./ipc-port";
import type { PrefsPort } from "./types";

let ipcPort: PrefsPort | null = null;
let devPort: PrefsPort | null = null;

/** 当前运行时的设置端口（Tauri → IPC/SQLite，浏览器 → 内存/localStorage）。
 *  两种实现各自单例、按调用时的 isTauri 选择：同一进程里测试会切换运行
 *  模式，生产环境 isTauri 恒为常量，选择结果不变。 */
export function getPrefsPort(): PrefsPort {
  if (isTauri()) {
    if (!ipcPort) ipcPort = createIpcPrefsPort();
    return ipcPort;
  }
  if (!devPort) devPort = createDevPrefsPort();
  return devPort;
}
