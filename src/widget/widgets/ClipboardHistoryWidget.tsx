/**
 * 剪贴板历史小组件（CLIP / §4.10）：Win+V 的 Vela 版，数据来自 SQLite
 * clipboard_history（db v8），由 Rust 剪贴板监听线程写入。
 *
 * 交互：
 *  - 列表新→旧，置顶条目固定最前；搜索框对摘要 / 全文做子串匹配（服务端 LIKE，
 *    200ms 防抖；查询词为类型词「图片 / image / 文件…」时整类 kind 命中）；
 *  - 点击条目 = 回写系统剪贴板（行内闪「已复制」），Rust 侧先 touch 置顶再写，
 *    随后的剪贴板变化命中去重不产生重复行；文件条目部分失效会有 toast 提示；
 *  - 右键菜单：复制 / 查看全文（文本条目）/ 置顶（取消置顶）/ 删除——复用全局
 *    ContextMenu；删除后 toast 可撤销（文本 / 文件条目，图片随删回收无法撤销）；
 *  - 键盘：↑/↓ 在条目间移动焦点，Home/End 到首尾，「/」聚焦搜索框；
 *  - 底栏「清空」两段式确认（useConfirmAction，与通知中心同范式）；
 *  - 图片条目按需拉缩略图（≤256px dataURL，模块级缓存按 id 复用，Rust 侧
 *    落盘 <uuid>.thumb.png 磁盘缓存）；
 *  - 监听 clipboard:changed 事件刷新（150ms 合并；载荷 "pin" 的置顶切换跳过
 *    ——乐观更新已就位）；总开关关闭时顶部提示。
 *
 * 数据：列表不带全文（text 恒 null，行数走 text_lines 由 SQL 现算），「查看
 * 全文」浮层经 get_clipboard_entry 按需取。隐私：全部走 trusted_window 门控
 * 命令；本组件不缓存全文到任何持久化位置。
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent
} from "react";
import {
  Check,
  ClipboardList,
  Copy,
  Eye,
  EyeOff,
  FileText,
  FolderClosed,
  Image as ImageIcon,
  Pin,
  PinOff,
  Search,
  ShieldOff,
  Trash2,
  X
} from "lucide-react";
import { EmptyState } from "../../components/ui/EmptyState";
import { openContextMenu, type ContextMenuItem } from "../../components/ContextMenu";
import { pushAppToast } from "../../components/ToastHost";
import { CLIPBOARD_HIDE_PREVIEW_KEY as HIDE_PREVIEW_KEY } from "../../lib/storage-keys";
import { SYNC_EVENTS } from "../../lib/sync/events";
import { useT } from "../../i18n-lite";
import {
  clearClipboardHistory,
  deleteClipboardEntry,
  getClipboardEntry,
  getClipboardThumbnail,
  listClipboardHistory,
  restoreClipboardEntry,
  toggleClipboardPin,
  undoDeleteClipboardEntry,
  useClipboardChanged
} from "../../lib/clipboard-history";
import { isTauri } from "../../lib/tauri";
import { useNow } from "../../lib/use-now";
import { useSafeTimeout } from "../../lib/use-safe-timeout";
import { useTauriEvent } from "../../lib/use-tauri-event";
import { useConfirmAction, useDelayedRemoval } from "../../lib/use-confirm-remove";
import { useIncrementalList } from "../../lib/use-incremental-list";
import { useSettingsStore } from "../../store/settings-store";
import type { ClipboardEntry } from "../../types/bindings/ClipboardEntry";
import { friendlyTime } from "../notifications/notification-model";
import { entryTitle, filesListOf, sortEntries } from "./clipboard-shared";
import "../../styles/feature-clipboard.css";

/** 与表上限对齐（DB 保留 500 条非置顶 + 置顶）；此前 200 条让 201–500 永不可见。 */
const LIST_LIMIT = 500;
/** 搜索输入防抖。 */
const SEARCH_DEBOUNCE_MS = 200;
/** 行内「已复制」反馈停留。 */
const COPIED_MS = 1200;
/** 新到达入场动画时长（与 feature-clipboard.css 的 clip-row-in 对齐）。 */
const ENTERING_MS = 360;

