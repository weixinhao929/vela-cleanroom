/**/
import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { Plus, Trash2 } from "lucide-react";
import { useSliderDraft } from "../../../lib/use-slider-draft";
import { SettingRow } from "../../../components/ui/settings-row";
/* P3-44：文本草稿与 notes.tsx 共用一份实现（含卸载兜底）。 */
import { useTextDraft } from "../../../lib/use-text-draft";
import { useDelayedUnmount } from "../../../lib/anim";
import { animDurations } from "../../../lib/durations";
import { useSettingsStore } from "../../../store/settings-store";
import type { FocusMode } from "../../../store/settings-store";
import { useAppStore } from "../../../store/app-store";
import { ADVANCE_GATES, DIAL_THEMES, type PomodoroConfig, type PomodoroDialTheme } from "../../../domain/pomodoro";
import {
  AUTOMATION_ACTION_KINDS,
  AUTOMATION_EVENT_NAMES,
  validateCondition,
  type AutomationAction,
  type AutomationActionKind,
  type AutomationRule
} from "../../../domain/automation";
import { useT } from "../../../i18n-lite";
import type { WidgetConfig } from "../../../widget/widget-config";
import type { WidgetConfigFieldProps } from "../widget-configs";
import { DatePicker, Dropdown, Segmented, SettingToggleRow, Stepper, SectionTitle } from "../shared";
import { ROW_POMODORO_AUTOMATION, ROW_POMODORO_DAILY_GOAL, ROW_POMODORO_GOAL_MODE } from "../settings-rows";
import {
  DEFAULT_SECTION_TIMES,
  activeProfileIdOf,
  addMinutesToTime,
  loadProfiles,
  mondayOf,
  parseISODate,
  parseTimeList,
  profilesWrite,
  sanitizeTimetableData,
  toISODate,
  type TimetableSemesterPatch
} from "../../../widget/timetable";
import { M3Slider as Slider } from "../../../components/ui/M3Slider";

/**/

const EVENT_LABELS: Record<string, string> = {
  "focus-start": "开始专注",
  "break-start": "开始休息",
  pause: "暂停",
  resume: "恢复计时",
  stop: "停止计时",
  "focus-finish": "完成专注",
  "break-finish": "完成休息",
  interrupt: "记录中断",
  skip: "跳过阶段"
};

const ACTION_LABELS: Record<AutomationActionKind, string> = {
  open: "打开应用或网址",
  notify: "发送通知",
  "toggle-layer": "切换小组件层",
  "show-desktop": "回到桌面",
  "task-view": "任务视图",
  lock: "锁定电脑"
};

const ACTION_KIND_OPTIONS = AUTOMATION_ACTION_KINDS.map((k) => ({ id: k, label: ACTION_LABELS[k] }));

/** P0-1：「打开应用或网址」切入瞬间的占位 target——normalizeActions 对空
 *  target 的 open 动作当场剥除（automation.ts「open 无目标 = 恒失败动作，
 *  不入库」），若该规则只有这一个动作，整条规则会被静默删除；先写一个能
 *  通过 sanitize 的非空占位保命，UI 对占位/空 target 标红提示。 */
const OPEN_TARGET_PLACEHOLDER = "https://";

/** 非法草稿的最小红边（本文件无现成 invalid 输入样式，CSS 不在本轮改动
 *  面，内联复用 --danger 令牌，与 .auto-cond-error 同色源）。 */
const INVALID_INPUT_STYLE = { borderColor: "var(--danger, #ef4444)" } as const;

/** P2-1：逐键全量落盘的文本输入改本地草稿——输入期只进草稿，blur / Enter
 *  提交、Esc 还原；valid 返回 false 时不落库（草稿保留、调用方标红）。
 *  外部持久值变化且不在编辑态时自动重同步草稿（如其它窗口改写后回填）。
 *  P3-44：实现已抽到 `lib/use-text-draft`（与 notes.tsx 共用，含卸载兜底）。 */

/** 单条动作的编辑行：类型下拉 + 按类型的参数输入。 */
function AutomationActionRow({
  action,
  onChange,
  onRemove
}: {
  action: AutomationAction;
  onChange: (next: AutomationAction) => void;
  onRemove: () => void;
}) {
  const tr = useT();
  /* P0-1 + P2-1：三个参数输入都走草稿，blur / Enter 提交、Esc 还原。
     open 的 target 切入时是占位值 https://（防 normalizeActions 剥动作），
     占位/清空视为未填：标红且不落库，输入合法值后恢复。 */
  const target = useTextDraft(
    action.target ?? "",
    (v) => onChange({ ...action, target: v }),
    (v) => {
      const t = v.trim();
      return t !== "" && t !== OPEN_TARGET_PLACEHOLDER;
    }
  );
  const title = useTextDraft(action.title ?? "", (v) => onChange({ ...action, title: v }));
  const body = useTextDraft(action.body ?? "", (v) => onChange({ ...action, body: v }));
  return (
    <div className="auto-action-row">
      <Dropdown<AutomationActionKind>
        value={action.kind}
        options={ACTION_KIND_OPTIONS}
        onChange={(kind) =>
          onChange({
            kind,
            ...(kind === "open" ? { target: OPEN_TARGET_PLACEHOLDER } : { title: "", body: "" })
          })
        }
      />
      {action.kind === "open" && (
        <input
          className="tm-text-input"
          {...target.inputProps}
          placeholder={tr("路径或 https://…")}
          aria-invalid={target.invalid || undefined}
          style={target.invalid ? INVALID_INPUT_STYLE : undefined}
          data-interactive
        />
      )}
      {action.kind === "notify" && (
        <>
          <input className="tm-text-input" {...title.inputProps} placeholder={tr("通知标题")} data-interactive />
          <input className="tm-text-input" {...body.inputProps} placeholder={tr("通知正文")} data-interactive />
        </>
      )}
      <button
        type="button"
        className="auto-action-remove"
        onClick={onRemove}
        aria-label={tr("删除动作")}
        title={tr("删除动作")}
      >
        <Trash2 size={13} />
      </button>
    </div>
  );
}

