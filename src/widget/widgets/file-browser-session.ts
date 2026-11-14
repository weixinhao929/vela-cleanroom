/**
 * 文件浏览器会话（刷新 + 预览生命周期）。
 *
 * WHY 独立成模块：这两块状态此前以 `silentReload` ref + `reloadKey` 状态 +
 * 五个预览 ref 散落在 FileBrowserWidget 里，三条刷新路径（手动按钮 / 目录
 * watch 事件 / 20s 降级轮询）各自拼「静默 vs 完整反馈」，取消语义散在三个
 * effect cleanup 里；预览侧 attempted / LRU / 并发 / 取消回滚四件事互相咬合
 * （FW1-07、P2-20、P2-29 三次修复都踩在这张网的不同角落）。收进会话后状态
 * 私有，只能经下面的动词改变，组件只剩渲染与用户事件。
 *
 * 三个会话对象（都可单测，端口全可注入）：
 *  - {@link createRefreshSession}：目录重拉的唯一入口 `refresh({source})`、
 *    请求代际（迟到结果丢弃）、静默去重、静默失败回退到可见错误；
 *  - {@link createLiveWatchSession}：watcher 登记 / 解绑 + 降级轮询的起停
 *    （watcher 建成即停轮询，绑定失败保持轮询）；
 *  - {@link createPreviewSession}：预览拉取的窗口推进、并发上限、LRU 淘汰、
 *    失败不重试（手动刷新才放行）、取消回滚。
 *
 * 边界：工厂不 import React、不直接调 IPC（默认端口指向 file-api，可注入假
 * 端口）；`useFileBrowserRefreshSession` / `useFileBrowserPreviewSession` 只
 * 负责把会话接到 useSyncExternalStore / useTauriEvent / effect 生命周期上。
 *
 * 取消语义（`dispose()`）：只作废在途请求 + 停定时器 + 解绑 watcher，**不做
 * 永久失效**——StrictMode 会「挂载 → 卸载 → 再挂载」同一实例，会话对象随之
 * 复活（下一次 retarget / configure 重新发请求），否则 dev 下小组件首屏永空。
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { applyLiveFolders, listDirectory, readImageDataUrl, readTextPreview, type FileEntry } from "../../lib/file-api";
import { isTauri } from "../../lib/tauri";
import { useTauriEvent } from "../../lib/use-tauri-event";
import { isImageFile, isTextPreviewable } from "./file-shared";

/* ============================ 刷新会话 ============================ */

/** 刷新来源：手动（用户点了东西）/ watch 事件 / 降级轮询。 */
type RefreshSource = "manual" | "live" | "poll";

/** 静默口径：live / poll 是背景重拉（不闪 loading、不动错误块），manual 给完整反馈。 */
function isSilentRefresh(source: RefreshSource): boolean {
  return source !== "manual";
}

/** 一次列目录的结果（Rust `list_directory` 的 { entries, truncated }）。 */
type DirectorySnapshot = { entries: FileEntry[]; truncated: boolean };

/** 刷新会话的只读快照；引用即变化信号（useSyncExternalStore 用）。 */
type RefreshSnapshot = {
  entries: FileEntry[];
  truncated: boolean;
  loading: boolean;
  error: string | null;
  /** 结果代际：每有一轮结果落地 +1；被丢弃的迟到结果不推进。 */
  generation: number;
  /** 最近一轮落地的来源（尚无结果为 null）。 */
  source: RefreshSource | null;
};

/** 刷新会话的可注入端口（默认走 file-api / isTauri，测试可全替）。 */
type RefreshPorts = {
  /** 列目录，默认 file-api `list_directory`。 */
  list?: (path: string | null, showHidden: boolean) => Promise<DirectorySnapshot>;
  /** 是否桌面端，默认 `isTauri()`（浏览器开发模式走样例目录）。 */
  isDesktop?: () => boolean;
  /** 非桌面端占位目录（名称由渲染层翻译后传入）。 */
  sample?: () => FileEntry[];
};

