/**
 * DDL 多档提醒（四类提醒共用 primary 单驱动）。
 *
 * 驱动此前是 `DeadlinePanel` 的 useEffect（面板自己的 30s `useNow` 节拍）：
 * 面板不在画布上（换视图 / 收起 / 删除 / 懒加载未挂载）时提醒整体静默——与
 * 便签 / 课表 / 日历 / 习惯「App 级单驱动」的口径不一致。这里把纯扫描函数
 * `scanDeadlineTiers` 与周期调度一起搬到组件外：面板只负责展示与增删改，
 * 扫描由 `PrimarySchedulers` 挂载一份（D-1 单驱动原则）。
 *
 * 提醒语义与组件期一致：24h / 1h / 10min 各一次；按「剩余时间对应的最高档」
 * 一次性补发；跨窗档位标记（`markReminded`，localStorage 全窗共享）+ 模块级
 * in-flight / 失败退避（A-14）双通道防重；DND 由 `todoNotification` 内部处理
 * （本模块不额外加门，避免与组件期行为分叉）。
 */
import { startReminderLoop } from "../../lib/notify/reminder-loop";
import { todoNotification } from "../../lib/notifications";
import { markReminded } from "../../lib/remind-dedupe";
import { dayKeyOf } from "../../lib/use-now";
import { DDL_TIER_KEY_PREFIX as TIER_KEY_PREFIX, ddlTierKey } from "../../lib/storage-keys";
import { useAppStore } from "../../store/app-store";
import { t, type TranslateFn } from "../../i18n-lite";
import { loadWidgetConfig } from "../../widget/widget-config";
import { ALL_VIEWS, listLiveInstanceIdsOfType } from "../../widget/store/live-instances";
import { useWidgetStore } from "../../widget/widget-store";
import type { Deadline } from "../../domain/schemas";

/* W-046 多档提醒：24h / 1h / 10min 各提醒一次。 */
const REMINDER_TIERS = [
  { key: "24h", ms: 24 * 60 * 60 * 1000 },
  { key: "1h", ms: 60 * 60 * 1000 },
  { key: "10min", ms: 10 * 60 * 1000 }
] as const;

/** 一条 DDL 通知的最小载荷（与 `todoNotification` 的入参同形，便于测试注入）。 */
export type TierNotification = { overdue: boolean; title: string; body: string };

/** 多档提醒扫描的依赖面：除两张在途表与三个回调外不做任何副作用。 */
export type TierScanDeps = {
  /** 当前时刻（毫秒）。 */
  nowMs: number;
  /** 今天的 `YYYY-MM-DD`（去重键尾部 + 旧键清扫基准）。 */
  todayKey: string;
  /** 文案翻译（趋势同 `useT()`）。 */
  tr: TranslateFn;
  /** 持久化在途集合（`deadline.id`）——同一 id 同时只允许一次派发。 */
  inFlight: Set<string>;
  /** 失败退避到期时刻（`deadline.id` → 毫秒）。 */
  retryAt: Map<string, number>;
  /** 退避窗口长度（毫秒）。 */
  retryBackoffMs: number;
  /** 推进 `notifiedTiers`（store 写入，异步）。 */
  setTiers: (id: string, tiers: string[]) => Promise<void>;
  /** 跨窗档位去重标记；默认 localStorage 版，测试可注入。 */
  mark?: typeof markReminded;
  /** 通知面；默认系统通知，测试可注入。 */
  notify?: (n: TierNotification) => void;
};

/**
 * 扫描一轮多档提醒（24h / 1h / 10min），按「最高已到点档」一次性补发。
 *
 * FF-06：顺序必须是 **判在途/退避 → 抢跨窗标记 → 通知 → 推进 `notifiedTiers`**。
 * 旧顺序是「先 `markReminded`（写 localStorage）→ 再判在途早退」：早退那一拍
 * localStorage 已写、store 未推进，下一拍 `fresh` 恒空，但代码仍把档位写进
 * `notifiedTiers`——该档位在两条通道上都被判「已发」，之后永不再提醒。现在
 * 早退路径不写任何标记，下一拍照常派发。
 *
 * @param deadlines - 当前 DDL 列表（已完成项直接跳过）。
 * @param deps - 扫描环境（见 {@link TierScanDeps}）。
 * @returns 无（副作用经 `notify` / `setTiers` 回调与两张在途表发生）。
 */
