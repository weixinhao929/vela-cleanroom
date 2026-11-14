/**
 * 自动挂起仲裁器（C12）：自动暂停的来源不止一个（全屏游戏、长时间空闲，将来
 * 还可能有别的），而「什么时候允许自动续跑」本该是一条跨来源的统一规则。
 * 此前每个来源各持一个模块级 `autoPaused` 布尔：
 *
 *  - 游戏暂停退出即续跑，完全不看控制纪元——用户在游戏期间点过「重置 / 停止」，
 *    退出游戏照样把一段新计时开起来（重置被静默吞掉）；
 *  - 来源叠加时（全屏游戏同时被判定为空闲）两路各自 toggle 一次，退出其中
 *    一路就续跑，另一路还挂着；
 *  - 「暂停太久不自动续跑」的 2h 闸只写在空闲那一路，游戏那一路没有。
 *
 * 这里把「挂起理由集合 + 首次挂起时采样的控制纪元 + 挂起时刻」收进一个状态机：
 *  - {@link AutoSuspendArbiter.beginAutoSuspend}：登记理由。**首次**挂起才采样
 *    纪元并执行暂停（`ports.pause`）；叠加来源只登记理由，绝不重复 toggle。
 *  - {@link AutoSuspendArbiter.endAutoSuspend}：注销理由。理由集合空了才判定
 *    能否续跑，并（允许时）执行续跑。
 *  - 判定 = 没有用户接管（控制纪元未变）且未超出 `maxSuspendMs`（默认 2h，
 *    与 store 的 `SESSION_EXPIRY_MS` 同口径：更久的旧段在 store 里按「过期
 *    放弃」结算，自动续跑只会给用户一个从零开始的新段）。
 *
 * 分层：`src/domain/**` 不得 import store（scripts/check-layering.mjs R1），
 * 所以计时器的读写以端口注入；调用点只剩「理由进入 / 退出」两个事实。
 */

/**
 * 挂起理由。新增来源时在这里登记，仲裁规则（纪元 / 2h / 叠加去重）自动生效。
 * - `game`：全屏游戏 / 全屏应用接管屏幕（`focus:game-paused-*`）。
 * - `idle`：无键鼠输入超过阈值（presence `idle`）。
 */
type AutoSuspendReason = "game" | "idle";

/** 自动挂起最长自动续跑窗口的默认值：2h（与 store 的 SESSION_EXPIRY_MS 同口径）。 */
export const AUTO_RESUME_MAX_MS = 2 * 60 * 60 * 1000;

/** 仲裁器读写的目标计时器（端口）。全部惰性调用，不随渲染变化。 */
interface AutoSuspendPorts {
  /** 目标计时器此刻是否在运行。 */
  isRunning: () => boolean;
  /** 暂停目标计时器（首次挂起时调用一次）。 */
  pause: () => void;
  /** 续跑目标计时器（最后一个理由退出且判定允许时调用一次）。 */
  resume: () => void;
  /**
   * 控制纪元读取器：任一用户控制动作（开始 / 暂停 / 重置 / 停止 / 加时…）
   * 自增。首次挂起**之后**采样（暂停本身也是一次控制动作），续跑前比对；
   * 缺省恒 0 = 目标没有纪元语义（只看 `isRunning` 守卫）。
   */
  readEpoch?: () => number;
  /** 墙钟（测试注入固定时间）。缺省 `Date.now`。 */
  now?: () => number;
  /** 允许自动续跑的最长挂起时长；`<= 0` 表示不设上限。缺省 {@link AUTO_RESUME_MAX_MS}。 */
  maxSuspendMs?: number;
}

/** 阻断自动续跑的原因（`none` = 允许续跑）。 */
type AutoResumeBlock = "none" | "not-suspended" | "still-suspended" | "user-takeover" | "expired";

/** 「现在能不能自动续跑」的判定结果。 */
interface AutoResumeDecision {
  /** 是否允许自动续跑（等价于 `blockedBy === "none"`）。 */
  allowed: boolean;
  /** 阻断原因；`none` 表示放行。 */
  blockedBy: AutoResumeBlock;
}

/** {@link AutoSuspendArbiter.endAutoSuspend} 的结果：判定 + 是否真的续跑了。 */
interface AutoResumeOutcome extends AutoResumeDecision {
  /** 是否执行了续跑动作（判定允许且目标当时未在运行）。 */
  resumed: boolean;
}

/** 仲裁器状态快照（测试与调试用）。 */
interface AutoSuspendSnapshot {
  /** 当前仍挂着的理由（按登记顺序）。 */
  reasons: AutoSuspendReason[];
  /** 是否有理由挂着。 */
  suspended: boolean;
  /** 首次挂起的墙钟；0 = 未挂起。 */
  suspendedAt: number;
  /** 首次挂起后采样的控制纪元；0 = 未挂起。 */
  epochAtSuspend: number;
  /** 此刻是否已超出最长挂起窗口。 */
  expired: boolean;
}