/** 一组动作（事件模式 / 条件模式的进入或退出动作集）。 */
function AutomationActionsEditor({
  label,
  actions,
  onChange
}: {
  label: string;
  actions: AutomationAction[];
  onChange: (next: AutomationAction[]) => void;
}) {
  const tr = useT();
  /* C-12：行 key 用会话级稳定 id（ref 按位对齐）——下标 key 在删除中段行
     时让后续行继承前一行身份，Dropdown 的 open 态会串行。id 不入领域类型
     （normalizeActions 白名单字段，即使意外持久化也会被剥掉）。编辑是逐行
     不可变更新，逐位对齐即与数据同步；外部整表替换（换配置/重置）按长度
     截齐补齐，那种重排本来就该整表重挂。 */
  const idsRef = useRef<string[]>([]);
  const seqRef = useRef(0);
  const ids = idsRef.current;
  if (ids.length > actions.length) ids.length = actions.length;
  while (ids.length < actions.length) ids.push(`act-${++seqRef.current}`);
  return (
    <div className="auto-actions">
      <span className="auto-actions-label">{label}</span>
      {actions.map((a, i) => (
        <AutomationActionRow
          key={ids[i]}
          action={a}
          onChange={(next) => onChange(actions.map((x, j) => (j === i ? next : x)))}
          onRemove={() => {
            ids.splice(i, 1);
            onChange(actions.filter((_, j) => j !== i));
          }}
        />
      ))}
      <button
        type="button"
        className="auto-actions-add"
        onClick={() => onChange([...actions, { kind: "notify", title: "", body: "" }])}
        disabled={actions.length >= 8}
      >
        <Plus size={12} />
        {tr("添加动作")}
      </button>
    </div>
  );
}

/** 单条规则卡片：名称/开关/触发方式（事件多选或条件表达式）/动作集。 */
function AutomationRuleCard({
  rule,
  onChange,
  onRemove
}: {
  rule: AutomationRule;
  onChange: (next: AutomationRule) => void;
  onRemove: () => void;
}) {
  const tr = useT();
  // 闭包内属性窄化会失效（rule.trigger 在回调里回到联合类型），提取局部别名。
  const eventNames = rule.trigger.type === "events" ? rule.trigger.events : [];
  const condValue = rule.trigger.type === "condition" ? rule.trigger.condition : "";
  const procValue = rule.trigger.type === "process" ? rule.trigger.process : undefined;
  /* P2-5 + P2-1：条件输入走草稿——输入期不落库（此前逐键写回，非法中间态
     会被 normalize 整条吞掉），blur / Enter 且合法才提交，非法保持草稿 +
     标红；外部 rule.trigger.condition 变化且不在编辑态时重同步草稿。
     重同步只认非空外部值：触发方式切到 events 后条件字段缺席不算外部
     改写，草稿保留，切回条件模式（condCandidate）复用，不因往返丢输入。 */
  const [condDraft, setCondDraft] = useState(condValue);
  const condEditingRef = useRef(false);
  const condCommittedRef = useRef(condValue);
  const condValid = condDraft.trim() !== "" && !validateCondition(condDraft);
  useEffect(() => {
    condCommittedRef.current = condValue;
    if (!condEditingRef.current && condValue) setCondDraft(condValue);
  }, [condValue]);
  const settleCond = (revert: boolean) => {
    condEditingRef.current = false;
    if (revert) {
      condCommittedRef.current = condValue;
      setCondDraft(condValue);
    } else if (condValid && condDraft !== condCommittedRef.current) {
      condCommittedRef.current = condDraft;
      onChange({ ...rule, trigger: { type: "condition", condition: condDraft } });
    }
  };
  const condError = condDraft.trim() ? validateCondition(condDraft) : null;
  /* P0-2：切 condition 时草稿合法才带上，否则写默认占位条件兜底
     （normalize 对无可解析条件的规则按整条丢弃处理）。 */
  const condCandidate = condValid ? condDraft : "state == focus";
  /* P2-1：规则名输入期只进草稿，blur / Enter 提交、Esc 还原。 */
  const name = useTextDraft(rule.name, (v) => onChange({ ...rule, name: v }));
  return (
    <div className="auto-rule">
      <div className="auto-rule-head">
        <input className="tm-text-input" {...name.inputProps} placeholder={tr("规则名称")} data-interactive />
        <label className="auto-rule-enabled" title={tr("启用该规则")}>
          <input
            type="checkbox"
            checked={rule.enabled}
            onChange={(e) => onChange({ ...rule, enabled: e.target.checked })}
            aria-label={tr("启用该规则")}
          />
        </label>
        <button
          type="button"
          className="auto-action-remove"
          onClick={onRemove}
          aria-label={tr("删除规则")}
          title={tr("删除规则")}
        >
          <Trash2 size={13} />
        </button>
      </div>
      <SettingRow
        title={tr("触发方式")}
        desc={tr("事件 = 每次发生时执行；条件 = 进入/退出时分别执行；进程 = 指定进程启动/退出时执行")}
      >
        <Segmented
          value={rule.trigger.type}
          options={[
            { id: "events", label: tr("事件") },
            { id: "condition", label: tr("条件") },
            { id: "process", label: tr("进程") }
          ]}
          onChange={(v) =>
            onChange(
              /* P0-2：切回 events 时若离开过 events 模式（eventNames 恒为
                 []），写默认占位事件，否则 normalize 按「事件为空」丢弃整条
                 规则；切 condition 时草稿非法则写默认占位条件（condCandidate
                 已兜底）。 */
              v === "events"
                ? { ...rule, trigger: { type: "events", events: eventNames.length ? eventNames : ["focus-start"] } }
                : v === "process"
                  ? {
                      ...rule,
                      trigger: {
                        type: "process",
                        process: procValue ?? { name: "cargo.exe", event: "exit" }
                      }
                    }
                  : { ...rule, trigger: { type: "condition", condition: condCandidate } }
            )
          }
        />
      </SettingRow>
      {rule.trigger.type === "events" ? (
        <div className="auto-events">
          {AUTOMATION_EVENT_NAMES.map((name) => {
            const on = eventNames.includes(name);
            return (
              <button
                key={name}
                type="button"
                className={`auto-event-chip${on ? " on" : ""}`}
                aria-pressed={on}
                onClick={() =>
                  onChange({
                    ...rule,
                    trigger: {
                      type: "events",
                      events: on ? eventNames.filter((e) => e !== name) : [...eventNames, name]
                    }
                  })
                }
              >
                {tr(EVENT_LABELS[name])}
              </button>
            );
          })}
        </div>
      ) : rule.trigger.type === "process" ? (
        <>
          {/**/}
          <div className="auto-cond">
            <input
              className="tm-text-input"
              value={procValue?.name ?? ""}
              onChange={(e) =>
                onChange({
                  ...rule,
                  trigger: {
                    type: "process",
                    process: { name: e.target.value, event: procValue?.event ?? "exit" }
                  }
                })
              }
              placeholder={tr("进程名，如 cargo.exe 或 *.exe（支持 * 和 ? 通配）")}
              data-interactive
            />
          </div>
          <SettingRow title={tr("触发时机")} desc={tr("轮询检测（约 5 秒一拍）；已在运行的进程不算启动")}>
            <Segmented
              value={procValue?.event ?? "exit"}
              options={[
                { id: "start", label: tr("启动时") },
                { id: "exit", label: tr("退出时") }
              ]}
              onChange={(v) =>
                onChange({
                  ...rule,
                  trigger: {
                    type: "process",
                    process: { name: procValue?.name ?? "cargo.exe", event: v === "start" ? "start" : "exit" }
                  }
                })
              }
            />
          </SettingRow>
          <AutomationActionsEditor
            label={tr("执行动作")}
            actions={rule.actions}
            onChange={(actions) => onChange({ ...rule, actions })}
          />
        </>
      ) : (
        <>
          <div className="auto-cond">
            <input
              className="tm-text-input"
              value={condDraft}
              onChange={(e) => {
                condEditingRef.current = true;
                setCondDraft(e.target.value);
              }}
              onBlur={() => settleCond(false)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  settleCond(false);
                  e.currentTarget.blur();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  settleCond(true);
                  e.currentTarget.blur();
                }
              }}
              placeholder={tr("条件，如 remaining <= 300 && isRunning")}
              aria-invalid={!condValid || undefined}
              style={!condValid ? INVALID_INPUT_STYLE : undefined}
              data-interactive
            />
            {condError && <span className="auto-cond-error">{condError}</span>}
          </div>
          <AutomationActionsEditor
            label={tr("进入条件时")}
            actions={rule.actions}
            onChange={(actions) => onChange({ ...rule, actions })}
          />
          <AutomationActionsEditor
            label={tr("退出条件时")}
            actions={rule.exitActions ?? []}
            onChange={(exitActions) => onChange({ ...rule, exitActions })}
          />
        </>
      )}
      {rule.trigger.type === "events" && (
        <AutomationActionsEditor
          label={tr("执行动作")}
          actions={rule.actions}
          onChange={(actions) => onChange({ ...rule, actions })}
        />
      )}
    </div>
  );
}

