import { useEffect } from "react";

import { isTauri, currentWindowLabel } from "./tauri";
import { suspendPersistence, resumePersistence } from "./persist-gate";
import { isChannelApplying } from "./sync-gate";
import { emitWithRetry, INSTANCE_ID, SYNC_EVENTS } from "./sync/events";
/* R4-01：接收侧信封（回声 / 按发送方拒旧 / 采纳区段 / 兜底），七段同构手抄收口于此。 */
import { subscribeApply } from "./sync/receive-envelope";

/* 事件名在 ./sync/events.ts；这里再导出保持既有 import 路径不变
   （测试与卫星窗入口都从 cross-window 取它）。 */
export { SYNC_EVENTS };
import { hydrateApp } from "../store/app-store";
import { startFocusProjection } from "./focus/projection";
import { startNotesProjection } from "./layout/notes-store";
import { currentScreenId, useWidgetStore } from "../widget/widget-store";

/**
 * 跨窗口实时同步：设置窗口与桌面小组件层是两个独立的 WebView，
 * 各自持有独立的 store 实例，任何一侧的修改默认另一侧都看不到
 * （这正是"设置改了桌面小组件没反应"的根因）。
 *
 * 这里通过 Tauri 事件广播 (emit 对所有窗口可见) 做双向同步：
 *  - 设置项（外观/动画/通知等）→ **不走跨窗通道**：M2 起权威在 SQLite，
 *    由 Rust 的 `state:prefs` 事件驱动各窗投影（见 lib/prefs）
 *  - 小组件布局/视图/回收站/dock/shelf/appdock/widget-config → **不走跨窗通道**：
 *    M3 起权威在 SQLite，由 Rust 的 `state:layout` 事件驱动各窗投影
 *    （见 lib/layout 与 widget/store/persist/backend）
 *  - 任务/截止/专注记录/番茄配置/习惯 → **不走跨窗通道**：M6 起权威在
 *    SQLite，由 Rust 的 `state:focus` 事件驱动各窗只读投影（见 lib/focus）。
 *  - 视图切换（即时）           → sync:view-switch
 *  - 番茄钟运行态               → **不走跨窗通道**：M6.2 起控制态在 SQLite，
 *    由 Rust 的 `state:focus` 事件驱动各窗投影（见 lib/focus）
 * 应用远端状态时用**按通道**的采纳作用域（sync-gate 的 beginChannelApply）
 * 抑制该通道的对外广播，避免两边互相触发形成同步风暴；一条通道的采纳不再
 * 影响其它通道的订阅（R2 修的就是单布尔把全通道一并压掉）。
 *
 * 发射侧只剩 `emitWithRetry`（见 sync/events）：M2/M3/M6 把整包 LWW 通道
 * 全部下沉 SQLite 后，C5 的广播通道工厂已删除（R2-2）。接收侧的回声过滤与
 * 纪元仲裁仍在本文件。
 */

/** 视图切换载荷：任一窗口主动切换视图时即时广播，接收方据此真正切换本地视图。 */
type ViewSwitchSyncPayload = {
  instanceId?: string;
  /** 所属屏幕分区；接收方只采纳与自己同屏的切换（多屏视图互相独立）。 */
  screenId: string;
  view: string;
};

/**
 * 跨窗口同步 hook（发布/订阅中介者）。
 *
 * 挂载在小组件主窗与设置窗的 App 根部。M6 后本函数只剩两件事：
 * 启动 focus 投影（`state:focus`，番茄钟控制态与走秒也在那里）与恢复备份的
 * pause-ack 协议；外加一条 `sync:view-switch` 指令通道。任务 / 截止 /
 * 专注记录 / 配置 / 习惯 / 番茄控制态都在 SQLite，由 focus 域服务广播。
 *
 * @returns 无（副作用型 hook）；浏览器模式为 no-op。
 * @throws 无（emit/listen 失败静默）。
 */
/**
 * persist-pause / persist-resume 监听（B-恢复 ack 协议的接收侧，F-1 抽共用）。
 *
 * 任何窗口收到 pause 即置位本窗闸门（此后一切防抖落盘直接丢弃）并回发
 * sync:persist-acked；resume 解除。ack 载荷带本窗口 label：发起方按 label
 * 排除自己（emit 回环到发送方自身时不能计入去重集合）；重复 pause 再次回
 * ack 无害。完整同步（useCrossWindowSync）与只读设置精简同步
 * （useCrossWindowSettingsSync 的 taskbar-net / snip / super-panel /
 * fullscreen 卫星窗）都必须挂载——卫星窗不挂则：①恢复备份的 ack 永远收不齐
 * 恒等满 1200ms 超时；②卫星窗未置 suspended，恢复 ack 窗口内的设置补丁仍会
 * 发往 SQLite，与恢复流程竞态可把恢复前旧态写回。
 */
