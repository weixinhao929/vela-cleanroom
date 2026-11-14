/**
 * 跨窗同步的**事件面**：事件名、实例标识、带重试的 emit。
 *
 * 本模块只回答两个问题：有哪些跨窗事件、一包数据怎么可靠地送出去。载荷语义
 * （合并、去重、纪元仲裁）不在这里——M2/M3/M6 把设置、布局、任务的控制态全部
 * 下沉 SQLite 之后，跨窗广播只剩「指令 / 失效通知 / 协调握手」，接收侧的回声
 * 过滤在 `lib/cross-window.ts`。
 *
 * R2-2（2026-11-07 架构审查 #1）：这里曾有第二半——C5 的出站广播通道工厂
 * `createBroadcastChannel`（门闩 / 盖章 / 80ms 防抖 / 去重键 / pagehide 冲刷），
 * 以及只被它使用的 `makeDebouncer` 与 pagehide 登记表，合计约 180 行。
 * 最后一批整包 LWW 通道（settings / widgets / dock / shelf / appdock）随 M3
 * 下沉后，它的生产调用方归零，只剩自己的单测在喂它——一个「看起来还活着」的
 * 实现，让读者误以为跨窗广播仍有两条通道。整段删除，需要时从 git 历史取回
 * （`git log --all -- src/lib/sync/channel.ts`）。
 */

import { isTauri } from "../tauri";

/** 本 WebView 的实例标识。emit 时随载荷带上，接收方跳过自己的回声。 */
export const INSTANCE_ID =
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `win-${Math.random().toString(36).slice(2)}`;

/** D-3：同步事件名单点定义，替代散布多处的魔法字符串。
 *
 *  按语义分四组（M0 收敛：此前 8 条就地字面量散落在各模块，门禁对整个
 *  `sync:` 前缀豁免，绕过本表不会被拦）：
 *  - 状态承载：载荷是共享状态本身，接收方按各自协议采纳；
 *  - 失效通知：只通知「该重读/该收起」，不携带可合并状态；
 *  - 协调协议：窗口之间的握手（暂停-确认-恢复），不是业务状态；
 *  - 指令：跨窗 UI 动作，不改共享状态。 */
export const SYNC_EVENTS = {
  /* ── 状态承载 ─────────────────────────────────────────────────────── */
  // M2：settings 不再是跨窗通道——权威在 SQLite，Rust 发 `state:prefs`，
  // 前端各窗只读投影（不再有第二份需要合并的设置状态）。
  // M3：widgets / dock / appdock / shelf / z-order / widget-config 不再是
  // 跨窗通道——权威在 SQLite，Rust 发 `state:layout`，各窗只读投影。
  // M6：tasks / deadlines / sessions / interruptions / 番茄配置 / 习惯 / 番茄钟
  // **控制态**全部迁到 SQLite，由 Rust 发 `state:focus`；sync:app / session /
  // interruption / habits / pomodoro 五条通道与行级三方合并、跨窗纪元仲裁
  // 一并删除（单一权威下没有合并需求）。滴答仍由各窗按锚点本地派生，不跨窗。
  //
  // 剩下的 sync:* 只有指令 / 失效通知 / 协调协议 / 尚未下沉的前端协作面。
  /** P1-09：外部日程摄取的**跨窗追加**通道（增量语义，只带本次新增的
   *  `{instanceId, drafts, origin}`，接收端按 id 合并进内存，不做整表替换）。
   *  与 `focus-desk:calendar-changed` / `CALENDAR_EXTERNAL_WRITE_EVENT` 是本窗
   *  重扫/重读信号，二者分工不同：本窗走 window 事件，跨窗才走这里。 */
  calendarAppend: "sync:calendar-append",
  /** 命令面板书签：`{ instanceId, ... }`，已挂载的书签组件收到后重读。
   *  同名也用于同窗 `CustomEvent`——两路共用名字是有意为之，M0 不改语义。 */
  bookmarks: "sync:bookmarks",

  /* ── 失效通知 ─────────────────────────────────────────────────────── */
  /** 图库内容变更：只带 instanceId 通知已挂载组件重读，不携带图库状态。 */
  gallery: "sync:gallery",
  /** 剪贴板历史「隐藏预览」提示：同窗 CustomEvent 与跨窗 emit 共用名字，
   *  只通知 UI 收起/恢复预览，不是可合并状态。 */
  clipboardHidePreview: "sync:clipboard-hide-preview",

  /* ── 协调协议 ─────────────────────────────────────────────────────── */
  /** 恢复备份的暂停-确认-恢复握手（destructive-window-op / persist-gate）：
   *  暂停广播、各窗 ack、完成或失败后恢复；不承载任何业务状态。 */
  persistPause: "sync:persist-pause",
  persistAcked: "sync:persist-acked",
  persistResume: "sync:persist-resume",

  /* ── 指令 ─────────────────────────────────────────────────────────── */
  /** 跨窗切换视图（携带 screenId / view），接收方执行 UI 动作，不写共享状态。 */
  viewSwitch: "sync:view-switch"
} as const;

/**
 * F-12：emit 失败此前完全静默（`.catch(() => {})`），而各通道的基线推进 /
 * 墓碑重盖 / 删除凭证消费都发生在 emit **之前**——失败后后续合并判定基于
 * 虚基线、对端停留旧值且无任何证据。统一入口：失败留 warn 证据 + 300ms×n
 * 退避重发同一载荷（ts/rev 不变，接收方幂等）；重发仍失败由 onFinalFail
 * 标脏（复位去重串 / 恢复被消费的删除凭证），本窗下一次任意编辑即重播。
 *
 * ⚠ 非 Tauri 环境（浏览器 dev / jsdom 测试）直接 no-op：那里没有
 * `__TAURI_INTERNALS__`，`emit()` 会抛 `TypeError` 并进重试循环——一次 store
 * 写入就能刷出 6 条 warn + 两个定时器，定时器活到用例结束之后，测试框架会
 * 把它们记成 `Closing rpc while onUserConsoleLog was pending`（整轮判失败）。
 */
export function emitWithRetry(event: string, payload: unknown, onFinalFail?: () => void): void {
  /* 非 Tauri 完全 no-op（含 onFinalFail）：那里不存在接收方，标脏重播没有
     意义，反而会在测试里多做一次无关状态重置。 */
  if (!isTauri()) return;
  const send = (attempt: number): void => {
    import("@tauri-apps/api/event")
      .then(({ emit }) => emit(event, payload))
      .catch((err: unknown) => {
        console.warn(`[sync] ${event} emit failed (attempt ${attempt}/3)`, err);
        if (attempt < 3) window.setTimeout(() => send(attempt + 1), 300 * attempt);
        else onFinalFail?.();
      });
  };
  send(1);
}