/** 规则列表（settings.extra.pomodoroAutomation 的编辑面）。导出供组件测试
 *  直接渲染（不必挂起整页番茄钟配置）。 */
export function AutomationRulesEditor() {
  const tr = useT();
  const rules = useSettingsStore((s) => s.extra.pomodoroAutomation);
  const setExtra = useSettingsStore((s) => s.setExtra);
  const update = (next: AutomationRule[]) => setExtra({ pomodoroAutomation: next });
  return (
    <>
      <p className="tm-setting-note">
        {tr("在番茄钟开始/结束等节点自动执行动作；动作均为受控白名单，不执行任意脚本。")}
      </p>
      {rules.map((r) => (
        <AutomationRuleCard
          key={r.id}
          rule={r}
          onChange={(next) => update(rules.map((x) => (x.id === r.id ? next : x)))}
          onRemove={() => update(rules.filter((x) => x.id !== r.id))}
        />
      ))}
      <button
        type="button"
        className="auto-rule-add"
        onClick={() =>
          update([
            ...rules,
            {
              /* P3：randomUUID 替代 `rule-${Date.now().toString(36)}`——批量建
                 规则/同毫秒重放会撞 id，撞键的规则被 normalize 按 seenIds 丢弃。 */
              id: crypto.randomUUID(),
              name: tr("新规则"),
              enabled: true,
              trigger: { type: "events", events: ["focus-start"] },
              actions: [{ kind: "notify", title: "", body: "" }]
            }
          ])
        }
      >
        <Plus size={12} />
        {tr("添加规则")}
      </button>
    </>
  );
}

export function CalendarConfig({ config, update }: WidgetConfigFieldProps<"calendar">) {
  const tr = useT();
  /* P2-1：icsUrl 走草稿、blur / Enter 提交（提交时才 trim）——此前逐键
     trim + 全量落盘，粘贴/中间态输入被 trim 干扰且每键一次落盘链。 */
  const icsUrl = useTextDraft(config.icsUrl, (v) => update({ icsUrl: v.trim() }));
  return (
    <>
      <SettingRow title={tr("视图粒度")} desc={tr("月网格 / 单周清单 / 双月并排")}>
        <Segmented
          value={config.viewMode}
          onChange={(v) => update({ viewMode: v })}
          options={[
            { id: "month", label: "月" },
            { id: "week", label: "周" },
            { id: "double", label: "双月" }
          ]}
        />
      </SettingRow>
      <SettingToggleRow
        title="显示农历"
        desc="在日历中显示农历日期"
        on={config.showLunar}
        onChange={(v) => update({ showLunar: v })}
      />
      <SettingToggleRow
        title="显示节气"
        desc="在农历位置优先显示节气名"
        on={config.showSolarTerms}
        onChange={(v) => update({ showSolarTerms: v })}
      />
      <SettingToggleRow
        title="显示节假日"
        desc="显示法定节假日与纪念日"
        on={config.showHolidays}
        onChange={(v) => update({ showHolidays: v })}
      />
      <SettingToggleRow
        title="显示放假标记"
        desc="在放假日期右上角显示「休」标记"
        on={config.showRestMarks}
        onChange={(v) => update({ showRestMarks: v })}
      />
      <SettingToggleRow
        title="显示纪念日标记"
        desc="在纪念日右上角显示「纪」标记"
        on={config.showMemorialMarks}
        onChange={(v) => update({ showMemorialMarks: v })}
      />
      <SettingToggleRow
        title="显示事件圆点"
        desc="在有事件的日期下方显示圆点"
        on={config.showEventDots}
        onChange={(v) => update({ showEventDots: v })}
      />
      <SettingToggleRow
        title="月格事件摘要"
        desc="在月视图格子里直接显示前两条事件名"
        on={config.showCellEvents}
        onChange={(v) => update({ showCellEvents: v })}
      />
      <SettingToggleRow
        title="紧凑模式"
        desc="缩小格子间距，同屏显示更多月份内容"
        on={config.compact}
        onChange={(v) => update({ compact: v })}
      />
      <SettingToggleRow
        title="显示周数"
        desc="在日历左侧显示 ISO 周数"
        on={config.showWeekNumber}
        onChange={(v) => update({ showWeekNumber: v })}
      />
      <SettingToggleRow
        title="显示倒数日"
        desc="在日历底部显示标记为倒数日的事件「还有 N 天」"
        on={config.showCountdowns}
        onChange={(v) => update({ showCountdowns: v })}
      />
      <SettingToggleRow
        title="显示课程表"
        desc="在日历中显示已同步的课程；关闭后只隐藏课程，不影响课程表数据"
        on={config.showTimetableCourses}
        onChange={(v) => update({ showTimetableCourses: v })}
      />
      <SettingToggleRow
        title="未完成自动顺延"
        desc="近 30 天内未勾选完成的全天事件自动移到今天（定时与重复事件不动）"
        on={config.autoRollover}
        onChange={(v) => update({ autoRollover: v })}
      />
      <SettingRow title={tr("每周首日")} desc={tr("日历周起始日")}>
        <Segmented
          value={config.firstDayOfWeek}
          onChange={(v) => update({ firstDayOfWeek: v })}
          options={[
            { id: "monday", label: "星期一" },
            { id: "sunday", label: "星期日" }
          ]}
        />
      </SettingRow>
      {/* W-016 ICS 订阅：Google/Outlook 日历只读同步。 */}
      <SettingToggleRow
        title="订阅外部日历"
        desc="通过 ICS 链接只读同步 Google / Outlook 日历事件"
        on={config.icsEnabled}
        onChange={(v) => update({ icsEnabled: v })}
      />
      {useDelayedUnmount(config.icsEnabled, animDurations().fxFastMs) && (
        <div className={`tm-setting-row tm-row-collapse${config.icsEnabled ? "" : " is-closing"}`}>
          <div className="tm-setting-text">
            <span className="tm-setting-title">{tr("ICS 订阅链接")}</span>
            <span className="tm-setting-desc">{tr("Google 日历 → 设置 → 私密网址 → iCal 链接")}</span>
          </div>
          <input
            type="url"
            className="tm-text-input"
            style={{ width: 240 }}
            placeholder="https://calendar.google.com/calendar/ical/…/basic.ics"
            aria-label={tr("ICS 订阅链接")}
            {...icsUrl.inputProps}
            data-interactive
          />
        </div>
      )}
    </>
  );
}

