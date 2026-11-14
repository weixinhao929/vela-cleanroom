/** Prefs 状态的快照与命令契约（线协议类型由 ts-rs 从 Rust 导出）。 */
import type { PrefsPatch } from "../../types/bindings/PrefsPatch";
import type { PrefsSnapshot } from "../../types/bindings/PrefsSnapshot";

export type { PrefsPatch, PrefsSnapshot };

export interface PrefsPort {
  readonly kind: "ipc" | "memory";
  snapshot(): Promise<PrefsSnapshot>;
  apply(patch: PrefsPatch): Promise<PrefsSnapshot>;
  /** 一次性迁移：仅当权威为空时采纳整包快照。 */
  migrate(settings: Record<string, unknown>): Promise<PrefsSnapshot>;
  subscribe(listener: (snapshot: PrefsSnapshot) => void): () => void;
  /** P1-7：监听注册就绪（失败时按退避重试；仍失败则 reject）。 */
  whenReady(): Promise<void>;
}