/** 统一刷新入口的参数：`source` 决定反馈强度，`silent` 可显式覆盖。 */
type RefreshOptions = { source?: RefreshSource; silent?: boolean };

type RefreshSession = {
  /** 当前快照；无变化时返回同一对象。 */
  getState: () => RefreshSnapshot;
  subscribe: (listener: () => void) => () => void;
  /** 换目录 / 改「显示隐藏」：作废在途请求并按完整反馈重拉（同路径不改则不动）。 */
  retarget: (next: { path: string | null; showHidden: boolean }) => Promise<boolean>;
  /** 三路刷新的唯一入口；返回是否真的发起了一轮（静默去重时为 false）。 */
  refresh: (options?: RefreshOptions) => Promise<boolean>;
  /** watch 事件 / 轮询到点的统一入口（静默）。 */
  notifyExternalChange: (source?: "live" | "poll") => Promise<boolean>;
  /** 取消在途请求；下一次 retarget / refresh 会重新武装（StrictMode 友好）。 */
  dispose: () => void;
};

/**
 * 建一个目录刷新会话。
 *
 * 反馈口径与旧组件逐条等价：
 *  - manual：`loading = true` + 清错误 → 成功落地条目、失败落地错误；
 *  - live / poll（静默）：不置 loading、不清错误；**成功也算清错误**（F-01），
 *    **失败则回退到可见错误块**（旧结果已不可信，不能假装目录还是那样）；
 *  - 浏览器开发模式：直接给 `sample()` 占位目录，不发 IPC。
 *
 * @param init - 初始目录与「显示隐藏」开关（之后的变更走 `retarget`）。
 * @param ports - 可注入端口；生产不传，走 file-api / isTauri。
 * @returns 刷新会话（状态私有，只有快照 / 订阅 / 三个动词）。
 */
function createRefreshSession(
  init: { path: string | null; showHidden: boolean },
  ports: RefreshPorts = {}
): RefreshSession {
  const list = ports.list ?? listDirectory;
  const isDesktop = ports.isDesktop ?? isTauri;
  const sample = ports.sample ?? (() => []);
  let path = init.path;
  let showHidden = init.showHidden;
  let snapshot: RefreshSnapshot = {
    entries: [],
    truncated: false,
    loading: false,
    error: null,
    generation: 0,
    source: null
  };
  const listeners = new Set<() => void>();
  /** 请求代际：每发起一轮 +1；结果落地前比对，过期结果（含卸载后迟到的）直接丢弃。 */
  let seq = 0;
  /** 在飞请求的序号（0 = 空闲）：静默来源据此去重。 */
  let inflight = 0;
  /** 目标是否已武装：dispose 置回 false，让 StrictMode 重挂载后的 retarget 重新发请求。 */
  let armed = false;

  const emit = (patch: Partial<RefreshSnapshot>): void => {
    snapshot = { ...snapshot, ...patch };
    for (const fn of [...listeners]) fn();
  };

  const run = async (source: RefreshSource, silentOverride?: boolean): Promise<boolean> => {
    armed = true;
    const silent = silentOverride ?? isSilentRefresh(source);
    if (!isDesktop()) {
      /* 浏览器开发模式：占位目录即真相，不发 IPC（旧实现同款）。 */
      seq += 1;
      inflight = 0;
      emit({
        entries: sample(),
        truncated: false,
        loading: false,
        error: null,
        generation: snapshot.generation + 1,
        source
      });
      return true;
    }
    /* 去重：静默来源（watch 事件 / 轮询）遇上任何在飞请求就并进那一轮——Rust
       侧 300ms 合并后仍可能连发两次，重复 IPC 只会让后到结果互相覆盖。手动
       刷新是用户显式意图，抢占在飞请求，旧请求结果按代际丢弃。 */
    if (silent && inflight !== 0) return false;
    const mine = ++seq;
    inflight = mine;
    if (!silent) emit({ loading: true, error: null });
    try {
      const out = await list(path, showHidden);
      if (mine !== seq) return false;
      if (inflight === mine) inflight = 0;
      /* F-01：静默成功同样清错误——目录重建 / 恢复后不该继续卡在错误块。 */
      emit({
        entries: out.entries,
        truncated: out.truncated,
        loading: false,
        error: null,
        generation: snapshot.generation + 1,
        source
      });
      return true;
    } catch (e) {
      if (mine !== seq) return false;
      if (inflight === mine) inflight = 0;
      /* 静默失败回退：背景重拉失败也要把错误摆到界面上（旧条目已不可信，
         清空 + 错误块），否则用户盯着过期列表却毫无提示。 */
      emit({
        entries: [],
        truncated: false,
        loading: false,
        error: String(e),
        generation: snapshot.generation + 1,
        source
      });
      return false;
    }
  };

  const retarget = (next: { path: string | null; showHidden: boolean }): Promise<boolean> => {
    if (armed && next.path === path && next.showHidden === showHidden) return Promise.resolve(false);
    path = next.path;
    showHidden = next.showHidden;
    /* 换目录 / 改「显示隐藏」：在飞请求立刻作废（序号推进），按完整反馈重拉。 */
    seq += 1;
    inflight = 0;
    return run("manual");
  };

  return {
    getState: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    retarget,
    refresh: (options) => run(options?.source ?? "manual", options?.silent),
    notifyExternalChange: (source = "live") => run(source),
    dispose: () => {
      /* 只作废在途请求 + 解除武装：真正的销毁由组件卸载负责，会话本身随闭包回收。 */
      seq += 1;
      inflight = 0;
      armed = false;
    }
  };
}

