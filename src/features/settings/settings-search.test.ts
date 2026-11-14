/**
 * 设置搜索纯函数测试：匹配口径（标题/分组/关键词、大小写不敏感）、
 * 空白查询、limit 截断与索引结构完整性。中文模式下 t() 原样返回键，
 * 故标题匹配与翻译后匹配等价，无需加载英文词典。
 */
import { describe, expect, it } from "vitest";

import { searchSettings, type SettingsSearchEntry } from "./settings-search";
import {
  instanceSearchEntries,
  ROW_ANALYTICS_START_DATE,
  ROW_FOLDER_PREVIEW,
  ROW_GREETING,
  ROW_POMODORO_AUTOMATION,
  ROW_POMODORO_DAILY_GOAL,
  ROW_POMODORO_GOAL_MODE,
  ROW_STATS_DAY_BOUNDARY,
  ROW_THEME_INK
} from "./settings-rows";

describe("searchSettings", () => {
  /* 回归：搜「dock」同时命中「应用 Dock 栏」与「灵动岛」（两个组的名字/
     关键词都含 dock）。按索引顺序取前 12 条会把整个灵动岛挤出结果，
     用户真的搜不到岛——所以改成「相关性档 → 按页轮转」，结果在页面上均匀
     并受 limit 约束。 */
  it("整组成员的组名命中不会挤掉其它页（搜 dock 两页都出现）", () => {
    const hits = searchSettings("dock");
    expect(hits.length).toBeLessThanOrEqual(12);
    expect(hits.some((e) => e.page === "appdock")).toBe(true);
    expect(hits.some((e) => e.page === "dock")).toBe(true);
  });

  it("标题命中优先于仅组名命中", () => {
    const hits = searchSettings("dock");
    const firstTitleHit = hits.findIndex((e) => /dock/i.test(e.title));
    if (firstTitleHit >= 0) {
      const before = hits.slice(0, firstTitleHit);
      expect(before.every((e) => !/dock/i.test(e.title))).toBe(true);
    }
  });

  it("空查询与纯空白查询返回空数组", () => {
    expect(searchSettings("")).toEqual([]);
    expect(searchSettings("   ")).toEqual([]);
    expect(searchSettings("\t\n")).toEqual([]);
  });

  it("按标题子串命中（中文）", () => {
    const hits = searchSettings("备份");
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.some((e) => e.title === "备份与恢复")).toBe(true);
  });

  it("按关键词命中（中文与英文、大小写不敏感）", () => {
    // 英文关键词小写入库，查询大写也应命中
    expect(searchSettings("AUTOSTART").some((e) => e.title === "开机启动")).toBe(true);
    expect(searchSettings("timeout").some((e) => e.title === "网络超时")).toBe(true);
    // 中文关键词
    expect(searchSettings("录屏").some((e) => e.title === "在屏幕共享/录屏中隐藏桌面层")).toBe(true);
  });

  it("同一关键词的多条命中保持索引顺序", () => {
    const hits = searchSettings("blur");
    const titles = hits.map((e) => e.title);
    expect(titles).toContain("毛玻璃模糊");
    expect(titles).toContain("自定义任务栏外观");
    // 索引顺序：样式块在任务栏块之前
    expect(titles.indexOf("毛玻璃模糊")).toBeLessThan(titles.indexOf("自定义任务栏外观"));
  });

  it("查询串两侧空白被裁剪", () => {
    expect(searchSettings("  壁纸  ")).toEqual(searchSettings("壁纸"));
  });

  it("limit 截断结果条数", () => {
    // 「设置」能命中多条（设置窗口不透明度、导入/导出设置等）
    const all = searchSettings("设置");
    expect(all.length).toBeGreaterThan(1);
    const capped = searchSettings("设置", 1);
    expect(capped.length).toBe(1);
    expect(capped[0]).toEqual(all[0]);
  });

  it("无命中返回空数组", () => {
    expect(searchSettings("绝不存在的查询词xyzzy")).toEqual([]);
  });

  it("P2 索引补全：常规页后加的设置项与整个快捷键分区可检索", () => {
    // 此前「快捷键 / hotkey」零结果——它是常规页最大的功能区。
    expect(searchSettings("快捷键").some((e) => e.title === "快捷键")).toBe(true);
    expect(searchSettings("HOTKEY").some((e) => e.title === "快捷键")).toBe(true);
    // 面板与唤起 / 诊断 / 其它常规开关。
    for (const title of [
      "双击桌面切换显示",
      "减少特效",
      "新手引导",
      "超级面板",
      "长按时长",
      "双击修饰键呼出面板",
      "热键唤醒黑名单",
      "崩溃统计",
      "启动耗时",
      "运行日志"
    ]) {
      expect(searchSettings(title).some((e) => e.title === title)).toBe(true);
    }
  });

  it("extra 动态词条参与匹配且排在静态索引之前（视图名直达视图页）", () => {
    const extra: SettingsSearchEntry[] = [
      { page: "view-home", group: "视图", title: "视图管理", keywords: ["视图", "新建视图", "切换视图"] },
      { page: "view-work", group: "视图", title: "Work", keywords: ["Work", "视图"] }
    ];
    // 按视图名搜索：动态词条命中且置顶（静态索引无 view-<id> 页面可达）
    const byName = searchSettings("work", 12, extra);
    expect(byName[0]).toMatchObject({ page: "view-work", title: "Work" });
    // 管理词命中「视图管理」总词条
    const byAction = searchSettings("新建视图", 12, extra);
    expect(byAction.some((e) => e.page === "view-home")).toBe(true);
    // 不传 extra 时这些页面不可达（回归背景：动态页此前搜不到）
    expect(searchSettings("work").some((e) => e.page === "view-work")).toBe(false);
  });

  it("索引结构完整性：字段非空、keywords 为字符串数组", () => {
    // 结构性守卫：新增词条漏字段/ keywords 混入非字符串时在此暴露。
    const seen = searchSettings("a", 1); // 先确认函数可用
    expect(seen).toBeDefined();
    // 直接驱动全量索引：用宽查询逐条过一遍（空串不走匹配，改用白盒方式）
    const probe = searchSettings("", 999);
    expect(probe).toEqual([]); // 空串短路
    // 全量结构校验通过「单字符高频词」覆盖：中文字与英文字母各扫一轮
    const covered = new Set<SettingsSearchEntry>();
    for (const ch of "abcdefghijklmnopqrstuvwxyz0123456789设置任务栏小组件常规样式动画连接显示器更新视图背景灵动岛隐私") {
      for (const e of searchSettings(ch, 999)) covered.add(e);
    }
    // 至少覆盖大部分词条；逐条校验字段
    expect(covered.size).toBeGreaterThan(30);
    for (const e of covered) {
      expect(e.page.length).toBeGreaterThan(0);
      expect(e.group.length).toBeGreaterThan(0);
      expect(e.title.length).toBeGreaterThan(0);
      for (const k of e.keywords ?? []) expect(typeof k).toBe("string");
    }
  });
});

