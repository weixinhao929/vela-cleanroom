/**
 * 便签类小组件的设置页配置表单（便签、习惯、回收站等）：
 * 排序方式、显示开关与提醒选项。
 */
import { useEffect, useState, type CSSProperties } from "react";
import { useSettingsStore } from "../../../store/settings-store";
import { SettingRow } from "../../../components/ui/settings-row";
import {
  emptyTrash,
  loadTrash,
  purgeTrash,
  restoreFromTrash,
  subscribeNotes,
  type TrashNote
} from "../../../lib/layout/notes-store";
import { useSliderDraft } from "../../../lib/use-slider-draft";
/* P3-44：文本草稿与 planner.tsx 共用一份实现（含卸载兜底）。 */
import { useTextDraft } from "../../../lib/use-text-draft";
import { useT } from "../../../i18n-lite";
import { confirmDialog } from "../../../components/PromptDialog";
import type { WidgetConfigFieldProps } from "../widget-configs";
import { Segmented, SettingToggleRow, SectionTitle } from "../shared";
import { ROW_GREETING } from "../settings-rows";
import { M3Slider as Slider } from "../../../components/ui/M3Slider";
import { EmptyState } from "../../../components/ui/EmptyState";

export function NotesConfig({ config, update, instanceId }: WidgetConfigFieldProps<"notes">) {
  const tr = useT();
  const [trash, setTrash] = useState<TrashNote[]>(() => loadTrash(instanceId));
  const refresh = () => setTrash(loadTrash(instanceId));
  /* P2-2：回收站跟随外部写入刷新（速记删除/小组件侧删除/恢复，以及跨窗口
     写入经 `state:layout` 的 notes 切片落缓存后 `notifyNotesChanged`）——
     仿 NotesWidget 的对账订阅，卸载退订。 */
  useEffect(() => subscribeNotes(() => setTrash(loadTrash(instanceId))), [instanceId]);
  return (
    <>
      <SettingRow title={tr("字号")} desc={tr("便签文字大小")}>
        <Segmented
          value={config.fontSize}
          onChange={(v) => update({ fontSize: v })}
          options={[
            { id: "small", label: "小" },
            { id: "medium", label: "中" },
            { id: "large", label: "大" }
          ]}
        />
      </SettingRow>
      <SettingRow title={tr("排序")} desc={tr("便签的排序方式")}>
        <Segmented
          value={config.sortBy}
          onChange={(v) => update({ sortBy: v })}
          options={[
            { id: "newest", label: "最新" },
            { id: "oldest", label: "最旧" },
            { id: "manual", label: "手动" }
          ]}
        />
      </SettingRow>
      <SettingToggleRow
        title="显示时间"
        desc="在便签下方显示相对时间"
        on={config.showDate}
        onChange={(v) => update({ showDate: v })}
      />
      <SettingToggleRow
        title="显示便签计数"
        desc="在底部显示便签总数"
        on={config.showCount}
        onChange={(v) => update({ showCount: v })}
      />
      <SettingToggleRow
        title="显示搜索框"
        desc="在顶部显示便签搜索框"
        on={config.showSearch}
        onChange={(v) => update({ showSearch: v })}
      />
      <SettingToggleRow
        title="显示空状态提示"
        desc="没有便签时显示提示信息"
        on={config.showEmptyState}
        onChange={(v) => update({ showEmptyState: v })}
      />
      <SettingToggleRow
        title="Markdown 渲染"
        desc="支持标题、清单、代码、链接与 #标签"
        on={config.markdown}
        onChange={(v) => update({ markdown: v })}
      />
      <SettingToggleRow
        title="显示标签栏"
        desc="在搜索框下方显示 #标签 筛选"
        on={config.showTagBar}
        onChange={(v) => update({ showTagBar: v })}
      />
      <SectionTitle style={{ marginTop: 4 }} text={tr("回收站")} />
      {trash.length === 0 ? (
        <EmptyState variant="inline" text={tr("回收站为空")} />
      ) : (
        <>
          {trash.map((t, i) => (
            <div className="tm-notes-trash-row" key={t.id} style={{ "--sti": i } as CSSProperties}>
              <span className="tm-notes-trash-text">{t.text}</span>
              <button
                className="tm-notes-trash-btn"
                onClick={() => {
                  restoreFromTrash(instanceId, t.id);
                  refresh();
                }}
                data-interactive
              >
                {tr("恢复")}
              </button>
              <button
                className="tm-notes-trash-btn danger"
                onClick={async () => {
                  /* B1：彻底删除不可恢复，补确认（对齐小组件回收站标准）。 */
                  if (
                    await confirmDialog({
                      title: tr("彻底删除"),
                      message: tr("该便签将被永久删除，无法恢复。"),
                      confirmLabel: tr("删除"),
                      danger: true
                    })
                  ) {
                    purgeTrash(instanceId, t.id);
                    refresh();
                  }
                }}
                data-interactive
              >
                {tr("删除")}
              </button>
            </div>
          ))}
          <div className="tm-notes-trash-actions">
            <button
              className="tm-notes-trash-clear"
              onClick={async () => {
                if (
                  await confirmDialog({
                    title: tr("清空回收站"),
                    message: tr("所有已删便签将被永久删除。"),
                    confirmLabel: tr("清空"),
                    danger: true
                  })
                ) {
                  emptyTrash(instanceId);
                  refresh();
                }
              }}
              data-interactive
            >
              {tr("清空回收站")}
            </button>
          </div>
        </>
      )}
    </>
  );
}

