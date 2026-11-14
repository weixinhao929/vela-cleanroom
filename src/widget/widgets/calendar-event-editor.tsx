/**
 * 日历事件编辑弹层（从 CalendarWidget 拆出的共享弹层组件）：
 * 文本/起止时间/重复（每天/每周/每月/每月 + 间隔 + 终止日）/地点/备注/颜色/
 * 提醒的增改表单，键盘可达（Esc 关闭、Enter 提交——form 内任意输入框生效）。
 *
 * 交互形态（2026-10 窄卡重构）：
 * - 自研 TimeField（时/分两位数字输入 + 冒号），替代原生 <input type="time">
 *   ——原生控件的时钟图标与 "--:--" 占位在 320px 卡片内折行且风格不统一；
 * - 「全天」分段开关：全天态隐藏时间行，改显「持续至」结束日（多日全天事件）；
 * - 时间行与文本行分两行，窄宽度下不再互相挤压；添加态常驻取消按钮。
 */
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Check, ChevronDown, Plus, X } from "lucide-react";
import { useT } from "../../i18n-lite";
import {
  EVENT_COLORS,
  FIXED_STEP_REPEATS,
  MAX_REPEAT_EVERY,
  REMIND_CHOICES,
  type CalendarEvent,
  type CalendarRepeat
} from "./calendar-shared";
import { REPEAT_BASE } from "./calendar/constants";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 编辑器重复选项顺序（常用在前，中式规则在后）。 */
const REPEAT_ORDER: CalendarRepeat[] = [
  "none",
  "daily",
  "workday",
  "weekly",
  "monthly",
  "monthEnd",
  "yearly",
  "lunarYearly",
  "ebbinghaus"
];

/** "HH:MM" → ["HH","MM"]；空值返回 ["",""]。 */
function splitHM(v: string): [string, string] {
  const m = /^(\d{1,2}):(\d{2})$/.exec(v.trim());
  return m ? [m[1].padStart(2, "0"), m[2]] : ["", ""];
}

/** 原始输入 → 两位规范值（越界钳到 max）；空串保持空。 */
function normPart(raw: string, max: number): string {
  if (raw === "") return "";
  return String(Math.min(max, Number(raw))).padStart(2, "0");
}