function setupPersistGateListeners(): () => void {
  let disposed = false;
  /* T-13（第三轮审查修复）：逐个注册、逐个入列——旧实现两个 listen 都成功
     才给 un 赋值，uPause 成功后 uResume 因瞬时 IPC 失败 reject 时 un 仍是
     null，uPause 泄漏且本窗落入「有 pause 无 resume」的半残态（闸门被远端
     pause 置位后再也解不开，直到 reload）。失败路径先拆已注册者再上报。 */
  const unsubs: (() => void)[] = [];
  let un: (() => void) | null = null;
  void (async () => {
    try {
      const { listen, emit } = await import("@tauri-apps/api/event");
      // F-18：按发起方 label 计数置位/解除——两窗并发恢复时先完成方的
      // resume 不再解除另一方的暂停；自回声（remote:自己）与本地 self
      // 是同一所有者，重复 pause 由集合去重。
      const uPause = await listen<string>(SYNC_EVENTS.persistPause, (e) => {
        const me = currentWindowLabel() ?? INSTANCE_ID;
        const sender = typeof e.payload === "string" ? e.payload : "unknown";
        suspendPersistence(sender === me ? "self" : `remote:${sender}`);
        /* P3-16（第三轮审查修复）：ack 裸 emit 的 rejection 是 unhandled；
           失败补一次轻量重试（ack 丢失会让发起方等满 1200ms 超时才放行，
           恢复流程整体慢一拍），仍失败上报后放弃（发起方超时兜底仍在）。 */
        emit(SYNC_EVENTS.persistAcked, me).catch((err: unknown) => {
          console.warn("[sync] persist-acked emit failed, retrying once", err);
          emit(SYNC_EVENTS.persistAcked, me).catch((retryErr: unknown) => {
            console.error("[sync] persist-acked emit retry failed", retryErr);
          });
        });
      });
      unsubs.push(uPause);
      const uResume = await listen<string>(SYNC_EVENTS.persistResume, (e) => {
        const me = currentWindowLabel() ?? INSTANCE_ID;
        const sender = typeof e.payload === "string" ? e.payload : "unknown";
        resumePersistence(sender === me ? "self" : `remote:${sender}`);
      });
      unsubs.push(uResume);
      if (disposed) {
        unsubs.forEach((u) => u());
      } else {
        un = () => unsubs.forEach((u) => u());
      }
    } catch (err) {
      // 监听注册失败只损失本窗的闸门响应（不致命）；先拆已注册者防泄漏
      //（T-13），记日志便于排查。
      unsubs.forEach((u) => u());
      console.error("[sync] persist-gate listen failed", err);
    }
  })();
  return () => {
    disposed = true;
    un?.();
  };
}

/**
 * 同步范围（P2-3）。卫星窗（速记 / 全屏 / 截图 / 网速条）只消费设置与主题。
 *
 * M2 起设置投影由 settings-store 自己订阅 `state:prefs`（见
 * hydrateSettingsFromBackend / lib/prefs），跨窗不再有设置通道，这里只剩
 * 恢复备份的 pause-ack 协议。
 */
type CrossWindowScope = "full" | "settings-only";

/**
 * 仅设置/主题的同步链（卫星窗共用）。返回清理函数。
 *
 * 设置投影不在这里注册：`hydrateSettingsFromBackend` 已建立端口订阅，
 * 两条链各写一次会造成重复投影与重复关闭。`useCrossWindowSettingsSync`
 * 保留为卫星窗入口，语义变为「参与恢复备份闸门」。
 */
function setupSettingsOnlySync(): () => void {
  // 卫星窗（速记 / 全屏 / 截图 / 网速条）也要有便签投影：速记窗自己写便签，
  // 全屏窗虽不写但要读速记标题。两个监听各自独立拆除。
  const stopNotes = startNotesProjection();
  const stopGate = setupPersistGateListeners();
  return () => {
    stopNotes();
    stopGate();
  };
}

/**
 * 挂载完整跨窗同步（桌面层 / 设置窗）。布局状态（widgets/dock/shelf/appdock/
 * widget-config/z-order）已收口到 Rust `state:layout`（M3），本函数只剩：
 * 视图切换指令、任务/截止日/番茄钟、习惯、会话/打断增量与恢复备份闸门。
 */