/** 读取「遮盖预览」偏好（存储不可用时按不遮盖降级）。 */
function readHidePreview(): boolean {
  try {
    return localStorage.getItem(HIDE_PREVIEW_KEY) === "1";
  } catch {
    return false;
  }
}

/** 写入「遮盖预览」偏好（存储不可用时仅本次会话生效）。 */
function writeHidePreview(next: boolean): void {
  try {
    localStorage.setItem(HIDE_PREVIEW_KEY, next ? "1" : "0");
  } catch {
    // best-effort：存储不可用时仅本次会话生效
  }
}

/**
 * 广播遮盖开关变更（P3：多实例不同步）。
 *
 * 同窗 CustomEvent 覆盖「同窗口里的第二块剪贴板卡 / 沉浸页副本」——本窗口
 * 自己的 localStorage 写入不会触发 storage 事件，没有这一路同窗实例就是
 * 各说各话；Tauri emit 覆盖多屏各窗口；storage 事件（见组件的监听）是第三道
 * 兜底，事件丢失/被拒时其它窗口仍能自愈。两条主动通道均 fire-and-forget，
 * 失败不影响本地状态。
 */
function emitHidePreviewSync(next: boolean): void {
  try {
    window.dispatchEvent(new CustomEvent<boolean>(SYNC_EVENTS.clipboardHidePreview, { detail: next }));
  } catch {
    // CustomEvent 不可用（极端环境）：下面还有 Tauri / storage 通道。
  }
  if (!isTauri()) return;
  void import("@tauri-apps/api/event")
    .then(({ emit }) => emit(SYNC_EVENTS.clipboardHidePreview, { hidden: next }))
    .catch(() => {
      // 静默：偏好已落 localStorage，远端下次挂载以 LS 为准。
    });
}

function ImageThumb({ entry, alt }: { entry: ClipboardEntry; alt: string }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    if (src) return;
    let alive = true;
    void getClipboardThumbnail(entry.id).then((u) => {
      if (alive && u) setSrc(u);
    });
    return () => {
      alive = false;
    };
  }, [entry.id, src]);
  // 用真实宽高比撑占位，缩略图到达前不跳动。
  const w = entry.image_w ?? 4;
  const h = entry.image_h ?? 3;
  return (
    <span className="clip-thumb" style={{ aspectRatio: `${Math.max(1, w)} / ${Math.max(1, h)}` }}>
      {src ? <img src={src} alt={alt} draggable={false} /> : <ImageIcon size={14} />}
    </span>
  );
}

type RowProps = {
  entry: ClipboardEntry;
  now: number;
  copied: boolean;
  /** 新到达条目（refresh diff 出的 id）：播 is-entering 入场。 */
  entering: boolean;
  /** 退场中（useDelayedRemoval）：播 is-closing 收拢淡出。 */
  removing: boolean;
  /** F4-16：遮盖明文预览（条目原文首行不再常驻桌面）。 */
  hidePreview: boolean;
  tr: (zh: string) => string;
  onRestore: (id: string) => void;
  onMenu: (e: MouseEvent, entry: ClipboardEntry) => void;
};

