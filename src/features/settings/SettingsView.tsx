/**
 * 设置窗口主视图：左侧导航（页面 + 各小组件配置项，支持搜索过滤）+
 * 右侧内容路由；独立 WebView 与内嵌两种宿主形态共用。
 *
 * 拆分（issue §3.17）：侧栏各分区、设置项搜索、标题栏与懒页骨架在
 * `settings-view/` 下；本文件保留状态与副作用（导航、显示器数据源、窗口
 * 控制、跨窗导航监听）并负责页面路由分发与整窗组装。
 */
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useDelayedUnmount } from "../../lib/anim";
import { animDurations } from "../../lib/durations";
import { listMonitors } from "../../lib/monitors";
import type { MonitorInfo } from "./pages/DisplayPage";
import { PENDING_NAV_KEY } from "../../lib/storage-keys";
import { isTauri } from "../../lib/tauri";
import { useTauriEvent } from "../../lib/use-tauri-event";
import { useSettingsStore } from "../../store/settings-store";
import { loadInstances, loadGroups, useWidgetStore, type WidgetInstance } from "../../widget/widget-store";
import { useT } from "../../i18n-lite";
import { pushAppToast } from "../../components/ToastHost";
import { promptViewName } from "../../widget/rename";
import {
  SETTINGS_JUMP_EVENT,
  flashSettingsRow,
  peekPendingSettingsJump,
  requestSettingsJump,
  takePendingSettingsJump
} from "./settings-jump";
import { type Page, resolveDarkTheme } from "./shared";
import { renderSettingsPage, settingsPageParam } from "./settings-pages";
import { OnboardingOverlay } from "./OnboardingOverlay";
import { LazyPageFallback } from "./settings-view/lazy-page-fallback";
import { SettingsSearchField } from "./settings-view/settings-search-field";
import { SettingsTitlebar } from "./settings-view/settings-titlebar";
import { SidebarAppNav } from "./settings-view/sidebar-app-nav";
import { SidebarMonitors } from "./settings-view/sidebar-monitors";
import { SidebarViews } from "./settings-view/sidebar-views";
import { SidebarWidgets } from "./settings-view/sidebar-widgets";
import { useSettingsSearch } from "./settings-view/use-settings-search";
/**/
import "../../styles/rb.css";

