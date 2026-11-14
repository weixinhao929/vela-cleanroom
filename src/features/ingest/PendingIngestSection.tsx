/**
 * 通知中心「待确认的外部日程」区（docs/specs/schedule-ingest.md §5）。
 *
 * Agent 投递的草稿在这里当一条待确认消息出现：改不改都行，点「同意」才写入本地，
 * 点「不同意」整批丢弃。为什么不弹模态框——桌面层是沉底 + 点击穿透窗口，
 * 模态层画在里面既看不见也点不到（实机验证过）；通知中心本就是「来了条消息」
 * 的既有去处，交互与留档同处一地。
 *
 * 清单必须主动拉（`list_pending_ingest_plans`）而不是只等 `ingest:plan`：
 * 草稿到达的那一刻通知中心很可能压根没开，事件无人接收就永远看不到待确认项。
 * 事件只在窗口开着时用来即时刷新。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CalendarClock, CloudUpload, TriangleAlert } from "lucide-react";
import { pushAppToast } from "../../components/ToastHost";
import { useT } from "../../i18n-lite";
import { useTauriEvent } from "../../lib/use-tauri-event";
import { useSettingsStore } from "../../store/settings-store";
import { parseISODate } from "../../widget/timetable";
import { INGEST_PLAN_EVENT, isBuiltinIngestSource, type IngestPlanPayload } from "../../domain/schedule-ingest";
import { IngestPlanEditor, type IngestEditorState } from "./IngestPlanEditor";
import {
  acceptPlan,
  declinePlan,
  isIngestTimeout,
  listPendingPlans,
  rejectPlan,
  rememberResolved,
  type PendingPlan
} from "./pending-ingest";

/** 外发双闸的**当前**放行状态（与 ingest-writer::ingestPushAllowed 同口径）。
 *  这里读的是实时 store，抽成函数是为了在渲染期直接取值并随设置变化重算。 */
function ingestPushAllowedNow(): boolean {
  const n = useSettingsStore.getState().notifications;
  return n.ingestPushToTodoist && n.todoistPushEnabled;
}

