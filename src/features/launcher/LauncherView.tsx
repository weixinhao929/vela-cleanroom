/**
 * 启动台（Launcher）主视图 —— 全屏透明窗里居中的一块大号玻璃面板。
 *
 * 结构：搜索框 → 分区标签（全部 / 常用）→ 应用网格（A–Z / 搜索结果）→ 状态栏。
 * 行为：
 *  - 打开即聚焦搜索框；↑↓ 移动选中项，Enter 启动，Esc / 点面板外收起；
 *  - 图标按「进入视口」懒加载（上百个应用不做开学全量提取），失败回退字母磁贴；
 *  - 面板不透明度是可调的（右下滑条，本地持久化）——WebView2 的透明窗无法
 *    采样窗口后方像素，这里是**半透明玻璃**而不是真模糊（见 launcher.css 头注）。
 *
 * 数据来源：`lib/spotlight` 的应用索引与启动统计（与命令面板同口径），
 * 启动走 `launchApp`（累计频率，下一次「常用」区即时反映）。
 *
 * L1：扫描 / 取消 / 超时 / 回车提交闸由 `launcher-search-session` 的会话对象
 * 持有，本文件只渲染快照 + 接线事件（原先自带的 6s 扫描定时器已删除）。
 */
import {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties
} from "react";
import { RefreshCw, Search, X } from "lucide-react";

import { WinMark } from "../../components/WinMark";
import { pushAppToast } from "../../components/ToastHost";
import { useT } from "../../i18n-lite";
import { animDurations } from "../../lib/durations";
import { toCrashFields } from "../../lib/crash-log";
import { invoke, isTauri } from "../../lib/tauri";
import { isComposingEvent } from "../../lib/overlay-keyboard";
import { uiZoom } from "../../lib/ui-zoom";
import { useTauriEvent } from "../../lib/use-tauri-event";
import {
  appAvatarColors,
  appInitial,
  launchApp,
  loadLaunchStats,
  loadPinnedApps,
  searchApps,
  type AppInfo
} from "../../lib/spotlight";
import {
  clampLauncherAlpha,
  enterTarget,
  flattenSections,
  gridColumns,
  launcherAlphaVar,
  launcherSections,
  loadLauncherSettings,
  moveGridFocus,
  saveLauncherSettings,
  tileMagnify,
  type GridKey,
  type LauncherSection,
  type LauncherTab
} from "./launcher-model";
import { createLauncherSearchSession } from "./launcher-search-session";
import { sendLauncherReady } from "./launcher-ready";
import { useLauncherIcons } from "./use-launcher-icons";

/** 退场动画时长与 feature-animations.css 的 `--dur-fx-fast` 同源（+20ms 余量）。 */
const CLOSE_ANIM_MARGIN_MS = 20;

/** 图标逻辑尺寸：磁贴显示 72，按 96 预取给 hover 放大与高 DPI 留余量。 */
const ICON_SIZE = 96;

/** 网格最小磁贴宽（列数计算口径，与 launcher.css 的 grid 对齐）。 */
const GRID_MIN_TILE = 128;

/** 面板最大宽（列数计算与 css 的 `min(1180px, 92vw)` 同源）。 */
const PANEL_MAX_W = 1180;

/** 面板宽度的**布局** px：vw 与 `--launcher-cols` 都在布局空间求值，
 *  而 `window.innerWidth` 是视觉 px（含 html zoom）——不换算，界面缩放
 *  ≠100% 时列数会多算/少算一列。 */
function panelLayoutWidth(): number {
  return Math.min(PANEL_MAX_W, (window.innerWidth / uiZoom()) * 0.92);
}

