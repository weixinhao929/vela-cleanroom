/**
 * 小组件配置声明（M4 / ADR-0014）：**唯一来源**。
 *
 * 每个字段在这里声明一次，同时带：
 *  - 数据形状：类型、默认值、取值范围/枚举、可选的解析变换；
 *  - 元数据：文案、生效形态（canvas / tile / mini）、入口（settings /
 *    quick-config）、quick 弹层呈现、倍率字段的消费点。
 *
 * 派生关系（全部自动，不允许再手写第二份）：
 *  - `config-schemas.ts` 由本表构建 zod schema，派生默认值 / 清洗 / 校验；
 *  - `quick-config-fields.ts` 由本表派生 `QUICK_CONFIG_FIELDS` /
 *    `MINI_HONORED_FIELDS`（零 zod 依赖，主 chunk 不连带 32 份 schema）；
 *  - 单测扫描源码核对：tile 形态读取 ⊆ 本表 tile 作用域、倍率消费点真实存在。
 *
 * 刻意不做：本表不生成表单布局。设置页 UI 仍手写（ADR-0005 / ADR-0014
 * 决策 3），这里只负责数据、默认值、校验与白名单。
 */

type ConfigScope = "canvas" | "tile" | "mini";
type ConfigEntry = "settings" | "quick-config";

export type QuickFieldDef =
  | { kind: "toggle"; key: string; label: string }
  | { kind: "segment"; key: string; label: string; options: { id: string; label: string }[] }
  | { kind: "slider" | "stepper"; key: string; label: string; min: number; max: number; step?: number; suffix?: string }
  | { kind: "color"; key: string; label: string }
  | { kind: "zones"; key: string; label: string };

/** quick 弹层的呈现方式（数值边界取自字段本身，避免两处漂移）。 */
type QuickMeta = {
  kind: QuickFieldDef["kind"];
  options?: readonly { id: string; label: string }[];
  step?: number;
  suffix?: string;
};

/**
 * 字段元数据。只有驱动 UI/契约的字段需要写：
 *  - `label`：quick 弹层的文案（settings 文案仍在手写 UI 里）；
 *  - `scope`：生效形态，默认 `["canvas"]`；tile = 灵动岛磁贴，mini = 侧栏/杂项迷你卡；
 *  - `entry`：入口，默认 `["settings"]`；quick 字段加 `"quick-config"`；
 *    纯数据字段写 `[]`（组件自己写入，不给用户开关）；
 *  - `consumes` + `multiplier`：倍率类字段声明真实消费点（CSS 变量/源码令牌），
 *    门禁要求至少一个令牌在源码里存在。
 */
type FieldMeta = {
  label?: string;
  scope?: readonly ConfigScope[];
  entry?: readonly ConfigEntry[];
  quick?: QuickMeta;
  consumes?: readonly string[];
  multiplier?: boolean;
};

type Opts = { m?: FieldMeta; req?: true; opt?: true; xf?: (v: number) => number };

export type FieldSpec =
  | ({ t: "bool"; d: boolean } & Opts)
  | ({ t: "int"; d: number; min: number; max: number } & Opts)
  | ({ t: "float"; d: number; min: number; max: number } & Opts)
  | ({ t: "number"; d: number } & Opts)
  | ({ t: "enum"; d: string; opts: readonly string[] } & Opts)
  | ({ t: "string"; d: string; pattern?: RegExp } & Opts)
  | ({ t: "any" } & Opts)
  | ({ t: "obj"; shape: SpecShape } & Opts)
  | ({ t: "array"; item: FieldSpec; d: readonly unknown[] } & Opts)
  | ({ t: "record"; value: FieldSpec; d: Record<string, unknown> } & Opts);

export type SpecShape = Record<string, FieldSpec>;

type WidgetSpec = {
  fields: SpecShape;
  /** 空 schema 的类型写明为什么没有 widget-config 字段（防误以为漏登记）。 */
  note?: string;
};

/** 画笔粗细取值范围单一来源（FW1-11）：schema / 设置页 / 画布内滑杆共用。 */
export const SKETCH_BRUSH_MIN = 1;
export const SKETCH_BRUSH_MAX = 20;

/* 返回值刻意保留字面量 `t`（不用统一标注 FieldSpec）：`WidgetConfigOf` 靠
   每个字段的判别式推导类型，标注成联合会把全部字段退化成 unknown。 */