function ClipRow({ entry, now, copied, entering, removing, hidePreview, tr, onRestore, onMenu }: RowProps) {
  const isImage = entry.kind === "image";
  const isFiles = entry.kind === "files";
  const fileCount = isFiles ? filesListOf(entry).length : 0;
  // 行数来自服务端现算（text 不随列表下发）。
  const lines = isImage || isFiles ? 0 : entry.text_lines;
  /* F4-16：遮盖模式下悬停 / 聚焦才临时显形（「交互才可见」而非全局常驻）。 */
  const [peek, setPeek] = useState(false);
  const masked = hidePreview && !peek && !isImage && !isFiles;
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onRestore(entry.id);
    }
  };
  const title = masked ? tr("预览已隐藏，悬停查看") : entryTitle(entry, tr);
  return (
    <div
      className={`clip-row${entry.pinned ? " is-pinned" : ""}${copied ? " is-copied" : ""}${entering ? " is-entering" : ""}${removing ? " is-closing" : ""}`}
      role="button"
      tabIndex={0}
      data-interactive
      data-clip-row=""
      title={isFiles ? filesListOf(entry).join("\n") : masked ? title : tr("点击复制到剪贴板")}
      aria-label={title}
      onClick={() => onRestore(entry.id)}
      onKeyDown={onKey}
      /* 仅在遮盖模式才跟踪悬停/聚焦（默认关时不产生多余 state 更新）。 */
      onFocus={() => hidePreview && setPeek(true)}
      onBlur={() => setPeek(false)}
      onMouseEnter={() => hidePreview && setPeek(true)}
      onMouseLeave={() => setPeek(false)}
      onContextMenu={(e) => onMenu(e, entry)}
    >
      <span className="clip-row-ico" aria-hidden="true">
        {isImage ? <ImageIcon size={13} /> : isFiles ? <FolderClosed size={13} /> : <ClipboardList size={13} />}
      </span>
      <div className="clip-row-main">
        {isImage ? (
          <ImageThumb entry={entry} alt={title} />
        ) : (
          <div className="clip-row-text">{masked ? tr("预览已隐藏，悬停查看") : entry.preview || tr("（空白）")}</div>
        )}
        <div className="clip-row-meta">
          {entry.pinned && (
            <span className="clip-row-pin" aria-label={tr("已置顶")}>
              <Pin size={10} />
            </span>
          )}
          <span>{friendlyTime(entry.created_at, now, tr)}</span>
          {isImage && (
            <span>
              {entry.image_w}×{entry.image_h}
            </span>
          )}
          {isFiles && fileCount > 0 && <span>{tr("{n} 个文件").replace("{n}", String(fileCount))}</span>}
          {!isImage && !isFiles && lines > 1 && <span>{tr("{n} 行").replace("{n}", String(lines))}</span>}
          {entry.source_app && <span className="clip-row-src">{entry.source_app}</span>}
        </div>
      </div>
      <span className="clip-row-copied" aria-hidden="true">
        <Check size={13} />
        {tr("已复制")}
      </span>
    </div>
  );
}

