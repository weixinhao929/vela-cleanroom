/* eslint-disable react-refresh/only-export-components -- 页面目录是配置表 + 渲染分派函数（SETTINGS_PAGES / renderSettingsPage），不是组件模块，没有 HMR 边界可拆。 */
/**
 * 设置页目录：页面 id、懒加载、侧栏条目、动态 id 解析与渲染分派只在这里声明。
 *
 * 此前新增一页要同时改四处：NAV_ITEMS、lazy 常量、render 链、侧栏折叠解析；
 * 动态页 id（`view-<id>` / `widget-config-<id>` / `dock-tile-<id>` …）由 8 处
 * `page.slice("…".length)` 手工拆。现在：
 *  - `SETTINGS_PAGES` 一行描述一页（match / nav / render / param）；
 *  - 侧栏条目、渲染分派、动态参数都从表派生；
 *  - 结构断言直接检查表，不再靠扫源码。
 */
import type { ComponentType, ReactNode } from "react";
import {
  BadgeCheck,
  PanelBottom,
  PanelTop,
  PanelRight,
  Paintbrush,
  RefreshCw,
  SlidersHorizontal,
  Wifi,
  Zap,
  type LucideIcon
} from "lucide-react";
import { makeResettableLazy } from "../../lib/make-resettable-lazy";
import type { Page } from "./shared";
import type { MonitorInfo } from "./pages/DisplayPage";
import { LicensePage } from "./pages/LicensePage";

const StylePage = makeResettableLazy(
  () => import("./pages/StylePage").then((m) => ({ default: m.StylePage })),
  "StylePage"
);
const GeneralPage = makeResettableLazy(
  () => import("./pages/GeneralPage").then((m) => ({ default: m.GeneralPage })),
  "GeneralPage"
);
const AnimationPage = makeResettableLazy(
  () => import("./pages/AnimationPage").then((m) => ({ default: m.AnimationPage })),
  "AnimationPage"
);
const ConnectionPage = makeResettableLazy(
  () => import("./pages/ConnectionPage").then((m) => ({ default: m.ConnectionPage })),
  "ConnectionPage"
);
const ViewPage = makeResettableLazy<{ view: string; onNavigate: (p: Page) => void; monitors: MonitorInfo[] }>(
  () => import("./pages/ViewPages").then((m) => ({ default: m.ViewPage })),
  "ViewPage"
);
const WidgetsPage = makeResettableLazy<{ onNavigate: (p: Page) => void; monitors: MonitorInfo[] }>(
  () => import("./pages/ViewPages").then((m) => ({ default: m.WidgetsPage })),
  "WidgetsPage"
);
const WidgetGalleryPage = makeResettableLazy<{ onBack: () => void }>(
  () => import("./pages/ViewPages").then((m) => ({ default: m.WidgetGalleryPage })),
  "WidgetGalleryPage"
);
const UpdatePage = makeResettableLazy(
  () => import("./pages/UpdatePage").then((m) => ({ default: m.UpdatePage })),
  "UpdatePage"
);
const DisplayPage = makeResettableLazy<{
  onManage: (slot: number) => void;
  monitors: MonitorInfo[];
  onRefresh: () => void;
}>(() => import("./pages/DisplayPage").then((m) => ({ default: m.DisplayPage })), "DisplayPage");
const DockPage = makeResettableLazy(
  () => import("./pages/DockPage").then((m) => ({ default: m.DockPage })),
  "DockPage"
);
const AppDockPage = makeResettableLazy<{ onNavigate: (p: Page) => void }>(
  () => import("./pages/AppDockPage").then((m) => ({ default: m.AppDockPage })),
  "AppDockPage"
);
const ShelfPage = makeResettableLazy(
  () => import("./pages/ShelfPage").then((m) => ({ default: m.ShelfPage })),
  "ShelfPage"
);
const TaskbarPage = makeResettableLazy<{ monitors: MonitorInfo[] }>(
  () => import("./pages/TaskbarPage").then((m) => ({ default: m.TaskbarPage })),
  "TaskbarPage"
);
const WidgetConfigPage = makeResettableLazy<{ instanceId: string; onNavigate: (p: Page) => void }>(
  () => import("./widget-configs").then((m) => ({ default: m.WidgetConfigPage })),
  "WidgetConfigPage"
);
const DockTileConfigPage = makeResettableLazy<{ tileId: string; onNavigate: (p: Page) => void }>(
  () => import("./dock-tile-config-page").then((m) => ({ default: m.DockTileConfigPage })),
  "DockTileConfigPage"
);
const MiscItemConfigPage = makeResettableLazy<{ pageId: string; onNavigate: (p: Page) => void }>(
  () => import("./dock-tile-config-page").then((m) => ({ default: m.MiscItemConfigPage })),
  "MiscItemConfigPage"
);
const GroupConfigPage = makeResettableLazy<{ groupId: string; onNavigate: (p: Page) => void }>(
  () => import("./group-config-page").then((m) => ({ default: m.GroupConfigPage })),
  "GroupConfigPage"
);

