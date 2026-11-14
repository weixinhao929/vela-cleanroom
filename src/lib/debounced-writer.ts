import { isPersistSuspended } from "./persist-gate";

/**
 * 尾随防抖写入器：把「定时器 + 持久化闸门 + 冲刷」收成一个可测模块。
 *
 * 此前 app（400ms）、settings（350ms）、mirror（500ms）各自手写
 * clearTimeout/setTimeout 并各自记得查 `isPersistSuspended()`；pagehide 的
 * 直接冲刷路径更是漏掉了闸门。这里把三条语义放在一处：
 *  - schedule() 合并窗口内的多次请求，只落最后一次；
 *  - flush() 立即执行待写，供 pagehide / 显式备份使用；
 *  - 闸门挂起期间丢弃待写（恢复以 reload 收尾，旧态不得写回），不排队。
 */
interface DebouncedWriter {
  /** 请求一次落盘；窗口内重复调用只执行最后一次。 */
  schedule(): void;
  /** 取消防抖并立即执行一次待写；无待写时是 no-op。 */
  flush(): Promise<void>;
  /** 取消待写与定时器，不执行。 */
  cancel(): void;
  /** 是否有尚未落盘的请求。 */
  hasPending(): boolean;
}

interface DebouncedWriterOptions {
  delayMs: number;
  run: () => void | Promise<void>;
  /** 默认使用全局持久化闸门；测试或特殊数据源可注入自己的判定。 */
  gate?: () => boolean;
  onError?: (err: unknown) => void;
}

export function createDebouncedWriter(options: DebouncedWriterOptions): DebouncedWriter {
  const gate = options.gate ?? isPersistSuspended;
  let timer: number | null = null;
  let pending = false;

  const clearTimer = (): void => {
    if (timer !== null) {
      window.clearTimeout(timer);
      timer = null;
    }
  };

  const flush = (): Promise<void> => {
    clearTimer();
    if (!pending) return Promise.resolve();
    pending = false;
    if (gate()) return Promise.resolve();
    try {
      const result = options.run();
      if (result && typeof (result as Promise<void>).then === "function") {
        return (result as Promise<void>).catch((err) => {
          options.onError?.(err);
        });
      }
      return Promise.resolve();
    } catch (err) {
      options.onError?.(err);
      return Promise.resolve();
    }
  };

  const schedule = (): void => {
    pending = true;
    clearTimer();
    timer = window.setTimeout(() => {
      timer = null;
      void flush();
    }, options.delayMs);
  };

  const cancel = (): void => {
    clearTimer();
    pending = false;
  };

  return { schedule, flush, cancel, hasPending: () => pending };
}