const bool = (d: boolean, o: Opts = {}) => ({ t: "bool" as const, d, ...o });
const boolOpt = (o: Opts = {}) => ({ t: "bool" as const, d: false, ...o, opt: true as const });
const int = (d: number, min: number, max: number, o: Opts = {}) => ({ t: "int" as const, d, min, max, ...o });
const fnum = (d: number, min: number, max: number, o: Opts = {}) => ({ t: "float" as const, d, min, max, ...o });
const num = (d: number, o: Opts = {}) => ({ t: "number" as const, d, ...o });
const en = <const T extends readonly [string, ...string[]]>(d: T[number], opts: T, o: Opts = {}) => ({
  t: "enum" as const,
  d,
  opts,
  ...o
});
const str = (d: string, o: Opts = {}, pattern?: RegExp) => ({ t: "string" as const, d, pattern, ...o });
const any = (o: Opts = {}) => ({ t: "any" as const, ...o });
const arr = <I extends FieldSpec>(item: I, d: readonly unknown[] = [], o: Opts = {}) => ({
  t: "array" as const,
  item,
  d,
  ...o
});
const rec = <V extends FieldSpec>(value: V, d: Record<string, unknown> = {}, o: Opts = {}) => ({
  t: "record" as const,
  value,
  d,
  ...o
});
const obj = <S extends SpecShape>(shape: S, o: Opts = {}) => ({ t: "obj" as const, shape, ...o });

/* ---- 元数据捷径：quick 字段（label 必填，边界由字段类型提供） ---- */
const scope = (...extra: ConfigScope[]): ConfigScope[] => ["canvas", ...extra];
const q = (label: string, quick: QuickMeta, ...extra: ConfigScope[]): FieldMeta => ({
  label,
  entry: ["settings", "quick-config"],
  quick,
  ...(extra.length ? { scope: scope(...extra) } : {})
});
const qToggle = (label: string, ...extra: ConfigScope[]) => q(label, { kind: "toggle" }, ...extra);
const qSegment = (label: string, options: { id: string; label: string }[], ...extra: ConfigScope[]) =>
  q(label, { kind: "segment", options }, ...extra);
const qSlider = (label: string, step: number, suffix: string, ...extra: ConfigScope[]) =>
  q(label, { kind: "slider", step, suffix }, ...extra);
const qStepper = (label: string, suffix: string, ...extra: ConfigScope[]) =>
  q(label, { kind: "stepper", suffix }, ...extra);
const qColor = (label: string, ...extra: ConfigScope[]) => q(label, { kind: "color" }, ...extra);
const qZones = (label: string, ...extra: ConfigScope[]) => q(label, { kind: "zones" }, ...extra);
/** 纯数据字段：组件写入、用户不可配，也不进 quick。 */
const dataOnly = (...extra: ConfigScope[]): FieldMeta => ({ entry: [], scope: scope(...extra) });
/** 磁贴会读、但 quick 弹层刻意不给的字段（设置页有入口）。 */
const tileReadOnly = (): FieldMeta => ({ entry: ["settings"], scope: scope("tile") });

/** 快捷方式条目（数组逐条校验；字段无默认值，缺字段的条目整条丢弃）。 */
const shortcutItem = obj(
  {
    id: str("", { req: true }),
    label: str("", { req: true }),
    path: str("", { req: true }),
    kind: en("url", ["url", "folder", "file"]),
    missing: boolOpt()
  },
  { req: true }
);

/** 快捷方式文件夹（同上，逐条校验）。 */
const shortcutFolderItem = obj(
  {
    id: str("", { req: true }),
    label: str("", { req: true }),
    childIds: arr(str("")),
    sort: en("free", ["free", "name", "time"], { req: true, opt: true })
  },
  { req: true }
);

/** 自定义快捷方式列表：逐条校验，损坏条目只丢自己（不整表清空）。 */
const shortcutList = arr(shortcutItem);

const gridPosition = obj({ x: int(0, 0, 63), y: int(0, 0, 255) });
const countdownTarget = obj(
  {
    id: str("", { req: true }),
    label: str("", { req: true }),
    date: str("", { req: true }, /^\d{4}-\d{2}-\d{2}$/)
  },
  { req: true }
);

/** 各小组件类型 → 配置声明。无 widget-config 字段的类型也保留空声明，
 *  保证「34 个注册类型都有 schema」这一契约可被机器核对。 */