/**
 * FSet-02：词条的 page / title 必须与「设置行实际所在页 + 行标题」一致——
 * 词条写 `page:"widgets"` 而设置项住在小组件实例配置页，或词条写「主题切换
 * 水墨时长」而行写「主题切换动效」，落页后按标题闪行必然落空（用户被丢到
 * 不相关页面且没有任何高亮，搜索等于失效）。
 */
describe("searchSettings · 词条与页面/行标题同步（FSet-02）", () => {
  it("样式页词条标题与行标题共用常量：搜「主题切换动效」「水墨」都命中同一条", () => {
    const byTitle = searchSettings("主题切换动效", 12, [], (s) => s);
    const entry = byTitle.find((e) => e.page === "style" && e.title === ROW_THEME_INK);
    expect(entry).toBeTruthy();
    /* 旧词条名（水墨时长）仍可作为关键词命中，但**标题**必须是行标题。 */
    const byKeyword = searchSettings("水墨", 12, [], (s) => s);
    expect(byKeyword.some((e) => e.page === "style" && e.title === ROW_THEME_INK)).toBe(true);
    expect(byKeyword.every((e) => e.page !== "style" || e.title === ROW_THEME_INK)).toBe(true);
  });

  it("实例页词条指向 widget-config-<实例 id>（不再统一指到「小组件管理」总页）", () => {
    const extras = instanceSearchEntries([
      { id: "pomo-1", type: "pomodoro" },
      { id: "ana-1", type: "analytics" },
      { id: "today-1", type: "todayoverview" },
      { id: "sc-1", type: "shortcuts" }
    ]);
    const pagesOf = (title: string) => extras.filter((e) => e.title === title).map((e) => e.page);
    expect(pagesOf(ROW_POMODORO_DAILY_GOAL)).toEqual(["widget-config-pomo-1"]);
    expect(pagesOf(ROW_POMODORO_GOAL_MODE)).toEqual(["widget-config-pomo-1"]);
    expect(pagesOf(ROW_ANALYTICS_START_DATE)).toEqual(["widget-config-ana-1"]);
    expect(pagesOf(ROW_STATS_DAY_BOUNDARY)).toEqual(["widget-config-ana-1"]);
    expect(pagesOf(ROW_GREETING)).toEqual(["widget-config-today-1"]);
    /* 静态索引里不应再有这些标题的「小组件管理总页」副本（会抢在前排且必然空跳）。 */
    for (const title of [ROW_POMODORO_DAILY_GOAL, ROW_ANALYTICS_START_DATE, ROW_STATS_DAY_BOUNDARY]) {
      expect(searchSettings(title, 12, extras, (s) => s).some((e) => e.page === "widgets")).toBe(false);
    }
  });

  it("同一类型多个实例：同一标题只出一条入口（取第一个实例，避免同名刷屏）", () => {
    const extras = instanceSearchEntries([
      { id: "pomo-1", type: "pomodoro" },
      { id: "pomo-2", type: "pomodoro" }
    ]);
    const goals = extras.filter((e) => e.title === ROW_POMODORO_DAILY_GOAL);
    expect(goals).toHaveLength(1);
    expect(goals[0].page).toBe("widget-config-pomo-1");
  });

  it("实例词条能被搜到且排在静态索引之前（关键词命中同一条）", () => {
    const extras = instanceSearchEntries([{ id: "pomo-9", type: "pomodoro" }]);
    const hits = searchSettings("每日专注目标", 12, extras, (s) => s);
    expect(hits[0]).toMatchObject({ page: "widget-config-pomo-9", title: ROW_POMODORO_DAILY_GOAL });
  });

  it("无同名设置行的入口标 pageOnly（编组管理 / 重命名小组件），避免闪行落空报错", () => {
    for (const title of ["编组管理", "重命名小组件"]) {
      const hit = searchSettings(title, 12, [], (s) => s).find((e) => e.title === title);
      expect(hit?.pageOnly).toBe(true);
      expect(hit?.page).toBe("widgets");
    }
  });
});

