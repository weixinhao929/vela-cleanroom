import { emitPomodoroEvent, type PomodoroEventContext } from "../../domain/automation";
import { isSameVirtualDay, virtualDayKey } from "../../domain/analytics";
import { appendInterruption, appendSession } from "../../domain/focus-ledger";
import {
  buildInterruption,
  buildSessionRecord,
  isFocusCompleted,
  normalizeConfig,
  plannedSecondsFor,
  pomodoroReducer,
  type InterruptionReason,
  type PomodoroConfig,
  type PomodoroInterruption,
  type PomodoroSessionRecord,
  type PomodoroState,
  type PomodoroTimerMode
} from "../../domain/pomodoro";
import type { PomodoroMode, Task } from "../../domain/schemas";
import { t } from "../../i18n-lite";
import { pomodoroNotification } from "../notifications";
import type { PersistenceWriter } from "../persistence";
import { isPersistSuspended } from "../persist-gate";
import { reportPersistError } from "../persist-error";
import { tryMarkOnce } from "../remind-dedupe";
import { POMODORO_LIVE_KEY, POMO_INT_LOG_KEY_PREFIX, POMO_SEG_DONE_KEY_PREFIX } from "../storage-keys";
import { savePomodoroConfig } from "../pomodoro-setup";
import { beginChannelApply, endChannelApply } from "../sync-gate";
import { isTauri } from "../tauri";
import { dayKeyOf } from "../use-now";
import { focusSegment, type FocusSegmentWire } from "../../store/focus-segment";
import { useSettingsStore } from "../../store/settings-store";
import { focusSetPomodoroConfig } from "./client";
import { bumpPomodoroControlEpoch, getPomodoroControlEpoch } from "./control-epoch";

/**/
const POMODORO_PRE_NOTICE_S = 30;

/** 暂停超过该时长不再恢复：旧段按放弃结算后从零开始（避免挂一夜的半截会话）。 */
const SESSION_EXPIRY_MS = 2 * 60 * 60 * 1000;

/**
 * 本模块需要的 store 切片。
 *
 * `tickPomodoro` / `togglePomodoro` / `clearAwaitingActivity` 出现在这里是因为
 * 「暂停落在最后一秒」与「回座自动开始」两条路径会回调同一批动作——它们必须
 * 走 store 上的实现（含订阅与持久化），不能在本模块另起一份。
 */
interface PomodoroHostState {
  pomodoro: PomodoroState;
  pomodoroConfig: PomodoroConfig;
  tasks: Task[];
  sessions: PomodoroSessionRecord[];
  interruptions: PomodoroInterruption[];
  pomodoroCompletedSeq: number;
  pomodoroLastCompletedMode: PomodoroMode | null;
  pomodoroCompletedKey: string;
  tickPomodoro(beatMs?: number): void;
  togglePomodoro(): boolean;
  clearAwaitingActivity(): void;
}

/** 本模块会写的 store 字段（其余字段一律不碰）。 */
type PomodoroHostPatch = Partial<
  Pick<
    PomodoroHostState,
    | "pomodoro"
    | "pomodoroConfig"
    | "sessions"
    | "interruptions"
    | "pomodoroCompletedSeq"
    | "pomodoroLastCompletedMode"
    | "pomodoroCompletedKey"
  >
>;

/** 跨窗同步载荷：段字段 + store 侧两项（形状见 {@link PomodoroSyncSnapshot}）。 */
export interface PomodoroSyncSnapshot extends FocusSegmentWire {
  pomodoro: PomodoroState;
  /** P1：控制纪元（规则与状态见 lib/pomodoro-sync-arbiter 的继任者 control-epoch）。 */
  controlEpoch: number;
}

/** 引导快照 = 同步快照 + 写入时刻墙钟。 */
export type PomodoroLiveSnapshot = PomodoroSyncSnapshot & { wallMs: number };

/** 动作面（与 `Actions` 里番茄那一段逐项对应）。 */
interface PomodoroActions {
  setMode(mode: PomodoroMode): void;
  setTimerMode(timerMode: PomodoroTimerMode): void;
  selectEvent(taskId: string | null, label: string | null): void;
  setConfig(config: Partial<PomodoroConfig>): void;
  toggle(): boolean;
  reset(): void;
  tick(beatMs?: number): void;
  interrupt(reason: InterruptionReason): void;
  adjust(delta: number): boolean;
  clearAwaiting(): void;
  stopCountup(): void;
}

/**
 * 注入面：读写 + 两个落盘出口。
 *
 * `persistRow` / `persistSnapshot` 之所以要注入而不是直接 import：前者绑定
 * app-store 的重试与错误上报（P1 会话写入可靠性），后者是「整包落盘」在浏览器
 * 模式下的唯一出口（SQLite 下是 no-op），两者都依赖 store 的持久化适配器实例。
 */
interface PomodoroActionContext {
  /** 当前 store 切片。 */
  get(): PomodoroHostState;
  /** 写 store：字段级 patch 或按现态求值的更新函数。 */
  set(update: PomodoroHostPatch | ((s: PomodoroHostState) => PomodoroHostPatch)): void;
  /** 行级持久化（会话 / 中断），失败重试与上报在实现侧。 */
  persistRow(op: string, run: (writer: PersistenceWriter) => Promise<void>): void;
  /** 整包落盘（浏览器模式写主状态 + 日志键；SQLite 下 no-op）。 */
  persistSnapshot(): void;
  /** presence 现态（`get_presence_state` 命令）。注入而不是直接 invoke：
   *  共享 API 的调用点集中登记在 app-store（lint:shared-api 的归属棘轮），
   *  注入后本模块也能用假 presence 单测「回座自动开始」。 */
  readPresence(): Promise<{ state: "active" | "idle" | "fullscreen" }>;
}

