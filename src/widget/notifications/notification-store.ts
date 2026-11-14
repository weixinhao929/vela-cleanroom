import { create } from "zustand";
import { subscribeWithSelector } from "zustand/middleware";
import { pushAppToast } from "../../components/ToastHost";
import { t } from "../../i18n-lite";
import { invoke, isTauri, currentWindowLabel } from "../../lib/tauri";
import { commandErrorMessage } from "../../lib/command-error";
import { createTauriRecordChannel } from "../../lib/sync/tauri-record-channel";
import { NOTIFICATION_RECORDED_EVENT } from "../../lib/notifications";
import type { NotificationRecord } from "../../types/bindings/NotificationRecord";

/**
 * 通知历史 store（DOCK）：通知中心小组件与 dock 通知磁贴共用的内存事实来源。
 *
 * 数据流：SQLite（权威，v7 表）→ hydrate 拉最近 200 条 → 内存列表（新→旧）；
 * 新通知经 lib/notifications 留档后以 DOM 事件（本窗口）+ Tauri 事件
 * `app:notification`（其它窗口）推入，按 id 去重（发送窗口两路都会收到）。
 * 删除/清空为乐观更新 + fire-and-forget IPC，并把被删记录放进 undo 槽供
 * 「恢复」；恢复走 restore_notification 原样回插。浏览器开发模式无 IPC，
 * 仅内存工作（页面刷新即空）。
 *
 * 跨窗口一致性（N1）：新增 / 全部已读之外，删除 / 清空 / 恢复同样以
 * `app:notification-deleted` / `-cleared` / `-restored` 广播——多屏 dock
 * 面板与画布常驻卡并存时，一窗的删除不再让另一窗的角标与列表永久陈旧
 * （画布卡挂载后不会二次 hydrate）。载荷带 origin（窗口 label），收到
 * 自己发的事件直接跳过；对端只改本地内存，不回发 IPC（避免回环）。
 * 恢复的跨窗口径是「以 IPC 成功为准」：等 restore_notification 的
 * allSettled 结果再广播，且只广播成功项（见 restoreDeleted）。
 *
 * N1 方言收敛：上述五类事件统一走 `lib/sync/tauri-record-channel.ts`
 * （Tauri 事件式记录通道：广播盖 origin、接收按 origin 抑回声 + 按 id 去重）。
 * 它们是跨窗 Tauri 事件，**不是** `lib/sync/events.ts` 的 `sync:*` 整包快照——
 * 后者经 emitWithRetry 发共享状态本身，载荷语义不同。
 */

/** 内存上限：列表面板只消费最近一两屏，历史全量留在 SQLite。 */
const MEMORY_CAP = 200;
/** undo 槽保留时长：超时后不再提供恢复（UI 侧倒计时同步消隐）。 */
export const UNDO_WINDOW_MS = 6000;

type UndoEntry = {
  /** 被删记录（单条滑删 = 1 条；一键清除 = 整批）。 */
  records: NotificationRecord[];
  /** 生成时间戳，供 UI 判断是否过期。 */
  at: number;
};

type NotificationState = {
  records: NotificationRecord[];
  hydrated: boolean;
  /** F5-03：hydrate 失败原因（null = 没失败）。UI 据此出「失败态 + 重试」，
   *  而不是把「读不到」渲染成「暂无通知」。 */
  hydrateError: string | null;
  undo: UndoEntry | null;
  /** 首次读取（Tauri 走 IPC；成功后才幂等——失败可重试，见 F5-03）。 */
  hydrate(): Promise<void>;
  /** 推入一条新记录（去重、置顶、裁到内存上限）。 */
  applyRecord(record: NotificationRecord): void;
  /** 乐观删除单条并留 undo。 */
  deleteRecord(id: string): void;
  /** 乐观删除一批（整组滑删）并合并为一个 undo 槽。 */
  deleteRecords(ids: string[]): void;
  /** 一键清除并留整批 undo。 */
  clearAll(): void;
  /** 恢复 undo 槽里的记录（IPC 回插），随后清空槽。 */
  restoreDeleted(): void;
  /** 放弃 undo（超时 / 用户忽略）。 */
  dismissUndo(): void;
  /** 全部标已读（通知中心打开即视为已读）。 */
  markAllRead(): void;
};

