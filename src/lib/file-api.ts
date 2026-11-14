/**
 * 文件域 API（P2-2）：目录列表、常用目录、预览、单/批量文件操作。
 *
 * 只封装 IPC 与响应类型；FileBrowser 的删除/传输状态机（取消令牌、进度事件、
 * 撤销票据、实例路由）仍留在组件。`FileEntry` 从 `file-shared.ts` 迁到这里，
 * 原路径保持 re-export，既有导入不断裂。
 */
import { invoke, isTauri } from "./tauri";

export type FileEntry = {
  name: string;
  path: string;
  is_dir: boolean;
  size: number | null;
  modified: string | null;
};

export function listDirectory(
  path: string | null,
  showHidden: boolean
): Promise<{ entries: FileEntry[]; truncated: boolean }> {
  if (!isTauri()) return Promise.resolve({ entries: [], truncated: false });
  return invoke("list_directory", { path, showHidden });
}

export function knownDirs(): Promise<Record<string, string>> {
  if (!isTauri()) return Promise.resolve({});
  return invoke<Record<string, string>>("known_dirs");
}

export function readImageDataUrl(path: string): Promise<string> {
  if (!isTauri()) return Promise.reject(new Error("读取图片需要桌面版"));
  return invoke<string>("read_image_data_url", { path });
}

/** Rust read_image_thumbnails 的单批硬上限（wallpaper.rs take(32)）。 */
const THUMB_BATCH = 32;

/** 批量取 320px 缩略图；超 32 条自动分批，结果顺序与输入一致。 */
export async function readImageThumbnails(paths: string[]): Promise<(string | null)[]> {
  if (!isTauri()) return paths.map(() => null);
  const batches: string[][] = [];
  for (let i = 0; i < paths.length; i += THUMB_BATCH) batches.push(paths.slice(i, i + THUMB_BATCH));
  const results = await Promise.all(
    batches.map((batch) => invoke<(string | null)[]>("read_image_thumbnails", { paths: batch }))
  );
  return batches.flatMap((batch, bi) => batch.map((_, i) => results[bi]?.[i] ?? null));
}

export function readTextPreview(path: string, root: string | null, maxBytes: number): Promise<string> {
  if (!isTauri()) return Promise.reject(new Error("预览文件需要桌面版"));
  return invoke<string>("read_text_preview", { path, root, maxBytes });
}

export function createEntry(dir: string, name: string, isDir: boolean): Promise<void> {
  if (!isTauri()) return Promise.reject(new Error("新建文件需要桌面版"));
  return invoke("create_entry", { dir, name, isDir });
}

export function renamePath(oldPath: string, newPath: string): Promise<void> {
  if (!isTauri()) return Promise.reject(new Error("重命名需要桌面版"));
  return invoke("rename_path", { oldPath, newPath });
}

export function applyLiveFolders(
  configs: { instanceId: string; path: string }[]
): Promise<{ instanceId: string; error: string | null }[]> {
  if (!isTauri()) return Promise.resolve([]);
  return invoke("apply_live_folders", { configs });
}

/** 删除/传输仍保留细粒度签名，调用方的取消/进度状态机不变。 */
export function deleteWithUndo(path: string): Promise<{ ticket: string | null; undoable: boolean }> {
  if (!isTauri()) return Promise.reject(new Error("删除文件需要桌面版"));
  return invoke("delete_with_undo", { path });
}

export function deleteBatchWithUndo(
  paths: string[],
  instanceId: string
): Promise<{ path: string; ticket: string | null; error: string | null; cancelled: boolean }[]> {
  if (!isTauri()) return Promise.reject(new Error("删除文件需要桌面版"));
  return invoke("delete_batch_with_undo", { paths, instanceId });
}

export function undoDelete(ticket: string): Promise<string | null> {
  if (!isTauri()) return Promise.resolve(null);
  return invoke<string | null>("undo_delete", { ticket });
}

export function transferIntoDir(
  sources: string[],
  destDir: string,
  cut: boolean,
  instanceId: string
): Promise<{ source: string; dest: string | null; error: string | null }[]> {
  if (!isTauri()) return Promise.reject(new Error("移动文件需要桌面版"));
  return invoke("transfer_into_dir", { sources, destDir, cut, instanceId });
}

export function cancelDeleteBatch(instanceId: string): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  return invoke("cancel_delete_batch", { instanceId });
}

export function cancelTransfer(instanceId: string): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  return invoke("cancel_transfer", { instanceId });
}