/* ====================== watcher / 降级轮询会话 ====================== */

/** 降级轮询节拍：watcher 建不起来时每 20s 静默重拉（W-076/F-19）。 */
const POLL_INTERVAL_MS = 20_000;

/** watch 会话的只读快照。 */
type WatchSnapshot = {
  /** watcher 是否已建立（true 时降级轮询停）。 */
  liveActive: boolean;
  /** 降级轮询是否在跑。 */
  polling: boolean;
};

/** watch 会话的可注入端口。 */
type WatchPorts = {
  /** 登记 / 解绑 watcher，默认 file-api `apply_live_folders`。 */
  applyLive?: (
    configs: { instanceId: string; path: string }[]
  ) => Promise<{ instanceId: string; error: string | null }[]>;
  isDesktop?: () => boolean;
  /** 窗口是否可见（轮询只在可见时拉）。 */
  isVisible?: () => boolean;
  intervalMs?: number;
  /** 一次轮询到点（会话已判定「可见」）。 */
  onPoll?: () => void;
  setInterval?: (fn: () => void, ms: number) => number;
  clearInterval?: (id: number) => void;
};

type WatchConfig = { instanceId: string; path: string | null; enabled: boolean };

type LiveWatchSession = {
  getState: () => WatchSnapshot;
  subscribe: (listener: () => void) => () => void;
  /** 配置 watcher 目标：开关关闭 / 无目录 / 非桌面端 → 全停。 */
  configure: (next: WatchConfig) => void;
  /** 停轮询 + 解绑 watcher；下一次 configure 会重新武装（StrictMode 友好）。 */
  dispose: () => void;
};

/**
 * 建一个 watcher / 轮询会话。
 *
 * 起停口径与旧组件逐条等价：先挂降级轮询再建 watcher（watcher 慢时不至于
 * 没有兜底），watcher 建成即停轮询；绑定失败（网络盘 / 系统目录校验不过）
 * 保持轮询。开关关闭时两者都不启动——「关闭即省流量」。
 *
 * @param ports - 可注入端口；生产不传，走 file-api / isTauri / document。
 * @returns watch 会话。
 */