/** W-054 表盘皮肤的可读名（稳定中文键，展示时经 tr 翻译）。 */
const DIAL_THEME_LABELS: Record<(typeof DIAL_THEMES)[number], string> = {
  accent: "主题色",
  mint: "薄荷",
  sunset: "日落",
  ocean: "海洋",
  violet: "紫罗兰"
};

export function PomodoroWidgetConfig({ config: wc, update: wUpdate }: WidgetConfigFieldProps<"pomodoro">) {
  const tr = useT();
  const config = useAppStore((s) => s.pomodoroConfig);
  const setConfig = useAppStore((s) => s.setPomodoroConfig);
  /* C8：标量 selector 替代整对象订阅（extra/general 每键 setExtra 时不再
     重渲本表单）。 */
  const focusMode = useSettingsStore((s) => s.extra.focusMode);
  const setExtra = useSettingsStore((s) => s.setExtra);
  const pauseWhenIdle = useSettingsStore((s) => s.general.pauseWhenIdle);
  const setGeneral = useSettingsStore((s) => s.setGeneral);
  // 通知设置原为侧栏独立页，现并入番茄钟组件配置的「通知」栏。
  const n = useSettingsStore((s) => s.notifications);
  const setN = useSettingsStore((s) => s.setNotifications);
  // 番茄钟计时器是全局共享的（托盘、快捷键、游戏暂停都使用同一计时器），
  // 因此小组件配置页直接写入全局配置，保证设置真正生效且不破坏联动。
  // 运行中修改**不会**重置当前段（app-store.setPomodoroConfig 只更新配置字段，
  // 新时长下一段生效），此前每拨一格滑条都弹"会重置当前计时"的确认框——与
  // 实际行为相反且极其扰人。
  const apply = (patch: Partial<PomodoroConfig>) => {
    setConfig({ ...config, ...patch });
  };
  /* P1-1：三个时长滑杆拖动期只进草稿、松手（onCommitEnd）一次 apply()
     （写入全局 store + 落盘链），不再逐 input 事件全量提交。 */
  const focusMinutes = useSliderDraft((v) => apply({ focusMinutes: v }));
  const shortBreakMinutes = useSliderDraft((v) => apply({ shortBreakMinutes: v }));
  const longBreakMinutes = useSliderDraft((v) => apply({ longBreakMinutes: v }));
  const goalMode = config.dailyGoalMode ?? "sessions";
  return (
    <>
      <SettingRow
        id="widget.config.pomodoro.goal-mode"
        title={tr(ROW_POMODORO_GOAL_MODE)}
        desc={tr("按轮数或时长计（专注统计的每日目标与连胜）")}
      >
        <Segmented
          value={goalMode}
          options={[
            { id: "sessions", label: tr("轮数") },
            { id: "minutes", label: tr("时长") }
          ]}
          onChange={(v) => apply({ dailyGoalMode: v as "sessions" | "minutes" })}
        />
      </SettingRow>
      <SettingRow id="widget.config.pomodoro.daily-goal" title={tr(ROW_POMODORO_DAILY_GOAL)} desc={tr("0 为不设目标")}>
        <Stepper
          value={goalMode === "minutes" ? (config.dailyGoalMinutes ?? 120) : config.dailyGoalSessions}
          suffix={goalMode === "minutes" ? "分" : "轮"}
          min={0}
          max={goalMode === "minutes" ? 1440 : 24}
          onChange={(v) => apply(goalMode === "minutes" ? { dailyGoalMinutes: v } : { dailyGoalSessions: v })}
        />
      </SettingRow>
      <SettingToggleRow
        title="空闲时暂停"
        desc="无输入超过 5 分钟自动暂停专注"
        on={pauseWhenIdle}
        onChange={(v) => setGeneral({ pauseWhenIdle: v })}
      />
      <SettingRow title={tr("专注时长")} desc={tr("单次专注时长（分钟）")}>
        <Slider
          label="专注时长"
          value={focusMinutes.draft ?? config.focusMinutes}
          min={1}
          max={180}
          step={1}
          suffix="分钟"
          onChange={focusMinutes.slide}
          onCommitEnd={focusMinutes.commitEnd}
        />
      </SettingRow>
      <SettingRow title={tr("短休时长")} desc={tr("阶段切换进入短休时的时长（分钟）")}>
        <Slider
          label="短休时长"
          value={shortBreakMinutes.draft ?? config.shortBreakMinutes}
          min={1}
          max={60}
          step={1}
          suffix="分钟"
          onChange={shortBreakMinutes.slide}
          onCommitEnd={shortBreakMinutes.commitEnd}
        />
      </SettingRow>
      <SettingRow title={tr("长休时长")} desc={tr("阶段切换进入长休时的时长（分钟）")}>
        <Slider
          label="长休时长"
          value={longBreakMinutes.draft ?? config.longBreakMinutes}
          min={1}
          max={120}
          step={1}
          suffix="分钟"
          onChange={longBreakMinutes.slide}
          onCommitEnd={longBreakMinutes.commitEnd}
        />
      </SettingRow>
      <SettingRow title={tr("长休间隔")} desc={tr("每完成几轮专注后进入一次长休")}>
        <Stepper
          value={config.longBreakInterval}
          suffix="轮"
          onChange={(v) => apply({ longBreakInterval: Math.max(1, Math.min(12, v)) })}
        />
      </SettingRow>
      <SettingToggleRow
        title="自动开始下一轮"
        desc="倒计时结束后自动开始下一轮专注"
        on={config.autoStartNext !== false}
        onChange={(v) => apply({ autoStartNext: v })}
      />
      {/* W-050（P1 救活）：autoCycle 此前无任何 UI 入口，用户无法关闭自动循环。 */}
      <SettingToggleRow
        title="自动循环休息"
        desc="专注结束自动进入长短休、休息结束回到专注；关闭则专注结束回到新专注段"
        on={config.autoCycle !== false}
        onChange={(v) => apply({ autoCycle: v })}
      />
      {/* W-054（P1 救活）：表盘配色（5 套皮肤已在面板侧实现渲染）此前无任何
          UI 入口，配置永远停留在默认 accent。 */}
      <SettingRow title={tr("表盘配色")} desc={tr("专注表盘进度弧的配色皮肤")}>
        <Segmented
          value={config.dialTheme ?? "accent"}
          options={DIAL_THEMES.map((id: PomodoroDialTheme) => ({
            id,
            label: tr(DIAL_THEME_LABELS[id])
          }))}
          onChange={(v) => apply({ dialTheme: v as PomodoroDialTheme })}
        />
      </SettingRow>
      {/**/}
      <SettingRow title={tr("阶段推进")} desc={tr("自动衔接；或每段结束等确认；或休息后等你回到座位再开始专注")}>
        <Segmented
          value={config.advanceGate ?? "auto"}
          options={[
            { id: "auto", label: tr("自动") },
            { id: "confirm", label: tr("等确认") },
            { id: "wait-activity", label: tr("等我回来") }
          ]}
          onChange={(v) => apply({ advanceGate: v as (typeof ADVANCE_GATES)[number] })}
        />
      </SettingRow>
      <SettingToggleRow
        title="旋转外圈刻度"
        desc="专注时外圈刻度持续旋转（默认固定不动）"
        on={wc.spinRing}
        onChange={(v) => wUpdate({ spinRing: v })}
      />
      <SettingRow
        title={tr("专注沉浸强度")}
        desc={tr("专注时对画布的处理强度：无=只高亮番茄钟；轻=隐藏其他小组件；深=隐藏并锁定交互")}
      >
        <Segmented
          value={focusMode}
          onChange={(v) => setExtra({ focusMode: v as FocusMode })}
          options={[
            { id: "off", label: "无" },
            { id: "light", label: "轻" },
            { id: "medium", label: "中" },
            { id: "deep", label: "深" }
          ]}
        />
      </SettingRow>
      <p className="tm-setting-note">
        {tr("在小组件内通过「阶段」切换可进入短休/长休，休息采用倒计时；专注结束后保持单段模式，不自动进入休息。")}
      </p>
      <SectionTitle style={{ marginTop: 4 }} text={tr("通知")} />
      <SettingToggleRow
        title="启用番茄钟通知"
        desc="在专注 / 休息结束时发送通知"
        on={n.pomodoroEnabled}
        onChange={(v) => setN({ pomodoroEnabled: v })}
      />
      <SettingToggleRow
        title="结束时播放提示音"
        desc="专注或休息结束时播放声音提醒"
        on={n.pomodoroSound}
        onChange={(v) => setN({ pomodoroSound: v })}
      />
      <SettingToggleRow
        title="桌面通知"
        desc="在系统托盘显示完成提示"
        on={n.pomodoroToast}
        onChange={(v) => setN({ pomodoroToast: v })}
      />
      <SettingToggleRow
        title="自动切换模式"
        desc="结束当前阶段后自动进入下一阶段"
        on={n.pomodoroModeSwitch}
        onChange={(v) => setN({ pomodoroModeSwitch: v })}
      />
      {/**/}
      <SettingRow title={tr("专注结束音")} desc={tr("完成一轮专注时播放")}>
        <Dropdown
          value={n.pomodoroFocusEndSound}
          options={[
            { id: "soft", label: tr("轻双音") },
            { id: "bell", label: tr("响铃") },
            { id: "digital", label: tr("电子音") },
            { id: "marimba", label: tr("木琴") },
            { id: "none", label: tr("无") }
          ]}
          onChange={(v) => setN({ pomodoroFocusEndSound: v })}
        />
      </SettingRow>
      <SettingRow title={tr("专注结束音量")}>
        <Stepper
          value={n.pomodoroFocusEndVolume}
          suffix="%"
          min={0}
          max={100}
          onChange={(v) => setN({ pomodoroFocusEndVolume: v })}
        />
      </SettingRow>
      <SettingRow title={tr("休息结束音")} desc={tr("休息结束时提醒回座（默认比专注结束更响）")}>
        <Dropdown
          value={n.pomodoroBreakEndSound}
          options={[
            { id: "soft", label: tr("轻双音") },
            { id: "bell", label: tr("响铃") },
            { id: "digital", label: tr("电子音") },
            { id: "marimba", label: tr("木琴") },
            { id: "none", label: tr("无") }
          ]}
          onChange={(v) => setN({ pomodoroBreakEndSound: v })}
        />
      </SettingRow>
      <SettingRow title={tr("休息结束音量")}>
        <Stepper
          value={n.pomodoroBreakEndVolume}
          suffix="%"
          min={0}
          max={100}
          onChange={(v) => setN({ pomodoroBreakEndVolume: v })}
        />
      </SettingRow>
      <SettingRow title={tr("专注滴答声")} desc={tr("专注进行中的循环背景音")}>
        <Dropdown
          value={n.pomodoroTickSound}
          options={[
            { id: "none", label: tr("无") },
            { id: "clock", label: tr("挂钟") },
            { id: "metronome", label: tr("节拍器") }
          ]}
          onChange={(v) => setN({ pomodoroTickSound: v })}
        />
      </SettingRow>
      {n.pomodoroTickSound !== "none" && (
        <SettingRow title={tr("滴答音量")}>
          <Stepper
            value={n.pomodoroTickVolume}
            suffix="%"
            min={0}
            max={100}
            onChange={(v) => setN({ pomodoroTickVolume: v })}
          />
        </SettingRow>
      )}
      {/**/}
      <SectionTitle
        id="widget.config.pomodoro.automation"
        style={{ marginTop: 4 }}
        text={tr(ROW_POMODORO_AUTOMATION)}
      />
      <AutomationRulesEditor />
    </>
  );
}