/** 自动挂起仲裁器：一个目标计时器一份（游戏 / 空闲对同一目标共享同一份）。 */
export interface AutoSuspendArbiter {
  /**
   * 登记一个挂起理由。
   *
   * @param reason - 挂起理由。
   * @returns 本次是否执行了暂停（`true` = 首次挂起且目标在运行）。
   */
  beginAutoSuspend(reason: AutoSuspendReason): boolean;
  /**
   * 注销一个挂起理由；理由集合空了才判定并（允许时）续跑。
   *
   * @param reason - 退出的理由。
   * @returns 判定结果 + 是否真的续跑。
   */
  endAutoSuspend(reason: AutoSuspendReason): AutoResumeOutcome;
  /** 丢弃全部挂起状态，不产生任何暂停 / 续跑（测试隔离、目标被销毁时用）。 */
  resetAutoSuspend(): void;
  /** 不改变状态地判定「此刻若最后一个理由退出，是否允许续跑」。 */
  autoResumeDecision(): AutoResumeDecision;
  /** 当前状态快照。 */
  snapshot(): AutoSuspendSnapshot;
}

/**
 * 创建仲裁器。
 *
 * @param ports - 目标计时器的读写端口（见 {@link AutoSuspendPorts}）。
 * @returns 仲裁器实例；同一目标计时器必须共享**同一个**实例，理由集合才完整。
 */
export function createAutoSuspendArbiter(ports: AutoSuspendPorts): AutoSuspendArbiter {
  const readEpoch = ports.readEpoch ?? (() => 0);
  const now = ports.now ?? (() => Date.now());
  const maxSuspendMs = ports.maxSuspendMs ?? AUTO_RESUME_MAX_MS;
  const reasons = new Set<AutoSuspendReason>();
  /** 首次挂起的墙钟；0 = 未挂起。 */
  let suspendedAt = 0;
  /** 首次挂起后采样的控制纪元。 */
  let epochAtSuspend = 0;

  const expiredAt = (t: number): boolean => maxSuspendMs > 0 && suspendedAt > 0 && t - suspendedAt > maxSuspendMs;

  const clearState = (): void => {
    reasons.clear();
    suspendedAt = 0;
    epochAtSuspend = 0;
  };

  /** 判定（只在「不再有理由挂着」或纯查询时使用）。 */
  const evaluate = (t: number): AutoResumeDecision => {
    if (suspendedAt === 0) return { allowed: false, blockedBy: "not-suspended" };
    // 纪元先于过期判定：用户接管是更具体的原因（哪怕同时已超时）。
    if (readEpoch() !== epochAtSuspend) return { allowed: false, blockedBy: "user-takeover" };
    if (expiredAt(t)) return { allowed: false, blockedBy: "expired" };
    return { allowed: true, blockedBy: "none" };
  };

  return {
    beginAutoSuspend(reason) {
      // 已有理由挂着：叠加来源只登记，绝不重复暂停（两个来源同时成立时
      // 各 toggle 一次会让计时器在被暂停后又「恢复」）。
      if (reasons.size > 0) {
        reasons.add(reason);
        return false;
      }
      // 目标没在跑就没什么可挂起的：此刻登记理由会让理由退出时凭空开一段
      // 新计时（用户此前手动暂停的段被「自动续跑」吃掉）。
      if (!ports.isRunning()) return false;
      reasons.add(reason);
      suspendedAt = now();
      ports.pause();
      // 采样必须在暂停之后：暂停本身是一次控制动作（会自增纪元）。
      epochAtSuspend = readEpoch();
      return true;
    },

    endAutoSuspend(reason) {
      if (!reasons.delete(reason)) {
        return {
          resumed: false,
          allowed: false,
          blockedBy: reasons.size > 0 ? "still-suspended" : "not-suspended"
        };
      }
      if (reasons.size > 0) return { resumed: false, allowed: false, blockedBy: "still-suspended" };
      const decision = evaluate(now());
      if (!decision.allowed) {
        clearState();
        return { resumed: false, ...decision };
      }
      // 用户可能已手动继续（那一刻本身会自增纪元，正常已被 user-takeover
      // 拦下；没有纪元的目标准看这道守卫）：运行中再 toggle 会把正在跑的
      // 计时反向暂停。
      const running = ports.isRunning();
      if (!running) ports.resume();
      clearState();
      return { resumed: !running, ...decision };
    },

    resetAutoSuspend() {
      clearState();
    },

    autoResumeDecision() {
      // 按「最具体的原因优先」回答：接管 / 过期是用户关心的实质结论，理由
      // 仍挂着只是时序事实（叠加来源时它会在下一拍消失）。
      if (suspendedAt === 0) return { allowed: false, blockedBy: "not-suspended" };
      if (readEpoch() !== epochAtSuspend) return { allowed: false, blockedBy: "user-takeover" };
      if (expiredAt(now())) return { allowed: false, blockedBy: "expired" };
      if (reasons.size > 0) return { allowed: false, blockedBy: "still-suspended" };
      return { allowed: true, blockedBy: "none" };
    },

    snapshot() {
      const t = now();
      return {
        reasons: [...reasons],
        suspended: reasons.size > 0,
        suspendedAt,
        epochAtSuspend,
        expired: expiredAt(t)
      };
    }
  };
}
