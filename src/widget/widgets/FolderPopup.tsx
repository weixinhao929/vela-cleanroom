/**/
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, ArrowUpDown, ArrowUp, Eye, File, FolderOpen, RefreshCw, Search, X } from "lucide-react";
import { listDirectory, type FileEntry } from "../../lib/file-api";
import { openPath } from "../../lib/shell";
import { isTauri } from "../../lib/tauri";
import { useT } from "../../i18n-lite";
import { useAppIcons } from "../../lib/app-icon";
import { pushAppToast } from "../../components/ToastHost";
import { useFocusTrap } from "../../components/ui/use-focus-trap";
import { usePopupClose, usePopupDismiss } from "./popup-close";
import type { PopoverAnchor } from "../WidgetConfigPopover";

/** 最多渲染的条目数 / 提取真实图标的条目数：映射整盘这类极端目录时保底。 */
const DISPLAY_LIMIT = 200;
const ICON_LIMIT = 120;
/** 图标提取的分批并发：一次压太多 SHGetFileInfoW 调用会卡 IPC 通道。 */

const MARGIN = 10;
const GAP = 8;

type FolderPopupProps = {
  /** 初始目录（真实路径，非 shell: 位置）。 */
  path: string;
  /** 锚定条目矩形（布局单位：调用方把 gBCR 视觉值除回 uiZoom 后传入——
   *  placeFolderPopup 内与 offsetWidth/innerWidth 等布局值混算）。 */
  anchor: PopoverAnchor;
  onClose: () => void;
};

type Placement = { left: number; top: number; side: "left" | "right" };

/**
 * 计算浮层位置：向右展开优先，右缘放不下翻到锚点左侧；纵向顶对齐锚点、
 * 底部越界贴底钳制；两轴最终都钳进视口留白内。纯函数便于单测。
 */
export function placeFolderPopup(
  anchor: PopoverAnchor,
  size: { w: number; h: number },
  viewport: { w: number; h: number }
): Placement {
  let left = anchor.x + anchor.w + GAP;
  let side: "left" | "right" = "right";
  if (left + size.w > viewport.w - MARGIN) {
    left = anchor.x - size.w - GAP;
    side = "left";
  }
  left = Math.min(Math.max(left, MARGIN), Math.max(MARGIN, viewport.w - size.w - MARGIN));
  let top = anchor.y;
  if (top + size.h > viewport.h - MARGIN) top = Math.max(MARGIN, viewport.h - size.h - MARGIN);
  return { left, top, side };
}

type Crumb = { name: string; path: string; current: boolean };

/**/
export function breadcrumbSegments(dir: string, keep = 2): { items: Crumb[]; truncated: boolean } {
  const segs = dir.split(/[\\/]+/).filter(Boolean);
  const total = segs.length;
  const start = Math.max(0, total - keep);
  const items: Crumb[] = [];
  let acc = "";
  segs.forEach((name, i) => {
    acc = i === 0 ? name : `${acc}/${name}`;
    if (i >= start) items.push({ name, path: acc, current: i === total - 1 });
  });
  return { items, truncated: start > 0 };
}

/** 排序：目录在前，组内按系统区域感知的名称序（与文件组件一致）。 */
function sortEntries(list: FileEntry[]): FileEntry[] {
  return [...list].sort((a, b) => {
    if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;
    return a.name.localeCompare(b.name, "zh");
  });
}

