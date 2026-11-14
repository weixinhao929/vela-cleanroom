/**
 * 设置行标题常量与「实例页词条表」（FSet-02）。
 *
 * 静态索引里的词条与设置行各有稳定身份（`rowId` ↔ `data-setting-id`），标题
 * 只负责展示与兜底；但**两侧文案仍应同源**——词条写「主题切换水墨时长」、行写
 * 「主题切换动效」时，身份未登记的旧入口（含本模块的实例页词条）按标题兜底会
 * 空跳（用户被丢到正确页面却没有任何高亮，看起来像搜索失效）。需要跨文件复用
 * 的行标题统一放这里。
 *
 * `INSTANCE_ROW_ENTRIES` 解决另一类漂移：这些设置项住在**小组件实例配置页**
 * （`widget-config-<instanceId>`），静态索引表达不了运行时的实例 id，于是
 * 词条曾指向「小组件管理」总页（page: "widgets"）——页面不相关、行也找不到。
 * SettingsView 现在按画布上真实存在的实例生成词条，页面与行都对得上；这里
 * **策展的 7 条**同时带上稳定 `rowId`（`widget.config.<type>.<slug>`，与源码里
 * 的 `data-setting-id` 同名），落页后按身份闪行；其余实例行没有词条，仍按
 * 行标题兜底定位。
 */
import type { SettingsSearchEntry } from "./settings-search";

/** 样式页：主题切换动效时长滑条（[INK-DUR]）。 */
export const ROW_THEME_INK = "主题切换动效";
/** 统计（analytics）实例页：累计专注起始日期。 */
export const ROW_ANALYTICS_START_DATE = "累计专注起始日期";
/** 统计（analytics）实例页：统计日界（虚拟午夜）。 */
export const ROW_STATS_DAY_BOUNDARY = "统计日界";
/** 番茄钟实例页：每日目标方式 / 每日专注目标。 */
export const ROW_POMODORO_GOAL_MODE = "每日目标方式";
export const ROW_POMODORO_DAILY_GOAL = "每日专注目标";
/** 番茄钟实例页：专注自动化分区标题。 */
export const ROW_POMODORO_AUTOMATION = "专注自动化";
/** 今日概览实例页：自定义问候语。 */
export const ROW_GREETING = "自定义问候语";
/** 快捷方式实例页：文件夹点击预览（FSet-08）。 */
export const ROW_FOLDER_PREVIEW = "文件夹点击预览";

/** 实例配置页里的可跳行：`{ 词条标题, 行身份, 关键词 }`。 */
type InstanceRow = { title: string; rowId: string; keywords: string[] };

/* 实例页的行身份：`widget.config.<type>.<slug>`，与各配置页里的
   `data-setting-id` 同串（对账见 `settings-search.titles.test.ts`）。
   刻意写成常量而不是条目里的 `rowId: "…"` 字面量——对账测试把源码里的
   `rowId: "…"` 当作「页面侧登记」，索引自己的条目表不该为它自我作证
   （否则漏写锚点也照样绿）。 */
const ROW_ID_POMODORO_GOAL_MODE = "widget.config.pomodoro.goal-mode";
const ROW_ID_POMODORO_DAILY_GOAL = "widget.config.pomodoro.daily-goal";
const ROW_ID_POMODORO_AUTOMATION = "widget.config.pomodoro.automation";
const ROW_ID_ANALYTICS_START_DATE = "widget.config.analytics.start-date";
const ROW_ID_STATS_DAY_BOUNDARY = "widget.config.analytics.day-boundary";
const ROW_ID_GREETING = "widget.config.todayoverview.greeting";
const ROW_ID_FOLDER_PREVIEW = "widget.config.shortcuts.folder-preview";

/**
 * 小组件类型 → 该类型「更多设置」页里可检索的设置行。
 * 只登记**静态索引无法表达**的实例页条目（页面 id 依赖运行时实例）。
 */
export const INSTANCE_ROW_ENTRIES: Record<string, InstanceRow[]> = {
  pomodoro: [
    {
      title: ROW_POMODORO_GOAL_MODE,
      rowId: ROW_ID_POMODORO_GOAL_MODE,
      keywords: ["pomodoro", "goal", "番茄钟", "目标", "轮数", "时长"]
    },
    {
      title: ROW_POMODORO_DAILY_GOAL,
      rowId: ROW_ID_POMODORO_DAILY_GOAL,
      keywords: ["pomodoro", "goal", "番茄钟", "目标", "轮", "分钟"]
    },
    {
      title: ROW_POMODORO_AUTOMATION,
      rowId: ROW_ID_POMODORO_AUTOMATION,
      keywords: ["automation", "自动化", "自动化规则", "触发", "条件", "进程", "事件", "专注自动化"]
    }
  ],
  analytics: [
    {
      title: ROW_ANALYTICS_START_DATE,
      rowId: ROW_ID_ANALYTICS_START_DATE,
      keywords: ["analytics", "统计", "起始", "专注统计", "累计专注"]
    },
    {
      title: ROW_STATS_DAY_BOUNDARY,
      rowId: ROW_ID_STATS_DAY_BOUNDARY,
      keywords: ["virtual midnight", "虚拟午夜", "午夜", "熬夜", "统计口径", "跨天", "统计日界"]
    }
  ],
  todayoverview: [
    {
      title: ROW_GREETING,
      rowId: ROW_ID_GREETING,
      keywords: ["greeting", "问候", "问候语", "问候语设置", "早安", "午安", "晚安", "文案"]
    }
  ],
  shortcuts: [
    {
      title: ROW_FOLDER_PREVIEW,
      rowId: ROW_ID_FOLDER_PREVIEW,
      keywords: ["folder preview", "folderPreview", "共享文件夹", "文件夹", "点击预览", "预览"]
    }
  ]
};

/**
 * 按画布上的实例生成实例页词条：同一设置项（标题）只出一条入口——多实例
 * 时取第一个，避免搜索结果里同名项刷屏（12 条上限很容易被挤爆）。
 * 策展的 7 条带 `rowId`，落页按身份闪行；没有词条的实例行不受影响。
 */
export function instanceSearchEntries(instances: { id: string; type: string }[]): SettingsSearchEntry[] {
  const out: SettingsSearchEntry[] = [];
  const seen = new Set<string>();
  for (const inst of instances) {
    const rows = INSTANCE_ROW_ENTRIES[inst.type];
    if (!rows) continue;
    for (const row of rows) {
      if (seen.has(row.title)) continue;
      seen.add(row.title);
      out.push({
        page: `widget-config-${inst.id}`,
        group: "小组件",
        title: row.title,
        rowId: row.rowId,
        keywords: row.keywords
      });
    }
  }
  return out;
}