let hydrating: Promise<void> | null = null;

/** 跨窗口同步事件的载荷基座：origin = 发起窗口 label，对端据此跳过自己的回声。 */
type SyncEnvelope = Record<string, unknown> & { origin?: unknown };

/** 本窗 label（浏览器模式无 label 时用占位符，broadcast/对端两侧一致即可）。 */
function selfLabel(): string {
  return currentWindowLabel() ?? "unknown-window";
}

/* ---- 五类跨窗口事件的方言（N1）------------------------------------------
   `app:notification`（实时新增）由派发窗口的 lib/notifications 广播，其余四类
   由本 store 广播；全部走 `createTauriRecordChannel`——**Tauri 事件**而非
   `channel.ts` 的整包广播通道（载荷是一条记录 / 一组 id，不是快照，且不需要
   防抖与 rev）。工厂统一负责：广播时盖 `origin`、接收时按 `origin` 过滤本窗
   回声（缺 origin 的包同样丢弃，与旧 fromRemote 同口径）、按记录 id 去重。
   事件名与载荷字段保持不变（docs/API.md §12 与 lint:events 对账）。 */
const recordChannel = createTauriRecordChannel<NotificationRecord>({
  event: "app:notification",
  /* 生产方是别的窗口（Rust 只作总线），载荷就是记录本身、没有 origin——
     回声（发送窗口 DOM 与 Tauri 两路都会收到同一条）靠 id 去重挡住。 */
  idOf: (p) => p.id
});

/** 全部已读：载荷为空对象（`emit("app:notification-read")`），无身份可滤；
 *  翻转 read 位是幂等的，到达一次即应用一次。 */
const readChannel = createTauriRecordChannel({ event: "app:notification-read" });

/* 删除 / 清空 / 恢复：不做 id 去重——它们是**幂等操作**，同一批 id 二次执行
   是合法操作（删 → 恢复 → 再删），去重会把第二次真实操作吞掉。 */
const deletedChannel = createTauriRecordChannel<SyncEnvelope & { ids?: unknown }>({
  event: "app:notification-deleted",
  identityField: "origin",
  selfId: selfLabel
});

const clearedChannel = createTauriRecordChannel<SyncEnvelope>({
  event: "app:notification-cleared",
  identityField: "origin",
  selfId: selfLabel
});

const restoredChannel = createTauriRecordChannel<SyncEnvelope & { records?: unknown }>({
  event: "app:notification-restored",
  identityField: "origin",
  selfId: selfLabel
});

function dedupeUnshift(list: NotificationRecord[], record: NotificationRecord): NotificationRecord[] {
  if (list.some((r) => r.id === record.id)) return list;
  const next = [record, ...list];
  return next.length > MEMORY_CAP ? next.slice(0, MEMORY_CAP) : next;
}

