/**
 * 外部日程摄取的条目编辑器（docs/specs/schedule-ingest.md §5；待办镜像条目
 * 见 docs/specs/todoist-mirror.md §4）。
 *
 * 与课表 Excel 导入预览（TimetableImportPreview）同族：逐条勾选剔除、未识别
 * 条目如实列出、学期参数可改。差别只在条目形态——这里是 course / event /
 * deadline / task 四类混装，按类分组呈现，而不是课表的单表格。
 *
 * 纯受控组件：勾选集与学期参数由宿主（通知中心待确认卡）持有，本组件只负责
 * 渲染与回报改动；不碰存储、不提交。
 */
import { useMemo, type ReactNode } from "react";
import { CircleAlert, CalendarPlus, GraduationCap, ListChecks, ListTodo } from "lucide-react";
import { useT, type TranslateFn } from "../../i18n-lite";
import { useIncrementalList } from "../../lib/use-incremental-list";
import { DatePicker } from "../../components/DatePicker";
import { mondayOf, parseISODate, toISODate, type TimetableSession } from "../../widget/timetable";
import { findConflicts } from "../../widget/timetable-extras";
import { DAY_NAMES } from "../../widget/widgets/timetable-shared";
import type { CourseItem, IngestItem, RejectedItem, RejectReason } from "../../domain/schedule-ingest";

/** 编辑器状态：勾选剔除集（相对 `items` 下标）+ 用户改过的学期参数 +
 *  逐条「同步到 Todoist」勾选集。 */
export type IngestEditorState = {
  excluded: number[];
  semesterStart: string;
  totalWeeks: number;
  /** 外部投递通道的待办中，用户勾选要外发到 Todoist 的下标（相对 `items`）。
   *  内建镜像通道恒为空——远端权威，不往回推。 */
  syncToTodoist: number[];
};