/** 一条待确认草稿的卡片：来源 + 摘要 + 同意 / 不同意 + 可展开的条目编辑。 */
function PendingIngestCard({ plan, onResolve }: { plan: PendingPlan; onResolve: (planId: string) => void }) {
  const tr = useT();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [state, setState] = useState<IngestEditorState>(() => ({
    excluded: [],
    semesterStart: plan.plan?.timetable?.semesterStart ?? "",
    totalWeeks: plan.plan?.timetable?.totalWeeks ?? 16,
    syncToTodoist: []
  }));

  const hasCourses = plan.items.some((i) => i.kind === "course");
  /* R10-P3：非周一学期起点会被落盘窗整批 rejected——同意按钮同口径禁用。 */
  const semDate = state.semesterStart ? parseISODate(state.semesterStart) : null;
  const semesterOk = !hasCourses || (semDate !== null && semDate.getDay() === 1);
  const selected = plan.items.length - state.excluded.length;
  /* 批次级校验失败 / 全条被拒：没有可写内容，只给「不同意」。 */
  const blocked = plan.error !== "" || plan.items.length === 0;
  const patch = (p: Partial<IngestEditorState>) => setState((s) => ({ ...s, ...p }));

  /* 通道与外发双闸（判定口径与 ingest-writer 一致，此处只用于 UI 呈现）：
     内建镜像通道（source==="todoist"）是 Vela 自家轮询，远端权威、绝不外发；
     外部投递通道的待办是「用户委托创建的新任务」，双闸放行才允许勾选同步。 */
  const mirrorChannel = isBuiltinIngestSource(plan.payload.source);
  const pushAllowed = !mirrorChannel && ingestPushAllowedNow();
  /* 默认态跟随外发闸：闸开着就预勾上（用户开这个开关本身就是意图），
     但仍逐条可见、可取消——不替用户做决定，只是给个合理默认。 */
  const [pushTouched, setPushTouched] = useState(false);
  const effectiveSync = useMemo(
    () =>
      pushTouched
        ? state.syncToTodoist
        : plan.items
            .map((it, i) => (it.kind === "task" && !it.removed && !it.tombstone ? i : -1))
            .filter((i) => i >= 0),
    [pushTouched, state.syncToTodoist, plan.items]
  );
  const syncCount = plan.items.filter(
    (it, i) => it.kind === "task" && !it.removed && !it.tombstone && effectiveSync.includes(i)
  ).length;
  const pushCount = syncCount > 0 && pushAllowed ? syncCount : 0;

  const patchPush = (p: Partial<IngestEditorState>) => {
    setPushTouched(true);
    patch(p);
  };

  /* P1 警示：删除类条目。落盘侧已改走不回传的 `deleteMirrorRow`（根治），
     此处补告知层——用户点「同意」前必须知道这批会动数据。 */
  const removedCount = plan.items.filter((i) => i.kind === "task" && (i.removed || i.tombstone)).length;
  const risk = removedCount > 0;

  const accept = async () => {
    if (busy) return;
    setBusy(true);
    try {
      /* 下标要换算：编辑器与 acceptPlan 面对的都是**已剔除后**的 items，
         而 effectiveSync 是相对原始 items 的。漏换算会让用户勾的第 N 条
         同步到另一条去——这正是外发路径最不能出的错。
         先扫一遍建「原始下标 → 保留后下标」映射再过滤：不能在 filter
         回调里读 items.length（此刻还是旧长度，映射会整体错位）。 */
      const keptIdx: number[] = [];
      plan.items.forEach((_, i) => {
        if (!state.excluded.includes(i)) keptIdx.push(i);
      });
      const items = keptIdx.map((i) => plan.items[i]);
      const remap = new Map(keptIdx.map((orig, k) => [orig, k]));
      const syncSet = new Set(effectiveSync.map((i) => remap.get(i)).filter((k): k is number => k !== undefined));
      const timetable = hasCourses ? { semesterStart: state.semesterStart, totalWeeks: state.totalWeeks } : undefined;
      const r = await acceptPlan(plan.payload, items, timetable, syncSet);
      if (r.kind === "applied") {
        pushAppToast(
          pushCount > 0
            ? tr("已同意，正在写入本地（{n} 条同步到 Todoist）", { n: pushCount })
            : tr("已同意，正在写入本地"),
          "",
          "ok"
        );
        onResolve(plan.payload.planId);
      } else if (r.kind === "alreadyDone") {
        /* R10-P1-2/P2-12：多窗双点的第二窗 / 重投——批次早已处理，回放状态。 */
        pushAppToast(tr("该批次已被处理"), tr("状态：{status}", { status: r.status }), "info");
        onResolve(plan.payload.planId);
      } else if (r.kind === "unknown") {
        /* 计划已过期（TTL 到点 / 应用重启内存态丢失）：卡片移除，提示重投。 */
        pushAppToast(tr("该草稿已过期"), tr("请让来源重新投递"), "info");
        onResolve(plan.payload.planId);
      } else {
        /* 无小组件窗可落盘（桌面层未运行）：保留草稿，用户显示桌面层后可再点。 */
        pushAppToast(tr("外部日程导入失败"), tr("没有可写入的窗口，请先显示桌面小组件"), "error");
      }
    } catch (err) {
      /* FF-07：调用带 10s 超时，超时也走到这里——busy 在 finally 复位、草稿
         保留（未 onResolve），用户可直接再点；提示按「超时可重试 / 真失败」
         分开，避免把超时描述成不可恢复的导入失败。 */
      pushAppToast(tr("外部日程导入失败"), isIngestTimeout(err) ? tr("请稍后重试") : String(err), "error");
    } finally {
      setBusy(false);
    }
  };

  const decline = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await declinePlan(plan.payload);
      pushAppToast(tr("已拒绝该批外部日程"), "", "info");
      onResolve(plan.payload.planId);
    } catch (err) {
      pushAppToast(tr("外部日程导入失败"), isIngestTimeout(err) ? tr("请稍后重试") : String(err), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="nc-pending-card" data-interactive>
      <div className="nc-pending-top">
        <span className="nc-pending-src" title={plan.payload.source}>
          {tr("来自 {source}", { source: plan.payload.source })}
        </span>
        <span className="nc-pending-sum">{tr("共 {n} 条，已选 {m} 条", { n: plan.items.length, m: selected })}</span>
      </div>

      {blocked ? (
        <div className="nc-pending-err">{plan.error || tr("该批内容不符合格式，无法确认")}</div>
      ) : (
        open && (
          <IngestPlanEditor
            items={plan.items}
            rejected={plan.rejected}
            state={{ ...state, syncToTodoist: effectiveSync }}
            onChange={pushAllowed ? patchPush : patch}
            canPushToTodoist={pushAllowed}
          />
        )
      )}

      {risk && !blocked && (
        <div className="nc-pending-risk">
          <TriangleAlert size={12} />
          <span>{tr("这批含 {n} 条待办移除操作，会从本地移除对应待办。", { n: removedCount })}</span>
        </div>
      )}

      {pushCount > 0 && !blocked && (
        <div className="nc-pending-push">
          <CloudUpload size={12} />
          <span>{tr("其中 {n} 条待办会同时创建到你的 Todoist。", { n: pushCount })}</span>
        </div>
      )}

      <div className="nc-pending-acts">
        {!blocked && (
          <button className="nc-pending-edit" onClick={() => setOpen((v) => !v)} data-interactive>
            {open ? tr("收起") : tr("编辑")}
          </button>
        )}
        <button className="nc-pending-no" onClick={decline} disabled={busy} data-interactive>
          {tr("不同意")}
        </button>
        <button
          className="nc-pending-yes"
          onClick={accept}
          disabled={busy || blocked || selected === 0 || !semesterOk}
          data-interactive
        >
          {tr("同意")}
        </button>
      </div>
    </div>
  );
}

