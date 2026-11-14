/**
 * 跨窗**接收**信封（R4-01）：`listen` → 「回声 / 版本守卫 → 采纳区段 → apply →
 * 采纳后副作用」这一整套接收侧协议的唯一实现。
 *
 * 与 `lib/sync/events.ts` 的分工（发射侧接缝，勿混）：
 *  - `emitWithRetry` 管「一包怎么**送出去**」：失败重试 + 终败标脏；
 *  - 本文件管「对端一包怎么**收进来**」：回声过滤、按发送方拒旧、begin/end
 *    ChannelApply、异常兜底、采纳后基线推进。
 *
 * 此前这 7 段接收回调（widgets / z-order / view / dock / shelf / appdock /
 * habits）在 cross-window.ts 里逐段手抄，每段都重写一遍同样的四件事：
 *   1) `if (!e.payload) return`；
 *   2) 回声跳过（`instanceId === INSTANCE_ID`）；
 *   3) `sender = instanceId ?? "legacy"` + 按 sender 记 rev，`rev !== 0 &&
 *      rev <= last` 拒旧（`rev = 0` 是旧版本载荷，放行以兼容混跑）；
 *   4) `beginChannelApply` / try / catch console.error / finally `endChannelApply`。
 * 手抄的代价不是行数，而是**漏抄**：z-order 曾经漏掉版本守卫（迟到的旧包把
 * 刚置顶的卡片整表压回去）；去重基线推进也曾经漏在某几条通道上（「用户改回
 * 恰好相同的内容」被发射侧去重判成重复而漏播）。收成信封后，新增通道只写
 * 「什么算合法载荷」与「怎么应用」，守卫与兜底不会再各抄一遍。
 *
 * 本模块刻意**不**静态 import `@tauri-apps/api/event`：入口（cross-window）自己
 * 动态 import 后把 `listen` 注入进来——测试靠 mock 该模块拦截，静态 import 会
 * 让 mock 时序与生产路径分叉（同款说明见 `sync/tauri-record-channel.ts` 顶部）。
 */

import { beginChannelApply, endChannelApply, type SyncChannel } from "../sync-gate";

/**
 * 本模块需要的 `listen` 最小形状。`@tauri-apps/api/event` 的 listen 可直接传入：
 * 它的回调参数是 `{ event, id, payload }`，比这里的 `{ payload: T }` 更宽，函数
 * 参数逆变方向天然成立，无需断言。
 */
export type EnvelopeListen = <T>(event: string, cb: (e: { payload: T }) => void) => Promise<() => void>;

/** 带发送方标识与单调版本号的载荷（7 条通道里 6 条同型；view 无 rev 字段）。 */
type RevEnvelopePayload = { instanceId?: string; rev?: number };

/**
 * 建一个「按发送方记忆 lastRev」的版本身份校验器（供 `accept` 使用）。
 *
 * 语义与各通道手抄版逐字一致：
 *  - **回声返回 false**（`instanceId` 与本窗相同即自己发的包）；
 *  - 缺 `instanceId` 的老载荷归入 `"legacy"` 这一档（同版本混跑时彼此仍按 rev 排序）；
 *  - 每个 sender 各记各的 last，跨发送方互不影响（两窗口交替编辑不会互相压制）；
 *  - `rev = 0`（旧版本载荷）**放行**且不抬基线，退回「后到者胜」的兼容行为；
 *  - `rev <= last` 拒收：迟到的旧包与 emitWithRetry 的重复投递（同一 rev）一并挡掉。
 *
 * @param instanceId - 本窗实例标识（`channel.ts::INSTANCE_ID`）。
 * @returns 校验函数：返回 true 表示「可采纳」，且已把该 sender 的 last 抬到本包 rev。
 */
export function createRevSeen(instanceId: string): (payload: RevEnvelopePayload) => boolean {
  const lastRevBySender = new Map<string, number>();
  return (payload) => {
    if (payload.instanceId === instanceId) return false;
    const sender = payload.instanceId ?? "legacy";
    const rev = typeof payload.rev === "number" ? payload.rev : 0;
    const last = lastRevBySender.get(sender) ?? 0;
    // rev=0（旧版本载荷）不拒：退回 last-writer-wins 兼容行为。
    if (rev !== 0 && rev <= last) return false;
    lastRevBySender.set(sender, rev);
    return true;
  };
}

/** `subscribeApply` 的通道配置。 */
type SubscribeApplyOptions<P> = {
  /** `SYNC_EVENTS` 里的事件名（listen 与默认错误文案共用）。 */
  event: string;
  /** `beginChannelApply` / `endChannelApply` 的通道名（只压该通道的回播）。 */
  channel: SyncChannel;
  /** 合法性闸：返回 false 不进入 apply（回声 / 版本 / 屏与视图维度都在这里判）。 */
  accept?: (payload: P) => boolean;
  /** 真正采纳一包（抛错由 onError 兜底，且仍会配对 end）。 */
  apply: (payload: P) => void;
  /**
   * 采纳后副作用（**一定**在 apply 之后调用，即便 apply 抛错）。
   * 放对账 / 幽灵视图补切这类「失败也得跑」的动作；会改变「采纳是否成功」的
   * 语义（去重基线推进）请写在 apply 里。
   */
  onApplied?: () => void;
  /** 异常上报；默认 `console.error("sync:<event> apply failed", err)`。 */
  onError?: (err: unknown) => void;
};

/**
 * 装一条接收信道：`listen` 注入 + 守卫 + 采纳区段 + 兜底一次配齐。
 *
 * 内部顺序（与手抄版逐字等价，测试逐条钉住）：
 *   载荷为空 → 丢弃；accept（回声 / 版本 / 维度）→ begin → apply →
 *   catch onError → finally end → onApplied。
 *
 * @param listen - `@tauri-apps/api/event` 的 listen（入口动态 import 后注入）。
 * @param options - 事件名 / 通道名 / 闸 / 应用 / 采纳后副作用 / 错误上报。
 * @returns 与 listen 一致的退订函数（失败时 promise reject，由调用方拆已注册者）。
 */
export async function subscribeApply<P>(
  listen: EnvelopeListen,
  options: SubscribeApplyOptions<P>
): Promise<() => void> {
  const { event, channel, accept, apply, onApplied } = options;
  const onError = options.onError ?? defaultOnError(event);
  return listen<P>(event, (e) => {
    const payload = e.payload;
    /* 空载荷各段原本都有一行 `if (!e.payload) return`：收到畸形包直接丢弃。
       这里判 null/undefined 而非 falsy——七条通道的载荷都是发送端构造的对象，
       两种写法对对象载荷等价，显式判空不会把将来可能的标量载荷误吞。 */
    if (payload === null || payload === undefined) return;
    if (accept && !accept(payload)) return;
    beginChannelApply(channel);
    try {
      apply(payload);
    } catch (err) {
      // 载荷畸形 / 合并失败时保住监听器与其后的对账、补切与基线推进。
      onError(err);
    } finally {
      endChannelApply(channel);
    }
    onApplied?.();
  });
}

/**
 * 默认错误上报。事件名（`sync:calendar-append` 等）本身已带 `sync:` 前缀，
 * 不再叠一层；文案与各接收端历史实现完全一致（历史名如 `sync:app apply failed`
 * 属于兼容文案，M6 起该通道已删除）。
 */
function defaultOnError(event: string): (err: unknown) => void {
  const label = event.startsWith("sync:") ? event : `sync:${event}`;
  return (err) => console.error(`${label} apply failed`, err);
}