/** 最大显示条数滑条行（Todo / Deadlines 同构，§1.7）：草稿提交由调用方持有。 */
function MaxItemsRow({
  value,
  onChange,
  onCommitEnd
}: {
  value: number;
  onChange: (v: number) => void;
  onCommitEnd: () => void;
}) {
  const tr = useT();
  return (
    <SettingRow title={tr("最大显示条数")} desc={tr("0 表示不限制")}>
      <Slider
        label={tr("最大显示条数")}
        value={value}
        min={0}
        max={50}
        step={1}
        suffix="条"
        onChange={onChange}
        onCommitEnd={onCommitEnd}
      />
    </SettingRow>
  );
}

export function TodoConfig({ config, update }: WidgetConfigFieldProps<"todo">) {
  const tr = useT();
  /* P1-1：最大显示条数滑杆拖动期只进草稿、松手一次 update()。 */
  const maxItems = useSliderDraft((v) => update({ maxItems: v }));
  // 通知设置原为侧栏独立页，现并入待办组件配置的「通知」栏。
  const n = useSettingsStore((s) => s.notifications);
  const setN = useSettingsStore((s) => s.setNotifications);
  return (
    <>
      <SettingToggleRow
        title="显示已完成"
        desc="在列表中显示已完成的任务"
        on={config.showCompleted}
        onChange={(v) => update({ showCompleted: v })}
      />
      <SettingToggleRow
        title="显示完成计数"
        desc="在标题栏显示完成数量"
        on={config.showCount}
        onChange={(v) => update({ showCount: v })}
      />
      <SettingToggleRow
        title="显示进度条"
        desc="在输入框下方显示完成进度条"
        on={config.showProgressTrack}
        onChange={(v) => update({ showProgressTrack: v })}
      />
      <SettingToggleRow
        title="显示空状态提示"
        desc="没有任务时显示提示信息"
        on={config.showEmptyState}
        onChange={(v) => update({ showEmptyState: v })}
      />
      <SettingToggleRow
        title="显示筛选栏"
        desc="在列表上方显示 全部/进行中/已完成 筛选"
        on={config.showFilter}
        onChange={(v) => update({ showFilter: v })}
      />
      <SettingToggleRow
        title={tr("按截止分组")}
        desc={tr("逾期 / 今天到期 / 即将到来 分组显示")}
        on={config.showDueGrouping}
        onChange={(v) => update({ showDueGrouping: v })}
      />
      <SettingRow title={tr("排序方式")} desc={tr("未完成任务始终排在前面；手动排序可拖动调整")}>
        <Segmented
          value={config.sortOrder}
          onChange={(v) => update({ sortOrder: v })}
          options={[
            { id: "newest", label: "最新在前" },
            { id: "oldest", label: "最旧在前" },
            { id: "manual", label: "手动排序" }
          ]}
        />
      </SettingRow>
      <MaxItemsRow
        value={maxItems.draft ?? config.maxItems}
        onChange={maxItems.slide}
        onCommitEnd={maxItems.commitEnd}
      />
      <SectionTitle style={{ marginTop: 4 }} text={tr("通知")} />
      <SettingToggleRow
        title="启用待办提醒"
        desc="在截止日期临近时提醒"
        on={n.todoEnabled}
        onChange={(v) => setN({ todoEnabled: v })}
      />
      <SettingToggleRow
        title="提醒提示音"
        desc="提醒时播放声音"
        on={n.todoSound}
        onChange={(v) => setN({ todoSound: v })}
      />
      <SettingToggleRow
        title="桌面通知"
        desc="在系统托盘显示待办提醒"
        on={n.todoToast}
        onChange={(v) => setN({ todoToast: v })}
      />
      <SettingToggleRow
        title="逾期提醒"
        desc="对已过期的待办持续提醒"
        on={n.todoOverdue}
        onChange={(v) => setN({ todoOverdue: v })}
      />
      <SectionTitle style={{ marginTop: 4 }} text={tr("通知来源")} />
      <p className="tm-setting-note">{tr("逐源控制各小组件的系统通知；专注模式（中/深）期间自动静音。")}</p>
      <SettingToggleRow
        title="习惯打卡提醒"
        desc="习惯到期未打卡时提醒"
        on={n.sources.habit !== false}
        onChange={(v) => setN({ sources: { ...n.sources, habit: v } })}
      />
      <SettingToggleRow
        title="日历提醒"
        desc="日历事件到点提醒"
        on={n.sources.calendar !== false}
        onChange={(v) => setN({ sources: { ...n.sources, calendar: v } })}
      />
      <SettingToggleRow
        title="课程表上课提醒"
        desc="下节课开始前推送提醒"
        on={n.sources.timetable !== false}
        onChange={(v) => setN({ sources: { ...n.sources, timetable: v } })}
      />
      <SettingToggleRow
        title="倒计时结束"
        desc="小组件倒计时结束时提醒"
        on={n.sources.countdown !== false}
        onChange={(v) => setN({ sources: { ...n.sources, countdown: v } })}
      />
      <SettingToggleRow
        title="新邮件"
        desc="收到未读邮件时提醒"
        on={n.sources.email !== false}
        onChange={(v) => setN({ sources: { ...n.sources, email: v } })}
      />
      <SettingToggleRow
        title="天气预警"
        desc="气象预警发布时提醒"
        on={n.sources.weather !== false}
        onChange={(v) => setN({ sources: { ...n.sources, weather: v } })}
      />
      <SettingToggleRow
        title="蓝牙设备"
        desc="断连与低电量提醒"
        on={n.sources.bluetooth !== false}
        onChange={(v) => setN({ sources: { ...n.sources, bluetooth: v } })}
      />
      <SettingToggleRow
        title="应用事件"
        desc="退出拦截、快捷键冲突等应用级提醒"
        on={n.sources.app !== false}
        onChange={(v) => setN({ sources: { ...n.sources, app: v } })}
      />
    </>
  );
}