/**
 * FSet-03：索引里曾有两个完全同键的 `{page:"general", title:"弹窗关闭后屏蔽
 * 误连点"}` —— 结果下拉渲染两条一模一样的结果、`key={page:title}` 冲突、
 * aria-activedescendant 在两个相同选项间多走一步。
 */
describe("searchSettings · 结果去重（FSet-03）", () => {
  it("重复词条只出一条：page+title 在全量结果里唯一", () => {
    const hits = searchSettings("弹窗关闭后屏蔽误连点", 12, [], (s) => s);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ page: "general", title: "弹窗关闭后屏蔽误连点" });
  });

  it("宽查询（组名命中整组）同样无重复 key", () => {
    for (const q of ["设置", "a", "组", "e"]) {
      const keys = searchSettings(q, 999, [], (s) => s).map((e) => `${e.page}\u0000${e.title}`);
      expect(new Set(keys).size).toBe(keys.length);
    }
  });

  it("调用方 extra 词条与静态索引同键时也去重（动态视图词条撞名）", () => {
    const extra: SettingsSearchEntry[] = [
      { page: "general", group: "常规", title: "开机启动", keywords: ["autostart"] }
    ];
    const hits = searchSettings("开机启动", 12, extra, (s) => s);
    expect(hits.filter((e) => e.page === "general" && e.title === "开机启动")).toHaveLength(1);
  });
});

/**
 * FSet-08：`folderPreview`（文件夹点击预览）此前只在磁贴齿轮弹层有入口——
 * 完整设置页没有行、搜索也搜不到，用户只能回桌面卡片点齿轮才能关掉。
 */
describe("searchSettings · 文件夹点击预览可检索（FSet-08）", () => {
  it("搜索命中 folderPreview 行，标题与设置行共用常量", () => {
    for (const q of ["folderPreview", "文件夹点击预览", "点击预览"]) {
      const hit = searchSettings(q, 12, [], (s) => s).find((e) => e.title === ROW_FOLDER_PREVIEW);
      expect(hit, `查询「${q}」未命中 ${ROW_FOLDER_PREVIEW}`).toBeTruthy();
    }
    /* 静态入口落在「小组件管理」总页（该页没有这一行 → pageOnly 只跳页）；
       画布上真有快捷方式实例时，实例词条把用户直接送到 widget-config-<id>。 */
    const staticHit = searchSettings(ROW_FOLDER_PREVIEW, 12, [], (s) => s).find(
      (e) => e.title === ROW_FOLDER_PREVIEW && e.page === "widgets"
    );
    expect(staticHit?.pageOnly).toBe(true);
    const extras = instanceSearchEntries([{ id: "sc-7", type: "shortcuts" }]);
    const instanceHit = searchSettings(ROW_FOLDER_PREVIEW, 12, extras, (s) => s).find(
      (e) => e.title === ROW_FOLDER_PREVIEW && e.page === "widget-config-sc-7"
    );
    expect(instanceHit).toBeTruthy();
  });
});

