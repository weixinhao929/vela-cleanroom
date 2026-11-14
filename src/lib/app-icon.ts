/**
 * 应用图标统一服务（P0-1）：缓存 + 单飞 + 并发池 + 超时 + 命令链回退 + 失败负缓存。
 *
 * 四个消费方（启动台 / AppDock / 快捷方式 / 快捷方式文件夹弹层）此前各写一套
 * 取数与缓存；本模块是唯一取数入口：
 *  - 键 = `norm(path)|size`（小写 + 正斜杠归一，与旧 app-icon-cache 同规则）；
 *  - 容量 LRU 512（沿用启动台已验证的上限）；
 *  - `appdock_icon` 失败/空串 → `get_app_icon` 兼容兜底；
 *  - 两条链都带 8s 超时（Shell 扩展在云盘/压缩软件上可能卡死）；
 *  - 失败负缓存 15s 冷却，最多 3 次（`retry` 立即清标记）。
 *
 * 失败语义：`getAppIcon` resolve null 表示「已确认失败」，不抛错；浏览器模式
 * 直接返回 null，不写负缓存。所有 IPC 经 `lib/tauri.ts`。
 *
 * 测试隔离：模块级缓存跨用例存活，调用方在 `beforeEach` 里
 * `__resetAppIconsForTest()`。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { invokeWithTimeout, isTauri } from "./tauri";

type AppIconStrategy = "auto" | "appdock-first" | "shell-first";

type AppIconOptions = {
  /** 请求像素尺寸；默认 64，内部 clamp 到 16–256。 */
  size?: number;
  /** `auto` = appdock_icon 优先、get_app_icon 回退；默认 auto。 */
  strategy?: AppIconStrategy;
  /** 单次 IPC 超时，默认 8000ms。 */
  timeoutMs?: number;
};

type ResolvedOptions = {
  size: number;
  strategy: AppIconStrategy;
  timeoutMs: number;
};

const CACHE_MAX = 512;
const FAIL_MAX = 512;
const FAIL_COOLDOWN_MS = 15000;
const MAX_ATTEMPTS = 3;
const CONCURRENCY = 4;
const DEFAULT_SIZE = 64;
const DEFAULT_TIMEOUT_MS = 8000;

const cache = new Map<string, string>();
const failures = new Map<string, { attempts: number; lastAt: number }>();
const inflight = new Map<string, Promise<string | null>>();
let active = 0;
const waiters: (() => void)[] = [];

export function toIconSrc(raw: string): string {
  return raw.startsWith("data:") ? raw : `data:image/png;base64,${raw}`;
}