export function BookmarksConfig({ config, update }: WidgetConfigFieldProps<"bookmarks">) {
  const tr = useT();
  return (
    <>
      <SettingRow title={tr("布局")} desc={tr("书签的展示方式")}>
        <Segmented
          value={config.layout}
          onChange={(v) => update({ layout: v })}
          options={[
            { id: "list", label: "列表" },
            { id: "grid", label: "网格" }
          ]}
        />
      </SettingRow>
      <SettingRow title={tr("排序")} desc={tr("书签的排序方式")}>
        <Segmented
          value={config.sortBy}
          onChange={(v) => update({ sortBy: v })}
          options={[
            { id: "newest", label: "最新" },
            { id: "name", label: "名称" },
            { id: "manual", label: "手动" }
          ]}
        />
      </SettingRow>
      <SettingToggleRow
        title="显示网站图标"
        desc="自动获取网站 favicon，失败时回退首字母头像"
        on={config.showFavicon}
        onChange={(v) => update({ showFavicon: v })}
      />
      <SettingToggleRow
        title="显示搜索框"
        desc="在书签列表上方按名称/网址/分组过滤"
        on={config.showSearch}
        onChange={(v) => update({ showSearch: v })}
      />
    </>
  );
}

export function FilesConfig({ config, update }: WidgetConfigFieldProps<"files">) {
  /* C8：标量 selector 替代整店订阅（fileBrowserRoot 每键 setExtra 时不再
     重渲其它整店订阅者）。 */
  const fileBrowserRoot = useSettingsStore((s) => s.extra.fileBrowserRoot);
  const setExtra = useSettingsStore((s) => s.setExtra);
  const tr = useT();
  const sortBy = config.sortBy;
  const sortOrder = config.sortOrder;
  /* P2-1：两个路径输入改本地草稿，blur / Enter 提交、Esc 还原——此前逐键
     全量落盘（root 走组件配置整键链、全局根走 setExtra 落盘链）。 */
  const root = useTextDraft(config.root, (v) => update({ root: v }));
  const globalRoot = useTextDraft(fileBrowserRoot, (v) => setExtra({ fileBrowserRoot: v }));
  return (
    <>
      <SettingToggleRow
        title="显示隐藏文件"
        desc="在文件浏览器中显示隐藏文件"
        on={config.showHidden}
        onChange={(v) => update({ showHidden: v })}
      />
      <SettingToggleRow
        title="显示文件大小"
        desc="在文件列表中显示文件大小"
        on={config.showFileSize}
        onChange={(v) => update({ showFileSize: v })}
      />
      <SettingToggleRow
        title="显示修改日期"
        desc="在文件列表中显示最后修改日期"
        on={config.showModifiedDate}
        onChange={(v) => update({ showModifiedDate: v })}
      />
      {/* 排序选项。 */}
      <SettingRow title={tr("排序依据")} desc={tr("目录始终排在文件前面")}>
        <div className="tm-segmented">
          {[
            ["name", tr("名称")],
            ["size", tr("大小")],
            ["modified", tr("修改时间")],
            ["type", tr("类型")]
          ].map(([v, label]) => (
            <button
              key={v}
              className={sortBy === v ? "on" : ""}
              aria-pressed={sortBy === v}
              onClick={() => update({ sortBy: v })}
              data-interactive
            >
              {label}
            </button>
          ))}
        </div>
      </SettingRow>
      <SettingRow title={tr("排序方向")} desc={tr("升序或降序")}>
        <div className="tm-segmented">
          {[
            ["asc", tr("升序")],
            ["desc", tr("降序")]
          ].map(([v, label]) => (
            <button
              key={v}
              className={sortOrder === v ? "on" : ""}
              aria-pressed={sortOrder === v}
              onClick={() => update({ sortOrder: v })}
              data-interactive
            >
              {label}
            </button>
          ))}
        </div>
      </SettingRow>
      {/* B9 名称显示三态（与快捷配置弹层对齐——完整编辑器此前反而缺这项）。 */}
      <SettingRow title={tr("名称显示")} desc={tr("完整、去扩展名或仅图标")}>
        <div className="tm-segmented">
          {[
            ["full", tr("完整")],
            ["noext", tr("无扩展名")],
            ["noname", tr("仅图标")]
          ].map(([v, label]) => (
            <button
              key={v}
              className={config.nameDisplay === v ? "on" : ""}
              aria-pressed={config.nameDisplay === v}
              onClick={() => update({ nameDisplay: v })}
              data-interactive
            >
              {label}
            </button>
          ))}
        </div>
      </SettingRow>
      {/* B5 视图模式（列表 / 内容预览）。 */}
      <SettingRow title={tr("视图")} desc={tr("列表或内容预览（缩略图与文本摘要）")}>
        <div className="tm-segmented">
          {[
            ["list", tr("列表")],
            ["preview", tr("预览")]
          ].map(([v, label]) => (
            <button
              key={v}
              className={config.viewMode === v ? "on" : ""}
              aria-pressed={config.viewMode === v}
              onClick={() => update({ viewMode: v })}
              data-interactive
            >
              {label}
            </button>
          ))}
        </div>
      </SettingRow>
      {/* 快捷 chips。 */}
      <SettingToggleRow
        title={tr("显示快捷目录")}
        desc={tr("顶部一键直达下载/文档/图片等")}
        on={config.showChips}
        onChange={(v) => update({ showChips: v })}
      />
      {/* 每实例根目录 + 路径记忆。 */}
      <SettingRow title={tr("本组件根目录")} desc={tr("留空跟随全局默认文件夹")}>
        <input
          className="tm-text-input"
          {...root.inputProps}
          placeholder={tr("跟随默认")}
          aria-label={tr("本组件根目录")}
          style={{ width: 200 }}
        />
      </SettingRow>
      <SettingToggleRow
        title={tr("记住浏览位置")}
        desc={tr("重启后回到最后浏览的文件夹")}
        on={config.rememberPath}
        onChange={(v) => update({ rememberPath: v })}
      />
      <SettingToggleRow
        title={tr("锁定在根目录内")}
        desc={tr("向上与快捷目录不得跳出本组件根目录")}
        on={config.lockToRoot}
        onChange={(v) => update({ lockToRoot: v })}
      />
      {/**/}
      <SettingToggleRow
        title={tr("实时同步目录")}
        desc={tr("目录内容变化即时刷新（不可用时自动回退 20 秒轮询）")}
        on={config.liveSync}
        onChange={(v) => update({ liveSync: v })}
      />
      <SettingRow title={tr("默认文件夹（全局）")} desc={tr("所有文件浏览组件的根目录（留空为桌面）")}>
        <input
          className="tm-text-input"
          {...globalRoot.inputProps}
          placeholder={tr("桌面")}
          aria-label={tr("默认文件夹")}
          style={{ width: 200 }}
        />
      </SettingRow>
    </>
  );
}

