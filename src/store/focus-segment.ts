import type { PomodoroState } from "../domain/pomodoro";

/**
 * 番茄钟「段」元数据（focus / break 共用）的唯一拥有者。
 *
 * 收拢此前散落在 app-store 的六个模块级可变变量（startedAt / anchorMs /
 * baseSeconds / plannedAtStart / adjustSeconds / pausedAt）。它们此前靠各写
 * 路径手工重置，漏一个就把陈旧状态漏进跨窗快照（FS-4：导入只清两个，残值
 * 随 `getPomodoroSyncSnapshot()` 广播，对端 `hasFocusSegmentAnchor()` 恒真、
 * pausedMidFocus 启发式放行「记录中断」死按钮）。现在只有一个 `clear()`
 * 与一组具名转换，新增路径不再需要记住该清哪几个。
 *
 * ## 顺序契约（R-前端-6，复审）
 * 这些值不随 zustand store 走、变化不触发订阅重算——**所有写路径必须先更新
 * 本段、后 `set` store**：selector / 事件上下文在 store 提交后重算时才读到
 * 一致值。新增路径若先 set 后动段，中断/暂停按钮的显示会陈旧一拍。
 *
 * ## 字段语义
 * - `startedAt`：段首次开始时刻（ISO），暂停后恢复保持不变，供会话落库。
 * - `anchorMs` / `baseSeconds`：墙钟锚点与其时刻的 remaining/elapsed 基准。
 *   每次 tick 从真实墙钟反推剩余，睡眠 / 后台节流导致 tick 停摆后唤醒即刻
 *   校正；锚点在 (重新)开始时重设、暂停时清除，暂停时长不计入。
 * - `plannedAtStart`：段首次开始时刻的计划时长（跨暂停不变；中断时长据它
 *   扣除墙钟剩余，因此不受运行中改专注时长的影响，A-7）。
 * - `adjustSeconds`：本段累计手动加时（负数为回拨），落库时并入计划时长。
 * - `pausedAt`：暂停发生时刻。恢复时若已暂停超过 SESSION_EXPIRY_MS，旧段按
 *   放弃结算（补录未完成会话）并从新段开始，避免「挂了一夜的半截会话」。
 */
interface FocusSegmentSnapshot {
  readonly startedAt: string | null;
  readonly anchorMs: number | null;
  readonly baseSeconds: number;
  readonly plannedAtStart: number;
  readonly adjustSeconds: number;
  readonly pausedAt: number | null;
}

/**
 * 跨窗同步载荷里属于「段」的字段。字段名沿用既有线上形状（`segment*` /
 * `pausedAtMs`）——`sync:pomodoro`、引导快照与对端解析都按这些键取值，
 * 改名即破坏跨窗兼容（旧窗口会按 `undefined` 跳过而静默不校正）。
 */
export interface FocusSegmentWire {
  segmentAnchorMs: number | null;
  segmentBaseSeconds: number;
  segmentStartedAt: string | null;
  segmentPlannedAtStart: number;
  segmentAdjustSeconds: number;
  pausedAtMs: number | null;
}

/** `begin` 的入参：段首次开始所需的四项（其余由本模块归零）。 */
interface FocusSegmentBegin {
  /** 段开始时刻（ISO）；恢复暂停不重新开始，见 {@link focusSegment.resume}。 */
  startedAt: string;
  /** 段首计划秒数；正计时无计划时长，传 0。 */
  plannedSeconds: number;
  /** 锚点时刻的剩余秒数（正计时为已过秒数基准）。 */
  remainingSeconds: number;
}

/** {@link focusSegment.finish} 的返回值：清空前可供完成结算读取的元数据。 */
interface FinishedFocusSegment {
  /** 段开始时刻；缺省（无在途段）时取当前时刻，保持既有落库口径。 */
  startedAt: string;
  /** 段首计划秒数（原始值，未并入加时）。 */
  plannedAtStart: number;
  /** 本段累计加时秒数。 */
  adjustSeconds: number;
}

let startedAt: string | null = null;
let anchorMs: number | null = null;
let baseSeconds = 0;
let plannedAtStart = 0;
let adjustSeconds = 0;
let pausedAt: number | null = null;

