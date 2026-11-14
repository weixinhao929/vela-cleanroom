/**
 * 亮度共享 store（P1-2）：完整卡片与迷你磁贴共用一份「显示器列表 + 乐观值 +
 * 失败集合 + 加载态」。
 *
 * 行为：
 *  - 首个 active 消费者：枚举一次 + 安装 `brightness:write-failed` 监听；
 *    最后一个消费者卸载时拆除监听并尾发最后待写值。
 *  - `setValue`：乐观值逐帧更新（滑条跟手），IPC 按 120ms 窗口合并 + 尾发；
 *    Rust 侧仍有 300ms 重启式防抖，前端合并不改变最终值。
 *  - 写失败（事件或 IPC reject）加入 `failed`；`reload()` 成功后清空。
 *  - OSD 不在这里：完整卡片订阅 `subscribeBrightnessWrites` 自行 notifyOsd，
 *    迷你磁贴不发（现有「岛内不自藏」策略）。
 *
 * 类型单一来源：`types/bindings/BrightnessMonitor`（Rust brightness.rs，ts-rs）。
 * 测试隔离：`__resetBrightnessForTest()`。
 */
import { useEffect, useSyncExternalStore } from "react";
import type { BrightnessMonitor } from "../types/bindings/BrightnessMonitor";
import { invoke, isTauri } from "./tauri";

type BrightnessState = {
  monitors: BrightnessMonitor[] | null;
  values: Record<string, number>;
  failed: ReadonlySet<string>;
  loading: boolean;
  error: string | null;
};

type BrightnessApi = BrightnessState & {
  /** 乐观更新 + 120ms 合并写 + 尾发；失败加入 failed。 */
  setValue(key: string, value: number): void;
  /** 重新枚举（成功后清 failed 标记）。 */
  reload(): void;
};

const SLIDE_SEND_MS = 120;
const EMPTY_FAILED: ReadonlySet<string> = new Set();

let state: BrightnessState = {
  monitors: null,
  values: {},
  failed: EMPTY_FAILED,
  loading: false,
  error: null
};
const listeners = new Set<() => void>();
const writeListeners = new Set<(key: string, value: number) => void>();
/** 安装代数：最后一个消费者卸载后旧代异步 listen 回来要自拆。 */
let installGen = 0;
let installed = false;
let consumers = 0;
let loaded = false;
let unlisten: (() => void) | null = null;
const pending = new Map<string, number>();
let timer = 0;
let lastSentAt = 0;

function notify(): void {
  for (const fn of listeners) fn();
}

function patch(next: Partial<BrightnessState>): void {
  state = { ...state, ...next };
  notify();
}

function addFailed(key: string): void {
  if (state.failed.has(key)) return;
  const failed = new Set(state.failed);
  failed.add(key);
  patch({ failed });
}

function flush(): void {
  if (timer) {
    window.clearTimeout(timer);
    timer = 0;
  }
  if (pending.size === 0) return;
  const entries = [...pending.entries()];
  pending.clear();
  lastSentAt = Date.now();
  for (const [key, value] of entries) {
    for (const cb of writeListeners) cb(key, value);
    if (!isTauri()) continue;
    void invoke("set_brightness", { key, value }).catch(() => addFailed(key));
  }
}

function load(): void {
  if (!isTauri()) return;
  const gen = installGen;
  patch({ loading: true, error: null });
  void invoke<BrightnessMonitor[]>("list_brightness_monitors")
    .then((rows) => {
      if (gen !== installGen) return;
      loaded = true;
      patch({ monitors: rows, values: {}, failed: EMPTY_FAILED, loading: false, error: null });
    })
    .catch((e) => {
      if (gen !== installGen) return;
      patch({ loading: false, error: String(e) });
    });
}

function acquire(): void {
  consumers += 1;
  if (installed) return;
  installed = true;
  const gen = ++installGen;
  if (!isTauri()) return;
  if (!loaded) load();
  void import("@tauri-apps/api/event")
    .then(({ listen }) =>
      listen<{ key: string }>("brightness:write-failed", (e) => {
        if (e.payload?.key) addFailed(e.payload.key);
      })
    )
    .then((un) => {
      if (gen !== installGen) {
        un();
        return;
      }
      unlisten = un;
    })
    .catch(() => {});
}

function release(): void {
  consumers = Math.max(0, consumers - 1);
  if (consumers > 0) return;
  /* 尾发：拖动中关闭卡片 / 切视图不能丢最后一段偏移；此处不碰 state。 */
  if (timer) {
    window.clearTimeout(timer);
    timer = 0;
  }
  if (pending.size > 0) {
    const entries = [...pending.entries()];
    pending.clear();
    for (const [key, value] of entries) {
      if (isTauri()) void invoke("set_brightness", { key, value }).catch(() => {});
    }
  }
  unlisten?.();
  unlisten = null;
  installed = false;
  installGen += 1;
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

const getSnapshot = () => state;

export function useBrightness(active: boolean): BrightnessApi {
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  useEffect(() => {
    if (!active) return;
    acquire();
    return () => release();
  }, [active]);
  return { ...snap, setValue, reload: load };
}

/** 乐观更新 + 120ms 合并写（尾发）。 */
export function setValue(key: string, value: number): void {
  patch({ values: { ...state.values, [key]: value } });
  pending.set(key, value);
  const wait = SLIDE_SEND_MS - (Date.now() - lastSentAt);
  if (wait <= 0) {
    flush();
  } else if (!timer) {
    timer = window.setTimeout(() => {
      timer = 0;
      flush();
    }, wait);
  }
}

/** 订阅实际发出的写入（完整卡片据此发 OSD，与 IPC 同一合并节拍）。 */
export function subscribeBrightnessWrites(cb: (key: string, value: number) => void): () => void {
  writeListeners.add(cb);
  return () => {
    writeListeners.delete(cb);
  };
}

/** 测试专用：清状态、停定时器、拆监听。 */
export function __resetBrightnessForTest(): void {
  if (timer) window.clearTimeout(timer);
  timer = 0;
  pending.clear();
  lastSentAt = 0;
  consumers = 0;
  installed = false;
  loaded = false;
  installGen += 1;
  unlisten?.();
  unlisten = null;
  listeners.clear();
  writeListeners.clear();
  state = { monitors: null, values: {}, failed: EMPTY_FAILED, loading: false, error: null };
}