export function SettingsView() {
  const tr = useT();
  const open = useSettingsStore((s) => s.settingsOpen);
  const setOpen = useSettingsStore((s) => s.setSettingsOpen);
  //
  const themeMode = useSettingsStore((s) => s.themeMode);
  /* P2：内层 data-theme 必须与**生效档**一致——浮窗覆盖（FloatingThemeSync
     写在 html 上的档）非 follow 时本窗实际生效的是浮窗档；此前仍按全局档
     判定，「全局暗 + 浮窗浅」时 settings.css 的 :has 规则读到错配色板。 */
  const floatingThemeMode = useSettingsStore((s) => s.floatingThemeMode);
  const effectiveThemeMode = floatingThemeMode !== "follow" ? floatingThemeMode : themeMode;
  const darkTheme = resolveDarkTheme(effectiveThemeMode);
  const views = useWidgetStore((s) => s.views);
  /* 侧栏「视图 → 小组件计数」：loadInstances 每次都全量读 localStorage +
     JSON.parse，此前在 views.map 渲染体内逐视图调用——searchQ 每键重渲都
     重复解析全部布局。改 useMemo 缓存，并监听 widget-store 的持久化字段
     变化作失效键（实例增删 / 拖拽后计数即时更新，此前计数只在重挂载时刷新）。
     P2-5：失效信号改用 `layoutRev`（单调计数）而不是 `instances` 引用——
     后者让设置窗在桌面每次点击置顶/拖拽时都整体重渲（本组件并不消费实例
     内容，只在 useMemo 里重新解析各视图布局）。 */
  const layoutRev = useWidgetStore((s) => s.layoutRev);
  const groupsRev = useWidgetStore((s) => s.groups);
  const { viewWidgetCounts, viewWidgetIds, viewGroups } = useMemo(() => {
    const counts: Record<string, number> = {};
    const ids: Record<string, WidgetInstance[]> = {};
    const groups: Record<string, ReturnType<typeof loadGroups>> = {};
    for (const v of views) {
      const list = loadInstances(v.id);
      ids[v.id] = list;
      counts[v.id] = list.length;
      groups[v.id] = loadGroups(v.id);
    }
    return { viewWidgetCounts: counts, viewWidgetIds: ids, viewGroups: groups };
    // layoutRev 作失效信号：实例表引用一变（含其它视图的保存）即重算；
    // groupsRev 同理（编组同步/增删后侧栏编组节点跟随）。
    // eslint-disable-next-line react-hooks/exhaustive-deps -- layoutRev/groupsRev 仅作失效信号（函数体不引用），表引用变化即重算
  }, [views, layoutRev, groupsRev]);
  const addView = useWidgetStore((s) => s.addView);
  const activeView = useWidgetStore((s) => s.activeView);
  const setActiveView = useWidgetStore((s) => s.setActiveView);
  const setEditMode = useWidgetStore((s) => s.setEditMode);
  // 视图折叠状态：默认展开当前页面对应的视图。
  const [expandedViews, setExpandedViews] = useState<Record<string, boolean>>({});
  // 编组节点（视图下第二级）的成员子列表折叠状态。
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  /* 设置搜索：关键词、延迟求值、动态词条、结果集与 Ctrl+K 聚焦都在
     settings-view/use-settings-search（C6 性能见彼处注释）。 */
  const search = useSettingsSearch(views, viewWidgetIds);
  const [page, setPage] = usePageState();
  const targetPage = useSettingsStore((s) => s.settingsPage);
  // 兜底导航用的当前页引用（避免 effect 闭包捕获过期 page）。
  const pageRef = useRef(page);
  pageRef.current = page;

  /* 页面切换方向感知已移除：侧栏切页不再播放滑入动画（用户反馈「切页
     一直跳」），切页即时呈现；主题切换的晕开过渡（lib/theme-ink）不受影响。 */
  const navigate = useCallback(
    (p: Page) => {
      setPage(p);
      /* FSet-04：把实际所在页回写 settingsPage——否则 targetPage 永远停在
         「上一次外部请求页」，开窗/目标同步都无法判断「是否真需要跳转」。 */
      useSettingsStore.getState().setSettingsPage(p);
    },
    [setPage]
  );

  /* 搜索命中 → 行级定位（settings-jump）：词条携带标题写入 pending，
     页面落地后按标题文本找到设置行滚动居中并脉冲。三个触发面汇到同一
     check：同窗事件（同页跳转）、page/open 变化（跨页跳转与懒加载落地）、
     跨窗 app:navigate-settings（其 handler 先 request 再 navigate）。
     page 不匹配时 pending 保留，等导航到达再消费。 */
  const stopRowFlashRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    const check = () => {
      const jump = peekPendingSettingsJump();
      if (!jump || !open || jump.page !== pageRef.current) return;
      takePendingSettingsJump();
      stopRowFlashRef.current?.();
      /* FSet-02：行级定位落空（词条与行标题脱节 / 页面没这一行）不再是静默
         放弃——给一次可见提示，用户至少知道「已在目标页、需要自己找」。 */
      stopRowFlashRef.current = flashSettingsRow(jump, tr, () =>
        pushAppToast(tr("已跳到对应设置页，未定位到该设置行"), tr("请在页面内手动查找"), "info")
      );
    };
    window.addEventListener(SETTINGS_JUMP_EVENT, check);
    check();
    return () => {
      window.removeEventListener(SETTINGS_JUMP_EVENT, check);
      stopRowFlashRef.current?.();
      stopRowFlashRef.current = null;
    };
  }, [page, open, tr]);

  /* 显示器侧栏分组（动态）：list_monitors 枚举真实显示器，热插拔随
     monitors-changed 刷新。选中某屏 = 把「视图/小组件」的管理分区切到该屏。
     这里是设置窗口内显示器列表的唯一数据源（DisplayPage / TaskbarPage 经
     props 消费）——TaskbarPage 此前自建一套拉取 + 订阅，挂载与每次热插拔
     都双份 IPC，已收编到 props 下发（未提供时它才退回自取）。 */
  const [monitors, setMonitors] = useState<MonitorInfo[]>([]);
  /* P2：list_monitors 失败此前静默（侧栏悄悄退回兜底入口，用户无从得知枚举
     坏了）——记录失败态，给出可见错误 + 重试入口。 */
  const [monitorsFailed, setMonitorsFailed] = useState(false);
  const managedScreen = useWidgetStore((s) => s.screenId);
  /** 拉取显示器列表；失败置位 monitorsFailed 供重试入口。管理分区的合法性
      校验（幽灵屏回落）见下方 effect——那里同时覆盖首拉、热插拔与 hydrate
      晚于首拉恢复持久化分区的竞态。 */
  const reloadMonitors = useCallback(() => {
    if (!isTauri()) return;
    listMonitors()
      .then((ms) => {
        setMonitors(ms);
        setMonitorsFailed(false);
      })
      .catch(() => {
        setMonitors([]);
        setMonitorsFailed(true);
      });
  }, []);
  useEffect(() => {
    reloadMonitors();
  }, [reloadMonitors]);
  useTauriEvent("monitors-changed", reloadMonitors);
  /* B1：管理分区必须活在当前显示器列表里。三种来源会让它变成「幽灵屏」：
     ① 上次管理的屏被拔掉（WidgetHydrate 恢复持久化分区时无条件信任）；
     ② 热插拔后槽位消失；③ 恢复动作晚于首拉到达（竞态）。此前只有「恰好
     剩一块屏」才纠正，两屏以上时设置窗会继续管理不存在的分区——侧栏视图
     列表是幽灵数据，编辑落不到任何可见桌面。以 effect 方式在
     [monitors, managedScreen] 任一变化时校验（含 hydrate 恢复触发的变更），
     失效则回落主屏并提示。 */
  useEffect(() => {
    if (!isTauri() || monitors.length === 0) return;
    if (monitors.some((m) => String(m.id) === managedScreen)) return;
    const target = monitors.find((m) => m.is_primary) ?? monitors[0];
    useWidgetStore.getState().switchScreen(String(target.id));
    pushAppToast(tr("上次管理的显示器已断开，已切换回主屏"), "", "info");
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 缺席的 tr 仅影响回落提示的文案语言，校验由 monitors/managedScreen 驱动
  }, [monitors, managedScreen]);
  /** 打开某显示器的管理页并切换小组件管理分区到该屏。 */
  const openMonitor = useCallback(
    (slot: number) => {
      useWidgetStore.getState().switchScreen(String(slot));
      navigate(`display-${slot}`);
    },
    [navigate]
  );
  /** DisplayPage「管理此屏小组件」：切管理分区并直达该屏第一个视图的管理页。
      此前与侧栏 openMonitor 同款跳 display-<slot>，而那渲染的还是显示器页
      本身——按钮按下页面几乎不变，用户感知「点了没反应」。 */
  const openMonitorManage = useCallback(
    (slot: number) => {
      useWidgetStore.getState().switchScreen(String(slot));
      // switchScreen 同步重载目标屏 views（localStorage 直读），这里取到的
      // 已是目标屏清单；一个视图都没有时退到小组件页（空态自解释）。
      const first = useWidgetStore.getState().views[0]?.id;
      navigate(first ? `view-${first}` : "widgets");
    },
    [navigate]
  );

  /* #90 侧栏共享指示条已被 M3 药丸激活态取代（激活项自带 accent 淡底）。 */

  /* 灵动岛折叠：磁贴子列表默认收起；页面落在灵动岛 / 磁贴配置 / 绑定实例配置时自动展开。
     「杂项」磁贴还有第三级（面板里的组件），按磁贴 id 各自记忆展开态。 */
  const dockTiles = useWidgetStore((s) => s.dock.tiles);
  const [dockOpen, setDockOpen] = useState(false);
  const [miscOpen, setMiscOpen] = useState<Record<string, boolean>>({});

  // 是否为独立设置窗口（URL hash 为 #/settings）
  const isSettingsWin = window.location.hash === "#/settings";

  /** 关闭设置：独立窗口下真关闭（销毁）——与「X = 关闭」的通用桌面心智
      一致，renderer 随之释放（P0 省一份 WebView2 常驻内存）。此前是最小化，
      用户会疑惑窗口为何「关不掉」。冷启动重建的空影已由 ready 握手消除
      （main.tsx + windows.rs spawn_show_fallback），销毁不再有体验代价；
      Rust 侧 on_window_event 兜底：本窗为最后一个窗口时只隐藏保活。 */
  const handleClose = useCallback(() => {
    if (isSettingsWin) {
      /* N-20(P3)：外层 import 链补 catch（内层 close/minimize 已有）。 */
      import("@tauri-apps/api/window")
        .then(({ getCurrentWindow }) => {
          getCurrentWindow().close().catch(console.error);
        })
        .catch(console.error);
    } else {
      setOpen(false);
    }
  }, [isSettingsWin, setOpen]);

  /** 独立窗口的最小化按钮（应用主界面自带的标准窗口控制）。 */
  const handleMinimize = useCallback(() => {
    if (!isSettingsWin) return;
    import("@tauri-apps/api/window")
      .then(({ getCurrentWindow }) => {
        getCurrentWindow().minimize().catch(console.error);
      })
      .catch(console.error);
  }, [isSettingsWin]);

  // 进入某个小组件的配置页时，自动展开其所属视图的折叠（或灵动岛折叠），避免
  // 用户选完一个组件后折叠收起、无法直接切换下一个组件。杂项组件设置页
  // （dock-tile-item-<tileId>:<itemId>）还会展开对应「杂项」磁贴的第三级。
  // 编组设置页（group-config-<gid>）同理展开所属视图；成员配置页若挂在编组
  // 下，还要展开该编组节点的成员子列表。
  useEffect(() => {
    const tileId = settingsPageParam(page, "dock-tile-item");
    const gid = settingsPageParam(page, "group-config");
    const wid = settingsPageParam(page, "widget-config");
    if (!tileId && !gid && !wid) return;
    if (tileId) {
      setMiscOpen((prev) => ({ ...prev, [tileId]: true }));
      setDockOpen(true);
      return;
    }
    if (gid) {
      setExpandedGroups((prev) => ({ ...prev, [gid]: true }));
      const owner = views.find((v) => loadGroups(v.id).some((g) => g.id === gid));
      if (owner) setExpandedViews((prev) => ({ ...prev, [owner.id]: true }));
      return;
    }
    if (wid && useWidgetStore.getState().dock.tiles.some((t) => t.instanceId === wid)) {
      setDockOpen(true);
      return;
    }
    const owner = views.find((v) => loadInstances(v.id).some((i) => i.id === wid));
    if (owner) setExpandedViews((prev) => ({ ...prev, [owner.id]: true }));
    // 成员在编组下：展开该编组节点。
    for (const v of views) {
      const g = loadGroups(v.id).find((x) => wid && x.memberIds.includes(wid));
      if (g) {
        setExpandedGroups((prev) => ({ ...prev, [g.id]: true }));
        break;
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅在 page 变化时展开对应侧栏节点，定位用 views 取当次渲染闭包即可
  }, [page]);

  useEffect(() => {
    if (open) document.body.classList.add("settings-open");
    else document.body.classList.remove("settings-open");
    return () => document.body.classList.remove("settings-open");
  }, [open]);

  // When the panel opens, honor any requested target page (e.g. a widget's
  // "配置" button) by navigating straight to that sub-page.
  /* FSet-04：此前 `targetPage !== "style"` 把**所有请求样式页**的导航丢弃
     （命令面板 / 设置搜索的 12+ 条样式词条在面板已开在别的页时全部空跳，
     pending 行级跳转还会残留到之后某次进样式页才闪一行）。现在：
     ① navigate 把当前页回写 settingsPage，使 targetPage 始终等于「实际所在页」；
     ② 只有 targetPage 与当前页**不同**才导航——既保留显式 style 请求，
        也不会在开窗时把用户从停留页拽回默认页。 */
  useEffect(() => {
    if (!open || !targetPage) return;
    if (targetPage === pageRef.current) return;
    navigate(targetPage as Page);
  }, [open, targetPage, navigate]);

  // 独立窗口：桌面小组件 hover 的"设置"快捷按钮会呼出本窗口并要求直接
  // 跳到该组件的配置页（另一个 WebView 的导航只能通过事件传递）。
  // 载荷带来源 screenId：外接屏的组件不在默认 screen-0 分区里，必须先
  // 切换管理分区再导航，否则配置页找不到实例弹回空列表。
  useEffect(() => {
    if (!isSettingsWin || !isTauri()) return;
    let un: (() => void) | undefined;
    let disposed = false;
    void import("@tauri-apps/api/event")
      .then(({ listen }) =>
        listen<{ page: string; screenId?: string; title?: string; rowId?: string }>("app:navigate-settings", (e) => {
          const p = e.payload;
          if (!p?.page) return;
          if (p.screenId && p.screenId !== useWidgetStore.getState().screenId) {
            useWidgetStore.getState().switchScreen(p.screenId);
          }
          // 命令面板的设置词条带行身份（rowId）+ 行标题：写入 pending 供落地后
          // 的行级定位（身份优先，标题兜底）。
          requestSettingsJump(p.page, p.title, p.rowId);
          navigate(p.page as never);
          // 发起方同时写了 localStorage 兜底键（首启事件可能丢失）。事件已送达
          // 即意图已兑现，必须清掉；否则下面的焦点兜底看到"页面相同"不清键，
          // 用户随后切到别的页、alt-tab 回来又被拽回这一页。
          try {
            localStorage.removeItem(PENDING_NAV_KEY);
          } catch {
            // best-effort
          }
        })
      )
      .then((f) => {
        if (disposed) f();
        else un = f;
      })
      /* P3-19（第三轮审查修复）：动态 import / listen 链补 catch——注册失败
         （IPC 抖动）时不再产生 unhandledrejection，上报供诊断（导航兜底仍由
         localStorage pending-nav 路径覆盖）。 */
      .catch((err: unknown) => console.error("[settings] navigate-settings listen failed", err));
    return () => {
      disposed = true;
      un?.();
    };
    // setPage 是 zustand store 的稳定引用，仅需在窗口身份变化时重挂。
    // eslint-disable-next-line react-hooks/exhaustive-deps -- setPage/navigate 为稳定引用，导航监听仅在窗口身份变化时重挂
  }, [isSettingsWin]);

  // 兜底：首次启动时设置窗口 WebView 尚未就绪，导航事件可能丢失。
  // 两窗口同源共享 localStorage，挂载时与每次获得焦点时读取待导航页面。
  // 值为 JSON（{ page, screenId }）或旧版纯页面字符串。
  useEffect(() => {
    if (!isSettingsWin) return;
    let disposed = false;
    const readPending = () => {
      try {
        const pending = localStorage.getItem(PENDING_NAV_KEY);
        if (!pending) return;
        let page = pending;
        let screenId: string | undefined;
        if (pending.startsWith("{")) {
          try {
            const obj = JSON.parse(pending) as { page?: string; screenId?: string };
            if (obj?.page) {
              page = obj.page;
              screenId = obj.screenId;
            }
          } catch {
            // 非法 JSON：按旧版纯字符串页面 id 处理
          }
        }
        if (page && page !== pageRef.current) {
          if (screenId && screenId !== useWidgetStore.getState().screenId) {
            useWidgetStore.getState().switchScreen(screenId);
          }
          navigate(page as Page);
        }
        // 无论是否真的跳转，待导航意图都已消费（页面相同 = 已在目标页）。
        localStorage.removeItem(PENDING_NAV_KEY);
      } catch {
        // best-effort
      }
    };
    readPending();
    let unFocus: (() => void) | undefined;
    if (isTauri()) {
      void import("@tauri-apps/api/window")
        .then(({ getCurrentWindow }) =>
          getCurrentWindow().onFocusChanged(({ payload }) => {
            if (payload) readPending();
          })
        )
        .then((f) => {
          if (disposed) f();
          else unFocus = f;
        })
        /* P3-19（第三轮审查修复）：onFocusChanged 注册链补 catch（同上，防
           unhandledrejection；失败只损失焦点兜底，导航事件主路径不受影响）。 */
        .catch((err: unknown) => console.error("[settings] focus listener registration failed", err));
    }
    return () => {
      disposed = true;
      unFocus?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 兜底监听仅在挂载/窗口身份变化时注册；页面与 store 真值经 pageRef/getState 现取
  }, [isSettingsWin]);

  // 主窗口中：设置面板未打开时不渲染。独立设置窗口中始终渲染。
  // #14 关闭对称退场：open→false 后保留 220ms 播遮罩/窗口退出动画再卸载。
  const overlayMounted = useDelayedUnmount(isSettingsWin || open, animDurations().fxMs);
  if (!overlayMounted) return null;
  const overlayClosing = !isSettingsWin && !open;

  const handleAddView = async () => {
    /* B5：与视图页同一命名入口（长度上限 + 码点截断）；撞名不拦截——
       store 的 addView 自动加序号。 */
    const name = await promptViewName(tr, { title: tr("输入新视图名称") });
    if (!name) return;
    const id = addView(name);
    if (id) navigate(`view-${id}`);
  };

  const enterEditMode = () => {
    setEditMode(true);
    handleClose();
  };

  return (
    <div
      className={`tm-settings-overlay${overlayClosing ? " is-closing" : ""}`}
      onClick={() => !isSettingsWin && handleClose()}
    >
      {/* 设置窗口即应用本体：独立窗口下无遮罩、无内框，整页就是应用主界面。 */}
      <div
        className={`tm-settings-window${overlayClosing ? " is-closing" : ""}`}
        data-theme={darkTheme ? "glass" : "light"}
        onClick={(e) => e.stopPropagation()}
      >
        <SettingsTitlebar isSettingsWin={isSettingsWin} onMinimize={handleMinimize} onClose={handleClose} />
        <div className="tm-settings-body">
          <aside className="tm-sidebar">
            <SettingsSearchField
              query={search.query}
              onQueryChange={search.setQuery}
              deferredQuery={search.deferredQuery}
              results={search.results}
              instanceEntries={search.instanceEntries}
              viewEntries={search.viewEntries}
              activeIndex={search.activeIndex}
              onActiveIndexChange={search.setActiveIndex}
              kbdHint={search.kbdHint}
              inputRef={search.inputRef}
              wrapRef={search.wrapRef}
              navigate={navigate}
            />

            <SidebarAppNav
              page={page}
              navigate={navigate}
              dockTiles={dockTiles}
              dockOpen={dockOpen}
              onDockOpenChange={setDockOpen}
              miscOpen={miscOpen}
              onMiscOpenChange={setMiscOpen}
            />

            <div className="tm-sidebar-sep" role="presentation" />

            <SidebarMonitors
              page={page}
              navigate={navigate}
              monitors={monitors}
              managedScreen={managedScreen}
              failed={monitorsFailed}
              onRetry={reloadMonitors}
              onOpenMonitor={openMonitor}
            />

            <div className="tm-sidebar-sep" role="presentation" />

            <SidebarViews
              page={page}
              navigate={navigate}
              views={views}
              viewWidgetCounts={viewWidgetCounts}
              viewWidgetIds={viewWidgetIds}
              viewGroups={viewGroups}
              expandedViews={expandedViews}
              onExpandedViews={setExpandedViews}
              expandedGroups={expandedGroups}
              onExpandedGroups={setExpandedGroups}
              activeView={activeView}
              onActiveView={setActiveView}
              onAddView={handleAddView}
            />

            <div className="tm-sidebar-sep" role="presentation" />

            <SidebarWidgets page={page} navigate={navigate} onEditMode={enterEditMode} />
          </aside>
          <main className="tm-content" key={page}>
            {/* P2-7：懒加载页首次进入时按需拉 chunk；fallback 给轻量骨架
                （P2：null 在冷启动首拉的一拍里整块闪空，见 LazyPageFallback）。 */}
            <Suspense fallback={<LazyPageFallback />}>
              {renderSettingsPage(page, { monitors, navigate, openMonitorManage, reloadMonitors })}
            </Suspense>
          </main>
        </div>
      </div>
      {/* 首次启动引导：extra.onboarded 未置位时覆盖在设置窗内容之上（自管
          挂卸与退场，见 OnboardingOverlay）。 */}
      <OnboardingOverlay />
    </div>
  );
}

// Local page state. Initializes from the store's requested page (e.g. when a
// widget's toolbar asks to open its own config), otherwise defaults to "style".
function usePageState(): [Page, (p: Page) => void] {
  const target = useSettingsStore((s) => s.settingsPage);
  const [page, setPage] = useState<Page>(() => (target && target !== "style" ? (target as Page) : "style"));
  return [page, setPage];
}
