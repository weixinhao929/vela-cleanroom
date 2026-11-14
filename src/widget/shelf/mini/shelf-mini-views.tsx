/* eslint-disable react-refresh/only-export-components */
/**
 * 侧栏迷你卡：抽屉网格里一格的**内容**（不含卡片外框 / 点击 / 拖拽，那些在 ShelfShell）。
 *
 * 为什么不是直接复用灵动岛的 `MiniComponent`：岛磁贴是「一行字」的窄条（CSS 上限
 * 96×26），放进 140×96 的卡片会显得又空又小；而直接把完整组件塞进 140px 宽会更糟
 * ——完整卡片按 300px 宽设计，挤到一半宽就会**重排**，正是用户说的「一堆没用的
 * 文字 / 比例不对」。所以侧栏另立一套「迷你卡」版式：
 *
 *  - 一格最多三层：hero（主指标：数字/时间/温度）+ sub（第二数据）+ detail（第三数据，
 *    更淡）。**每一行都必须是真实数据**，拿不到就整行不渲染——不摆“功能说明”凑数；
 *  - 只读**已有的轻量数据源**（store / 每实例 config / localStorage 历史），
 *    不在这里重新发 IPC 拉数据——拉数据是完整组件的事，卡片点开就能看到；
 *  - 拿不到数据时退化成「图标 + 名称 + 用途」入口卡（`ShelfMiniFallback` 同款），不编造数字；
 *  - 数字必须**同源**：天气读 weather-cache 槽、日历走 calendar-shared、专注读 sessions、
 *    回收站保留期取 TRASH_RETENTION_DAYS、音乐进度读 useNowPlaying 的 position/duration。
 *
 * 比例纪律：卡片高度固定 96px（宽卡 76px），字号一律 `--fs-*`（随侧栏字号倍率走）；
 * 内容只允许在 `.shelf-mini` 内用 flex 居中，不写死宽度。
 *
 * §3.17 按 seam 拆分：视图按域落在 `views/*.tsx`（clock / weather / focus / system /
 * media / content / data / entries），外壳件在 `views/shared.tsx`；本文件只保留
 * 「类型 → 视图」的分派表与兜底出口，改动域视图不再碰这张表。
 */
import type { ReactNode } from "react";
import { AnalyticsView, DeadlinesView, HabitView, PomodoroView, TodoView, TodayOverviewView } from "./views/focus";
import { ClockView, CalendarView, CountdownView } from "./views/clock";
import { WeatherView } from "./views/weather";
import { HardwareView, SysbarView, SystemView } from "./views/system";
import { MusicView } from "./views/media";
import { NotesView, NotificationsView, RecycleView, StopwatchView } from "./views/content";
import {
  BookmarksView,
  CalculatorView,
  ColorPickerView,
  FilesView,
  GalleryView,
  ShortcutsView,
  SketchView,
  UnitConverterView
} from "./views/data";
import {
  BluetoothView,
  BrightnessView,
  ClipboardView,
  EmailView,
  ShelfMiniFallback,
  TimetableView
} from "./views/entries";

export { ShelfMiniFallback };

/* ══ 分派表 ══ */

/**
 * 类型 → 迷你卡。**每个可进侧栏的类型都在这里**（`canEnterShelf` 排除的
 * `pin` / `misc` 不在此列）；漏登记会走 `ShelfMiniFallback`（图标 + 名称 + 摘要），
 * 不会白屏。
 */
export const SHELF_MINI_VIEWS: Record<string, (props: { instanceId: string }) => ReactNode> = {
  clock: ClockView,
  calendar: CalendarView,
  weather: WeatherView,
  todo: TodoView,
  todayoverview: TodayOverviewView,
  deadlines: DeadlinesView,
  pomodoro: PomodoroView,
  analytics: AnalyticsView,
  notes: NotesView,
  recycle: RecycleView,
  habit: HabitView,
  countdown: CountdownView,
  stopwatch: StopwatchView,
  system: SystemView,
  hardware: HardwareView,
  sysbar: SysbarView,
  music: () => <MusicView wide />,
  nowplaying: () => <MusicView wide />,
  notifications: NotificationsView,
  clipboard: ClipboardView,
  brightness: BrightnessView,
  shortcuts: ShortcutsView,
  files: FilesView,
  calculator: CalculatorView,
  unitconverter: UnitConverterView,
  colorpicker: ColorPickerView,
  bookmarks: BookmarksView,
  gallery: GalleryView,
  sketch: SketchView,
  timetable: TimetableView,
  email: EmailView,
  bluetooth: BluetoothView
};

/** 开发期自检用：`canEnterShelf` 与视图表应覆盖同一批类型（单测断言）。 */
export const SHELF_MINI_TYPES = Object.keys(SHELF_MINI_VIEWS);