export const WIDGET_CONFIG_SPECS = {
  clock: {
    fields: {
      showSeconds: bool(true, { m: qToggle("显示秒", "tile", "mini") }),
      showDate: bool(true),
      showWeekday: bool(true),
      transparent: bool(false),
      /* 时区是 16 选 1，磁贴与侧栏迷你卡都会读（展示该实例的时区时间），
         quick 弹层放不下选择器（设置页有下拉）。 */
      timeZone: str("auto", { m: { entry: ["settings"], scope: scope("tile", "mini") } }),
      weekdayStyle: en("long", ["short", "long"]),
      hour12: bool(false, { m: qToggle("12 小时制", "tile", "mini") }),
      style: en("standard", ["compact", "standard", "loose"], {
        m: qSegment("样式", [
          { id: "compact", label: "紧凑" },
          { id: "standard", label: "标准" },
          { id: "loose", label: "宽松" }
        ])
      }),
      /* W-001 世界时钟：zones 非空时按城市多列并列显示。 */
      zones: arr(str(""), [], { m: qZones("世界时钟") }),
      face: en("digital", ["digital", "analog"], {
        m: qSegment("表盘样式", [
          { id: "digital", label: "数字" },
          { id: "analog", label: "模拟表盘" }
        ])
      }),
      dateStyle: en("auto", ["auto", "zh", "slash"], {
        m: qSegment("日期格式", [
          { id: "auto", label: "自动" },
          { id: "zh", label: "中文" },
          { id: "slash", label: "yyyy/MM/dd" }
        ])
      }),
      /* W-005 字号缩放：倍率字段，消费点 --clock-scale（ClockWidget 内联）。 */
      fontScale: fnum(1, 0.6, 1.6, {
        m: {
          ...qSlider("字号", 0.05, "×", "tile"),
          consumes: ["--clock-scale"],
          multiplier: true
        }
      }),
      color: str("", { m: qColor("文字颜色", "tile") })
    }
  },
  todayoverview: {
    fields: {
      showTasks: bool(true, { m: qToggle("显示今日待办") }),
      showDeadlines: bool(true),
      showWeather: bool(true, { m: qToggle("显示天气") }),
      showTimetable: bool(true),
      showGreeting: bool(true, { m: qToggle("显示问候语") }),
      showFocus: bool(true),
      greeting: str(""),
      maxTasks: int(5, 1, 12, { m: qStepper("待办条数上限", "条") }),
      maxCourses: int(6, 1, 12),
      maxDeadlines: int(5, 1, 12),
      showEvents: bool(true, { m: qToggle("显示今日日程") }),
      maxEvents: int(5, 1, 12)
    }
  },
  todo: {
    fields: {
      showCompleted: bool(true, { m: qToggle("显示已完成") }),
      showCount: bool(true, { m: qToggle("显示完成计数") }),
      showProgressTrack: bool(true),
      showEmptyState: bool(true),
      showFilter: bool(true, { m: qToggle("显示筛选栏") }),
      /* "manual"：TodayTasksPanel 的手动拖拽排序（W-045）。枚举漏值会被
         sanitize 的 .catch 静默洗回默认。 */
      sortOrder: en("newest", ["newest", "oldest", "manual"], {
        m: qSegment("排序", [
          { id: "newest", label: "最新在前" },
          { id: "oldest", label: "最旧在前" },
          { id: "manual", label: "手动" }
        ])
      }),
      showDueGrouping: bool(true),
      maxItems: int(0, 0, 50)
    }
  },
  pomodoro: {
    fields: {
      spinRing: bool(false, { m: qToggle("旋转外圈刻度") })
    }
  },
  deadlines: {
    fields: {
      showCompleted: bool(true, { m: qToggle("显示已完成") }),
      showOverdue: bool(true, { m: qToggle("显示逾期高亮") }),
      showUrgency: bool(true, { m: qToggle("显示紧急程度") }),
      showGrouping: bool(true),
      showRelativeTime: bool(true),
      sortOrder: en("soonest", ["soonest", "latest"], {
        m: qSegment("排序", [
          { id: "soonest", label: "最近到期" },
          { id: "latest", label: "最晚到期" }
        ])
      }),
      maxItems: int(0, 0, 50),
      multiTierRemind: bool(true)
    }
  },
  analytics: {
    fields: {
      days: int(7, 3, 30, { m: qSlider("显示天数", 1, "天") }),
      showMonthHeatmap: bool(true, { m: qToggle("显示专注热力图") })
    }
  },
  notes: {
    fields: {
      fontSize: en("medium", ["small", "medium", "large"]),
      /* "manual"：NotesWidget 的 manualSort 拖拽排序（同 todo）。 */
      sortBy: en("newest", ["newest", "oldest", "manual"], {
        m: qSegment("排序", [
          { id: "newest", label: "最新" },
          { id: "oldest", label: "最旧" },
          { id: "manual", label: "手动" }
        ])
      }),
      showDate: bool(true),
      showCount: bool(true, { m: qToggle("显示便签计数") }),
      showSearch: bool(true, { m: qToggle("显示搜索框") }),
      showEmptyState: bool(true),
      markdown: bool(true, { m: qToggle("Markdown 渲染") }),
      showTagBar: bool(true)
    }
  },
  recycle: { fields: {}, note: "配置来自 store / 空态文案，不走 widget-config" },
  timetable: {
    fields: {
      showLocation: bool(true, { m: qToggle("显示上课地点") }),
      showWeeksBadge: bool(true),
      showTimes: bool(true),
      compact: bool(false, { m: qToggle("紧凑模式") }),
      sectionTimes: str(""),
      sectionTimesEnd: str(""),
      totalSections: int(0, 0, 30),
      cellHeight: int(28, 28, 96, { m: { consumes: ["--tt-row-h"] } }),
      /* P1-7：组件只认 >= 24，0 = 自适应；把 1–23 的死区吸附到 24。 */
      cellWidth: int(0, 0, 120, {
        xf: (v) => (v === 0 || v >= 24 ? v : 24),
        m: { consumes: ["--tt-col-w"] }
      }),
      calendarSync: bool(false),
      /* profiles 由导入/编辑流程写入，schema 只保证是数组。 */
      profiles: arr(any()),
      activeProfile: str(""),
      classReminder: bool(true),
      showAllWeeks: bool(false),
      layout: en("grid", ["grid", "list"], {
        m: qSegment("布局", [
          { id: "grid", label: "网格" },
          { id: "list", label: "列表" }
        ])
      }),
      hideWeekday: bool(false),
      dimRestDay: bool(true)
    }
  },
  sketch: {
    fields: {
      defaultBrushSize: int(3, SKETCH_BRUSH_MIN, SKETCH_BRUSH_MAX, { m: qSlider("默认画笔粗细", 1, "px") }),
      defaultColor: en("white", ["white", "gray", "blue", "green"], {
        m: qSegment("默认颜色", [
          { id: "white", label: "白色" },
          { id: "gray", label: "灰色" },
          { id: "blue", label: "蓝色" },
          { id: "green", label: "绿色" }
        ])
      }),
      bgMode: en("grid", ["transparent", "grid", "white", "dark"], {
        m: qSegment("画布背景", [
          { id: "grid", label: "网格" },
          { id: "transparent", label: "透明" },
          { id: "white", label: "白底" },
          { id: "dark", label: "深色" }
        ])
      }),
      /* W-100 JPEG 导出质量（0.5–1，滑杆 step 0.02）。 */
      exportQuality: fnum(0.92, 0.5, 1)
    }
  },
  system: {
    fields: {
      showCPU: bool(true),
      showRAM: bool(true),
      showGPU: bool(true),
      showDisk: bool(true),
      showNetwork: bool(true),
      compactMode: bool(false, { m: qToggle("紧凑模式") }),
      refreshInterval: int(3, 1, 30, { m: qSlider("刷新间隔", 1, "秒", "tile") }),
      showTrend: bool(false, { m: qToggle("趋势曲线") }),
      showAllDisks: bool(false),
      thresholdAlert: bool(true, { m: tileReadOnly() }),
      alertThreshold: int(80, 10, 100, { m: qSlider("告警阈值", 5, "%", "tile") }),
      /* P3：「指定」需要配套网卡选择器，快速面板没有——quick 只给前三档。 */
      networkMode: en("first", ["first", "all", "aggregate", "select"], {
        m: qSegment(
          "网卡显示",
          [
            { id: "first", label: "自动" },
            { id: "all", label: "全部" },
            { id: "aggregate", label: "聚合" }
          ],
          "tile",
          "mini"
        )
      }),
      networkSelect: str(""),
      showCoresGrid: bool(false)
    }
  },
  hardware: {
    fields: {
      showCPU: bool(true),
      showRAM: bool(true),
      showGPU: bool(true),
      showDisk: bool(true),
      showNetwork: bool(true),
      showBattery: bool(true),
      showTrend: bool(true, { m: qToggle("显示趋势图") }),
      refreshInterval: int(3, 1, 30, { m: qSlider("刷新间隔", 1, "秒") }),
      showStaticInfo: bool(true, { m: qToggle("静态信息头") }),
      showUptimeProcess: bool(true, { m: qToggle("开机时长与进程数") }),
      historyLen: int(40, 10, 120),
      showPeak: bool(false)
    }
  },
  calendar: {
    fields: {
      showLunar: bool(true, { m: qToggle("显示农历", "tile", "mini") }),
      showSolarTerms: bool(true),
      showHolidays: bool(true),
      showRestMarks: bool(true),
      showMemorialMarks: bool(true),
      showEventDots: bool(true),
      compact: bool(false, { m: qToggle("紧凑模式") }),
      showWeekNumber: bool(false),
      firstDayOfWeek: en("monday", ["monday", "sunday"], {
        m: qSegment("每周起始", [
          { id: "monday", label: "星期一" },
          { id: "sunday", label: "星期日" }
        ])
      }),
      viewMode: en("month", ["month", "week", "double"], {
        m: qSegment("视图", [
          { id: "month", label: "月" },
          { id: "week", label: "周" },
          { id: "double", label: "双月" }
        ])
      }),
      showCellEvents: bool(true, { m: qToggle("月格事件预览") }),
      icsEnabled: bool(false),
      icsUrl: str(""),
      autoRollover: bool(false),
      showCountdowns: bool(true),
      showTimetableCourses: bool(true)
    }
  },
  weather: {
    fields: {
      unit: en("celsius", ["celsius", "fahrenheit"], {
        m: qSegment(
          "温度单位",
          [
            { id: "celsius", label: "°C" },
            { id: "fahrenheit", label: "°F" }
          ],
          "tile",
          "mini"
        )
      }),
      showWindHumidity: bool(true),
      showCity: bool(true),
      showForecast: bool(true, { m: qToggle("显示未来预报") }),
      showHourly: bool(true, { m: qToggle("显示逐时预报") }),
      showSunTimes: bool(true),
      refreshInterval: int(30, 5, 120, { m: qSlider("刷新间隔", 5, "分钟") }),
      showAqi: bool(true),
      /* 多城市切换的当前索引：组件/迷你卡写入的运行态，不是开关。 */
      cityIndex: int(0, 0, 99, { m: dataOnly("tile", "mini") }),
      alertNotify: bool(true)
    }
  },
  sysbar: {
    fields: {
      refreshInterval: int(2, 1, 10, { m: qStepper("刷新间隔", "秒") }),
      items: arr(str(""), ["fps", "lat", "gpu", "cpu", "mem", "cores"]),
      fontSize: en("sm", ["xs", "sm", "md"], {
        m: qSegment("字号", [
          { id: "sm", label: "SM" },
          { id: "xs", label: "XS" },
          { id: "md", label: "MD" }
        ])
      }),
      separator: en("bar", ["bar", "dot", "none"], {
        m: qSegment("分隔符", [
          { id: "bar", label: "竖线" },
          { id: "dot", label: "圆点" },
          { id: "none", label: "无" }
        ])
      }),
      transparent: bool(false, { m: qToggle("透明（无底板）") }),
      alertThreshold: int(80, 10, 100),
      battLowThreshold: int(20, 5, 50)
    }
  },
  shortcuts: {
    fields: {
      showLabels: bool(true, { m: qToggle("显示名称标签") }),
      columns: int(2, 1, 6, { m: qStepper("列数", "列") }),
      layoutCols: int(0, 0, 6),
      customShortcuts: shortcutList,
      shortcutFolders: arr(shortcutFolderItem),
      builtinShortcuts: arr(str("")),
      positions: rec(gridPosition),
      /* 历史遗留（W-083）：读写两侧均不再使用，仅为旧配置兼容保留。 */
      order: arr(str("")),
      folderPreview: bool(true, { m: qToggle("文件夹点击预览") }),
      sfolderOpenMode: en("click", ["click", "hover", "pin"]),
      autoOrganize: obj({
        watchPath: str(""),
        extensions: arr(str("")),
        nameTokens: arr(str("")),
        extEnabled: bool(true),
        nameEnabled: bool(false),
        notify: bool(false),
        olderThanDays: int(0, 0, 3650),
        olderBy: en("modified", ["modified", "created"]),
        minSizeMb: int(0, 0, 1024 * 16)
      })
    }
  },
  files: {
    fields: {
      showHidden: bool(false, { m: qToggle("显示隐藏文件") }),
      showFileSize: bool(true),
      showModifiedDate: bool(true),
      sortBy: en("name", ["name", "size", "modified", "type"], {
        m: qSegment("排序依据", [
          { id: "name", label: "名称" },
          { id: "size", label: "大小" },
          { id: "modified", label: "修改时间" },
          { id: "type", label: "类型" }
        ])
      }),
      sortOrder: en("asc", ["asc", "desc"], {
        m: qSegment("排序方向", [
          { id: "asc", label: "升序" },
          { id: "desc", label: "降序" }
        ])
      }),
      nameDisplay: en("full", ["full", "noext", "noname"], {
        m: qSegment("名称显示", [
          { id: "full", label: "完整" },
          { id: "noext", label: "无扩展名" },
          { id: "noname", label: "仅图标" }
        ])
      }),
      viewMode: en("list", ["list", "preview"], {
        m: qSegment("视图", [
          { id: "list", label: "列表" },
          { id: "preview", label: "预览" }
        ])
      }),
      aliases: rec(str("")),
      root: str(""),
      rememberPath: bool(true),
      lastPath: str(""),
      lockToRoot: bool(false),
      showChips: bool(true),
      liveSync: bool(true)
    }
  },
  calculator: {
    fields: {
      scientificMode: bool(false, { m: qToggle("切换科学模式") }),
      showExpression: bool(true),
      showHistory: bool(true, { m: qToggle("历史记录纸带") }),
      angleMode: en("deg", ["deg", "rad"], {
        m: qSegment("角度模式", [
          { id: "deg", label: "DEG" },
          { id: "rad", label: "RAD" }
        ])
      }),
      mode: en("calc", ["calc", "encode", "hash"])
    }
  },
  unitconverter: {
    fields: {
      showExtended: bool(false, { m: qToggle("显示更多单位") }),
      rememberCategory: bool(true, { m: qToggle("记住上次使用的类别") }),
      showAllUnits: bool(true),
      showHistory: bool(true, { m: qToggle("显示换算历史") })
    }
  },
  colorpicker: {
    fields: {
      autoCopy: bool(false, { m: qToggle("自动复制") }),
      showHex: bool(true),
      showRgb: bool(true),
      showHsl: bool(true),
      showHistory: bool(true, { m: qToggle("显示历史颜色") }),
      showHsv: bool(false),
      showCmyk: bool(false),
      showRgba: bool(false),
      showCssVar: bool(false),
      historyCap: int(8, 4, 24, { m: qStepper("历史容量", "个") })
    }
  },
  stopwatch: {
    fields: {
      showCentis: bool(true, { m: qToggle("显示百分秒", "tile") }),
      lapLimit: int(10, 3, 50, { m: qStepper("计次保留", "次") })
    }
  },
  pin: {
    fields: {
      src: str("")
    }
  },
  bookmarks: {
    fields: {
      layout: en("list", ["list", "grid"], {
        m: qSegment("布局", [
          { id: "list", label: "列表" },
          { id: "grid", label: "网格" }
        ])
      }),
      sortBy: en("newest", ["newest", "name", "manual"], {
        m: qSegment("排序", [
          { id: "newest", label: "最新" },
          { id: "name", label: "名称" },
          { id: "manual", label: "手动" }
        ])
      }),
      showFavicon: bool(true, { m: qToggle("显示网站图标") }),
      showSearch: bool(true)
    }
  },
  music: {
    fields: {
      visualStyle: en("bars", ["bars", "wave", "mirror", "minimal", "radial", "butterfly"], {
        m: qSegment("可视化样式", [
          { id: "bars", label: "频谱条" },
          { id: "wave", label: "波形" },
          { id: "mirror", label: "镜像" },
          { id: "minimal", label: "极简" },
          { id: "radial", label: "环形" },
          { id: "butterfly", label: "蝴蝶" }
        ])
      }),
      /* 可视化高度（10–100%）：倍率字段，消费点 --music-visual-h。 */
      visualHeight: int(64, 10, 100, {
        m: { consumes: ["--music-visual-h"], multiplier: true }
      }),
      mode: en("playback", ["playback", "microphone", "both"], {
        m: qSegment("检测源", [
          { id: "playback", label: "播放音频" },
          { id: "microphone", label: "麦克风" },
          { id: "both", label: "两者" }
        ])
      }),
      layout: en("spectrum", ["spectrum", "nowplaying", "both"], {
        m: qSegment("布局方式", [
          { id: "spectrum", label: "频谱" },
          { id: "nowplaying", label: "正在播放" },
          { id: "both", label: "两者" }
        ])
      }),
      centerTitle: bool(false),
      showSeekbar: bool(true),
      showModeButtons: bool(true),
      wheelVolume: bool(true),
      colorMode: en("theme", ["theme", "mono", "rainbow"], {
        m: qSegment("配色", [
          { id: "theme", label: "主题色" },
          { id: "mono", label: "单色" },
          { id: "rainbow", label: "彩虹" }
        ])
      }),
      gain: fnum(1, 0.5, 3),
      smoothing: fnum(0.5, 0, 1),
      bandCount: int(64, 16, 96),
      peakHold: bool(false),
      dist: en("log", ["log", "linear"]),
      showStatusText: bool(true, { m: qToggle("显示状态文字") }),
      transparent: bool(false),
      lyricOffsetSec: fnum(0, -5, 5),
      lyricTranslation: bool(true)
    }
  },
  nowplaying: { fields: {}, note: "与 music 共用一份 schema（CONFIG_SCHEMAS.nowplaying）" },
  bluetooth: {
    fields: {
      showDisconnected: bool(false, { m: qToggle("显示已断开设备") }),
      showDeviceType: bool(true),
      showBatteryLabel: bool(false),
      showName: bool(false),
      layout: en("grid", ["grid", "list"], {
        m: qSegment("布局", [
          { id: "grid", label: "网格" },
          { id: "list", label: "列表" }
        ])
      }),
      gap: int(16, 4, 40),
      autoRefreshSeconds: int(30, 0, 300, { m: qStepper("自动刷新", "秒") }),
      lowBatteryThreshold: int(20, 0, 50),
      filterType: str("all"),
      sortBy: en("default", ["default", "battery", "name", "type"])
    }
  },
  gallery: {
    fields: {
      columns: int(3, 2, 6, { m: qStepper("列数", "列") }),
      gap: int(8, 2, 24),
      thumbShape: en("rounded", ["square", "rounded", "circle"], {
        m: qSegment("缩略图形状", [
          { id: "rounded", label: "圆角" },
          { id: "square", label: "直角" },
          { id: "circle", label: "圆形" }
        ])
      }),
      showTags: bool(true),
      driftWall: bool(false, { m: qToggle("漂移墙") })
    }
  },
  habit: {
    fields: {
      showCompleted: bool(true, { m: qToggle("显示已完成") }),
      showStreak: bool(true, { m: qToggle("显示连续天数") }),
      showCount: bool(true, { m: qToggle("显示完成计数", "tile") })
    }
  },
  countdown: {
    fields: {
      defaultPreset: int(25, 1, 120, { m: qStepper("默认时长", "分钟") }),
      loopAfterComplete: bool(false, { m: qToggle("完成后自动循环") }),
      notifyOnEnd: bool(true, { m: qToggle("结束时通知") }),
      showSeconds: bool(true),
      showPresets: bool(true),
      endSound: bool(true),
      linkPomodoro: bool(false),
      trayTime: bool(true),
      mode: en("timer", ["timer", "days"]),
      presets: arr(num(0)),
      /* 倒数计时目标列表：组件写入的数据，不是开关。 */
      targets: arr(countdownTarget, [], { m: dataOnly("tile", "mini") })
    }
  },
  email: {
    fields: {
      refreshInterval: int(5, 1, 60, { m: qSlider("刷新间隔", 1, "分钟") }),
      showPreview: bool(true),
      showTime: bool(true),
      maxItems: int(20, 5, 50),
      showUnreadOnly: bool(false, { m: qToggle("仅显示未读") }),
      notifyNewMail: bool(true, { m: qToggle("新邮件通知") }),
      doNotDisturbHour: int(-1, -1, 23)
    }
  },
  notifications: { fields: {}, note: "通知开关在 Rust/prefs，不在 widget-config" },
  brightness: { fields: {}, note: "亮度滑条写系统设置，不持久化到 widget-config" },
  clipboard: { fields: {}, note: "剪贴板配置/列表来自运行期与 prefs" },
  misc: { fields: {}, note: "条目清单存在 dock 磁贴的 config.items" }
} satisfies Record<string, WidgetSpec>;

