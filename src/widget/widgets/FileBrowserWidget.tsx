/**/
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  CheckSquare,
  ChevronRight,
  FilePlus2,
  Folder,
  FolderOpen,
  FolderPlus,
  LayoutGrid,
  List,
  RefreshCw,
  Search,
  X
} from "lucide-react";
import {
  cancelDeleteBatch,
  cancelTransfer,
  createEntry as createFileEntry,
  deleteBatchWithUndo,
  deleteWithUndo,
  knownDirs,
  renamePath,
  transferIntoDir,
  undoDelete as undoDeleteTicket
} from "../../lib/file-api";
import { openPath, openPaths, pickFolder as pickSystemFolder, revealInExplorer } from "../../lib/shell";
import { isTauri } from "../../lib/tauri";
import { commandErrorMessage } from "../../lib/command-error";
import { useTauriEvent } from "../../lib/use-tauri-event";
import { useIncrementalList } from "../../lib/use-incremental-list";
import { useSettingsStore } from "../../store/settings-store";
import { useWidgetConfigValues } from "../widget-config";
import { useT } from "../../i18n-lite";
import { promptDialog, alertDialog } from "../../components/PromptDialog";
import { pushAppToast } from "../../components/ToastHost";
import { useSafeTimeout } from "../../lib/use-safe-timeout";
import { copyText } from "../../lib/clipboard";
import { normalizePath } from "../../lib/shared/path";
import { openContextMenu, type ContextMenuItem } from "../../components/ContextMenu";
import { useOsFileDrop } from "../use-os-file-drop";
import {
  displayFileName,
  fileColor,
  fileIcon,
  formatDate,
  formatSize,
  isImageFile,
  isTextPreviewable,
  sortEntries,
  type FileEntry
} from "./file-shared";
import { useFileBrowserPreviewSession, useFileBrowserRefreshSession } from "./file-browser-session";

/* F-17：FileEntry / 扩展名工具 / 排序 / 格式化已抽到 file-shared.ts（F-14 扩展名
   表与 F-17 类型域合并单点维护）；原文件 re-export 保持既有测试导入路径不变。 */
export { displayFileName, isImageFile, isTextPreviewable, sortEntries, stripExt } from "./file-shared";

const SAMPLE_FOLDERS = [
  "工作文档",
  "项目资料",
  "设计素材",
  "会议纪要",
  "学习笔记",
  "财务报表",
  "产品原型",
  "客户沟通",
  "团队协作",
  "个人备份",
  "软件安装包",
  "截图存档",
  "临时文件"
];

/** W-078 快捷 chips 的固定顺序（key 与 Rust known_dirs 对齐）。 */
const CHIPS: { key: string; label: string }[] = [
  { key: "downloads", label: "下载" },
  { key: "documents", label: "文档" },
  { key: "pictures", label: "图片" },
  { key: "music", label: "音乐" },
  { key: "videos", label: "视频" },
  { key: "desktop", label: "桌面" }
];

/** W-075 前进/后退历史栈的会话内上限（内存卫兵；正常浏览远达不到）。 */
const HIST_CAP = 50;
/** 面包屑收敛段数（用户反馈：点开文件夹后条目越积越多，保留 2 段即可）。 */
const CRUMB_KEEP = 2;
/** 新建/重命名的名称防护：分隔符与 Windows 非法字符前置拦下——Rust 端只会
 *  报「仅支持同目录重命名」一类难以理解的失败，就地给出可读提示。 */
