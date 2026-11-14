/**
 * 系统打开 / 定位 / 选择统一服务（P0-2）。
 *
 * 收敛 32 个调用点背后的 5 个命令与两套文件夹选择器：
 *  - `openPath`：本地路径 / `shell:` / `ms-settings:` / 已注册 scheme（不做协议白名单，
 *    与 Rust `open_path` 语义一致）；
 *  - `openHttpUrl`：仅 http(s)；Tauri 走 `open_path`，浏览器回退 `window.open`；
 *  - `openPaths`：批量打开，保留逐项错误；
 *  - `revealInExplorer`：资源管理器 `/select` 定位；
 *  - `openSystemLocation`：回收站/此电脑等已知位置（联合类型在编译期拦截未知值）；
 *  - `pickFolder`：统一走 `tauri-plugin-dialog`（对话框附着发起窗口，避免桌面层
 *    的 always-on-bottom 把 rfd 对话框压到 Z 序底部）。
 *
 * 错误语义：命令失败一律 reject，**不自动 toast**——调用方保留自己的提示/静默策略。
 * 浏览器模式：`openPath` / `openPaths` / `revealInExplorer` / `openSystemLocation` /
 * `pickFolder` 抛「需要桌面版」（与直接 invoke 行为一致）；`openHttpUrl` 走 window.open。
 */
import { pickFolderPath } from "./file-dialog";
import { invoke, isTauri } from "./tauri";

export type SystemLocation =
  "recycle" | "computer" | "documents" | "downloads" | "pictures" | "music" | "videos" | "desktop";

/** 只接受 http(s)；用于书签、markdown 链接、命令面板「打开网址」。 */
export function isSafeHttpUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/** 打开本地路径 / shell: / ms-settings: / 其他已注册 scheme（Rust 侧判定）。 */
export async function openPath(path: string): Promise<void> {
  if (!isTauri()) throw new Error("打开路径需要桌面版");
  await invoke("open_path", { path });
}

/** 打开 http(s) URL：Tauri 走 open_path，浏览器走 window.open。 */
export async function openHttpUrl(url: string): Promise<void> {
  if (!isSafeHttpUrl(url)) throw new Error("仅支持 http(s) 链接");
  if (isTauri()) {
    await invoke("open_path", { path: url });
    return;
  }
  if (typeof window !== "undefined") window.open(url, "_blank", "noopener,noreferrer");
}

/** 批量打开（单 IPC），返回每项错误（null = 成功）。 */
export async function openPaths(paths: string[]): Promise<(string | null)[]> {
  if (!isTauri()) throw new Error("打开路径需要桌面版");
  return invoke<(string | null)[]>("open_paths", { paths });
}

/** 在资源管理器中定位（/select）。 */
export async function revealInExplorer(path: string): Promise<void> {
  if (!isTauri()) throw new Error("打开路径需要桌面版");
  await invoke("reveal_in_explorer", { path });
}

/** 打开回收站/此电脑/文档等系统位置。 */
export async function openSystemLocation(kind: SystemLocation): Promise<void> {
  if (!isTauri()) throw new Error("打开路径需要桌面版");
  await invoke("open_system_location", { kind });
}

/** 选择文件夹：统一走 tauri-plugin-dialog（支持 title/defaultPath）。 */
export async function pickFolder(opts: { title?: string; defaultPath?: string } = {}): Promise<string | null> {
  return pickFolderPath(opts);
}
