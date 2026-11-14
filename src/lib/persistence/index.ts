import { isTauri } from "../tauri";
import type { PersistenceAdapter } from "../../ports/persistence";
import { bindSnapshotWriterHost, localStorageAdapter, saveLogSnapshot } from "./local-storage";
import { sqliteAdapter } from "./sqlite";

/**
 * 按运行时选择持久化适配器（策略模式入口）。
 * Tauri 桌面环境 → SQLite 适配器；浏览器开发模式 → localStorage 适配器。
 *
 * 写能力分两层，两层都不是「有没有 writer」的开关：
 *  - **行级写**：端口的必选 `writer`。SQLite 侧是 `sqliteRepo` 的行级命令；
 *    localStorage 侧是快照型 writer（读改写内存行 + 排一次既有防抖整包落盘，
 *    内存访问点由 store 经 {@link bindSnapshotWriterHost} 注入）。
 *  - **整快照 save / clear**：`LocalStorageExtras`，只有浏览器降级模式具备
 *    （整包落盘是该后端唯一的持久化动作）。调用方要显式以
 *    `persistence.kind === "localStorage"` 收窄成快照语义。
 *  - **整包落盘出口**：{@link createSnapshotPersister} 把「主状态 + 日志 +
 *    备份」三处写入收成一个带注入面的函数，store 只保留这一个出口。
 *
 * @returns 当前环境下应使用的 {@link PersistenceAdapter} 实例。
 *
 * @example
 * ```ts
 * const repo = resolvePersistenceAdapter();
 * const loaded = await repo.load();
 * await repo.writer.addTask("写周报");           // 行级写：两种后端同一条路径
 * if (repo.kind === "localStorage") {
 *   await localStorageAdapter.save(state);        // 整包落盘：仅浏览器降级模式
 * }
 * ```
 */
export function resolvePersistenceAdapter(): PersistenceAdapter {
  return isTauri() ? sqliteAdapter : localStorageAdapter;
}

/* R2-7：**不再**从这里再导出 `sqliteRepo`。它是 SQLite 专属能力面（整表替换 /
   备份 / 设置 KV / 聚合读，19 个方法），不属于持久化端口。再导出会让「绕过端口」
   变成一行 import 的顺手选择；需要时显式从 `./sqlite` 取，让绕路在 review 里可见。 */
export { bindSnapshotWriterHost, localStorageAdapter, saveLogSnapshot, sqliteAdapter };
export { createSnapshotPersister } from "./snapshot";
export type { SnapshotSurfaces, SnapshotPersister } from "./snapshot";
export type { SnapshotRows, SnapshotRowsDelta, SnapshotWriterHost } from "./local-storage";
export type {
  PersistenceAdapter,
  PersistenceWriter,
  LocalStorageExtras,
  RestoredAppState
} from "../../ports/persistence";
