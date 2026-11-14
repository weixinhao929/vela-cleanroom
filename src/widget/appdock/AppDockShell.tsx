/**
 * 应用 Dock 栏（appdock）—— 桌面底边/顶边的应用启动条。
 *
 * 与灵动岛（`widget/dock/DockShell`）并列挂载、互不依赖：
 *  - **层级**：挂在**桌面小组件层**（`WidgetCanvas` 所在的 bottom 窗口，锚定
 *    Progman 正上方）。普通应用窗口会盖住它、全屏应用完全遮住——不浮在应用之上。
 *    此前它被放在置顶层，一整条启动栏压在普通窗口上，与“小组件层”语义相背。
 *    仅主屏渲染（门控在挂载点：副屏窗口有小组件时也会存在，否则会一屏一条）。
 *  - 位置：默认贴**底**边，避让任务栏（`bottomInset` 由画布统一算）；
 *    贴顶时为灵动岛让位（岛固定在顶边）。
 *  - 玻璃：五层结构一次建好（`appdock-glass` / `appdock-refraction` / `appdock-tint`），
 *    M1 只有档 A（模糊 + 染色），档 B 只替换第 3 层——见 docs/vela-appdock-plan.md §4.6；
 *  - 命中：栏体根节点上报一个 `data-interactive` 区域；图标本身是 `<button>`，
 *    `useClickThrough` 的 SELECTOR 天然会采它（两份矩形嵌套，不影响命中）。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Move } from "lucide-react";

import "../../styles/feature-appdock.css";
import { openContextMenu } from "../../components/ContextMenu";
import { WinMark } from "../../components/WinMark";
import { pushAppToast, showToast } from "../../components/ToastHost";
import { useT } from "../../i18n-lite";
import { pickFilePaths, pickFolderPath } from "../../lib/file-dialog";
import { openSettingsPageTo } from "../../lib/settings-nav";
import { useVisibleInterval } from "../../lib/use-visible-interval";
import { useTauriEvent } from "../../lib/use-tauri-event";
import {
  launchAppDockItem,
  listRunningAppDock,
  resolveAppDockPaths,
  revealAppDockItem,
  setTaskbarAutohide
} from "../../lib/appdock-api";
import { useAppDockCapabilities } from "./use-appdock-capabilities";
import { useAppIcons } from "../../lib/app-icon";
import { invoke, isTauri } from "../../lib/tauri";
import { clampToViewport, toLayout, toLayoutRect, viewport } from "../../lib/layout-frame";
import {
  createStripClickSwallow,
  createStripSession,
  measureStrip,
  stripFollowOffset,
  type StripSession
} from "../strip-reorder";
import { HIT_RECTS_DIRTY_EVENT } from "../useClickThrough";
import { useOsFileDrop } from "../use-os-file-drop";
import { useWidgetStore } from "../widget-store";
import { AppDockItem } from "./AppDockItem";
import {
  type AppDockItem as AppDockItemModel,
  type AppDockPos,
  dockOverflows,
  effectiveMaterial,
  guessKind,
  isAppRunning,
  runningMatchKeys
} from "./appdock-model";
import { useAppDockStore } from "./appdock-store";
import { useAppDockMagnify } from "./useAppDockMagnify";

const EDGE_GAP_PX = 8;

/** 编辑模式下 Dock 自动上抬的距离（px）：编辑工具栏（底边 + 38 高）与多选批量
 *  工具栏（底边 + 52，高 40）都在底边，而 Dock 的 z（9999）会把它们压住。
 *  拾到两者之上，两边都能点；用户想放回原处直接拖。 */
const EDIT_CLEARANCE_PX = 96;

/** 拖动摆放的判定阈值：小于它仍算点击（双击复位需要「点了但不移动」）。 */
const MOVE_THRESHOLD_PX = 4;

/** 图标排序的起拖阈值（任意方向）。小于它仍算点击。 */
const DRAG_THRESHOLD_PX = 6;

/** 排序松手后吞掉紧随那次 click 的时间窗：够覆盖同一手势的 click，
 *  又不会把用户下一次真心点击也吞掉（旧实现是布尔闩，一旦松手落在别的
 *  元素上没产生 click，闩就一直开着，下一次点图标会「没反应」）。 */
const CLICK_SUPPRESS_MS = 350;

/** 贴顶时为灵动岛预留的高度（布局 px）：岛壳常态 44–56 + 间距。
 *  精确值拿不到（岛可能渲染在另一个置顶层窗口里，跨窗读不到 DOM），取保守值
 *  保证不重叠比“算得准但会叠”更有用。 */
const ISLAND_RESERVE_PX = 64;

/** 运行指示轮询间隔：进程快照是装饰性信息，3s 足够且不抢栏体滚动的帧。 */
const RUNNING_POLL_MS = 3000;

/** 图标提取尺寸 = 逻辑尺寸 × 这个倍数：悬停峰值约 1.34×，按 1.4× 预取后
 *  放大那一下直接采样更大位图，而不是拉伸 1.0× 的图（48px 在 125% 缩放下
 *  拉伸会明显发糊）。固定值不随 hoverAmp 变，避免滑条每动 2% 就换缓存键。 */
const ICON_FETCH_SCALE = 1.4;

/** 拖入热区的容差（px）：坐标系要经过窗口原点 + scaleFactor 换算，给一点余量。 */
const DROP_SLACK_PX = 24;

/** 标题气泡延迟：指针只是滑过时不应该弹（方案 §6.1 的 600ms，这里取 420ms 更跟手）。 */
const TIP_DELAY_MS = 420;

type InsertionMark = { at: number; x: number };

/**
 * 把视口 x 换算成「插入到第几项」+ 竖线在行内的 x。
 *
 * 用 `offsetLeft`（布局值）而不是 `getBoundingClientRect`：图标放大时 gBCR 会随
 * transform 变，逐帧量会得到漂移的插入位；offsetLeft 只受布局影响。
 *
 * 只服务 **OS 文件拖入**（没有让位预览，竖线是唯一插入位指示）。栏内拖动排序
 * 由 `strip-reorder` 的会话给出「移出后的下标」与让位位移（邻居让出空隙，不再
 * 叠竖线），两套下标口径故意不同。
 */
function insertionMarks(row: HTMLElement | null, pointerX: number, gap: number): InsertionMark | null {
  if (!row) return null;
  const tiles = Array.from(row.querySelectorAll<HTMLElement>(".appdock-tile"));
  if (tiles.length === 0) return { at: 0, x: 0 };
  /* `offsetLeft` 是布局位置（不含滚动），所以要把已经滚过去的距离加回来，
     否则超宽滚动后插入位会整体偏左。
     ⚠ 坐标换算：pointerX 与 gBCR 都是**视觉**坐标（含 html zoom），offsetLeft
     是布局 px —— 不除回 uiZoom，界面缩放 ≠100% 时插入位会按缩放比例偏移。 */
  const x = toLayout(pointerX - row.getBoundingClientRect().left) + row.scrollLeft;
  let at = tiles.length;
  for (let i = 0; i < tiles.length; i += 1) {
    const el = tiles[i];
    if (x < el.offsetLeft + el.offsetWidth / 2) {
      at = i;
      break;
    }
  }
  const half = Math.max(2, gap / 2);
  const last = tiles[tiles.length - 1];
  const lineX =
    at === 0 ? 0 : at >= tiles.length ? last.offsetLeft + last.offsetWidth + half : tiles[at].offsetLeft - half;
  return { at, x: lineX };
}

/**
 * @param bottomInset - 屏底避让（任务栏高度 + 间距，由画布统一算）。
 * @param editing - 是否处于小组件编辑模式：编辑态可拖动摆放（落盘 `freePos`），
 *   且图标区退出命中（拖栏/启动应用不该在这时候误触）。
 */
