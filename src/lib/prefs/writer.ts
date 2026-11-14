import { isTauri } from "../tauri";
import { isPersistSuspended } from "../persist-gate";
import { reportPersistError } from "../persist-error";
import { PREFS_PENDING_KEY, SETTINGS_KEY } from "../storage-keys";
import { applyPrefsPatch, diffPrefs, isEmptyPrefsPatch } from "./patch";
import { getPrefsPort } from "./port";
import type { PrefsPatch, PrefsSnapshot } from "./types";

/**
 * 设置持久化的**复制状态机**：本窗投影 ⇄ SQLite 权威。
 *
 * ## 为什么单独一层
 * 这套状态原本是 `settings-store.ts` 里的十五个模块级 `let`（同步基线、已见
 * revision、已水合、在飞、待写、等权威、等权威时的基线、延期事件、订阅句柄、
 * 权威确为空、权威读不到、退避重试计时器与次数、pagehide 补丁重放中、防抖
 * 计时器）。它们是**设置落盘的唯一写路径**，任何一条漏复位就是「设置静默不
 * 落盘」——最坏的缺陷形态：UI 正常、重启回档、没有报错。散在 2000 行的 store
 * 里，新增一条路径时无从知道该清哪几个。
 *
 * 现在：**状态收成一个对象**（{@link PrefsWriterState}），复位 = 换一个新对象；
 * 所有迁移都是具名转换（`hydrate` / `flush` / `applyBackendSnapshot` /
 * `flushBeforeUnload` / `resetForTests`），新增路径不再需要记住清哪些字段。
 *
 * ## 归属边界
 * 本模块只认**数据**：可持久化字段快照（`Record<string, unknown>`）与叶子补丁。
 * 它不认识 `SettingsState`、不写 CSS 变量、不做 sanitize——那是设置域的投影
 * 规则，由 host 注入（见 {@link PrefsWriterHost}）。因此本模块可以单测：喂一个
 * 假 host 就能观察写入序列、权威等待与失败重试。
 *
 * ## 写入协议（三条不变量）
 * 1. **只发叶子补丁**：`synced` 是「后端已确认的基线」，发出去的永远是
 *    `synced → 当前` 的 diff。首写（`synced === null`）先走 `migrate`（后端只在
 *    无权威时采纳），再用返回的现状当基线补发本窗编辑，不丢也不覆盖别窗。
 * 2. **串行化**：`inflight` 期间新编辑只置 `dirty`，本轮循环尾再发；后端 ack
 *    的整包**只当基线**，不直接回写投影——await 期间用户可能又改了值，回写会
 *    让手柄回跳。
 * 3. **不猜权威**：未水合 / 快照读失败 / 「权威是否为空」未知时，绝不走
 *    「migrate + 整包 diff」——那会把本窗陈旧的启动缓存写回权威。保持 `dirty`，
 *    等水合重试成功。
 */

/** 上次 pagehide 落下的未同步叶子补丁（下次水合时重放一次）。 */
interface PendingPrefsPatch {
  baseRevision: number;
  patch: PrefsPatch;
}

/**
 * 状态机的全部可变状态。
 *
 * **一次构造、整体替换**：`resetForTests` 换一个新对象，不存在「漏清某个字段」
 * 的可能；字段语义见各自注释。
 */