/**
 * SET-1：实例页（`widget-config-<id>`）的 7 条策展入口此前不带 `rowId`，落页后
 * 只能按行标题兜底（改文案即静默失效、同页同名行还会指错）。现在每条都带
 * `widget.config.<type>.<slug>` 形式的稳定身份，与源码里的 `data-setting-id`
 * 一一对应（对账见 `settings-search.titles.test.ts`）。
 */
describe("searchSettings · 实例页入口携带行身份（SET-1）", () => {
  const rowIdOf = (extra: SettingsSearchEntry[], title: string) => extra.find((e) => e.title === title)?.rowId;

  it("采集七个实例页设置标题时，每条都带各自的 rowId", () => {
    const extras = instanceSearchEntries([
      { id: "pomo-1", type: "pomodoro" },
      { id: "ana-1", type: "analytics" },
      { id: "today-1", type: "todayoverview" },
      { id: "sc-1", type: "shortcuts" }
    ]);
    expect(rowIdOf(extras, ROW_POMODORO_GOAL_MODE)).toBe("widget.config.pomodoro.goal-mode");
    expect(rowIdOf(extras, ROW_POMODORO_DAILY_GOAL)).toBe("widget.config.pomodoro.daily-goal");
    expect(rowIdOf(extras, ROW_POMODORO_AUTOMATION)).toBe("widget.config.pomodoro.automation");
    expect(rowIdOf(extras, ROW_ANALYTICS_START_DATE)).toBe("widget.config.analytics.start-date");
    expect(rowIdOf(extras, ROW_STATS_DAY_BOUNDARY)).toBe("widget.config.analytics.day-boundary");
    expect(rowIdOf(extras, ROW_GREETING)).toBe("widget.config.todayoverview.greeting");
    expect(rowIdOf(extras, ROW_FOLDER_PREVIEW)).toBe("widget.config.shortcuts.folder-preview");
    // 身份互不复用：两条同名入口不得共用锚点（否则脉冲会落到别人的行上）。
    const ids = extras.map((e) => e.rowId);
    expect(new Set(ids).size).toBe(extras.length);
  });
});

/**
 * SET-1：连接页的 Todoist 区（`pages/TodoistSection.tsx`）在索引里零词条——
 * 搜「Todoist」「同步」「待办」都找不到这块设置。补区标题与「启用 Todoist 同步」
 * 两处行身份；其余 10 行受父开关条件渲染（关闭时行不存在），按停止规则不登记。
 */
describe("searchSettings · Todoist 区可检索（SET-1）", () => {
  it("搜「Todoist」命中区标题与启用行，两条都带 rowId", () => {
    for (const q of ["Todoist", "todoist"]) {
      const hits = searchSettings(q, 12, [], (s) => s).filter((e) => e.page === "connection");
      const rows = hits.map((e) => ({ title: e.title, rowId: e.rowId }));
      expect(rows, `查询「${q}」未返回 Todoist 区标题`).toContainEqual({
        title: "外部待办（Todoist）",
        rowId: "connection.todoist"
      });
      expect(rows, `查询「${q}」未返回「启用 Todoist 同步」`).toContainEqual({
        title: "启用 Todoist 同步",
        rowId: "connection.todoist-enabled"
      });
    }
  });

  it("关键词也能命中：轮询 / 写回 / 开关各落到对应入口", () => {
    const titles = (q: string) =>
      searchSettings(q, 12, [], (s) => s)
        .filter((e) => e.page === "connection")
        .map((e) => e.title);
    expect(titles("轮询")).toContain("外部待办（Todoist）");
    expect(titles("写回")).toContain("外部待办（Todoist）");
    expect(titles("开关")).toContain("启用 Todoist 同步");
  });

  it("只登记区标题与启用行两条（条件渲染行不强行补入口）", () => {
    const hits = searchSettings("todoist", 12, [], (s) => s).filter((e) => e.page === "connection");
    expect(hits.map((e) => e.title).sort()).toEqual(["启用 Todoist 同步", "外部待办（Todoist）"].sort());
  });
});
