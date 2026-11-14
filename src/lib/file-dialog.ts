/**
 * 文件选择对话框封装（tauri-plugin-dialog）。
 *
 * 为什么不用自研 `pick_file`（rfd）：rfd 的同步对话框拿不到调用方窗口句柄，
 * 在 Windows 上对话框没有 owner，会落在 Z 序最后——悬浮窗层是
 * always-on-bottom + skip_taskbar 的桌面覆盖层，从它发起的对话框经常
 * 弹在所有窗口后面甚至完全不可见，表现为「点了导入没反应」。
 * tauri-plugin-dialog 会把对话框附着到发起调用的 webview 窗口上，
 * 保证弹窗置前可见。错误会向上抛出，让调用方 UI 显示原因。
 */
import { isTauri } from "./tauri";

/** 文件类型过滤器（透传 tauri-plugin-dialog）。 */
type FileFilter = { name: string; extensions: string[] };

/**
 * 打开单选文件对话框并返回所选路径。
 * 必须用 tauri-plugin-dialog（附着到发起窗口）：自研 rfd 同步对话框拿不到
 * owner，在本应用的 always-on-bottom 桌面覆盖层上会弹到 Z 序底部不可见。
 *
 * @param opts - `title` 对话框标题；`filters` 类型过滤（名称+扩展名列表）。
 * @returns 所选文件的绝对路径；用户取消返回 null。
 * @throws 浏览器模式抛 Error（"文件选择需要桌面版"）；插件调用失败原样抛。
 *
 * @example
 * ```ts
 * const path = await pickFilePath({ title: "选择课表文件", filters: [{ name: "Excel", extensions: ["xlsx"] }] });
 * if (path) void importTimetable(path);
 * ```
 */
export async function pickFilePath(
  opts: {
    title?: string;
    filters?: FileFilter[];
    /** 对话框初始目录（恢复备份等场景直接定位到备份目录，用户不必知道路径）。 */
    defaultPath?: string;
  } = {}
): Promise<string | null> {
  if (!isTauri()) {
    throw new Error("文件选择需要桌面版");
  }
  const { open } = await import("@tauri-apps/plugin-dialog");
  const res = await open({
    multiple: false,
    directory: false,
    title: opts.title,
    filters: opts.filters,
    defaultPath: opts.defaultPath
  });
  return typeof res === "string" ? res : null;
}

/**
 * 打开**多选**文件对话框并返回所有路径（应用 Dock 栏「添加应用…」用）。
 *
 * 与 `pickFilePath` 同源（同一个插件封装，保证对话框附着在本窗口、不被桌面层
 * 的 always-on-bottom 压到 Z 序底部）；用户取消返回空数组。
 *
 * @param opts - `title` 标题；`filters` 类型过滤；`defaultPath` 初始目录。
 * @returns 所选文件绝对路径（可能多条）；取消为空数组。
 * @throws 浏览器模式或插件调用失败时抛 Error。
 */
export async function pickFilePaths(
  opts: {
    title?: string;
    filters?: FileFilter[];
    defaultPath?: string;
  } = {}
): Promise<string[]> {
  if (!isTauri()) {
    throw new Error("文件选择需要桌面版");
  }
  const { open } = await import("@tauri-apps/plugin-dialog");
  const res = await open({
    multiple: true,
    directory: false,
    title: opts.title,
    filters: opts.filters,
    defaultPath: opts.defaultPath
  });
  if (Array.isArray(res)) return res;
  return typeof res === "string" ? [res] : [];
}

/**
 * 打开**目录选择**对话框并返回该目录路径（应用 Dock 栏「添加文件夹…」用）。
 *
 * @param opts - `title` 标题；`defaultPath` 初始目录。
 * @returns 目录绝对路径；用户取消返回 null。
 * @throws 浏览器模式或插件调用失败时抛 Error。
 */
export async function pickFolderPath(opts: { title?: string; defaultPath?: string } = {}): Promise<string | null> {
  if (!isTauri()) {
    throw new Error("文件夹选择需要桌面版");
  }
  const { open } = await import("@tauri-apps/plugin-dialog");
  const res = await open({ multiple: false, directory: true, title: opts.title, defaultPath: opts.defaultPath });
  return typeof res === "string" ? res : null;
}
