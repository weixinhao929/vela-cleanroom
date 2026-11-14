/**
 * 启动台搜索会话（L1）——「打开 → 扫描 → 结果 → 回车 → 关闭」的唯一事实源。
 *
 * 此前这段生命周期散在视图里：`refresh()` 自带一个 6s 定时器（比后端契约短，
 * UWP 慢机器上会提前落到「没有找到已安装应用」）、取消只靠「不再 setState」
 * 的默契（卸载后才到的回调照样落结果）、回车提交的防重入用视图内的
 * `launchingRef`、而「回车启动谁」的判定又同时存在于 `launcher-model.enterTarget`
 * 与 `lib/enter-results.enterResults`（同一套 sameSource 口径抄了两份）。
 *
 * 本模块把这些收敛成**一个可单测的会话对象**（不依赖 React）：
 *
 *  - 扫描：`start(force)` 起一轮，`load` 回调 = 结果就绪（两阶段扫描会回调
 *    两次，每次都刷新表），`phase` 取 `idle | scanning | ready | timeout`；
 *  - 超时：`LAUNCHER_SCAN_TIMEOUT_MS` 由后端单段 IPC 上限（`APP_SCAN_TIMEOUT_MS`）
 *    乘两阶段推导，不再是孤立的 6000；超时只把面板从「扫描中」放出来（空态 +
 *    重试入口），**不**丢弃后续迟到结果；
 *  - 取消：`cancel()`（卸载）/ `reset()`（重新打开）自增轮次代号，迟到回调
 *    按代号丢弃——这是「取消后不落结果」的判据；
 *  - 回车提交：`submit()` 一次取目标（同源判定复用 `lib/enter-results`），
 *    `beginSubmit()` / `endSubmit(ok)` 是启动在途闸（F8-04：双击磁贴 / 退场
 *    动画期再按 Enter 不得发第二次 `launch_app`，失败立刻放开）。
 */
import { resolveEnterResults } from "../../lib/enter-results";
import { APP_SCAN_TIMEOUT_MS, loadAppIndex, type AppInfo } from "../../lib/spotlight";

/**
 * 扫描兜底超时。
 *
 * `loadAppIndex` 是**两阶段**扫描（经典 .lnk 先行 + UWP PowerShell 合并），
 * 每段 `invokeWithTimeout` 的上限都是 `APP_SCAN_TIMEOUT_MS`。视图侧的兜底必须
 * 覆盖两段的上限——旧值 6000 比单段上限（8000）还短，UWP 慢机器上会在扫描
 * 正常进行时误报「没有找到已安装应用」。
 */
export const LAUNCHER_SCAN_TIMEOUT_MS = APP_SCAN_TIMEOUT_MS * 2;

/** 会话阶段：`timeout` = 兜底到点仍未收到任何回调（空态 + 重试入口）。 */
type LauncherScanPhase = "idle" | "scanning" | "ready" | "timeout";

export type LauncherSessionState = {
  phase: LauncherScanPhase;
  /** 当前应用表（两阶段扫描的第二段到达后整表替换）。 */
  apps: AppInfo[];
  /** 启动在途（防重入；成功后面板收起，闸在 `reset()` 时放开）。 */
  submitting: boolean;
};

type LauncherSessionDeps = {
  /** 应用索引加载（默认 `lib/spotlight::loadAppIndex`，单测可注入）。 */
  load?: (onUpdate: (apps: AppInfo[]) => void, force: boolean) => void;
  /** 兜底超时（默认 {@link LAUNCHER_SCAN_TIMEOUT_MS}）。 */
  timeoutMs?: number;
  setTimer?: (fn: () => void, ms: number) => number;
  clearTimer?: (handle: number) => void;
};

type LauncherSearchSession = {
  subscribe: (fn: () => void) => () => void;
  getState: () => LauncherSessionState;
  /** 起一轮扫描（首帧 / 重新打开 / 重扫按钮）。`force` 跳过缓存。 */
  start: (force?: boolean) => void;
  /** 取消在途轮次并清定时器（卸载）。迟到结果按代号丢弃。 */
  cancel: () => void;
  /** 重新打开：放开启动在途闸并取消在途轮次（不清应用表）。 */
  reset: () => void;
  /** 启动在途闸：首次返回 true，在途期间 false（回车 / 双击共用）。 */
  beginSubmit: () => boolean;
  /** 结束一次启动：失败放开闸，成功保持关闭直到 `reset()`。 */
  endSubmit: (ok: boolean) => void;
};