const INVALID_NAME_RE = /[\\/:*?"<>|]/;

/* ---- 应用内文件剪贴板（Ctrl+C/X 行内收集、Ctrl+V 粘贴；不占系统剪贴板，
        CF_HDROP 级系统互通另案）。模块级单份，多实例共享。 ---- */
const fileClipboard: { mode: "copy" | "cut"; paths: string[] } = { mode: "copy", paths: [] };
export function setFileClipboard(mode: "copy" | "cut", paths: string[]): void {
  fileClipboard.mode = mode;
  fileClipboard.paths = paths;
}
export function getFileClipboard(): { mode: "copy" | "cut"; paths: string[] } {
  return fileClipboard;
}
function clearFileClipboard(): void {
  fileClipboard.paths = [];
}

/* B5 预览拉取上限 / F-07 缓存封顶 / P2-20 LRU 淘汰 / FW1-07 淘汰回写
   attempted 都随预览会话迁到 file-browser-session.ts（单点维护，可单测）。 */

/** B5 文本预览取前几个非空行。 */
function firstLines(text: string, n = 3): string {
  return text
    .split(/\r?\n/)
    .filter((l) => l.trim() !== "")
    .slice(0, n)
    .join("\n");
}

/** 把路径拆成面包屑段：C:\Users\x\Desktop → [{name:"C:",path:"C:"},{name:"Users",path:"C:\Users"},…]。
 *  F-08 UNC：\\server\share\docs 的种子是 \\server（此前 filter(Boolean)
 *  吃掉前导空段、首段变 "server"，点击跳到相对路径断链）；其余段在种子之
 *  上累加得 \\server\share、子目录。rootLabel 由渲染层传 tr("桌面")（F-10）。 */
export function crumbsOf(path: string | null, rootLabel = "桌面"): { name: string; path: string }[] {
  if (!path) return [{ name: rootLabel, path: "" }];
  const norm = path.replace(/\//g, "\\");
  const seed = norm.match(/^\\\\[^\\]+/)?.[0] ?? "";
  const parts = norm.slice(seed.length).split("\\").filter(Boolean);
  const out: { name: string; path: string }[] = [];
  let acc = seed;
  if (seed) out.push({ name: seed, path: seed });
  for (const part of parts) {
    acc = acc ? `${acc}\\${part}` : part;
    out.push({ name: part, path: acc });
  }
  return out;
}

/* ---- W-079/F-02 锁定根目录：模块级纯函数（导出供单测）——向上 / 面包屑 /
        历史导航 / chips 统一经此归一，锁定态不再有逃逸路径。 ---- */

/** 路径归一：正反斜杠 / 尾分隔符 / 大小写（Windows 路径不区分大小写）。
 *  实现下沉到 lib/shared/path.ts（appdock 去重同口径）；此处再导出保持
 *  既有单测与内部调用路径不变。 */
export { normalizePath };

/** candidate 是否等于 root 或位于其内：归一化后按「等于根 或 以根+\ 开头」
 *  判定，防 `C:\foo2` 冒充根 `C:\foo`（裸 startsWith 无分隔符边界）。 */
export function isWithinRoot(candidate: string, root: string): boolean {
  const c = normalizePath(candidate);
  const r = normalizePath(root);
  return c === r || c.startsWith(r.endsWith("\\") ? r : `${r}\\`);
}

/** F-02：锁定根目录时把目标（含 null = goUp 到桌面 / goHome）钳制回根；
 *  未锁定或无根时原样返回。 */
export function clampToRoot(target: string | null, root: string | null, lock: boolean): string | null {
  if (!lock || !root) return target;
  return target && isWithinRoot(target, root) ? target : root;
}

/** 面包屑收敛（与 FolderPopup breadcrumbSegments 同语义）：只保留最后 keep
 *  段，更早的折叠为「…」。用户反馈：点开文件夹后整条路径逐段铺开、条目
 *  越积越多，收敛为 2 段即可（完整路径仍可 hover 标题栏查看）。 */
export function truncateCrumbs<T>(list: T[], keep: number): { items: T[]; truncated: boolean } {
  const n = Math.max(1, Math.floor(keep));
  const truncated = list.length > n;
  return { items: truncated ? list.slice(-n) : list, truncated };
}

/**
 * Vela-style Desktop file browser card. In Tauri it lists the real desktop
 * directory (and lets the user navigate into subfolders); in browser dev mode
 * it falls back to a sample folder list.
 */
export function FileBrowserWidget({ instanceId }: { instanceId: string }) {
  const tr = useT();
  const safeTimeout = useSafeTimeout();
  const fileBrowserRoot = useSettingsStore((s) => s.extra.fileBrowserRoot);
  const { config, update } = useWidgetConfigValues(instanceId, "files");
  const showHidden = config.showHidden;
  const showFileSize = config.showFileSize;
  const showModifiedDate = config.showModifiedDate;
  const sortBy = config.sortBy;
  const sortOrder = config.sortOrder;
  /** B9 名称显示三态 / B5 视图模式 / B8 显示别名。 */
  const nameDisplay = config.nameDisplay;
  const viewMode = config.viewMode;
  const aliases = config.aliases;
  const showChips = config.showChips;
  const rememberPath = config.rememberPath;
  // W-079 根目录：实例配置优先，其次全局，最后桌面（null）。
  const rootPath = config.root || fileBrowserRoot || null;
  /** W-079 锁定根目录：开启后向上/面包屑/深链不得跳出根（钳制回根，F-02）。 */
  const lockToRoot = config.lockToRoot && !!rootPath;
  // W-079 路径记忆：重启后回到最后浏览的目录（须仍在根下才算数，防止根改了还跳旧路径）。
  // P3：裸 startsWith 可用 `C:\foo2` 冒充根 `C:\foo`（无分隔符边界），且大小写
  // 敏感——isWithinRoot 归一化后按边界判定（模块级纯函数，供单测）。
  const initialPath = useRef<string | null>(
    rememberPath && config.lastPath && (!rootPath || isWithinRoot(config.lastPath, rootPath))
      ? config.lastPath
      : rootPath
  ).current;

  const [path, setPath] = useState<string | null>(initialPath);
  // W-075 前进/后退：路径历史栈 + 游标。
  const [hist, setHist] = useState<(string | null)[]>([initialPath]);
  const [histIdx, setHistIdx] = useState(0);
  // 导航方向（+1 前进左入 / -1 后退右入），驱动列表 key 重挂载的方向化滑动。
  const [navDir, setNavDir] = useState(1);
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  // W-078 快捷 chips 的目录映射。
  const [dirs, setDirs] = useState<Record<string, string>>({});
  // W-077 右键菜单（F-22 迁移统一 openContextMenu）：删除走两段确认（F-03）。
  const [confirmDel, setConfirmDel] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  /**/
  const [selectMode, setSelectMode] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [batchBusy, setBatchBusy] = useState(false);
  const [confirmBatchDel, setConfirmBatchDel] = useState(false);
  // F-28 roving tabindex：仅焦点所在条目 tabIndex=0（方向键移动焦点）。
  const [rovingIdx, setRovingIdx] = useState(0);
  useEffect(() => {
    setSelected(new Set());
    setConfirmBatchDel(false);
    setRovingIdx(0);
  }, [path]);

  /**/
  const liveSync = config.liveSync;
  const watchPath = path ?? dirs["desktop"] ?? null;
  /** 浏览器开发模式的占位目录（名称随语言翻译；回调身份变化即重取）。 */
  const sampleFolders = useCallback(
    () => SAMPLE_FOLDERS.map((name) => ({ name: tr(name), path: name, is_dir: true, size: null, modified: null })),
    [tr]
  );
  const {
    entries,
    truncated,
    loading,
    error,
    refresh: reloadDirectory
  } = useFileBrowserRefreshSession({
    instanceId,
    path,
    showHidden,
    watchPath,
    liveSync,
    sample: sampleFolders
  });

  /** B8 别名感知显示名：别名整体替换（不吃三态裁剪——那是给真实文件名的）。 */
  const nameOf = useMemo(() => {
    const hasAlias = Object.keys(aliases).length > 0;
    return (e: FileEntry): string => {
      const alias = hasAlias ? aliases[e.path] : undefined;
      return alias ?? displayFileName(e.name, nameDisplay);
    };
  }, [aliases, nameDisplay]);

  // 焦点复位（键盘流导航）：列表容器 key 随路径重挂载，焦点会被打到 body——
  // 导航发起时焦点在列表内则标记，换目录后把焦点还给容器（tabIndex=-1）。
  const listHostRef = useRef<HTMLElement | null>(null);
  const restoreFocusRef = useRef(false);
  useEffect(() => {
    if (!restoreFocusRef.current) return;
    restoreFocusRef.current = false;
    requestAnimationFrame(() => listHostRef.current?.focus({ preventScroll: true }));
  }, [path]);

  /* F-02：锁定根目录时所有入口统一钳制（越界目标钳回根——点哪儿都有反馈，
     不静默忽略）；pickFolder 换根直通（bypassClamp）——update 异步、旧
     rootPath 闭包会误判新根在根外，改钳会静默跳回旧根。 */
  const navigate = (next: string | null, bypassClamp = false) => {
    const target = bypassClamp ? next : clampToRoot(next, rootPath, lockToRoot);
    if (target === path) return;
    const host = listHostRef.current;
    restoreFocusRef.current = !!host && !!document.activeElement && host.contains(document.activeElement);
    setNavDir(1);
    setPath(target);
    setQuery("");
    // 有界历史：长会话里持续下钻不再无上限增长（游标同步钳制）。
    setHist((h) => {
      const cut = [...h.slice(0, histIdx + 1), target];
      return cut.length > HIST_CAP ? cut.slice(cut.length - HIST_CAP) : cut;
    });
    setHistIdx((i) => Math.min(i + 1, HIST_CAP - 1));
  };

  const goBack = () => {
    if (histIdx <= 0) return;
    // F-02：历史里可能存着锁定前的越界路径——钳制后与当前相同则原地不动。
    const target = clampToRoot(hist[histIdx - 1], rootPath, lockToRoot);
    if (target === path) return;
    setNavDir(-1);
    setHistIdx(histIdx - 1);
    setPath(target);
    setQuery("");
  };
  const goForward = () => {
    if (histIdx >= hist.length - 1) return;
    const target = clampToRoot(hist[histIdx + 1], rootPath, lockToRoot);
    if (target === path) return;
    setNavDir(1);
    setHistIdx(histIdx + 1);
    setPath(target);
    setQuery("");
  };

  // F-02：锁定开启 / 根变更时归一历史——重置为「当前路径的钳制结果」单条目
  // （历史是会话便利，无数据损失）；当前路径越界（根改小）时同步钳回。
  useEffect(() => {
    const reset = clampToRoot(path, rootPath, lockToRoot);
    setHist([reset]);
    setHistIdx(0);
    if (reset !== path) {
      setNavDir(1);
      setPath(reset);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅在锁定/根配置变化时归一；path 有意不入依赖（普通导航不重置历史）
  }, [lockToRoot, rootPath]);

  /* 目录重拉（listing / 静默口径 / 代际 / watcher / 降级轮询）全在刷新会话里：
     本组件不再持有 entries / loading / error / reloadKey / silentReload，只把
     path / showHidden / liveSync / watchPath 这些输入喂给会话。 */

  // W-078 挂载时取一次常用目录映射。
  useEffect(() => {
    if (!isTauri()) return;
    knownDirs()
      .then((m) => setDirs(m))
      .catch(() => {});
  }, []);

  // W-079 路径记忆：导航后防抖写入实例配置。写入守卫：挂载首次执行与
  // pickFolder 已写过的值不再重复落盘（少一次配置 JSON 序列化 + 镜像同步）。
  // F-24：真防抖——排新定时器前先取消旧定时器（此前 A→B→C 连续导航在
  // 600ms 内排三次写，每次落盘 + 跨窗广播）。
  const lastWrittenPath = useRef<string>(config.lastPath);
  const lastPathTimer = useRef<number | null>(null);
  useEffect(() => {
    if (!rememberPath) return;
    const v = path ?? "";
    if (lastWrittenPath.current === v) return;
    lastWrittenPath.current = v;
    if (lastPathTimer.current != null) window.clearTimeout(lastPathTimer.current);
    lastPathTimer.current = safeTimeout(() => update({ lastPath: v }), 600);
    // update 引用稳定（useCallback by instanceId），path 变化即重记。
    // eslint-disable-next-line react-hooks/exhaustive-deps -- update 为 useCallback 稳定引用，path/rememberPath 变化即重记
  }, [path, rememberPath]);

  const openEntry = (entry: FileEntry) => {
    if (!isTauri()) {
      // F-28：浏览器开发模式下的样例目录是装饰性的——点击给出说明而非无反应。
      pushAppToast(tr("该操作仅在桌面端可用"), entry.name, "info");
      return;
    }
    if (entry.is_dir) {
      navigate(entry.path);
    } else {
      // FW1-06：无关联程序 / 文件已被删 / 权限不足时此前完全静默，用户点了
      // 毫无反馈；与快捷方式组件的 openCustom / openBuiltin 同口径补 toast。
      void openPath(entry.path).catch(() => {
        pushAppToast(tr("打开失败"), entry.name, "error");
      });
    }
  };

  const goUp = () => {
    if (!path) return;
    const stripped = path.replace(/[\\/][^\\/]+$/, "");
    // P3：`C:`（无反斜杠）在 Windows 语义是「该盘的当前目录」而非盘根，
    // 列出来的目录不可预期——补反斜杠归一到真正的盘根。
    const parent = /^[A-Za-z]:$/.test(stripped) ? `${stripped}\\` : stripped;
    navigate(parent === path ? null : parent);
  };

  const goHome = () => navigate(rootPath);
  /**/
  const createEntry = async (isDir: boolean) => {
    if (!isTauri()) return;
    const dir = path ?? rootPath ?? dirs["desktop"];
    if (!dir) {
      void alertDialog({ title: tr("无法确定当前目录") });
      return;
    }
    const label = await promptDialog({
      title: isDir ? tr("新建文件夹") : tr("新建文本文件"),
      initialValue: isDir ? tr("新建文件夹") : "新建文本.txt"
    });
    const name = label?.trim();
    if (!name) return;
    if (INVALID_NAME_RE.test(name)) {
      void alertDialog({ title: tr("名称不能包含这些字符"), message: '\\ / : * ? " < > |' });
      return;
    }
    try {
      await createFileEntry(dir, name, isDir);
      reloadDirectory();
    } catch (e) {
      /* create_entry 的拒绝形状见 docs/API.md §1a：db 形状是 `{ message }`，
         `instanceof Error` 判不出来会渲染成 [object Object]；commandErrorMessage
         内部对未知值回退 String(e)，裸串 / 前端 Error 的既有展示不变。 */
      void alertDialog({ title: tr("创建失败"), message: commandErrorMessage(e) });
    }
  };

  const pickFolder = async () => {
    if (!isTauri()) return;
    const chosen = await pickSystemFolder().catch(() => null);
    if (!chosen) return;
    update({ root: chosen, lastPath: chosen });
    // F-02：换根直通钳制——update 异步，此处 rootPath 闭包仍是旧值；锁定态
    // 下若不直通，新根会被旧根误判为根外、静默跳回。
    navigate(chosen, true);
  };

  /* ---- 传输（OS 拖放 / Ctrl+V 粘贴共用）：复制或移动进当前目录，重名由
          Rust 侧自动加 (n) 后缀（资源管理器语义）。 ---- */
  const [transferring, setTransferring] = useState(false);
  /** F-26 传输进度（instanceId 过滤）：传输中显示 n/total + 当前文件名。 */
  const [transferRun, setTransferRun] = useState<{ total: number; done: number; current: string } | null>(null);
  const [osOver, setOsOver] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const transferInto = async (sources: string[], cut: boolean) => {
    if (!isTauri() || transferring) return null;
    const dir = path ?? rootPath ?? dirs["desktop"];
    if (!dir) {
      void alertDialog({ title: tr("无法确定当前目录") });
      return null;
    }
    setTransferring(true);
    try {
      // F-05/F-26：instanceId 随参数下发（Rust 按调用窗口 + 实例路由进度事件）。
      const r = await transferIntoDir(sources, dir, cut, instanceId);
      const ok = r.filter((x) => !x.error).length;
      const fail = r.length - ok;
      // F-04：失败源路径外传——粘贴侧只回填失败子集供重试，不再整单清空剪贴板。
      const failedSources = r.filter((x) => x.error).map((x) => x.source);
      refresh();
      if (ok > 0) pushAppToast(cut ? tr("已移动") : tr("已复制"), `${ok}`, "ok");
      if (fail > 0) pushAppToast(cut ? tr("移动失败") : tr("复制失败"), `${fail}`, "error");
      return { ok, fail, failedSources };
    } catch (e) {
      void alertDialog({ title: tr("操作失败"), message: String(e) });
      return null;
    } finally {
      setTransferring(false);
      setTransferRun(null);
    }
  };
  const pasteFromClipboard = async () => {
    const clip = getFileClipboard();
    if (clip.paths.length === 0) return;
    const r = await transferInto(clip.paths, clip.mode === "cut");
    if (!r) return;
    // F-04：剪切粘贴部分失败时剪贴板只留失败子集（可重试），成功项不重复搬运。
    if (r.fail === 0) clearFileClipboard();
    else if (clip.mode === "cut") setFileClipboard("cut", r.failedSources);
  };
  /* OS 文件拖入（use-os-file-drop 多实例各自命中测试，与快捷方式组件共存）：
     拖到本组件上松手 = 复制进当前目录。 */
  useOsFileDrop((e) => {
    const el = rootRef.current;
    if (!el) return;
    const hit = (x: number, y: number) => {
      const r = el.getBoundingClientRect();
      return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    };
    if (e.type === "enter" || e.type === "over") {
      setOsOver(hit(e.x, e.y));
    } else if (e.type === "leave") {
      setOsOver(false);
    } else if (e.type === "drop") {
      const inside = hit(e.x, e.y);
      setOsOver(false);
      if (inside && e.paths.length > 0 && isTauri()) void transferInto(e.paths, false);
    }
  });

  // W-077 右键动作。
  const revealEntry = (entry: FileEntry) => {
    // FW1-06：与 open_path 同款——资源管理器未响应 / 路径已失效不再静默。
    void revealInExplorer(entry.path).catch(() => {
      pushAppToast(tr("在资源管理器中显示失败"), entry.name, "error");
    });
  };
  const copyPath = async (entry: FileEntry) => {
    // 双路径降级（lib/clipboard）：WebView2 的 Clipboard API 不可用/被拒时回退
    // execCommand，不再静默失败（路径仍显示在 tooltip 中作兜底提示）。
    await copyText(entry.path);
  };
  const renameEntry = async (entry: FileEntry) => {
    const name = await promptDialog({ title: tr("重命名为"), initialValue: entry.name });
    const next = name?.trim();
    if (!next || next === entry.name) return;
    if (INVALID_NAME_RE.test(next)) {
      void alertDialog({ title: tr("名称不能包含这些字符"), message: '\\ / : * ? " < > |' });
      return;
    }
    const dir = entry.path.replace(/[\\/][^\\/]+$/, "");
    const newPath = `${dir}\\${next}`;
    try {
      setBusyId(entry.path);
      await renamePath(entry.path, newPath);
      // P3（rename 不迁移 aliases）：别名按路径键控，改名后旧键成孤儿、新路径
      // 显示名回落——成功后迁移到新键。
      if (aliases[entry.path] !== undefined) {
        const nextAliases = { ...aliases };
        nextAliases[newPath] = nextAliases[entry.path];
        delete nextAliases[entry.path];
        update({ aliases: nextAliases });
      }
      refresh();
    } catch (e) {
      void alertDialog({ title: tr("操作失败"), message: String(e) });
    } finally {
      setBusyId(null);
    }
  };
  /* ---- E15 撤销删除：私有备份恢复（不依赖回收站）。命令失败静默降级——
          撤销承诺只在 toast 有效期内需要成立，超期即靠回收站。 ---- */
  const undoDelete = async (tickets: string[]) => {
    if (!isTauri() || tickets.length === 0) return;
    let restored = 0;
    for (const t of tickets) {
      const ok = await undoDeleteTicket(t).catch((e: unknown) => {
        console.warn("[file-browser] 撤销删除失败", t, e);
        return null;
      });
      if (ok) restored++;
    }
    refresh();
    if (restored > 0) pushAppToast(tr("已恢复"), `${restored}`, "ok");
    else void alertDialog({ title: tr("恢复失败") });
  };

  /* P3（别名孤儿）：别名按绝对路径键控，删除文件后旧键成孤儿，配置 JSON
     里永久堆积（rename 已迁移、delete 一直没清）。撤销恢复会找回文件但
     找不回别名——别名纯展示态，可接受。 */
  const pruneAliases = (paths: string[]) => {
    if (!paths.some((p) => aliases[p] !== undefined)) return;
    const nextAliases = { ...aliases };
    for (const p of paths) delete nextAliases[p];
    update({ aliases: nextAliases });
  };

  const deleteEntry = async (entry: FileEntry) => {
    try {
      setBusyId(entry.path);
      const r = await deleteWithUndo(entry.path);
      pruneAliases([entry.path]);
      refresh();
      /* Rust 语义（file_history.rs:307-330）：ticket = None ⇔ undoable = false
         （备份超 256MB 或备份失败，但文件已送回收站）。FW1-04：此前只认
         r.ticket，不可撤销时零反馈——用户无法区分「删成功但不可撤销」与
         「什么都没发生」。 */
      if (r.ticket && r.undoable !== false) {
        pushAppToast(tr("已删除到回收站"), entry.name, "ok", {
          action: { label: tr("撤销"), run: () => void undoDelete([r.ticket!]) }
        });
      } else {
        pushAppToast(tr("已删除到回收站（文件过大，无法撤销）"), entry.name, "info");
      }
    } catch (e) {
      void alertDialog({ title: tr("操作失败"), message: String(e) });
    } finally {
      setBusyId(null);
      setConfirmDel(null);
    }
  };

  /**/
  const toggleSelected = (entryPath: string) => {
    setSelected((s) => {
      const next = new Set(s);
      if (next.has(entryPath)) next.delete(entryPath);
      else next.add(entryPath);
      return next;
    });
  };
  const openSelected = async () => {
    if (!isTauri() || selected.size === 0 || batchBusy) return;
    setBatchBusy(true);
    try {
      // F-27：单次批量 IPC（Rust 侧一个 spawn_blocking 内顺序启动），失败项聚合提示。
      const errs = await openPaths([...selected]);
      const fail = errs.filter(Boolean).length;
      if (fail > 0) pushAppToast(tr("打开失败"), `${fail}`, "error");
    } catch (e) {
      void alertDialog({ title: tr("操作失败"), message: String(e) });
    } finally {
      setBatchBusy(false);
    }
  };
  /* ---- B7 批量删除进度（PoggetMetaManager 的 IsCopying / CurrentFileName /
          CancelCount 三件套等价物）：单 IPC 批命令逐条广播进度（此前前端
          逐条 invoke，N 次往返），取消 = Rust 侧停止发起后续删除。 ---- */
  const [batchRun, setBatchRun] = useState<{ total: number; done: number; current: string } | null>(null);
  useTauriEvent<{ done: number; total: number; current: string; cancelled: boolean; instanceId: string }>(
    "files:delete-batch-progress",
    (p) => {
      // F-05：按 instanceId 过滤——此前双实例/双窗口并发批量删除会互收对方
      // 进度、互相取消（Rust 侧已按批次 token + 调用窗口 label 收窄）。
      if (!p || p.instanceId !== instanceId) return;
      setBatchRun((cur) => (cur ? { total: p.total, done: p.done, current: p.current } : cur));
    }
  );
  // F-26：传输进度订阅（此前事件全仓无订阅者、每次投递空转）。
  useTauriEvent<{ done: number; total: number; current: string; instanceId: string }>(
    "files:transfer-progress",
    (p) => {
      if (!p || p.instanceId !== instanceId) return;
      setTransferRun({ total: p.total, done: p.done, current: p.current });
    }
  );
  const deleteSelected = async () => {
    if (!isTauri() || selected.size === 0 || batchBusy) return;
    if (!confirmBatchDel) {
      setConfirmBatchDel(true);
      // F-03：2s 不确认自动解除——此前只在 mouseLeave（hover 行为）复位，
      // 键盘用户重开批量条即处于确认态，单击即真删。
      safeTimeout(() => setConfirmBatchDel(false), 2000);
      return;
    }
    // 删除清单以选中集为准（全量 entries 取展示名，裸路径兜底）。
    const displayName = (p: string) => entries.find((e) => e.path === p)?.name ?? p.slice(p.lastIndexOf("\\") + 1);
    const paths = [...selected];
    // F-18：早退守卫先于解引用（此前 displayName(paths[0]) 在长度检查之前）。
    if (paths.length === 0) return;
    const firstName = displayName(paths[0]);
    setBatchBusy(true);
    setBatchRun({ total: paths.length, done: 0, current: firstName });
    /**/
    const tickets: string[] = [];
    /** 实际删除成功的路径：批量结束后一并清掉它们的别名键。 */
    const deletedPaths: string[] = [];
    /** 已删除但不可撤销（ticket = null：备份超 256MB / 备份失败但已进回收站）。 */
    let notUndoable = 0;
    let cancelled = false;
    let failed = 0;
    try {
      const outcomes = await deleteBatchWithUndo(paths, instanceId);
      for (const o of outcomes) {
        /* FW1-03：成功判定 = 未取消且无错误。Rust 对「大文件跳过备份 / 备份
           失败但已送回收站」返回 {ticket:null,error:null,cancelled:false}
           （file_history.rs:430-440）——此前只认 o.ticket，这类成功项既不算
           成功也不算失败：整批都是大文件时 deletedPaths 为空，界面报
           「删除失败/没有文件被删除」。不可撤销单独计数并提示。 */
        if (o.cancelled) {
          cancelled = true;
          continue;
        }
        if (o.error) {
          failed++;
          continue;
        }
        deletedPaths.push(o.path);
        if (o.ticket) tickets.push(o.ticket);
        else notUndoable++;
      }
      setSelected(new Set());
      setConfirmBatchDel(false);
      pruneAliases(deletedPaths);
      refresh();
      if (cancelled) {
        pushAppToast(
          tr("已取消删除"),
          `${tr("已完成")} ${deletedPaths.length}/${paths.length}`,
          "info",
          // P3-28：取消前已删掉的子集仍可撤销——此前这一支不给入口，用户
          // 中途取消后只能自己去回收站捞（子集删除同样生成了撤销凭证）。
          tickets.length > 0 ? { action: { label: tr("撤销"), run: () => void undoDelete(tickets) } } : undefined
        );
      } else if (deletedPaths.length === 0) {
        pushAppToast(tr("删除失败"), tr("没有文件被删除"), "error");
      } else {
        pushAppToast(
          tr("删除完成"),
          `${deletedPaths.length}`,
          "ok",
          // 无可撤销子集时不给「撤销」按钮（点了必然全失败）。
          tickets.length > 0 ? { action: { label: tr("撤销"), run: () => void undoDelete(tickets) } } : undefined
        );
      }
      if (notUndoable > 0) pushAppToast(tr("已删除到回收站（文件过大，无法撤销）"), `${notUndoable}`, "info");
      if (failed > 0) pushAppToast(tr("删除失败"), `${failed}`, "error");
    } catch (e) {
      void alertDialog({ title: tr("操作失败"), message: String(e) });
    } finally {
      setBatchRun(null);
      setBatchBusy(false);
    }
  };

  /**/
  const setAliasFor = async (entry: FileEntry) => {
    const label = await promptDialog({
      title: tr("设置显示名"),
      initialValue: aliases[entry.path] ?? entry.name
    });
    if (label === null) return; // 取消
    const next = label.trim();
    const nextAliases = { ...aliases };
    // 输入为空或与真实名一致 = 清除别名（回到跟随文件名）。
    if (!next || next === entry.name) delete nextAliases[entry.path];
    else nextAliases[entry.path] = next;
    update({ aliases: nextAliases });
  };
  const clearAliasFor = (entry: FileEntry) => {
    const nextAliases = { ...aliases };
    delete nextAliases[entry.path];
    update({ aliases: nextAliases });
  };

  /** 条目右键菜单项（F-22 迁移统一 openContextMenu；F-03 两段删除确认沿用
      EmailWidget 先例：首击进入确认态 + 2s 自动解除 + 同位置重开确认菜单）。 */
  const buildEntryMenu = (
    entry: FileEntry,
    pos: { clientX: number; clientY: number },
    confirming: boolean
  ): ContextMenuItem[] => [
    { label: tr("打开"), onSelect: () => openEntry(entry) },
    { label: tr("在资源管理器中显示"), icon: <FolderOpen size={13} />, onSelect: () => revealEntry(entry) },
    { label: tr("复制路径"), onSelect: () => void copyPath(entry) },
    { label: tr("重命名"), onSelect: () => void renameEntry(entry) },
    { label: tr("设置显示名"), onSelect: () => void setAliasFor(entry) },
    ...(aliases[entry.path]
      ? [{ label: tr("清除显示名"), onSelect: () => clearAliasFor(entry) } as ContextMenuItem]
      : []),
    { type: "separator" as const },
    {
      label: confirming ? tr("再次点击确认删除") : tr("删除到回收站"),
      danger: true,
      onSelect: () => {
        if (confirming) {
          setConfirmDel(null);
          void deleteEntry(entry);
          return;
        }
        const key = entry.path;
        setConfirmDel(key);
        // 2s 不确认自动解除武装（菜单关闭后不残留确认态，F-03）。
        safeTimeout(() => setConfirmDel((cur) => (cur === key ? null : cur)), 2000);
        // onSelect 已把菜单关闭：同位置重开，进入确认态。
        openContextMenu(
          { ...pos, preventDefault: () => {}, stopPropagation: () => {} },
          buildEntryMenu(entry, pos, true)
        );
      }
    }
  ];

  const currentName = path
    ? path
        .replace(/[\\/]+$/, "")
        .split(/[\\/]/)
        .pop() || path
    : null;
  const q = query.trim().toLowerCase();
  // E-增量窗口：大目录此前每次渲染都现算现排并全量 map 出行。排序收进
  // useMemo 且只随条目/排序设置/别名重算；搜索词仅做保序过滤（与「过滤后
  // 排序」等价），连续击键不再整列重排。挂载走 useIncrementalList 增量窗口。
  const sortedEntries = useMemo(
    () =>
      sortEntries(
        entries.filter((e) => showHidden || !e.name.startsWith(".")),
        sortBy,
        sortOrder,
        nameOf
      ),
    [entries, showHidden, sortBy, sortOrder, nameOf]
  );
  const visible = useMemo(
    () =>
      // F-09：搜索同时匹配显示名（别名感知，B8 语义）与真实文件名——
      // 此前只匹配真名，设了别名的文件按用户看到的名字搜不到。
      q
        ? sortedEntries.filter((e) => nameOf(e).toLowerCase().includes(q) || e.name.toLowerCase().includes(q))
        : sortedEntries,
    [sortedEntries, q, nameOf]
  );
  const { items: windowedEntries, scrollRef } = useIncrementalList(visible, {
    initial: 40,
    step: 40,
    // resetKey：换目录重置回首屏窗口；实时同步/搜索引起的长度变化不重置
    //（深滚动位置不再被 20s 轮询或 watch 重拉闪回顶部）。
    resetKey: path ?? "root"
  });
  // 双 ref 合并：焦点复位需要容器节点，滚动监听仍由 hook 的 scrollRef 接管。
  const attachList = useCallback(
    (node: HTMLElement | null) => {
      listHostRef.current = node;
      scrollRef(node);
    },
    [scrollRef]
  );

  /* ---- B5 预览加载：窗口推进 / 并发 / LRU / 失败不重试 / 取消回滚都在
          file-browser-session.ts（可单测）；组件只消费缓存与两个动词。 ---- */
  const {
    previews,
    failed: previewFailed,
    refill: refillPreview,
    retryFailed
  } = useFileBrowserPreviewSession({
    root: path ?? null,
    enabled: viewMode === "preview" && isTauri(),
    previewWindow: windowedEntries
  });

  /* 手动刷新 = 目录重拉 + 预览失败重试（旧实现里两件事同源）。 */
  const refresh = useCallback(() => {
    reloadDirectory();
    retryFailed();
  }, [reloadDirectory, retryFailed]);

  const onGridScroll = () => {
    if (viewMode !== "preview" || !isTauri()) return;
    refillPreview();
  };

  // F-10：默认根名由渲染层翻译（crumbsOf 保持纯路径语义）。
  const crumbs = crumbsOf(path, tr("桌面"));
  const shownCrumbs = truncateCrumbs(crumbs, CRUMB_KEEP);
  /* chips：锁定根目录时隐藏根外快捷项；高亮含嵌套（浏览 chip 目录的子目录
     时保持点亮，不再是仅精确匹配）。 */
  const curPathForChips = path ?? dirs["desktop"] ?? "";
  const chipList = CHIPS.filter((c) => dirs[c.key] && (!lockToRoot || isWithinRoot(dirs[c.key], rootPath!)));
  /** 路径等价比较（正反斜杠/大小写/尾分隔符归一）。 */
  const normEqPath = (a: string, b: string) =>
    a.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase() ===
    b.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();

  return (
    <div
      ref={rootRef}
      className={`widget-files${osOver ? " os-drop-over" : ""}${transferring ? " is-transferring" : ""}`}
    >
      <div className="widget-files-titlebar">
        <span className="widget-files-title">
          <Folder size={14} />
          <button className="widget-files-home" onClick={goHome} title={tr("回到根目录")} data-interactive>
            {currentName ?? tr("桌面")}
          </button>
        </span>
        <span className="widget-files-actions">
          <button
            className="widget-files-up"
            onClick={goBack}
            disabled={histIdx <= 0}
            aria-label={tr("后退")}
            data-interactive
          >
            <ArrowLeft size={14} />
          </button>
          <button
            className="widget-files-up"
            onClick={goForward}
            disabled={histIdx >= hist.length - 1}
            aria-label={tr("前进")}
            data-interactive
          >
            <ArrowRight size={14} />
          </button>
          <button
            className="widget-files-up"
            onClick={() => void createEntry(true)}
            aria-label={tr("新建文件夹")}
            title={tr("新建文件夹")}
            data-interactive
          >
            <FolderPlus size={14} />
          </button>
          <button
            className="widget-files-up"
            onClick={() => void createEntry(false)}
            aria-label={tr("新建文本文件")}
            title={tr("新建文本文件")}
            data-interactive
          >
            <FilePlus2 size={14} />
          </button>
          <button
            className="widget-files-pick"
            onClick={pickFolder}
            aria-label={tr("选择文件夹")}
            title={tr("选择要浏览的文件夹")}
            data-interactive
          >
            <FolderOpen size={14} />
          </button>
          {/* B6 批量选择开关（会话态）：进入后点击行 = 勾选，底部浮出批量操作条。 */}
          <button
            className={`widget-files-up${selectMode ? " is-on" : ""}`}
            onClick={() => {
              setSelectMode((v) => !v);
              setSelected(new Set());
              setConfirmBatchDel(false);
            }}
            aria-label={tr("批量选择")}
            title={tr("批量选择")}
            aria-pressed={selectMode}
            data-interactive
          >
            <CheckSquare size={14} />
          </button>
          {/* B5 视图切换：列表 ⇄ 内容预览（持久化到实例配置）。 */}
          <button
            className={`widget-files-up${viewMode === "preview" ? " is-on" : ""}`}
            onClick={() => update({ viewMode: viewMode === "list" ? "preview" : "list" })}
            aria-label={tr("视图")}
            title={viewMode === "list" ? tr("切换到预览视图") : tr("切换到列表视图")}
            aria-pressed={viewMode === "preview"}
            data-interactive
          >
            {viewMode === "list" ? <LayoutGrid size={14} /> : <List size={14} />}
          </button>
          <button
            className="widget-files-search-toggle"
            onClick={() => setSearching((v) => !v)}
            aria-label={tr("搜索")}
            title={tr("搜索")}
            data-interactive
          >
            <Search size={14} />
          </button>
          <button
            className="widget-files-up"
            onClick={refresh}
            aria-label={tr("刷新")}
            title={tr("刷新")}
            data-interactive
          >
            <RefreshCw size={14} />
          </button>
          <button
            className="widget-files-up"
            onClick={goUp}
            disabled={!path || (lockToRoot && normEqPath(path, rootPath!))}
            aria-label={tr("向上")}
            data-interactive
          >
            <ArrowUp size={14} />
          </button>
        </span>
      </div>
      {/* W-075 面包屑：点击任意层级直达；深路径只保留最后 CRUMB_KEEP 段
          （更早的折叠为「…」，点击回根目录），整条路径经容器 title 悬停可见。 */}
      {/* 同父兄弟 key 须互异（此前 crumbs 与 网格/列表容器共用 path 值，
          换目录时 React dev 告警「two children with the same key」）。 */}
      <div className="fb-crumbs" key={`crumbs-${path ?? "root"}`} title={path ?? undefined}>
        {shownCrumbs.truncated && (
          <span className="fb-crumb-group">
            <button
              className="fb-crumb"
              onClick={goHome}
              title={tr("回到根目录")}
              aria-label={tr("回到根目录")}
              data-interactive
            >
              …
            </button>
            <ChevronRight size={11} className="fb-crumb-sep" />
          </span>
        )}
        {shownCrumbs.items.map((c, i) => (
          <span className="fb-crumb-group" key={c.path || i}>
            {i > 0 && <ChevronRight size={11} className="fb-crumb-sep" />}
            <button
              className="fb-crumb"
              onClick={() => navigate(c.path || null)}
              title={c.path || tr("桌面")}
              data-interactive
            >
              {c.name}
            </button>
          </span>
        ))}
      </div>
      {/* W-078 根目录快捷 chips。 */}
      {showChips && chipList.length > 0 && (
        <div className="fb-chips">
          {chipList.map((c) => (
            <button
              className={`fb-chip${isWithinRoot(curPathForChips, dirs[c.key]) ? " active" : ""}`}
              key={c.key}
              onClick={() => navigate(dirs[c.key])}
              title={dirs[c.key]}
              data-interactive
            >
              {tr(c.label)}
            </button>
          ))}
        </div>
      )}
      {searching && (
        <div className="widget-files-search">
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              // Esc 关搜索（清词收框）：与 FolderPopup 弹层的 Esc 语义对齐。
              if (e.key === "Escape") {
                e.stopPropagation();
                setQuery("");
                setSearching(false);
              }
            }}
            placeholder={tr("过滤当前文件夹…")}
            data-interactive
          />
          {query && (
            <button
              className="widget-files-clear"
              onClick={() => setQuery("")}
              aria-label={tr("清除搜索")}
              data-interactive
              title={tr("清除搜索")}
            >
              <X size={13} />
            </button>
          )}
        </div>
      )}
      {/* key 重挂载 + --fb-dir：前进左入 / 后退右入（对齐 tt-grid-dir 语言）。
          B5：viewMode=preview 时渲染内容预览网格（图片缩略图 / 文本前几行 /
          类型大图标），列表态维持原行布局。 */}
      {(() => {
        /* 加载/错误/空态在两种视图下同款。 */
        const stateBlock = (
          <>
            {loading && (
              <div className="widget-files-skeleton" aria-busy="true">
                {Array.from({ length: 5 }, (_, i) => (
                  <div
                    className="widget-skeleton files-skeleton-row"
                    key={i}
                    style={{ ["--sd" as string]: `${i * 0.08}s` }}
                  />
                ))}
              </div>
            )}
            {!loading && error && <div className="widget-files-empty">{error}</div>}
            {!loading && !error && visible.length === 0 && (
              <div className="widget-files-empty">
                {q ? tr("无匹配项") : tr("此文件夹为空")}
                {!q && isTauri() && (
                  <button className="widget-files-empty-act" onClick={() => void createEntry(true)} data-interactive>
                    <FolderPlus size={13} /> {tr("新建文件夹")}
                  </button>
                )}
              </div>
            )}
          </>
        );
        /* 行为内公共：选择态点击 = 勾选；键盘 Enter 打开 / Shift+F10 菜单 /
           F2 重命名（资源管理器同款）；Delete 呼出菜单走可见的两段删除确认
           （不做无反馈的键盘直删，防连按误删）；Ctrl+C/X 收进行内文件剪贴板
           （应用内，Ctrl+V 在列表容器上粘贴）；方向键/Home/End 走 roving
           tabindex 在条目间移动焦点（F-28）。 */
        const activate = (entry: FileEntry) => (selectMode ? toggleSelected(entry.path) : openEntry(entry));
        // F-28：roving 焦点索引钳制（窗口只增不减，删除/换目录由各自重置兜底）。
        const effRoving = Math.min(rovingIdx, Math.max(0, windowedEntries.length - 1));
        const moveFocus = (from: HTMLElement, key: "ArrowDown" | "ArrowUp" | "Home" | "End") => {
          const host = listHostRef.current;
          if (!host) return;
          const items = Array.from(host.querySelectorAll<HTMLElement>("[data-fb-item]"));
          const idx = items.indexOf(from);
          if (idx < 0) return;
          const last = items.length - 1;
          const next =
            key === "ArrowDown"
              ? Math.min(idx + 1, last)
              : key === "ArrowUp"
                ? Math.max(idx - 1, 0)
                : key === "Home"
                  ? 0
                  : last;
          items[next]?.focus();
        };
        const onKey = (e: React.KeyboardEvent, entry: FileEntry) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            activate(entry);
          } else if (e.key === "F2") {
            if (!isTauri() || selectMode) return;
            e.preventDefault();
            void renameEntry(entry);
          } else if ((e.ctrlKey || e.metaKey) && (e.key === "c" || e.key === "x")) {
            if (selectMode) return;
            e.preventDefault();
            const cut = e.key === "x";
            setFileClipboard(cut ? "cut" : "copy", [entry.path]);
            pushAppToast(cut ? tr("已剪切") : tr("已复制"), entry.name, "info");
          } else if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Home" || e.key === "End") {
            e.preventDefault();
            moveFocus(e.currentTarget as HTMLElement, e.key);
          } else if ((e.key === "F10" && e.shiftKey) || e.key === "ContextMenu" || e.key === "Delete") {
            if (!isTauri()) return;
            e.preventDefault();
            /* F-22：统一 openContextMenu（键盘导航 / 焦点归还 / 视口钳制由
               统一菜单自带）；gBCR 即视觉坐标，直接传入（菜单自行换算）。 */
            if (confirmDel !== null && confirmDel !== entry.path) setConfirmDel(null);
            const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
            const pos = { clientX: r.left, clientY: r.bottom };
            openContextMenu(
              { ...pos, preventDefault: () => {}, stopPropagation: () => {} },
              buildEntryMenu(entry, pos, confirmDel === entry.path)
            );
          }
        };
        /* 容器级 Ctrl+V：粘贴（复制/剪切）文件剪贴板内容到当前目录。 */
        const onContainerKey = (e: React.KeyboardEvent) => {
          if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "v") {
            e.preventDefault();
            void pasteFromClipboard();
          }
        };
        const onCtx = (e: React.MouseEvent, entry: FileEntry) => {
          if (!isTauri()) return;
          e.preventDefault();
          e.stopPropagation();
          /* F-22：迁移统一 openContextMenu（自带键盘导航/焦点归还/视口钳制/
             外点吞点击），不再自皮私有菜单、不再 ÷uiZoom（菜单自行换算）。
             右键其他条目解除旧确认态（EmailWidget 先例）。 */
          if (confirmDel !== null && confirmDel !== entry.path) setConfirmDel(null);
          openContextMenu(
            e,
            buildEntryMenu(entry, { clientX: e.clientX, clientY: e.clientY }, confirmDel === entry.path)
          );
        };
        if (viewMode === "preview") {
          return (
            <div
              className="widget-files-grid"
              key={`grid-${path ?? "root"}`}
              ref={attachList}
              tabIndex={-1}
              style={{ ["--fb-dir" as string]: String(navDir) }}
              onKeyDown={onContainerKey}
              onScroll={onGridScroll}
            >
              {stateBlock}
              {!loading &&
                !error &&
                windowedEntries.map((entry, i) => {
                  const Icon = entry.is_dir ? Folder : fileIcon(entry.name);
                  const name = nameOf(entry);
                  const preview = !entry.is_dir ? previews[entry.path] : undefined;
                  const failed = !entry.is_dir && !preview && !!previewFailed[entry.path];
                  return (
                    <div
                      className={`fb-tile${entry.is_dir ? " is-dir" : ""}${busyId === entry.path ? " is-busy" : ""}${selectMode && selected.has(entry.path) ? " is-selected" : ""}`}
                      key={entry.path}
                      role="button"
                      data-fb-item
                      data-fb-path={entry.path}
                      tabIndex={i === effRoving ? 0 : -1}
                      title={aliases[entry.path] ? `${aliases[entry.path]}\n${entry.path}` : entry.path}
                      aria-pressed={selectMode ? selected.has(entry.path) : undefined}
                      onClick={() => activate(entry)}
                      onFocus={() => setRovingIdx(i)}
                      onKeyDown={(e) => onKey(e, entry)}
                      onContextMenu={(e) => onCtx(e, entry)}
                    >
                      <span
                        className={`fb-tile-preview${failed ? " is-preview-failed" : ""}`}
                        title={failed ? tr("预览不可用") : undefined}
                      >
                        {isImageFile(entry.name) && preview ? (
                          <img src={preview} alt="" draggable={false} loading="lazy" />
                        ) : isTextPreviewable(entry.name) && preview ? (
                          <pre className="fb-tile-text">{firstLines(preview)}</pre>
                        ) : (
                          <Icon size={30} style={entry.is_dir ? undefined : { color: fileColor(entry.name) }} />
                        )}
                      </span>
                      {name && <span className="fb-tile-name">{name}</span>}
                    </div>
                  );
                })}
              {/* F-25：Rust 侧 2000 条截断提示（此前只落 Rust log，界面无从得知）。 */}
              {!loading && !error && truncated && (
                <div className="widget-files-truncated">
                  {tr("仅显示前")} 2000 {tr("项")}
                </div>
              )}
            </div>
          );
        }
        return (
          <div
            className="widget-files-list"
            key={`list-${path ?? "root"}`}
            ref={attachList}
            tabIndex={-1}
            style={{ ["--fb-dir" as string]: String(navDir) }}
            onKeyDown={onContainerKey}
          >
            {stateBlock}
            {!loading &&
              !error &&
              windowedEntries.map((entry, i) => {
                const Icon = entry.is_dir ? Folder : fileIcon(entry.name);
                const name = nameOf(entry);
                return (
                  <div
                    className={`widget-file-row${entry.is_dir ? " is-dir" : ""}${busyId === entry.path ? " is-busy" : ""}${selectMode && selected.has(entry.path) ? " is-selected" : ""}`}
                    key={entry.path}
                    onClick={() => activate(entry)}
                    onKeyDown={(e) => onKey(e, entry)}
                    onContextMenu={(e) => onCtx(e, entry)}
                    role="button"
                    data-fb-item
                    tabIndex={i === effRoving ? 0 : -1}
                    aria-pressed={selectMode ? selected.has(entry.path) : undefined}
                    onFocus={() => setRovingIdx(i)}
                    title={aliases[entry.path] ? `${aliases[entry.path]}\n${entry.path}` : entry.path}
                  >
                    {selectMode && (
                      <span className={`fb-check${selected.has(entry.path) ? " on" : ""}`} aria-hidden="true" />
                    )}
                    <Icon
                      size={16}
                      className="widget-file-icon"
                      style={entry.is_dir ? undefined : { color: fileColor(entry.name) }}
                    />
                    <span className="widget-file-name">{name}</span>
                    {showFileSize && !entry.is_dir && entry.size != null && (
                      <span className="widget-file-meta">{formatSize(entry.size)}</span>
                    )}
                    {showModifiedDate && entry.modified && (
                      <span className="widget-file-meta">{formatDate(entry.modified)}</span>
                    )}
                  </div>
                );
              })}
            {/* F-25：Rust 侧 2000 条截断提示（同上）。 */}
            {!loading && !error && truncated && (
              <div className="widget-files-truncated">
                {tr("仅显示前")} 2000 {tr("项")}
              </div>
            )}
          </div>
        );
      })()}
      {/**/}
      {selectMode && (
        <div className="fb-batch" onClick={(e) => e.stopPropagation()}>
          {batchRun ? (
            <>
              <span className="fb-batch-count">
                {tr("正在删除")} {batchRun.done}/{batchRun.total}
              </span>
              <span className="fb-batch-current" title={batchRun.current}>
                {batchRun.current}
              </span>
              <span className="fb-batch-spacer" />
              <span className="fb-batch-progress" aria-hidden="true">
                <span
                  className="fb-batch-progress-fill"
                  style={{ transform: `scaleX(${batchRun.total > 0 ? batchRun.done / batchRun.total : 0})` }}
                />
              </span>
              <button
                className="fb-batch-btn"
                onClick={() => {
                  // F-18/F-05：真取消走 IPC（按 instanceId 精确置位本实例的批次）。
                  void cancelDeleteBatch(instanceId).catch(() => {});
                }}
                data-interactive
              >
                {tr("取消")}
              </button>
            </>
          ) : (
            <>
              <span className="fb-batch-count">
                {tr("已选")} {selected.size}
              </span>
              <span className="fb-batch-spacer" />
              <button
                className="fb-batch-btn"
                disabled={batchBusy || visible.length === 0}
                onClick={() =>
                  setSelected(selected.size === visible.length ? new Set() : new Set(visible.map((e) => e.path)))
                }
                data-interactive
              >
                {selected.size === visible.length ? tr("清除") : tr("全选")}
              </button>
              <button
                className="fb-batch-btn"
                disabled={batchBusy || selected.size === 0}
                onClick={() => void openSelected()}
                data-interactive
              >
                {tr("打开所选")}
              </button>
              <button
                className="fb-batch-btn danger"
                disabled={batchBusy || selected.size === 0}
                onClick={() => void deleteSelected()}
                data-interactive
              >
                {confirmBatchDel ? tr("再次点击确认删除") : tr("删除所选")}
              </button>
            </>
          )}
        </div>
      )}

      {/* F-26：传输进度（复用批量条进度条视觉 + instanceId 过滤，多实例不串台）。 */}
      {transferring && transferRun && (
        <div className="fb-transfer" aria-live="polite">
          <span className="fb-batch-count">
            {tr("正在传输")} {transferRun.done}/{transferRun.total}
          </span>
          {transferRun.current && (
            <span className="fb-batch-current" title={transferRun.current}>
              {transferRun.current}
            </span>
          )}
          <span className="fb-batch-spacer" />
          <button
            className="fb-batch-btn"
            onClick={() => {
              void cancelTransfer(instanceId).catch(() => {});
            }}
          >
            {tr("取消")}
          </button>
          <span className="fb-batch-progress" aria-hidden="true">
            <span
              className="fb-batch-progress-fill"
              style={{ transform: `scaleX(${transferRun.total > 0 ? transferRun.done / transferRun.total : 0})` }}
            />
          </span>
        </div>
      )}
    </div>
  );
}
