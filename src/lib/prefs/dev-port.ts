import { SETTINGS_KEY } from "../storage-keys";
import { applyPrefsPatch } from "./patch";
import type { PrefsPort, PrefsSnapshot } from "./types";
import { isPlainObject } from "../shared/object";

/**
 * 浏览器开发模式的设置后端：内存权威 + localStorage 持久化。
 *
 * 生产（Tauri）走 IPC 端口，SQLite 是唯一权威；这里把 localStorage 当作
 * dev 的存储后端（ADR-0011 允许的唯一用途），接口语义与 IPC 端口一致，
 * 组件与 store 不需要知道运行在哪种模式。
 */
export function createDevPrefsPort(): PrefsPort {
  let revision = 0;
  let memory: Record<string, unknown> | null = null;
  const listeners = new Set<(snapshot: PrefsSnapshot) => void>();

  function read(): Record<string, unknown> | null {
    try {
      const raw = localStorage.getItem(SETTINGS_KEY);
      const parsed: unknown = raw ? JSON.parse(raw) : null;
      memory = isPlainObject(parsed) ? parsed : null;
    } catch {
      // 存储不可用 / 内容损坏：保留内存副本（本进程内仍然可用）。
    }
    return memory;
  }

  function write(next: Record<string, unknown>): void {
    memory = next;
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
  }

  function emit(): PrefsSnapshot {
    const snapshot: PrefsSnapshot = { revision, settings: read() };
    for (const listener of listeners) listener(snapshot);
    return snapshot;
  }

  return {
    kind: "memory",
    async snapshot() {
      return { revision, settings: read() };
    },
    async apply(patch) {
      const next = applyPrefsPatch(read() ?? {}, patch);
      write(next);
      revision += 1;
      return emit();
    },
    async migrate(settings) {
      const current = read();
      if (current) return { revision, settings: current };
      write(settings);
      revision += 1;
      return emit();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    whenReady() {
      return Promise.resolve();
    }
  };
}