export function AppDockShell({ bottomInset, editing = false }: { bottomInset: number; editing?: boolean }) {
  const tr = useT();
  const cfg = useAppDockStore((s) => s.config);
  const addItems = useAppDockStore((s) => s.addItems);
  const removeItem = useAppDockStore((s) => s.removeItem);
  const moveItem = useAppDockStore((s) => s.moveItem);
  /* 灵动岛启用时固定在顶边（持久化层已把 edge 归为 top）：Dock 贴顶就自动下移。
     不读它的几何——岛可能在置顶层窗口，跨窗拿不到 DOM；用配置开关 + 保守高度。 */
  const islandOn = useWidgetStore((s) => s.dock.enabled);

  /* §2.2：能力协商（getAppDockCapabilities + 卸载守卫）与设置页共用同一 hook。 */
  const caps = useAppDockCapabilities();
  const [hovered, setHovered] = useState(false);
  const [dropHint, setDropHint] = useState(false);
  const [dropAt, setDropAt] = useState<InsertionMark | null>(null);
  /** 悬停标题气泡（栏体统一画，不在图标内部 —— 图标在缩放，气泡不该跟着变）。 */
  const [tip, setTip] = useState<{ label: string; x: number } | null>(null);
  /** 插入位去抖：OS 拖入的 `over` 事件可达几十 Hz，位置没变时不换引用，
   *  避免每次 over 都把整条栏（20 个 tile）重渲染一遍。 */
  const updateDropAt = useCallback((marks: InsertionMark | null) => {
    setDropAt((prev) => {
      if (!marks || !prev) return marks;
      if (prev.at === marks.at && Math.abs(prev.x - marks.x) < 0.5) return prev;
      return marks;
    });
  }, []);
  const tipTimer = useRef(0);

  const hideTip = useCallback(() => {
    if (tipTimer.current) {
      window.clearTimeout(tipTimer.current);
      tipTimer.current = 0;
    }
    setTip(null);
  }, []);

  /** 延迟后再挂气泡：不用 CSS animation-delay 藏一个不可见节点（那样滑过时会闪）。 */
  const showTip = useCallback((label: string, x: number) => {
    if (tipTimer.current) window.clearTimeout(tipTimer.current);
    tipTimer.current = window.setTimeout(() => {
      tipTimer.current = 0;
      setTip({ label, x });
    }, TIP_DELAY_MS);
  }, []);

  useEffect(
    () => () => {
      if (tipTimer.current) window.clearTimeout(tipTimer.current);
    },
    []
  );
  const [running, setRunning] = useState<Set<string>>(() => new Set());
  const rootRef = useRef<HTMLDivElement | null>(null);
  /** 自动收起的延时计时器（指针离开后等 hideDelayMs 再收）。 */
  const hideTimer = useRef(0);
  /** 栏体当前是否收起（只剩 6px 唤回条）。给运行快照轮询做早退用。 */
  const barHidden = cfg.autoHide && !hovered && !editing;
  /** 轮询计时器读 ref，避免收起/展开时重建 interval。 */
  const barHiddenRef = useRef(barHidden);
  barHiddenRef.current = barHidden;

  /** 设置窗改了配置 → 本窗按 `state:layout` 的 appdock 投影跟随（订阅在
      useCrossWindowSync；这里不再重复 listen，避免两次应用同一个包）。 */

  const material = effectiveMaterial(cfg.material, caps.snapshot);
  const px = Math.round(
    cfg.iconSize * ICON_FETCH_SCALE * (typeof window === "undefined" ? 1 : window.devicePixelRatio || 1)
  );

  /* 图标取数统一走 `lib/app-icon`：缓存/单飞/并发池/超时/回退/失败重试都在那里。
     这里只描述「要哪些路径」；Hook 内部按 15s×3 次自动重试（与原 AppDock 语义一致）。 */
  const { icons, request: requestIcons } = useAppIcons({ size: px });
  useEffect(() => {
    if (!isTauri() || !cfg.enabled) return;
    requestIcons(cfg.items.map((it) => it.path));
  }, [cfg.enabled, cfg.items, requestIcons]);

  /** 运行指示（3s 轮询，仅栏启用且开关打开时才跑）。
   *
   * ⚠ 关闭分支不要无条件 `setRunning(new Set())`：每次 effect 重跑都新建 Set，
   * 引用变化会触发下一次渲染 → 若该渲染又让依赖变化就是自激循环。这里只在
   * 「当前确实有内容」时才清空，空态直接不写。
   *
   * ⚠ 轮询结果要做**集合比较**再写回：旧实现每 3s 新建一个 Set，引用必变，
   * 于是整条栏（含每个图标的 ref 回调）每 3s 无意义地重渲染一次，
   * 在 20 图标 + 放大同时开时是白白多出来的掉帧来源。 */
  const pollRunning = isTauri() && cfg.enabled && cfg.showRunning;
  useEffect(() => {
    if (!pollRunning) setRunning((prev) => (prev.size === 0 ? prev : new Set()));
  }, [pollRunning]);

  /* 轮询代际：开关切换/卸载后，上一代的在途 IPC 结果必须丢弃。 */
  const pollGenRef = useRef(0);
  useEffect(() => {
    const gen = ++pollGenRef.current;
    return () => {
      if (pollGenRef.current === gen) pollGenRef.current += 1;
    };
  }, [pollRunning]);

  useVisibleInterval(pollRunning, RUNNING_POLL_MS, () => {
    /* 隐藏/遮挡由 hook 停表；栏体自动收起时进程快照同样无意义。 */
    if (barHiddenRef.current) return;
    const gen = pollGenRef.current;
    void listRunningAppDock()
      .then((list) => {
        if (gen !== pollGenRef.current || !Array.isArray(list)) return;
        const next = new Set(list.map((s) => s.toLowerCase()));
        setRunning((prev) => {
          if (prev.size !== next.size) return next;
          for (const name of next) if (!prev.has(name)) return next;
          return prev;
        });
      })
      .catch(() => {});
  });

  /** 运行态只在「进程快照 / 清单 / 开关」变化时重算：悬停进出会重渲染整条栏，
   *  若在渲染体内逐图标做三维子串匹配（20 图标 × 3 键 × 200 进程），每次悬停
   *  都白算两轮。 */
  const runningFlags = useMemo(() => {
    const map = new Map<string, boolean>();
    if (!cfg.showRunning) return map;
    for (const it of cfg.items) map.set(it.id, isAppRunning(runningMatchKeys(it.path, it.label), running));
    return map;
  }, [cfg.items, cfg.showRunning, running]);

  const launch = useCallback(
    (item: AppDockItemModel) => {
      if (!isTauri()) return;
      void launchAppDockItem(item).catch(() => {
        /* 路径被删 / 无关联程序时后端会拒绝：静默吞掉会让用户以为「点了没反应」。 */
        showToast(tr("启动失败：{name}", { name: item.label }), "error");
      });
    },
    [tr]
  );

  const reveal = useCallback((item: AppDockItemModel) => {
    if (!isTauri()) return;
    void revealAppDockItem(item.path).catch(() => {});
  }, []);

  /** 打开启动台（「开始」按钮与栏体右键菜单共用）。失败不静默：建窗失败在
   *  真机上表现为「点了没反应」，toast 是唯一的现场证据。 */
  const [launcherOpen, setLauncherOpen] = useState(false);
  const openLauncher = useCallback(() => {
    if (!isTauri()) return;
    setLauncherOpen(true);
    void invoke("show_launcher_window").catch((err) => {
      console.warn("[appdock] open launcher failed", err);
      setLauncherOpen(false);
      pushAppToast(tr("启动台打开失败"), tr("请稍后重试"), "error");
    });
  }, [tr]);
  /* 启动台收起（Esc / 点面板外 / 失焦 / 启动应用）时 Rust 广播关闭信号，
     按钮的 active 态据此复位——不依赖本窗 blur（启动台抢焦点的那一刻就 blur）。 */
  useTauriEvent("launcher:closed", () => setLauncherOpen(false));
  /* F5-11：Rust 的三条 hide 路径（失焦 / 热键 / 前端 hide）都会广播
     `launcher:closed`，但 `WindowEvent::Destroyed`（渲染进程崩溃 / 被强杀）
     只重置内部就绪位、**不发**事件——事件一丢，按钮 active 就永久亮着
     （功能不受影响：再点会 show 现有窗口或重建，只是图标状态是陈旧的）。
     前端可判定的兜底：本窗重新获得焦点 / 页面重新可见时，启动台必然已不在
     前台（Rust 的 launcher 一失焦就 hide 并广播），直接复位。
     彻底解法仍需 Rust 侧一条 `get_launcher_state` 查询（跨文件，见交付说明）。 */
  useEffect(() => {
    const reset = () => setLauncherOpen(false);
    window.addEventListener("focus", reset);
    document.addEventListener("visibilitychange", reset);
    return () => {
      window.removeEventListener("focus", reset);
      document.removeEventListener("visibilitychange", reset);
    };
  }, []);

  /** 栏体空白处右键：给 Dock 自己的菜单。
   *  不拦的话会冒泡到画布的「添加小组件 / 视图管理」——在 Dock 上弹画布菜单
   *  是错误上下文（真机上很容易误点“添加小组件”）。图标的右键菜单自己已
   *  `stopPropagation`，不会走到这里。 */
  const openBarMenu = (e: React.MouseEvent) => {
    openContextMenu(e, [
      /* 可发现性：不知道“能拖”的用户否则没有任何添加入口。 */
      { label: tr("添加应用…"), onSelect: () => void pickAdd(false) },
      /* 复用快捷方式组件已有的「添加文件夹」键，不另造一个只差省略号的同义键。 */
      { label: tr("添加文件夹"), onSelect: () => void pickAdd(true) },
      { type: "separator" },
      /* 按钮可被设置隐藏；菜单项常驻，避免「关掉按钮后启动台没有鼠标入口」。 */
      { label: tr("打开应用启动台"), onSelect: openLauncher },
      /* 任务栏折叠的就近入口：不必为了试一下去设置页找开关。
         只写配置——collapseTaskbar 的 effect 会统一调 taskbar_set_autohide
         （含失败 toast 与重启自愈），这里再手动 invoke 一次是重复 IPC。 */
      {
        label: cfg.collapseTaskbar ? tr("展开 Windows 任务栏") : tr("折叠 Windows 任务栏"),
        onSelect: () => {
          useAppDockStore.getState().update({ collapseTaskbar: !cfg.collapseTaskbar });
        }
      },
      { label: tr("应用 Dock 栏设置"), onSelect: () => openSettingsPageTo("appdock") },
      /* 摆过位置之后才有「恢复贴边」的语义：用条件项而不是常驻的禁用项，
         默认状态下菜单里不会多一行无效动作。 */
      ...(cfg.freePos ? [{ type: "separator" as const }, { label: tr("恢复默认贴边"), onSelect: resetPos }] : [])
    ]);
  };

  /** 图标的右键菜单。**稳定引用**（与 AppDockItem 的 memo 配套）：
   *  条目数与下标在点击那一刻现读，不把 cfg.items.length 写进依赖。 */
  const handleItemMenu = useCallback(
    (e: React.MouseEvent, item: AppDockItemModel, index: number) => {
      const count = useAppDockStore.getState().config.items.length;
      openContextMenu(e, [
        { label: tr("打开"), onSelect: () => launch(item) },
        { label: tr("在资源管理器中显示"), onSelect: () => reveal(item) },
        { type: "separator" },
        /* 几十个图标时拖动排序不现实：菜单里给两条直达（首/尾）的入口。 */
        { label: tr("移到最前"), disabled: index === 0, onSelect: () => moveItem(index, 0) },
        { label: tr("移到最后"), disabled: index === count - 1, onSelect: () => moveItem(index, count - 1) },
        { type: "separator" },
        { label: tr("从栏中移除"), danger: true, onSelect: () => removeItem(item.id) }
      ]);
    },
    [launch, moveItem, removeItem, reveal, tr]
  );

  /** 工具栏键盘语义（WAI-ARIA toolbar pattern）：←/→ 在图标间移动，Home/End
   *  跳首尾，Alt+←/→ 排序，Delete/Backspace 移除。同样是稳定引用。 */
  const handleTileKey = useCallback(
    (e: React.KeyboardEvent<HTMLButtonElement>, item: AppDockItemModel, index: number) => {
      const total = useAppDockStore.getState().config.items.length;
      const buttons = () => rootRef.current?.querySelectorAll<HTMLButtonElement>(".appdock-tile");
      if (e.key === "Delete" || e.key === "Backspace") {
        e.preventDefault();
        /* 删完焦点落到同位置的下一项（元素被卸载，不主动接住就掉到 body）。 */
        const target = Math.min(index, total - 2);
        removeItem(item.id);
        /* 键盘删除与拖出移除同款「撤销」toast：两条删除路径体感一致，
           误按 Backspace 也不必去启动台把应用找回来。 */
        pushAppToast(tr("已从栏中移除"), item.label, "info", {
          action: { label: tr("撤销"), run: () => addItems([item], index) }
        });
        if (target >= 0) window.requestAnimationFrame(() => buttons()?.[target]?.focus());
        return;
      }
      /* Alt + ←/→：键盘排序（鼠标拖动之外的等价入口，键盘用户也排得了）。 */
      if (e.altKey && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
        e.preventDefault();
        const to = e.key === "ArrowLeft" ? index - 1 : index + 1;
        if (to < 0 || to >= total) return;
        moveItem(index, to);
        window.requestAnimationFrame(() => buttons()?.[to]?.focus());
        return;
      }
      let next: number | null = null;
      if (e.key === "ArrowLeft") next = index - 1;
      else if (e.key === "ArrowRight") next = index + 1;
      else if (e.key === "Home") next = 0;
      else if (e.key === "End") next = total - 1;
      if (next === null) return;
      e.preventDefault();
      const clamped = Math.min(total - 1, Math.max(0, next));
      buttons()?.[clamped]?.focus();
    },
    [addItems, moveItem, removeItem, tr]
  );

  /* 「开始」按钮的元素引用：它不参与排序 / 插入位的下标体系，但放大要跟
     同一排图标一致（否则指针扫到最左端时“左边那块不动”）。 */
  const launcherRef = useRef<HTMLButtonElement | null>(null);

  const {
    rowRef,
    onPointerMove,
    onPointerEnter: magnifyEnter,
    onPointerLeave,
    tileRef
  } = useAppDockMagnify({
    amp: cfg.hoverAmp,
    iconSize: cfg.iconSize,
    count: cfg.items.length,
    leadRef: launcherRef
  });

  /* 超宽：图标总宽超过屏幕时启用横向滚动（在栏体内部滚，放大不被裁）。 */
  const [overflowing, setOverflowing] = useState(false);
  useEffect(() => {
    /* 左端「开始」按钮组不是「一个图标宽」：CSS 里是 icon×1.06 的按钮（比图标
       略大一点）+ 1px 分隔线 + 两段 gap（`.appdock-tiles` 的 gap 同时作用在
       它们之间）。 */
    const launcherLead = cfg.showLauncher ? Math.round(cfg.iconSize * 1.06) + 1 + cfg.gap * 2 : 0;
    /* 栏体宽高是布局 px：可用宽度也必须换到布局口径（viewport() 的布局宽，
       界面缩放 ≠100% 时直接比会把可用宽度多算/少算 zoom 倍）。 */
    const calc = () =>
      setOverflowing(dockOverflows(cfg.items.length, cfg.iconSize, cfg.gap, viewport().w, launcherLead));
    calc();
    window.addEventListener("resize", calc);
    /* P3-53 同款：界面缩放写在 html 的内联 style 上、不触发 resize——不跟着
       重算的话，缩放改大后该进横向滚动的栏仍按旧宽度横排溢出，直到下次窗口
       resize 才自愈。MutationObserver 零轮询且与 LauncherView 列数同口径。 */
    const mo = new MutationObserver(calc);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["style"] });
    return () => {
      window.removeEventListener("resize", calc);
      mo.disconnect();
    };
  }, [cfg.gap, cfg.iconSize, cfg.items.length, cfg.showLauncher]);

  /* 滚轮转横向：横向容器不响应纵向滚轮，不转的话用户会以为“滚不动”。 */
  useEffect(() => {
    const row = rowRef.current;
    if (!row || !overflowing) return;
    const onWheel = (e: WheelEvent) => {
      const delta = Math.abs(e.deltaY) > Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
      if (delta === 0) return;
      e.preventDefault();
      row.scrollLeft += delta;
    };
    row.addEventListener("wheel", onWheel, { passive: false });
    return () => row.removeEventListener("wheel", onWheel);
  }, [overflowing, rowRef]);

  /** 把一批路径归一后加入栏：OS 拖入与右键「添加应用…/添加文件夹…」共用。
   *  `at` 缺省时追加到末尾（菜单入口没有插入位概念）。 */
  const addPaths = useCallback(
    (paths: string[], at?: number) => {
      if (!isTauri() || paths.length === 0) return;
      void resolveAppDockPaths(paths)
        .then((resolved) => {
          const now = Date.now();
          const items = (Array.isArray(resolved) ? resolved : []).map((r, i) => ({
            id: `ad-${(now + i).toString(36)}-${i}`,
            label: r.label || r.path,
            path: r.path,
            kind: (["app", "file", "folder", "url"].includes(r.kind) ? r.kind : guessKind(r.path)) as
              "app" | "file" | "folder" | "url",
            ...(r.args ? { args: r.args } : {}),
            pinned: true,
            addedAt: now + i
          }));
          if (items.length === 0) {
            /* 全部被后端剔除（UNC / shell: / 空路径）：静默丢会让用户以为
               「拖了没反应」，必须给一句可见解释。 */
            showToast(tr("这些项目无法添加（不支持网络路径与 shell: 启动项）"), "error");
            return;
          }
          addItems(items, at);
          const skipped = paths.length - items.length;
          if (skipped > 0) {
            showToast(tr("已添加 {n} 项，跳过 {skipped} 项", { n: items.length, skipped }), "info");
          }
        })
        .catch((err: unknown) => {
          console.warn("[appdock] resolve failed", err);
          showToast(tr("添加失败，请重试"), "error");
        });
    },
    [addItems, tr]
  );

  /** 右键菜单里的“添加…”入口：文件多选 / 目录单选。对话框失败（非桌面版）只记录，不弹错。 */
  const pickAdd = useCallback(
    async (directory: boolean) => {
      try {
        if (directory) {
          const dir = await pickFolderPath({ title: tr("选择要添加的文件夹") });
          if (dir) addPaths([dir]);
          return;
        }
        const picked = await pickFilePaths({
          title: tr("选择要添加的应用"),
          filters: [{ name: tr("应用与快捷方式"), extensions: ["exe", "lnk", "bat", "cmd", "appref-ms"] }]
        });
        if (picked.length > 0) addPaths(picked);
      } catch (err) {
        console.warn("[appdock] pick failed", err);
      }
    },
    [addPaths, tr]
  );

  /** 拖入：OS 文件拖放（Tauri 原生事件）。
   *
   * ⚠ 拖放事件是**整窗**范围（本窗铺满一屏）：必须自己判「指针在不在栏附近」，
   * 否则把文件拖到屏幕任意角落，整条栏都会亮起描边，而实际插入位置又由 x 硬算，
   * 看起来像「拖到桌面却加进了 Dock」。只在栏附近才亮 + 才接收。
   *
   * `enabled` 门控订阅本身：桌面窗里可能同时有多个 `useOsFileDrop`（每个
   * 快捷方式组件一个），拖动期间每个监听器都要跑一次几何换算——栏没开就不该
   * 占一个车道。 */
  useOsFileDrop((e) => {
    if (!cfg.enabled || editing) return;
    const nearBar = () => {
      const r = rootRef.current?.getBoundingClientRect();
      if (!r) return false;
      return (
        e.x >= r.left - DROP_SLACK_PX &&
        e.x <= r.right + DROP_SLACK_PX &&
        e.y >= r.top - DROP_SLACK_PX &&
        e.y <= r.bottom + DROP_SLACK_PX
      );
    };
    if (e.type === "enter" || e.type === "over") {
      const inside = nearBar();
      setDropHint(inside);
      updateDropAt(inside ? insertionMarks(rowRef.current, e.x, cfg.gap) : null);
      return;
    }
    if (e.type === "leave") {
      setDropHint(false);
      setDropAt(null);
      return;
    }
    if (e.type !== "drop" || e.paths.length === 0) return;
    setDropHint(false);
    setDropAt(null);
    if (!nearBar()) return;
    const at = insertionMarks(rowRef.current, e.x, cfg.gap)?.at ?? cfg.items.length;
    addPaths(e.paths, at);
  }, cfg.enabled && !editing);

  /* ── 拖动排序 ─────────────────────────────────────────────────────
   * 用 Pointer Events 而不是 HTML5 `draggable`：后者是原生拖放通道，会和
   * OS 文件拖入抢同一套事件，且 WebView2 拖动时会带一个系统生成的半透明图。
   * 阈值 6px：小于它仍当点击（否则「手一抖就变成排序、应用点不开」）。 */
  const [drag, setDrag] = useState<{ from: number; pointerId: number; startX: number } | null>(null);
  const dragStart = useRef<{ from: number; x: number; y: number } | null>(null);
  /** 栏内排序的条带会话（C2：冻结快照 + 槽位状态机 + 让位几何）。 */
  const dragSession = useRef<StripSession | null>(null);
  /** 最近一次指针（布局坐标，会话坐标系）——离散变化时重画用。 */
  const dragPointer = useRef({ x: 0, y: 0 });
  /** 拖动开始时拍下的 tile 快照：移动中每帧都 querySelectorAll 没必要。 */
  const dragTiles = useRef<HTMLElement[]>([]);
  /** 当前是否在“拖出移除”区（ref 做边界判断，只在翻转时 setState）。 */
  const dragOutside = useRef(false);
  const [removing, setRemoving] = useState(false);
  /** 松手落位（FLIP）：提交前的元素位置快照 + 递增节拍。 */
  const flipSnap = useRef<Map<string, { x: number; y: number }> | null>(null);
  const flipTimer = useRef(0);
  const [flipTick, setFlipTick] = useState(0);
  /** 拖完紧跟的那一次 click 不能当成启动（否则「排个序把应用打开了」）。
   *  时间窗口径（见 strip-reorder 的 click swallow）：松手可能落在栏外、浏览器
   *  根本不派发 click，布尔闩会一直开着吞掉下一次真心点击。 */
  const swallowClick = useRef(createStripClickSwallow());
  /** 按住但还没越过阈值的「候选拖动」的窗口级监听清理函数。 */
  const pendingDragCleanup = useRef<(() => void) | null>(null);

  /** 拖动视觉：被拖项跟手（--drag-dx），邻居让出/补上一个槽位（--drag-shift）。
   *  两者都走 `translate`（与放大用的 `transform` 独立，互不覆盖）。
   *
   *  几何全部来自条带会话（布局单位）：跟手位移由 `stripFollowOffset` 折好并
   *  钳到栏体宽度内（图标不该被拖出屏幕），让位取会话的 `shifts()`。 */
  const paintDrag = useCallback((pointerX: number) => {
    const session = dragSession.current;
    const tiles = dragTiles.current;
    if (!session || tiles.length === 0) return;
    const from = session.state.from;
    const moving = tiles[from];
    if (moving) {
      const follow = stripFollowOffset(session, { x: pointerX, y: 0 });
      const span = toLayout(rootRef.current?.getBoundingClientRect().width ?? 0);
      const dx = Math.max(-span, Math.min(span, follow.dx));
      moving.style.setProperty("--drag-dx", `${dx.toFixed(1)}px`);
    }
    const shifts = session.shifts();
    tiles.forEach((el, i) => {
      if (i === from) return;
      const shift = shifts.get(i) ?? 0;
      const want = shift === 0 ? "0px" : `${shift}px`;
      /* 值没变就不写：拖动每帧都写 N 个 style 会白白喂给穿透采集。 */
      if (el.style.getPropertyValue("--drag-shift") !== want) el.style.setProperty("--drag-shift", want);
    });
  }, []);

  const clearDragPaint = useCallback(() => {
    for (const el of dragTiles.current) {
      el.style.removeProperty("--drag-dx");
      el.style.removeProperty("--drag-shift");
    }
    dragTiles.current = [];
    dragSession.current = null;
  }, []);

  /** 拍下当前每个图标的视口位置（key = 条目 id），供松手后的落位动画算位移。 */
  const snapshotTiles = useCallback(() => {
    const map = new Map<string, { x: number; y: number }>();
    const items = useAppDockStore.getState().config.items;
    dragTiles.current.forEach((el, i) => {
      const id = items[i]?.id;
      if (!id) return;
      const r = el.getBoundingClientRect();
      map.set(id, { x: r.x, y: r.y });
    });
    return map;
  }, []);

  /** 清掉所有 FLIP 内联样式（新拖动开始 / 卸载时）。 */
  const clearFlip = useCallback(() => {
    if (flipTimer.current) {
      window.clearTimeout(flipTimer.current);
      flipTimer.current = 0;
    }
    const tiles = rowRef.current?.querySelectorAll<HTMLElement>(".appdock-tile") ?? [];
    for (const el of tiles) {
      el.style.removeProperty("transition");
      el.style.removeProperty("--flip-x");
      el.style.removeProperty("--flip-y");
    }
  }, [rowRef]);

  useEffect(() => () => clearFlip(), [clearFlip]);

  /* 松手落位（FLIP）：排序提交后 DOM 已经换位，先把图标“反向”移回旧位置一帧，
     再过渡到 0——否则松手就是一次硬瞬移。取消（Esc）也同样滑回原位。 */
  useLayoutEffect(() => {
    const snap = flipSnap.current;
    flipSnap.current = null;
    if (!snap) return;
    const row = rowRef.current;
    if (!row) return;
    const tiles = Array.from(row.querySelectorAll<HTMLElement>(".appdock-tile"));
    const items = useAppDockStore.getState().config.items;
    const moved: HTMLElement[] = [];
    tiles.forEach((el, i) => {
      const id = items[i]?.id;
      const old = id ? snap.get(id) : undefined;
      if (!old) return;
      const now = el.getBoundingClientRect();
      /* gBCR 是视觉坐标、--flip-* 写进 translate 是布局 px：除回 zoom。 */
      const dx = toLayout(old.x - now.x);
      const dy = toLayout(old.y - now.y);
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return;
      /* 先禁用过渡写入反向偏移，强制一次回流后再启用过渡归零，
         否则“写入偏移”这一步自己就会被补间掉。 */
      el.style.transition = "none";
      el.style.setProperty("--flip-x", `${dx.toFixed(1)}px`);
      el.style.setProperty("--flip-y", `${dy.toFixed(1)}px`);
      moved.push(el);
    });
    if (moved.length === 0) return;
    void row.offsetWidth;
    for (const el of moved) el.style.transition = "translate var(--dur-fx, 0.2s) var(--ease-out)";
    requestAnimationFrame(() => {
      for (const el of moved) {
        el.style.setProperty("--flip-x", "0px");
        el.style.setProperty("--flip-y", "0px");
      }
    });
    flipTimer.current = window.setTimeout(() => {
      flipTimer.current = 0;
      for (const el of moved) {
        el.style.removeProperty("transition");
        el.style.removeProperty("--flip-x");
        el.style.removeProperty("--flip-y");
      }
    }, 260);
  }, [flipTick, rowRef]);

  /* 无论有没有真的拖起来，松手都必须清掉「按下记录」。
     否则一次普通点击后，鼠标再移动到栏内就会拿旧的按下点当起点，
     无缘无故进入排序态（不需要再按一次）。 */
  useEffect(() => {
    const clear = () => {
      dragStart.current = null;
    };
    window.addEventListener("pointerup", clear);
    window.addEventListener("pointercancel", clear);
    return () => {
      window.removeEventListener("pointerup", clear);
      window.removeEventListener("pointercancel", clear);
    };
  }, []);

  /** 启动点击：拖完紧跟的那一次 click 不能当成启动（否则「排个序把应用打开了」）。
   *  判断放在栏体这一层，图标侧只负责上报「哪个条目被点」。
   *  F5-10：返回「这次点击有没有真的去启动」——图标侧据此决定要不要播压弹，
   *  被吞掉的那一次不再空弹一下。 */
  const handleLaunch = useCallback(
    (item: AppDockItemModel): boolean => {
      /* 只吞这一次：时间窗本身会自然过期，不依赖「下一次点击来复位」。 */
      if (swallowClick.current.consume()) return false;
      launch(item);
      return true;
    },
    [launch]
  );

  /** 越过阈值：把「候选拖动」升级成真正的排序拖动（栏内 / 栏外都走这里）。 */
  const startReorderDrag = useCallback(
    (from: number, pointerId: number, origin: { x: number; y: number }, at: { x: number; y: number }) => {
      const tiles = Array.from(rowRef.current?.querySelectorAll<HTMLElement>(".appdock-tile") ?? []);
      /* 冻结快照（C2）：**布局**矩形（offsetLeft/offsetWidth）——放大用 transform，
         gBCR 会随悬停放大逐帧漂移，插入位会跟着抖。 */
      const snapshot = measureStrip({
        elements: tiles,
        from,
        zoom: 1,
        originX: 0,
        /* 步长取配置值（iconSize + gap）：测量值在悬停放大 / 字体未就绪时会偏，
           而配置值就是这一排图标的布局节距。 */
        stride: cfg.iconSize + cfg.gap,
        measure: (el) => ({ left: el.offsetLeft, width: el.offsetWidth })
      });
      if (!snapshot) return;
      dragTiles.current = tiles;
      dragPointer.current = at;
      setDrag({ from, pointerId, startX: origin.x });
      dragSession.current = createStripSession({
        snapshot,
        /* 跟手零点 = pointerdown（布局坐标）。 */
        start: toLayout(origin),
        /* 拖出移除：指针离开栏体上下沿 120px（方案 §6.1 的“拖出移除”阈值）。 */
        outside: (p) => {
          const r = rootRef.current?.getBoundingClientRect();
          if (!r) return false;
          const bar = toLayoutRect(r);
          return p.y < bar.y - 120 || p.y > bar.y + bar.h + 120;
        },
        /* 应用栏的「移除」交给幽灵/描边提示：拖出时邻居**不补位**（与岛磁贴
           的收拢让位不同）。 */
        holdOutside: true,
        onMove: (pointer) => {
          dragPointer.current = pointer;
          paintDrag(pointer.x);
        },
        onChange: (state) => {
          if (state.outside !== dragOutside.current) {
            dragOutside.current = state.outside;
            setRemoving(state.outside);
            if (state.outside) {
              const moving = tiles[from];
              setTip({ label: tr("松开即可移除"), x: moving ? moving.offsetLeft + moving.offsetWidth / 2 : 0 });
            } else {
              hideTip();
            }
          }
          paintDrag(dragPointer.current.x);
        }
      });
      /* 第一帧就先“拿起来 + 让位”：窗口级 move 监听要等本次渲染后才绑定，
         不在这里算一次，越过阈值的那一帧会看起来毫无反馈。
         顺带用越过阈值的那一刻指针定槽位（真实拖拽里这一下可能已经跨过邻居）。 */
      dragSession.current.move(at);
      paintDrag(at.x);
      hideTip();
      /* 拖动时图标不应该继续跟着指针放大：清一次 --e，后续 move 也不再进放大。 */
      onPointerLeave();
      /* 捕获指针：拖到栏外甚至屏幕边缘仍能收到 move/up（否则松手落在别的窗口上，
         排序态会永久卡住）。捕获失败（合成事件/非指针环境）不影响主流程。 */
      try {
        rootRef.current?.setPointerCapture(pointerId);
      } catch {
        /* ignore */
      }
    },
    [cfg.gap, cfg.iconSize, hideTip, onPointerLeave, paintDrag, rowRef, tr]
  );

  const beginDrag = useCallback(
    (e: React.PointerEvent<HTMLButtonElement>, index: number) => {
      /* 编辑态整条栏在「摆放」语义下，图标不参与排序（父级已关掉命中，
         这里兜的是键盘/程序化触发）。 */
      if (editing) {
        dragStart.current = null;
        return;
      }
      /* 上一轮落位动画未结束时重新拿起：先清掉 FLIP 内联样式，
         否则 --flip 与新拖拽位移叠加会跳一下。 */
      clearFlip();
      pendingDragCleanup.current?.();
      pendingDragCleanup.current = null;
      swallowClick.current.reset();
      /* 只剩一条也允许拖出移除（旧实现要求 ≥2 条，最后一条永远拖不掉）。 */
      if (e.button !== 0 || useAppDockStore.getState().config.items.length === 0) {
        dragStart.current = null;
        return;
      }
      const start = { from: index, x: e.clientX, y: e.clientY };
      dragStart.current = start;
      /* 阈值判定必须挂在 window 上：拖出移除会很快离开栏体，栏内
         pointermove 收不到后续事件——竖直拖出时尤其明显（旧实现只比 X，
         竖直方向根本起不了拖）。 */
      function cleanup() {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", cleanup);
        window.removeEventListener("pointercancel", cleanup);
        if (pendingDragCleanup.current === cleanup) pendingDragCleanup.current = null;
      }
      function onMove(ev: PointerEvent) {
        if (dragStart.current !== start) {
          cleanup();
          return;
        }
        if (Math.hypot(ev.clientX - start.x, ev.clientY - start.y) < DRAG_THRESHOLD_PX) return;
        cleanup();
        dragStart.current = null;
        /* 布局坐标（圆点 + 当前点）：会话的坐标系与 offsetLeft 快照一致。 */
        startReorderDrag(
          start.from,
          ev.pointerId,
          { x: start.x, y: start.y },
          toLayout({ x: ev.clientX, y: ev.clientY })
        );
      }
      pendingDragCleanup.current = cleanup;
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", cleanup);
      window.addEventListener("pointercancel", cleanup);
    },
    [clearFlip, editing, startReorderDrag]
  );

  useEffect(
    () => () => {
      pendingDragCleanup.current?.();
    },
    []
  );

  const handleBarPointerMove = (e: React.PointerEvent) => {
    /* 编辑态图标区已退出命中（pointer-events: none），这里再兜一道：
       编辑时指针扫过不应触发放大与拖拽排序。 */
    if (editing) return;
    if (!drag) onPointerMove(e);
  };

  /** 拖动期间的窗口级指针监听：指针移出栏体也要继续算插入位，松手才算提交。 */
  useEffect(() => {
    if (!drag) return;
    /* 重入保护：finish 里 releasePointerCapture 会同步触发 lostpointercapture，
       不加闸就会把同一次落位算两遍（第二次 mark 已清空，虽无害但没必要）。 */
    let done = false;
    const move = (ev: PointerEvent) => {
      if (done) return;
      const session = dragSession.current;
      if (!session) return;
      /* gBCR 与 clientX 都是视觉坐标、快照是布局 px —— 统一折到布局空间
         （layout-frame.toLayout）再交给会话：跟手 / 让位 / 槽位全在会话里。 */
      session.move(toLayout({ x: ev.clientX, y: ev.clientY }));
    };
    const finish = (commit: boolean) => {
      if (done) return;
      done = true;
      const from = drag.from;
      const session = dragSession.current;
      const outside = session?.state.outside ?? false;
      const to = session?.state.to ?? from;
      /* 松手前拍一次位置：提交后由 FLIP 动画把图标从旧位置平滑过渡到新槽位。 */
      flipSnap.current = snapshotTiles();
      try {
        rootRef.current?.releasePointerCapture(drag.pointerId);
      } catch {
        /* ignore */
      }
      /* 落位快照必须在上面的 clearDragPaint 之前拍（含拖拽/让位偏移）。 */
      dragStart.current = null;
      dragOutside.current = false;
      clearDragPaint();
      setDrag(null);
      /* 注意：snapshotTiles 已在 clear 之前拍好并存在 flipSnap 里（见上一行注释） */
      setFlipTick((t) => t + 1);
      setDropAt(null);
      setRemoving(false);
      hideTip();
      /* 时间窗而不是布尔闩：松手落在栏外/别的元素上时浏览器不会再派发 click，
         布尔闩会一直开着，把用户下一次真心点击吞掉（真机表现「点图标没反应，
         再点一次才好」）。 */
      swallowClick.current.markFor(performance.now(), CLICK_SUPPRESS_MS);
      /* 拖动期间吞掉了 pointerleave：松手后补一次「指针还在不在栏内」。
         在栏外就把收起流程接上，否则自动收起的用户会看到栏一直挂着。 */
      window.requestAnimationFrame(() => {
        if (!cfg.autoHide || rootRef.current?.matches(":hover")) return;
        setHovered(false);
      });
      if (!commit) return;
      if (outside) {
        /* 拖出移除：带「撤销」toast（addItems 按原索引插回，路径去重会拒绝重复项）。 */
        const item = useAppDockStore.getState().config.items[from];
        if (!item) return;
        removeItem(item.id);
        pushAppToast(tr("已从栏中移除"), item.label, "info", {
          action: { label: tr("撤销"), run: () => addItems([item], from) }
        });
        return;
      }
      /* 会话的 to 已是「移出后的下标」口径（others 判定），与 moveItem 同源。 */
      if (to !== from) moveItem(from, to);
    };
    const up = () => finish(true);
    const cancel = () => finish(false);
    /* 捕获被系统回收（窗口失焦 / 触屏手势中断）：当取消，不提交半截排序。 */
    const lost = () => finish(false);
    const key = (ev: KeyboardEvent) => {
      // 窗级 Escape 守卫：输入法组合期 Esc 是「取消候选词」，不得当作取消拖动
      // （lint:ime 硬门禁：窗级 Esc 判定必须带 isComposing）。
      if (ev.key !== "Escape" || ev.isComposing) return;
      ev.preventDefault();
      ev.stopPropagation();
      finish(false);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("lostpointercapture", lost);
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("lostpointercapture", lost);
      window.removeEventListener("keydown", key, true);
    };
  }, [addItems, cfg.autoHide, clearDragPaint, drag, hideTip, moveItem, removeItem, snapshotTiles, tr]);

  /** 自动隐藏：收起后仍留 6px 可供悬停唤回（整条仍是一个命中区）。
   *
   * 「收起延迟」是设置页的滑条（200–3000ms），必须真接上：此前是离开即收，
   * 滑条等于装饰。收起动画期间指针回到栏内要能取消（否则收+展开会连跳）。 */
  const cancelHide = useCallback(() => {
    if (hideTimer.current) {
      window.clearTimeout(hideTimer.current);
      hideTimer.current = 0;
    }
  }, []);

  const handleEnter = useCallback(() => {
    cancelHide();
    setHovered(true);
    /* 栏体可能被「自动收起 / 对齐 / 屏幕变化」挪过位置：进入时重测一次行左边界，
       否则指针 x 会按旧原点换算，放大峰值落在隔壁图标上。 */
    magnifyEnter();
  }, [cancelHide, magnifyEnter]);

  const handleLeave = useCallback(() => {
    /* 拖动中指针离开只是「拖到栏外」：不能顺手收起（否则整条栏在拖拽途中下降）。 */
    if (drag) return;
    onPointerLeave();
    hideTip();
    cancelHide();
    if (!cfg.autoHide) {
      setHovered(false);
      return;
    }
    hideTimer.current = window.setTimeout(() => {
      hideTimer.current = 0;
      setHovered(false);
    }, cfg.hideDelayMs);
  }, [cancelHide, cfg.autoHide, cfg.hideDelayMs, drag, hideTip, onPointerLeave]);

  useEffect(() => cancelHide, [cancelHide]);

  /* 窗口失焦 / 隐藏时把**放大与气泡**清干净：
     用 Alt+Tab / 点别的窗口不会补发 pointerleave，旧实现会把 --e 和气泡冻在
     离开瞬间。
     ⚠ 但**不清 hovered**：点图标启动应用本身就会让本窗失焦，清 hovered 等于
     “点一个应用 Dock 就收起来”（autoHide 用户最反感的一条）。鼠标真离开时
     由 pointerleave 正常收；窗口整体隐藏时一并清掉。 */
  useEffect(() => {
    const dropHoverFx = () => {
      onPointerLeave();
      hideTip();
    };
    const onBlur = () => dropHoverFx();
    const onVisibility = () => {
      if (!document.hidden) return;
      cancelHide();
      setHovered(false);
      dropHoverFx();
    };
    window.addEventListener("blur", onBlur);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [cancelHide, hideTip, onPointerLeave]);

  /** 关掉自动收起时立即展开：否则栏会停在收起态，用户以为设置没生效。 */
  useEffect(() => {
    if (!cfg.autoHide) {
      cancelHide();
      setHovered(false);
    }
  }, [cancelHide, cfg.autoHide]);

  useEffect(() => {
    const id = window.setTimeout(() => {
      window.dispatchEvent(new CustomEvent(HIT_RECTS_DIRTY_EVENT));
    }, 260);
    return () => window.clearTimeout(id);
  }, [barHidden]);

  /** 任务栏折叠：配置为 true 时确保系统处于自动隐藏（重启 / explorer 重启后
   *  自愈）；配置从 true → false 时恢复「始终在顶」。
   *  **从未开启过就不写系统设置**——不覆盖用户在 Windows 设置里自己的选择。 */
  const prevCollapse = useRef(cfg.collapseTaskbar);
  useEffect(() => {
    const want = cfg.collapseTaskbar;
    const was = prevCollapse.current;
    prevCollapse.current = want;
    if (!want && !was) return;
    let alive = true;
    void setTaskbarAutohide(want)
      .then((active) => {
        if (!alive || active === want) return;
        /* 系统接受调用但未切换（Win11 部分版本）——不能让用户面对“开关开了没反应”。 */
        showToast(tr("系统未接受任务栏折叠，任务栏仍会显示"), "error");
      })
      .catch((err) => {
        if (!alive) return;
        console.warn("[appdock] taskbar autohide failed", err);
        showToast(tr("任务栏折叠失败"), "error");
      });
    return () => {
      alive = false;
    };
  }, [cfg.collapseTaskbar, tr]);

  /* ── 编辑模式：自由摆放 ──────────────────────────────────────────────
   * 非编辑态的位置由 edge / align / offset 决定（贴边语义）；编辑态给一枚
   * 把手，拖到哪就钉在哪（落盘 `freePos`）。
   *
   * 拖动期间用本地 `movePos` 跟手，松手才写 store：每帧一次跨窗广播（
   * `update` 会 persist + emit）代价太高，而且中途位置对其它窗口没有意义。 */
  const [movePos, setMovePos] = useState<AppDockPos | null>(null);
  const [moving, setMoving] = useState(false);
  const moveCleanup = useRef<(() => void) | null>(null);
  useEffect(() => () => moveCleanup.current?.(), []);

  const beginMove = useCallback((e: React.PointerEvent) => {
    if (e.button !== 0) return;
    const el = rootRef.current;
    if (!el) return;
    e.preventDefault();
    e.stopPropagation();
    /* 起点取**当前视觉位置**（而非 freePos）：编辑态可能带着“让开编辑工具栏”
       的抬升，用 freePos 当起点会让第一次拖动跳一下。 */
    const rect = toLayoutRect(el.getBoundingClientRect());
    const size = { w: rect.w, h: rect.h };
    const startX = e.clientX;
    const startY = e.clientY;
    let moved = false;
    let raf = 0;
    let live: AppDockPos | null = null;
    setMoving(true);
    /* 视口钳制统一走 layout-frame（布局视口 + 取整口径）。 */
    const vp = viewport();
    const clamp = (x: number, y: number): AppDockPos => clampToViewport({ x, y }, size, vp);
    const onMove = (ev: PointerEvent) => {
      if (!moved && Math.abs(ev.clientX - startX) + Math.abs(ev.clientY - startY) < MOVE_THRESHOLD_PX) return;
      moved = true;
      const delta = toLayout({ x: ev.clientX - startX, y: ev.clientY - startY });
      live = clamp(rect.x + delta.x, rect.y + delta.y);
      /* 与编辑工具栏拖拽同款：pointermove 合帧，每帧只落一次最新坐标。 */
      if (!raf) {
        raf = requestAnimationFrame(() => {
          raf = 0;
          if (live) setMovePos(live);
        });
      }
    };
    const detach = () => {
      if (raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      moveCleanup.current = null;
    };
    const onUp = () => {
      detach();
      setMoving(false);
      if (!moved) return;
      /* 落盘后位置唯一来源变成 `freePos`；同一次事件里清本地坐标，不会闪一下。 */
      useAppDockStore.getState().update({ freePos: live ?? null });
      setMovePos(null);
    };
    moveCleanup.current = detach;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }, []);

  /** 恢复贴边：清掉自由坐标（拖动把手双击 / 右键菜单 / 设置页共用）。 */
  const resetPos = useCallback(() => {
    setMovePos(null);
    useAppDockStore.getState().update({ freePos: null });
  }, []);

  /** 键盘微移（把手上方向键）：与拖动共用同一套视口钳制。 */
  const nudgePos = useCallback((dx: number, dy: number) => {
    const el = rootRef.current;
    if (!el) return;
    const rect = toLayoutRect(el.getBoundingClientRect());
    const base = useAppDockStore.getState().config.freePos ?? { x: rect.x, y: rect.y };
    useAppDockStore.getState().update({
      freePos: clampToViewport({ x: base.x + dx, y: base.y + dy }, { w: rect.w, h: rect.h })
    });
  }, []);

  /* 拖动中退出编辑（Esc / 跨窗广播）：把手随 `editing` 卸载，但 window 监听
     只有组件卸载才清——不在这里收尾就会「松手时把位置写回 store」。 */
  useEffect(() => {
    if (editing) return;
    moveCleanup.current?.();
    setMoving(false);
    setMovePos(null);
  }, [editing]);

  /* 视口变小（换分辨率 / 接回副屏）后把自由坐标收回可视区：
     否则整条栏可能永久落在屏外，用户连把手都抓不到（与编辑工具栏同款自愈）。 */
  useEffect(() => {
    if (!cfg.freePos) return;
    const onResize = () => {
      const el = rootRef.current;
      const cur = useAppDockStore.getState().config.freePos;
      if (!el || !cur) return;
      const rect = toLayoutRect(el.getBoundingClientRect());
      const next = clampToViewport(cur, { w: rect.w, h: rect.h });
      if (next.x !== cur.x || next.y !== cur.y) useAppDockStore.getState().update({ freePos: next });
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [cfg.freePos]);

  const style = useMemo<React.CSSProperties>(() => {
    /* 设置 → 栏体的唯一通道：所有可调参数都写成 CSS 变量，样式层只消费变量。
       此前只注入了 --appdock-gap，放大 / 染色 / 底色三根滑条写进 store 后
       **没有任何消费者**（CSS 里是另一套写死的值），真机上表现为「拖了没反应」。 */
    const s = {
      "--appdock-gap": `${cfg.gap}px`,
      "--appdock-icon": `${cfg.iconSize}px`,
      "--appdock-amp": cfg.hoverAmp,
      "--appdock-tint": cfg.tint,
      "--appdock-alpha-config": cfg.surfaceAlpha,
      /* 自由坐标不抬升（用户既然手摆过，就按他摆的位置原样呈现）。 */
      "--appdock-lift": "0px"
      /* 自定义属性不在 CSSProperties 里，得与索引签名求交才能动态赋值。 */
    } as React.CSSProperties & Record<string, string | number>;
    /* 自由坐标优先（用户在编辑模式里摆过的位置，不该被“改对齐”悄悄挪走）。 */
    const pos = movePos ?? cfg.freePos;
    if (pos) {
      s.left = pos.x;
      s.top = pos.y;
      return s;
    }
    /* 任务栏折叠后底边整条让给 Dock：不再为一条不可见的任务栏留 52px。
       以配置为准（而不是等 IPC 读回），首帧就落在正确位置。 */
    if (cfg.edge === "bottom") s.bottom = cfg.collapseTaskbar ? EDGE_GAP_PX : bottomInset;
    else s.top = EDGE_GAP_PX + (islandOn ? ISLAND_RESERVE_PX : 0);
    /* 编辑态上抬：编辑工具栏与多选批量工具栏都在底边，Dock 的 z（9999）会把
       它们压住。拾到两者之上两边都能点。
       用 `translate`（合成层）而不是改 `bottom`（布局）——后者每改一次就是一次
       reflow，且会被 lint:layout-anim 拦。贴顶时底部工具栏不会撞上，不需要抬。 */
    if (editing && cfg.edge === "bottom") s["--appdock-lift"] = `${EDIT_CLEARANCE_PX}px`;
    if (cfg.align === "center") {
      s.left = "50%";
      s.transform = "translateX(-50%)";
    } else if (cfg.align === "left") {
      s.left = EDGE_GAP_PX + Math.round(cfg.offset * 160);
    } else {
      s.right = EDGE_GAP_PX + Math.round(cfg.offset * 160);
    }
    return s;
  }, [
    cfg.align,
    cfg.collapseTaskbar,
    cfg.edge,
    cfg.freePos,
    cfg.gap,
    cfg.hoverAmp,
    cfg.iconSize,
    cfg.offset,
    cfg.surfaceAlpha,
    cfg.tint,
    bottomInset,
    editing,
    islandOn,
    movePos
  ]);

  /** 未启用直接不渲染（零成本）。
   *
   * ⚠ **不要在这里加「只在哪块屏显示」的判据**。屏门控已经由挂载点负责：
   * `WidgetCanvas` 用 `shouldMountAppDock(primaryWindow)` 判一次。
   * 本组件里再判就会双保险变双风险：`isPrimaryWidgetWindow()` 的取值源
   * `windows.rs::primary_widget_label` 只收集 `widget-<n>`，对任何非该命名的
   * 窗口都恒为 false——曾经用它做门控，结果整个栏永远不渲染
   *（真机实测「打开都找不到」）。 */
  if (!cfg.enabled) return null;

  const empty = cfg.items.length === 0;
  /* undefined = 还没回来（出骨架）；null = 已失败（出线性图标）。 */
  const iconSrcOf = (path: string) => icons[path] ?? null;
  const iconLoadingOf = (path: string) => icons[path] === undefined;
  /* is-pointing：指针在栏内时禁用 transform 过渡（完全跟手），
     离开后靠过渡回弹（见 feature-animations.css 的 appdock 段）。 */
  const barClass = `appdock${barHidden ? " is-hidden" : ""}${hovered ? " is-pointing" : ""}${
    dropHint ? " is-drop" : ""
  }${empty ? " is-empty" : ""}${overflowing ? " is-overflow" : ""}${drag ? " is-reordering" : ""}${
    removing ? " is-removing" : ""
  }${editing ? " is-editing" : ""}${moving ? " is-moving" : ""}`;

  return (
    <div
      ref={rootRef}
      className={barClass}
      style={style}
      data-material={material}
      data-edge={cfg.edge}
      data-background={cfg.showBackground ? "on" : "off"}
      data-reflect={cfg.reflect ? "on" : "off"}
      /* P3-41：`refraction` 此前是「无读写」的死字段（model 有默认值、无人消费）。
         这里落到 DOM 上，档 B 填图与预设包都能真正关掉折射层。 */
      data-refraction={cfg.refraction === false ? "off" : "on"}
      data-editing={editing ? "on" : "off"}
      data-interactive
      role="toolbar"
      aria-orientation="horizontal"
      aria-label={tr("应用 Dock 栏")}
      onPointerMove={handleBarPointerMove}
      onPointerEnter={handleEnter}
      onPointerLeave={handleLeave}
      onContextMenu={openBarMenu}
    >
      {/* 编辑态把手：整条栏的摆放入口。放在栏体左上角外侧，避开图标区
          （后者在编辑态 pointer-events: none，整个栏只有这里可抓）。 */}
      {editing && (
        <span
          className="appdock-move"
          role="button"
          tabIndex={0}
          title={tr("拖动调整位置（双击复位）")}
          aria-label={tr("拖动调整位置（双击复位）")}
          onPointerDown={beginMove}
          onDoubleClick={resetPos}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              resetPos();
              return;
            }
            const step = e.shiftKey ? 16 : 4;
            const dirs: Record<string, [number, number]> = {
              ArrowLeft: [-step, 0],
              ArrowRight: [step, 0],
              ArrowUp: [0, -step],
              ArrowDown: [0, step]
            };
            const d = dirs[e.key];
            if (!d) return;
            /* 方向键微移不得冒到画布的「移动选中组件」上（那会把两个语义
               叠加成双倍位移）。 */
            e.preventDefault();
            e.stopPropagation();
            nudgePos(d[0], d[1]);
          }}
          data-interactive
        >
          <Move size={13} />
        </span>
      )}
      <div className="appdock-glass" aria-hidden="true" />
      {/* 第 3 层：M1 为空占位；档 B 由 snapshot 填 background-image（§4.6） */}
      <div className="appdock-refraction" aria-hidden="true" />
      <div className="appdock-tint" aria-hidden="true" />

      <div className="appdock-tiles" ref={rowRef}>
        {/* 「开始」按钮：栏体最左端的 Win 徽标，点开应用启动台。
            刻意**不用** `.appdock-tile` 类——拖拽排序/插入位/让位全部按
            `.appdock-tile` 下标工作，多一个同类元素会把排序下标整体错位；
            放大另经 `leadRef` 单独写 `--e`（视觉上与图标同一条曲线）。 */}
        {cfg.showLauncher && (
          <>
            <button
              ref={launcherRef}
              className={`appdock-launcher${launcherOpen ? " is-active" : ""}`}
              type="button"
              title={tr("打开应用启动台")}
              aria-label={tr("打开应用启动台")}
              aria-haspopup="dialog"
              aria-expanded={launcherOpen}
              onClick={openLauncher}
              onKeyDown={(e) => {
                if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
                const tiles = rootRef.current?.querySelectorAll<HTMLButtonElement>(".appdock-tile");
                if (!tiles || tiles.length === 0) return;
                e.preventDefault();
                (e.key === "ArrowRight" ? tiles[0] : tiles[tiles.length - 1]).focus();
              }}
              data-interactive
            >
              <WinMark size={Math.round(cfg.iconSize * 0.5)} />
            </button>
            <span className="appdock-launcher-sep" aria-hidden="true" />
          </>
        )}
        {tip && (
          <span className="appdock-tip" style={{ left: tip.x }} role="presentation">
            {tip.label}
          </span>
        )}
        {/* 栏内拖拽排序时邻居已经让出空隙，不再叠一根竖线（两份指示互相干扰）；
            OS 文件拖入没有让位动画，竖线是唯一插入位指示。 */}
        {dropAt && !drag && <span className="appdock-drop-line" style={{ left: dropAt.x }} aria-hidden="true" />}
        {cfg.items.map((item, i) => (
          <AppDockItem
            key={item.id}
            item={item}
            index={i}
            size={cfg.iconSize}
            icon={iconSrcOf(item.path)}
            loading={iconLoadingOf(item.path)}
            running={runningFlags.get(item.id) ?? false}
            reflect={cfg.reflect}
            dragging={drag?.from === i}
            tileRef={tileRef(i)}
            onLaunch={handleLaunch}
            onDragStart={beginDrag}
            onMenu={handleItemMenu}
            onHover={showTip}
            onKeyDown={handleTileKey}
          />
        ))}
        {empty &&
          (cfg.showLauncher ? (
            /* 空栏的首次使用路径：点一下直接打开启动台从全部应用里挑，
               比“先知道能把应用拖进来”更自然。 */
            <button className="appdock-empty-hint is-action" onClick={openLauncher} data-interactive>
              {tr("打开启动台选择应用")}
            </button>
          ) : (
            <span className="appdock-empty-hint">{tr("把应用或快捷方式拖到这里")}</span>
          ))}
      </div>
    </div>
  );
}