/** 回收站保留期（全局设置，作用于所有屏幕分区）。 */
export function RecycleConfig() {
  /* C8：标量 selector。 */
  const days = useSettingsStore((s) => s.extra.recycleRetentionDays) || 30;
  const setExtra = useSettingsStore((s) => s.setExtra);
  const tr = useT();
  return (
    <SettingRow title={tr("保留天数")} desc={tr("到期自动彻底清除，恢复不可逆")}>
      <div className="tm-segmented">
        {[7, 15, 30, 60, 90].map((d) => (
          <button
            key={d}
            aria-pressed={days === d}
            className={days === d ? "on" : ""}
            onClick={() => setExtra({ recycleRetentionDays: d })}
            data-interactive
          >
            {d}
          </button>
        ))}
      </div>
    </SettingRow>
  );
}

export function HabitConfig({ config, update }: WidgetConfigFieldProps<"habit">) {
  return (
    <>
      <SettingToggleRow
        title="显示已完成"
        desc="在列表中显示已完成的习惯"
        on={config.showCompleted}
        onChange={(v) => update({ showCompleted: v })}
      />
      <SettingToggleRow
        title="显示连续天数"
        desc="在习惯卡片上显示连续打卡天数"
        on={config.showStreak}
        onChange={(v) => update({ showStreak: v })}
      />
      <SettingToggleRow
        title="显示完成计数"
        desc="在标题栏显示今日完成数"
        on={config.showCount}
        onChange={(v) => update({ showCount: v })}
      />
    </>
  );
}