export function scanDeadlineTiers(deadlines: readonly Deadline[], deps: TierScanDeps): void {
  const { nowMs, todayKey, tr, inFlight, retryAt, retryBackoffMs, setTiers } = deps;
  const mark = deps.mark ?? markReminded;
  const notify = deps.notify ?? todoNotification;
  deadlines.forEach((deadline) => {
    if (deadline.completed) return;
    const dueMs = new Date(deadline.dueAt).getTime();
    if (!Number.isFinite(dueMs)) return;
    const sent = deadline.notifiedTiers ?? [];
    const remaining = dueMs - nowMs;
    // 未发送且已到点的档位（tiers 由大到小：24h→1h→10min，末尾最具体）。
    const applicable = REMINDER_TIERS.filter((tier) => !sent.includes(tier.key) && remaining <= tier.ms);
    if (applicable.length === 0) return;
    // FF-06：在途/退避必须先于占标记——早退路径绝不写标记。
    if (inFlight.has(deadline.id)) return;
    if ((retryAt.get(deadline.id) ?? 0) > nowMs) return;
    // 跨窗在途标记：同窗/跨窗多个 DDL 组件读到同一份「未发档位」快照时各自
    // 派发一次通知。markReminded 写 localStorage（全窗共享）做档位级全局在途
    // 标记——只有抢到至少一个档位的实例发声；落库推进不受影响（另一实例
    // 失败时本实例仍会补写 store）。
    const fresh = applicable.filter((tier) =>
      mark(ddlTierKey(deadline.id, tier.key, todayKey), TIER_KEY_PREFIX, todayKey)
    );
    const late = remaining <= 0;
    const leftText =
      remaining > 60 * 60 * 1000
        ? `${Math.ceil(remaining / (60 * 60 * 1000))} ${tr("小时")}`
        : `${Math.max(1, Math.ceil(remaining / 60000))} ${tr("分钟")}`;
    if (fresh.length > 0) {
      notify({
        overdue: late,
        title: tr("DDL 即将到期"),
        body: `${deadline.title} · ${late ? tr("已到期") : `${tr("还有")} ${leftText}`}`
      });
    }
    // 一次推进到「剩余时间对应的最高档」：把所有已到点档位一并标记已发。
    const nextSent = [...sent, ...applicable.map((tier) => tier.key)];
    inFlight.add(deadline.id);
    void setTiers(deadline.id, nextSent)
      .then(() => {
        inFlight.delete(deadline.id);
        retryAt.delete(deadline.id);
      })
      .catch(() => {
        inFlight.delete(deadline.id);
        retryAt.set(deadline.id, nowMs + retryBackoffMs);
      });
  });
}

/* ------------------------------------------------------------------ */
/*  primary 单驱动                                                      */
/* ------------------------------------------------------------------ */

/** 扫描间隔（沿用组件期 `useNow` 的 30s 节拍）。 */
export const DEADLINE_REMINDER_SCAN_MS = 30_000;

/** 档位持久化失败后的退避窗口（A-14：杜绝「IPC 慢/失败 → 每 30s 连发」）。 */
const DEADLINE_TIER_RETRY_BACKOFF_MS = 60_000;

/** 在途集合：`deadline.id` → 已有一次派发未 settle。模块级 = 单驱动全局一份。 */
const tiersInFlight = new Set<string>();

/** 失败退避到期时刻：`deadline.id` → 毫秒。 */
const tiersRetryAt = new Map<string, number>();