/** 「HH:MM」→ 当天分钟数；非法返回 null。 */
function hmToMin(v: string): number | null {
  const m = /^(\d{2}):(\d{2})$/.exec(v);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/** 当天分钟数 → 「HH:MM」（钳在 00:00–23:59）。 */
function minToHm(total: number): string {
  const t = Math.max(0, Math.min(24 * 60 - 1, total));
  return `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;
}

/**
 * 两段数字时间输入（时/分）。
 * 旧实现的缺陷：键入第一位就立刻补零成两位（"1"→"01"），maxLength=2 把
 * 输入框占满，第二位数字被浏览器直接拒收——表现为「数字输不进去」。
 * 现口径：聚焦编辑期间保留原始数字（不补零），失焦才规范化；
 * - 时：首位 3–9 不可能有十位，直接成立并跳到分；两位输满跳到分；
 * - 只填时、分留空 → 按整点（HH:00）回传；时清空 → 整体清空；
 * - 「:」「.」「空格」从时跳到分；分为空时 Backspace 退回时；
 * - ↑↓ 微调（时 ±1h、分 ±15min，跨小时进位）。
 */
function TimeField({
  value,
  onChange,
  hourAria,
  minuteAria,
  title
}: {
  value: string;
  onChange: (v: string) => void;
  hourAria: string;
  minuteAria: string;
  title: string;
}) {
  const init = splitHM(value);
  const [hv, setHv] = useState(init[0]);
  const [mv, setMv] = useState(init[1]);
  const hourRef = useRef<HTMLInputElement>(null);
  const minRef = useRef<HTMLInputElement>(null);
  /* 最近一次由本组件回传的值：外部同步时跳过自己的回声，避免编辑中途
     被规范化值覆盖（如键入 "1" 回传后又被同步成 "01"）。 */
  const emitted = useRef(value);
  useEffect(() => {
    if (value === emitted.current) return;
    emitted.current = value;
    const [nh, nm] = splitHM(value);
    setHv(nh);
    setMv(nm);
  }, [value]);

  const emit = (rawH: string, rawM: string) => {
    // 时为空 → 未设置（不保留旧值，否则清空后提交仍带着旧时刻）。
    const next = rawH === "" ? "" : `${normPart(rawH, 23)}:${normPart(rawM, 59) || "00"}`;
    if (next === emitted.current) return;
    emitted.current = next;
    onChange(next);
  };

  const onHour = (raw: string) => {
    const d = raw.replace(/\D/g, "").slice(0, 2);
    setHv(d);
    emit(d, mv);
    if (d.length === 2 || (d.length === 1 && Number(d) >= 3)) {
      minRef.current?.focus();
    }
  };

  const onMin = (raw: string) => {
    const d = raw.replace(/\D/g, "").slice(0, 2);
    setMv(d);
    emit(hv, d);
  };

  const step = (target: "h" | "m", delta: number) => {
    const base = Number(hv || 0) * 60 + Number(mv || 0);
    const next = minToHm(base + delta);
    const [nh, nm] = splitHM(next);
    setHv(nh);
    setMv(nm);
    emitted.current = next;
    onChange(next);
    (target === "h" ? hourRef : minRef).current?.select();
  };

  const arrows = (target: "h" | "m") => (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      const unit = target === "h" ? 60 : 15;
      step(target, e.key === "ArrowUp" ? unit : -unit);
      return true;
    }
    return false;
  };

  return (
    <span className="widget-cal-timef" title={title} aria-label={title}>
      <input
        ref={hourRef}
        value={hv}
        inputMode="numeric"
        maxLength={2}
        aria-label={hourAria}
        data-interactive
        onChange={(e) => onHour(e.target.value)}
        onKeyDown={(e) => {
          if (arrows("h")(e)) return;
          if (e.key === ":" || e.key === "." || e.key === " ") {
            e.preventDefault();
            minRef.current?.focus();
          }
        }}
        onFocus={(e) => e.target.select()}
        onBlur={() => setHv((h) => normPart(h, 23))}
        placeholder="--"
      />
      <i aria-hidden="true">:</i>
      <input
        ref={minRef}
        value={mv}
        inputMode="numeric"
        maxLength={2}
        aria-label={minuteAria}
        data-interactive
        onChange={(e) => onMin(e.target.value)}
        onKeyDown={(e) => {
          if (arrows("m")(e)) return;
          if (e.key === "Backspace" && mv === "") {
            e.preventDefault();
            hourRef.current?.focus();
          }
        }}
        onFocus={(e) => e.target.select()}
        onBlur={() => setMv((m) => (m === "" && hv !== "" ? "00" : normPart(m, 59)))}
        placeholder="--"
      />
    </span>
  );
}

export function CalendarEventEditor({
  editing,
  presetTime,
  presetEndTime,
  anchorDate,
  focusNonce = 0,
  onSave,
  onCancel
}: {
  editing: CalendarEvent | null;
  /** 时间轴空白快速创建的预填时刻（仅添加模式；key 变化触发重挂载生效）。 */
  presetTime?: string;
  /** 时间轴框选创建的预填结束时刻（与 presetTime 同生命周期）。 */
  presetEndTime?: string;
  /** 锚点日期键（YYYY-MM-DD）：终止日/结束日输入的 min 约束。 */
  anchorDate?: string;
  /** 外部 ＋ 按钮的聚焦信号（自增；变化时聚焦标题输入框）。 */
  focusNonce?: number;
  onSave: (draft: CalendarEvent, scope: "series" | "once") => void;
  onCancel: () => void;
}) {
  const tr = useT();
  const [text, setText] = useState(editing?.text ?? "");
  /* 有时间 = 定时事件；无时间 = 全天。编辑旧事件按其 time 判定，快速创建
     预填了时刻即为定时态。 */
  const [timed, setTimed] = useState(!!editing?.time || !!presetTime);
  const [time, setTime] = useState(editing?.time ?? presetTime ?? "");
  const [endTime, setEndTime] = useState(editing?.endTime ?? (presetTime ? (presetEndTime ?? "") : ""));
  const [color, setColor] = useState(editing?.color ?? "");
  const [repeat, setRepeat] = useState<CalendarEvent["repeat"]>(editing?.repeat ?? "none");
  const [repeatEvery, setRepeatEvery] = useState(editing?.repeatEvery ?? 1);
  const [repeatUntil, setRepeatUntil] = useState(editing?.repeatUntil ?? "");
  const [endDate, setEndDate] = useState(editing?.endDate ?? "");
  const [remind, setRemind] = useState(editing?.remind ?? 0);
  const [location, setLocation] = useState(editing?.location ?? "");
  const [note, setNote] = useState(editing?.note ?? "");
  const [countdown, setCountdown] = useState(editing?.countdown === true);
  /* 编辑重复事件时的修改范围：整个系列（默认）/ 仅此日（系列分裂）。 */
  const [scope, setScope] = useState<"series" | "once">("series");
  const hasAdvanced =
    !!editing &&
    (!!editing.color ||
      editing.repeat !== "none" ||
      editing.remind > 0 ||
      !!editing.location ||
      !!editing.note ||
      !!editing.endTime ||
      !!editing.endDate ||
      !!editing.countdown);
  const [open, setOpen] = useState(hasAdvanced || !!presetTime);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editing) inputRef.current?.focus();
    else if (presetTime) {
      // 快速创建：预填了时刻，直接聚焦文本框。
      inputRef.current?.focus();
    }
  }, [editing, presetTime]);

  /* 外部 ＋ 按钮（日详情头部）：聚焦常驻添加行的标题框。 */
  useEffect(() => {
    if (focusNonce > 0 && !editing) inputRef.current?.focus();
  }, [focusNonce, editing]);

  const submit = () => {
    const t = text.trim();
    if (!t) return;
    // 结束时间无效（早于开始/格式坏）时按未设置处理（展示层回退默认时长）。
    // ZW-7：开始时间为空时结束一并置空——内存态不携带孤儿 endTime（读侧
    // normalizeCalendarEvent 同条件剥离，两头口径一致，重载后表单值不凭空消失）。
    const validEnd = timed && time && /^\d{2}:\d{2}$/.test(endTime) && endTime > time ? endTime : "";
    // 多日跨度仅属于「全天 + 不重复」；其余形态一律不带 endDate。
    const validEndDate =
      !timed && repeat === "none" && DATE_RE.test(endDate) && (!anchorDate || endDate >= anchorDate) ? endDate : "";
    onSave(
      {
        id: editing?.id ?? crypto.randomUUID(),
        text: t,
        time: timed && /^\d{2}:\d{2}$/.test(time) ? time : "",
        endTime: validEnd,
        color,
        repeat,
        repeatEvery:
          repeat !== "none" && !FIXED_STEP_REPEATS.includes(repeat)
            ? Math.min(MAX_REPEAT_EVERY, Math.max(1, Math.floor(repeatEvery) || 1))
            : 1,
        repeatUntil: repeat !== "none" && DATE_RE.test(repeatUntil) ? repeatUntil : "",
        endDate: validEndDate,
        // 降为不重复时旧例外/终止日一并清空（脏数据防护）。
        excepted: repeat !== "none" ? (editing?.excepted ?? []) : [],
        remind,
        location: location.trim(),
        note: note.trim(),
        // 完成态由勾选按钮维护，编辑表单不改；重复规则变了旧完成记录对不上，清空。
        doneOn: editing && editing.repeat === repeat ? (editing.doneOn ?? []) : [],
        countdown
      },
      scope
    );
    if (!editing) {
      setText("");
      setTime("");
      setEndTime("");
      setColor("");
      setRepeat("none");
      setRepeatEvery(1);
      setRepeatUntil("");
      setEndDate("");
      setRemind(0);
      setLocation("");
      setNote("");
      setCountdown(false);
      setOpen(false);
      setScope("series");
    }
  };

  const everyUnit = repeat === "none" ? "" : tr(REPEAT_BASE[repeat][1] || "天");

  return (
    <div className={`widget-cal-pop-add${editing ? " editing" : ""}`}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        onKeyDown={(e) => {
          /* WD-5：兑现头注承诺的「Esc 关闭」——此前只有 Enter 提交（form
             原生），Esc 是死注释。Escape 在输入框/下拉任意焦点位都收起编辑器。
             R10-P3：IME 组合期 Esc 是取消候选词，不关闭编辑器（与 CalendarPicker
             同一口径，此前漏了 isComposing 守卫会误关并丢草稿）。 */
          if (e.key === "Escape" && !e.nativeEvent.isComposing) {
            e.preventDefault();
            onCancel();
          }
        }}
      >
        {/* 编辑重复事件：修改范围（整个系列 / 仅此日=系列分裂）。 */}
        {editing && editing.repeat !== "none" && (
          <div className="widget-cal-scope-row" aria-label={tr("修改范围")}>
            <button
              type="button"
              className={scope === "series" ? "active" : ""}
              onClick={() => setScope("series")}
              aria-pressed={scope === "series"}
              data-interactive
            >
              {tr("整个系列")}
            </button>
            <button
              type="button"
              className={scope === "once" ? "active" : ""}
              onClick={() => setScope("once")}
              aria-pressed={scope === "once"}
              data-interactive
            >
              {tr("仅此日")}
            </button>
          </div>
        )}
        {/* 时间行：起止时刻 + 全天开关（独占一行，窄宽下不折乱）。 */}
        <div className="widget-cal-pop-time-row">
          {timed ? (
            <>
              <TimeField
                value={time}
                onChange={(next) => {
                  /**/
                  const s0 = hmToMin(time);
                  const s1 = hmToMin(next);
                  const e0 = hmToMin(endTime);
                  if (s1 !== null && e0 !== null) {
                    const dur = s0 !== null && e0 > s0 ? e0 - s0 : 60;
                    setEndTime(minToHm(s1 + dur));
                  }
                  setTime(next);
                }}
                title={tr("开始时间（可选）")}
                hourAria={tr("开始小时")}
                minuteAria={tr("开始分钟")}
              />
              <span className="widget-cal-pop-add-sep">–</span>
              <TimeField
                value={endTime}
                onChange={setEndTime}
                title={tr("结束时间（可选）")}
                hourAria={tr("结束小时")}
                minuteAria={tr("结束分钟")}
              />
            </>
          ) : (
            /* 全天态：多日事件结束日（不重复时可设；锚点日为 min）。 */
            repeat === "none" && (
              <label className="widget-cal-adv-inline widget-cal-span-field">
                <span>{tr("持续至")}</span>
                <input
                  type="date"
                  value={endDate}
                  min={anchorDate}
                  onChange={(e) => setEndDate(e.target.value)}
                  aria-label={tr("多日事件结束日")}
                  data-interactive
                />
                {endDate && (
                  <button
                    type="button"
                    className="widget-cal-adv-clear"
                    aria-label={tr("清除结束日")}
                    onClick={() => setEndDate("")}
                    data-interactive
                  >
                    <X size={11} />
                  </button>
                )}
              </label>
            )
          )}
          <button
            type="button"
            className={`widget-cal-allday-toggle${timed ? "" : " active"}`}
            onClick={() => {
              setTimed((v) => !v);
              if (timed) {
                // 切到全天：清空时刻与孤儿结束时刻。
                setTime("");
                setEndTime("");
              } else {
                // 切回定时：多日结束日不再适用。
                setEndDate("");
              }
            }}
            aria-pressed={!timed}
            data-interactive
          >
            {tr("全天")}
          </button>
        </div>
        {/* 文本行：标题 + 高级开关 + 提交/取消。 */}
        <div className="widget-cal-pop-add-row">
          <input
            ref={inputRef}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={editing ? tr("修改事件…") : tr("添加事件…")}
            data-interactive
          />
          <button
            type="button"
            className="widget-cal-adv-toggle"
            onClick={() => setOpen((v) => !v)}
            aria-label={tr("更多选项")}
            aria-expanded={open}
            title={tr("更多选项")}
            data-interactive
          >
            <ChevronDown size={13} className={open ? "open" : ""} />
          </button>
          {editing ? (
            <>
              <button type="submit" aria-label={tr("保存")} title={tr("保存")} data-interactive>
                <Check size={14} />
              </button>
              <button type="button" onClick={onCancel} aria-label={tr("取消")} title={tr("取消")} data-interactive>
                <X size={14} />
              </button>
            </>
          ) : (
            <>
              <button type="submit" aria-label={tr("添加")} title={tr("添加")} data-interactive>
                <Plus size={14} />
              </button>
              <button
                type="button"
                onClick={onCancel}
                aria-label={tr("取消")}
                title={tr("取消")}
                className="widget-cal-add-cancel"
                data-interactive
              >
                <X size={14} />
              </button>
            </>
          )}
        </div>
        {/* 高级区常驻挂载 + grid-rows 折叠；inert 收起时不可聚焦。 */}
        <div className={`widget-cal-pop-adv-wrap${open ? " open" : ""}`} inert={!open}>
          <div className="widget-cal-pop-adv-clip">
            <div className="widget-cal-pop-adv">
              <span className="widget-cal-adv-label">{tr("颜色")}</span>
              <div className="widget-cal-adv-colors">
                {EVENT_COLORS.map((c) => (
                  <button
                    type="button"
                    key={c || "auto"}
                    className={color === c ? "active" : ""}
                    style={c ? { background: c } : undefined}
                    onClick={() => setColor(c)}
                    aria-label={c || tr("默认")}
                    data-interactive
                  />
                ))}
              </div>
              <span className="widget-cal-adv-label">{tr("重复")}</span>
              <div className="widget-cal-adv-seg">
                {REPEAT_ORDER.map((r) => (
                  <button
                    type="button"
                    key={r}
                    className={repeat === r ? "active" : ""}
                    onClick={() => setRepeat(r)}
                    title={r === "ebbinghaus" ? tr("第 0/1/2/4/7/15/30 天复习") : undefined}
                    data-interactive
                  >
                    {tr(r === "none" ? "不重复" : REPEAT_BASE[r][0])}
                  </button>
                ))}
              </div>
              {repeat !== "none" && (
                <div className="widget-cal-adv-repeat-extra">
                  {!FIXED_STEP_REPEATS.includes(repeat) && (
                    <label className="widget-cal-adv-inline">
                      <span>{tr("每")}</span>
                      <input
                        type="number"
                        min={1}
                        max={MAX_REPEAT_EVERY}
                        value={repeatEvery}
                        onChange={(e) => setRepeatEvery(Number(e.target.value))}
                        data-interactive
                      />
                      <span>{everyUnit}</span>
                    </label>
                  )}
                  <label className="widget-cal-adv-inline">
                    <span>{tr("直到")}</span>
                    <input
                      type="date"
                      value={repeatUntil}
                      // 终止日不得早于锚点日（否则事件在所有日期静默消失——
                      // 数据层另有读入防护，这里挡住源头）。
                      min={anchorDate}
                      onChange={(e) => setRepeatUntil(e.target.value)}
                      data-interactive
                    />
                    {repeatUntil && (
                      <button type="button" className="widget-cal-adv-clear" onClick={() => setRepeatUntil("")}>
                        <X size={11} />
                      </button>
                    )}
                  </label>
                </div>
              )}
              <span className="widget-cal-adv-label">{tr("提醒")}</span>
              <div className="widget-cal-adv-seg">
                {REMIND_CHOICES.map((m) => (
                  <button
                    type="button"
                    key={m}
                    className={remind === m ? "active" : ""}
                    onClick={() => setRemind(m)}
                    data-interactive
                  >
                    {m === 0 ? tr("无") : tr("{n} 分钟前").replace("{n}", String(m))}
                  </button>
                ))}
              </div>
              <span className="widget-cal-adv-label">{tr("地点")}</span>
              <input
                className="widget-cal-adv-input"
                value={location}
                onChange={(e) => setLocation(e.target.value)}
                placeholder={tr("地点（可选）")}
                data-interactive
              />
              <span className="widget-cal-adv-label">{tr("备注")}</span>
              <input
                className="widget-cal-adv-input"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder={tr("备注（可选）")}
                data-interactive
              />
              <span className="widget-cal-adv-label">{tr("倒数日")}</span>
              <div className="widget-cal-adv-seg">
                <button
                  type="button"
                  className={countdown ? "active" : ""}
                  onClick={() => setCountdown((v) => !v)}
                  aria-pressed={countdown}
                  title={tr("在日历底部显示「还有 N 天」")}
                  data-interactive
                >
                  {countdown ? tr("已开启") : tr("关闭")}
                </button>
              </div>
            </div>
          </div>
        </div>
      </form>
    </div>
  );
}