/** 今日完成轮数的按引用缓存（F-10，见 completedTodayOf）。 */
let completedTodayCache: {
  sessions: PomodoroSessionRecord[];
  vmHour: number;
  day: string;
  count: number;
} | null = null;

/** 倒计时片段的已过秒数（含手动加时修正；正计时直接取累计值）。 */
function segmentElapsedSeconds(p: PomodoroState, config: PomodoroConfig): number {
  if (p.timerMode === "countup") return focusSegment.wallRemaining(p);
  const planned = focusSegment.plannedSeconds() ?? plannedSecondsFor(p.mode, config);
  return Math.max(0, planned - focusSegment.wallRemaining(p));
}

/**
 * 今日完成轮数（按引用缓存）。
 *
 * Zustand 不可变更新语义下 sessions 数组只在真正变更时换引用；sessions 引用 +
 * 虚拟日键 + vmHour 三者都没变时直接复用上一轮 filter 结果——自动化引擎随
 * pomodoro 逐拍求值（运行期 1Hz）不再对最多 500 条记录反复 filter。墙钟跨过
 * 虚拟午夜（vmHour 点）由虚拟日键变化自然失效。
 *
 * 归日锚点用 startedAt：与面板/SQL 统计「按起始虚拟日归组」的统一口径一致
 * （A-7，此前按 endedAt，跨虚拟午夜完成的段在自动化条件与面板相差 1 轮）。
 */
function completedTodayOf(sessions: PomodoroSessionRecord[], vmHour: number, now: Date): number {
  const day = virtualDayKey(now, vmHour);
  const hit = completedTodayCache;
  if (hit && hit.sessions === sessions && hit.vmHour === vmHour && hit.day === day) return hit.count;
  const count = sessions.filter(
    (rec) => rec.type === "focus" && rec.completed && isSameVirtualDay(new Date(rec.startedAt), now, vmHour)
  ).length;
  completedTodayCache = { sessions, vmHour, day, count };
  return count;
}

/**
 * 番茄钟是否已有有效事件（任务或自定义标签）。
 *
 * 任务 id 只有任务仍存在才作数（删掉的任务不再拦住开始），自定义标签恒作数。
 * 用于「开始专注前必须选事件」这条规则在所有入口（面板 / 托盘 / 快捷键）一致。
 */
function hasFocusEvent(state: Pick<PomodoroHostState, "pomodoro" | "tasks">): boolean {
  const p = state.pomodoro;
  if (p.currentEventLabel) return true;
  if (p.currentTaskId) return state.tasks.some((task) => task.id === p.currentTaskId);
  return false;
}

/**
 * 段是否「全新」（从未开始）：倒计时仍在满额，或正计时为 0。
 *
 * 决定「开始前必须选事件」这条规则何时生效——恢复一个暂停的段必须永远可用，
 * 即使它的事件后来被删掉。
 */
function isFreshFocus(p: PomodoroState, config: PomodoroConfig): boolean {
  if (p.mode !== "focus") return false;
  if (p.timerMode === "countup") return p.remainingSeconds === 0;
  return p.remainingSeconds === plannedSecondsFor("focus", config);
}

/**
 * 达标判定 + 会话记录构造（**唯一实现**）。
 *
 * @param prev - 结束前的番茄状态（当前事件取自它：`set` 之后 store 已换段）。
 * @param startedAt - 段开始时刻（ISO）。
 * @param endedAt - 段结束时刻（ISO）。
 * @param planned - 段计划秒数（段首计划 ± 加时；正计时传 0）。
 * @param elapsed - 净专注秒数（墙钟锚点算出，不含暂停）。
 * @returns 无实际时长（≤0）时 null；否则记录 + 是否达标。
 */
function completeFocusRecord(
  prev: PomodoroState,
  startedAt: string,
  endedAt: string,
  planned: number,
  elapsed: number
): { record: PomodoroSessionRecord; completed: boolean } | null {
  if (elapsed <= 0) return null;
  // A-9：正计时无计划时长，用 60s 下限；倒计时按 75%。
  const completed = prev.timerMode === "countup" ? elapsed >= 60 : isFocusCompleted(elapsed, planned);
  const record = buildSessionRecord({
    id: crypto.randomUUID(),
    mode: "focus",
    startedAt,
    endedAt,
    plannedSeconds: elapsed,
    completed,
    taskId: prev.currentTaskId,
    eventLabel: prev.currentEventLabel
  });
  return { record, completed };
}

/**
 * 构造动作面。
 *
 * @param ctx - store 读写与两个落盘出口（见 {@link PomodoroActionContext}）。
 * @returns 动作实现；调用方把它们逐项挂到 store 上。
 */