function norm(path: string): string {
  return path.toLowerCase().replace(/\//g, "\\");
}

function resolveOptions(opts?: AppIconOptions): ResolvedOptions {
  const size = Math.min(256, Math.max(16, Math.round(opts?.size ?? DEFAULT_SIZE)));
  const strategy = opts?.strategy ?? "auto";
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return { size, strategy, timeoutMs };
}

function cacheKey(path: string, size: number): string {
  return `${norm(path)}|${size}`;
}

function cacheSet(key: string, src: string): void {
  cache.delete(key);
  cache.set(key, src);
  while (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function failureOf(key: string): { attempts: number; lastAt: number } | undefined {
  return failures.get(key);
}

/** 失败是否处于冷却/耗尽状态（hook 据此决定是否排重试）。 */
function isFailureBlocked(key: string): boolean {
  const fail = failures.get(key);
  if (!fail) return false;
  if (fail.attempts >= MAX_ATTEMPTS) return true;
  return Date.now() - fail.lastAt < FAIL_COOLDOWN_MS;
}

function markFailed(key: string): void {
  const prev = failures.get(key);
  failures.delete(key);
  failures.set(key, { attempts: (prev?.attempts ?? 0) + 1, lastAt: Date.now() });
  while (failures.size > FAIL_MAX) {
    const oldest = failures.keys().next().value;
    if (oldest === undefined) break;
    failures.delete(oldest);
  }
}

async function acquire(): Promise<void> {
  if (active < CONCURRENCY) {
    active += 1;
    return;
  }
  await new Promise<void>((resolve) => waiters.push(resolve));
  active += 1;
}

function release(): void {
  active -= 1;
  const next = waiters.shift();
  if (next) next();
}

async function tryCommand(
  path: string,
  size: number,
  timeoutMs: number,
  appdockFirst: boolean
): Promise<string | null> {
  const commands: [string, Record<string, unknown>][] = appdockFirst
    ? [
        ["appdock_icon", { path, size }],
        ["get_app_icon", { path }]
      ]
    : [
        ["get_app_icon", { path }],
        ["appdock_icon", { path, size }]
      ];
  for (const [cmd, args] of commands) {
    try {
      const raw = await invokeWithTimeout<string | null>(cmd, args, timeoutMs);
      if (raw && raw.length >= 32) return toIconSrc(raw);
    } catch {
      /* 命令不可用/超时/无图标：落下一级 */
    }
  }
  return null;
}

async function fetchIcon(path: string, opts: ResolvedOptions): Promise<string | null> {
  await acquire();
  try {
    return await tryCommand(path, opts.size, opts.timeoutMs, opts.strategy !== "shell-first");
  } finally {
    release();
  }
}

/** 单图标：缓存命中 → 单飞请求 → 命令链。null = 已确认失败。 */
export function getAppIcon(path: string, opts?: AppIconOptions): Promise<string | null> {
  if (!path) return Promise.resolve(null);
  const resolved = resolveOptions(opts);
  const key = cacheKey(path, resolved.size);
  const hit = cache.get(key);
  if (hit !== undefined) {
    cache.delete(key);
    cache.set(key, hit);
    return Promise.resolve(hit);
  }
  if (isFailureBlocked(key)) return Promise.resolve(null);
  const existing = inflight.get(key);
  if (existing) return existing;
  if (!isTauri()) return Promise.resolve(null);
  const promise = fetchIcon(path, resolved)
    .then((src) => {
      if (src) {
        cacheSet(key, src);
        failures.delete(key);
      } else {
        markFailed(key);
      }
      return src;
    })
    .finally(() => inflight.delete(key));
  inflight.set(key, promise);
  return promise;
}

/** 批量：只请求未命中项，返回 path → dataURL | null。 */
export async function getAppIcons(paths: string[], opts?: AppIconOptions): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  const unique = [...new Set(paths.filter(Boolean))];
  await Promise.all(
    unique.map(async (path) => {
      out.set(path, await getAppIcon(path, opts));
    })
  );
  return out;
}

/** 目标内容变更后失效（shortcut_watch 的 modified 事件）；不区分尺寸。 */
export function invalidateAppIcons(paths: Iterable<string>): void {
  for (const path of paths) {
    const prefix = `${norm(path)}|`;
    for (const key of [...cache.keys()]) {
      if (key.startsWith(prefix)) cache.delete(key);
    }
    for (const key of [...failures.keys()]) {
      if (key.startsWith(prefix)) failures.delete(key);
    }
  }
}

/** 清失败负缓存（启动台「刷新」）。 */
export function clearAppIconFailures(paths: string[]): void {
  for (const path of paths) {
    const prefix = `${norm(path)}|`;
    for (const key of [...failures.keys()]) {
      if (key.startsWith(prefix)) failures.delete(key);
    }
  }
}

/** 缓存里是否已有该 path + size 的结果（Hook 请求前同步出图，避免骨架闪动）。 */
function cachedIcon(path: string, size: number): string | undefined {
  const key = cacheKey(path, size);
  const hit = cache.get(key);
  if (hit === undefined) return undefined;
  cache.delete(key);
  cache.set(key, hit);
  return hit;
}

/** 测试辅助：当前缓存键（LRU 序，旧 → 新）。 */
export function __appIconCacheKeysForTest(): string[] {
  return [...cache.keys()];
}

/** 测试辅助：清空缓存、负缓存、单飞表与并发计数。 */
export function __resetAppIconsForTest(): void {
  cache.clear();
  failures.clear();
  inflight.clear();
  active = 0;
  waiters.length = 0;
}

export type AppIcons = {
  /** path → dataURL；null = 已失败；缺键 = 还没请求。 */
  icons: Record<string, string | null>;
  /** 把一批 path 放进取图标队列（幂等）。 */
  request: (paths: string[]) => void;
  /** 清失败标记并重试（刷新按钮 / watch 失效）。 */
  retry: (paths: string[]) => void;
};

/** 订阅式 Hook：视图驱动 request/retry，不在挂载时自动全量拉取。 */
export function useAppIcons(opts?: AppIconOptions): AppIcons {
  const resolved = resolveOptions(opts);
  const { size, strategy, timeoutMs } = resolved;
  const [icons, setIcons] = useState<Record<string, string | null>>({});
  const alive = useRef(true);
  const requested = useRef(new Set<string>());
  const timers = useRef(new Map<string, number>());

  useEffect(() => {
    alive.current = true;
    const pending = timers.current;
    return () => {
      alive.current = false;
      for (const timer of pending.values()) window.clearTimeout(timer);
      pending.clear();
    };
  }, []);

  const scheduleRetry = useCallback(
    (path: string) => {
      if (timers.current.has(path)) return;
      const key = cacheKey(path, size);
      const fail = failureOf(key);
      if (!fail || fail.attempts >= MAX_ATTEMPTS) return;
      timers.current.set(
        path,
        window.setTimeout(() => {
          timers.current.delete(path);
          if (!alive.current) return;
          requested.current.delete(path);
          void getAppIcon(path, { size, strategy, timeoutMs }).then((src) => {
            if (!alive.current) return;
            setIcons((prev) => (prev[path] === (src ?? null) ? prev : { ...prev, [path]: src }));
            if (src === null) scheduleRetry(path);
          });
        }, FAIL_COOLDOWN_MS)
      );
    },
    [size, strategy, timeoutMs]
  );

  const request = useCallback(
    (paths: string[]) => {
      for (const path of paths) {
        if (!path || requested.current.has(path)) continue;
        requested.current.add(path);
        const hit = cachedIcon(path, size);
        if (hit !== undefined) {
          setIcons((prev) => (prev[path] === hit ? prev : { ...prev, [path]: hit }));
          continue;
        }
        void getAppIcon(path, { size, strategy, timeoutMs }).then((src) => {
          if (!alive.current) return;
          setIcons((prev) => (prev[path] === (src ?? null) ? prev : { ...prev, [path]: src }));
          if (src === null) scheduleRetry(path);
        });
      }
    },
    [size, strategy, timeoutMs, scheduleRetry]
  );

  const retry = useCallback(
    (paths: string[]) => {
      clearAppIconFailures(paths);
      setIcons((prev) => {
        const next = { ...prev };
        for (const path of paths) delete next[path];
        return next;
      });
      for (const path of paths) {
        requested.current.delete(path);
        const timer = timers.current.get(path);
        if (timer) {
          window.clearTimeout(timer);
          timers.current.delete(path);
        }
      }
      request(paths);
    },
    [request]
  );

  return { icons, request, retry };
}