export type WidgetSpecType = keyof typeof WIDGET_CONFIG_SPECS;

/* ------------------------------------------------------------------ */
/*  派生：quick 表 / 迷你白名单                                          */
/* ------------------------------------------------------------------ */

/**
 * 同一份 schema 服务两个类型时，quick 弹层展示的字段由别名指定。
 * nowplaying 与 music 共用 schema，但磁贴配置只应该出现播放卡相关开关；
 * 这是**视图选择**，不是第二份字段声明（字段仍有唯一的 schema 行）。
 */
/**
 * quick 弹层的**展示顺序**（仅顺序，不是字段白名单）：字段是否出现仍由 schema
 * 的 quick 元数据决定；新增字段不写这里也会追加到末尾。保留历史弹层顺序，
 * 避免 schema 重构改变用户已经熟悉的位置。键必须存在于派生结果中（门禁核对）。
 */
const QUICK_FIELD_ORDER: Record<string, readonly string[]> = {
  clock: ["face", "showSeconds", "hour12", "style", "dateStyle", "fontScale", "color", "zones"],
  notes: ["showSearch", "showCount", "markdown", "sortBy"],
  sketch: ["defaultBrushSize", "bgMode", "defaultColor"],
  system: ["compactMode", "showTrend", "networkMode", "alertThreshold", "refreshInterval"],
  hardware: ["showTrend", "showStaticInfo", "showUptimeProcess", "refreshInterval"],
  calendar: ["viewMode", "showLunar", "firstDayOfWeek", "showCellEvents", "compact"],
  sysbar: ["fontSize", "separator", "transparent", "refreshInterval"],
  shortcuts: ["showLabels", "folderPreview", "columns"],
  unitconverter: ["showExtended", "showHistory", "rememberCategory"],
  music: ["layout", "mode", "visualStyle", "colorMode", "showStatusText"],
  bluetooth: ["layout", "showDisconnected", "autoRefreshSeconds"],
  email: ["showUnreadOnly", "notifyNewMail", "refreshInterval"],
  timetable: ["layout", "compact", "showLocation"],
  todayoverview: ["showTasks", "showWeather", "showGreeting", "showEvents", "maxTasks"]
};