export function createPomodoroActions(ctx: PomodoroActionContext) {
  const { get, set, persistRow, persistSnapshot, readPresence } = ctx;
  /** P0-1 配套：本窗口是否已应用过远端的番茄钟控制态快照（见 hydrateApp）。 */
  let remoteApplied = false;

  /** 事件上下文快照（emitPomodoroEvent 用）：自动化引擎 / 媒体联动的只读输入。 */
  function buildEventContext(): PomodoroEventContext {
    const s = get();
    const p = s.pomodoro;
    const hasSegment = p.isRunning || focusSegment.read().startedAt != null;
    // P1（口径统一）：今日完成轮数按虚拟午夜归日（与面板/SQL 统计同口径）。
    const vmHour = useSettingsStore.getState().extra.virtualMidnightHour ?? 0;
    const now = new Date();
    return {
      mode: hasSegment ? p.mode : "stopped",
      isRunning: p.isRunning,
      isPaused: !p.isRunning && hasSegment && !isFreshFocus(p, s.pomodoroConfig),
      elapsedSeconds: hasSegment ? segmentElapsedSeconds(p, s.pomodoroConfig) : 0,
      remainingSeconds: p.timerMode === "countdown" && hasSegment ? focusSegment.wallRemaining(p) : 0,
      plannedSeconds: hasSegment ? (focusSegment.plannedSeconds() ?? plannedSecondsFor(p.mode, s.pomodoroConfig)) : 0,
      completedToday: completedTodayOf(s.sessions, vmHour, now)
    };
  }

  /**
   * 采纳番茄配置且**不重置在途专注段**（运行中 / 暂停中 / 等待回座都只换配置
   * 字段，新时长下一段生效）——与 `setConfig` 的段保护语义同一份，投影路径
   * 复用，避免两条路径分叉。
   */
  function adoptConfig(next: PomodoroConfig): void {
    set((s) => {
      const segment = focusSegment.read();
      if (
        s.pomodoro.isRunning ||
        segment.startedAt !== null ||
        segment.pausedAt !== null ||
        s.pomodoro.awaitingActivity
      ) {
        return { pomodoroConfig: next };
      }
      focusSegment.clear();
      return {
        pomodoroConfig: next,
        pomodoro: pomodoroReducer(s.pomodoro, { type: "setMode", mode: s.pomodoro.mode }, next)
      };
    });
  }

  /**
   * F-7：暂停中的进行段被放弃时按中断口径结算——落一条会话（达标计轮），
   * 并补发终态事件。此前 setMode / setTimerMode / selectEvent 直接清锚点，
   * 几十分钟净专注既无会话也无中断记录地蒸发。
   *
   * 仅在「有进行段且未运行（暂停态）且 focus 段」时结算；运行中的切换是显式
   * skip 语义（有通知与自动化事件），awaitingActivity / 休息段无进行段，均跳过。
   */
  function settlePausedSegment(): void {
    const state = get();
    const prev = state.pomodoro;
    const segment = focusSegment.read();
    if (prev.isRunning || segment.startedAt == null || prev.mode !== "focus") return;
    const startedAt = segment.startedAt;
    const endedAt = new Date().toISOString();
    // 与 interrupt 同款：段首计划 ± 加时；锚点已随暂停清除，wallRemaining
    // 回退到冻结的 remainingSeconds。两者都必须在 clear 之前读。
    const planned = focusSegment.plannedSeconds() ?? plannedSecondsFor("focus", state.pomodoroConfig);
    const elapsed =
      prev.timerMode === "countup"
        ? focusSegment.wallRemaining(prev)
        : Math.max(0, planned - focusSegment.wallRemaining(prev));
    focusSegment.clear();
    const settled = completeFocusRecord(prev, startedAt, endedAt, planned, elapsed);
    if (!settled) return;
    set((s) => ({
      sessions: appendSession(s.sessions, settled.record),
      pomodoro: settled.completed
        ? { ...s.pomodoro, completedFocusSessions: s.pomodoro.completedFocusSessions + 1 }
        : s.pomodoro
    }));
    persistRow("addSession", (writer) => writer.addSession(settled.record));
    /* ZF-4：同为「放弃进行段」的兄弟路径都有事件（interrupt→interrupt、
       reset/stopCountup→stop）——依赖 focus 生命周期的自动化规则与媒体/
       环境音联动此前在该路径失联。 */
    emitPomodoroEvent(settled.completed ? "stop" : "interrupt", buildEventContext());
  }

  /**
   * 倒计时自然走完：落会话 + 计完成序号 + 完成事件 + 自动开下一段。
   *
   * @param prev - 完成前的状态（运行态；下方 set 之后 store 已换段，事后取
   *   上下文会让规则里的 mode 条件语义颠倒）。
   * @param config - 当前配置（reducer 的阶段轮换 / autoCycle 语义）。
   */
  function finishCountdown(prev: PomodoroState, config: PomodoroConfig): void {
    const state = get();
    const next = pomodoroReducer({ ...prev, remainingSeconds: 0 }, { type: "tick" }, config);
    /* P1-12：完成段的跨窗去重键必须在 recordCompletedSession 清空段开始时刻
       **之前**取值；与 pomodoroCompletedSeq 同一次 set 写入，通知器
       （PomodoroNotifier）据此在 N 个窗口间收敛为一次通知。段起始缺失（理论
       上不该发生，如远端快照只给了 isRunning）时留空键：本窗不判重，宁可重复
       也不误吞别人的通知。 */
    const segmentStart = focusSegment.read().startedAt;
    const completedKey = segmentStart ? `${prev.mode}:${segmentStart}:${dayKeyOf(new Date())}` : "";
    recordCompletedSession(prev);
    // P2：完成事件的上下文必须描述**刚结束的段**（prev，运行态）。
    const finishCtx = buildEventContext();
    // 完成信号（见 Store 注释）：供通知器判定，替代「remaining 跳回满额」推断
    // ——该推断无法与中断/重置区分。
    set({
      pomodoro: next,
      pomodoroCompletedSeq: state.pomodoroCompletedSeq + 1,
      pomodoroLastCompletedMode: prev.mode,
      pomodoroCompletedKey: completedKey
    });
    //
    emitPomodoroEvent(prev.mode === "focus" ? "focus-finish" : "break-finish", finishCtx);
    // 若下一段自动开始（autoStartNext），立即为其建立新的墙钟锚点。
    if (next.isRunning) {
      focusSegment.begin({
        startedAt: new Date().toISOString(),
        plannedSeconds: next.timerMode === "countdown" ? next.remainingSeconds : 0,
        remainingSeconds: next.remainingSeconds
      });
      emitPomodoroEvent(next.mode === "focus" ? "focus-start" : "break-start", buildEventContext());
      return;
    }
    if (!next.awaitingActivity) return;
    // 推进门 wait-activity：若此刻用户在场（presence active）直接开始，
    // 否则等 GlobalActivityGate 的 presence 翻转事件。
    void readPresence()
      .then((snap) => {
        const cur = get();
        if (snap?.state === "active" && cur.pomodoro.awaitingActivity && !cur.pomodoro.isRunning) {
          // A-13：启动失败（如未选事件被 toggle 拒绝）时清等待标记——
          // 否则面板继续承诺「回来自动开始」，而用户持续在场时不再有
          // presence 翻转事件兜底补救（GlobalActivityGate 同款处理）。
          if (!cur.togglePomodoro()) cur.clearAwaitingActivity();
        }
      })
      .catch(() => {
        // presence 查询失败保持等待态，由 presence:state 事件兜底
      });
  }

  /**
   * 持久化一个刚完成的段（倒计时自然完成）。
   *
   * Tauri 运行时写 SQLite `pomodoro_sessions`；浏览器模式只留内存计数（没有
   * 持久会话日志）。
   *
   * P3（心跳双主双写）：failover 短暂双主时两个窗口的心跳 tick 同拍看到
   * remaining→0，各自落库 → SQLite 双会话。去重键用段起始时刻（快照携带
   * segmentStartedAt，双主两窗对同一段持有相同值）+ 段模式——同一完成跨窗
   * 同键，两次合法完成起始时刻必然不同。A-2：此前用心跳拍号，primary 的 JS
   * 兜底 interval 用本地 Date.now()、副窗用 Rust 广播拍号，双主时同段两键，
   * 判重失效出重复行。
   */
  function recordCompletedSession(prev: PomodoroState): void {
    const finished = focusSegment.finish();
    const { startedAt } = finished;
    // W-051 任务用时归集：把当前专注事件随会话落库，供统计按任务聚合。
    const { currentTaskId, currentEventLabel } = get().pomodoro;
    //
    const planned =
      prev.timerMode !== "countup" && finished.plannedAtStart > 0
        ? Math.max(1, finished.plannedAtStart + finished.adjustSeconds)
        : plannedSecondsFor(prev.mode, get().pomodoroConfig);
    const record = buildSessionRecord({
      id: crypto.randomUUID(),
      mode: prev.mode,
      startedAt,
      endedAt: new Date().toISOString(),
      plannedSeconds: planned,
      completed: true,
      taskId: currentTaskId,
      eventLabel: currentEventLabel
    });
    const day = dayKeyOf(new Date());
    // P1：tryMarkOnce 区分「真重复」与「写入失败」——统一 false 语义会让
    // localStorage 配额失败时整段会话静默消失（连内存 append 一起跳过）。
    // 数据去重的正确默认值是宁可重复，失败照常落库。
    // P2（崩溃窗口恢复）：record 作为负载随标记一并暂存——「标记先行、写入
    // 未行」之间崩溃时，启动对账（hydrateApp）按 id 补写，丢段变可恢复。
    // 键格式约束：尾部必须是 YYYY-MM-DD（remind-dedupe 的日期清扫按最后一个
    // `.` 切分，startedAt ISO 中间的 `.` 不影响）。
    if (
      tryMarkOnce(
        `${POMO_SEG_DONE_KEY_PREFIX}${prev.mode}.${startedAt}.${day}`,
        POMO_SEG_DONE_KEY_PREFIX,
        day,
        record
      ) === "duplicate"
    ) {
      return;
    }
    set((s) => ({ sessions: appendSession(s.sessions, record) }));
    persistRow("addSession", (writer) => writer.addSession(record));
  }

  const actions: PomodoroActions = {
    setMode: (mode) => {
      const cur = get().pomodoro;
      const wasRunning = cur.isRunning;
      bumpPomodoroControlEpoch();
      // F-7：暂停中的进行段不得静默蒸发——先按中断路径的结算口径落一条会话
      // （倒计时 ≥75% 记完成计轮、正计 ≥60s 计轮）。运行中的切换仍是显式
      // skip 语义（有通知/自动化事件），维持原状。
      settlePausedSegment();
      focusSegment.clear();
      set((s) => ({ pomodoro: pomodoroReducer(s.pomodoro, { type: "setMode", mode }, s.pomodoroConfig) }));
      //
      if (wasRunning) emitPomodoroEvent("skip", buildEventContext());
    },

    setTimerMode: (timerMode) => {
      const wasAwaiting = get().pomodoro.awaitingActivity;
      bumpPomodoroControlEpoch();
      // F-7：同 setMode——暂停中的进行段先按中断口径结算。
      settlePausedSegment();
      focusSegment.clear();
      set((s) => {
        const next = pomodoroReducer(s.pomodoro, { type: "setTimerMode", timerMode }, s.pomodoroConfig);
        // F-6：等待回座自动开始期间切换计时方式只改方式偏好，不清等待标记
        // （setTimerMode reducer 恒置 awaitingActivity:false）。
        return { pomodoro: wasAwaiting ? { ...next, awaitingActivity: true } : next };
      });
    },

    selectEvent: (taskId, label) => {
      bumpPomodoroControlEpoch();
      if (!get().pomodoro.isRunning) {
        /* FS-1（F-7/ZF-4 兄弟路径）：暂停中的进行段换事件 = 放弃该段——与阶段/
           计时方式切换同口径先结算（守卫恰好匹配：非运行 + 有段 + focus 段），
           结算自带 ZF-4 事件。此前直接清锚点，几十分钟净专注无会话、无中断
           记录地蒸发，且跨窗采纳的暂停段同样走此分支。顺序满足 R-前端-6。 */
        settlePausedSegment();
        focusSegment.clear();
      }
      set((s) => ({
        pomodoro: pomodoroReducer(s.pomodoro, { type: "selectEvent", taskId, label }, s.pomodoroConfig)
      }));
    },

    setConfig: (config) => {
      const next = normalizeConfig(config);
      bumpPomodoroControlEpoch();
      // M6：权威在 SQLite（focus 域）；先落库，成功后再改内存，并等
      // `state:focus` 把同一份配置投影给其它窗口。浏览器 dev 保留旧路径。
      if (isTauri()) {
        void focusSetPomodoroConfig(next)
          .then(() => {
            savePomodoroConfig(next);
            adoptConfig(next);
          })
          .catch(reportPersistError("setPomodoroConfig"));
        return;
      }
      savePomodoroConfig(next);
      set((s) => {
        // P2：修改配置不得静默重置停表丢掉当前专注段。运行中**或暂停中**
        // （段的开始时刻/暂停时刻在途）都只更新配置字段，保留当前段；新时长
        // 在下一段开始时生效。完全空闲（无在途段）才按当前模式重算剩余秒。
        // F-6：awaitingActivity（wait-activity 推进门）三态全空也必须守——
        // idle 分支重放 setMode 会清掉等待标记，「等你回来自动开始」的承诺被
        // 任何一次无关配置编辑静默打破（且该状态变化不广播，多窗还会分叉）。
        const segment = focusSegment.read();
        if (
          s.pomodoro.isRunning ||
          segment.startedAt !== null ||
          segment.pausedAt !== null ||
          s.pomodoro.awaitingActivity
        ) {
          return { pomodoroConfig: next, pomodoro: s.pomodoro };
        }
        focusSegment.clear();
        return {
          pomodoroConfig: next,
          pomodoro: pomodoroReducer(s.pomodoro, { type: "setMode", mode: s.pomodoro.mode }, next)
        };
      });
    },

    adjust: (delta) => {
      const state = get();
      /* FS-5（第八轮审查）：以墙钟现值为基底——remainingSeconds 是最后一次
         tick 的落定值，系统唤醒后首拍 heartbeat 未达/事件循环积压时落后墙钟
         数秒至数分钟，直接在其上 ±N 再 focusSegment.adjust 会把漂移固化进
         锚点且本段内不自愈（暂停路径 wallRemaining(prev) 同款纪律）。 */
      const prev = { ...state.pomodoro, remainingSeconds: focusSegment.wallRemaining(state.pomodoro) };
      if (!prev.isRunning) return false;
      bumpPomodoroControlEpoch();
      const next = pomodoroReducer(prev, { type: "adjust", delta }, state.pomodoroConfig);
      if (next === prev) return false;
      const applied = next.remainingSeconds - prev.remainingSeconds;
      if (applied === 0) return false;
      /* 加时累计 + 墙钟锚点重排到新基准：此后 tick 从锚点反推的剩余/已过与
         新计划一致。 */
      focusSegment.adjust(applied, next.remainingSeconds);
      set({ pomodoro: next });
      return true;
    },

    clearAwaiting: () => {
      if (!get().pomodoro.awaitingActivity) return;
      bumpPomodoroControlEpoch();
      set((s) => ({ pomodoro: { ...s.pomodoro, awaitingActivity: false } }));
    },

    toggle: () => {
      const state = get();
      let prev = state.pomodoro;
      bumpPomodoroControlEpoch();
      //
      const segmentAtToggle = focusSegment.read();
      if (
        !prev.isRunning &&
        segmentAtToggle.pausedAt != null &&
        Date.now() - segmentAtToggle.pausedAt > SESSION_EXPIRY_MS &&
        segmentAtToggle.startedAt
      ) {
        const elapsed = segmentElapsedSeconds(prev, state.pomodoroConfig);
        const startedAt = segmentAtToggle.startedAt;
        const expiredAtIso = new Date(segmentAtToggle.pausedAt).toISOString();
        // P1（口径统一）：与 interrupt 同款 75% 阈值——暂停超时放弃的专注段
        // 若净时长已达标，同样按完成结算（completed:true + 计轮触发长休判定）；
        // 此前恒记放弃，同样专注 80% 的段两种放弃方式结论相反。
        const plannedAtExpiry = focusSegment.plannedSeconds() ?? plannedSecondsFor("focus", state.pomodoroConfig);
        focusSegment.clear();
        set((s) => ({ pomodoro: pomodoroReducer(s.pomodoro, { type: "setMode", mode: "focus" }, s.pomodoroConfig) }));
        if (prev.mode === "focus") {
          const settled = completeFocusRecord(prev, startedAt, expiredAtIso, plannedAtExpiry, elapsed);
          if (settled) {
            set((s) => ({
              sessions: appendSession(s.sessions, settled.record),
              pomodoro: settled.completed
                ? { ...s.pomodoro, completedFocusSessions: s.pomodoro.completedFocusSessions + 1 }
                : s.pomodoro
            }));
            persistRow("addSession", (writer) => writer.addSession(settled.record));
            /* FS-2（ZF-4 兄弟路径）：过期结算是内联实现、未走 settle——此前
               无任何终态事件，键控 stop/interrupt 的自动化规则在该路径失联。
               此刻锚点已清、新段未建，ctx 与 reset/interrupt 口径一致。 */
            emitPomodoroEvent(settled.completed ? "stop" : "interrupt", buildEventContext());
          }
        }
        prev = get().pomodoro;
      }
      // Enforce "select an event before starting a focus" across ALL entry
      // points (panel button, tray menu, global shortcut) — but only for a
      // FRESH focus start. Resuming a paused session always works, even if its
      // event was later deleted. Pausing/resuming breaks are unaffected.
      if (isFreshFocus(prev, state.pomodoroConfig) && !hasFocusEvent(state)) {
        return false;
      }
      const resumed = !prev.isRunning && focusSegment.read().startedAt != null;
      const next = pomodoroReducer(prev, { type: "toggle" }, state.pomodoroConfig);
      if (next.isRunning && !prev.isRunning) {
        // (重新)开始：首次开始才记录墙钟开始时间（暂停后恢复保留原始开始
        // 时刻，供会话落库），并重设墙钟锚点以排除暂停期间的时间。
        if (focusSegment.read().startedAt == null) {
          focusSegment.begin({
            startedAt: new Date().toISOString(),
            plannedSeconds: prev.timerMode === "countdown" ? plannedSecondsFor(prev.mode, state.pomodoroConfig) : 0,
            remainingSeconds: prev.remainingSeconds
          });
        } else {
          focusSegment.resume(prev.remainingSeconds);
        }
        // P1（emit 时序）：先 set 再 emit——事件上下文必须描述动作后的新状态。
        // 此前 start 类事件在 set 之前 emit，规则条件 focus-start && isRunning
        // 永不命中（tick 的 finish 事件早修过同型问题）。
        set({ pomodoro: next });
        emitPomodoroEvent(
          resumed ? "resume" : prev.mode === "focus" ? "focus-start" : "break-start",
          buildEventContext()
        );
        return true;
      }
      if (!next.isRunning && prev.isRunning) {
        // A-1：暂停落在倒计时最后 1 秒内（墙钟已到 0 但本拍心跳尚未结算）时，
        // 暂停会把段冻结在 00:00——此后 tick 对 !isRunning 早退，既不完成也
        // 不落库（自动暂停路径是时间驱动，可能恰好命中）。此刻改走完成结算，
        // 语义与自然到点一致。
        if (prev.timerMode === "countdown" && focusSegment.wallRemaining(prev) <= 0) {
          get().tickPomodoro();
          return true;
        }
        // 暂停：把剩余时间冻结到墙钟真实值后清除锚点，暂停时长不再计入。
        const paused = { ...next, remainingSeconds: focusSegment.wallRemaining(prev) };
        focusSegment.pause();
        set({ pomodoro: paused });
        emitPomodoroEvent("pause", buildEventContext());
        return true;
      }
      set({ pomodoro: next });
      return true;
    },

    reset: () => {
      const state = get();
      const prev = state.pomodoro;
      const hadSegment = prev.isRunning || focusSegment.read().startedAt != null;
      bumpPomodoroControlEpoch();
      // P3: 重置后必须清空段开始时刻，否则「开始→暂停→重置→再开始」因段开始
      // 时刻非空而不更新开始时间，新段结束时结算会用陈旧 startedAt 录错专注
      // 时长（甚至跨多个段）。
      focusSegment.clear();
      set((s) => ({ pomodoro: pomodoroReducer(s.pomodoro, { type: "reset" }, s.pomodoroConfig) }));
      if (hadSegment) emitPomodoroEvent("stop", buildEventContext());
    },

    tick: (beatMs?: number) => {
      const state = get();
      const prev = state.pomodoro;
      if (!prev.isRunning) return;
      void beatMs; // A-2：拍号不再参与完成去重键（改用段起始时刻），保留形参兼容调用方
      const config = state.pomodoroConfig;
      // A-1 墙钟校正：每次 tick 从锚点反推真实剩余/已过秒数，睡眠/后台节流后
      // 唤醒即校正，而非依赖 tick 次数。正计时只累积、永不自动完成。
      const remaining = focusSegment.wallRemaining(prev);
      if (prev.timerMode !== "countdown" || remaining > 0) {
        //
        const segmentStart = focusSegment.read().startedAt;
        if (
          prev.mode === "focus" &&
          prev.isRunning &&
          remaining > 0 &&
          prev.remainingSeconds > POMODORO_PRE_NOTICE_S &&
          remaining <= POMODORO_PRE_NOTICE_S
        ) {
          pomodoroNotification({
            kind: "upcoming",
            title: t("即将完成"),
            body: t("距离本次专注结束还有 30 秒，准备收尾。"),
            /* P1-12：failover 时每个 widget 窗 + 设置窗都会 tick 到同一跨越点，
               键必须跨窗一致——段起始时刻由同步快照携带，`:30` 区分「预告」
               这一事件本身（与完成键不撞）。段起始缺失时不给键：空键会让当天
               后续预告全被压掉，宁可重复不可丢失。 */
            dedupeKey: segmentStart ? `upcoming:${prev.mode}:${segmentStart}:30` : undefined
          });
        }
        set({ pomodoro: { ...prev, remainingSeconds: remaining } });
        return;
      }
      // 倒计时到 0：复用纯 reducer 的完成递进分支（模式轮换/autoCycle 语义一致）。
      finishCountdown(prev, config);
    },

    interrupt: (reason) => {
      const state = get();
      const prev = state.pomodoro;
      // P1（暂停态中断）：此前仅运行中可记录中断——暂停后想放弃只能重置，而
      // 重置不落任何记录，「今日放弃」统计漏掉这条路径。暂停中只要段仍在途
      // （段开始时刻非空）同样允许按中断结算。
      if (prev.mode !== "focus") return;
      const segmentBeforeInterrupt = focusSegment.read();
      if (!prev.isRunning && segmentBeforeInterrupt.startedAt == null) return;
      bumpPomodoroControlEpoch();
      const startedAt = segmentBeforeInterrupt.startedAt ?? new Date().toISOString();
      const endedAt = new Date().toISOString();
      // A-7：中断已过时长用墙钟锚点计，而非 currentConfig 回算——运行中改了
      // 专注时长不会再把几十秒的中断虚报成几分钟。±N 加时并入计划口径。
      const planned = focusSegment.plannedSeconds() ?? plannedSecondsFor("focus", state.pomodoroConfig);
      const elapsed =
        prev.timerMode === "countup"
          ? focusSegment.wallRemaining(prev)
          : Math.max(0, planned - focusSegment.wallRemaining(prev));
      focusSegment.clear();
      const interruption = buildInterruption({ startedAt, endedAt, reason, elapsedSeconds: elapsed });
      // 暂停态不走 reducer 的 interrupt 分支（其守卫要求 isRunning），等价地
      // 手工重置到新段起点；运行态仍复用纯 reducer 保持口径。
      const next = prev.isRunning
        ? pomodoroReducer(prev, { type: "interrupt" }, state.pomodoroConfig)
        : {
            ...prev,
            remainingSeconds: prev.timerMode === "countup" ? 0 : plannedSecondsFor("focus", state.pomodoroConfig),
            isRunning: false,
            awaitingActivity: false
          };
      //
      const settled = completeFocusRecord(prev, startedAt, endedAt, planned, elapsed);
      const settledState: PomodoroState =
        settled?.completed === true ? { ...next, completedFocusSessions: next.completedFocusSessions + 1 } : next;
      set({
        pomodoro: settledState,
        interruptions: appendInterruption(state.interruptions, interruption)
      });
      // A-16 / A-26：中断且已有实际专注时长时补落一条会话，让「今日放弃」指标
      // 不再恒为 0；达标段 completed:true（分钟数口径不受影响）。
      if (settled) {
        set((s) => ({ sessions: appendSession(s.sessions, settled.record) }));
        persistRow("addSession", (writer) => writer.addSession(settled.record));
      }
      // C-2：中断写入与会话侧同款崩溃窗口保护——标记先行 + 负载暂存，
      // 「内存 append 之后、addInterruption 写入之前」崩溃时，启动对账
      // （hydrateApp）按 (startedAt, endedAt, reason) 补写。中断只有发起窗口
      // 落库（跨窗同步只进内存），标记仅作恢复用途，返回值无需判重。
      const day = dayKeyOf(new Date(startedAt));
      tryMarkOnce(
        `${POMO_INT_LOG_KEY_PREFIX}${new Date(startedAt).getTime()}.${day}`,
        POMO_INT_LOG_KEY_PREFIX,
        day,
        interruption
      );
      persistRow("addInterruption", (writer) => writer.addInterruption(interruption));
      /* 整快照语义：浏览器模式的中断必须**立即**整包落盘（会话与中断只有整包
         出口会写日志键）。SQLite 后端下它是 no-op，行级写已落库。 */
      persistSnapshot();
      emitPomodoroEvent("interrupt", buildEventContext());
    },

    stopCountup: () => {
      const state = get();
      const prev = state.pomodoro;
      // Only a countup focus segment can be "ended" here. Guard against any
      // accidental invocation from other states (no-op instead of toggling).
      if (prev.mode !== "focus" || prev.timerMode !== "countup") return;
      // A-6：已过时长用墙钟锚点（而非 tick 计数的 remainingSeconds），后台
      // 节流丢 tick 后仍记录准确专注秒数。
      const elapsed = focusSegment.wallRemaining(prev);
      // Nothing elapsed yet -> nothing to record (no-op, don't start the timer).
      if (elapsed === 0) return;
      const segmentStart = focusSegment.read().startedAt;
      const startedAt = segmentStart ?? new Date().toISOString();
      focusSegment.clear();
      // P3（短时正计记满轮）：几秒钟即手动结束的专注按部分记录（completed:
      // false、不计轮数），否则「今日 N 轮」被误触一下就 +1——对照中断路径的
      // 75% 达标口径，正计无计划时长，用 60s 下限代替。
      const settled = completeFocusRecord(prev, startedAt, new Date().toISOString(), 0, elapsed);
      const fullRound = settled?.completed === true;
      const record = settled?.record;
      // Ending a countup focus behaves like a completed focus: record the
      // session and advance the counter. The next focus keeps the same event
      // and the countup preference, and the timer resets so a fresh focus
      // starts at 0 — a single-focus pomodoro has no automatic break cycle.
      const completed = fullRound ? prev.completedFocusSessions + 1 : prev.completedFocusSessions;
      const next: PomodoroState = {
        mode: "focus",
        timerMode: "countup",
        focusTimerMode: "countup",
        remainingSeconds: 0,
        isRunning: false,
        awaitingActivity: false,
        completedFocusSessions: completed,
        currentTaskId: prev.currentTaskId,
        currentEventLabel: prev.currentEventLabel
      };
      // Tell the user the focus was recorded (the milestone notifier can't catch
      // a manual stop because it only reacts to reducer-driven changes).
      // P1（emit 时序）：先 set 再 notify/emit——stop 事件的上下文描述结束后的
      // 新状态（此前先 emit，ctx.isRunning 恒 true，与 reset 的 stop 路径语义
      // 相反）。
      bumpPomodoroControlEpoch();
      /* P1-12：正计时「结束并记录」的完成通知同样要跨窗去重（failover 下两个
         窗口都可能收到这次手动结束）。键用本段起始时刻——各窗口由同步快照拿
         到同一值，与 tick 的完成键同口径；没有段起始时留空键（本窗不判重，
         宁可重复不可丢失）。 */
      const completedKey = segmentStart ? `${prev.mode}:${segmentStart}:${dayKeyOf(new Date())}` : "";
      set({
        pomodoro: next,
        ...(record ? { sessions: appendSession(state.sessions, record) } : {}),
        pomodoroCompletedKey: completedKey
      });
      pomodoroNotification({
        kind: "complete",
        title: t("专注完成"),
        body: t("本次专注已记录。"),
        dedupeKey: completedKey
      });
      // 手动结束 = stop 语义（媒体联动恢复音乐、自动化规则消费）。
      emitPomodoroEvent("stop", buildEventContext());
      if (record) persistRow("addSession", (writer) => writer.addSession(record));
      /* 整快照语义：浏览器模式在这一路径立即整包落盘（会话行只有整包出口会
         写日志键）；SQLite 后端下它是 no-op（会话行已落库）。 */
      persistSnapshot();
    }
  };

  return {
    ...actions,

    /** 供自动化引擎在事件之外（tick 节拍）求值条件用（与 emit 载荷同构）。 */
    eventContext(): PomodoroEventContext {
      return buildEventContext();
    },

    /** M6 投影：采纳番茄配置但保留在途段（`state:focus` 的配置切片）。 */
    adoptConfig,

    /** 导出当前番茄钟运行态快照（跨窗口同步载荷）。 */
    syncSnapshot(): PomodoroSyncSnapshot {
      return {
        pomodoro: get().pomodoro,
        ...focusSegment.toSyncSnapshot(),
        controlEpoch: getPomodoroControlEpoch()
      };
    },

    /**
     * 应用远端番茄钟控制态快照（`state:focus` 的 `pomodoroControl` 切片，或
     * 启动快照里的同名字段）。带字段级类型守卫：载荷缺锚点字段时不把
     * undefined 写进基准（否则本地走秒 NaN、计时器假死）。
     *
     * M6 起不再采纳「控制纪元」——写入由 Rust 串行落库并按 `state:focus` 的
     * revision 广播，本地纪元只服务自动挂起仲裁。应用期间置通道门闩，
     * `pomodoro-control` 的推送订阅据此跳过回显。
     */
    applyRemoteSnapshot(snap: PomodoroSyncSnapshot): void {
      if (!snap || typeof snap.segmentBaseSeconds !== "number" || !snap.pomodoro) return;
      beginChannelApply("pomodoro");
      try {
        /* 段字段的字段级合并（`!== undefined` 守卫的由来见 focusSegment.restore）。 */
        focusSegment.fromSyncSnapshot(snap);
        remoteApplied = true;
        set({ pomodoro: { ...get().pomodoro, ...snap.pomodoro } });
      } finally {
        endChannelApply("pomodoro");
      }
    },

    /**
     * 接收窗口的本地走秒（P-perf 三轮）：锚点广播降频到 5s 后，接收窗口用
     * 本地锚点（applyRemoteSnapshot 已写入，各窗口独立副本）自行推进显示值
     * ——与 primary tick 同走 focusSegment.wallRemaining 同源同算，不引入漂移。
     * 只写 remainingSeconds 供显示；完成递进、落库、通知等副作用仍只属于
     * primary。
     */
    walkDisplay(): void {
      const p = get().pomodoro;
      if (!p.isRunning) return;
      const remaining = focusSegment.wallRemaining(p);
      if (remaining !== p.remainingSeconds) set({ pomodoro: { ...p, remainingSeconds: remaining } });
    },

    /**
     * 迟加入窗口的引导快照（见 {@link writeLiveSnapshot}）：本窗是否已应用过
     * 远端控制态。hydrateApp 的晚到水合据此跳过整包替换。
     */
    hasAppliedRemote(): boolean {
      return remoteApplied;
    }
  };
}

