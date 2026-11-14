/**
 * 常驻 live-source 的安装生命周期（媒体会话列表 / 正在播放快照共用）。
 *
 * 两个模块各自手写过同一套样板：幂等 installed 标志、动态 import listen、
 * 异步注册完成时的「代际」防叠加、visibilitychange 恢复补拉、隐藏/遮挡期间
 * 跳过轮询、teardown 反注册。这里只收生命周期，事件名 / 载荷解析 / 拉取
 * 策略仍留在各自模块。
 */
import { coveredTickGate } from "./use-covered";

type LiveSourceOptions = {
  event: string;
  onEvent: (payload: unknown) => void;
  /** 首帧 + 兜底复核 + 恢复可见时调用（模块自行决定是否真的发 IPC）。 */
  pull: () => void;
  /** 固定兜底复核间隔（ms）；0 / 省略 = 由调用方自管（如退避补拉）。 */
  fallbackMs?: number;
  /** 额外门控（如「有订阅者才拉」）；与 document.hidden / coveredTickGate 与。 */
  shouldPoll?: () => boolean;
  /** 恢复可见时是否立即补拉（默认 true）。 */
  pullOnVisible?: boolean;
};

type LiveSource = {
  ensure: () => void;
  teardown: () => void;
};

export function createLiveSource(opts: LiveSourceOptions): LiveSource {
  let installed = false;
  /** 安装代数：teardown / 重装后异步 listen 完成时自拆旧代监听。 */
  let gen = 0;
  let unlisten: (() => void) | null = null;
  let timer = 0;
  let onVisibility: (() => void) | null = null;

  const poll = () => {
    if (typeof document !== "undefined" && document.hidden) return;
    if (coveredTickGate()) return;
    if (opts.shouldPoll && !opts.shouldPoll()) return;
    opts.pull();
  };

  const ensure = () => {
    if (installed) return;
    installed = true;
    const myGen = ++gen;
    opts.pull();
    void import("@tauri-apps/api/event")
      .then(({ listen }) => listen<unknown>(opts.event, (e) => opts.onEvent(e.payload)))
      .then((un) => {
        if (myGen !== gen) {
          un();
          return;
        }
        unlisten = un;
      })
      .catch(() => {
        // 事件链路缺失：兜底复核仍在。
      });
    if (opts.fallbackMs && opts.fallbackMs > 0) {
      timer = window.setInterval(poll, opts.fallbackMs);
    }
    if (opts.pullOnVisible !== false) {
      onVisibility = () => {
        if (document.visibilityState === "visible") poll();
      };
      document.addEventListener("visibilitychange", onVisibility);
    }
  };

  const teardown = () => {
    gen += 1;
    if (timer) {
      window.clearInterval(timer);
      timer = 0;
    }
    if (onVisibility) {
      document.removeEventListener("visibilitychange", onVisibility);
      onVisibility = null;
    }
    if (unlisten) {
      unlisten();
      unlisten = null;
    }
    installed = false;
  };

  return { ensure, teardown };
}
