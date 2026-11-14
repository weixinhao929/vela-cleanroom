/**
 * Todoist 写回的前端薄封装（docs/specs/todoist-writeback.md §3）。
 *
 * 这里**不含任何 HTTP 或凭据逻辑**——这是刻意的分层，不是省略：
 *  - token 的明文只在 Rust 的 DPAPI 解密路径里短暂驻留，前端拿不到；
 *  - 写请求会从速记窗、托盘、任务面板、日历源、任务看板、命令行 6 个入口
 *    发起，让前端各自编排 HTTP 等于 6 份必须口径一致的重试/退避/去重逻辑。
 *
 * 前端的全部职责是把一次用户动作翻译成一条 {@link WriteOpReq} 投给 Rust
 * 队列（fire-and-forget，入队即返回）。幂等 uuid、429 退避、映射回填都由
 * `todoist_write.rs` 承担。
 */
import { invoke, isTauri } from "./tauri";
import { reportPersistError } from "./persist-error";
import type { Task } from "../domain/schemas";

/** 写操作类型（Rust `WriteKind` 的 camelCase 线协议）。 */
type WriteKind = "create" | "update" | "close" | "uncomplete" | "delete";

/** 一条待写操作。Rust 侧按 `kind` 翻译为 sync 命令。 */
export type WriteOpReq = {
  kind: WriteKind;
  /** 本地任务 id：Create 成功后的映射回填键。 */
  localId: string;
  /** 远端 id（非 create 时可省，由 Rust 按 localId 反查映射表）。 */
  externalId?: string;
  payload?: { title?: string; dueAt?: string; priority?: number; labels?: string[] };
};

/** 入队一条写操作。**不阻塞用户的实际待办操作**——写回是旁路，投递失败不应
 *  把主流程（本地增删改）带崩，那属于各自的 persist-first 纪律负责。
 *
 *  但「静默吞掉」对 create/update 而言是错的（第十一轮审查 Q-5）：用户以为已
 *  同步到 Todoist，实际远端毫无变化，且无任何重试。故统一接上报——节流后的
 *  toast 不会形成风暴（persist-error 内部按 context 5s 去重）。
 *
 *  `delete` 单独用更明确的 context：它不可撤销，静默失败的代价最高
 *  （本地已删、远端仍在，用户以为清掉了）。 */
export function queueWrite(op: WriteOpReq): void {
  if (!isTauri()) return;
  const context = op.kind === "delete" ? "todoistDeletePush" : "todoistPush";
  void invoke("todoist_queue_write", { req: { op } }).catch(reportPersistError(context));
}

/** 镜像行的 id 前缀（与 Rust mirrorId 同口径）：这类行自带远端 id。 */
export const MIRROR_ID_PREFIX = "todoist:";

/** 该行是否是镜像来的（`todoist:<外部id>` 稳定键）。 */
export function isMirrorRow(task: Pick<Task, "id">): boolean {
  return task.id.startsWith(MIRROR_ID_PREFIX);
}

/** 标签前缀过滤：设置项为空串 = 全推；非空则只有带此前缀标签的行才推。
 *  避免把全部本地待办倒进 Todoist（如只推「工作」标签的行）。 */
export function passesLabelFilter(task: Pick<Task, "tags">, prefix: string): boolean {
  if (!prefix) return true;
  return (task.tags ?? []).some((t) => t.includes(prefix));
}

/** 本地优先 → Todoist 的 priority（0–3）。Rust 侧还会做一次同口径兜底。 */
export function toTaskPayload(task: Pick<Task, "title" | "dueAt" | "priority" | "tags">) {
  return {
    title: task.title,
    dueAt: task.dueAt ?? "",
    priority: task.priority ?? 0,
    labels: task.tags ?? []
  };
}
