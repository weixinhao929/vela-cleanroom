/**
 * 剪贴板历史 API（P2-1）：IPC + 缩略图缓存 + `clipboard:changed` 合并刷新。
 *
 * 完整卡片的动画/乐观更新/查询竞态守卫仍留在组件；迷你磁贴只消费本模块。
 * 事件语义：150ms 合并；载荷 `"pin"` 跳过（置顶切换已做乐观更新）；active=false
 * 时忽略事件（重新激活由调用方补拉）。
 */
import { useEffect, useRef } from "react";
import { invoke, isTauri } from "./tauri";
import { useTauriEvent } from "./use-tauri-event";
import type { ClipboardEntry } from "../types/bindings/ClipboardEntry";
import type { ClipboardRestoreOutcome } from "../types/bindings/ClipboardRestoreOutcome";

const THUMB_CACHE_CAP = 600;
const thumbCache = new Map<string, string>();

export function listClipboardHistory(opts?: {
  query?: string | null;
  limit?: number;
  latest?: boolean;
}): Promise<ClipboardEntry[]> {
  if (!isTauri()) return Promise.resolve([]);
  return invoke<ClipboardEntry[]>("list_clipboard_history", {
    query: opts?.query ?? null,
    ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
    ...(opts?.latest ? { latest: true } : {})
  });
}

export function getClipboardEntry(id: string): Promise<ClipboardEntry | null> {
  if (!isTauri()) return Promise.resolve(null);
  return invoke<ClipboardEntry | null>("get_clipboard_entry", { id });
}

/** 缩略图（id → dataURL）；条目不可变，模块级缓存跨实例共享。 */
export async function getClipboardThumbnail(id: string): Promise<string | null> {
  const hit = thumbCache.get(id);
  if (hit !== undefined) return hit;
  if (!isTauri()) return null;
  const url = await invoke<string | null>("get_clipboard_thumbnail", { id }).catch(() => null);
  if (url) {
    if (thumbCache.size >= THUMB_CACHE_CAP) thumbCache.clear();
    thumbCache.set(id, url);
  }
  return url;
}

export function restoreClipboardEntry(id: string): Promise<ClipboardRestoreOutcome | null> {
  if (!isTauri()) return Promise.resolve(null);
  return invoke<ClipboardRestoreOutcome | null>("restore_clipboard_entry", { id });
}

export function toggleClipboardPin(id: string, pinned: boolean): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  return invoke("toggle_clipboard_pin", { id, pinned });
}

export function deleteClipboardEntry(id: string): Promise<ClipboardEntry | null> {
  if (!isTauri()) return Promise.resolve(null);
  return invoke<ClipboardEntry | null>("delete_clipboard_entry", { id });
}

export function undoDeleteClipboardEntry(input: { kind: string; text: string; files: string[] | null }): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  return invoke("undo_delete_clipboard_entry", input);
}

export function clearClipboardHistory(): Promise<void> {
  thumbCache.clear();
  if (!isTauri()) return Promise.resolve();
  return invoke("clear_clipboard_history");
}

/** 订阅 clipboard:changed 的 150ms 合并刷新；active=false 时不触发。 */
export function useClipboardChanged(active: boolean, onChange: () => void): void {
  const activeRef = useRef(active);
  activeRef.current = active;
  const cbRef = useRef(onChange);
  cbRef.current = onChange;
  const timer = useRef(0);
  useEffect(
    () => () => {
      window.clearTimeout(timer.current);
    },
    []
  );
  useTauriEvent<string | null>("clipboard:changed", (payload) => {
    if (!activeRef.current || payload === "pin") return;
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => cbRef.current(), 150);
  });
}