interface PrefsWriterState {
  /** 最近一次与后端对齐的快照（补丁 diff 的起点）。首写前为 null——此时 DB
   *  可能从未有权威，必须整包迁移；若从空对象只 diff 一个叶子，首笔写入会让
   *  其余字段在新窗口里回退默认值。 */
  synced: Record<string, unknown> | null;
  /** 已见的最大 revision（`state:prefs` 乱序/回声的闸门）。 */
  revision: number;
  /** 后端快照到达前，事件只暂存不投影（写不受影响，首写会走 migrate）。 */
  hydrated: boolean;
  /** 一笔写入在飞：新编辑只置 dirty，由本轮循环尾补发。 */
  inflight: boolean;
  /** 有未发出的编辑。 */
  dirty: boolean;
  /** 本窗的迁移被拒（非设置窗且非 primary widget）：等 primary 迁移完成后的
   *  第一个 `state:prefs` 快照作为权威；在此之前不写库，避免把只有一个叶子的
   *  补丁写进空库、让 primary 的整包迁移被「非空」判定挡住。 */
  awaitingAuthority: boolean;
  /** 进入等待权威时的本窗状态：权威到达后据此把等待期编辑补发（P3-7）。 */
  awaitingBaseline: Record<string, unknown> | null;
  /** 水合/写在飞期间到达的远端事件：收工后落一次（避免短暂盖回刚改的值）。 */
  deferred: PrefsSnapshot | null;
  /** 端口订阅句柄（全窗一份）。 */
  unsubscribe: (() => void) | null;
  /** 成功读到「权威确实为空」后，首写才允许 migrate；读失败/未水合时禁止。 */
  authorityKnownEmpty: boolean;
  /** 快照读取失败：保留启动缓存，但禁止任何整包 diff 回写（N3）。 */
  authorityUnavailable: boolean;
  /** 快照读取失败的退避重试。 */
  retryTimer: number | null;
  retries: number;
  /** 正在重放 pagehide 补丁：下一次成功写入后清掉 localStorage 里那份（P1-7）。 */
  replayingPending: boolean;
  /** 350ms 尾随防抖计时器（滑条拖动逐格触发，合并成一笔叶子补丁）。 */
  flushTimer: number | null;
}

/**
 * 设置域注入给状态机的五个钩子。
 *
 * 前两个是核心（读当前快照 / 采纳权威），后三个是投影差异的薄适配：
 * 「无权威时把本地补丁叠回 store」不重放外观、不写首帧缓存；「是否有旧版整包
 * 缓存」决定空库要不要迁移；「采纳后副作用」是 Rust 侧告警阈值推送（幂等）。
 */
interface PrefsWriterHost {
  /** 当前可持久化字段快照（设置域用 `pickSettingsFields` 投影）。 */
  currentSnapshot(): Record<string, unknown>;
  /**
   * 把权威设置投影到 store：字段级 sanitize → 叠加 overlays → 写 store →
   * 重放外观。**不写首帧缓存**（落盘时机由状态机统一掌握）。
   *
   * @param settings - 后端权威整包（未 sanitize）。
   * @param overlays - 叠在权威之上的本地叶子补丁，按数组顺序依次应用
   *   （顺序有意义：`[{set:["zoom"]}, {delete:["zoom"]}]` 的净结果是删除）。
   * @returns **纯权威基线**快照（不含 overlays），作为后续补丁的 diff 起点。
   */
  adopt(settings: Record<string, unknown>, overlays: PrefsPatch[]): Record<string, unknown>;
  /** 无权威时把 pagehide 暂存的补丁叠回 store（不重放外观、不写首帧缓存）。 */
  applyLocal(patch: PrefsPatch): void;
  /** 启动时是否存在旧版 localStorage 整包设置（决定空库是否迁移）。 */
  hasLegacyCache(): boolean;
  /** 采纳权威后的设置域副作用（Rust 推送，幂等）。 */
  afterAdopt(): void;
}

/** 对外只暴露「动作」，不暴露状态读接口——状态只由本模块解释。 */
interface PrefsWriter {
  /** 启动水合：拉权威快照、投影、必要时迁移；失败按退避重试。 */
  hydrate(): Promise<void>;
  /** dev 端口（localStorage 后端）的基线与 store 启动态同源，首写直接走 apply。 */
  seedBaselineForDev(): void;
  /** 即时落盘（immediate）：Promise 在本笔补丁落库后 resolve。 */
  flushNow(): Promise<void>;
  /** 350ms 尾随防抖（debounced）。 */
  schedule(): void;
  /** pagehide / visibilitychange：写首帧缓存 + 暂存未同步补丁 + 最后冲一次。 */
  flushBeforeUnload(): void;
  /** 测试用：丢弃写状态（store 单例跨用例复用，在飞 promise 不复位会让下一
   *  条用例的 immediate 写被 inflight 挡掉）。 */
  resetForTests(): void;
}