export function FolderPopup({ path, anchor, onClose }: FolderPopupProps) {
  const tr = useT();
  /* ---- 导航：当前目录 + 历史栈（下钻 / 返回 / 上一级） ---- */
  const [dir, setDir] = useState(path);
  const [stack, setStack] = useState<string[]>([]);
  const [reloadKey, setReloadKey] = useState(0);
  /* 显示开关（会话态）：隐藏文件（list_directory 参数）/ 按修改时间排序。 */
  const [showHidden, setShowHidden] = useState(false);
  const [sortByTime, setSortByTime] = useState(false);
  const dirRef = useRef(dir);
  dirRef.current = dir;
  const navigate = useCallback((next: string) => {
    setStack((s) => [...s, dirRef.current]);
    setDir(next);
  }, []);
  const goBack = () => {
    setStack((s) => {
      if (s.length === 0) return s;
      setDir(s[s.length - 1]);
      return s.slice(0, -1);
    });
  };
  /* F3-08：盘根上一级。`"C:/Users"` 去尾段得 `"C:"`——那是「C 盘当前工作
     目录」而不是 `C:\`，列出来的是进程 CWD。裸驱动器名一律补成 `C:/`。 */
  const parentRaw = dir.replace(/[\\/][^\\/]+$/, "");
  const parent = /^[a-zA-Z]:$/.test(parentRaw) ? `${parentRaw}/` : parentRaw;
  const atRoot = parentRaw === dir;
  /* W-080 面包屑保留段数与卡片态一致（默认 keep=2）：弹层与卡片同一
     「最多两条」的观感。 */
  const crumbs = useMemo(() => breadcrumbSegments(dir, 2), [dir]);

  /* ---- 关闭：folder-pop-out（--dur-fx-fast）缩放淡出后回调 onClose，+20ms
          余量随速度档（状态机见 popup-close.ts）。 ---- */
  const { closing, requestClose } = usePopupClose(onClose, 20);

  /* ---- 目录加载：世代号守卫（慢请求不得覆盖新目录）。raw 原始序返回，
          排序收进 memo（排序开关切换不重拉）。 ---- */
  const [entries, setEntries] = useState<FileEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const loadSeq = useRef(0);
  useEffect(() => {
    const seq = ++loadSeq.current;
    let disposed = false;
    /* F3-07：换目录（下钻/返回/上一级/显示隐藏文件/重试）先清空上一目录的
       条目——此前只把 loading 置真，旧列表照旧渲染且可点，加载期误点会打开
       上一目录的条目。 */
    setEntries(null);
    void (async () => {
      setLoading(true);
      setError(null);
      try {
        /* F-25：list_directory 返回结构升级为 { entries, truncated }——本弹层
           自带 200 条展示上限，截断标志不使用。 */
        const { entries: list } = await listDirectory(dir, showHidden);
        if (seq === loadSeq.current && !disposed) setEntries(list);
      } catch (e) {
        if (seq === loadSeq.current && !disposed) {
          setError(String(e));
          setEntries([]);
        }
      } finally {
        if (seq === loadSeq.current && !disposed) setLoading(false);
      }
    })();
    return () => {
      disposed = true;
    };
  }, [dir, reloadKey, showHidden]);

  /** 排序：目录前置；组内按名称（区域感知）或修改时间倒序。 */
  const sorted = useMemo(() => {
    const list = entries ?? [];
    if (!sortByTime) return sortEntries(list);
    const mtime = (s: string | null) => {
      const t = s ? new Date(s).getTime() : 0;
      return Number.isFinite(t) ? t : 0;
    };
    return [...list].sort((a, b) => {
      if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;
      return mtime(b.modified) - mtime(a.modified);
    });
  }, [entries, sortByTime]);

  /**/
  const [query, setQuery] = useState("");
  useEffect(() => {
    setQuery("");
  }, [dir]);
  const visible = useMemo(() => {
    const list = sorted;
    const q = query.trim().toLowerCase();
    const filtered = q ? list.filter((e) => e.name.toLowerCase().includes(q)) : list;
    return filtered.slice(0, DISPLAY_LIMIT);
  }, [sorted, query]);
  const overflow = useMemo(() => {
    const list = sorted;
    const q = query.trim().toLowerCase();
    const total = q ? list.filter((e) => e.name.toLowerCase().includes(q)).length : list.length;
    return total > visible.length;
  }, [sorted, query, visible.length]);

  /* ---- 真实图标：统一走 `lib/app-icon`（缓存/命令链/并发/失败重试由服务负责）。 ---- */
  const { icons, request: requestIcons } = useAppIcons();
  const iconSig = visible
    .slice(0, ICON_LIMIT)
    .map((e) => e.path)
    .join("|");
  useEffect(() => {
    if (!isTauri()) return;
    requestIcons(visible.slice(0, ICON_LIMIT).map((e) => e.path));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- iconSig 是可见路径签名：列表变化才重提图标
  }, [iconSig, requestIcons]);

  /* ---- 定位：渲染后测量实际尺寸再落位（绘制前完成，无闪动）。 ---- */
  const ref = useRef<HTMLDivElement>(null);
  const anchorRef = useRef(anchor);
  const [pos, setPos] = useState<Placement | null>(null);
  const place = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    setPos(
      placeFolderPopup(
        anchorRef.current,
        { w: el.offsetWidth, h: el.offsetHeight },
        { w: window.innerWidth, h: window.innerHeight }
      )
    );
  }, []);
  useLayoutEffect(() => {
    place();
  }, [place, entries, loading, error]);
  useEffect(() => {
    if (!pos) return;
    const onResize = () => place();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [pos, place]);

  /* ---- 外点 / Esc 关闭（骨架见 popup-close.ts：capture 阶段、先于画布与
          编辑模式的 Esc；右键菜单开着时放行；多层时只关最上面那层）。 ---- */
  usePopupDismiss(ref, requestClose);
  /* R2-6：`role="dialog"` 却允许 Tab 逃到背后的画布卡片——补标准焦点陷阱。
     Esc 仍由 usePopupDismiss 的分层栈处理（含 IME 守卫），这里只管 Tab。 */
  useFocusTrap(ref, true);

  const openEntry = (entry: FileEntry) => {
    if (!isTauri()) return;
    if (entry.is_dir) navigate(entry.path);
    // 与 ShortcutsWidget.openCustom 同款：打开失败（无关联程序 / 复检间隙被
    // 删等）不静默，用户不用猜「点了没反应」的原因。
    else
      void openPath(entry.path).catch(() => {
        pushAppToast(tr("打开失败"), entry.name, "error");
      });
  };

  if (!isTauri()) return null;

  const style: CSSProperties = pos
    ? { left: pos.left, top: pos.top, transformOrigin: pos.side === "right" ? "left center" : "right center" }
    : { left: -9999, top: -9999 };

  return createPortal(
    <div
      ref={ref}
      className={`folder-popup${closing ? " is-closing" : ""}`}
      role="dialog"
      aria-label={tr("文件夹预览")}
      tabIndex={-1}
      data-interactive
      style={style}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div className="folder-popup-head">
        <button
          type="button"
          className="folder-popup-act"
          disabled={stack.length === 0}
          onClick={goBack}
          aria-label={tr("返回")}
          title={tr("返回")}
          data-interactive
        >
          <ArrowLeft size={13} />
        </button>
        <button
          type="button"
          className="folder-popup-act"
          disabled={atRoot}
          onClick={() => navigate(parent)}
          aria-label={tr("上一级")}
          title={tr("上一级")}
          data-interactive
        >
          <ArrowUp size={13} />
        </button>
        {/* B4 面包屑：点击祖先段就地下钻（返回栈不变）；当前段纯文本高亮。 */}
        <nav className="folder-popup-crumbs" aria-label={tr("路径")} title={dir}>
          {crumbs.truncated && <span className="folder-popup-crumb-ellipsis">…</span>}
          {crumbs.items.map((c) =>
            c.current ? (
              <span key={c.path} className="folder-popup-crumb is-current">
                {c.name}
              </span>
            ) : (
              <button
                type="button"
                key={c.path}
                className="folder-popup-crumb"
                onClick={() => navigate(c.path)}
                data-interactive
              >
                {c.name}
              </button>
            )
          )}
        </nav>
        <button
          type="button"
          className="folder-popup-act"
          onClick={() =>
            void openPath(dir).catch(() => {
              pushAppToast(tr("打开失败"), dir, "error");
            })
          }
          aria-label={tr("在资源管理器中打开")}
          title={tr("在资源管理器中打开")}
          data-interactive
        >
          <FolderOpen size={13} />
        </button>
        <button
          type="button"
          className="folder-popup-act"
          onClick={() => setReloadKey((k) => k + 1)}
          aria-label={tr("重试")}
          title={tr("重试")}
          data-interactive
        >
          <RefreshCw size={13} />
        </button>
        {/* 显示开关（会话态）：隐藏文件 / 名称⇄修改时间排序。 */}
        <button
          type="button"
          className={`folder-popup-act${showHidden ? " is-on" : ""}`}
          onClick={() => setShowHidden((v) => !v)}
          aria-pressed={showHidden}
          aria-label={tr("显示隐藏文件")}
          title={tr("显示隐藏文件")}
          data-interactive
        >
          <Eye size={13} />
        </button>
        <button
          type="button"
          className={`folder-popup-act${sortByTime ? " is-on" : ""}`}
          onClick={() => setSortByTime((v) => !v)}
          aria-pressed={sortByTime}
          aria-label={sortByTime ? tr("排序：按名称") : tr("排序：按时间")}
          title={sortByTime ? tr("排序：按名称") : tr("排序：按时间")}
          data-interactive
        >
          <ArrowUpDown size={13} />
        </button>
        <button
          type="button"
          className="folder-popup-act"
          onClick={requestClose}
          aria-label={tr("关闭")}
          title={tr("关闭")}
          data-interactive
        >
          <X size={13} />
        </button>
      </div>
      <div className="folder-popup-filter">
        <Search size={12} />
        <input
          className="folder-popup-filter-input"
          value={query}
          placeholder={tr("筛选文件…")}
          aria-label={tr("筛选文件…")}
          onChange={(e) => setQuery(e.target.value)}
          data-interactive
        />
      </div>
      <div className="folder-popup-grid">
        {error && (
          <div className="folder-popup-state">
            <span>{tr("目录读取失败")}</span>
            <button
              type="button"
              className="folder-popup-mini"
              onClick={() => setReloadKey((k) => k + 1)}
              data-interactive
            >
              {tr("重试")}
            </button>
          </div>
        )}
        {!error && loading && <div className="folder-popup-state">{tr("加载中…")}</div>}
        {!error && !loading && visible.length === 0 && (
          <div className="folder-popup-state">{query.trim() ? tr("没有匹配的文件") : tr("空文件夹")}</div>
        )}
        {visible.map((e) => (
          <div
            key={e.path}
            className="folder-popup-item"
            role="button"
            tabIndex={0}
            data-interactive
            aria-label={e.name}
            title={e.path}
            onClick={() => openEntry(e)}
            onKeyDown={(ev) => {
              if (ev.key !== "Enter" && ev.key !== " ") return;
              ev.preventDefault();
              openEntry(e);
            }}
          >
            <span className={`folder-popup-icon${e.is_dir ? " is-dir" : ""}`}>
              {icons[e.path] ? (
                <img src={icons[e.path] ?? undefined} alt="" draggable={false} />
              ) : e.is_dir ? (
                <FolderOpen size={26} />
              ) : (
                <File size={26} />
              )}
            </span>
            <span className="folder-popup-name">{e.name}</span>
          </div>
        ))}
      </div>
      {overflow && (
        <div className="folder-popup-foot">
          {tr("仅显示前")} {DISPLAY_LIMIT} {tr("项，共")} {sorted.length} {tr("项")}
        </div>
      )}
    </div>,
    document.body
  );
}
