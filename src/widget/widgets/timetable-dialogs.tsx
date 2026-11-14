/**
 * 课表导入预览与课程编辑弹层（从 TimetableWidget 拆出的共享弹层组件）。
 * 预览弹层展示解析出的课程/冲突/未识别行；编辑弹层增改单条课程的
 * 名称/教师/地点/周次/节次。
 */
import { useMemo, useState } from "react";
import { CircleAlert, Trash2 } from "lucide-react";
import {
  formatWeeks,
  mondayOf,
  parseISODate,
  parseWeeksLabel,
  toISODate,
  TT_PALETTE,
  type TimetableSession
} from "../timetable";
import { findConflicts } from "../timetable-extras";
import { useT } from "../../i18n-lite";
import { DAY_NAMES, dialogKeyDown, type Preview } from "./timetable-shared";
import { DatePicker } from "../../components/DatePicker";
import { WidgetSelect } from "../../components/WidgetSelect";

/* ------------------------------------------------------------------ */
/* 导入预览：解析结果 + 学期设置，确认后写入                             */
/* ------------------------------------------------------------------ */

/** 节次上界：与 sanitizeTimetableData / parseSectionBand 的 ≤30 对齐
 *  （F4-15：编辑器此前用未钳制的开始节推结束节，能写出 >30 的节次）。 */
const MAX_SECTION_NO = 30;

