/* eslint-disable react-refresh/only-export-components -- 能力表是数据 + 渲染器，
   同文件导出便于组合根消费与测试直接断言（同 TaskbarConfigSync 的既有约定）。 */
/**
 * 窗口能力表：每种窗口形态需要挂载哪些 host、以什么顺序、是否仅主窗。
 *
 * 组合根（App.tsx）只解析窗口类型并消费本表；新增窗口形态 = 在
 * WINDOW_HOSTS 加一条 + 在 WINDOWS 枚举里加 id。测试直接断言本表，
 * 不再 readFileSync 扫 App.tsx 的源码文本。
 */
import { Fragment, Suspense, type ReactNode } from "react";
import { ErrorBoundary } from "../components/ErrorBoundary";
import { PromptDialogHost } from "../components/PromptDialog";
import { ContextMenuHost } from "../components/ContextMenu";
import { ShortcutCheatsheetHost } from "../components/ShortcutCheatsheet";
import { ToastHost } from "../components/ToastHost";
import { ThemeTooltipHost } from "../components/ThemeTooltip";
import { FxController } from "../lib/fx";
import { makeResettableLazy } from "../lib/make-resettable-lazy";
import { WidgetCanvas } from "../widget/WidgetCanvas";
import { TopWidgetCanvas } from "../widget/TopWidgetCanvas";
import { isTopWidgetLayer } from "../widget/layer-preferences";
import { SettingsSync } from "./SettingsSync";
import { WidgetHydrate, ShortcutConfigSync, SystemPrefsSync } from "./handlers/settings-sync";
import { PrimarySchedulers } from "./handlers/schedulers";
import { TimetableReminderHost } from "../widget/calendar-reminders";
import { GlobalIdleDim, GlobalIdleGlass, GlobalIdleDecor } from "./handlers/presence";
import {
  GlobalPomodoroTicker,
  StandbyPomodoroTicker,
  GlobalGamePause,
  GlobalIdlePause,
  GlobalActivityGate,
  PomodoroAutomationHost,
  FocusTickPlayer,
  AmbienceMediaGuard
} from "./handlers/focus";
import {
  PomodoroNotifier,
  SystemFeedbackListeners,
  OsNotifyActivationHandler,
  PinOnSnipHandler
} from "./handlers/notify";
import { ScheduleIngestHost } from "../features/ingest/ScheduleIngestHost";
import type { WindowKind } from "./window-kind";

const SettingsView = makeResettableLazy(
  () => import("../features/settings/SettingsView").then((m) => ({ default: m.SettingsView })),
  "SettingsView"
);
const CommandPaletteHost = makeResettableLazy(
  () => import("../components/CommandPalette").then((m) => ({ default: m.CommandPaletteHost })),
  "CommandPaletteHost"
);
const QuickNoteView = makeResettableLazy(
  () => import("../widget/QuickNoteView").then((m) => ({ default: m.QuickNoteView })),
  "QuickNoteView"
);
const SnipView = makeResettableLazy(
  () => import("../features/snip/SnipView").then((m) => ({ default: m.SnipView })),
  "SnipView"
);
const SuperPanelView = makeResettableLazy(
  () => import("../features/super-panel/SuperPanelView").then((m) => ({ default: m.SuperPanelView })),
  "SuperPanelView"
);
const FullscreenView = makeResettableLazy(
  () => import("../features/fullscreen/FullscreenView").then((m) => ({ default: m.FullscreenView })),
  "FullscreenView"
);
const TaskbarConfigSync = makeResettableLazy(
  () => import("../features/settings/pages/TaskbarPage").then((m) => ({ default: m.TaskbarConfigSync })),
  "TaskbarConfigSync"
);

type WindowHostWhen = "always" | "primary" | "standby";

type WindowHost = {
  /** 表内唯一；渲染 key 与测试锚点共用。 */
  id: string;
  node: ReactNode;
  /** 缺省 always；primary 仅主小组件窗，standby 仅非主小组件窗。 */
  when?: WindowHostWhen;
};

/** 桌面层分两档（普通 / 置顶），其余与 WindowKind 同名。 */
export type PlanKey = WindowKind | "widget-top";

/** 当前窗口应消费哪张表。 */
export function planKeyFor(kind: WindowKind): PlanKey {
  return kind === "widget" && isTopWidgetLayer() ? "widget-top" : kind;
}