/**
 * 「启用多档提醒」总开关：任一存活 DDL 实例开着即扫描。
 *
 * 开关住在实例配置里（`deadlines` schema 的 `multiTierRemind`，默认 true，
 * 设置页 `planner.tsx` 写入），而 DDL 数据是全局一份
 * （`useAppStore.deadlines`）——所以判据取「存活实例的并集」：画布上只要还有
 * 一个 DDL 面板没显式关掉，提醒照常。画布上一个 DDL 面板都没有时按默认（开）
 * 处理：数据仍在 store 里，提醒不该随面板挂载与否整体消失（本次收敛要修的
 * 正是这个）。
 *
 * 存活口径复用 `live-instances` 的唯一判据（跨视图布局 ∪ 在途布局快照，用途
 * `remind`：回收站里的实例仍算存活，与其余三类提醒同口径）。
 *
 * @returns true = 本轮应当扫描。
 */
export function deadlineTierRemindEnabled(): boolean {
  const ids = listLiveInstanceIdsOfType(useWidgetStore.getState(), ALL_VIEWS, "deadlines", "remind");
  if (ids.length === 0) return true;
  return ids.some((id) => loadWidgetConfig(id).multiTierRemind !== false);
}

/** 单轮扫描的可选注入面（仅测试用；生产走默认值）。 */
type DeadlineTickDeps = {
  /** DDL 列表；默认读 `useAppStore`。 */
  deadlines?: readonly Deadline[];
  /** 总开关；默认 {@link deadlineTierRemindEnabled}。 */
  enabled?: boolean;
  /** 通知面；默认系统通知 `todoNotification`。 */
  notify?: (n: TierNotification) => void;
  /** 跨窗档位标记；默认 localStorage 版 `markReminded`。 */
  mark?: typeof markReminded;
  /** 档位落库；默认 `useAppStore.setDeadlineTiers`。 */
  setTiers?: (id: string, tiers: string[]) => Promise<void>;
};

/**
 * 跑一轮 DDL 多档提醒扫描（调度器与测试共用同一入口）。
 *
 * @param now - 参照时刻（测试注入；默认当前时刻）。
 * @param over - 测试注入面（见 {@link DeadlineTickDeps}）。
 * @returns 本轮是否真正进入扫描（总开关关闭 / 无 DDL 时为 false）。
 */
export function runDeadlineReminderTick(now = new Date(), over: DeadlineTickDeps = {}): boolean {
  const enabled = over.enabled ?? deadlineTierRemindEnabled();
  if (!enabled) return false;
  const deadlines = over.deadlines ?? useAppStore.getState().deadlines;
  if (deadlines.length === 0) return false;
  scanDeadlineTiers(deadlines, {
    nowMs: now.getTime(),
    todayKey: dayKeyOf(now),
    tr: t,
    inFlight: tiersInFlight,
    retryAt: tiersRetryAt,
    retryBackoffMs: DEADLINE_TIER_RETRY_BACKOFF_MS,
    setTiers: over.setTiers ?? ((id, tiers) => useAppStore.getState().setDeadlineTiers(id, tiers)),
    mark: over.mark,
    notify: over.notify
  });
  return true;
}

/**
 * 启动周期扫描（`PrimarySchedulers` 挂载一次，仅 primary 渲染）。文档隐藏时
 * 跳过当轮（隐藏期 WebView2 会把定时器节流到 ≥1min，回来首轮立即补上），
 * 首轮立即扫描一次——启动 / 系统唤醒回来后不必空等一个 30s 周期才补发。
 *
 * @returns 停止函数（组件卸载 / 主窗销毁时调用）。
 */
export function startDeadlineReminderScheduler(): () => void {
  /* R2-9 记录一处**有意**的口径差异：本类不判 `shouldFireNow()`——DDL 到点
     被视为不可推迟（与其「24h/1h/10min 多档补发」的设计同源）。其余三类在
     勿扰期停发并留待下一轮。若产品要统一，改这一处即可，别在各扫描函数里
     各自加 DND 判断。 */
  /* R2-9：节拍 / 隐藏门 / 首轮补扫统一走 startReminderLoop。 */
  return startReminderLoop({ scan: runDeadlineReminderTick, everyMs: DEADLINE_REMINDER_SCAN_MS });
}