function createLiveWatchSession(ports: WatchPorts = {}): LiveWatchSession {
  const applyLive = ports.applyLive ?? applyLiveFolders;
  const isDesktop = ports.isDesktop ?? isTauri;
  const isVisible = ports.isVisible ?? (() => document.visibilityState === "visible");
  const intervalMs = ports.intervalMs ?? POLL_INTERVAL_MS;
  const onPoll = ports.onPoll;
  const startTimer = ports.setInterval ?? ((fn: () => void, ms: number) => window.setInterval(fn, ms));
  const stopTimer = ports.clearInterval ?? ((id: number) => window.clearInterval(id));

  let snapshot: WatchSnapshot = { liveActive: false, polling: false };
  const listeners = new Set<() => void>();
  let instanceId = "";
  let path: string | null = null;
  let enabled = false;
  let timer: number | null = null;
  /** 登记代际：换目标 / 卸载时推进，迟到的登记结果直接丢弃。 */
  let token = 0;
  /** 是否已向 Rust 登记过 watcher（解绑前先确认，避免空转 IPC）。 */
  let registered = false;
  let armed = false;

  const emit = (patch: Partial<WatchSnapshot>): void => {
    snapshot = { ...snapshot, ...patch };
    for (const fn of [...listeners]) fn();
  };

  const stopPolling = (): void => {
    if (timer != null) {
      stopTimer(timer);
      timer = null;
    }
    if (snapshot.polling) emit({ polling: false });
  };

  const startPolling = (): void => {
    if (timer != null) return;
    timer = startTimer(() => {
      /* 不可见时不拉：小组件常驻桌面，后台每 20s 一次 IPC 纯属浪费。 */
      if (!isVisible()) return;
      onPoll?.();
    }, intervalMs);
    emit({ polling: true });
  };

  const unregister = (): void => {
    if (!registered) return;
    registered = false;
    void applyLive([{ instanceId, path: "" }]).catch(() => {
      /* best-effort：解绑失败不影响本地状态，实例销毁后 Rust 侧登记随之清理 */
    });
  };

  const configure = (next: WatchConfig): void => {
    if (armed && next.instanceId === instanceId && next.path === path && next.enabled === enabled) return;
    armed = true;
    token += 1;
    unregister();
    stopPolling();
    instanceId = next.instanceId;
    path = next.path;
    enabled = next.enabled;
    if (snapshot.liveActive) emit({ liveActive: false });
    if (!enabled || !path || !isDesktop()) return;
    /* 先挂降级轮询再建 watcher：watcher 慢 / 失败时轮询已就位，建成了再停。 */
    startPolling();
    const mine = token;
    registered = true;
    void applyLive([{ instanceId, path }])
      .then((r) => {
        if (mine !== token) return;
        if (r.length > 0 && !r[0].error) {
          emit({ liveActive: true });
          stopPolling();
        }
      })
      .catch(() => {
        /* 绑定失败（网络盘 / 校验不过）：保持降级轮询，liveActive 仍为 false。 */
        if (mine !== token) return;
        registered = false;
      });
  };

  return {
    getState: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    configure,
    dispose: () => {
      token += 1;
      armed = false;
      stopPolling();
      unregister();
    }
  };
}

/* ============================ 预览会话 ============================ */

/** 单轮预览拉取上限：极端大目录只预览前若干项，其余退回图标。 */
const PREVIEW_LIMIT = 48;
/** 预览缓存封顶（大目录滚动浏览防 dataURL 无限累积）。 */
const PREVIEW_CACHE_CAP = 96;
/** 预览失败标记封顶。 */
const PREVIEW_FAILED_CAP = 64;
/** 预览并发上限（IPC 压力）。 */
const PREVIEW_CONCURRENCY = 4;
/** 文本预览读取字节数。 */
const TEXT_PREVIEW_BYTES = 2048;

/** 预览会话的只读快照。 */
type PreviewSnapshot = {
  previews: Record<string, string>;
  failed: Record<string, boolean>;
};

/** 预览会话的可注入端口（默认 file-api + file-shared 分类）。 */
type PreviewPorts = {
  readImage?: (path: string) => Promise<string>;
  readText?: (path: string, root: string | null, maxBytes: number) => Promise<string>;
  isImage?: (name: string) => boolean;
  isText?: (name: string) => boolean;
  limit?: number;
  cacheCap?: number;
  failedCap?: number;
  concurrency?: number;
};