export function TodayOverviewConfig({ config, update }: WidgetConfigFieldProps<"todayoverview">) {
  const tr = useT();
  const maxOf = (key: string, fallback: number) =>
    typeof config[key] === "number" && (config[key] as number) > 0 ? (config[key] as number) : fallback;
  /* P1-1：四个条数上限滑杆拖动期只进草稿、松手（onCommitEnd）一次
     update()——此前逐 input 事件全量走配置写回链。 */
  const maxTasks = useSliderDraft((v) => update({ maxTasks: v }));
  const maxCourses = useSliderDraft((v) => update({ maxCourses: v }));
  const maxDeadlines = useSliderDraft((v) => update({ maxDeadlines: v }));
  const maxEvents = useSliderDraft((v) => update({ maxEvents: v }));
  /* FSet-06：自定义问候语此前逐键 update()（每键一次 JSON.parse + sanitize +
     整包落盘 + 广播）。改本地草稿：输入期不落盘，blur / Enter 提交、Esc 还原。 */
  const greeting = useTextDraft(config.greeting, (v) => update({ greeting: v }));
  return (
    <>
      <SettingToggleRow
        title={tr("显示今日待办")}
        desc={tr("聚合未完成任务与完成进度")}
        on={config.showTasks}
        onChange={(v) => update({ showTasks: v })}
      />
      <SettingToggleRow
        title={tr("显示今日课程")}
        desc={tr("读取课程表小组件的今日课程")}
        on={config.showTimetable}
        onChange={(v) => update({ showTimetable: v })}
      />
      <SettingToggleRow
        title={tr("显示今日日程")}
        desc={tr("聚合全部日历小组件的今日事件（含重复规则）")}
        on={config.showEvents}
        onChange={(v) => update({ showEvents: v })}
      />
      <SettingToggleRow
        title={tr("显示截止日期")}
        desc={tr("已到期或 24 小时内的截止任务")}
        on={config.showDeadlines}
        onChange={(v) => update({ showDeadlines: v })}
      />
      <SettingToggleRow
        title={tr("显示天气")}
        desc={tr("标题栏的当前天气与高低温")}
        on={config.showWeather}
        onChange={(v) => update({ showWeather: v })}
      />
      <SettingToggleRow
        title={tr("显示问候语")}
        desc={tr("按时段显示问候或自定义文本")}
        on={config.showGreeting}
        onChange={(v) => update({ showGreeting: v })}
      />
      <SettingToggleRow
        title={tr("显示今日专注")}
        desc={tr("今日番茄轮数与专注时长")}
        on={config.showFocus}
        onChange={(v) => update({ showFocus: v })}
      />
      <SettingRow id="widget.config.todayoverview.greeting" title={tr(ROW_GREETING)} desc={tr("留空则按时段自动问候")}>
        <input
          className="tm-text-input"
          placeholder={tr("早上好")}
          aria-label={tr(ROW_GREETING)}
          {...greeting.inputProps}
          style={{ width: 200 }}
        />
      </SettingRow>
      <SettingRow title={tr("待办条数上限")} desc={tr("概览中最多显示的待办行数")}>
        <Slider
          label="待办条数上限"
          value={maxTasks.draft ?? maxOf("maxTasks", 5)}
          min={1}
          max={12}
          step={1}
          onChange={maxTasks.slide}
          onCommitEnd={maxTasks.commitEnd}
        />
      </SettingRow>
      <SettingRow title={tr("课程条数上限")} desc={tr("概览中最多显示的课程行数")}>
        <Slider
          label="课程条数上限"
          value={maxCourses.draft ?? maxOf("maxCourses", 6)}
          min={1}
          max={12}
          step={1}
          onChange={maxCourses.slide}
          onCommitEnd={maxCourses.commitEnd}
        />
      </SettingRow>
      <SettingRow title={tr("截止条数上限")} desc={tr("概览中最多显示的截止行数")}>
        <Slider
          label="截止条数上限"
          value={maxDeadlines.draft ?? maxOf("maxDeadlines", 5)}
          min={1}
          max={12}
          step={1}
          onChange={maxDeadlines.slide}
          onCommitEnd={maxDeadlines.commitEnd}
        />
      </SettingRow>
      <SettingRow title={tr("日程条数上限")} desc={tr("概览中最多显示的日历事件行数")}>
        <Slider
          label="日程条数上限"
          value={maxEvents.draft ?? maxOf("maxEvents", 5)}
          min={1}
          max={12}
          step={1}
          onChange={maxEvents.slide}
          onCommitEnd={maxEvents.commitEnd}
        />
      </SettingRow>
    </>
  );
}