const GRID_KEYS = new Set<string>(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"]);

export function LauncherView() {
  const tr = useT();
  /* L1：扫描 / 取消 / 超时 / 回车提交闸都在会话对象里（`launcher-search-session`），
     视图只渲染快照并接线事件。会话不含 React 依赖，单测直接驱动。 */
  const [session] = useState(() => createLauncherSearchSession());
  const snap = useSyncExternalStore(session.subscribe, session.getState);
  const apps = snap.apps;
  const scanning = snap.phase === "scanning";
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const [tab, setTab] = useState<LauncherTab>("all");
  const [stats, setStats] = useState(() => loadLaunchStats());
  const pinned = useMemo(() => loadPinnedApps(), []);
  const [focusIndex, setFocusIndex] = useState(-1);
  const [closing, setClosing] = useState(false);
  const [alpha, setAlpha] = useState(() => loadLauncherSettings().alpha);
  const [cols, setCols] = useState(() => gridColumns(panelLayoutWidth() - 56, GRID_MIN_TILE));

  const inputRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const closeTimer = useRef(0);
  const alphaTimer = useRef(0);
  const px = Math.round(ICON_SIZE * (typeof window === "undefined" ? 1 : window.devicePixelRatio || 1));
  const { icons, request, retry } = useLauncherIcons(px);

  /* ---------------- 数据：首帧扫描 + 卸载取消 ---------------- */

  /* layoutEffect 而非 effect：会话初始相位是 `idle`（未开始），用 effect 的话
     首帧会先画出「没有找到已安装应用」再翻成「正在扫描」——启动窗虽是
     `visible(false)` 建出来的，但复用窗重新显示时这一拍会真的可见。 */
  useLayoutEffect(() => {
    session.start();
    return () => session.cancel();
  }, [session]);

  /* ---------------- 分区 / 扁平顺序 ---------------- */

  /* 分区口径**唯一实现**：渲染走 deferredQuery（首帧不被输入阻塞），Enter 走
     同步 query。两处共用一个函数，才不会出现「看到的顺序」与「Enter 启动谁」
     各算一套（FF-02 的根因）。 */
  const buildSections = useCallback(
    (q: string): LauncherSection[] => launcherSections(apps, q, stats, pinned, tab),
    [apps, pinned, stats, tab]
  );

  const sections = useMemo(() => buildSections(deferredQuery), [buildSections, deferredQuery]);

  const flat = useMemo(() => flattenSections(sections), [sections]);
  /* 扁平总数：`onTileKeyDown` 的稳定依赖项（把 `flat.length` 直接写进依赖数组
     会让“只变了长度”也重建回调，进而让 memo 化的磁贴全部失效）。 */
  const total = flat.length;
  /* P2-28：键盘下标必须**按渲染位置**分配，不能按 path 反查。
     同一个应用同时出现在「常用」和字母区时，`new Map(flat.map((a,i)=>[a.path,i]))`
     只保留最后一次下标——「常用」里的磁贴拿到 12.. 的下标，于是 0..11 没有任何
     磁贴持有、两处同亮、`data-launcher-index` 与 DOM id 重复、按 ↓ 前 12 步
     无高亮。这里给每个分区一个起始偏移，第 i 个磁贴的下标 = 偏移 + i，与
     `flattenSections` 的顺序逐项对齐。 */
  const sectionBase = useMemo(() => {
    const out: number[] = [];
    let at = 0;
    for (const sec of sections) {
      out.push(at);
      at += sec.apps.length;
    }
    return out;
  }, [sections]);

  const frequentCount = useMemo(
    () => searchApps(apps, "", stats, pinned).filter((a) => (stats[a.path]?.count ?? 0) > 0).length,
    [apps, pinned, stats]
  );

  /* 选中项越界（结果变少 / 清空搜索）时收回，避免 Enter 打到看不见的项。 */
  useEffect(() => {
    setFocusIndex((i) => (i >= flat.length ? -1 : i));
  }, [flat.length]);

  /* 选中项滚动入视口：只滚最近的可滚动祖先（面板列表），不动窗口。 */
  useEffect(() => {
    if (focusIndex < 0) return;
    scrollRef.current
      ?.querySelector<HTMLElement>(`[data-launcher-index="${focusIndex}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [focusIndex]);

  /* ---------------- 关闭 / 就绪 / 复位 ---------------- */

  const close = useCallback(() => {
    if (closing) return;
    setClosing(true);
    if (closeTimer.current) window.clearTimeout(closeTimer.current);
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = 0;
      if (isTauri()) void invoke("hide_launcher").catch(() => {});
      setClosing(false);
    }, animDurations().fxFastMs + CLOSE_ANIM_MARGIN_MS);
  }, [closing]);

  useEffect(
    () => () => {
      if (closeTimer.current) window.clearTimeout(closeTimer.current);
      if (alphaTimer.current) window.clearTimeout(alphaTimer.current);
    },
    []
  );

  /* 首帧就绪握手：Rust 以 visible(false) 建窗，画完两帧再显示/聚焦。
     FF-04：握手改为有限重试（300ms / 1000ms 各补一次）+ 最终 logCrash——
     此前单次 `.catch(() => {})`，首次丢失后 Rust 的复用路径（`if !READY
     { return Ok(()) }`）会把之后每次「点开始」都静默忽略，且无任何日志。 */
  useEffect(() => {
    let raf1 = 0;
    let raf2 = 0;
    let cancelReady: (() => void) | null = null;
    raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        if (isTauri()) cancelReady = sendLauncherReady();
        inputRef.current?.focus();
      });
    });
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
      cancelReady?.();
    };
  }, []);

  /* 复用窗再次打开：清空搜索、回顶部、重读统计、重新聚焦。
     ⚠ **必须先撤掉在途的关闭定时器**：上一轮 Esc / 点面板外已经按退场
     动画时长排好了 `hide_launcher`，若这期间用户又点开始按钮，复位只把
     `closing` 置回 false、定时器照旧到点执行，窗口会在刚打开的一瞬被自己
     隐藏——实机上表现为「点了开始按钮，面板闪一下就不见了」。 */
  useTauriEvent("launcher:open", () => {
    if (closeTimer.current) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = 0;
    }
    setClosing(false);
    /* F8-04：上一轮启动成功后收起窗口，在途闸保持关闭；重新打开必须复位，
       否则本窗之后的所有点按都不再有反应。`reset()` 同时撤掉在途轮次，
       迟到结果不再落表（见会话模块的轮次代号）。 */
    session.reset();
    setQuery("");
    setTab("all");
    setFocusIndex(-1);
    setStats(loadLaunchStats());
    scrollRef.current?.scrollTo({ top: 0 });
    window.requestAnimationFrame(() => inputRef.current?.focus());
    if (session.getState().apps.length === 0) session.start();
  });

  /* 窗级 Esc：带 IME 组合期守卫（中文输入法取消候选词不关面板）。
     启动台是独立 OS 窗、窗内没有嵌套弹层，不需要进 Esc 分层栈。 */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || isComposingEvent(e)) return;
      e.preventDefault();
      close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [close]);

  /* ---------------- 列数：随窗口宽度与 UI 缩放 ---------------- */

  useEffect(() => {
    const calc = () => setCols(gridColumns(panelLayoutWidth() - 56, GRID_MIN_TILE));
    calc();
    window.addEventListener("resize", calc);
    /* P3-53：列数按**布局** px 计算（panelLayoutWidth 已除 uiZoom），设置里改
       「界面缩放」时不触发 window resize——此前列数停在旧值，缩放 125% 时每行
       少一列、面板右侧留白。zoom 写在 html 的内联 style 上，MutationObserver
       是可靠且零轮询的信号；resize 仍保留（窗口尺寸变化）。 */
    const mo = new MutationObserver(calc);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["style"] });
    return () => {
      window.removeEventListener("resize", calc);
      mo.disconnect();
    };
  }, []);

  /* ---------------- 图标：只请求进入过视口的条目 ---------------- */

  useEffect(() => {
    const root = scrollRef.current;
    if (!root) return;
    const tiles = root.querySelectorAll<HTMLElement>("[data-launcher-path]");
    const paths = Array.from(tiles)
      .map((el) => el.dataset.launcherPath ?? "")
      .filter(Boolean);
    if (typeof IntersectionObserver === "undefined") {
      request(paths);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        const hits: string[] = [];
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const path = (entry.target as HTMLElement).dataset.launcherPath;
          if (path) hits.push(path);
        }
        if (hits.length) request(hits);
      },
      { root, rootMargin: "240px 0px" }
    );
    tiles.forEach((el) => io.observe(el));
    return () => io.disconnect();
  }, [sections, request]);

  /* ---------------- 邻近放大（指针在网格上时，同一行按水平距离平滑放大） ----------------
   * Dock 的放大是逐帧写 `--e`；网格没有单一轴，但**一行内的水平距离**已经
   * 足够还原那种“波浪”。直接写 DOM 变量而不是 setState：一行十来张磁贴、
   * 指针每次移动都要更新，走 React 会把 memo 全部打穿（几百张磁贴）。
   *
   * 行判定用 `offsetTop`（布局值，不受放大 transform 影响），水平距离用
   * `getBoundingClientRect`（含界面缩放，与 clientX 同一坐标系）。 */
  const magGrid = useRef<HTMLDivElement | null>(null);
  const magHot = useRef<HTMLElement | null>(null);
  const magX = useRef(0);
  const magRaf = useRef(0);

  const paintMagnify = useCallback(() => {
    magRaf.current = 0;
    const grid = magGrid.current;
    const hot = magHot.current;
    if (!grid || !hot || hot.offsetWidth <= 0) return;
    const rowTop = hot.offsetTop;
    const width = hot.offsetWidth;
    for (const el of Array.from(grid.children) as HTMLElement[]) {
      /* 只放大同一行：上下行的磁贴水平距离也近，不筛就会整块面板一起肿。 */
      if (Math.abs(el.offsetTop - rowTop) > 2) {
        el.style.removeProperty("--lm");
        continue;
      }
      const r = el.getBoundingClientRect();
      /* gBCR 是视觉坐标、offsetWidth 是布局 px：距离除回 uiZoom 再喂给
         tileMagnify（宽度同口径），否则界面缩放 ≠100% 时峰值偏移。 */
      const distance = (magX.current - (r.left + r.width / 2)) / uiZoom();
      el.style.setProperty("--lm", tileMagnify(distance, width).toFixed(3));
    }
  }, []);

  const onGridPointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const hot = (e.target as HTMLElement).closest<HTMLElement>(".launcher-tile");
      if (!hot) return;
      const grid = e.currentTarget;
      /* 换到另一个网格（上一个 A–Z 分组）：把旧的清掉，否则它的 `--lm`
         会冻在最后一次的值上（那几格一直胖着）。 */
      if (magGrid.current && magGrid.current !== grid) {
        for (const el of Array.from(magGrid.current.children) as HTMLElement[]) el.style.removeProperty("--lm");
      }
      magGrid.current = grid;
      magHot.current = hot;
      magX.current = e.clientX;
      if (!magRaf.current) magRaf.current = requestAnimationFrame(paintMagnify);
    },
    [paintMagnify]
  );

  const onGridPointerLeave = useCallback(() => {
    if (magRaf.current) {
      cancelAnimationFrame(magRaf.current);
      magRaf.current = 0;
    }
    const grid = magGrid.current;
    magGrid.current = null;
    magHot.current = null;
    if (!grid) return;
    for (const el of Array.from(grid.children) as HTMLElement[]) el.style.removeProperty("--lm");
  }, []);

  /* 结果集变化（搜索 / 切分区 / 重扫）与卸载都清干净：元素会重排，
     残留的 `--lm` 会让某些格先“胖”一下再回弹。 */
  useEffect(() => {
    onGridPointerLeave();
    return onGridPointerLeave;
  }, [sections, onGridPointerLeave]);

  /* ---------------- 动作 ---------------- */

  const launch = useCallback(
    (app: AppInfo) => {
      /* F8-04：启动在途去重由会话的提交闸负责。退场动画只有 opacity/scale，
         面板仍可点，第二次启动必须在发 IPC 之前挡掉。 */
      if (!session.beginSubmit()) return;
      /* FF-13：启动失败不再静默退场。`launchApp` 现在回报结果——IPC 失败
         （应用被卸载 / 权限不足 / 带参数启动失败）时保留面板并弹错误 toast，
         用户能看清「点了什么、为什么没起来」，也能立刻改选另一项。 */
      void launchApp(app).then(
        (result) => {
          if (result.ok) {
            close();
            return;
          }
          session.endSubmit(false);
          pushAppToast(tr("启动失败"), `${app.name}：${toCrashFields(result.error).message}`, "error");
        },
        /* 兜底：`launchApp` 自身不该 reject，真 reject 时也不能把闸锁死
           （否则面板留着的这段时间里所有磁贴都点不动）。 */
        (err: unknown) => {
          session.endSubmit(false);
          pushAppToast(tr("启动失败"), `${app.name}：${toCrashFields(err).message}`, "error");
        }
      );
    },
    [close, session, tr]
  );

  const clearSearch = useCallback(() => {
    setQuery("");
    setFocusIndex(-1);
    inputRef.current?.focus();
  }, []);

  const onSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    /* 组合期（拼音选字）的按键属于输入法会话：不移动高亮、不提交。 */
    if (isComposingEvent(e)) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setFocusIndex((i) => moveGridFocus(i, e.key === "ArrowDown" ? "ArrowDown" : "ArrowUp", cols, flat.length));
      return;
    }
    /* Home / End 跳首尾：结果上百条时比一路按 ↓ 快得多。 */
    if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      if (flat.length === 0) return;
      setFocusIndex(e.key === "Home" ? 0 : flat.length - 1);
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      /* FF-02：结果集由 `useDeferredValue` 派生，可能落后一拍，而输入框与键盘
         事件走同步 `query`。快速「打字 + 回车」若读旧 `flat`，`focusIndex` 又刚
         被置 -1，就会 `flat[0]` 启动「常用」第一名——与查询毫无关系。这里交给
         `enterTarget` 用同步 query 现算（两边一致时才复用已渲染的 `flat`）。 */
      const target = enterTarget({
        apps,
        query,
        deferredQuery,
        renderedFlat: flat,
        focusIndex,
        stats,
        pinned,
        tab
      });
      if (target) launch(target);
    }
  };

  /* 稳定引用（与下方 memo 化的 LauncherTile 配套）：依赖只在列数 / 结果总数
     变化时更新——悬停改变 focusIndex 时不能换引用，否则 300 张磁贴全部重渲。 */
  const onTileKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
      if (isComposingEvent(e)) return;
      if (!GRID_KEYS.has(e.key)) return;
      e.preventDefault();
      setFocusIndex(moveGridFocus(index, e.key as GridKey, cols, total));
      /* 选中态由 index 驱动，真实焦点交还搜索框——方向键连续移动时
         输入框仍可打字（开始菜单同款；不把焦点锁在磁贴上）。 */
      inputRef.current?.focus({ preventScroll: true });
    },
    [cols, total]
  );

  const onAlphaChange = (value: number) => {
    const next = clampLauncherAlpha(value);
    setAlpha(next);
    if (alphaTimer.current) window.clearTimeout(alphaTimer.current);
    alphaTimer.current = window.setTimeout(() => {
      alphaTimer.current = 0;
      saveLauncherSettings({ alpha: next });
    }, 200);
  };

  const onRefresh = () => {
    retry(
      Array.from(scrollRef.current?.querySelectorAll<HTMLElement>("[data-launcher-path]") ?? [])
        .map((el) => el.dataset.launcherPath ?? "")
        .filter(Boolean)
    );
    session.start(true);
  };

  const sectionTitle = (section: LauncherSection) => {
    if (section.kind === "frequent") return tr("常用");
    if (section.kind === "search") return tr("搜索结果");
    return section.label;
  };

  const style = { "--launcher-alpha": launcherAlphaVar(alpha), "--launcher-cols": cols } as CSSProperties;
  /* FF-11：搜索框是 combobox，焦点恒留在输入框，选中项经 aria-activedescendant
     播报（与 CommandPalette 同一 WAI-ARIA 1.2 模型）。分区网格各是一个
     listbox，aria-controls 按空格分隔列出全部可见网格。 */
  const listboxIds = sections.map((s) => `launcher-listbox-${s.key}`);
  const activeOptionId = focusIndex >= 0 && focusIndex < total ? `launcher-opt-${focusIndex}` : undefined;

  return (
    <div
      className={`launcher${closing ? " is-closing" : ""}`}
      style={style}
      onPointerDown={(e) => {
        /* 只有落在遮罩/根节点本身才关闭；面板内部的点击由面板自己 stopPropagation。 */
        if (e.target === e.currentTarget || (e.target as HTMLElement).classList.contains("launcher-backdrop")) {
          close();
        }
      }}
    >
      <div className="launcher-backdrop" aria-hidden="true" />
      <section
        className="launcher-panel"
        role="dialog"
        aria-modal="true"
        aria-label={tr("应用启动台")}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <header className="launcher-head">
          <span className="launcher-brand" aria-hidden="true">
            <WinMark size={20} />
          </span>
          <div className="launcher-search">
            <Search size={16} className="launcher-search-ico" aria-hidden="true" />
            <input
              ref={inputRef}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setFocusIndex(-1);
              }}
              onKeyDown={onSearchKeyDown}
              placeholder={tr("搜索应用、拼音首字母或别名…")}
              aria-label={tr("搜索应用")}
              role="combobox"
              aria-expanded={total > 0}
              aria-controls={listboxIds.length ? listboxIds.join(" ") : undefined}
              aria-activedescendant={activeOptionId}
              aria-autocomplete="list"
              autoFocus
              spellCheck={false}
              autoComplete="off"
              data-interactive
            />
            {query && (
              <button
                className="launcher-search-clear"
                onClick={clearSearch}
                aria-label={tr("清除搜索")}
                title={tr("清除搜索")}
                data-interactive
              >
                <X size={13} />
              </button>
            )}
            <kbd className="launcher-kbd">Esc</kbd>
          </div>
          <div className="launcher-actions">
            <button
              className="launcher-icon-btn"
              onClick={onRefresh}
              title={tr("重新扫描已安装应用")}
              aria-label={tr("重新扫描已安装应用")}
              data-interactive
            >
              <RefreshCw size={16} className={scanning ? "is-spinning" : undefined} />
            </button>
            <button
              className="launcher-icon-btn"
              onClick={close}
              title={tr("关闭")}
              aria-label={tr("关闭")}
              data-interactive
            >
              <X size={17} />
            </button>
          </div>
        </header>

        <div className="launcher-tabs" role="tablist" aria-label={tr("应用分类")}>
          <button
            className={`launcher-tab${tab === "all" ? " is-active" : ""}`}
            role="tab"
            aria-selected={tab === "all"}
            onClick={() => setTab("all")}
            data-interactive
          >
            {tr("全部应用")}
            <span className="launcher-tab-count">{apps.length}</span>
          </button>
          <button
            className={`launcher-tab${tab === "frequent" ? " is-active" : ""}`}
            role="tab"
            aria-selected={tab === "frequent"}
            onClick={() => setTab("frequent")}
            disabled={frequentCount === 0}
            data-interactive
          >
            {tr("常用")}
            <span className="launcher-tab-count">{frequentCount}</span>
          </button>
          <span className="launcher-meta">
            {/* 已有清单（磁盘缓存回填）时不说「正在扫描」：用户关心的是
                “有没有内容”，扫描在后台静默跑即可。 */}
            {scanning && apps.length === 0 ? tr("正在扫描已安装应用…") : tr("共 {n} 个应用", { n: apps.length })}
          </span>
        </div>

        <div className="launcher-scroll" ref={scrollRef}>
          {sections.length === 0 && (
            <div className="launcher-status" role="status">
              {scanning ? (
                <span>{tr("正在扫描已安装应用…")}</span>
              ) : (
                <>
                  <span>
                    {query.trim() ? tr("没有找到与「{q}」匹配的应用", { q: query.trim() }) : tr("没有找到已安装应用")}
                  </span>
                  <div className="launcher-status-actions">
                    {query.trim() && (
                      <button className="launcher-status-btn" onClick={clearSearch} data-interactive>
                        {tr("清除搜索")}
                      </button>
                    )}
                    {/* 扫描失败 / 新装了应用：就地把重试入口放在空态里。 */}
                    <button className="launcher-status-btn" onClick={onRefresh} data-interactive>
                      {tr("重新扫描已安装应用")}
                    </button>
                  </div>
                </>
              )}
            </div>
          )}
          {sections.map((section, sectionIdx) => (
            <section className="launcher-group" key={section.key} aria-label={sectionTitle(section)}>
              <h2 className="launcher-group-title">
                {sectionTitle(section)}
                <span>{section.apps.length}</span>
              </h2>
              <div
                className="launcher-grid"
                role="listbox"
                id={`launcher-listbox-${section.key}`}
                aria-label={sectionTitle(section)}
                onPointerMove={onGridPointerMove}
                onPointerLeave={onGridPointerLeave}
              >
                {section.apps.map((app, inSection) => {
                  const index = (sectionBase[sectionIdx] ?? 0) + inSection;
                  return (
                    <LauncherTile
                      key={app.path}
                      app={app}
                      index={index}
                      selected={index === focusIndex}
                      icon={icons[app.path]}
                      onLaunch={launch}
                      onHover={setFocusIndex}
                      onKeyDown={onTileKeyDown}
                    />
                  );
                })}
              </div>
            </section>
          ))}
        </div>

        <footer className="launcher-foot">
          <span className="launcher-hint">{tr("↑↓←→ 选择 · Enter 打开 · Esc 关闭")}</span>
          <label className="launcher-alpha">
            <span>{tr("透明度")}</span>
            <input
              type="range"
              min={45}
              max={100}
              step={1}
              value={alpha}
              onChange={(e) => onAlphaChange(Number(e.target.value))}
              aria-label={tr("面板透明度")}
              data-interactive
            />
            <span className="launcher-alpha-value">{alpha}%</span>
          </label>
        </footer>
      </section>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  磁贴                                                               */
/* ------------------------------------------------------------------ */

/**
 * 单张应用磁贴（memo 化）。
 *
 * 面板里可能有几百张磁贴，而 `focusIndex` 会随指针划过**逐格**变化：不 memo
 * 的话每次悬停都要重建并 diff 整块网格（快速划过十几格就是几十毫秒的掉帧）。
 * 拆出来后只有 `selected` 真变化的两个磁贴重渲，其余按引用跳过。
 *
 * 浅比较成立的前提（改动时务必守住）：
 *  - `app` 引用稳定（来自 `sections` 的 useMemo，悬停不重建）；
 *  - `onLaunch` / `onHover` / `onKeyDown` 都由父级固定引用。
 */
const LauncherTile = memo(function LauncherTile({
  app,
  index,
  selected,
  icon,
  onLaunch,
  onHover,
  onKeyDown
}: {
  app: AppInfo;
  /** 在扁平结果里的下标（-1 = 尚未入表，键盘导航不接管）。 */
  index: number;
  selected: boolean;
  /** undefined = 未请求 / null = 已失败（回退字母磁贴）。 */
  icon: string | null | undefined;
  onLaunch: (app: AppInfo) => void;
  onHover: (index: number) => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLButtonElement>, index: number) => void;
}) {
  const [c1, c2] = appAvatarColors(app.name);
  return (
    <button
      type="button"
      className={`launcher-tile${selected ? " is-selected" : ""}`}
      data-launcher-path={app.path}
      data-launcher-index={index}
      title={app.name}
      /* FF-11：磁贴是 listbox 里的 option——方向键只改视觉高亮时，读屏要能从
         combobox 的 aria-activedescendant 找到这一项并读出 aria-selected。 */
      role="option"
      id={index >= 0 ? `launcher-opt-${index}` : undefined}
      aria-selected={selected}
      onClick={() => onLaunch(app)}
      onKeyDown={(e) => onKeyDown(e, index)}
      /* 选中态跟随指针：用 `pointerenter` 而不是 `pointermove`——后者在磁贴上
         滑过时每个原生事件都调一次 setState。 */
      onPointerEnter={() => onHover(index)}
      data-interactive
    >
      <span className="launcher-tile-icon" aria-hidden="true">
        {icon ? (
          <img src={icon} alt="" draggable={false} loading="lazy" />
        ) : (
          <span
            className={`launcher-tile-fallback${icon === null ? " is-fallback" : " is-loading"}`}
            style={icon === null ? { background: `linear-gradient(135deg, ${c1}, ${c2})` } : undefined}
          >
            {icon === null ? appInitial(app.name) : ""}
          </span>
        )}
      </span>
      <span className="launcher-tile-name">{app.name}</span>
    </button>
  );
});