type PreviewConfig = { enabled: boolean; root: string | null };

type PreviewSession = {
  getState: () => PreviewSnapshot;
  subscribe: (listener: () => void) => () => void;
  /** 换目录（整份缓存作废）/ 切视图（列表态取消在飞，缓存留着）。 */
  configure: (next: PreviewConfig) => void;
  /** 推进增量窗口：按「长度 + 尾项」去重，真正变化才补拉一轮。 */
  syncWindow: (entries: readonly FileEntry[]) => void;
  /** 手动刷新：清失败标记（失败项重回可尝试）后无条件补拉一轮。 */
  retryFailed: () => void;
  /** 滚回可见区补拉（用记住的窗口补满配额）。 */
  refill: () => void;
  /** 该路径是否仍需要拉取（滚动补拉判定 / 失败与在飞都不算）。 */
  needsPreview: (path: string) => boolean;
  /** 取消在途拉取（未取回的目标回滚 attempted）；下一次 syncWindow / refill 会重新武装。 */
  dispose: () => void;
};

/**
 * 插入序合并 + 超上限淘汰（P2-20：按**访问序** LRU，而不是插入序）。
 *
 * 插入序 + 「淘汰即从 attempted 摘除」会形成淘汰-重拉循环：被淘汰的老键排
 * 在新条目前面，下一轮 targets 又优先取它们，尾部条目于是永远拉不到。调用
 * 方传入 `touched`（路径 → 最近访问序号）后，淘汰时先丢最久没被访问的。
 * 同时回传被淘汰的键——淘汰必须能从 attempted 摘除（FW1-07），否则这些文件
 * 在本目录内永久不再拉取。
 */
function capMerge<T>(
  prev: Record<string, T>,
  next: Record<string, T>,
  cap: number,
  touched?: ReadonlyMap<string, number>
): { map: Record<string, T>; evicted: string[] } {
  const m = { ...prev, ...next };
  const ks = Object.keys(m);
  if (ks.length <= cap) return { map: m, evicted: [] };
  const age = (k: string) => touched?.get(k) ?? Number.NEGATIVE_INFINITY;
  const evicted = [...ks].sort((a, b) => age(a) - age(b)).slice(0, ks.length - cap);
  for (const k of evicted) delete m[k];
  return { map: m, evicted };
}

/**
 * 建一个预览会话。
 *
 * 拉取口径与旧组件逐条等价：只对当前增量窗口内的条目拉取（新增段优先，
 * 头部未尝试项补满 {@link PREVIEW_LIMIT}），并发 {@link PREVIEW_CONCURRENCY}，
 * 失败记入 failed 且不再重试（只有手动刷新 `retryFailed` 放行），缓存按访问序
 * 淘汰并同步摘除 attempted，取消时未取回的目标回滚 attempted。
 *
 * @param ports - 可注入端口；生产不传。
 * @returns 预览会话。
 */