/** 初始状态。`overrides` 只给测试用——生产首帧的四项「未知」必须保持 false。 */
function freshState(overrides: Partial<PrefsWriterState> = {}): PrefsWriterState {
  return {
    synced: null,
    revision: 0,
    hydrated: false,
    inflight: false,
    dirty: false,
    awaitingAuthority: false,
    awaitingBaseline: null,
    deferred: null,
    unsubscribe: null,
    authorityKnownEmpty: false,
    authorityUnavailable: false,
    retryTimer: null,
    retries: 0,
    replayingPending: false,
    flushTimer: null,
    ...overrides
  };
}

function readPendingPrefs(): PendingPrefsPatch | null {
  try {
    const raw = localStorage.getItem(PREFS_PENDING_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const record = parsed as { baseRevision?: unknown; patch?: unknown };
    const patch = record.patch as PrefsPatch | undefined;
    if (!patch || !Array.isArray(patch.set) || !Array.isArray(patch.delete)) return null;
    return {
      baseRevision: typeof record.baseRevision === "number" ? record.baseRevision : 0,
      patch
    };
  } catch {
    return null;
  }
}

/**
 * 构造一个设置写入状态机。
 *
 * @param host - 设置域注入的读/投影钩子（见 {@link PrefsWriterHost}）。
 * @returns 动作面（见 {@link PrefsWriter}）；状态封在闭包里。
 */
export function createPrefsWriter(host: PrefsWriterHost): PrefsWriter {
  let state = freshState();

  /**
   * 启动首帧缓存（只读回退，不是权威）：让新窗口在异步快照到达前用上次
   * 外观渲染，避免默认主题闪一帧。只在 Tauri 运行且未挂起时写。
   */
  function writeBootCache(): void {
    if (!isTauri() || isPersistSuspended()) return;
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(host.currentSnapshot()));
    } catch {
      // best-effort：SQLite 已是权威，缓存丢失只影响首帧。
    }
  }

  function writePendingPrefs(patch: PrefsPatch): void {
    try {
      if (isEmptyPrefsPatch(patch)) localStorage.removeItem(PREFS_PENDING_KEY);
      else localStorage.setItem(PREFS_PENDING_KEY, JSON.stringify({ baseRevision: state.revision, patch }));
    } catch {
      // best-effort：写不进去只退化为原行为（可能丢最后一笔）。
    }
  }

  function clearPendingPrefs(): void {
    try {
      localStorage.removeItem(PREFS_PENDING_KEY);
    } catch {
      // best-effort
    }
  }

  /**
   * 把本窗投影与后端对齐：只发送 `synced → 当前` 的叶子补丁。
   *
   * 写入串行化（inflight 期间新编辑只置 dirty，循环尾再发）；后端 ack 的整包
   * 只用作新基线，不直接覆盖本窗投影——await 期间用户可能又改了值，回写会
   * 造成手柄回跳。其他窗口的写入由 `state:prefs` 事件投影，事件在本地写入
   * 在途时延期到本轮结束，避免把刚改的值短暂盖回去。
   */
  async function flush(): Promise<void> {
    if (state.inflight || state.awaitingAuthority) return;
    // N3：未水合 / 快照失败 / 权威是否为空未知时，绝不走「migrate + 整包
    // diff」——那会把本窗陈旧的启动缓存写回权威。保持 dirty，等水合重试成功。
    if (state.authorityUnavailable || (!state.synced && (!state.hydrated || !state.authorityKnownEmpty))) {
      return;
    }
    // 恢复备份 / 重置的 pause-ack 窗口：丢弃待写（以 reload 对齐收尾），与
    // 旧 debounced writer 的闸门语义一致。
    if (isPersistSuspended()) {
      state.dirty = false;
      return;
    }
    state.inflight = true;
    try {
      while (state.dirty) {
        state.dirty = false;
        const current = host.currentSnapshot();
        if (!state.synced) {
          // 首写：先尝试整包迁移（后端只在无权威时采纳）。若权威已存在（别的
          // 窗口先写过 / 本窗还没水合），migrate 返回现状；把现状设为基线后
          // 下一轮 diff 会把本窗编辑作为补丁补发，不丢。
          const result = await getPrefsPort().migrate(current);
          state.synced = result?.settings ?? current;
          state.authorityKnownEmpty = false;
          state.revision = Math.max(state.revision, result?.revision ?? 0);
          if (state.replayingPending) {
            clearPendingPrefs();
            state.replayingPending = false;
          }
          if (!isEmptyPrefsPatch(diffPrefs(state.synced, host.currentSnapshot()))) state.dirty = true;
          continue;
        }
        // dev 后端是 localStorage 整包存储：始终写完整快照（外部 clear / 新页面
        // 首写都不会留下残包）；Tauri 只发变化叶子。
        const patch: PrefsPatch = isTauri() ? diffPrefs(state.synced, current) : diffPrefs({}, current);
        if (isEmptyPrefsPatch(patch)) continue;
        const result = await getPrefsPort().apply(patch);
        state.synced = result?.settings ?? applyPrefsPatch(state.synced, patch);
        state.revision = Math.max(state.revision, result?.revision ?? 0);
        if (state.replayingPending) {
          clearPendingPrefs();
          state.replayingPending = false;
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String((err as { message?: unknown })?.message ?? err);
      if (message.includes("untrusted window")) {
        // 只有「空库 + 非空 updateEndpoint」会被迁移闸门拒绝（普通字段任何
        // UI 窗都可迁移）：等设置窗 / primary 的整包权威事件（见
        // awaitingAuthority）。这不是持久化失败，不弹 toast。
        state.awaitingAuthority = true;
        state.awaitingBaseline = host.currentSnapshot();
        state.dirty = true;
        return;
      }
      // 写失败不回滚内存投影（与迁移前一致），但必须让用户看见；下一次任意
      // 编辑会重试（synced 未推进，补丁仍覆盖失败的叶子）。
      reportPersistError("settingsPrefs")(err);
    } finally {
      state.inflight = false;
      if (state.dirty) {
        void flush();
      } else if (state.deferred) {
        const snapshot = state.deferred;
        state.deferred = null;
        applyBackendSnapshot(snapshot);
      }
    }
  }

  /** 350ms 尾随防抖：滑动条拖动逐格触发 setter，合并成一笔叶子补丁。 */
  function scheduleFlush(): void {
    if (state.flushTimer !== null) window.clearTimeout(state.flushTimer);
    state.flushTimer = window.setTimeout(() => {
      state.flushTimer = null;
      void flush();
    }, 350);
  }

  /** 应用后端投影：持久化字段整体采用权威快照，瞬态字段保持不变。 */
  function applyBackendSnapshot(snapshot: PrefsSnapshot): void {
    let awaitingPatch: PrefsPatch | null = null;
    if (state.awaitingAuthority) {
      if (!snapshot.settings) return;
      // P3-7：等待权威期间的编辑不丢弃——按进入等待时的基线算叶子补丁，
      // 权威快照落地后补发（基线仍取纯权威，diff 才不会恒空）。
      if (state.awaitingBaseline) {
        awaitingPatch = diffPrefs(state.awaitingBaseline, host.currentSnapshot());
      }
      state.awaitingAuthority = false;
      state.awaitingBaseline = null;
      state.dirty = false;
      if (state.flushTimer !== null) {
        window.clearTimeout(state.flushTimer);
        state.flushTimer = null;
      }
    }
    if (snapshot.revision <= state.revision) return;
    if (!state.hydrated || state.inflight || state.dirty || state.flushTimer !== null) {
      state.deferred = snapshot;
      return;
    }
    state.revision = Math.max(state.revision, snapshot.revision);
    if (!snapshot.settings) {
      // 权威被清空（工厂重置）：各窗口随后 reload，这里只对齐基线，防旧态写回。
      state.synced = null;
      state.authorityKnownEmpty = true;
      state.authorityUnavailable = false;
      return;
    }
    state.authorityKnownEmpty = false;
    const overlays = awaitingPatch && !isEmptyPrefsPatch(awaitingPatch) ? [awaitingPatch] : [];
    // 基线取纯权威快照：等待期补丁必须作为后续 write 发出，不能提前并进基线。
    state.synced = host.adopt(snapshot.settings, overlays);
    writeBootCache();
    if (overlays.length > 0) state.dirty = true;
    if (state.dirty) void flush();
  }

  function ensureSubscription(): void {
    if (state.unsubscribe) return;
    state.unsubscribe = getPrefsPort().subscribe((snapshot) => applyBackendSnapshot(snapshot));
  }

  /** 水合/写入空闲后落地延期事件（见 applyBackendSnapshot 的延期分支）。 */
  function drainDeferred(): void {
    if (!state.deferred || state.dirty || state.inflight || state.flushTimer !== null) return;
    const snapshot = state.deferred;
    state.deferred = null;
    applyBackendSnapshot(snapshot);
  }

  /**
   * 启动水合：拉取 SQLite 权威快照并投影到 store（各窗口入口共用）。
   *
   * 三态：
   *  (a) 有权威快照 → 整包采纳（host.adopt 里 `sanitizeSettings` 重建持久化
   *      字段），瞬态字段保持；等待期间发生的本地编辑按叶子补丁重放到权威
   *      之上再补发，避免「启动几十 ms 内改的设置被水合回档」。
   *  (b) 无权威快照 + 有旧版 localStorage 缓存 / 等待期间编辑 → 一次性整包
   *      迁移（后端只在无权威时采纳，多窗口并发迁移安全）。
   *  (c) 无权威 + 无缓存 → 保持默认值，不写库。
   */
  async function hydrate(): Promise<void> {
    ensureSubscription();
    // 等待期编辑的基线必须在任何 await 之前取：`whenReady` 会让出微任务，
    // 期间用户/测试的 setter 会改状态；晚取会把本地编辑并进基线，diff 恒空。
    const before = host.currentSnapshot();
    // P1-7：先等监听就绪再拉快照；监听失败也不能阻塞首帧（后续事件可能
    // 漏掉，但快照仍可用，下一次写入/事件会收敛）。
    await getPrefsPort()
      .whenReady()
      .catch((err: unknown) => console.warn("[settings] prefs listen not ready", err));
    let snapshot: PrefsSnapshot;
    try {
      snapshot = await getPrefsPort().snapshot();
    } catch (err) {
      // 失败保留启动缓存（旧版行为：LS 可用即先渲染），不阻塞首帧。
      console.warn("[settings] prefs snapshot failed; keeping boot cache", err);
      state.hydrated = true;
      state.authorityUnavailable = true;
      // N3：禁止后续 setter 用整包 diff 回写启动缓存；有限退避重试快照。
      state.retries += 1;
      if (typeof window !== "undefined") {
        if (state.retryTimer !== null) window.clearTimeout(state.retryTimer);
        // 前三次快速退避，之后每 30s 继续试：读失败不能让设置写入永久停摆。
        const delay = state.retries <= 3 ? Math.min(2000 * state.retries, 10000) : 30000;
        state.retryTimer = window.setTimeout(() => {
          state.retryTimer = null;
          void hydrate();
        }, delay);
      }
      return;
    }
    state.authorityUnavailable = false;
    state.retries = 0;
    if (state.retryTimer !== null) {
      window.clearTimeout(state.retryTimer);
      state.retryTimer = null;
    }
    // 快照到达前已经有写入落地（早于水合的 setter 走了 migrate/apply，且
    // revision 已推进）：当前投影比这份快照新，直接采纳会回档。
    if (state.synced && state.revision >= snapshot.revision) {
      state.hydrated = true;
      state.authorityKnownEmpty = false;
      if (state.dirty) void flush();
      else drainDeferred();
      return;
    }
    // 等待快照期间的本地编辑：不丢，按补丁重放到权威快照之上并补发。
    const localPatch = state.dirty ? diffPrefs(before, host.currentSnapshot()) : { set: [], delete: [] };
    const pending = readPendingPrefs();
    const hasPending = pending !== null && !isEmptyPrefsPatch(pending.patch);
    const hasLocalEdits = !isEmptyPrefsPatch(localPatch) || hasPending;
    if (snapshot.settings) {
      // P1-7：pagehide 落下的未同步补丁先重放到权威之上，再叠加本窗等待期
      // 编辑；两者都会作为后续补丁补发（基线仍取纯权威快照）。补丁按序应用，
      // 不能合并成一份——`set` 与 `delete` 的净结果依赖应用顺序。
      const overlays: PrefsPatch[] = [];
      if (hasPending) {
        overlays.push(pending.patch);
        state.replayingPending = true;
      }
      if (!isEmptyPrefsPatch(localPatch)) overlays.push(localPatch);
      state.synced = host.adopt(snapshot.settings, overlays);
      state.authorityKnownEmpty = false;
      state.revision = Math.max(state.revision, snapshot.revision);
      writeBootCache();
      // W-170：水合出的告警阈值推给 Rust 记录器（每个窗口启动各推一次，幂等）。
      host.afterAdopt();
      state.hydrated = true;
      if (hasLocalEdits || state.dirty) {
        state.dirty = true;
        void flush();
      } else {
        drainDeferred();
      }
      return;
    }
    // (b/c) 无权威：只有确有旧缓存 / 本地编辑时才迁移；全新安装不落库。
    // P1-7：先把 pagehide 留下的补丁叠回本窗状态，再整包迁移。
    if (hasPending) {
      host.applyLocal(pending.patch);
      state.replayingPending = true;
    }
    const shouldMigrate = host.hasLegacyCache() || state.dirty || hasLocalEdits;
    state.authorityKnownEmpty = true;
    if (shouldMigrate) {
      try {
        const result = await getPrefsPort().migrate(host.currentSnapshot());
        state.authorityKnownEmpty = false;
        state.synced = result.settings ?? host.currentSnapshot();
        state.revision = Math.max(state.revision, result.revision);
      } catch (err) {
        // 空库 + 非空 updateEndpoint 的迁移只允许设置窗 / primary widget：
        // 被拒是预期路径（另一个窗口会完成迁移），不弹「保存失败」；真正的
        // 库错误留给后续投影暴露。
        console.warn("[settings] prefs migration skipped:", err);
        state.awaitingAuthority = true;
        state.awaitingBaseline = host.currentSnapshot();
        state.authorityKnownEmpty = false;
        state.hydrated = true;
        return;
      }
    } else {
      state.synced = host.currentSnapshot();
    }
    state.revision = Math.max(state.revision, snapshot.revision);
    state.hydrated = true;
    writeBootCache();
    host.afterAdopt();
    if (state.dirty) void flush();
    else drainDeferred();
  }

  return {
    hydrate,

    seedBaselineForDev(): void {
      /* dev 端口的后端就是 localStorage，store 启动态即基线：首写直接走 apply
         （同步落 LS），不必先 migrate 再补丁。Tauri 保持 null 走 migrate 判空。 */
      if (state.synced === null && !isTauri()) state.synced = host.currentSnapshot();
    },

    flushNow(): Promise<void> {
      state.dirty = true;
      return flush();
    },

    schedule(): void {
      state.dirty = true;
      scheduleFlush();
    },

    flushBeforeUnload(): void {
      // 先写启动缓存（同步、尽力而为），再发最后一次补丁。SQLite 是权威：
      // IPC 失败时下次启动以库为准，不会把缓存当第二权威回放。
      writeBootCache();
      // P1-7：`prefs_apply` 是异步的，WebView 销毁后不保证完成。把「相对
      // 最后确认基线的叶子补丁」同步落 localStorage，下次水合重放一次。
      if (state.synced) {
        const patch = diffPrefs(state.synced, host.currentSnapshot());
        if (!isEmptyPrefsPatch(patch)) writePendingPrefs(patch);
        else if (!state.dirty && !state.inflight) clearPendingPrefs();
      }
      void flush();
    },

    resetForTests(): void {
      if (state.flushTimer !== null) window.clearTimeout(state.flushTimer);
      if (state.retryTimer !== null) window.clearTimeout(state.retryTimer);
      // 订阅是端口级共享资源（ipc 端口内部引用计数），复位写状态不能把它丢掉，
      // 否则下一次 hydrate 会再订阅一次、同一事件被投影两遍。
      state = freshState({
        unsubscribe: state.unsubscribe,
        hydrated: true,
        // 测试没有走真实水合：把「权威为空」视为已知，首写仍走 migrate（旧行为）。
        authorityKnownEmpty: true
      });
    }
  };
}