export function DeadlinesConfig({ config, update }: WidgetConfigFieldProps<"deadlines">) {
  const tr = useT();
  /* P1-1：同 TodoConfig，最大显示条数滑杆走草稿、松手一次提交。 */
  const maxItems = useSliderDraft((v) => update({ maxItems: v }));
  return (
    <>
      <SettingToggleRow
        title="显示已完成"
        desc="在列表中显示已完成的截止日期"
        on={config.showCompleted}
        onChange={(v) => update({ showCompleted: v })}
      />
      <SettingToggleRow
        title="显示逾期高亮"
        desc="逾期未完成的截止日期以醒目颜色标出"
        on={config.showOverdue}
        onChange={(v) => update({ showOverdue: v })}
      />
      <SettingToggleRow
        title="显示紧急程度"
        desc="未完成项左侧按紧急程度显示强调色条"
        on={config.showUrgency}
        onChange={(v) => update({ showUrgency: v })}
      />
      <SettingToggleRow
        title="显示分组"
        desc="按逾期/今天/未来/已完成分组显示"
        on={config.showGrouping}
        onChange={(v) => update({ showGrouping: v })}
      />
      <SettingToggleRow
        title="显示剩余时间"
        desc="在每项下方显示距离截止的相对时间"
        on={config.showRelativeTime}
        onChange={(v) => update({ showRelativeTime: v })}
      />
      <SettingRow title={tr("排序方式")} desc={tr("未完成项始终排在前面")}>
        <Segmented
          value={config.sortOrder}
          onChange={(v) => update({ sortOrder: v })}
          options={[
            { id: "soonest", label: "最近到期" },
            { id: "latest", label: "最晚到期" }
          ]}
        />
      </SettingRow>
      <MaxItemsRow
        value={maxItems.draft ?? config.maxItems}
        onChange={maxItems.slide}
        onCommitEnd={maxItems.commitEnd}
      />
      <SettingToggleRow
        title={tr("启用多档提醒")}
        desc={tr("到期前 24 小时 / 1 小时 / 10 分钟各提醒一次")}
        on={config.multiTierRemind}
        onChange={(v) => update({ multiTierRemind: v })}
      />
    </>
  );
}