export function useCrossWindowSync(scope: CrossWindowScope = "full") {
  useEffect(() => {
    if (!isTauri()) return;
    if (scope === "settings-only") return setupSettingsOnlySync();

    // ---- M6：focus 只读投影（任务/截止/专注记录/配置/习惯）----
    // 先挂监听再拉快照；之后只被 `state:focus` 改写，不再有任何前端合并。
    const stopFocusProjection = startFocusProjection();
    // ---- M6：便签投影（notes / notes-trash 切片也在 `state:layout` 上）----
    const stopNotesProjection = startNotesProjection();

    // ---- 对外广播：视图切换（即时，不防抖） ----
    // 切换视图是明确的用户意图（设置窗「视图」页的「切换」/ Ctrl+1/2/3 / 命令面板）。
    // `state:layout` 的 active-view 投影只改状态、不替用户做「切换」这一步
    // （切走前要冲刷当前视图的落盘、载入目标视图的实例/编组、重置瞬态）；
    // 这里单独发一条即时事件，接收方据此走完整的 setActiveView 语义，
    // 设置窗口里点「切换」桌面才会跟着换视图。
    const unsubViewSwitch = useWidgetStore.subscribe(
      (s) => s.activeView,
      (view) => {
        if (isChannelApplying("viewSwitch")) return;
        /* F-12 补齐：emit 失败退避重发（接收方按 view 字符串幂等采纳）。 */
        emitWithRetry(SYNC_EVENTS.viewSwitch, {
          instanceId: INSTANCE_ID,
          screenId: currentScreenId(),
          view
        } satisfies ViewSwitchSyncPayload);
      }
    );

    /* Q-18（第四轮审查修复）+ P2-16：80ms 广播防抖的 pagehide 冲刷。
       根因：关窗时防抖尾包随定时器蒸发 → 对端错过本窗最后一次编辑 → 对端此后
       任意一次编辑以陈旧内存整包回写磁盘（widgets/dock 是整包 LWW，回滚面
       最大），本窗刚做的修改被无声回滚；shelf / appdock 两条通道后来补上时
       又各写一遍。
       R2-2：承载这段逻辑的通道工厂已随整包通道下沉一并删除；现存出站事件都
       是即时 emit（无防抖尾包），不再需要 pagehide 冲刷。若将来重新引入整包
       通道，把「flush on pagehide」当作必须项一并设计，别再加第二个登记表。 */

    // ---- 接收远端事件。emit 会广播到所有窗口（包括发送方自己）：
    //      载荷带 instanceId，自己的回声直接跳过，省一次全量 setState。 ----
    /* T-13（第三轮审查修复）：unsubs 改为「注册即入列」的可变数组——旧实现
       要等全部监听成功才整体赋值，中途某个 reject 时 catch 迭代的是空数组，
       已注册的监听全部泄漏。现在失败路径能真正拆掉已注册者（未挂载卸载则由
       cleanup 兜底），成功路径与 cleanup 都迭代同一数组；unlisten 幂等，
       disposed 分支与 catch 的重复拆除无害。 */
    const unsubs: (() => void)[] = [];
    let disposed = false;
    const runListeners = async (): Promise<void> => {
      const { listen } = await import("@tauri-apps/api/event");
      // A-12：按发送方记忆「上次已应用的 rev」，拒绝乱序/重复到达的旧整包快照
      // （守卫本身在 sync/receive-envelope.ts::createRevSeen）。
      /* R4-01：接收侧协议（回声 / 按发送方拒旧 / 采纳区段 / 兜底）收进信封，
         七段同构手抄改为声明式配置。widgets 的「采纳后」必须仍然跑对账与补切
         （载荷畸形时尤其如此），故放 onApplied——它在 apply 抛错后照样调用。 */
      // M3：布局单一权威的变更事件（widgets/dock/shelf/appdock/widget-config
      // 全部收口到这一条）。投影订阅在 `persist/backend` 的
      // startLayoutEventProjection——它必须先于 hydrate 取快照启动（子组件
      // effect 早于本 hook），否则空库播种的写入会落在监听注册之前。

      // 视图切换：同屏采纳、回声跳过。走 store 的 setActiveView 完整语义（冲刷并保存
      // 当前视图布局 → 载入目标视图布局 → 重置选中/参考线等瞬态 → 记住活动视图），
      // 与本窗口自己切换完全一致；随后到达的 `state:layout` 实例/active-view 投影
      // 会补齐目标视图的最新数据。applyingRemote 期间不回播，不会来回互切。
      // 幽灵视图守卫：对端「新建视图并立即切换」时，view-switch 即时事件可能先于
      // 携带新视图列表的 80ms 防抖快照到达——本地 views 里还没有这个 id，直接切会
      // 落进空布局（幽灵视图闪空窗）。此时记为待采纳，等 views 列表跟进后再切。
      // 该载荷无 rev（视同 rev=0 的旧版本口径）：闸只做回声、同屏与目标视图合法
      // 性判定；「视图列表未到位」不拒收——记为待采纳，由 u2 的 onApplied 补切。
      const uView = await subscribeApply<ViewSwitchSyncPayload>(listen, {
        event: SYNC_EVENTS.viewSwitch,
        channel: "viewSwitch",
        accept: (payload) =>
          payload.instanceId !== INSTANCE_ID &&
          payload.screenId === currentScreenId() &&
          typeof payload.view === "string" &&
          payload.view !== "",
        apply: (payload) => {
          // 视图事件与 active-view 事件同源有序：列表里还没有的 id 直接忽略，
          // 随后的 views 事件会带完整列表并再由 active-view 补切。
          if (!useWidgetStore.getState().views.some((v) => v.id === payload.view)) return;
          useWidgetStore.getState().setActiveView(payload.view);
        }
      });
      unsubs.push(uView);
      // pause 即置位闸门（此后防抖落盘直接丢弃）并回发 ack；resume 解除。
      // ack 载荷带本窗口 label：发起方按 label 排除自己（emit 会回环到发送方
      // 自身，用 INSTANCE_ID 时自回声会被计入去重集合，两窗口场景永远等不到
      // 对端真 ack 就放行）；重复 pause 再次回 ack 无害。
      // F-1：抽成共用 helper——taskbar-net/snip/super-panel/fullscreen 等挂
      // useCrossWindowSettingsSync 的卫星窗也要参与 pause-ack 协议，否则
      // 恢复备份恒等满 1200ms 超时、卫星窗在恢复窗口内照常写共享 LS。
      const uPauseResume = setupPersistGateListeners();
      /* T-13：persist-gate 的两个 listen 在 helper 内部同样「注册即入列」并
         自带失败自拆；此处只需把 helper 的统一收口句柄挂进主链的拆除列表。 */
      unsubs.push(uPauseResume);
      if (disposed) {
        unsubs.forEach((u) => u());
        return;
      }
      // app 通道兜底：重跑一次水合（DB 快照补齐合并，A-5 幂等）。设置投影的
      // 启动兜底已由 hydrateSettingsFromBackend 的 `prefs_snapshot` 承担。
      // 仅 Tauri（跨窗同步只存在于多窗口运行时；浏览器/测试环境重跑水合无
      // 意义且依赖不完整的持久层）。
      if (isTauri()) {
        // 水合兜底：监听晚于启动时重跑一次读库（幂等，A-5 口径）。番茄钟
        // 控制态已由 `focus_snapshot` 下发（含 `pomodoroControl`），迟加入
        // 窗口不再依赖共享 LS 引导快照。
        void hydrateApp().catch((err) => console.error("[sync] app repull failed", err));
      }
    };
    /* N-16①：注册链中断处理（对齐 setupPersistGateListeners 的口径）——
       某条通道因瞬时 IPC 失败 reject 后，其余 listen 永不注册，本窗会进入
       部分通道失聪的静默分叉态直到 reload，且已注册监听泄漏。先拆已注册
       监听（未挂载则由下方 cleanup 兜底），再上报进控制台供诊断；不重抛，
       避免 unhandled rejection。T-13：unsubs 已改为「注册即入列」。 */
    const onListenFailure = (error: unknown): void => {
      unsubs.forEach((u) => u());
      console.error("[sync] cross-window listen chain interrupted:", error);
    };
    void runListeners().catch(onListenFailure);

    return () => {
      disposed = true;
      stopFocusProjection();
      stopNotesProjection();
      unsubViewSwitch();
      unsubs.forEach((u) => u());
    };
    // P2-3：scope 由窗口类型（resolveWindowKind）决定，窗口生命周期内恒定；
    // 挂载/卸载本就等价于窗口创建/销毁，故不进依赖数组。
    // eslint-disable-next-line react-hooks/exhaustive-deps -- scope 恒定（窗口类型）
  }, []);
}

/**
 * 卫星窗口（taskbar-net / snip / super-panel / fullscreen）的轻量同步入口。
 *
 * M2 起设置投影由 `hydrateSettingsFromBackend` 经 `state:prefs` 驱动，不再
 * 需要跨窗设置通道；这里只参与恢复备份的 pause-ack 闸门。此前挂完整
 * useCrossWindowSync 会接收 widgets/app/habits/pomodoro 全量包并逐包合并——
 * 对只渲染两个数字的常驻窗口是纯开销。
 */
export function useCrossWindowSettingsSync() {
  useEffect(() => {
    if (!isTauri()) return;
    return setupSettingsOnlySync();
  }, []);
}
