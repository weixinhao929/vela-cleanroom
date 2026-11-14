/**
 * 外部日程摄取的窗口侧宿主（docs/specs/schedule-ingest.md §5）。
 *
 * 单一消费窗口：只有主小组件窗（`App.tsx` 按 `usePrimaryWidgetWindow()` 挂载）
 * 承担两个职责——
 *  1. 草稿到达（`ingest:plan`）时弹一条「来了」toast，告诉用户去通知中心确认；
 *  2. 用户在通知中心点「同意」后，Rust 把最终条目定向投回本窗
 *     （`ingest:apply`），这里落盘并回执 `ingest:commit`。
 *
 * 为什么不弹模态框：桌面层是沉底 + 点击穿透窗口，模态层画在里面既看不见也
 * 点不到（实机验证过）。确认入口改到通知中心的待确认清单（`PendingIngestSection`），
 * 与「来了条消息」的既有去处合一。
 *
 * 为什么落盘只在这一个窗口：`course` 批次是**整表覆盖**语义，通知中心可能同时
 * 开在多块屏的窗口里，各窗自行落盘会互相覆盖同一份课表。故写者固定为主小组件窗
 * （Rust `emit_apply` 定向投递）。
 */
import { useEffect } from "react";
import { listen } from "@tauri-apps/api/event";
import { pushAppToast } from "../../components/ToastHost";
import { invoke, isTauri } from "../../lib/tauri";
import { t } from "../../i18n-lite";
import {
  INGEST_APPLY_EVENT,
  INGEST_PLAN_EVENT,
  applyPayloadToBatch,
  parseIngestBatch,
  type IngestApplyPayload,
  type IngestCommitStatus,
  type IngestPlanPayload
} from "../../domain/schedule-ingest";
import { applyIngestItems } from "./ingest-writer";

/** 回执给 Rust 的处置结果（schedule_ingest.rs::IngestOutcome 的字段子集）。
 *  R10-P2-13：走 commit_ingest_plan 命令面（带窗口身份，Rust 侧过信任闸），
 *  不再用 emit 事件面——后者不携带来源 label，任意 webview 可伪造。 */
async function sendCommit(body: {
  planId: string;
  batchId: string;
  status: IngestCommitStatus;
  written: number;
  skipped: number;
  error: string;
}): Promise<void> {
  try {
    await invoke("commit_ingest_plan", { payload: body });
  } catch (err) {
    console.error("[ingest] 回执发送失败", err);
  }
}

/** 已提示过「来了」的 planId（幂等重投会重发 ingest:plan，提示按 planId 去重）。
 *  R10-P3：加上限——模块级 Set 只增不减，Agent 频繁投递时缓慢泄漏；超限
 *  丢最早一条（该 planId 若真的重投，多弹一次「来了」可接受）。 */
const toastedPlans = new Set<string>();
const TOASTED_PLANS_CAP = 256;
function markToasted(planId: string): void {
  toastedPlans.add(planId);
  if (toastedPlans.size > TOASTED_PLANS_CAP) {
    const oldest = toastedPlans.values().next().value;
    if (oldest !== undefined) toastedPlans.delete(oldest);
  }
}

/**
 * 外部日程摄取的窗口侧宿主。
 *
 * FL-12 说明：本组件渲染 `null`（无任何界面文案），所有 `t()` 调用都在
 * `listen` 回调 / 异步落盘完成后执行——那是**事件时刻**，`t()` 现读 store
 * 拿到的就是当时语言，天然正确。改成 `useT()` 反而会把渲染期快照钉进闭包，
 * 除非把订阅重挂到语言依赖上（会制造监听空窗、丢事件），故保留 `t()`。
 */