/* ---------- 课程表（R5：从 widget-configs.tsx 迁入） ---------- */
export function TimetableConfig({ config, update }: WidgetConfigFieldProps<"timetable">) {
  const tr = useT();
  /* P2-1：课程格行高 / 星期列宽（课表最重的两个数值滑杆）拖动期只进草稿、
     松手（onCommitEnd）一次 update()——此前逐 input 事件都全量
     loadWidgetConfig + schema 深洗 + 整键写回 + CHANGE_EVENT 广播，拖一次
     触发几十轮（DockPage useSliderDraft 同款）。 */
  const cellHeight = useSliderDraft((v) => update({ cellHeight: v }));
  const cellWidth = useSliderDraft((v) => update({ cellWidth: v }));
  /* P1（多方案架构修复）：学期字段住在 profiles 里，`data` 只是激活方案的
     镜像。此前直接 update({ data }) —— 小组件经 loadProfiles 优先读
     profiles，改动被静默忽略，且下一次组件写入（profilesWrite）会把镜像
     改动整体覆盖回去。学期字段必须走 profilesWrite 的 `semester` 意图
     （profiles + 镜像 data 同一出口双写）。 */
  const profiles = useMemo(
    () => loadProfiles(config),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- config 整体即失效信号
    [config.profiles, config.data, config.activeProfile]
  );
  const activeProfileId = activeProfileIdOf(config, profiles);
  const activeProfile = profiles.find((p) => p.id === activeProfileId) ?? null;
  // 显示用数据：激活方案优先；无方案时的旧版裸 data 防御性解析，损坏按无数据处理。
  const ttData = useMemo(
    () => activeProfile?.data ?? sanitizeTimetableData(config.data) ?? null,
    [activeProfile, config.data]
  );
  /** 学期字段写入：写入意图交给 timetable.profilesWrite（唯一出口）——
      合并进激活方案数据 + 镜像 data + 补 cleared 标记一次完成。旧版裸 data
      布局由它内部经 loadProfiles 包装成「默认课表」后照常写入（不再单独走
      只写 data 的旧路径，否则镜像改动会被下一次组件写入覆盖）。 */
  const writeSemester = (patch: TimetableSemesterPatch) => {
    if (!ttData) return;
    update(profilesWrite(config, { kind: "semester", patch }));
  };
  /* P3-45：总周数改字符串草稿 + blur/Enter 提交。此前逐键 writeSemester：
     每按一个数字就整包写盘 + 跨窗广播；清空输入框时 `Number("") || 1` 立刻
     回填成 1（光标跳位，想输 20 变成 120 之类）。 */
  const [weeksDraft, setWeeksDraft] = useState(String(ttData?.totalWeeks ?? 1));
  useEffect(() => {
    setWeeksDraft(String(ttData?.totalWeeks ?? 1));
  }, [ttData?.totalWeeks]);
  const commitWeeks = () => {
    const n = Number(weeksDraft);
    const next = Number.isFinite(n) && weeksDraft.trim() !== "" ? Math.max(1, Math.min(60, Math.round(n))) : 1;
    setWeeksDraft(String(next));
    if (next !== ttData?.totalWeeks) writeSemester({ totalWeeks: next });
  };
  return (
    <>
      {ttData && (
        <>
          <SettingRow title={tr("学期第一周周一")} desc={tr("决定当前是第几周")}>
            <DatePicker
              value={ttData.semesterStart ?? ""}
              ariaLabel={tr("学期第一周周一")}
              onChange={(v) => {
                /* R10-P3：拦空串（清除按钮）+ 统一「取所选日期所在周的周一」，
                   与课表组件内弹层 / 导入预览同口径。 */
                const d = parseISODate(v);
                if (d) writeSemester({ semesterStart: toISODate(mondayOf(d)) });
              }}
            />
          </SettingRow>
          <SettingRow title={tr("学期总周数")} desc={tr("超出范围的周次将被钳制")}>
            <input
              type="number"
              min={1}
              max={60}
              className="tm-text-input"
              style={{ width: 88 }}
              aria-label={tr("学期总周数")}
              value={weeksDraft}
              onChange={(e) => setWeeksDraft(e.target.value)}
              onBlur={commitWeeks}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  commitWeeks();
                  e.currentTarget.blur();
                }
              }}
              data-interactive
            />
          </SettingRow>
        </>
      )}
      <SettingToggleRow
        title="显示上课地点"
        desc="在课程块中显示教室"
        on={config.showLocation}
        onChange={(v) => update({ showLocation: v })}
      />
      <SettingToggleRow
        title="显示周次徽标"
        desc="在课程块底部显示生效周次"
        on={config.showWeeksBadge}
        onChange={(v) => update({ showWeeksBadge: v })}
      />
      <SettingToggleRow
        title="显示节次时间"
        desc="在左侧节次栏显示每节起止时间"
        on={config.showTimes}
        onChange={(v) => update({ showTimes: v })}
      />
      {ttData && (
        <SettingToggleRow
          title="同步课程到日历"
          desc="在日历小组件中按实际上课时间显示每天课程；关闭即取消同步"
          on={config.calendarSync}
          onChange={(v) => update({ calendarSync: v })}
        />
      )}
      <SettingToggleRow
        title="紧凑模式"
        desc="缩小字号，适合小尺寸小组件"
        on={config.compact}
        onChange={(v) => update({ compact: v })}
      />
      <SettingToggleRow
        title="仅显示周一至周五"
        desc="隐藏周六/周日列，窄尺寸小组件可腾出空间"
        on={config.hideWeekday}
        onChange={(v) => update({ hideWeekday: v })}
      />
      <SettingToggleRow
        title="节假日弱化显示课程"
        desc="法定节假日当天的课程以弱化样式提示可能停课"
        on={config.dimRestDay}
        onChange={(v) => update({ dimRestDay: v })}
      />
      {/* 2026-10-19 全量设置项核查：TimetableWidget 一直在读 classReminder
          （上课前 10 分钟提醒），但设置页/弹层都没有开关——只能吃 schema 默认
          值（true）。这里补上，与组件 `=== false` 的关闭判据对齐。 */}
      <SettingToggleRow
        title="上课前提醒"
        desc="下节课开始前 10 分钟推送系统通知"
        on={config.classReminder}
        onChange={(v) => update({ classReminder: v })}
      />
      <SettingToggleRow
        title="固定每日节次"
        desc="按固定节数显示网格（如 12 节制课表），关闭则跟随课程数据自动"
        on={!!config.totalSections}
        onChange={(v) => update({ totalSections: v ? 12 : 0 })}
      />
      {/* #126：固定节次开关展开/收起——延迟卸载补淡出退场。 */}
      {useDelayedUnmount(!!config.totalSections, animDurations().fxFastMs) && (
        <div className={`tm-setting-row tm-row-collapse${config.totalSections ? "" : " is-closing"}`}>
          <div className="tm-setting-text">
            <span className="tm-setting-title">{tr("每日节次")}</span>
            <span className="tm-setting-desc">{tr("网格固定显示 1–N 节（4–30）；悬浮窗中滚轮上下翻看")}</span>
          </div>
          <Stepper
            value={config.totalSections || 12}
            suffix={tr("节")}
            onChange={(v) => update({ totalSections: Math.max(4, Math.min(30, v)) })}
          />
        </div>
      )}
      <SettingRow title={tr("课程格行高")} desc={tr("每节课程格的最小高度，调高后教室等长文本可完整换行显示")}>
        <Slider
          label="课程格行高"
          value={cellHeight.draft ?? config.cellHeight}
          min={28}
          max={96}
          step={4}
          suffix="px"
          onChange={cellHeight.slide}
          onCommitEnd={cellHeight.commitEnd}
        />
      </SettingRow>
      {/* P1-7：0–20px 曾是死区——组件 `cellWidth >= 24` 才认，UI 却允许
          0/4/8/12/16/20 六档，"拖到 12 看不到变化"。改为「自动」开关 + 滑条
          从 24 起，UI 可选值集合与组件判定阈值从此一致。 */}
      <SettingToggleRow
        title="固定星期列宽"
        desc="关闭则每日列宽跟随窗口自适应；开启后可设置最小列宽（≥24px）"
        on={config.cellWidth >= 24}
        onChange={(v) => update({ cellWidth: v ? 24 : 0 })}
      />
      {config.cellWidth >= 24 && (
        <SettingRow title={tr("星期列宽")} desc={tr("每日列的最小宽度；列宽不足时横向滚动")}>
          <Slider
            label="星期列宽"
            value={cellWidth.draft ?? config.cellWidth}
            min={24}
            max={120}
            step={4}
            suffix="px"
            onChange={cellWidth.slide}
            onCommitEnd={cellWidth.commitEnd}
          />
        </SettingRow>
      )}
      <SectionTimesEditor
        config={config}
        update={update}
        dataMaxSection={ttData ? ttData.sessions.reduce((m, s) => Math.max(m, s.endSection), 0) : 0}
      />
    </>
  );
}