export const focusSegment = {
  /** 只读快照（同步 / 读模型用；写入一律走下方具名转换）。 */
  read(): FocusSegmentSnapshot {
    return { startedAt, anchorMs, baseSeconds, plannedAtStart, adjustSeconds, pausedAt };
  },

  /**
   * 开始一个新段：记开始时刻、计划秒数，并把锚点重排到传入的剩余值。
   * 加时与暂停时刻一并归零——新段不继承上一段的残值。
   */
  begin(input: FocusSegmentBegin): void {
    startedAt = input.startedAt;
    plannedAtStart = input.plannedSeconds;
    adjustSeconds = 0;
    anchorMs = Date.now();
    baseSeconds = input.remainingSeconds;
    pausedAt = null;
  },

  /**
   * 从暂停恢复：只重排锚点并清暂停时刻——开始时刻 / 计划 / 加时保持不变，
   * 暂停时长因此不计入本段。
   */
  resume(remainingSeconds: number): void {
    anchorMs = Date.now();
    baseSeconds = remainingSeconds;
    pausedAt = null;
  },

  /** 暂停：清锚点（走秒停止）并记录暂停时刻（会话过期判定用）。 */
  pause(now: number = Date.now()): void {
    anchorMs = null;
    pausedAt = now;
  },

  /** 手动加时 / 回拨：累加调整量并把锚点重排到新的剩余基准。 */
  adjust(delta: number, remainingSeconds: number): void {
    adjustSeconds += delta;
    anchorMs = Date.now();
    baseSeconds = remainingSeconds;
  },

  /**
   * 全量归零（reset / 阶段切换 / 导入 / 空闲态重算等共同的重置簇）。
   * 注意计划与加时也在此清空——残值会随快照广播，且不再有任何在途段能
   * 合法读取它们（读取侧均有 `startedAt`/锚点守卫）。
   */
  clear(): void {
    startedAt = null;
    anchorMs = null;
    baseSeconds = 0;
    plannedAtStart = 0;
    adjustSeconds = 0;
    pausedAt = null;
  },

  /** 只清锚点（停止走秒但保留段元数据，供结算/快照继续读取）。 */
  clearAnchor(): void {
    anchorMs = null;
  },

  /**
   * 段完成：返回结算所需的元数据并清掉「在途段」标识（开始时刻 / 锚点 /
   * 暂停时刻）——完成后 `hasOpen()` 必须为假，否则中断入口启发式会在新段
   * 建立前凭空放行。计划 / 加时**不清**——既有完成路径（tickPomodoro）由
   * 随后的自动开始或下一次 clear() 覆盖，改动会改变跨窗快照里的字段值。
   */
  finish(): FinishedFocusSegment {
    const finished: FinishedFocusSegment = {
      startedAt: startedAt ?? new Date().toISOString(),
      plannedAtStart,
      adjustSeconds
    };
    startedAt = null;
    anchorMs = null;
    pausedAt = null;
    return finished;
  },

  /**
   * 当前段的计划秒数（段首计划 ± 加时）；无在途段（计划为 0）返回 null。
   * A-10：UI 的「暂停中可中断」启发式用它而不是当前配置——暂停期间热更
   * 配置会让按钮凭空消失/误现。
   */
  plannedSeconds(): number | null {
    return plannedAtStart > 0 ? plannedAtStart + adjustSeconds : null;
  },

  /**
   * 是否存在「运行中或暂停中」的段。中断入口启发式的前置条件——空闲态下
   * plannedSeconds()==null 不能单独作「有进度」判据，否则「记录中断」按钮在
   * 全新启动/正计结束切回时凭空出现且点击 no-op。
   */
  hasOpen(): boolean {
    return startedAt != null || pausedAt != null;
  },

  /**
   * 运行中片段的墙钟真实值：倒计时返回剩余、正计时返回已过秒数；无锚点时
   * 回退到存储值（片段未运行，暂停时冻结的剩余值在 prev 里）。
   */
  wallRemaining(prev: Pick<PomodoroState, "remainingSeconds" | "timerMode">): number {
    if (anchorMs == null) return prev.remainingSeconds;
    const elapsed = Math.floor((Date.now() - anchorMs) / 1000);
    return prev.timerMode === "countup" ? baseSeconds + elapsed : Math.max(0, baseSeconds - elapsed);
  },

  /**
   * 远端快照落地（字段级合并）。守卫用 `!== undefined` 而不是 typeof：远端
   * 暂停/重置/中断时这些字段是合法的 null（载荷经 JSON 序列化，显式 null
   * 保留、缺失键才是 undefined）。用 typeof 会把 null 当「字段缺失」跳过，
   * 接收窗口保留陈旧锚点——另一屏暂停后本窗口结束专注会把暂停时长计入落库；
   * 重置后再开始时 startedAt 早于真实开始（A-7 口径失真）。
   */
  restore(snapshot: Partial<FocusSegmentSnapshot>): void {
    if (!snapshot) return;
    if (snapshot.anchorMs !== undefined) anchorMs = snapshot.anchorMs;
    if (snapshot.startedAt !== undefined) startedAt = snapshot.startedAt;
    if (snapshot.plannedAtStart !== undefined) plannedAtStart = snapshot.plannedAtStart;
    if (snapshot.adjustSeconds !== undefined) adjustSeconds = snapshot.adjustSeconds;
    if (snapshot.pausedAt !== undefined) pausedAt = snapshot.pausedAt;
    if (snapshot.baseSeconds !== undefined) baseSeconds = snapshot.baseSeconds;
  },

  /** 导出为跨窗载荷的段字段（形状见 {@link FocusSegmentWire}，逐键不变）。 */
  toSyncSnapshot(): FocusSegmentWire {
    return {
      segmentAnchorMs: anchorMs,
      segmentBaseSeconds: baseSeconds,
      segmentStartedAt: startedAt,
      segmentPlannedAtStart: plannedAtStart,
      segmentAdjustSeconds: adjustSeconds,
      pausedAtMs: pausedAt
    };
  },

  /**
   * 由跨窗载荷恢复（`segmentBaseSeconds` 由调用方先做类型校验，其余字段
   * 逐键判定存在性）。键名映射只在这里维护一份，避免两端各写一遍。
   */
  fromSyncSnapshot(wire: Partial<FocusSegmentWire> & Pick<FocusSegmentWire, "segmentBaseSeconds">): void {
    if (!wire) return;
    focusSegment.restore({
      anchorMs: wire.segmentAnchorMs,
      startedAt: wire.segmentStartedAt,
      plannedAtStart: wire.segmentPlannedAtStart,
      adjustSeconds: wire.segmentAdjustSeconds,
      pausedAt: wire.pausedAtMs,
      baseSeconds: wire.segmentBaseSeconds
    });
  }
};
