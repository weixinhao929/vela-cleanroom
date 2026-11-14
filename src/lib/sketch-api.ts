/**
 * 涂鸦域 API（P2-7）：按实例读写/删除画布快照。
 * 画布撤销栈、存盘节流与脏标记仍留在组件。
 */
import { invoke, isTauri } from "./tauri";

export function readSketchImage(instanceId: string): Promise<string | null> {
  if (!isTauri()) return Promise.resolve(null);
  return invoke<string | null>("read_sketch_image", { instanceId });
}

export function saveSketchImage(instanceId: string, dataUrl: string): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  return invoke("save_sketch_image", { instanceId, dataUrl });
}

export function deleteSketchImage(instanceId: string): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  return invoke("delete_sketch_image", { instanceId });
}