export function TimetableImportPreview({
  preview,
  closing,
  onChange,
  onCancel,
  onConfirm
}: {
  preview: Preview;
  closing: boolean;
  onChange: (p: Preview) => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const tr = useT();
  const shown = preview.sessions.slice(0, 60);
  const selected = preview.sessions.filter((s) => !preview.excluded.includes(s.id));
  const allSelected = preview.excluded.length === 0;
  /* 导入前先看到冲突规模：重复选课/叠课在预览阶段就能被发现，不必等
     写入后回周视图找红框。取消勾选会实时改变冲突数——剔掉叠课中的一门，
     冲突随之消失，取舍的效果直接可见。 */
  const conflictCount = useMemo(() => findConflicts(selected).length, [selected]);
  const toggle = (id: string) =>
    onChange({
      ...preview,
      excluded: preview.excluded.includes(id) ? preview.excluded.filter((x) => x !== id) : [...preview.excluded, id]
    });
  const reasonLabel = {
    noise: tr("非课表内容"),
    unparsed: tr("无法解析"),
    incomplete: tr("缺星期或节次"),
    duplicate: tr("重复条目")
  };
  return (
    <div
      className={`tt-preview-overlay${closing ? " closing" : ""}`}
      role="dialog"
      aria-modal="true"
      onKeyDown={(e) => dialogKeyDown(e, onCancel)}
    >
      <div className={`tt-preview${closing ? " closing" : ""}`}>
        <div className="tt-preview-title">
          {tr("解析结果")} · {preview.mode === "grid" ? tr("网格式") : tr("清单式")}
          <span className="tt-preview-count">
            {tr("共 {n} 条，已选 {m} 条", { n: preview.sessions.length, m: selected.length })}
          </span>
          {conflictCount > 0 && (
            <span className="tt-preview-conflict">
              <CircleAlert size={11} /> {tr("存在 {n} 处时间冲突").replace("{n}", String(conflictCount))}
            </span>
          )}
        </div>
        <div className="tt-preview-form">
          <label className="tt-field">
            <span>{tr("第一周周一")}</span>
            <DatePicker
              value={preview.semesterStart ?? ""}
              onChange={(v) => {
                /* R10-P3：清除按钮会发空串、选周中会静默偏移——拦空串并统一
                   「取所选日期所在周的周一」（与组件内弹层 / 设置页同口径）。 */
                const d = parseISODate(v);
                if (!d) return;
                onChange({
                  ...preview,
                  semesterStart: toISODate(mondayOf(d)),
                  inferred: { ...preview.inferred, semesterStart: false }
                });
              }}
              ariaLabel={tr("第一周周一")}
              /* 初始焦点落进弹层：容器 onKeyDown 的 Esc 关闭只有焦点在内才收得到，
                 与课程编辑弹层（首字段 autoFocus）一致。 */
              autoFocus
            />
            {preview.inferred.semesterStart && <em className="tt-field-hint warn">{tr("按本周推断，请确认")}</em>}
          </label>
          <label className="tt-field">
            <span>{tr("总周数")}</span>
            <input
              type="number"
              min={1}
              max={60}
              value={preview.totalWeeks}
              onChange={(e) =>
                onChange({
                  ...preview,
                  totalWeeks: Math.max(1, Math.min(60, Number(e.target.value) || 1)),
                  inferred: { ...preview.inferred, totalWeeks: false }
                })
              }
              data-interactive
            />
            {preview.inferred.totalWeeks && <em className="tt-field-hint warn">{tr("按课程周次推断，请确认")}</em>}
          </label>
        </div>
        <div className="tt-preview-table">
          <div className="tt-preview-row head pick">
            <span>
              <input
                type="checkbox"
                className="tt-pick-box"
                checked={allSelected}
                onChange={() =>
                  onChange({ ...preview, excluded: allSelected ? preview.sessions.map((s) => s.id) : [] })
                }
                aria-label={tr("全选")}
                data-interactive
              />
            </span>
            <span>{tr("课程")}</span>
            <span>{tr("星期")}</span>
            <span>{tr("节次")}</span>
            <span>{tr("周次")}</span>
            <span>{tr("地点")}</span>
            <span>{tr("教师")}</span>
          </div>
          <div className="tt-preview-scroll">
            {shown.map((s) => {
              const on = !preview.excluded.includes(s.id);
              return (
                <div className={`tt-preview-row pick${on ? "" : " off"}`} key={s.id}>
                  <span>
                    <input
                      type="checkbox"
                      className="tt-pick-box"
                      checked={on}
                      onChange={() => toggle(s.id)}
                      aria-label={tr("导入 {name}", { name: s.name })}
                      data-interactive
                    />
                  </span>
                  <span title={s.rawName || s.name}>{s.name}</span>
                  <span>{tr(`星期${DAY_NAMES[s.day - 1]}`)}</span>
                  <span>{s.startSection === s.endSection ? s.startSection : `${s.startSection}-${s.endSection}`}</span>
                  <span>{s.weeksLabel || tr("全程")}</span>
                  <span>{s.location || "—"}</span>
                  <span>{s.teacher || "—"}</span>
                </div>
              );
            })}
            {preview.sessions.length > shown.length && (
              <div className="tt-preview-more">
                {tr("还有 {n} 条未展示").replace("{n}", String(preview.sessions.length - shown.length))}
              </div>
            )}
          </div>
        </div>
        {preview.skipped.length > 0 && (
          <div className="tt-preview-skipped">
            <div className="tt-preview-skipped-head">
              <CircleAlert size={11} /> {tr("跳过 {n} 行未识别内容", { n: preview.skipped.length })}
            </div>
            {preview.skipped.slice(0, 8).map((r, i) => (
              <div className="tt-preview-skipped-row" key={`${r.row ?? "dup"}-${r.reason}-${i}`}>
                <span className="tt-preview-skipped-at">
                  {r.row
                    ? tr("第 {n} 行", { n: r.row })
                    : r.count && r.count > 1
                      ? tr("重复 {n} 次", { n: r.count })
                      : tr("重复条目")}
                </span>
                <span className="tt-preview-skipped-why">{reasonLabel[r.reason]}</span>
                <span className="tt-preview-skipped-text" title={r.text}>
                  {r.text}
                </span>
              </div>
            ))}
            {preview.skipped.length > 8 && (
              <div className="tt-preview-more">
                {tr("还有 {n} 条未展示").replace("{n}", String(preview.skipped.length - 8))}
              </div>
            )}
          </div>
        )}
        <div className="tt-preview-actions">
          <button className="tt-preview-cancel" onClick={onCancel} data-interactive>
            {tr("取消")}
          </button>
          <button className="tt-preview-ok" onClick={onConfirm} disabled={!selected.length} data-interactive>
            {tr("确认导入")}
          </button>
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* 课程编辑弹层：手动新增 / 编辑单门课                                  */
/* ------------------------------------------------------------------ */

export function TimetableSessionEditor({
  session,
  confirmDelete,
  closing,
  onSave,
  onDelete,
  onCancel
}: {
  session: TimetableSession | null;
  confirmDelete: boolean;
  closing: boolean;
  onSave: (draft: Omit<TimetableSession, "id">) => void | Promise<void>;
  onDelete: () => void;
  onCancel: () => void;
}) {
  const tr = useT();
  const [name, setName] = useState(session?.name ?? "");
  const [day, setDay] = useState(session?.day ?? 1);
  const [startSection, setStartSection] = useState(session?.startSection ?? 1);
  const [endSection, setEndSection] = useState(session?.endSection ?? 2);
  const [weeksText, setWeeksText] = useState(session?.weeksLabel ?? "");
  const [location, setLocation] = useState(session?.location ?? "");
  const [teacher, setTeacher] = useState(session?.teacher ?? "");
  /* W-020 颜色自定义：空 = 按课程名自动配色。 */
  const [color, setColor] = useState(session?.colorOverride ?? "");
  const [error, setError] = useState("");
  /* 周次输入实时回显：parseWeeksLabel 对非法片段静默丢弃，不回显的话
     「1-16周(单)」这类写错形态会悄悄退化成每周都上。 */
  const parsedWeeks = useMemo(() => parseWeeksLabel(weeksText), [weeksText]);

  const save = () => {
    const n = name.trim();
    if (!n) {
      setError(tr("请输入课程名称"));
      return;
    }
    if (endSection < startSection) {
      setError(tr("结束节次不能小于开始节次"));
      return;
    }
    const weeks = parseWeeksLabel(weeksText);
    /* F4-15：endSection 的下界此前用**未钳制**的 startSection 推（`Math.max(startSection,
       Math.min(30, endSection))`）——输入 40/40 时落盘 start=30、end=40，超出 30 节
       上界，内存/落盘/重载三处口径不一致（重载才被 sanitize 钳回）。先钳开始节，
       再用它当下界。 */
    const startClamped = Math.max(1, Math.min(MAX_SECTION_NO, startSection));
    const endClamped = Math.max(startClamped, Math.min(MAX_SECTION_NO, endSection));
    void onSave({
      name: n,
      rawName: n,
      day,
      startSection: startClamped,
      endSection: endClamped,
      weeks,
      weeksLabel: weeksText.trim(),
      location: location.trim(),
      teacher: teacher.trim(),
      colorOverride: color || undefined
    });
  };

  const isNew = !session;
  return (
    <div
      className={`tt-preview-overlay${closing ? " closing" : ""}`}
      role="dialog"
      aria-modal="true"
      onKeyDown={(e) => dialogKeyDown(e, onCancel)}
    >
      <div className={`tt-preview tt-session-editor${closing ? " closing" : ""}`}>
        <div className="tt-preview-title">{isNew ? tr("新建课程") : tr("编辑课程")}</div>
        <div className="tt-session-form">
          <label className="tt-field" style={{ flex: "1 1 100%" }}>
            <span>{tr("课程名称")}</span>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={tr("请输入课程名称")}
              autoFocus
              data-interactive
            />
          </label>
          <label className="tt-field">
            <span>{tr("星期")}</span>
            <WidgetSelect
              value={String(day)}
              onChange={(v) => setDay(Number(v))}
              options={DAY_NAMES.map((d, i) => ({ value: String(i + 1), label: tr(`星期${d}`) }))}
              ariaLabel={tr("星期")}
              align="left"
            />
          </label>
          <label className="tt-field">
            <span>{tr("开始节次")}</span>
            <input
              type="number"
              min={1}
              max={30}
              value={startSection}
              onChange={(e) => setStartSection(Number(e.target.value) || 1)}
              data-interactive
            />
          </label>
          <label className="tt-field">
            <span>{tr("结束节次")}</span>
            <input
              type="number"
              min={1}
              max={30}
              value={endSection}
              onChange={(e) => setEndSection(Number(e.target.value) || 1)}
              data-interactive
            />
          </label>
          <label className="tt-field" style={{ flex: "1 1 100%" }}>
            <span>{tr("周次（如 1-16 或 1-8,10-16周）")}</span>
            <input
              type="text"
              value={weeksText}
              placeholder="1-16"
              onChange={(e) => setWeeksText(e.target.value)}
              data-interactive
            />
            {weeksText.trim() && parsedWeeks.length === 0 ? (
              <em className="tt-field-hint warn">{tr("周次无法识别，将按每周显示")}</em>
            ) : parsedWeeks.length ? (
              <em className="tt-field-hint">{tr("将生效于 {w}").replace("{w}", formatWeeks(parsedWeeks))}</em>
            ) : null}
          </label>
          <label className="tt-field" style={{ flex: "1 1 100%" }}>
            <span>{tr("地点")}</span>
            <input type="text" value={location} onChange={(e) => setLocation(e.target.value)} data-interactive />
          </label>
          <label className="tt-field" style={{ flex: "1 1 100%" }}>
            <span>{tr("教师")}</span>
            <input type="text" value={teacher} onChange={(e) => setTeacher(e.target.value)} data-interactive />
          </label>
          <div className="tt-field" style={{ flex: "1 1 100%" }}>
            <span>{tr("颜色")}</span>
            <div className="tt-color-palette">
              <button
                className={`tt-color-dot auto${color === "" ? " active" : ""}`}
                onClick={() => setColor("")}
                title={tr("自动（按课程名）")}
                data-interactive
              />
              {TT_PALETTE.map(([c1]) => (
                <button
                  key={c1}
                  className={`tt-color-dot${color === c1 ? " active" : ""}`}
                  style={{ background: c1 }}
                  onClick={() => setColor(c1)}
                  data-interactive
                />
              ))}
            </div>
          </div>
        </div>
        {error && (
          <div className="tt-error">
            <CircleAlert size={12} /> {error}
          </div>
        )}
        <div className="tt-preview-actions tt-session-actions">
          <div style={{ flex: 1, display: "flex", gap: 8 }}>
            {!isNew && (
              <button
                className={`tt-preview-cancel${confirmDelete ? " danger" : ""}`}
                onClick={onDelete}
                data-interactive
                title={confirmDelete ? tr("再次点击确认删除") : tr("删除课程")}
              >
                <Trash2 size={13} /> {confirmDelete ? tr("再次点击确认删除") : tr("删除课程")}
              </button>
            )}
          </div>
          <button className="tt-preview-cancel" onClick={onCancel} data-interactive>
            {tr("取消")}
          </button>
          <button className="tt-preview-ok" onClick={save} data-interactive>
            {tr("保存课程")}
          </button>
        </div>
      </div>
    </div>
  );
}
