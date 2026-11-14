/**
 * 桌面壁纸 API：只封装 `set_desktop_wallpaper`（Windows SPI 真实切换）。
 * 缩略图读取走 `file-api.readImageThumbnails`；壁纸文件夹枚举走
 * `file-api.listDirectory`，此处不重复。
 */
import { invoke, isTauri } from "./tauri";

export function setDesktopWallpaper(path: string): Promise<void> {
  if (!isTauri()) return Promise.reject(new Error("更换壁纸需要桌面版"));
  return invoke("set_desktop_wallpaper", { path });
}