/** 待确认清单区（无待确认项时不渲染）。 */
export function PendingIngestSection() {
  const tr = useT();
  const [plans, setPlans] = useState<PendingPlan[]>([]);
  /* R10-P3：拉取失败要有可见反馈——旧实现只 console.error，用户收到
     「收到一批外部日程」toast 去通知中心却什么也看不到，也无从重试。 */
  const [listError, setListError] = useState(false);
  /* 已处置的 planId：写入/回执是异步的，Rust 侧计划还会短暂留在待确认态，
     重新拉取时按此过滤，避免卡片「点了又回来」。
     F8-09：只增不减会随处置次数缓慢泄漏，记入走上限（超限丢最早一条）。 */
  const resolved = useRef<Set<string>>(new Set());
  const alive = useRef(true);

  const refresh = useCallback(async () => {
    try {
      const list = await listPendingPlans();
      if (!alive.current) return;
      /* R10-P2-10：批次级非法的草稿按规格回执 rejected（不等用户处置）——
         旧实现 blocked 卡片只有「不同意」→ 回执 discarded，规格承诺的
         rejected 永不可达，外部 Agent 无法区分格式错与用户拒绝。 */
      const usable: PendingPlan[] = [];
      for (const p of list) {
        if (resolved.current.has(p.payload.planId)) continue;
        if (p.error !== "" || p.items.length === 0) {
          rememberResolved(resolved.current, p.payload.planId);
          void rejectPlan(p.payload, p.error || "全部条目未通过校验").catch((err) =>
            console.error("[ingest] 批次级拒绝回执失败", err)
          );
          continue;
        }
        usable.push(p);
      }
      setPlans(usable);
      setListError(false);
    } catch (err) {
      console.error("[ingest] 待确认清单拉取失败", err);
      if (alive.current) setListError(true);
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    void refresh();
    return () => {
      alive.current = false;
    };
  }, [refresh]);

  useTauriEvent<IngestPlanPayload>(INGEST_PLAN_EVENT, () => void refresh());

  if (plans.length === 0) {
    /* 无待确认项：正常情况下整区不渲染；拉取失败时渲染错误态 + 重试。 */
    if (!listError) return null;
    return (
      <div className="nc-pending">
        <div className="nc-pending-head">
          <CalendarClock size={13} />
          <span>{tr("待确认的外部日程")}</span>
        </div>
        <div className="nc-pending-err">
          {tr("草稿拉取失败")}
          <button className="nc-pending-edit" onClick={() => void refresh()} data-interactive>
            {tr("重试")}
          </button>
        </div>
      </div>
    );
  }

  const resolve = (planId: string) => {
    rememberResolved(resolved.current, planId);
    setPlans((list) => list.filter((p) => p.payload.planId !== planId));
  };

  return (
    <div className="nc-pending">
      <div className="nc-pending-head">
        <CalendarClock size={13} />
        <span>{tr("待确认的外部日程")}</span>
        <span className="nc-pending-count">{plans.length}</span>
      </div>
      {plans.map((p) => (
        <PendingIngestCard key={p.payload.planId} plan={p} onResolve={resolve} />
      ))}
    </div>
  );
}
