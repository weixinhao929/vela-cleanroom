/**
 * Tauri 记录事件通道（N1 方言收敛）：跨窗「记录级」增删事件共用一套收发协议。
 *
 * 与 `sync:*` 的 {@link emitWithRetry}（`lib/sync/events.ts`）分工，**不要互换**：
 *  - `emitWithRetry` 发**整包快照**：载荷是共享状态本身，失败退避重发，
 *    接收端按 rev/ts 或身份字段拒旧；
 *  - 本文件是 Tauri 事件式**记录增量**通道：每类事件 emit 一次、每窗 listen 一次，
 *    靠身份字段抑制本窗回声、按记录 id 去重、可选按 ts 拒旧。
 *
 * 通知历史（`app:notification` / `-read` / `-deleted` / `-cleared` / `-restored`）
 * 属于后者：它的载荷是「一条记录」或「一组 id」，没有快照语义，换成整包通道
 * 会凭空引入防抖与 rev，且 `sync:*` 的接收端会把这些事件当垃圾包。此前这批
 * 事件在 notification-store 里各写一遍 `loadEventApi().then(...)` + 手写回声
 * 过滤，改一处容易漏；现在统一走本工厂，事件名与载荷字段保持不变。
 *
 * 身份字段（回声抑制）由调用方命名：通知方言沿用窗口 label（`origin`），
 * `sync:*` 整包通道用的是 `channel.ts::INSTANCE_ID`——两者传输与载荷语义不同，
 * 不做字段改名。
 */

import { isTauri } from "../tauri";

/** 记录事件载荷基座：任意对象；身份 / id / ts 由各通道的 options 读取。 */
type RecordEnvelope = Record<string, unknown>;

/* 事件 API 的动态 import 缓存：浏览器本就会缓存模块，这里侧重点是消除重复
   import() 的解析抖动——测试环境下源文件里连续的动态 import 可能解析出未
   mock 的真实模块（真 emit 在 jsdom 里静默失败），首载定型后全窗口复用同一
   promise，广播行为在 prod 与 vitest 下一致。 */
let eventApi: Promise<typeof import("@tauri-apps/api/event")> | null = null;

/** 取 `@tauri-apps/api/event`（单次 import，全窗复用）。 */
export function loadEventApi(): Promise<typeof import("@tauri-apps/api/event")> {
  eventApi ??= import("@tauri-apps/api/event");
  return eventApi;
}

type TauriRecordChannelOptions<P extends RecordEnvelope> = {
  /** Tauri 事件名（emit / listen 共用同一名字）。 */
  event: string;
  /**
   * 载荷里的身份字段名。省略 = 不做回声过滤（生产方是 Rust 或载荷只有数据）。
   * 提供时必须同时给 {@link selfId}。
   */
  identityField?: string;
  /** 本窗身份值（通知方言用窗口 label）。 */
  selfId?: () => string;
  /**
   * 记录 id（去重键）。只对「同一 id 重复到达必然是重复投递」的记录型事件使用；
   * 删除 / 清空 / 恢复这类**幂等操作**不要接——同一批 id 二次执行是合法操作，
   * 去重会把第二次真实操作吞掉。
   */
  idOf?: (payload: P) => string | undefined;
  /**
   * 从载荷读发送时刻（毫秒）。提供即启用「旧 ts 不覆盖新」的拒旧守卫：
   * `ts <= 已收到的最新 ts` 的包一律丢弃（迟到的旧包与重复投递同一种处置）。
   */
  timestampOf?: (payload: P) => number | undefined;
  /** 去重表上限（默认 200，与通知内存上限同量级）。 */
  seenLimit?: number;
};