export const useNotificationStore = create<NotificationState>()(
  subscribeWithSelector((set, get) => ({
    records: [],
    hydrated: false,
    hydrateError: null,
    undo: null,

    hydrate: () => {
      if (hydrating) return hydrating;
      if (!isTauri()) {
        set({ hydrated: true, hydrateError: null });
        hydrating = Promise.resolve();
        return hydrating;
      }
      set({ hydrateError: null });
      /* F5-03（P2）：此前的失败路径是「模块级 promise 一次性缓存 + catch 里直接
         置 hydrated:true」——`list_notifications` 失败（未受信窗口 / 库被占用 /
         查询错）一次，本窗生命周期内 hydrate() 永远短路，通知中心与未读角标
         整会话为空，且 UI 从骨架切成「暂无通知」，把失败伪装成空。
         现在：失败置 hydrateError（不动 hydrated），并在 finally 里作废缓存，
         下次挂载 / 点「重试」会真正重发一次 IPC。 */
      hydrating = invoke<NotificationRecord[]>("list_notifications", { limit: MEMORY_CAP })
        .then((rows) => {
          // 读库期间可能已有实时推入的记录：合并而非覆盖（实时项优先）。
          const live = get().records;
          const merged = [...live];
          for (const r of rows) if (!merged.some((x) => x.id === r.id)) merged.push(r);
          merged.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
          set({ records: merged.slice(0, MEMORY_CAP), hydrated: true, hydrateError: null });
        })
        .catch((err) => {
          console.warn("[notifications] hydrate failed:", err);
          set({ hydrated: false, hydrateError: commandErrorMessage(err) });
        })
        .finally(() => {
          /* 成功保持一次性缓存（画布卡 / dock 面板反复挂载不重复拉库）；
             只有失败才作废，让下一次调用成为真正的重试。 */
          if (!get().hydrated) hydrating = null;
        });
      return hydrating;
    },

    applyRecord: (record) => {
      set({ records: dedupeUnshift(get().records, record) });
    },

    deleteRecord: (id) => {
      get().deleteRecords([id]);
    },

    deleteRecords: (ids) => {
      const { records } = get();
      const wanted = new Set(ids);
      const targets = records.filter((r) => wanted.has(r.id));
      if (targets.length === 0) return;
      set({ records: records.filter((r) => !wanted.has(r.id)), undo: { records: targets, at: Date.now() } });
      if (isTauri()) {
        for (const r of targets) {
          void invoke("delete_notification", { id: r.id }).catch((e) =>
            console.warn("[notifications] delete failed:", e)
          );
        }
        deletedChannel.broadcast({ ids: targets.map((r) => r.id) });
      }
    },

    clearAll: () => {
      const { records } = get();
      if (records.length === 0) return;
      set({ records: [], undo: { records, at: Date.now() } });
      if (isTauri()) {
        void invoke("clear_notifications").catch((e) => console.warn("[notifications] clear failed:", e));
        clearedChannel.broadcast({});
      }
    },

    restoreDeleted: () => {
      const { undo, records } = get();
      if (!undo) return;
      /* F5-08：undo 窗口的唯一真源放在 store——UI 侧的倒计时只是提示，槽过期
         后不再回插（否则「过期恢复」会把已删记录复活进内存，重启后又消失）。 */
      if (Date.now() - undo.at > UNDO_WINDOW_MS) {
        set({ undo: null });
        return;
      }
      let next = records;
      // 逆序回插保证多条恢复后仍是新→旧（dedupeUnshift 逐条置顶）。
      for (const r of [...undo.records].reverse()) next = dedupeUnshift(next, r);
      next = [...next].sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
      set({ records: next, undo: null });
      if (isTauri()) {
        /* F5-08：回插是乐观更新——IPC 失败此前只有 console.warn，界面显示「已恢复」
           而库里没有，重启即消失。失败时把那几条从列表里撤掉并明确告知。
           P3（恢复广播时序）：跨窗广播必须等 IPC 结果——此前先广播后等待，一条
           都没回插成功时对端仍会把不存在的记录插进列表（且本窗随后撤回，两窗
           永久不一致）。现在的跨窗一致口径是「以 IPC 成功为准」：
            - 只广播 results 里 fulfilled 的那几条（部分成功即只同步成功的子集）；
            - 全部失败不广播（对端列表保持原样，不产生幽灵记录）；
            - 失败项仍在本窗撤回并 toast（本窗乐观插入已发生，必须自洽）。 */
        const restored = undo.records;
        void Promise.allSettled(restored.map((record) => invoke("restore_notification", { record }))).then(
          (results) => {
            const ok: NotificationRecord[] = [];
            const failed: NotificationRecord[] = [];
            restored.forEach((record, i) => {
              (results[i]?.status === "fulfilled" ? ok : failed).push(record);
            });
            if (failed.length > 0) {
              const gone = new Set(failed.map((r) => r.id));
              console.warn("[notifications] restore failed:", [...gone]);
              set({ records: get().records.filter((r) => !gone.has(r.id)) });
              pushAppToast(t("恢复失败"), "", "error");
            }
            if (ok.length > 0) {
              restoredChannel.broadcast({ records: ok });
            }
          }
        );
      }
    },

    dismissUndo: () => {
      if (get().undo) set({ undo: null });
    },

    markAllRead: () => {
      const { records } = get();
      if (!records.some((r) => !r.read)) return;
      set({ records: records.map((r) => (r.read ? r : { ...r, read: true })) });
      if (isTauri()) {
        void invoke("read_all_notifications").catch((e) => console.warn("[notifications] read-all failed:", e));
        readChannel.broadcast();
      }
    }
  }))
);