export function CountdownConfig({ config, update }: WidgetConfigFieldProps<"countdown">) {
  const tr = useT();
  /* P1-1：默认预设滑杆走草稿、松手一次 update()。 */
  const defaultPreset = useSliderDraft((v) => update({ defaultPreset: v }));
  return (
    <>
      <SettingRow title={tr("默认预设")} desc={tr("启动时的默认倒计时时长（分钟）")}>
        <Slider
          label="默认预设"
          value={defaultPreset.draft ?? config.defaultPreset}
          min={1}
          max={120}
          step={1}
          suffix="分钟"
          onChange={defaultPreset.slide}
          onCommitEnd={defaultPreset.commitEnd}
        />
      </SettingRow>
      <SettingToggleRow
        title="完成后自动循环"
        desc="倒计时结束后自动重新开始"
        on={config.loopAfterComplete}
        onChange={(v) => update({ loopAfterComplete: v })}
      />
      <SettingToggleRow
        title="结束时通知"
        desc="倒计时结束时弹出系统通知"
        on={config.notifyOnEnd}
        onChange={(v) => update({ notifyOnEnd: v })}
      />
      <SettingToggleRow
        title="显示秒数"
        desc="在倒计时中显示秒数"
        on={config.showSeconds}
        onChange={(v) => update({ showSeconds: v })}
      />
      <SettingToggleRow
        title="显示快捷预设"
        desc="在表盘下方显示常用的时长快捷按钮"
        on={config.showPresets}
        onChange={(v) => update({ showPresets: v })}
      />
      {/* 2026-10-19 全量设置项核查：以下三项 CountdownWidget 一直在读，但全项目
          没有任何写入入口——用户只能吃 schema 默认值（结束音开 / 联动番茄钟关 /
          托盘时间开）。补上开关，与组件读取口径一致（`!== false` / `!!`）。 */}
      <SettingToggleRow
        title="结束提示音"
        desc="倒计时归零时播放提示音"
        on={config.endSound}
        onChange={(v) => update({ endSound: v })}
      />
      <SettingToggleRow
        title="联动番茄钟"
        desc="倒计时结束后自动进入番茄钟休息阶段"
        on={config.linkPomodoro}
        onChange={(v) => update({ linkPomodoro: v })}
      />
      <SettingToggleRow
        title="托盘显示剩余时间"
        desc="计时中在系统托盘提示区显示剩余时长（仅桌面端）"
        on={config.trayTime}
        onChange={(v) => update({ trayTime: v })}
      />
    </>
  );
}