const QUICK_VIEW_OVERRIDES: Record<string, { source: string; fields: readonly QuickFieldDef[] }> = {
  nowplaying: {
    source: "music",
    fields: [
      { kind: "toggle", key: "showSeekbar", label: "显示进度条" },
      { kind: "toggle", key: "centerTitle", label: "标题与歌手居中" },
      { kind: "toggle", key: "showModeButtons", label: "显示随机/循环按钮" },
      { kind: "toggle", key: "wheelVolume", label: "滚轮调节应用音量" }
    ]
  }
};

function quickDefOf(key: string, spec: FieldSpec): QuickFieldDef | null {
  const m = spec.m;
  if (!m?.quick) return null;
  const base = { key, label: m.label ?? key };
  switch (m.quick.kind) {
    case "toggle":
      return { ...base, kind: "toggle" };
    case "segment":
      return { ...base, kind: "segment", options: [...(m.quick.options ?? [])] };
    case "slider":
    case "stepper":
      if (spec.t !== "int" && spec.t !== "float") {
        throw new Error(`[config-spec] ${key}: ${m.quick.kind} requires a numeric field`);
      }
      return { ...base, kind: m.quick.kind, min: spec.min, max: spec.max, step: m.quick.step, suffix: m.quick.suffix };
    case "color":
      return { ...base, kind: "color" };
    case "zones":
      return { ...base, kind: "zones" };
  }
}