/** 未读数（dock 磁贴角标）。 */
export function selectUnreadCount(s: { records: NotificationRecord[] }): number {
  let n = 0;
  for (const r of s.records) if (!r.read) n++;
  return n;
}

/* ---- 实时推入：本窗口 DOM 事件 + 跨窗口 Tauri 事件（模块级只挂一次） ---- */

let listenersInstalled = false;

/**
 * 安装实时监听（幂等）。由通知中心 / dock 挂载时调用；不主动卸载——两者
 * 都可能在同一窗口反复挂卸，模块级监听贯穿窗口生命周期成本可忽略。
 * 五类 Tauri 事件各装一条（通道自身幂等），装完由通道统一做回声过滤 / id 去重。
 */
export function ensureNotificationListeners(): void {
  if (listenersInstalled || typeof window === "undefined") return;
  listenersInstalled = true;
  window.addEventListener(NOTIFICATION_RECORDED_EVENT, (e) => {
    const detail = (e as CustomEvent<NotificationRecord>).detail;
    if (detail && typeof detail.id === "string") useNotificationStore.getState().applyRecord(detail);
  });
  if (!isTauri()) return;
  recordChannel.start((record) => {
    if (record && typeof record.id === "string") useNotificationStore.getState().applyRecord(record);
  });
  // 另一窗口标全部已读：本地同步翻转 read 位，不再回写 IPC（避免回环）。
  readChannel.start(() => {
    const { records } = useNotificationStore.getState();
    if (records.some((r) => !r.read)) {
      useNotificationStore.setState({ records: records.map((r) => (r.read ? r : { ...r, read: true })) });
    }
  });
  /* N1 跨窗口删除：对端滑删/整组删后本地列表同步移除。不动本地 undo 槽
     （对端删的不是本窗的操作，恢复语义归对端；万一恢复也经 -restored 回流）。 */
  deletedChannel.start((payload) => {
    if (!Array.isArray(payload.ids)) return;
    const ids = new Set(payload.ids as string[]);
    const { records } = useNotificationStore.getState();
    if (records.some((r) => ids.has(r.id))) {
      useNotificationStore.setState({ records: records.filter((r) => !ids.has(r.id)) });
    }
  });
  /* N1 跨窗口清空：本地清列 + 作废 undo 槽（DB 已空，恢复槽会把别窗刚清掉
     的记录复活，不该再提供）。 */
  clearedChannel.start(() => {
    const st = useNotificationStore.getState();
    if (st.records.length === 0 && !st.undo) return;
    useNotificationStore.setState({ records: [], undo: null });
  });
  /* N1 跨窗口恢复：按 id 去重回插（与实时新增同一入口的排序纪律）。 */
  restoredChannel.start((payload) => {
    if (!Array.isArray(payload.records)) return;
    let next = useNotificationStore.getState().records;
    let changed = false;
    for (const r of payload.records as NotificationRecord[]) {
      if (!r || typeof r.id !== "string") continue;
      const before = next;
      next = dedupeUnshift(next, r);
      if (next !== before) changed = true;
    }
    if (changed) {
      next = [...next].sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
      useNotificationStore.setState({ records: next });
    }
  });
}