function createPreviewSession(ports: PreviewPorts = {}): PreviewSession {
  const readImage = ports.readImage ?? readImageDataUrl;
  const readText = ports.readText ?? readTextPreview;
  const isImage = ports.isImage ?? isImageFile;
  const isText = ports.isText ?? isTextPreviewable;
  const limit = ports.limit ?? PREVIEW_LIMIT;
  const cacheCap = ports.cacheCap ?? PREVIEW_CACHE_CAP;
  const failedCap = ports.failedCap ?? PREVIEW_FAILED_CAP;
  const concurrency = Math.max(1, ports.concurrency ?? PREVIEW_CONCURRENCY);

  let previews: Record<string, string> = {};
  let failed: Record<string, boolean> = {};
  let snapshot: PreviewSnapshot = { previews, failed };
  const listeners = new Set<() => void>();
  /** 已尝试（在飞 / 已成功 / 已失败）的路径；只在本目录内有效。 */
  const attempted = new Set<string>();
  /** 访问序（路径 → 单调递增 tick），LRU 淘汰依据。 */
  const touched = new Map<string, number>();
  let touchTick = 0;
  /** 上一轮窗口长度——「新增段」的起点（窗口只增不减）。 */
  let prevLen = 0;
  let window: readonly FileEntry[] = [];
  let windowKey = "";
  let root: string | null = null;
  let enabled = false;
  /** 拉取代际：换目录 / 切视图 / 卸载 / 新一轮都会推进，迟到批次直接丢弃。 */
  let pumpId = 0;
  /** 当前一轮的目标与已取回集合（取消时回滚未取回项）。 */
  let active: { paths: string[]; fetched: Set<string> } | null = null;
  /** 是否已武装：dispose 置回 false，让 StrictMode 重挂载后的 configure 重新生效。 */
  let armed = false;

  const emit = (): void => {
    snapshot = { previews, failed };
    for (const fn of [...listeners]) fn();
  };

  const touch = (keys: readonly string[]): void => {
    const tick = ++touchTick;
    for (const k of keys) touched.set(k, tick);
  };

  const cancelPump = (): void => {
    pumpId += 1;
    if (!active) return;
    /* 取消回滚：未取回的目标从 attempted 摘除，否则它们在本目录内被永久跳过、
       缩略图再不出现（attempted 只在换目录时整体重置）。 */
    for (const p of active.paths) if (!active.fetched.has(p)) attempted.delete(p);
    active = null;
  };

  const reset = (): void => {
    cancelPump();
    attempted.clear();
    touched.clear();
    prevLen = 0;
    window = [];
    windowKey = "";
    previews = {};
    failed = {};
    emit();
  };

  const pump = (): void => {
    if (!enabled) return;
    cancelPump();
    const mine = pumpId;
    const items = window;
    /* 新增段优先：窗口只增不减，先把「上次之后新出现的条目」排前面，再用头部
       未尝试项补满配额——否则前 48 个老条目永远占满每轮配额，144 之后的新
       条目一次都拉不到（大目录尾部长期占位）。首屏（新增段 = 全部）仍是头部
       优先，视觉不变。 */
    const freshFrom = prevLen;
    prevLen = items.length;
    const isPreviewable = (e: FileEntry) => !e.is_dir && (isImage(e.name) || isText(e.name)) && !attempted.has(e.path);
    const targets = items.slice(freshFrom).filter(isPreviewable).slice(0, limit);
    if (targets.length < limit) {
      for (const e of items) {
        if (targets.length >= limit) break;
        if (isPreviewable(e) && !targets.includes(e)) targets.push(e);
      }
    }
    if (targets.length === 0) return;
    const state = { paths: targets.map((e) => e.path), fetched: new Set<string>() };
    for (const p of state.paths) attempted.add(p);
    active = state;
    void (async () => {
      for (let i = 0; i < targets.length; i += concurrency) {
        if (mine !== pumpId) return;
        const results = await Promise.all(
          targets
            .slice(i, i + concurrency)
            .map((e) =>
              (isImage(e.name) ? readImage(e.path) : readText(e.path, root, TEXT_PREVIEW_BYTES))
                .then((r) => [e.path, r, true] as const)
                .catch(() => [e.path, null, false] as const)
            )
        );
        if (mine !== pumpId) return;
        const next: Record<string, string> = {};
        const failedNow: Record<string, boolean> = {};
        for (const r of results) {
          if (r[2] && typeof r[1] === "string") {
            next[r[0]] = r[1];
            state.fetched.add(r[0]);
          } else {
            failedNow[r[0]] = true;
          }
        }
        if (Object.keys(next).length > 0) {
          touch(Object.keys(next));
          const merged = capMerge(previews, next, cacheCap, touched);
          /* FW1-07：淘汰项同步从 attempted 摘除，回滚浏览时能重新拉取。 */
          for (const k of merged.evicted) attempted.delete(k);
          previews = merged.map;
        }
        if (Object.keys(failedNow).length > 0) failed = capMerge(failed, failedNow, failedCap).map;
        if (Object.keys(next).length > 0 || Object.keys(failedNow).length > 0) emit();
      }
    })();
  };

  const configure = (next: PreviewConfig): void => {
    if (next.root !== root || !armed) {
      /* 换目录（或首次 / 重挂载）：缓存 / 失败标记 / 访问序 / 窗口长度整份作废。 */
      armed = true;
      root = next.root;
      enabled = next.enabled;
      reset();
      return;
    }
    if (next.enabled === enabled) return;
    enabled = next.enabled;
    if (!enabled) {
      /* 切回列表：取消在飞拉取，缓存留着（切回预览立即复用）。 */
      cancelPump();
      return;
    }
    pump();
  };

  const syncWindow = (entries: readonly FileEntry[]): void => {
    if (!armed) return;
    window = entries;
    const key = `${entries.length}|${entries.at(-1)?.path ?? ""}`;
    if (key === windowKey) return;
    windowKey = key;
    pump();
  };

  return {
    getState: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    configure,
    syncWindow,
    retryFailed: () => {
      if (!enabled) return;
      const keys = Object.keys(failed);
      if (keys.length > 0) {
        for (const k of keys) attempted.delete(k);
        failed = {};
        emit();
      }
      /* 手动刷新总是补拉一轮：目录内容可能被外部改过，缓存已满时靠头部未尝试
         项继续推进（与旧 previewEpoch 语义一致）。 */
      pump();
    },
    refill: () => {
      if (!enabled) return;
      pump();
    },
    needsPreview: (p) => !previews[p] && !failed[p] && !attempted.has(p),
    dispose: () => {
      cancelPump();
      armed = false;
    }
  };
}