/** 顺序即挂载顺序（主题写入已由 lib/appearance 按作用域统一，不再依赖覆盖顺序）。 */
export const WINDOW_HOSTS: Record<PlanKey, readonly WindowHost[]> = {
  /* F8 防御：taskbar-net.html 是正式入口，旧 hash 由 main.tsx 重定向；走到
     这里说明重定向被绕过，宁可不渲染也不在网速条窗里挂整棵桌面层。 */
  "taskbar-net": [],

  "quick-note": [
    { id: "settings-sync", node: <SettingsSync /> },
    {
      id: "quick-note-view",
      node: (
        <ErrorBoundary onRetry={QuickNoteView.reset}>
          <Suspense fallback={null}>
            <QuickNoteView.Component />
          </Suspense>
        </ErrorBoundary>
      )
    }
  ],

  snip: [
    { id: "settings-sync", node: <SettingsSync /> },
    { id: "toast", node: <ToastHost /> },
    {
      id: "snip-view",
      node: (
        <ErrorBoundary onRetry={SnipView.reset}>
          <Suspense fallback={null}>
            <SnipView.Component />
          </Suspense>
        </ErrorBoundary>
      )
    }
  ],

  "super-panel": [
    { id: "settings-sync", node: <SettingsSync /> },
    {
      id: "super-panel-view",
      node: (
        <ErrorBoundary onRetry={SuperPanelView.reset}>
          <Suspense fallback={null}>
            <SuperPanelView.Component />
          </Suspense>
        </ErrorBoundary>
      )
    }
  ],

  fullscreen: [
    { id: "settings-sync", node: <SettingsSync /> },
    {
      id: "fullscreen-view",
      node: (
        <ErrorBoundary onRetry={FullscreenView.reset}>
          <Suspense fallback={null}>
            <FullscreenView.Component />
          </Suspense>
        </ErrorBoundary>
      )
    }
  ],

  settings: [
    { id: "settings-sync", node: <SettingsSync /> },
    { id: "standby-pomodoro", node: <StandbyPomodoroTicker /> },
    { id: "pomodoro-notifier", node: <PomodoroNotifier /> },
    { id: "widget-hydrate", node: <WidgetHydrate /> },
    { id: "fx", node: <FxController /> },
    { id: "shortcut-sync", node: <ShortcutConfigSync /> },
    /* 系统副作用（开机启动 / 桌面图标）的下发与挂载对账：与 shortcut-sync
       同层，随设置窗挂载即对账一次（S4）。 */
    { id: "system-prefs-sync", node: <SystemPrefsSync /> },
    {
      id: "taskbar-sync",
      node: (
        <Suspense fallback={null}>
          <TaskbarConfigSync.Component />
        </Suspense>
      )
    },
    { id: "system-feedback", node: <SystemFeedbackListeners /> },
    {
      id: "settings-view",
      node: (
        <ErrorBoundary
          onRetry={() => {
            SettingsView.reset();
            TaskbarConfigSync.reset();
          }}
        >
          <Suspense fallback={null}>
            <SettingsView.Component />
          </Suspense>
        </ErrorBoundary>
      )
    },
    { id: "toast", node: <ToastHost /> },
    { id: "prompt", node: <PromptDialogHost /> },
    { id: "context-menu", node: <ContextMenuHost /> },
    { id: "theme-tooltip", node: <ThemeTooltipHost /> },
    { id: "shortcut-cheatsheet", node: <ShortcutCheatsheetHost /> }
  ],

  "widget-top": [
    { id: "settings-sync", node: <SettingsSync /> },
    { id: "fx", node: <FxController /> },
    { id: "top-widget-canvas", node: <TopWidgetCanvas /> },
    { id: "prompt", node: <PromptDialogHost /> },
    { id: "context-menu", node: <ContextMenuHost /> },
    { id: "toast", node: <ToastHost /> },
    { id: "theme-tooltip", node: <ThemeTooltipHost /> }
  ],

  widget: [
    { id: "settings-sync", node: <SettingsSync /> },
    { id: "primary-schedulers", node: <PrimarySchedulers />, when: "primary" },
    { id: "timetable-reminder", node: <TimetableReminderHost />, when: "primary" },
    { id: "global-pomodoro", node: <GlobalPomodoroTicker />, when: "primary" },
    { id: "standby-pomodoro", node: <StandbyPomodoroTicker />, when: "standby" },
    { id: "game-pause", node: <GlobalGamePause />, when: "primary" },
    { id: "idle-pause", node: <GlobalIdlePause />, when: "primary" },
    { id: "activity-gate", node: <GlobalActivityGate />, when: "primary" },
    { id: "pomodoro-automation", node: <PomodoroAutomationHost />, when: "primary" },
    { id: "focus-tick", node: <FocusTickPlayer />, when: "primary" },
    { id: "ambience-guard", node: <AmbienceMediaGuard /> },
    { id: "idle-dim", node: <GlobalIdleDim /> },
    { id: "idle-glass", node: <GlobalIdleGlass /> },
    { id: "idle-decor", node: <GlobalIdleDecor /> },
    { id: "pomodoro-notifier", node: <PomodoroNotifier /> },
    { id: "system-feedback", node: <SystemFeedbackListeners /> },
    { id: "os-notify", node: <OsNotifyActivationHandler /> },
    { id: "pin-on-snip", node: <PinOnSnipHandler />, when: "primary" },
    { id: "schedule-ingest", node: <ScheduleIngestHost />, when: "primary" },
    { id: "fx", node: <FxController /> },
    { id: "widget-canvas", node: <WidgetCanvas /> },
    { id: "prompt", node: <PromptDialogHost /> },
    { id: "context-menu", node: <ContextMenuHost /> },
    {
      id: "command-palette",
      node: (
        <Suspense fallback={null}>
          <CommandPaletteHost.Component />
        </Suspense>
      )
    },
    { id: "shortcut-cheatsheet", node: <ShortcutCheatsheetHost /> },
    { id: "toast", node: <ToastHost /> },
    { id: "theme-tooltip", node: <ThemeTooltipHost /> }
  ]
};

/** 按表渲染；primary/standby 条件在这里统一裁决。 */
export function WindowPlanHosts({ hosts, primary }: { hosts: readonly WindowHost[]; primary: boolean }): ReactNode {
  return hosts.map((host) => {
    if (host.when === "primary" && !primary) return null;
    if (host.when === "standby" && primary) return null;
    return <Fragment key={host.id}>{host.node}</Fragment>;
  });
}
