/**
 * 图库域 API（P2-7）：导入文件/字节、删除、清理缩略图。
 * 只封装 IPC；图片列表/动画仍由组件与 gallery-photos 数据桶负责。
 */
import { invoke, isTauri } from "./tauri";

type GalleryImport = { path: string; thumb: string | null };

export function importGalleryFile(path: string): Promise<GalleryImport> {
  if (!isTauri()) return Promise.reject(new Error("导入图库需要桌面版"));
  return invoke<GalleryImport>("gallery_import_file", { path });
}

export function importGalleryBytes(bytes: Uint8Array, name: string): Promise<GalleryImport> {
  if (!isTauri()) return Promise.reject(new Error("导入图库需要桌面版"));
  return invoke<GalleryImport>("gallery_import_bytes", { bytes: Array.from(bytes), name });
}

export function deleteGalleryFile(path: string): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  return invoke("gallery_delete_file", { path });
}

export function cleanGalleryThumbs(): Promise<number> {
  if (!isTauri()) return Promise.resolve(0);
  return invoke<number>("gallery_clean_thumbs");
}