/* ============================ React 接线 ============================ */

type FileBrowserRefreshOptions = {
  instanceId: string;
  /** 当前目录（null = 桌面）。 */
  path: string | null;
  showHidden: boolean;
  /** watcher 目标（当前目录，或常用目录里的桌面）。 */
  watchPath: string | null;
  /** 实时同步开关（关闭即不登记 watcher、也不轮询）。 */
  liveSync: boolean;
  /** 非桌面端占位目录（名称由渲染层翻译后传入）。 */
  sample: () => FileEntry[];
};

type FileBrowserRefreshHandle = {
  entries: FileEntry[];
  truncated: boolean;
  loading: boolean;
  error: string | null;
  liveActive: boolean;
  polling: boolean;
  /** 手动刷新（按钮 / 落盘后重拉）：目录给 loading 反馈。 */
  refresh: () => void;
};

type FileBrowserPreviewOptions = {
  /** 当前目录（文本预览的根）。 */
  root: string | null;
  /** 预览是否启用（列表态 / 浏览器开发模式关闭）。 */
  enabled: boolean;
  /** 增量窗口（只对渲染出来的条目拉取）。 */
  previewWindow: readonly FileEntry[];
};

type FileBrowserPreviewHandle = {
  previews: Record<string, string>;
  failed: Record<string, boolean>;
  /** 该路径是否仍需要拉取（滚动补拉判定）。 */
  needsPreview: (path: string) => boolean;
  /** 滚回可见区补拉。 */
  refill: () => void;
  /** 手动刷新：清失败标记后重补一轮。 */
  retryFailed: () => void;
};

/**
 * 目录刷新 + watcher 的 React 接线。
 *
 * 会话对象只建一次（端口与初始值在创建时冻结），之后一律经 effect 推进：
 * `path / showHidden` → `retarget`；`liveSync / watchPath` → `configure`；
 * live-folder 事件 → 静默刷新（按 instanceId 过滤）；语言 / 词典切换 → 按
 * 手动口径重取（旧 effect 依赖 `tr` 的等价物）。
 *
 * @param options - 目录、开关与占位目录提供者。
 * @returns 供渲染的刷新快照 + 手动刷新动词。
 */