function assertMeta(type: string, key: string, spec: FieldSpec): void {
  const m = spec.m;
  if (m?.multiplier && !(m.consumes?.length ?? 0)) {
    throw new Error(`[config-spec] ${type}.${key}: multiplier field requires consumes`);
  }
  if (m?.quick) {
    if (!m.label) throw new Error(`[config-spec] ${type}.${key}: quick field requires a label`);
    if (m.quick.kind === "segment" && !(m.quick.options?.length ?? 0)) {
      throw new Error(`[config-spec] ${type}.${key}: segment field requires options`);
    }
  }
}

for (const [type, spec] of Object.entries(WIDGET_CONFIG_SPECS)) {
  for (const [key, field] of Object.entries(spec.fields as SpecShape)) assertMeta(type, key, field);
}

function quickFieldsOf(type: string, spec: WidgetSpec): QuickFieldDef[] {
  const override = QUICK_VIEW_OVERRIDES[type];
  let defs: QuickFieldDef[];
  if (override) {
    const source = WIDGET_CONFIG_SPECS[override.source as WidgetSpecType].fields as SpecShape;
    for (const field of override.fields) {
      if (!source[field.key])
        throw new Error(`[config-spec] ${type}.${field.key}: quick alias points at a missing field`);
    }
    defs = [...override.fields];
  } else {
    const fields = spec.fields as SpecShape;
    defs = Object.keys(fields)
      .filter((k) => fields[k].m?.quick)
      .map((key) => quickDefOf(key, fields[key]) as QuickFieldDef);
  }

  const order = QUICK_FIELD_ORDER[type];
  if (!order) return defs;
  const rank = new Map(order.map((key, index) => [key, index]));
  for (const key of order) {
    if (!defs.some((def) => def.key === key)) {
      throw new Error(`[config-spec] ${type}.${key}: QUICK_FIELD_ORDER points at a missing quick field`);
    }
  }
  return [...defs].sort((a, b) => (rank.get(a.key) ?? order.length) - (rank.get(b.key) ?? order.length));
}

