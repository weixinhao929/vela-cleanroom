/**
 * 应用 Dock 栏 store —— 全局单例（跨屏共享一份清单，见方案 §3.3）。
 *
 * 落盘：localStorage `focus-desk.appdock.v1`（启动缓存）+ Rust `widget:appdock`
 * 权威；跨窗靠 `state:layout { kind: "appdock" }` 投影，不再有本地 LWW / rev。
 *
 * 为什么不用 widget-store 的 dock 通道：那份配置是**每屏**、带 v1→v2 迁移、
 * 且与磁贴实例绑定；应用栏是全局清单，混进去会让「删掉快捷方式组件 → Dock 栏跟着空掉」。
 */
import { create } from "zustand";

import { localStorageWriteWithBackup } from "../store/persist/ls";
import { writeAppDock } from "../store/persist/backend";
import {
  APPDOCK_MAX_ITEMS,
  APPDOCK_STORAGE_KEY,
  type AppDockConfig,
  type AppDockItem,
  appDockDefaults,
  parseAppDockConfig
} from "./appdock-model";
import { normalizePath } from "../../lib/shared/path";

function readStorage(): AppDockConfig {
  try {
    const raw = localStorage.getItem(APPDOCK_STORAGE_KEY);
    if (!raw) return appDockDefaults();
    return parseAppDockConfig(JSON.parse(raw) as unknown);
  } catch {
    return appDockDefaults();
  }
}

function persist(next: AppDockConfig): void {
  try {
    localStorageWriteWithBackup(APPDOCK_STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* 存储不可用：内存态仍然生效，下次编辑再试。 */
  }
  writeAppDock(next);
}

/** `state:layout` 投影入口：只改内存（缓存与基线已由 backend 处理）。 */
export function applyAppDockFromBackend(config: unknown): void {
  useAppDockStore.setState({ config: parseAppDockConfig(config) });
}

type AppDockState = {
  config: AppDockConfig;
  update: (patch: Partial<Omit<AppDockConfig, "items" | "version">>) => void;
  replace: (next: AppDockConfig) => void;
  addItems: (items: AppDockItem[], at?: number) => void;
  removeItem: (id: string) => void;
  moveItem: (from: number, to: number) => void;
  reset: () => void;
};

export const useAppDockStore = create<AppDockState>((set, get) => ({
  config: readStorage(),

  update: (patch) => {
    const next = parseAppDockConfig({ ...get().config, ...patch });
    set({ config: next });
    persist(next);
  },

  replace: (next) => {
    const clean = parseAppDockConfig(next);
    set({ config: clean });
    persist(clean);
  },

  addItems: (items, at) => {
    const cur = get().config;
    /* 去重按 **path** 而不是 id：id 由调用方生成（拖入时是时间戳+序号），
       同一文件拖两次会拿到两个不同 id 而重复入栏；而不同文件理论上也可能
       撞 id（同一毫秒拖入多条时序号相同时）。用户语义是「同一个应用不该
       出现两次」，所以 path 才是身份。 */
    const knownIds = new Set(cur.items.map((i) => i.id));
    const knownPaths = new Set(cur.items.map((i) => normalizePath(i.path)));
    const fresh = items.filter((i) => i && i.path && !knownIds.has(i.id) && !knownPaths.has(normalizePath(i.path)));
    if (fresh.length === 0) return;
    const room = Math.max(0, APPDOCK_MAX_ITEMS - cur.items.length);
    const take = fresh.slice(0, room);
    if (take.length === 0) return;
    const index = at === undefined ? cur.items.length : Math.min(Math.max(at, 0), cur.items.length);
    const next = parseAppDockConfig({
      ...cur,
      items: [...cur.items.slice(0, index), ...take, ...cur.items.slice(index)]
    });
    set({ config: next });
    persist(next);
  },

  removeItem: (id) => {
    const cur = get().config;
    const next = parseAppDockConfig({ ...cur, items: cur.items.filter((i) => i.id !== id) });
    set({ config: next });
    persist(next);
  },

  moveItem: (from, to) => {
    const cur = get().config;
    if (from === to || from < 0 || from >= cur.items.length) return;
    const rest = cur.items.filter((_, i) => i !== from);
    const index = Math.min(Math.max(to, 0), rest.length);
    const next = parseAppDockConfig({
      ...cur,
      items: [...rest.slice(0, index), cur.items[from], ...rest.slice(index)]
    });
    set({ config: next });
    persist(next);
  },

  reset: () => {
    const next = { ...appDockDefaults(), items: [] as AppDockItem[] };
    set({ config: next });
    persist(next);
  }
}));