export function ClipboardHistoryWidget() {
  const tr = useT();
  const safeTimeout = useSafeTimeout();
  const captureEnabled = useSettingsStore((s) => s.general.clipboard.enabled);
  const now = useNow(30_000).getTime();
  const [entries, setEntries] = useState<ClipboardEntry[]>([]);
  const [hydrated, setHydrated] = useState(false);
  const [query, setQuery] = useState("");
  /* 增量窗口（initial 30）：LIST_LIMIT=500 条 + 图片缩略图 <img> 不再一次
     全量挂载，且 useNow(30s) 周期性整列表重渲——窗口化后常驻 DOM 与重渲
     行数都随首屏规模而非历史上限走（与便签/书签/文件浏览器同范式）。
     resetKey = 搜索词：只有换过滤条件才回首屏窗口；新复制（长度 +1）只钳制
     不重置——此前每次复制都会把深滚动位置打回首屏 30 条。 */
  const clipList = useIncrementalList(entries, { initial: 30, step: 30, resetKey: query.trim() });
  const [copiedId, setCopiedId] = useState<string | null>(null);
  /* 搜索期间的「有历史」认知与总数：entries 在搜索时是过滤结果（可能为空），
     「清空」按钮的可用性 / 计数徽标的分母不能用过滤列表判定。 */
  const [hasAny, setHasAny] = useState(false);
  const [totalCount, setTotalCount] = useState(0);
  /* 新到达入场：load() 与上次的 id 集合做 diff，fresh id 播 is-entering
     （首次水合不播，整表开机静默入场；清除搜索后的回填属过滤切换，
     与邮件列表同语言也播入场）。 */
  const [enteringIds, setEnteringIds] = useState<ReadonlySet<string>>(() => new Set());
  const knownIdsRef = useRef<Set<string> | null>(null);
  const { confirmingId: confirmClear, request: requestClear } = useConfirmAction();
  const queryRef = useRef("");
  const searchTimer = useRef<number>(0);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  /* 查看全文浮层：text 未到 = 加载中。 */
  const [detail, setDetail] = useState<{ id: string; text: string | null } | null>(null);
  /* F4-16：明文预览遮盖开关（隐私硬化选项）——桌面常驻卡片上，条目原文首行
     默认一直摊在桌面上；开会共享屏幕 / 录屏时没有可关闭的入口。开着时条目
     只显示「预览已隐藏」，悬停或键盘聚焦才临时显形。偏好落 localStorage。 */
  const [hidePreview, setHidePreview] = useState(readHidePreview);
  /* 镜像 ref：toggle 需要读「最新值」但写 LS / 广播不能放进 setState updater
     （updater 须纯函数，StrictMode 双调用会重复落盘 + 双发广播）。 */
  const hidePreviewRef = useRef(hidePreview);
  useLayoutEffect(() => {
    hidePreviewRef.current = hidePreview;
  }, [hidePreview]);
  /** 应用遮盖态：本地开关 / 同窗广播 / 跨窗事件 / storage 兜底四路共用。 */
  const applyHidePreview = useCallback((next: boolean) => {
    hidePreviewRef.current = next;
    setHidePreview(next);
  }, []);
  const toggleHidePreview = () => {
    const next = !hidePreviewRef.current;
    applyHidePreview(next);
    writeHidePreview(next);
    /* P3（多实例不同步）：此前只写本卡 state + LS——同窗的第二块剪贴板卡
       （或沉浸页副本）与其它屏窗口里的同类卡片仍显示原文，录屏隐私开关等于
       半生效。切换时除了落盘还要广播（见 emitHidePreviewSync 的三通道口径）。 */
    emitHidePreviewSync(next);
  };
  /* 接收端：同窗 CustomEvent + 跨窗 Tauri 事件 + storage 兜底，卸载即摘除。
     本窗口自己的写不会触发 storage（规范如此），所以两路不重叠；同窗
     CustomEvent 会回到发送方自己，读同一偏好值幂等，不会形成回声环。 */
  useEffect(() => {
    const onLocal = (e: Event) => {
      const detail = (e as CustomEvent<boolean>).detail;
      applyHidePreview(typeof detail === "boolean" ? detail : readHidePreview());
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key !== null && e.key !== HIDE_PREVIEW_KEY) return;
      applyHidePreview(readHidePreview());
    };
    window.addEventListener(SYNC_EVENTS.clipboardHidePreview, onLocal);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(SYNC_EVENTS.clipboardHidePreview, onLocal);
      window.removeEventListener("storage", onStorage);
    };
  }, [applyHidePreview]);
  useTauriEvent<{ hidden?: boolean }>(SYNC_EVENTS.clipboardHidePreview, (payload) => {
    applyHidePreview(typeof payload?.hidden === "boolean" ? payload.hidden : readHidePreview());
  });
  const desktop = isTauri();

  const load = useCallback(async () => {
    if (!desktop) {
      setHydrated(true);
      return;
    }
    const q = queryRef.current.trim();
    try {
      const list = await listClipboardHistory({ query: q || null, limit: LIST_LIMIT });
      // 响应到达时搜索词已变：丢弃过期结果。
      if (queryRef.current.trim() !== q) return;
      const prev = knownIdsRef.current;
      if (prev) {
        const fresh = list.filter((e) => !prev.has(e.id)).map((e) => e.id);
        if (fresh.length > 0) {
          setEnteringIds((s) => {
            const next = new Set(s);
            for (const id of fresh) next.add(id);
            return next;
          });
          for (const id of fresh) {
            safeTimeout(() => {
              setEnteringIds((s) => {
                if (!s.has(id)) return s;
                const next = new Set(s);
                next.delete(id);
                return next;
              });
            }, ENTERING_MS);
          }
        }
      }
      knownIdsRef.current = new Set(list.map((e) => e.id));
      setEntries(list);
      if (!q) {
        setHasAny(list.length > 0);
        setTotalCount(list.length);
      }
    } catch {
      // 门控拒绝 / DB 忙：保留现有列表。
    } finally {
      setHydrated(true);
    }
  }, [desktop, safeTimeout]);

  useEffect(() => {
    void load();
    return () => {
      window.clearTimeout(searchTimer.current);
    };
  }, [load]);

  useClipboardChanged(true, () => void load());

  const onQuery = (v: string) => {
    setQuery(v);
    queryRef.current = v;
    window.clearTimeout(searchTimer.current);
    searchTimer.current = window.setTimeout(() => void load(), SEARCH_DEBOUNCE_MS);
  };

  const restore = useCallback(
    (id: string) => {
      if (!desktop) return;
      void restoreClipboardEntry(id)
        .then((r) => {
          setCopiedId(id);
          safeTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), COPIED_MS);
          // 文件条目部分失效：写回了存活子集但要让用户知道少了文件。
          // skipped_missing 是 i64 → ts-rs 生成 bigint，进插值前转 number。
          if (r && r.skipped_missing > 0n) {
            pushAppToast(tr("部分文件已不存在，已复制其余 {n} 个", { n: Number(r.skipped_missing) }), "", "info");
          }
        })
        // P1 连带：回写失败不再静默——否则用户点了「复制」却没复制成功也无任何提示。
        .catch((e: unknown) => {
          pushAppToast(
            tr("复制失败"),
            String(e ?? "").replace(/^回写剪贴板失败:\s*/, "") || tr("剪贴板被占用"),
            "error"
          );
        });
    },
    [desktop, safeTimeout, tr]
  );

  const openDetail = (entry: ClipboardEntry) => {
    if (!desktop) return;
    setDetail({ id: entry.id, text: null });
    void getClipboardEntry(entry.id)
      .then((full) => {
        setDetail((cur) => (cur && cur.id === entry.id ? { id: entry.id, text: full?.text ?? "" } : cur));
      })
      .catch(() => setDetail((cur) => (cur?.id === entry.id ? null : cur)));
  };

  const togglePin = (entry: ClipboardEntry) => {
    const next = !entry.pinned;
    // 乐观更新 + 重排（置顶在前）；Rust 侧 emit 的 "pin" 载荷事件不再回刷。
    setEntries((list) => sortEntries(list.map((e) => (e.id === entry.id ? { ...e, pinned: next } : e))));
    void toggleClipboardPin(entry.id, next).catch(() => void load());
  };

  // 删除退场：先播 is-closing 收拢淡出（w-item-out 语言，对齐便签/书签），
  // 240ms 播完再真正落删；期间 clipboard:changed 触发的刷新会用同一 key
  // 复用 DOM 节点，动画 forwards 保持透明态，不会闪回。
  // 删除成功后 toast 可撤销（文本 / 文件条目按内容重建；图片 PNG 已随删
  // 回收，只提示不可撤销）。
  const { removingIds, begin: beginRemoval } = useDelayedRemoval((id: string) => {
    setEntries((list) => list.filter((e) => e.id !== id));
    knownIdsRef.current?.delete(id);
    setTotalCount((n) => Math.max(0, n - 1));
    void deleteClipboardEntry(id)
      .then((deleted) => {
        if (!deleted) return;
        if (deleted.kind === "image") {
          pushAppToast(tr("已删除剪贴板条目"), tr("图片条目删除后无法撤销"), "info");
          return;
        }
        const kind = deleted.kind === "files" ? "files" : "text";
        const text = deleted.text ?? null;
        const files = deleted.kind === "files" ? filesListOf(deleted) : [];
        pushAppToast(tr("已删除剪贴板条目"), "", "info", {
          action: {
            label: tr("撤销"),
            run: () => {
              void undoDeleteClipboardEntry({
                kind,
                text: text ?? "",
                files: files.length > 0 ? files : null
              }).catch(() => {});
            }
          }
        });
      })
      .catch(() => void load());
  }, 240);

  const remove = (entry: ClipboardEntry) => beginRemoval(entry.id);

  const clearAll = () => {
    if (!requestClear("clear")) return;
    setEntries([]);
    setHasAny(false);
    setTotalCount(0);
    void clearClipboardHistory().catch(() => void load());
  };

  const onMenu = (e: MouseEvent, entry: ClipboardEntry) => {
    const items: ContextMenuItem[] = [
      { label: tr("复制"), icon: <Copy size={14} />, onSelect: () => restore(entry.id) },
      ...(entry.kind === "text"
        ? [{ label: tr("查看全文"), icon: <FileText size={14} />, onSelect: () => openDetail(entry) }]
        : []),
      {
        label: entry.pinned ? tr("取消置顶") : tr("置顶"),
        icon: entry.pinned ? <PinOff size={14} /> : <Pin size={14} />,
        onSelect: () => togglePin(entry)
      },
      { type: "separator" },
      { label: tr("删除"), icon: <Trash2 size={14} />, danger: true, onSelect: () => remove(entry) }
    ];
    openContextMenu(e, items);
  };

  const pinnedCount = useMemo(() => entries.filter((e) => e.pinned).length, [entries]);
  const searching = query.trim().length > 0;

  /* 键盘导航（P3）：↑/↓ 在条目间移动焦点，Home/End 到首尾——条目是独立
     tabIndex=0 的 role=button，此前只能靠 Tab 逐个跳。 */
  const onListKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Home" && e.key !== "End") return;
    const rows = Array.from(e.currentTarget.querySelectorAll<HTMLElement>("[data-clip-row]"));
    if (rows.length === 0) return;
    e.preventDefault();
    // activeElement 可能是 null（列表无焦点）或非 HTMLElement（如 document
    // 本体）——indexOf 需要 HTMLElement，做收窄而非强转。
    const active = document.activeElement;
    const idx = active instanceof HTMLElement ? rows.indexOf(active) : -1;
    const next =
      e.key === "ArrowDown"
        ? idx < 0
          ? 0
          : Math.min(rows.length - 1, idx + 1)
        : e.key === "ArrowUp"
          ? idx < 0
            ? rows.length - 1
            : Math.max(0, idx - 1)
          : e.key === "Home"
            ? 0
            : rows.length - 1;
    rows[next]?.focus();
  };

  /* 「/」聚焦搜索框（输入控件内不劫持）。 */
  const onRootKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "/" || e.ctrlKey || e.altKey || e.metaKey) return;
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
    e.preventDefault();
    searchInputRef.current?.focus();
  };

  return (
    <div className="clipw" onKeyDown={onRootKeyDown}>
      <div className="clipw-head" data-interactive>
        <ClipboardList size={14} className="clipw-ico" />
        <span className="clipw-title">{tr("剪贴板历史")}</span>
        {entries.length > 0 && (
          <span
            className="clipw-count"
            title={pinnedCount > 0 ? tr("{n} 条置顶").replace("{n}", String(pinnedCount)) : undefined}
          >
            {searching ? `${entries.length}/${totalCount}` : entries.length}
          </span>
        )}
        {/* F4-16：明文预览开关（默认关 = 原行为）。样式复用头部布局，仅内联
            最小控件属性——该头部此前没有可放动作按钮的类，避免新增 CSS。 */}
        <button
          type="button"
          onClick={toggleHidePreview}
          aria-pressed={hidePreview}
          aria-label={tr("模糊预览")}
          title={hidePreview ? tr("预览已隐藏，悬停查看") : tr("模糊预览")}
          style={{
            marginLeft: "auto",
            display: "grid",
            placeItems: "center",
            width: 20,
            height: 20,
            padding: 0,
            border: 0,
            borderRadius: "var(--rad-6)",
            background: hidePreview ? "color-mix(in srgb, var(--accent) 18%, transparent)" : "transparent",
            color: hidePreview ? "var(--accent)" : "var(--muted-2)",
            cursor: "pointer"
          }}
          data-interactive
        >
          {hidePreview ? <EyeOff size={12} /> : <Eye size={12} />}
        </button>
      </div>

      <label className="clipw-search" data-interactive title={tr("按 / 快速聚焦")}>
        <Search size={13} aria-hidden="true" />
        <input
          ref={searchInputRef}
          type="text"
          value={query}
          placeholder={tr("搜索剪贴板…")}
          aria-label={tr("搜索剪贴板…")}
          spellCheck={false}
          onChange={(e) => onQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape" && query) {
              e.stopPropagation();
              onQuery("");
            }
          }}
        />
        {query && (
          <button
            type="button"
            className="clipw-search-clear"
            onClick={() => onQuery("")}
            aria-label={tr("清除搜索")}
            title={tr("清除搜索")}
            data-interactive
          >
            <X size={12} />
          </button>
        )}
      </label>

      {desktop && !captureEnabled && (
        <div className="clipw-notice" role="status">
          <ShieldOff size={12} />
          <span>{tr("记录已在设置中关闭，仅显示已有历史")}</span>
        </div>
      )}

      <div className="clipw-list scroll-fade-y" data-interactive ref={clipList.scrollRef} onKeyDown={onListKeyDown}>
        {clipList.items.map((e) => (
          <ClipRow
            key={e.id}
            entry={e}
            now={now}
            copied={copiedId === e.id}
            entering={enteringIds.has(e.id)}
            removing={removingIds.has(e.id)}
            hidePreview={hidePreview}
            tr={tr}
            onRestore={restore}
            onMenu={onMenu}
          />
        ))}
        {clipList.remaining > 0 && (
          <button type="button" className="clipw-more" aria-live="polite" onClick={clipList.loadMore} data-interactive>
            {tr("继续滚动加载剩余 {n} 条", { n: clipList.remaining })}
          </button>
        )}
        {hydrated && entries.length === 0 && (
          <EmptyState
            icon={<ClipboardList size={22} aria-hidden="true" />}
            text={!desktop ? tr("剪贴板历史仅在桌面端可用") : searching ? tr("没有匹配的记录") : tr("暂无剪贴板记录")}
            hint={desktop && !searching ? tr("复制的文本与图片会出现在这里，点击即可再次复制") : undefined}
          />
        )}
      </div>

      <div className="clipw-foot" data-interactive>
        <span className="clipw-foot-hint">{tr("纯本地存储 · 最多 500 条 · 30 天")}</span>
        <button
          className={`clipw-clear${confirmClear ? " is-confirming" : ""}`}
          onClick={clearAll}
          disabled={!desktop || (!hasAny && entries.length === 0)}
          title={confirmClear ? tr("将删除全部条目（含置顶），再次点击确认") : tr("清空剪贴板历史")}
          aria-label={confirmClear ? tr("将删除全部条目（含置顶），再次点击确认") : tr("清空剪贴板历史")}
          data-interactive
        >
          {confirmClear ? <Check size={13} /> : <Trash2 size={13} />}
          <span>{confirmClear ? tr("确认清除") : tr("清空")}</span>
        </button>
      </div>

      {/* 查看全文浮层（P1）：列表只有摘要，长文本经 get_clipboard_entry 按需取。 */}
      {detail && (
        <div
          className="clipw-detail"
          role="dialog"
          aria-modal="true"
          aria-label={tr("查看全文")}
          data-interactive
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.stopPropagation();
              setDetail(null);
            }
          }}
        >
          <div className="clipw-detail-head">
            <FileText size={13} className="clipw-detail-ico" />
            <span className="clipw-detail-title">{tr("全文")}</span>
            <button
              type="button"
              className="clipw-detail-close"
              autoFocus
              onClick={() => setDetail(null)}
              aria-label={tr("关闭")}
              data-interactive
            >
              <X size={13} />
            </button>
          </div>
          <pre className="clipw-detail-text scroll-fade-y">{detail.text ?? tr("加载中…")}</pre>
          <div className="clipw-detail-foot">
            <button type="button" className="clipw-detail-copy" onClick={() => restore(detail.id)} data-interactive>
              <Copy size={13} />
              <span>{tr("复制")}</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