/** quick 弹层字段（派生；零手写表）。 */
export const QUICK_CONFIG_FIELDS: Record<string, QuickFieldDef[]> = Object.fromEntries(
  Object.entries(WIDGET_CONFIG_SPECS)
    .map(([type, spec]) => [type, quickFieldsOf(type, spec)] as const)
    .filter(([, fields]) => fields.length > 0)
);

/** 磁贴会读的字段（含只给设置页、刻意不进 quick 的项）。 */
function fieldsInScope(match: (meta: FieldMeta | undefined) => boolean): Record<string, readonly string[]> {
  return Object.fromEntries(
    Object.entries(WIDGET_CONFIG_SPECS)
      .map(([type, spec]) => {
        const fields = spec.fields as SpecShape;
        return [type, Object.keys(fields).filter((k) => match(fields[k].m))] as const;
      })
      .filter(([, keys]) => keys.length > 0)
  );
}

/** 磁贴会读的字段（含只给设置页、刻意不进 quick 的项）。 */
export const MINI_READ_FIELDS = fieldsInScope((m) => !!m?.scope?.includes("tile"));

/** 磁贴私有配置弹层展示的字段（= tile 作用域 ∩ quick 入口）。 */
export const MINI_HONORED_FIELDS = fieldsInScope(
  (m) => !!m?.scope?.includes("tile") && !!m?.entry?.includes("quick-config")
);

/** 侧栏 / 杂项迷你卡会读的字段（scope 含 mini）。 */
export const SHELF_MINI_FIELDS = fieldsInScope((m) => !!m?.scope?.includes("mini"));
