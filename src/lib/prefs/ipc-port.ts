import { invoke } from "../tauri";
import type { PrefsPort, PrefsSnapshot } from "./types";

/** Rust 侧事件名（`prefs::service::STATE_EVENT`）。 */
const PREFS_STATE_EVENT = "state:prefs";

/**
 * Tauri 运行时的设置端口：读快照 / 发叶子补丁 / 订阅 `state:prefs`。
 *
 * 事件监听是全窗共享的一份（`listen` 只能注册一次），端口内做引用计数，
 * 多个订阅方（完整同步与精简同步）共享同一条链。
 */
export function createIpcPrefsPort(): PrefsPort {
  const listeners = new Set<(snapshot: PrefsSnapshot) => void>();
  let unlisten: (() => void) | null = null;
  let starting: Promise<void> | null = null;
  let attempts = 0;

  /** P1-7 / N6：注册失败按退避重试；`whenReady` 让 hydrate 先等监听就绪。 */
  function ensureListening(): Promise<void> {
    if (unlisten) return Promise.resolve();
    if (starting) return starting;
    const attempt = (): Promise<void> =>
      import("@tauri-apps/api/event")
        .then(({ listen }) =>
          listen<PrefsSnapshot>(PREFS_STATE_EVENT, (event) => {
            for (const listener of listeners) listener(event.payload);
          })
        )
        .then((off) => {
          attempts = 0;
          if (listeners.size === 0) off();
          else unlisten = off;
        })
        .catch((err: unknown) => {
          console.error(`[prefs] listen ${PREFS_STATE_EVENT} failed`, err);
          attempts += 1;
          if (listeners.size > 0 && attempts <= 5) {
            const delay = Math.min(500 * 2 ** Math.max(0, attempts - 1), 8000);
            return new Promise<void>((resolve) => window.setTimeout(() => resolve(attempt()), delay));
          }
          throw err;
        });
    starting = attempt().finally(() => {
      starting = null;
    });
    return starting;
  }

  return {
    kind: "ipc",
    snapshot: () => invoke<PrefsSnapshot>("prefs_snapshot"),
    apply: (patch) => invoke<PrefsSnapshot>("prefs_apply", { patch }),
    migrate: (settings) => invoke<PrefsSnapshot>("prefs_migrate", { settings }),
    subscribe(listener) {
      listeners.add(listener);
      void ensureListening().catch(() => {});
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && unlisten) {
          unlisten();
          unlisten = null;
        }
      };
    },
    whenReady: () => ensureListening()
  };
}