/**
 * 落引导快照（best-effort：失败只损失迟加入窗口的初始拉取能力）。
 *
 * `sync:pomodoro` 只在状态变化/≤5s 锚点时广播——暂停态完全不广播，晚打开的
 * 窗口（全屏窗、新副屏）永远等不到数据。主同步订阅在发射的同时把同一份快照
 * 落到本键（各窗口共享），迟加入窗口引导时读一次：运行态由墙钟锚点现算，暂停
 * 态是精确剩余值。
 */
export function writeLiveSnapshot(snapshot: PomodoroSyncSnapshot): void {
  /* N-13：恢复期间不写共享 LS（旧番茄钟快照不得盖回刚导入的数据）。 */
  if (isPersistSuspended()) return;
  try {
    const payload: PomodoroLiveSnapshot = { wallMs: Date.now(), ...snapshot };
    localStorage.setItem(POMODORO_LIVE_KEY, JSON.stringify(payload));
  } catch {
    // best-effort
  }
}

/** 读引导快照；缺失/损坏/超过 24h（段必然已过期或完成）返回 null。 */
export function readLiveSnapshot(): PomodoroLiveSnapshot | null {
  try {
    const raw = localStorage.getItem(POMODORO_LIVE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PomodoroLiveSnapshot> | null;
    if (
      !parsed ||
      typeof parsed.wallMs !== "number" ||
      !parsed.pomodoro ||
      typeof parsed.segmentBaseSeconds !== "number" ||
      typeof parsed.pomodoro.isRunning !== "boolean"
    ) {
      return null;
    }
    if (Date.now() - parsed.wallMs > 24 * 3_600_000) return null;
    return parsed as PomodoroLiveSnapshot;
  } catch {
    return null;
  }
}