const INITIAL: LauncherSessionState = { phase: "idle", apps: [], submitting: false };

/**
 * 创建搜索会话。
 *
 * 依赖全部可注入（`load` / 定时器），单测不碰真 IPC 与真时钟。
 */
export function createLauncherSearchSession(deps: LauncherSessionDeps = {}): LauncherSearchSession {
  const load = deps.load ?? ((onUpdate, force) => loadAppIndex(onUpdate, force));
  const timeoutMs = deps.timeoutMs ?? LAUNCHER_SCAN_TIMEOUT_MS;
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => window.setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((handle: number) => window.clearTimeout(handle));

  let state: LauncherSessionState = INITIAL;
  const listeners = new Set<() => void>();
  let timer: number | null = null;
  /** 轮次代号：取消 / 重开后旧一轮的回调与超时都不得再改状态。 */
  let gen = 0;

  const emit = (): void => {
    for (const fn of [...listeners]) fn();
  };
  const patch = (next: Partial<LauncherSessionState>): void => {
    const merged = { ...state, ...next };
    if (merged.phase === state.phase && merged.apps === state.apps && merged.submitting === state.submitting) return;
    state = merged;
    emit();
  };
  const clearScanTimer = (): void => {
    if (timer === null) return;
    clearTimer(timer);
    timer = null;
  };

  return {
    subscribe(fn) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    getState: () => state,
    start(force = false) {
      const myGen = ++gen;
      clearScanTimer();
      patch({ phase: "scanning" });
      timer = setTimer(() => {
        timer = null;
        if (myGen !== gen) return;
        /* 兜底只放出「扫描中」：表为空时面板显示空态 + 重试按钮。迟到结果
           仍然允许落（同一轮代号未变），用户不必手动重扫。 */
        patch({ phase: "timeout" });
      }, timeoutMs);
      load((apps) => {
        if (myGen !== gen) return; // 已取消 / 已重开：丢弃迟到结果
        clearScanTimer();
        patch({ apps, phase: "ready" });
      }, force);
    },
    cancel() {
      gen++;
      clearScanTimer();
      patch({ phase: "idle" });
    },
    reset() {
      gen++;
      clearScanTimer();
      patch({ phase: "idle", submitting: false });
    },
    beginSubmit() {
      if (state.submitting) return false;
      patch({ submitting: true });
      return true;
    },
    endSubmit(ok) {
      if (!ok) patch({ submitting: false });
    }
  };
}

type EnterSelectionArgs<T> = {
  /** 输入框此刻的值（同步）。 */
  query: string;
  /** 渲染结果集对应的查询（`useDeferredValue` 可能落后一拍）。 */
  deferredQuery: string;
  /** 已渲染的结果集（扁平顺序）。 */
  rendered: readonly T[];
  /** 按查询现算的结果集（只在两查询不一致时调用）。 */
  compute: (q: string) => readonly T[];
  /** 高亮下标（相对已渲染结果集；-1 = 无高亮）。 */
  activeIndex: number;
};

type EnterSelection<T> = {
  /** 本次 Enter 该用的结果集（与同步 query 同源）。 */
  list: readonly T[];
  /** 结果集是否就是已渲染那份（false 时 `activeIndex` 不可信）。 */
  sameSource: boolean;
  /** 最终目标：高亮项，无高亮 / 不同源时退回首项；空集为 undefined。 */
  target: T | undefined;
};

/**
 * 回车提交规则（**唯一实现**）。
 *
 * `launcher-model.enterTarget` 与 `lib/enter-results.enterResults` 都委托到这里：
 *  - 查询一致 → 复用已渲染结果集与高亮下标；
 *  - deferred 落后一拍（F8-06）→ 用同步 query 现算，且**不复用旧下标**
 *    （两个列表的项与顺序都可能不同，旧下标会启动一个与高亮无关的应用），
 *    退回现算结果第一项；
 *  - 无高亮（`activeIndex < 0`）→ 第一项；空集 → `undefined`（不启动任何东西）。
 */
export function enterSelection<T>(args: EnterSelectionArgs<T>): EnterSelection<T> {
  const { list, sameSource } = resolveEnterResults(args.query, args.deferredQuery, args.rendered, args.compute);
  const index = sameSource ? args.activeIndex : -1;
  return { list, sameSource, target: list[index] ?? list[0] };
}