export function useFileBrowserRefreshSession(options: FileBrowserRefreshOptions): FileBrowserRefreshHandle {
  const { instanceId, path, showHidden, watchPath, liveSync, sample } = options;

  /* 占位目录回调经 ref 间接：会话只建一次，语言切换后要拿到新的翻译函数。 */
  const sampleRef = useRef(sample);
  const [refreshSession] = useState(() =>
    createRefreshSession({ path, showHidden }, { sample: () => sampleRef.current() })
  );
  /* 轮询到点 = 一次静默重拉（与 watch 事件同一入口，去重口径一致）。 */
  const [watchSession] = useState(() =>
    createLiveWatchSession({ onPoll: () => void refreshSession.notifyExternalChange("poll") })
  );

  const refreshState = useSyncExternalStore(refreshSession.subscribe, refreshSession.getState);
  const watchState = useSyncExternalStore(watchSession.subscribe, watchSession.getState);

  /* 换目录 / 改「显示隐藏」：作废在飞请求 + 完整反馈重拉。 */
  useEffect(() => {
    void refreshSession.retarget({ path, showHidden });
  }, [refreshSession, path, showHidden]);

  /* watcher 登记 / 降级轮询起停：开关关闭或没有目标时全停。 */
  useEffect(() => {
    watchSession.configure({ instanceId, path: watchPath, enabled: liveSync });
  }, [watchSession, instanceId, watchPath, liveSync]);

  /* live-folder 事件只当脏标记（300ms 合并由 Rust 侧做），静默重拉 + 去重。 */
  useTauriEvent<{ instanceId: string; path: string }>("live-folder:change", (p) => {
    if (!p || p.instanceId !== instanceId) return;
    void refreshSession.notifyExternalChange("live");
  });

  /* 语言 / 词典切换：占位目录名与错误文案要重取（旧效果依赖 tr）。 */
  const lastSample = useRef(sample);
  useEffect(() => {
    sampleRef.current = sample;
    if (lastSample.current === sample) return;
    lastSample.current = sample;
    void refreshSession.refresh({ source: "manual" });
  }, [refreshSession, sample]);

  /* 卸载：作废在途请求 + 停轮询 + 解绑 watcher（StrictMode 重挂载会重新武装）。 */
  useEffect(
    () => () => {
      refreshSession.dispose();
      watchSession.dispose();
    },
    [refreshSession, watchSession]
  );

  const refresh = useCallback(() => {
    void refreshSession.refresh({ source: "manual" });
  }, [refreshSession]);

  return {
    entries: refreshState.entries,
    truncated: refreshState.truncated,
    loading: refreshState.loading,
    error: refreshState.error,
    liveActive: watchState.liveActive,
    polling: watchState.polling,
    refresh
  };
}

/**
 * 预览会话的 React 接线：窗口推进按「长度 + 尾项」去重，切目录 / 切视图由
 * `configure` 统一处理。
 *
 * @param options - 当前目录、预览开关与增量窗口。
 * @returns 预览缓存 / 失败标记 + 补拉与重试动词。
 */
export function useFileBrowserPreviewSession(options: FileBrowserPreviewOptions): FileBrowserPreviewHandle {
  const { root, enabled, previewWindow } = options;
  const [session] = useState(() => createPreviewSession());
  const state = useSyncExternalStore(session.subscribe, session.getState);

  useEffect(() => {
    session.configure({ enabled, root });
  }, [session, enabled, root]);

  /* 窗口身份每渲染算一次、会话内部 O(1) 去重：与旧 previewKey 等价，但不必
     把 windowedEntries 的引用漂移写进依赖豁免。 */
  useEffect(() => {
    session.syncWindow(previewWindow);
  }, [session, previewWindow, enabled, root]);

  useEffect(() => () => session.dispose(), [session]);

  return {
    previews: state.previews,
    failed: state.failed,
    needsPreview: session.needsPreview,
    refill: session.refill,
    retryFailed: session.retryFailed
  };
}