type TauriRecordChannel<P extends RecordEnvelope> = {
  /** 事件名（诊断 / 测试用）。 */
  readonly event: string;
  /**
   * 本窗广播一条（自动盖身份字段；省略 payload = 按既有形态 emit 空载荷）。
   * fire-and-forget，非 Tauri 环境 no-op。
   */
  broadcast(payload?: RecordEnvelope): void;
  /** 装监听（幂等：已装则忽略）。非 Tauri 环境 no-op。 */
  start(apply: (payload: P) => void): void;
  /** 摘除监听（幂等；之后 `start` 可重装，去重表与 ts 基线不复位）。 */
  stop(): void;
  /** 当前是否已装监听。 */
  readonly active: boolean;
};

/**
 * 创建一条 Tauri 记录事件通道。
 *
 * @param options - 事件名 / 身份字段 / 去重键 / 时序守卫。
 * @returns 可广播、可装监听、可摘除的通道句柄。
 *
 * @example
 * ```ts
 * const ch = createTauriRecordChannel<{ origin?: unknown; ids?: unknown }>({
 *   event: "app:notification-deleted",
 *   identityField: "origin",
 *   selfId: () => currentWindowLabel() ?? "unknown-window"
 * });
 * ch.broadcast({ ids: ["a"] });          // → { origin: "widget-0", ids: ["a"] }
 * ch.start((p) => removeLocally(p.ids)); // 对端才进这里
 * ```
 */
export function createTauriRecordChannel<P extends RecordEnvelope>(
  options: TauriRecordChannelOptions<P>
): TauriRecordChannel<P> {
  const { event, identityField, selfId, idOf, timestampOf } = options;
  const seenLimit = options.seenLimit ?? 200;
  const seen = new Set<string>();
  let lastTs: number | null = null;
  let unlisten: (() => void) | null = null;
  let apply: ((payload: P) => void) | null = null;
  /** 安装代次：listen 异步解析期间若发生 stop / 重装，旧的一次立即自摘。 */
  let gen = 0;

  /** 去重表写入：Set 保持插入序，超限丢最旧一条。 */
  function remember(id: string): void {
    seen.add(id);
    while (seen.size > seenLimit) {
      const oldest = seen.values().next().value;
      if (oldest === undefined) break;
      seen.delete(oldest);
    }
  }

  /** 接收闸：回声 → 时序 → id 去重，全部通过才交给调用方。 */
  function receive(raw: unknown): void {
    if (!apply) return;
    const payload = (raw && typeof raw === "object" ? raw : {}) as P;
    if (identityField) {
      // 缺身份字段与「自己发的」同一种处置：不回放（旧实现 fromRemote 同款）。
      const origin = payload[identityField];
      if (typeof origin !== "string" || origin === selfId?.()) return;
    }
    if (timestampOf) {
      const ts = timestampOf(payload);
      if (typeof ts === "number" && Number.isFinite(ts)) {
        if (lastTs !== null && ts <= lastTs) return;
        lastTs = ts;
      }
    }
    if (idOf) {
      const id = idOf(payload);
      if (typeof id === "string" && id !== "") {
        if (seen.has(id)) return;
        remember(id);
      }
    }
    apply(payload);
  }

  return {
    event,
    broadcast(payload) {
      if (!isTauri()) return;
      const body =
        payload === undefined
          ? undefined
          : { ...(identityField && selfId ? { [identityField]: selfId() } : {}), ...payload };
      void loadEventApi().then(({ emit }) => (body === undefined ? emit(event) : emit(event, body)).catch(() => {}));
    },
    start(next) {
      // apply 兼作「已装」标记：listen 解析期间重复调用不再装第二份监听。
      if (apply || !isTauri()) return;
      apply = next;
      const myGen = ++gen;
      void loadEventApi()
        .then(({ listen }) =>
          listen<P>(event, (e) => receive(e.payload)).then((un) => {
            // 安装完成前已被 stop / 重装：立即摘除，避免漏掉的监听贯穿窗口生命周期。
            if (apply && myGen === gen) unlisten = un;
            else un();
          })
        )
        .catch(() => {});
    },
    stop() {
      gen++;
      apply = null;
      unlisten?.();
      unlisten = null;
    },
    get active() {
      return unlisten !== null;
    }
  };
}
