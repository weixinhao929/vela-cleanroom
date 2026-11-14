/**
 * 破坏性窗口操作（恢复完整备份 / 重置全部数据）的闸门状态机——**单点**实现。
 *
 * 两条路径的协议完全同构：
 *  1. `pauseOtherWindowsPersistence()`：本窗置位闸门 + 广播 `sync:persist-pause`
 *     等 ack（web-preview 不计入等待，见 lib/persist-gate）；
 *  2. 破坏性操作本身（整库替换 / 清库）**由调用方执行**——它对两个调用方的
 *     语义差异太大（镜像写回、迁移标记、localStorage 清理），塞进来只会变成
 *     一堆回调；
 *  3. 成功：广播 `app:reload-all`，本窗闸门**保持到 reload**（在飞的防抖保存
 *     与 pagehide 冲刷都丢弃，否则旧内存态会反噬刚落盘的库）；
 *  4. 失败（操作已落地）：再广播一次 → 仍失败则补发 `sync:persist-resume`
 *     （载荷带发起方 label，只放其他窗口的停摆）→ 可选用户提示 + 等待 →
 *     可选解除本窗闸门。
 *
 * 此前这段状态机在 `restore-backup.ts` 与 `GeneralPage.resetVela` 各写一份，
 * 兜底话术、1.2s 广播超时与「1.5s 提示等待」三处口径全靠人工同步。现在差异
 * 只剩参数（操作名 / 失败文案 / 是否等提示 / 是否解除本窗闸门 / 广播重试），
 * 两条调用线的兜底逻辑不再可能漂移。
 */
import { currentWindowLabel } from "./tauri";
import { pauseOtherWindowsPersistence } from "./persist-gate";
import { RELOAD_ALL_EVENT } from "./reload-all";
import { SYNC_EVENTS } from "./sync/events";
import { showToast } from "../components/ToastHost";

/** 单次广播的超时（emit 丢包既不 throw 也不重试，只能靠超时判失败）。 */
const RELOAD_BROADCAST_TIMEOUT_MS = 1200;

/** 广播策略：次数 + 单次超时（`timeoutMs: null` = 不设超时，等 emit 自己落定）。 */
type BroadcastPolicy = {
  /** 尝试次数，缺省 1。 */
  attempts?: number;
  /** 单次超时毫秒，缺省 {@link RELOAD_BROADCAST_TIMEOUT_MS}；null = 不设超时。 */
  timeoutMs?: number | null;
};

/** Promise 竞速超时（到点 clearTimeout，不残留定时器）。 */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error(`timeout after ${ms}ms`)), ms);
    p.then(
      (v) => {
        window.clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        window.clearTimeout(timer);
        reject(e);
      }
    );
  });
}

/**
 * 广播 `app:reload-all`（其他窗口整体重载，顺带解除各自持久化闸门）。
 *
 * @returns 是否已送达；false 由调用方决定走 abandon 兜底。
 */
async function broadcastReloadAll(policy: BroadcastPolicy = {}): Promise<boolean> {
  const attempts = policy.attempts ?? 1;
  const timeoutMs = policy.timeoutMs === undefined ? RELOAD_BROADCAST_TIMEOUT_MS : policy.timeoutMs;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const { emit } = await import("@tauri-apps/api/event");
      const sent = emit(RELOAD_ALL_EVENT);
      await (timeoutMs === null ? sent : withTimeout(sent, timeoutMs));
      return true;
    } catch (err) {
      console.warn(`[destructive] ${RELOAD_ALL_EVENT} broadcast failed (attempt ${attempt}/${attempts})`, err);
    }
  }
  return false;
}

/**
 * 补发 `sync:persist-resume`：只解除**其他**窗口的持久化停摆（本窗闸门由
 * {@link DestructiveWindowOp.abandon} 的 `releaseOnFailure` 单独决定）。
 * 载荷是发起方 window label（F-18 口径：并发恢复/重置按来源解除，互不干扰）。
 */
async function broadcastPersistResume(): Promise<void> {
  try {
    const { emit } = await import("@tauri-apps/api/event");
    await emit(SYNC_EVENTS.persistResume, currentWindowLabel() ?? "settings");
  } catch (err) {
    // best-effort：连 resume 也发不出去时，其他窗口只能等各自下一次 reload。
    console.warn(`[destructive] ${SYNC_EVENTS.persistResume} broadcast failed`, err);
  }
}

/** 广播失败后的兜底收尾选项（各调用方只传自己的差异）。 */
type AbandonOptions = {
  /** 再尝试一次广播（恢复流程：成功路径的单发失败后补一次）。成功则不补发 resume。 */
  rebroadcast?: BroadcastPolicy;
  /** 广播彻底失败时的用户提示（缺省不提示——调用方自行 flash / throw）。 */
  failureMessage?: string;
  /** 提示后、release 前的等待毫秒（0/缺省 = 不等待）。 */
  noticeMs?: number;
  /** 广播失败时是否解除**本窗**闸门（缺省 false：恢复流程的旧内存态会反噬已恢复的库）。 */
  releaseOnFailure?: boolean;
};

/** 一次破坏性窗口操作的闸门句柄。 */
export type DestructiveWindowOp = {
  /** 破坏性操作**尚未落地**时解除本窗闸门（库未被触碰，安全可重试）。 */
  releaseSelf(): void;
  /**
   * 破坏性操作已落地：广播 reload-all。
   *
   * @returns 是否送达。调用方决定未送达时走 {@link DestructiveWindowOp.abandon}。
   */
  commit(policy?: BroadcastPolicy): Promise<boolean>;
  /**
   * 破坏性操作已落地但收尾失败：可选再广播一次 → 仍失败则补发 resume →
   * 可选提示 + 等待 → 可选解除本窗闸门。永不抛错（调用方随后自己 reload /
   * 抛业务错误）。
   */
  abandon(opts?: AbandonOptions): Promise<void>;
};

/**
 * 进入破坏性窗口操作的闸门状态（第 1 步）。
 *
 * @param opts.name - 操作名（日志前缀：restore / reset）。
 * @param opts.tolerateHandshakeError - 握手自身失败时是否继续（缺省 false =
 *   上抛给调用方；此时本窗闸门已由 persist-gate 自行复位，库未被触碰）。
 */
export async function beginDestructiveWindowOp(opts: {
  name: string;
  tolerateHandshakeError?: boolean;
}): Promise<DestructiveWindowOp> {
  let release: (() => void) | null = null;
  try {
    release = await pauseOtherWindowsPersistence();
  } catch (err) {
    if (!opts.tolerateHandshakeError) throw err;
    /* 握手是「先广播 pause 再等 ack」——失败前 pause 可能已送达对端，因此
       后面广播失败时仍要补发 resume（release 为 null 不代表无需兜底）。 */
    console.warn(`[${opts.name}] persist-pause handshake failed; continue (worst case: old behaviour)`, err);
  }
  return {
    releaseSelf() {
      release?.();
      release = null;
    },
    commit(policy) {
      return broadcastReloadAll(policy);
    },
    async abandon(o = {}) {
      if (o.rebroadcast) {
        const delivered = await broadcastReloadAll(o.rebroadcast);
        // 兜底广播成功：其他窗口 reload 时自行解除闸门，无需 resume。
        if (delivered) return;
      }
      await broadcastPersistResume();
      if (o.failureMessage) showToast(o.failureMessage);
      if (o.noticeMs && o.noticeMs > 0) await new Promise((r) => window.setTimeout(r, o.noticeMs));
      if (o.releaseOnFailure) {
        release?.();
        release = null;
      }
    }
  };
}