/** ISO 带偏移 → 本地「MM-DD HH:mm」；解析失败原样返回。 */
function formatDueAt(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 单条条目的展示文本（按类拼接，空字段不占位）。 */
function itemParts(item: IngestItem, tr: TranslateFn): { title: string; meta: string } {
  if (item.kind === "course") {
    const section =
      item.startSection === item.endSection ? `${item.startSection}` : `${item.startSection}-${item.endSection}`;
    return {
      title: item.name,
      meta: [tr(`星期${DAY_NAMES[item.day - 1]}`), tr("第 {n} 节", { n: section }), item.weeksLabel, item.location]
        .filter(Boolean)
        .join(" · ")
    };
  }
  if (item.kind === "event") {
    const span = item.endTime ? `${item.startTime}-${item.endTime}` : item.startTime;
    return { title: item.title, meta: [item.date, span, item.location].filter(Boolean).join(" · ") };
  }
  if (item.kind === "task") {
    // 待办镜像条目：removed = 显式移除标记（标题前缀明示，避免误认成新增）；
    // all-day 截止（yyyy-mm-dd）原样展示，带时刻的走 formatDueAt。
    const due = /^\d{4}-\d{2}-\d{2}$/.test(item.dueAt) ? item.dueAt : formatDueAt(item.dueAt);
    const meta = [due, item.priority > 0 ? `P${item.priority}` : "", item.tags.join(", ")].filter(Boolean).join(" · ");
    return { title: item.removed ? `${tr("移除")}：${item.title}` : item.title, meta };
  }
  return { title: item.title, meta: formatDueAt(item.dueAt) };
}

export function IngestPlanEditor({
  items,
  rejected,
  state,
  onChange,
  canPushToTodoist = false
}: {
  items: IngestItem[];
  rejected: RejectedItem[];
  state: IngestEditorState;
  onChange: (patch: Partial<IngestEditorState>) => void;
  /** 外部投递通道 + 双闸放行时为 true——决定 task 行是否显示「同步到
   *  Todoist」勾选。镜像通道恒 false（远端权威，往回推会成环）。 */
  canPushToTodoist?: boolean;
}) {
  const tr = useT();
  const { excluded, semesterStart, totalWeeks, syncToTodoist } = state;

  /* R10-P3-10：1MB 级批次可含上万条目，此前一次性渲染全部行会卡死 UI；
     用仓库存量增量窗口（首屏 200、滚到底扩容），<=200 条时零介入。 */
  const indexed = useMemo(() => items.map((it, i) => ({ it, i })), [items]);
  const win = useIncrementalList(indexed, { initial: 200, step: 200 });

  const groups = useMemo(
    () => ({
      course: win.items.filter((r) => r.it.kind === "course"),
      event: win.items.filter((r) => r.it.kind === "event"),
      deadline: win.items.filter((r) => r.it.kind === "deadline"),
      task: win.items.filter((r) => r.it.kind === "task")
    }),
    [win.items]
  );
  /** 分组头计数用全量数组（窗口只影响已渲染行数）。 */
  const counts = useMemo(() => {
    const c = { course: 0, event: 0, deadline: 0, task: 0 };
    for (const it of items) c[it.kind]++;
    return c;
  }, [items]);
  const allSelected = excluded.length === 0;
  const hasCourses = counts.course > 0;
  /* R10-P3：非周一学期起点会在落盘窗被整批 rejected（域契约硬约束，与规格
     §4 一致）——前移到编辑器内联提示，用户不再白点「同意」后只看到一个 toast。 */
  const startDate = semesterStart ? parseISODate(semesterStart) : null;
  const startOk = !hasCourses || (startDate !== null && startDate.getDay() === 1);
  /* R10-P3-8：与同族 Excel 导入预览对齐的冲突计数——写入前可见叠课。 */
  const conflictCount = useMemo(() => {
    const sessions: TimetableSession[] = items
      .filter((it): it is CourseItem => it.kind === "course")
      .map((it, i) => ({
        id: `ingest-${i}`,
        name: it.name,
        rawName: it.name,
        day: it.day,
        startSection: it.startSection,
        endSection: it.endSection,
        weeks: it.weeks,
        weeksLabel: it.weeksLabel,
        location: it.location,
        teacher: it.teacher
      }));
    return findConflicts(sessions).length;
  }, [items]);
  const toggle = (i: number) =>
    onChange({ excluded: excluded.includes(i) ? excluded.filter((x) => x !== i) : [...excluded, i] });
  const toggleSync = (i: number) =>
    onChange({
      syncToTodoist: syncToTodoist.includes(i) ? syncToTodoist.filter((x) => x !== i) : [...syncToTodoist, i]
    });
  const allSync = items
    .map((it, i) => ({ it, i }))
    .filter(({ it, i }) => it.kind === "task" && !excluded.includes(i))
    .every(({ i }) => syncToTodoist.includes(i));
  const reasonLabel: Record<RejectReason, string> = {
    shape: tr("格式不符"),
    "unknown-field": tr("含未知字段"),
    date: tr("日期不合法"),
    range: tr("节次范围错误")
  };

  const groupTitle = (icon: ReactNode, label: string, n: number) => (
    <div className="ingest-group-head">
      {icon}
      <span>{label}</span>
      <span className="ingest-group-count">{n}</span>
    </div>
  );

  const renderRow = ({ it, i }: { it: IngestItem; i: number }) => {
    const { title, meta } = itemParts(it, tr);
    const on = !excluded.includes(i);
    /* 移除类条目不提供「同步到 Todoist」——本地行从未上过云，没有远端实体
       可谈；而「同步上去」对它毫无意义，反而会让人以为删了云端也会跟着删。 */
    const pushable = canPushToTodoist && it.kind === "task" && !it.removed && !it.tombstone;
    const pushed = pushable && syncToTodoist.includes(i);
    return (
      <div className={`ingest-row${on ? "" : " off"}`} key={i}>
        <span>
          <input
            type="checkbox"
            className="tt-pick-box"
            checked={on}
            onChange={() => toggle(i)}
            aria-label={tr("导入 {name}", { name: title })}
            data-interactive
          />
        </span>
        <span className="ingest-row-title" title={title}>
          {title}
        </span>
        <span className="ingest-row-meta">{meta}</span>
        {pushable && (
          <span className="ingest-row-push">
            <input
              type="checkbox"
              className="tt-pick-box"
              checked={pushed}
              onChange={() => toggleSync(i)}
              aria-label={tr("同步到 Todoist：{name}", { name: title })}
              data-interactive
            />
            <span className="ingest-row-push-label">{tr("同步到 Todoist")}</span>
          </span>
        )}
      </div>
    );
  };

  return (
    <div className="ingest-edit">
      {hasCourses && (
        <div className="tt-preview-form">
          <label className="tt-field">
            <span>{tr("第一周周一")}</span>
            <DatePicker
              value={semesterStart}
              onChange={(v) => {
                /* 与课表导入 / 设置页同口径：拦空串 + 取所在周周一。 */
                const d = parseISODate(v);
                if (d) onChange({ semesterStart: toISODate(mondayOf(d)) });
              }}
              ariaLabel={tr("第一周周一")}
            />
            {!startOk && <em className="tt-field-hint warn">{tr("必须是周一")}</em>}
          </label>
          <label className="tt-field">
            <span>{tr("总周数")}</span>
            <input
              type="number"
              min={1}
              max={60}
              value={totalWeeks}
              onChange={(e) => onChange({ totalWeeks: Math.max(1, Math.min(60, Number(e.target.value) || 1)) })}
              data-interactive
            />
          </label>
          <em className="tt-field-hint warn">{tr("将覆盖当前课表")}</em>
          {conflictCount > 0 && (
            <span className="tt-preview-conflict">
              <CircleAlert size={11} /> {tr("存在 {n} 处时间冲突").replace("{n}", String(conflictCount))}
            </span>
          )}
        </div>
      )}

      <div className="ingest-body" ref={win.scrollRef}>
        <div className="ingest-row head">
          <span>
            <input
              type="checkbox"
              className="tt-pick-box"
              checked={allSelected}
              onChange={() => onChange({ excluded: allSelected ? items.map((_, i) => i) : [] })}
              aria-label={tr("全选")}
              data-interactive
            />
          </span>
          <span>{tr("导入")}</span>
        </div>
        {groups.course.length > 0 && (
          <>
            {groupTitle(<GraduationCap size={12} />, tr("课程"), counts.course)}
            {groups.course.map(renderRow)}
          </>
        )}
        {groups.event.length > 0 && (
          <>
            {groupTitle(<CalendarPlus size={12} />, tr("日程"), counts.event)}
            {groups.event.map(renderRow)}
          </>
        )}
        {groups.deadline.length > 0 && (
          <>
            {groupTitle(<ListTodo size={12} />, tr("截止日期"), counts.deadline)}
            {groups.deadline.map(renderRow)}
          </>
        )}
        {groups.task.length > 0 && (
          <>
            <div className="ingest-group-head">
              <ListChecks size={12} />
              <span>{tr("待办")}</span>
              <span className="ingest-group-count">{counts.task}</span>
              {canPushToTodoist && (
                <label className="ingest-group-push-all">
                  <input
                    type="checkbox"
                    className="tt-pick-box"
                    checked={allSync}
                    onChange={() =>
                      onChange({
                        syncToTodoist: allSync
                          ? []
                          : items
                              .map((it, i) => (it.kind === "task" && !it.removed && !it.tombstone ? i : -1))
                              .filter((i) => i >= 0)
                      })
                    }
                    aria-label={tr("全部待办同步到 Todoist")}
                    data-interactive
                  />
                  <span>{tr("全部待办同步到 Todoist")}</span>
                </label>
              )}
            </div>
            {groups.task.map(renderRow)}
          </>
        )}
        {win.hasMore && (
          <div className="tt-preview-more">
            <button type="button" onClick={win.loadMore} data-interactive>
              {tr("加载更多（还有 {n} 条）", { n: win.remaining })}
            </button>
          </div>
        )}
      </div>

      {rejected.length > 0 && (
        <div className="tt-preview-skipped">
          <div className="tt-preview-skipped-head">
            <CircleAlert size={11} /> {tr("跳过 {n} 条未识别内容", { n: rejected.length })}
          </div>
          {rejected.slice(0, 8).map((r) => (
            <div className="tt-preview-skipped-row" key={r.index}>
              <span className="tt-preview-skipped-at">{tr("第 {n} 条", { n: r.index + 1 })}</span>
              <span className="tt-preview-skipped-why">{reasonLabel[r.reason]}</span>
              <span className="tt-preview-skipped-text" title={r.detail}>
                {r.kind}
              </span>
            </div>
          ))}
          {rejected.length > 8 && (
            <div className="tt-preview-more">{tr("还有 {n} 条未展示").replace("{n}", String(rejected.length - 8))}</div>
          )}
        </div>
      )}
    </div>
  );
}