export type SettingsPageContext = {
  monitors: MonitorInfo[];
  navigate: (page: Page) => void;
  openMonitorManage: (slot: number) => void;
  reloadMonitors: () => void;
};

type SettingsNavItem = {
  id: Page;
  name: string;
  hue: string;
  icon: LucideIcon;
  group?: string;
};

type SettingsPageDef = {
  /** 静态页 id，或动态页的前缀标识（供 param 查找）。 */
  id: string;
  nav?: Omit<SettingsNavItem, "id">;
  match: (page: Page) => boolean;
  render: (page: Page, ctx: SettingsPageContext) => ReactNode;
  /** 动态页 id 的参数提取（静态页缺省）。 */
  param?: (page: Page) => string | null;
};

const staticPage = (
  id: string,
  nav: Omit<SettingsNavItem, "id">,
  Component: ComponentType<Record<string, unknown>>
): SettingsPageDef => ({
  id,
  nav,
  match: (page) => page === id,
  render: () => <Component />
});

/** 侧栏顺序即本表顺序；group 标记相邻项成组（应用 Dock 栏 + 灵动岛）。 */
export const SETTINGS_PAGES: readonly SettingsPageDef[] = [
  staticPage("general", { name: "常规", hue: "#8a97ab", icon: SlidersHorizontal }, GeneralPage.Component),
  staticPage("style", { name: "样式", hue: "#e0559d", icon: Paintbrush }, StylePage.Component),
  staticPage("animation", { name: "动画", hue: "#f59e0b", icon: Zap }, AnimationPage.Component),
  staticPage("connection", { name: "连接", hue: "#0ea5e9", icon: Wifi }, ConnectionPage.Component),
  /* 应用 Dock 栏紧贴灵动岛上方：同组、同色系（#16a34a ↔ #22c55e），
     PanelBottom ↔ PanelTop 图标成对。 */
  {
    id: "appdock",
    nav: { name: "应用 Dock 栏", hue: "#16a34a", icon: PanelBottom, group: "desktop-surface" },
    match: (page) => page === "appdock",
    render: (_page, ctx) => <AppDockPage.Component onNavigate={ctx.navigate} />
  },
  {
    id: "dock",
    nav: { name: "灵动岛", hue: "#22c55e", icon: PanelTop, group: "desktop-surface" },
    match: (page) => page === "dock",
    render: () => <DockPage.Component />
  },
  {
    id: "shelf",
    nav: { name: "悬浮球", hue: "#0d9488", icon: PanelRight },
    match: (page) => page === "shelf",
    render: () => <ShelfPage.Component />
  },
  {
    id: "taskbar",
    nav: { name: "任务栏", hue: "#8b5cf6", icon: PanelBottom },
    match: (page) => page === "taskbar",
    render: (_page, ctx) => <TaskbarPage.Component monitors={ctx.monitors} />
  },
  {
    id: "license",
    nav: { name: "许可证", hue: "#f43f5e", icon: BadgeCheck },
    match: (page) => page === "license",
    render: () => <LicensePage />
  },
  {
    id: "update",
    nav: { name: "更新", hue: "#3b82f6", icon: RefreshCw },
    match: (page) => page === "update",
    render: () => <UpdatePage.Component />
  },
  /* 以下页面无侧栏条目，但仍是合法落点（从小组件管理 / 视图折叠进入）。 */
  {
    id: "display",
    match: (page) => page === "display" || page.startsWith("display-"),
    render: (_page, ctx) => (
      <DisplayPage.Component onManage={ctx.openMonitorManage} monitors={ctx.monitors} onRefresh={ctx.reloadMonitors} />
    )
  },
  {
    id: "widgets",
    match: (page) => page === "widgets",
    render: (_page, ctx) => <WidgetsPage.Component onNavigate={ctx.navigate} monitors={ctx.monitors} />
  },
  {
    id: "gallery",
    match: (page) => page === "gallery",
    render: (_page, ctx) => <WidgetGalleryPage.Component onBack={() => ctx.navigate("widgets")} />
  },
  {
    id: "view",
    match: (page) => page.startsWith("view-"),
    param: (page) => page.slice("view-".length),
    render: (page, ctx) => (
      <ViewPage.Component view={page.slice("view-".length)} onNavigate={ctx.navigate} monitors={ctx.monitors} />
    )
  },
  {
    id: "widget-config",
    match: (page) => page.startsWith("widget-config-"),
    param: (page) => page.slice("widget-config-".length),
    render: (page, ctx) => (
      <WidgetConfigPage.Component instanceId={page.slice("widget-config-".length)} onNavigate={ctx.navigate} />
    )
  },
  {
    id: "group-config",
    match: (page) => page.startsWith("group-config-"),
    param: (page) => page.slice("group-config-".length),
    render: (page, ctx) => (
      <GroupConfigPage.Component groupId={page.slice("group-config-".length)} onNavigate={ctx.navigate} />
    )
  },
  /* 必须先于 dock-tile（更长的前缀）。 */
  {
    id: "dock-tile-item",
    match: (page) => page.startsWith("dock-tile-item-"),
    param: (page) => page.slice("dock-tile-item-".length).split(":")[0] || null,
    render: (page, ctx) => <MiscItemConfigPage.Component pageId={page} onNavigate={ctx.navigate} />
  },
  {
    id: "dock-tile",
    match: (page) => page.startsWith("dock-tile-") && !page.startsWith("dock-tile-item-"),
    param: (page) => page.slice("dock-tile-".length),
    render: (page, ctx) => (
      <DockTileConfigPage.Component tileId={page.slice("dock-tile-".length)} onNavigate={ctx.navigate} />
    )
  }
];

/** 侧栏条目（顺序与表一致）。 */
export const SETTINGS_NAV_ITEMS: readonly SettingsNavItem[] = SETTINGS_PAGES.filter(
  (p): p is SettingsPageDef & { nav: Omit<SettingsNavItem, "id"> } => !!p.nav
).map((p) => ({ id: p.id, ...p.nav }));

/** 渲染分派：按表首个 match 命中。 */
export function renderSettingsPage(page: Page, ctx: SettingsPageContext): ReactNode {
  const def = SETTINGS_PAGES.find((p) => p.match(page));
  return def ? def.render(page, ctx) : null;
}

/** 动态页参数：`settingsPageParam("view-work", "view") → "work"`。 */
export function settingsPageParam(page: Page, id: string): string | null {
  const def = SETTINGS_PAGES.find((p) => p.id === id);
  if (!def || !def.match(page)) return null;
  return def.param?.(page) ?? null;
}