export function ScheduleIngestHost() {
  useEffect(() => {
    if (!isTauri()) return;
    const unlisteners: (() => void)[] = [];
    let alive = true;
    const keep = (fn: () => void) => {
      if (alive) unlisteners.push(fn);
      else fn();
    };

    /* 草稿到达：只提示「去通知中心确认」，不弹窗、不落盘。清单刷新由各窗的
       PendingIngestSection 自己监听 `ingest:plan` 完成。
       同 batchId 重投（幂等复用）时 push_server 会重发本事件给错过首次 emit
       的窗口，按 planId 去重提示——重投不该重复弹「来了」。 */
    void listen<IngestPlanPayload>(INGEST_PLAN_EVENT, (e) => {
      const payload = e.payload;
      if (!payload || typeof payload.planId !== "string") return;
      if (toastedPlans.has(payload.planId)) return;
      markToasted(payload.planId);
      pushAppToast(t("收到一批外部日程"), t("在通知中心确认后写入本地，不同意则整批丢弃"), "info");
    })
      .then(keep)
      .catch((err: unknown) => console.error("[ingest] listen plan failed", err));

    /* 用户在通知中心确认后的最终条目：落盘 + 回执。载荷跨了一次 JSON 往返，
       仍按同一份 zod 契约复核（口径唯一）。
       applyIngestItems 为 async（task 分支 await 真实落库结果后才计数），回调
       保持同步签名、包一层自执 IIFE；体内 parse 为同步校验、apply 逐条捕获
       失败，不会产生未处理拒绝。 */
    void listen<IngestApplyPayload>(INGEST_APPLY_EVENT, (e) => {
      const payload = e.payload;
      if (!payload || typeof payload.planId !== "string" || typeof payload.batchId !== "string") return;
      void (async () => {
        const parsed = parseIngestBatch(applyPayloadToBatch(payload));
        if (!parsed.ok) {
          void sendCommit({
            planId: payload.planId,
            batchId: payload.batchId,
            status: "rejected",
            written: 0,
            skipped: 0,
            error: parsed.error
          });
          pushAppToast(t("外部日程导入失败"), parsed.error, "error");
          return;
        }
        const hasCourses = parsed.items.some((i) => i.kind === "course");
        const timetable = hasCourses ? parsed.plan.timetable : undefined;
        /* 用户逐条勾选的「同步到 Todoist」下标（跨窗口经 Rust 线协议透传）。
           落盘侧只管消费：外部投递通道下这些**新建**待办按新建口径外发 Create，
           内建镜像通道恒为空集（远端权威，往回推会成环）。
           下标相对 `items`——与确认卡剔除后的顺序一致，故直接传给 writer。 */
        const syncToTodoist = new Set(payload.syncToTodoist ?? []);
        const { written, skipped, error } = await applyIngestItems(
          parsed.items,
          timetable,
          new Set(),
          parsed.plan.source,
          parsed.plan.timezone,
          syncToTodoist
        );
        /* 回执只对「登记过的计划」有意义：确认门开时用户在通知中心同意，
           Rust 按 planId 释放计划并记录处置（供 /api/ingest/commit 轮询）。
           确认门关时 Todoist 轮询线程直投 apply，没有计划需要释放。
           P1-02：判据是 Rust 写进载荷的 `commitRequired`，**不是** `source`——
           两条通道的 source 都是 `todoist`，此前用 source 推断通道，把确认门
           路径也一起跳过回执，计划永久 Fresh、每轮重投同一批。 */
        if (payload.commitRequired) {
          void sendCommit({
            planId: payload.planId,
            batchId: payload.batchId,
            status: error ? "rejected" : "committed",
            written,
            skipped,
            error
          });
        }
        if (error) pushAppToast(t("外部日程导入失败"), error, "error");
        else pushAppToast(t("已导入 {n} 条，跳过 {m} 条", { n: written, m: skipped }), "", "ok");
      })();
    })
      .then(keep)
      .catch((err: unknown) => console.error("[ingest] listen apply failed", err));

    return () => {
      alive = false;
      for (const fn of unlisteners) fn();
    };
  }, []);

  return null;
}