/** 逐节编辑上课起止时间：写入 config.sectionTimes / sectionTimesEnd（逗号分隔串）。 */
function SectionTimesEditor({
  config,
  update,
  dataMaxSection = 0
}: {
  config: WidgetConfig;
  update: (p: Partial<WidgetConfig>) => void;
  /** 课表数据里的最大节号：行数跟随数据（totalSections=0 自动档也要能编辑到末节）。 */
  dataMaxSection?: number;
}) {
  const tr = useT();
  // 上限与 totalSections 步进器 / config-schemas（≤30）一致；下限同为步进器的
  // 4——此前夹到 8，设成 4–7 节时后几节的起止时间无处编辑（渲染行数随
  // count 变化，无其它副作用）。默认回落 12；自动档（totalSections=0）时
  // 取课表数据最大节号，保证 13+ 节的课表也能逐节设置时间。
  const count = Math.max(4, Math.min(30, Math.max((config.totalSections as number) || 12, dataMaxSection)));
  const starts = useMemo(() => {
    const parsed = parseTimeList(config.sectionTimes);
    return Array.from({ length: count }, (_, i) => parsed[i] ?? DEFAULT_SECTION_TIMES[i] ?? "");
  }, [config.sectionTimes, count]);
  const endsExplicit = useMemo(() => {
    const parsed = parseTimeList(config.sectionTimesEnd);
    return Array.from({ length: count }, (_, i) => parsed[i] ?? null);
  }, [config.sectionTimesEnd, count]);
  const ends = useMemo(() => {
    return Array.from({ length: count }, (_, i) => endsExplicit[i] ?? addMinutesToTime(starts[i], 45));
  }, [endsExplicit, starts, count]);

  /* #127：改开始时间且结束时间为联动默认值时，结束输入短暂高亮淡变提示联动。
     三.1：高亮窗口与 CSS tm-end-flash（--dur-spatial-fast）同源取值。 */
  const [flashIdx, setFlashIdx] = useState(-1);
  const flashTimer = useRef(0);
  /* F4：高亮淡变定时器补卸载清理——配置页 lazy 化后换页即卸载更频繁，
     迟到的 setFlashIdx(-1) 会打到已卸载组件（setState-after-unmount）。 */
  useEffect(() => () => window.clearTimeout(flashTimer.current), []);
  const flashEnd = (i: number) => {
    setFlashIdx(i);
    window.clearTimeout(flashTimer.current);
    flashTimer.current = window.setTimeout(() => setFlashIdx(-1), animDurations().spatialFastMs + 20);
  };

  const setStart = (i: number, v: string) => {
    if (!v) return;
    const next = starts.map((t, j) => (j === i ? v : t));
    // 同步固化当前结束时间，避免开始时间变化后结束时间跟着漂移。
    update({ sectionTimes: next.join(","), sectionTimesEnd: ends.join(",") });
    if (endsExplicit[i] == null) flashEnd(i);
  };
  const setEnd = (i: number, v: string) => {
    if (!v) return;
    update({ sectionTimesEnd: ends.map((t, j) => (j === i ? v : t)).join(",") });
  };

  return (
    <div className="tm-setting-row tm-times-row">
      <div className="tm-setting-text">
        <span className="tm-setting-title">{tr("节次时间表")}</span>
        <span className="tm-setting-desc">{tr("逐节设置上课起止时间，默认工科作息（45 分钟一节）")}</span>
      </div>
      <div className="tm-times-grid">
        <div className="tm-times-heads">
          <span className="tm-times-head">{tr("节次")}</span>
          <span className="tm-times-head">{tr("开始")}</span>
          <span className="tm-times-head">{tr("结束")}</span>
        </div>
        {Array.from({ length: count }, (_, i) => (
          <div key={i} className="tm-times-item" style={{ "--sti": i } as CSSProperties}>
            <span className="tm-times-sec">{tr("第 {n} 节", { n: i + 1 })}</span>
            <input
              type="time"
              value={starts[i]}
              onChange={(e) => setStart(i, e.target.value)}
              aria-label={tr("第 {n} 节开始", { n: i + 1 })}
              data-interactive
            />
            <input
              type="time"
              className={`tm-times-end${flashIdx === i ? " linked-flash" : ""}`}
              value={ends[i]}
              onChange={(e) => setEnd(i, e.target.value)}
              aria-label={tr("第 {n} 节结束", { n: i + 1 })}
              data-interactive
            />
          </div>
        ))}
      </div>
    </div>
  );
}
