/**/
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  FileText,
  FolderClosed,
  FolderOpen,
  FolderPlus,
  Link2,
  Monitor,
  MousePointerClick,
  Trash2
} from "lucide-react";
import { openPath, openSystemLocation, revealInExplorer, type SystemLocation } from "../../lib/shell";
import { invoke, isTauri } from "../../lib/tauri";
import { uiZoom } from "../../lib/ui-zoom";
import { useT } from "../../i18n-lite";
import { useWidgetConfigValues } from "../widget-config";
import type { PathKind } from "../../types/bindings/PathKind";
import {
  loadCustomShortcuts,
  loadShortcutFolders,
  loadShortcutPositions,
  nextFreeCell,
  applyResolvedTargets,
  mergeWatchRows,
  folderMemberIds,
  isLinkFileEntry,
  markEntriesMissing,
  normShortcutPath,
  pruneFolderChildren,
  sortFolderItems,
  uniqueFolderLabel,
  mapLimit,
  computeLayoutCells,
  fitShortcutColumns,
  occupiedColumns,
  rowMajorPositions,
  SF_CELL_GAP,
  type CustomShortcut,
  type ShortcutCell,
  type ShortcutFolder,
  type SfDropTarget,
  type SfOpenMode,
  type SfSortMode
} from "../shortcuts-shared";
import { ensureShortcutsUndoKeys, pushOp, undoOp, type ShortcutsOp } from "../shortcuts-undo";
import { pickFilePath } from "../../lib/file-dialog";
import { useOsFileDrop } from "../use-os-file-drop";
import { promptDialog, alertDialog, confirmDialog } from "../../components/PromptDialog";
import { openContextMenu } from "../../components/ContextMenu";
import { copyText } from "../../lib/clipboard";
import { invalidateAppIcons, useAppIcons } from "../../lib/app-icon";
import { loadWidgetConfig } from "../widget-config";
import { animDurations } from "../../lib/durations";
import { FolderPopup } from "./FolderPopup";
import { ShortcutFolderPopup } from "./ShortcutFolderPopup";
import { useTauriEvent } from "../../lib/use-tauri-event";
import { useVisibleInterval } from "../../lib/use-visible-interval";
import { pushAppToast } from "../../components/ToastHost";
import { sourceNotify } from "../../lib/notifications";
import type { PopoverAnchor } from "../WidgetConfigPopover";
import type { PointerEvent as ReactPointerEvent } from "react";

/** 条目 gBCR（视觉坐标）→ 弹层锚点（布局单位）：文件夹弹层两侧消费端
 *  （FolderPopup.place 与 ShortcutFolderPopup 的 place/FLIP）都用 offsetWidth /
 *  innerWidth 等布局值参与运算，锚点必须先除回 uiZoom，缩放 ≠100% 时
 *  弹层定位与 FLIP 变换才不漂移。 */
function sfAnchorFromRect(rect: DOMRect): PopoverAnchor {
  const z = uiZoom();
  return { x: rect.x / z, y: rect.y / z, w: rect.width / z, h: rect.height / z };
}

type ShortcutDef = {
  id: string;
  label: string;
  icon: "recycle" | "pc" | "folder";
  /** shell: 位置（W-082 回收站角标只对 recycle 生效）。 */
  badge?: "recycle";
};

/** shortcuts-watch:change 的单条变更（Rust shortcut_watch 派发）。 */
type WatchChange = {
  type: "renamed" | "removed" | "modified";
  from?: string;
  to?: string;
  path?: string;
};

/** classify_path 的 kind 白名单归一（非法值回退 fallback）。 */
function normalizeKind(kind: string, fallback: CustomShortcut["kind"]): CustomShortcut["kind"] {
  return (["file", "folder", "url"] as const).includes(kind as CustomShortcut["kind"])
    ? (kind as CustomShortcut["kind"])
    : fallback;
}

/** 按 shapes 精确恢复文件夹 childIds（批量移入的 undo 用；已消失的文件夹跳过）。 */
function foldersWithShapes(
  folders: ShortcutFolder[],
  shapes: ReadonlyArray<{ id: string; childIds: string[] }>
): ShortcutFolder[] {
  const byId = new Map(shapes.map((s) => [s.id, s.childIds]));
  return folders.map((f) => (byId.has(f.id) ? { ...f, childIds: byId.get(f.id)! } : f));
}

/** W-081 内置位置全集：与 Rust SYSTEM_LOCATIONS 的 8 个 shell: 位置一一对应。 */
const ALL_BUILTIN: ShortcutDef[] = [
  { id: "recycle", label: "回收站", icon: "recycle", badge: "recycle" },
  { id: "computer", label: "此电脑", icon: "pc" },
  { id: "documents", label: "文档", icon: "folder" },
  { id: "downloads", label: "下载", icon: "folder" },
  { id: "pictures", label: "图片", icon: "folder" },
  { id: "music", label: "音乐", icon: "folder" },
  { id: "videos", label: "视频", icon: "folder" },
  { id: "desktop", label: "桌面", icon: "folder" }
];

/** 自由排布网格的行高/间距（列宽按卡片宽度与实际列数均分）。 */
const CELL_GAP = SF_CELL_GAP;
const CELL_H = 84;
/** 入场错峰步长（ms）：与 shortcut.css 的 --sf-step 同值——CSS 负责逐枚延迟，
 *  这里只按同一常数推算 is-entering 窗口长度（窗口提前收会截断末几枚的动画）。 */
const TILE_STAGGER_MS = 24;
/** 入场编排的最长序位（与 shortcut.css 的 min(--sf-i, 8) 对齐）。 */
const TILE_STAGGER_MAX = 8;
/** 占位洞高度：只抠图标位（托盘 52 + 与标签的 8px 间隙），不把标签一起挖成
 *  一个大坑——参考稿里图标是主体、标签是注脚。 */
const PLACEHOLDER_H = 60;

type ShortcutEntry =
  | { kind: "builtin"; id: string; def: ShortcutDef; label: string }
  | { kind: "custom"; id: string; item: CustomShortcut; label: string }
  | { kind: "sfolder"; id: string; folder: ShortcutFolder; label: string };

function builtinIcon(icon: ShortcutDef["icon"]) {
  if (icon === "recycle") return <Trash2 size={26} />;
  if (icon === "pc") return <Monitor size={26} />;
  return <FolderOpen size={26} />;
}

export function ShortcutsWidget({ instanceId }: { instanceId: string }) {
  const tr = useT();
  const { config, update } = useWidgetConfigValues(instanceId, "shortcuts");
  /** 图标下方的名称标签（隐藏后仅显示图标，悬停 title 仍可见全名）。 */
  const showLabels = config.showLabels;
  /* 配置列数是**上限**，实际列数由内容区宽度收敛（窄卡少排一列，宽卡才铺满
     用户选的 3/4 列）。此前 columns 直接当实际列数用，180px 的卡选 4 列会把
     每格压到 40px；同时存量格位不会随列数变化回流，选 3/4 列仍停在两列。 */
  const configuredColumns = config.columns;
  /** 内容区元素：同时用于列宽测量与 OS 拖放坐标换算。 */
  const boardRef = useRef<HTMLDivElement | null>(null);
  const [boardW, setBoardW] = useState(0);
  useEffect(() => {
    const el = boardRef.current;
    if (!el) return;
    const measure = () => setBoardW(el.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const columns = fitShortcutColumns(boardW, configuredColumns);
  const cellW = boardW > 0 ? Math.max(40, (boardW - (columns - 1) * CELL_GAP) / columns) : 64;
  /* F1（重渲纪律，同 GroupCard）：loadCustomShortcuts/loadShortcutPositions
     每次调用都返回新引用（filter/重建对象），不 memo 会让 customById →
     folders → memberIds → entries → layoutCells 整条派生链在每次渲染
     （拖拽期每个 pointermove）全量重算。config 引用在两次写入间稳定，
     以它为 memo 键即可。 */
  const custom = useMemo(() => loadCustomShortcuts(config), [config]);
  // 内置位置默认不带（要的是拖入的真实快捷方式，不是预置的通用图标）。
  // useMemo 稳定引用：entries 的 useMemo 依赖它，避免每渲染重算。
  const builtin = useMemo(
    () => config.builtinShortcuts.filter((id) => ALL_BUILTIN.some((b) => b.id === id)),
    [config.builtinShortcuts]
  );
  const positions = useMemo(() => loadShortcutPositions(config), [config]);
  const foldersRaw = useMemo(() => loadShortcutFolders(config), [config]);
  const customById = useMemo(() => new Map(custom.map((s) => [s.id, s])), [custom]);
  /** 悬挂引用防御：设置页删除条目不感知文件夹，渲染期把 childIds 过滤到现存条目。 */
  const folders = useMemo(
    () => foldersRaw.map((f) => ({ ...f, childIds: f.childIds.filter((id) => customById.has(id)) })),
    [foldersRaw, customById]
  );
  const memberIds = useMemo(() => folderMemberIds(folders), [folders]);
  /** 写路径现读现算（P2-2）：从权威配置重算完整布局，ids 顺序与 entries
      完全同规则（builtin 白名单 → 未入夹自定义 → 文件夹）。拖动/退场/并发写
      窗口内以它为占用基线，不再拿渲染期旧闭包（会覆写尚未重渲的并发改动）。 */
  const liveLayout = (cfg: Record<string, unknown>): Map<string, ShortcutCell> => {
    const list = loadCustomShortcuts(cfg);
    const ids = new Set(list.map((s) => s.id));
    const foldersCfg = loadShortcutFolders(cfg).map((f) => ({
      ...f,
      childIds: f.childIds.filter((id) => ids.has(id))
    }));
    const members = folderMemberIds(foldersCfg);
    const builtinIds = Array.isArray(cfg.builtinShortcuts)
      ? (cfg.builtinShortcuts as string[]).filter((id) => ALL_BUILTIN.some((b) => b.id === id))
      : [];
    return computeLayoutCells(
      [...builtinIds, ...list.filter((s) => !members.has(s.id)).map((s) => s.id), ...foldersCfg.map((f) => f.id)],
      loadShortcutPositions(cfg),
      /* 与渲染期同一实际列数：窄卡（以及悬浮球大面板）下的占用基线必须和
         眼前看到的网格一致；用配置列数会比 UI 宽，拖动交换/新增落格全错位。 */
      columns
    );
  };

  /* 图标统一走 `lib/app-icon`：同窗口多个组件共享缓存，命令链/超时/并发/失败
     重试都在服务内；这里只描述「要哪些路径」。 */
  const { icons, request: requestIcons, retry: retryIcons } = useAppIcons();
  const iconPathSig = custom
    .filter((s) => s.kind !== "url")
    .map((s) => s.path)
    .join("|");
  useEffect(() => {
    if (!isTauri()) return;
    requestIcons(custom.filter((s) => s.kind !== "url").map((s) => s.path));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- iconPathSig 是路径签名，icons 仅作去重缓存
  }, [iconPathSig, requestIcons]);

  /* ---- 旧条目自愈迁移：lnk/url 解析落地之前拖入的条目存的是链接本体路径，
          桌面原快捷方式被删后入口即失效。挂载时把仍指向 .lnk/.url 的条目经
          classify_path 重解析，能解析出目标的改存目标路径（kind 按目标归位），
          解析失败（链接已损坏/已删）保持原样。迁移只改 path/kind 不改 id——
          id 集不变则不重跑；写前现读权威副本，不覆写迁移期间的其他并发改动。 ---- */
  const customIdSig = custom.map((s) => s.id).join("|");
  useEffect(() => {
    if (!isTauri()) return;
    const stale = custom.filter(isLinkFileEntry);
    if (stale.length === 0) return;
    let cancelled = false;
    /* P2-1：classify_path 逐条磁盘 IO + COM 初始化，批量点统一经 mapLimit
       限并发 4（一次全发瞬时打满 Rust spawn_blocking 池、挤占其他命令）。 */
    void mapLimit(stale, 4, (s) =>
      invoke<PathKind>("classify_path", { path: s.path })
        .then((r): { id: string; path: string; kind: CustomShortcut["kind"] } | null => {
          if (!r.path || r.path === s.path) return null;
          const kind = (["file", "folder", "url"] as const).includes(r.kind as CustomShortcut["kind"])
            ? (r.kind as CustomShortcut["kind"])
            : s.kind;
          return { id: s.id, path: r.path, kind };
        })
        .catch(() => null)
    ).then((results) => {
      if (cancelled) return;
      const fixes = results.filter((r): r is { id: string; path: string; kind: CustomShortcut["kind"] } => r !== null);
      if (fixes.length === 0) return;
      const current = loadCustomShortcuts(loadWidgetConfig(instanceId));
      const next = applyResolvedTargets(current, fixes);
      if (next !== current) update({ customShortcuts: next });
    });
    return () => {
      cancelled = true;
    };
    // 迁移幂等：完成后的重渲染（path/kind 变了但 id 集没变）不会再次触发。
    // eslint-disable-next-line react-hooks/exhaustive-deps -- customIdSig（id 集）为迁移触发键，幂等：修复后 id 集不变不重跑
  }, [customIdSig]);

  /* 在途 IPC 结果不得写回已卸载组件：可见性门控只能停表，拦不住已经飞出去
     的那一拍，卸载守卫与门控正交、单独持有（回收站角标 / 缺失复检共用）。 */
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  /** W-082 系统回收站真实角标：低频轮询 $Recycle.Bin 条目数。只在回收站
      磁贴实际展示时轮询——没勾选内置位置时是纯无效 IPC（Rust 侧虽有 30s
      TTL 缓存兜底，不必白养定时器）。周期交给 `useVisibleInterval`：窗口
      隐藏（document.hidden）或画布被完全遮挡时停表，恢复可见立即补一拍。 */
  const [binCount, setBinCount] = useState<number | null>(null);
  const binActive = builtin.includes("recycle");
  const pollBinCount = useCallback(() => {
    invoke<number>("recycle_bin_count")
      .then((n) => {
        if (aliveRef.current) setBinCount(n);
      })
      .catch(() => {});
  }, []);
  useVisibleInterval(isTauri() && binActive, 60000, pollBinCount);

  const openCustom = (s: CustomShortcut) => {
    if (!isTauri()) return;
    if (s.missing) {
      pushAppToast(tr("目标缺失"), s.label, "error");
      return;
    }
    // 打开失败（无关联程序 / 目标在复检间隙被删等）不再静默：missing 态有
    // toast，这里失败同样给出反馈，用户不用猜「点了没反应」的原因。
    void openPath(s.path).catch(() => {
      pushAppToast(tr("打开失败"), s.label, "error");
    });
  };

  /**/
  const autoOrg = config.autoOrganize;
  /* P3-12：每渲染 stringify 改为按引用 memo——config 仅在 update() 后换引用，
     autoOrg 引用稳定即无需重算（大配置下省每帧序列化）。 */
  const autoOrgSig = useMemo(() => JSON.stringify(autoOrg), [autoOrg]);
  useEffect(() => {
    if (!isTauri()) return;
    void invoke("apply_auto_organize", { configs: [{ instanceId, ...autoOrg }] }).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps -- autoOrgSig（配置 JSON）为 Rust watcher 整替的失效信号，autoOrg 取当次闭包
  }, [instanceId, autoOrgSig]);
  /* 卸载归还（与 apply_shortcut_watch 同款）：Rust 侧按实例 upsert，watchPath
     空串 = 移除该实例的监视。此前没有归还——删除/切换视图后开了自动整理的
     组件在 Rust 侧继续监视目录直到进程退出（watcher + 接收线程白养）。 */
  useEffect(
    () => () => {
      if (!isTauri()) return;
      void invoke("apply_auto_organize", {
        configs: [
          {
            instanceId,
            watchPath: "",
            extensions: [],
            nameTokens: [],
            extEnabled: true,
            nameEnabled: false,
            notify: false,
            olderThanDays: 0,
            olderBy: "modified",
            minSizeMb: 0
          }
        ]
      }).catch(() => {});
    },
    [instanceId]
  );

  const addPathsFromOrganizer = (paths: string[]) => {
    // P2-1：classify 限并发 4；mapLimit 保序，入列顺序与 Promise.all 一致。
    void mapLimit(paths, 4, (path) =>
      invoke<PathKind>("classify_path", { path })
        .then((r): CustomShortcut => ({
          id: crypto.randomUUID(),
          label: r.label,
          path: r.path ?? path,
          kind: (["file", "folder", "url"] as const).includes(r.kind as CustomShortcut["kind"])
            ? (r.kind as CustomShortcut["kind"])
            : ("file" as const)
        }))
        .catch(() => null)
    ).then((results) => {
      const items = results.filter((r): r is CustomShortcut => r !== null);
      if (items.length === 0) return;
      const cur = loadCustomShortcuts(loadWidgetConfig(instanceId));
      // P3-2：去重改归一路径比对（大小写/分隔符变体不再重复入列）。
      const byNorm = new Set(cur.map((x) => normShortcutPath(x.path)));
      const fresh = items.filter((it) => !byNorm.has(normShortcutPath(it.path)));
      if (fresh.length > 0) update({ customShortcuts: [...cur, ...fresh] });
    });
  };

  /* P2-08：Rust 侧改为数组载荷（一次 IPC 投一整批）。逐条 `auto-organize:add`
     只在旧版后端出现，两个通道都接、都做同样的去重入列，互不冲突。通知按批
     合并成一条——5000 个文件弹 5000 条 toast 比不弹更糟。 */
  useTauriEvent<{
    instanceId: string;
    paths?: string[];
    path?: string;
    notify?: boolean;
    watchPath?: string;
  }>("auto-organize:add-batch", (p) => {
    if (!p || p.instanceId !== instanceId) return;
    const paths = (Array.isArray(p.paths) ? p.paths : []).filter((x): x is string => typeof x === "string");
    if (paths.length === 0) return;
    if (p.notify) {
      const first = paths[0].split(/[\\/]/).pop() ?? paths[0];
      const body = `${first}${paths.length > 1 ? ` 等 ${paths.length} 项` : ""}${p.watchPath ? ` · ${p.watchPath}` : ""}`;
      sourceNotify("app", tr("新文件已自动整理"), body);
    }
    addPathsFromOrganizer(paths);
  });

  useTauriEvent<{ instanceId: string; path: string; notify?: boolean; watchPath?: string }>(
    "auto-organize:add",
    (p) => {
      if (!p || p.instanceId !== instanceId) return;
      // C10 通知动作：走通知中心来源门控（sourceNotify 内部处理留档）。
      if (p.notify) {
        const name = p.path.split(/[\\/]/).pop() ?? p.path;
        sourceNotify("app", tr("新文件已自动整理"), `${name}${p.watchPath ? ` · ${p.watchPath}` : ""}`);
      }
      addPathsFromOrganizer([p.path]);
    }
  );

  /**/
  const recheckMissingTargets = useCallback(() => {
    // 写前现读权威副本，不覆写并发改动；每轮现读 ⇒ 周期内新增的条目同轮纳入。
    void (async () => {
      const cur = loadCustomShortcuts(loadWidgetConfig(instanceId));
      const targets = cur.filter((s) => s.kind !== "url");
      if (targets.length === 0) return;
      try {
        /* P3-1：Rust 侧单次探测上限 500（超限直接 Err，被这里 catch 吞掉，
           超量条目会永久静默失效）——按 500 分片串行调用，结果顺序拼接，
           ok[i] 与 targets[i] 一一对应。 */
        const ok: boolean[] = [];
        for (let i = 0; i < targets.length; i += 500) {
          const chunk = targets.slice(i, i + 500);
          const res = await invoke<boolean[]>("check_paths_exist", { paths: chunk.map((s) => s.path) });
          if (!Array.isArray(res)) return; // 本轮放弃，下轮复检兜底
          ok.push(...res);
        }
        if (!aliveRef.current) return; // 卸载后不写回（在途结果丢弃）
        const missingPaths = targets.filter((_, i) => !ok[i]).map((s) => s.path);
        const wasMissing = cur.filter((s) => s.missing).length;
        const next = markEntriesMissing(cur, missingPaths);
        if (next !== cur) update({ customShortcuts: next });
        if (next.filter((s) => s.missing).length > wasMissing) {
          pushAppToast(tr("有快捷方式目标缺失"), tr("条目已保留，目标恢复后自动解除"), "error");
        }
      } catch {
        /* 单轮失败忽略，下轮复检兜底 */
      }
    })();
  }, [instanceId, update, tr]);
  useVisibleInterval(isTauri(), 60000, recheckMissingTargets);

  /**/
  const watchSig = custom
    .filter((s) => s.kind !== "url")
    .map((s) => s.path)
    .join("|");
  useEffect(() => {
    if (!isTauri()) return;
    void invoke("apply_shortcut_watch", {
      configs: [{ instanceId, paths: watchSig ? watchSig.split("|") : [] }]
    }).catch(() => {});
  }, [instanceId, watchSig]);
  /* P3（先拆后建抖动）：Rust 侧 apply_shortcut_watch 按实例整表 upsert——
     新表直接替换旧表，sig 变化时无需先发空表。旧实现的 cleanup 挂在 sig
     effect 里，每次路径变化都「拆掉全部 watcher → 重建」，双倍拆建且两次
     IPC 之间存在无监视空窗（漏事件）。归还监听只在真正卸载时发。 */
  useEffect(
    () => () => {
      if (!isTauri()) return;
      void invoke("apply_shortcut_watch", { configs: [{ instanceId, paths: [] }] }).catch(() => {});
    },
    [instanceId]
  );

  /* P3（customShortcuts 读改写互踩）：watch 处理含多个 await（classify/存在
   * 性核实），读-改-写窗口内并发的拖入/迁移/undo 会被基于旧基线的整表覆写
   * 丢掉。按实例串行化 watch 处理（promise 链互斥）。 */
  const watchChainRef = useRef<Promise<void>>(Promise.resolve());
  const handleWatchChanges = async (changes: WatchChange[]) => {
    const run = async () => {
      const cur = loadCustomShortcuts(loadWidgetConfig(instanceId));
      if (cur.length === 0) return;
      const byPath = new Map(cur.map((s) => [normShortcutPath(s.path), s]));
      let next = cur;

      // 改名：classify 重挂（label/kind 归位），missing 一并解除（重建对象）。
      const renames = changes.filter((c) => c.type === "renamed" && c.from && c.to);
      if (renames.length > 0) {
        type RenameFix = { id: string; path: string; kind: CustomShortcut["kind"]; label: string; missing?: boolean };
        // P2-1：即使单批 ≤128 也统一走限并发（同族风格）。
        const fixes = await mapLimit(renames, 4, async (c): Promise<RenameFix | null> => {
          const entry = byPath.get(normShortcutPath(c.from!));
          if (!entry) return null;
          try {
            const r = await invoke<PathKind>("classify_path", {
              path: c.to
            });
            return {
              id: entry.id,
              path: r.path ?? c.to!,
              kind: normalizeKind(r.kind, entry.kind),
              label: r.label || entry.label
            };
          } catch {
            /* P3-3：classify 兜底失败时目标未必存在——重建对象保留缺失态
               （此前重建丢 missing，要等 60s 复检才补回）。成功分支重建即
               清 missing（改名成功说明目标存在），语义保持。 */
            return {
              id: entry.id,
              path: c.to!,
              kind: entry.kind,
              label: entry.label,
              ...(entry.missing ? { missing: true } : {})
            };
          }
        });
        for (const f of fixes.filter((x): x is RenameFix => !!x)) {
          next = next.map((s) =>
            s.id === f.id
              ? { id: s.id, label: f.label, path: f.path, kind: f.kind, ...(f.missing ? { missing: true } : {}) }
              : s
          );
        }
      }

      // 删除：核实后标缺失（事件与磁盘状态可能短暂不一致）。
      const removedPaths = changes.filter((c) => c.type === "removed" && c.path).map((c) => c.path!);
      if (removedPaths.length > 0) {
        try {
          const ok = await invoke<boolean[]>("check_paths_exist", { paths: removedPaths });
          next = markEntriesMissing(
            next,
            removedPaths.filter((_, i) => !ok[i])
          );
        } catch {
          /* 60s 复检兜底 */
        }
      }

      // 提交前重读权威副本做行级合并：等待期间其他路径（拖入/undo）新增的
      // 行不丢；本批没有实际改动时也不发起空写。
      const latest = loadCustomShortcuts(loadWidgetConfig(instanceId));
      if (latest !== cur) {
        // mergeWatchRows（引用级行比较）：此前这里用 join("|") 比较，对象串成
        // "[object Object]"，并发写窗口内的改名/标缺失会被静默丢弃——恰好是
        // 这个合并块要保护的竞态场景。
        const merged = mergeWatchRows(latest, next);
        if (merged) update({ customShortcuts: merged });
      } else if (next !== cur) {
        update({ customShortcuts: next });
      }

      // 内容变更：图标已过期——弃缓存并触发重提取。
      const modified = new Set(
        changes.filter((c) => c.type === "modified" && c.path).map((c) => normShortcutPath(c.path!))
      );
      if (modified.size > 0) {
        // 模块级共享缓存同步失效并立即重取：否则重提取会被旧值命中，图标永远不换新。
        const affected = custom.filter((s) => modified.has(normShortcutPath(s.path))).map((s) => s.path);
        invalidateAppIcons(affected);
        retryIcons(affected);
      }
    };
    watchChainRef.current = watchChainRef.current.then(run, run);
  };
  useTauriEvent<{ changes: WatchChange[] }>("shortcuts-watch:change", (p) => {
    if (!p?.changes?.length) return;
    void handleWatchChanges(p.changes);
  });

  /* ---- 操作历史：Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y 全局接线（模块幂等）。 ----
     F3-04：按挂载计数接线，卸载即还（返回 disposer）——此前只装不卸，
     最后一个卡片删掉后监听仍在，栈非空时全局吞 Ctrl+Z。 */
  useEffect(() => ensureShortcutsUndoKeys(), []);
  const openBuiltin = (id: string) => {
    if (!isTauri()) return;
    // P3-4：失败不再静默（与 openCustom 同款 toast），用户不用猜「点了没反应」。
    const label = tr(ALL_BUILTIN.find((b) => b.id === id)?.label ?? id);
    void openSystemLocation(id as SystemLocation).catch(() => {
      pushAppToast(tr("打开失败"), label, "error");
    });
  };

  /**/
  const folderPreview = config.folderPreview;
  const [folderPopup, setFolderPopup] = useState<{ path: string; anchor: PopoverAnchor } | null>(null);
  const activateEntry = (s: CustomShortcut, rect: DOMRect) => {
    if (folderPreview && s.kind === "folder" && isTauri()) {
      const anchor = sfAnchorFromRect(rect);
      setFolderPopup((cur) => (cur && cur.path === s.path ? null : { path: s.path, anchor }));
      return;
    }
    openCustom(s);
  };

  /** 显示列表（画布网格）：内置 + 未入文件夹的自定义 + 文件夹磁贴。文件夹
      成员不直接铺网格，由文件夹磁贴代表。（W-083 的 config.order 为历史遗留：
      全仓已无写入方，rank 排序消费已删——布局按 positions 自由排布决定顺序。） */
  const entries = useMemo<ShortcutEntry[]>(
    () => [
      ...builtin.map((id) => {
        const def = ALL_BUILTIN.find((b) => b.id === id)!;
        return { kind: "builtin" as const, id, def, label: tr(def.label) };
      }),
      ...custom
        .filter((item) => !memberIds.has(item.id))
        .map((item) => ({ kind: "custom" as const, id: item.id, item, label: item.label })),
      ...folders.map((folder) => ({ kind: "sfolder" as const, id: folder.id, folder, label: folder.label }))
    ],
    [builtin, custom, folders, memberIds, tr]
  );

  const entryById = useMemo(() => new Map(entries.map((e) => [e.id, e])), [entries]);

  /* ---- 快捷方式文件夹操作：全部写前现读权威副本，不覆写并发改动；
          每个操作入命令级撤销栈（undo/redo 现读现打逆补丁，与后续无关
          操作天然可组合）。 ---- */
  const createFolderWith = (childId?: string) => {
    const cfg = loadWidgetConfig(instanceId);
    //
    const taken = new Set(loadShortcutFolders(cfg).map((f) => f.label));
    const folder: ShortcutFolder = {
      id: crypto.randomUUID(),
      label: uniqueFolderLabel(taken, tr("新建文件夹")),
      childIds: childId ? [childId] : []
    };
    const pos = loadShortcutPositions(cfg);
    // 就地变换：新文件夹直接落在源条目的格位上（手机桌面同款）。
    const folderCell = childId && pos[childId] ? pos[childId] : undefined;
    update({
      shortcutFolders: [...loadShortcutFolders(cfg), folder],
      ...(folderCell ? { positions: { ...pos, [folder.id]: folderCell } } : {})
    });
    pushOp({
      label: tr("新建文件夹"),
      undo: () => {
        const now = loadWidgetConfig(instanceId);
        update({
          shortcutFolders: loadShortcutFolders(now).filter((f) => f.id !== folder.id),
          positions: Object.fromEntries(Object.entries(loadShortcutPositions(now)).filter(([id]) => id !== folder.id))
        });
      },
      redo: () => {
        const now = loadWidgetConfig(instanceId);
        update({
          shortcutFolders: [...loadShortcutFolders(now).filter((f) => f.id !== folder.id), folder],
          ...(folderCell ? { positions: { ...loadShortcutPositions(now), [folder.id]: folderCell } } : {})
        });
      }
    });
  };
  /** 移入文件夹；实际发生移动时返回那条撤销记录（调用方拿去决定 toast），
      没动就返回 null。 */
  const moveIntoFolder = (childId: string, folderId: string): ShortcutsOp | null => {
    const cur = loadShortcutFolders(loadWidgetConfig(instanceId));
    const target = cur.find((f) => f.id === folderId);
    if (!target || target.childIds.includes(childId)) return null;
    // 格位保留不删：移出时优先回原格（被占则重新分配）。
    update({
      shortcutFolders: cur.map((f) => (f.id === folderId ? { ...f, childIds: [...f.childIds, childId] } : f))
    });
    return pushOp({
      label: tr("移入文件夹"),
      undo: () => {
        const now = loadShortcutFolders(loadWidgetConfig(instanceId));
        update({
          shortcutFolders: now.map((f) =>
            f.id === folderId ? { ...f, childIds: f.childIds.filter((id) => id !== childId) } : f
          )
        });
      },
      redo: () => {
        const now = loadShortcutFolders(loadWidgetConfig(instanceId));
        update({
          shortcutFolders: now.map((f) =>
            f.id === folderId && !f.childIds.includes(childId) ? { ...f, childIds: [...f.childIds, childId] } : f
          )
        });
      }
    });
  };
  /** 移出文件夹（dropCell 可选：弹层拖出落格）；实际发生移动时返回撤销记录。 */
  const moveOutOfFolder = (folderId: string, item: CustomShortcut, dropCell?: ShortcutCell): ShortcutsOp | null => {
    const cfg = loadWidgetConfig(instanceId);
    const cur = loadShortcutFolders(cfg);
    if (!cur.some((f) => f.id === folderId && f.childIds.includes(item.id))) return null;
    const pos = loadShortcutPositions(cfg);
    const prevCell = pos[item.id];
    // P2-2：占用基线现读现算（不用渲染期 layoutCells——并发写未重渲时会被旧表覆写）。
    const taken = liveLayout(cfg);
    const cell = dropCell
      ? nextFreeCell(taken, columns, dropCell)
      : prevCell && ![...taken.values()].some((c) => c.x === prevCell.x && c.y === prevCell.y)
        ? prevCell
        : nextFreeCell(taken, columns);
    update({
      shortcutFolders: cur.map((f) =>
        f.id === folderId ? { ...f, childIds: f.childIds.filter((id) => id !== item.id) } : f
      ),
      positions: { ...pos, [item.id]: cell }
    });
    return pushOp({
      label: tr("移出文件夹"),
      undo: () => {
        const now = loadWidgetConfig(instanceId);
        const nowPos = loadShortcutPositions(now);
        update({
          shortcutFolders: loadShortcutFolders(now).map((f) =>
            f.id === folderId && !f.childIds.includes(item.id) ? { ...f, childIds: [...f.childIds, item.id] } : f
          ),
          positions: prevCell
            ? { ...nowPos, [item.id]: prevCell }
            : Object.fromEntries(Object.entries(nowPos).filter(([id]) => id !== item.id))
        });
      },
      redo: () => {
        const now = loadWidgetConfig(instanceId);
        update({
          shortcutFolders: loadShortcutFolders(now).map((f) =>
            f.id === folderId ? { ...f, childIds: f.childIds.filter((id) => id !== item.id) } : f
          ),
          positions: { ...loadShortcutPositions(now), [item.id]: cell }
        });
      }
    });
  };
  const renameFolder = async (folder: ShortcutFolder) => {
    const label = await promptDialog({ title: tr("重命名文件夹"), initialValue: folder.label });
    const next = label?.trim();
    if (!next || next === folder.label) return;
    const prev = folder.label;
    update({
      shortcutFolders: loadShortcutFolders(loadWidgetConfig(instanceId)).map((f) =>
        f.id === folder.id ? { ...f, label: next } : f
      )
    });
    pushOp({
      label: tr("重命名文件夹"),
      undo: () => {
        update({
          shortcutFolders: loadShortcutFolders(loadWidgetConfig(instanceId)).map((f) =>
            f.id === folder.id ? { ...f, label: prev } : f
          )
        });
      },
      redo: () => {
        update({
          shortcutFolders: loadShortcutFolders(loadWidgetConfig(instanceId)).map((f) =>
            f.id === folder.id ? { ...f, label: next } : f
          )
        });
      }
    });
  };
  const removeFolder = async (folder: ShortcutFolder) => {
    if (
      !(await confirmDialog({
        title: tr("移除文件夹"),
        message: tr("文件夹将删除，里面的快捷方式移回外面。"),
        confirmLabel: tr("移除"),
        danger: true
      }))
    )
      return;
    // 磁贴先播退场动画，播完再落删（成员回画布在 commit 内一次完成）。
    beginTileExit([folder.id], () => {
      const cfg = loadWidgetConfig(instanceId);
      const cur = loadShortcutFolders(cfg);
      const target = cur.find((f) => f.id === folder.id);
      if (!target) return;
      const kids = target.childIds.map((id) => customById.get(id)).filter((x): x is CustomShortcut => !!x);
      const pos = loadShortcutPositions(cfg);
      // 逆补丁要恢复的旧格位：文件夹 + 每个成员的原存格（可能本就没有）。
      const prevCells = new Map<string, ShortcutCell | undefined>([
        [target.id, pos[target.id]],
        ...kids.map((k) => [k.id, pos[k.id]] as const)
      ]);
      const nextPos = { ...pos };
      delete nextPos[target.id];
      // 成员回画布：优先回各自原格（空着才用），否则依次落到第一个空格。
      const taken = liveLayout(cfg);
      taken.delete(target.id);
      for (const k of kids) {
        const stored = nextPos[k.id];
        const cell =
          stored && ![...taken.values()].some((c) => c.x === stored.x && c.y === stored.y)
            ? stored
            : nextFreeCell(taken, columns);
        nextPos[k.id] = cell;
        taken.set(k.id, cell);
      }
      update({ shortcutFolders: cur.filter((f) => f.id !== target.id), positions: nextPos });
      pushOp({
        label: tr("移除文件夹"),
        undo: () => {
          const now = loadWidgetConfig(instanceId);
          const nowPos = { ...loadShortcutPositions(now) };
          for (const [id, cell] of prevCells) {
            if (cell) nowPos[id] = cell;
            else delete nowPos[id];
          }
          update({ shortcutFolders: [...loadShortcutFolders(now), target], positions: nowPos });
        },
        redo: () => {
          // 对当前配置重演同语义移除（成员回画布格位现算）。
          const now = loadWidgetConfig(instanceId);
          const nowFolders = loadShortcutFolders(now);
          const t = nowFolders.find((f) => f.id === target.id);
          if (!t) return;
          const nowPos = { ...loadShortcutPositions(now) };
          delete nowPos[t.id];
          // P2-2：格位现读现算（不用渲染期 layoutCells）。
          const takenNow = liveLayout(now);
          takenNow.delete(t.id);
          const members = t.childIds.map((id) => customById.get(id)).filter((x): x is CustomShortcut => !!x);
          for (const k of members) {
            const stored = nowPos[k.id];
            const cell =
              stored && ![...takenNow.values()].some((c) => c.x === stored.x && c.y === stored.y)
                ? stored
                : nextFreeCell(takenNow, columns);
            nowPos[k.id] = cell;
            takenNow.set(k.id, cell);
          }
          update({ shortcutFolders: nowFolders.filter((f) => f.id !== t.id), positions: nowPos });
        }
      });
    });
  };

  /** 弹层内拖拽重排提交：完整 childIds 覆写（一条 undo 记录）。 */
  const reorderFolderChildren = (folderId: string, childIds: string[]) => {
    const cur = loadShortcutFolders(loadWidgetConfig(instanceId));
    const target = cur.find((f) => f.id === folderId);
    if (!target) return;
    const prev = target.childIds;
    if (prev.join("\u{1}") === childIds.join("\u{1}")) return;
    update({ shortcutFolders: cur.map((f) => (f.id === folderId ? { ...f, childIds } : f)) });
    pushOp({
      label: tr("调整顺序"),
      undo: () => {
        update({
          shortcutFolders: loadShortcutFolders(loadWidgetConfig(instanceId)).map((f) =>
            f.id === folderId ? { ...f, childIds: prev } : f
          )
        });
      },
      redo: () => {
        update({
          shortcutFolders: loadShortcutFolders(loadWidgetConfig(instanceId)).map((f) =>
            f.id === folderId ? { ...f, childIds } : f
          )
        });
      }
    });
  };

  /** 弹层展示排序（folder.sort 偏好，非内容操作、不入撤销栈）。 */
  const setFolderSort = (folderId: string, mode: SfSortMode) => {
    const cur = loadShortcutFolders(loadWidgetConfig(instanceId));
    if (!cur.some((f) => f.id === folderId)) return;
    update({
      shortcutFolders: cur.map((f) =>
        f.id === folderId ? { ...f, ...(mode === "free" ? { sort: undefined } : { sort: mode }) } : f
      )
    });
  };

  /** 弹层条目拖出松手：落到画布格位 = 带格位移出；落到其它文件夹 = 跨文件夹
      移动（一条合成操作）；无有效落点 = 取消。 */
  const dropOutsideFolder = (folder: ShortcutFolder, item: CustomShortcut, target: SfDropTarget | null) => {
    if (!target) return;
    if (target.kind === "canvas") {
      /* F3-03：toast 的「撤销」撤自己那条记录，不是栈顶。 */
      const op = moveOutOfFolder(folder.id, item, target.cell);
      if (!op) return;
      pushAppToast(tr("已移出文件夹"), item.label, "info", {
        action: { label: tr("撤销"), run: () => undoOp(op) }
      });
      return;
    }
    if (target.folderId === folder.id) return;
    const cur = loadShortcutFolders(loadWidgetConfig(instanceId));
    const to = cur.find((f) => f.id === target.folderId);
    if (!to || to.childIds.includes(item.id)) return;
    const applyMove = (folders: ShortcutFolder[]): ShortcutFolder[] =>
      folders.map((f) => {
        if (f.id === folder.id && f.childIds.includes(item.id))
          return { ...f, childIds: f.childIds.filter((id) => id !== item.id) };
        if (f.id === to.id) return { ...f, childIds: [...f.childIds, item.id] };
        return f;
      });
    update({ shortcutFolders: applyMove(cur) });
    const op = pushOp({
      label: tr("移入文件夹"),
      undo: () => {
        const now = loadShortcutFolders(loadWidgetConfig(instanceId));
        update({
          shortcutFolders: now.map((f) => {
            if (f.id === folder.id && !f.childIds.includes(item.id))
              return { ...f, childIds: [...f.childIds, item.id] };
            if (f.id === to.id) return { ...f, childIds: f.childIds.filter((id) => id !== item.id) };
            return f;
          })
        });
      },
      redo: () => {
        update({ shortcutFolders: applyMove(loadShortcutFolders(loadWidgetConfig(instanceId))) });
      }
    });
    pushAppToast(tr("已移入文件夹"), to.label, "info", {
      action: { label: tr("撤销"), run: () => undoOp(op) }
    });
  };

  /**/
  const [sfPopup, setSfPopup] = useState<{ folderId: string; anchor: PopoverAnchor } | null>(null);
  const sfOpenMode: SfOpenMode = config.sfolderOpenMode;
  const openSfPopup = (folder: ShortcutFolder, rect: DOMRect) => {
    const anchor = sfAnchorFromRect(rect);
    setSfPopup((cur) => (cur && cur.folderId === folder.id ? null : { folderId: folder.id, anchor }));
  };
  const sfFolder = sfPopup ? folders.find((f) => f.id === sfPopup.folderId) : undefined;

  /* hover 模式三定时器：意图（磁贴上悬停 90ms 才开）与宽限（离开 200ms 才收，
     期间重进取消）。弹层侧 pointerenter/leave 经 onHoverEnter/Leave 汇入。 */
  const hoverIntentRef = useRef<number | null>(null);
  const graceTimerRef = useRef<number | null>(null);
  const cancelHoverIntent = () => {
    if (hoverIntentRef.current != null) {
      window.clearTimeout(hoverIntentRef.current);
      hoverIntentRef.current = null;
    }
  };
  const cancelGraceClose = useCallback(() => {
    if (graceTimerRef.current != null) {
      window.clearTimeout(graceTimerRef.current);
      graceTimerRef.current = null;
    }
  }, []);
  const scheduleGraceClose = useCallback(() => {
    if (sfOpenMode !== "hover") return;
    cancelGraceClose();
    graceTimerRef.current = window.setTimeout(() => setSfPopup(null), 200);
  }, [sfOpenMode, cancelGraceClose]);
  useEffect(
    () => () => {
      cancelHoverIntent();
      cancelGraceClose();
    },
    [cancelGraceClose]
  );
  const tilePointerEnter = (folder: ShortcutFolder) => {
    /* P2-21（FW1-12 只修了点击/Enter）：hover 模式下 A 的弹层已展开时，滑到 B
       此前被 `|| sfPopup` 整条吞掉（A 的 leave 又在 200ms 后关掉弹层）——
       最自然的「沿磁贴滑过去看另一个文件夹」失效，必须移出再移入。现在只有
       「指向的就是当前已展开的文件夹」才跳过，其余直接切换到新文件夹。 */
    if (sfOpenMode !== "hover") return;
    if (sfPopup?.folderId === folder.id) return;
    cancelGraceClose();
    cancelHoverIntent();
    const el = folderTileRefs.current.get(folder.id);
    if (!el) return;
    const r = el.getBoundingClientRect();
    if (sfPopup) {
      // 已有弹层：立即切换（不再等 90ms 意图延迟，避免两段动画叠加）。
      openSfPopup(folder, r);
      return;
    }
    if (hoverIntentRef.current != null) return;
    hoverIntentRef.current = window.setTimeout(() => {
      hoverIntentRef.current = null;
      const node = folderTileRefs.current.get(folder.id);
      if (!node) return;
      openSfPopup(folder, node.getBoundingClientRect());
    }, 90);
  };
  const tilePointerLeave = (folder: ShortcutFolder) => {
    if (sfOpenMode !== "hover") return;
    cancelHoverIntent();
    if (sfPopup?.folderId === folder.id) scheduleGraceClose();
  };

  /* ---- 弹层拖出/OS 拖入的画布命中测试：文件夹磁贴优先，其次内容区格位。
          供 ShortcutFolderPopup 的拖出落点与 OS drop 直入文件夹共用。 ---- */
  const folderTileRefs = useRef(new Map<string, HTMLElement>());
  const [outDrag, setOutDrag] = useState<SfDropTarget | null>(null);
  const [osFolderHover, setOsFolderHover] = useState<string | null>(null);
  /* 网格磁贴删除退场：确认后先挂 is-closing 播缩小淡出（w-card-exit 语言），
     240ms 播完再真正落删，网格不再「图标瞬消突然补位」。 */
  const [removingIds, setRemovingIds] = useState<ReadonlySet<string>>(() => new Set());
  const removingTimerRef = useRef(0);
  /** 待提交的退场批次：240ms 内连续两次删除时，后一次调用会重置计时器——
      commit 若只挂在 timer 上，前一批的删除会被静默丢弃（确认了却复活）。
      批次排队，计时器到点统一清状态并依次提交。 */
  const pendingExitsRef = useRef<Array<{ ids: string[]; commit: () => void }>>([]);
  const beginTileExit = useCallback((ids: string[], commit: () => void) => {
    pendingExitsRef.current.push({ ids: [...ids], commit });
    setRemovingIds((prev) => {
      const next = new Set(prev);
      for (const id of ids) next.add(id);
      return next;
    });
    window.clearTimeout(removingTimerRef.current);
    removingTimerRef.current = window.setTimeout(() => {
      const batch = pendingExitsRef.current;
      pendingExitsRef.current = [];
      setRemovingIds((prev) => {
        const next = new Set(prev);
        for (const b of batch) for (const id of b.ids) next.delete(id);
        return next;
      });
      for (const b of batch) b.commit();
    }, 240);
  }, []);
  const onDropTargetMove = useCallback((t: SfDropTarget | null) => setOutDrag(t), []);
  const hitTestCanvas = (x: number, y: number): SfDropTarget | null => {
    const rect = boardRef.current?.getBoundingClientRect();
    if (!rect) return null;
    for (const [id, el] of folderTileRefs.current) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return { kind: "folder", folderId: id };
    }
    if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) return null;
    /* U-2：x/y 是 gBCR 视觉坐标，cellW/CELL_H/CELL_GAP 是布局单位——先除回
       uiZoom 再算格位，否则缩放 ≠100% 时 OS 拖放与文件夹拖出整体偏移。 */
    const z = uiZoom();
    const lx = (x - rect.left) / z;
    const ly = (y - rect.top) / z;
    return {
      kind: "canvas",
      cell: {
        x: Math.min(columns - 1, Math.max(0, Math.floor(lx / (cellW + CELL_GAP)))),
        y: Math.max(0, Math.floor(ly / (CELL_H + CELL_GAP)))
      }
    };
  };

  /** 渲染期布局（P2-2：算法抽到 shared.computeLayoutCells，与写路径 liveLayout
      共用同一实现）；两阶段分配语义见 shared 内注释。 */
  const layoutCells = useMemo(
    () =>
      computeLayoutCells(
        entries.map((e) => e.id),
        positions,
        columns
      ),
    [entries, positions, columns]
  );

  /* ---- 列数变更回流（2026-10-28）----
     存量格位是按旧列宽存的：把「每行列数」从 2 调到 3/4 时，格子变窄了，但
     每个条目的 x 仍停在 0/1，肉眼看到的永远是两列。这里在**配置列数**变化后按
     当前视觉顺序（先上后下、先左后右）行优先重排一次并写回 positions。
     回流只认配置列数、不认当帧卡宽：同一实例会在画布小卡 / 悬浮球展开面板 /
     杂物详情等不同宽度里渲染，若按当帧宽度回流，打开一次大面板就会把画布
     布局改写、关闭后再改回来（来回抖动）。宽度收窄只让 computeLayoutCells 在
     内存里临时归位，不动存储。文件夹成员不在可见 entries 里，保留原格位。 */
  const layoutColsStored = config.layoutCols;
  const layoutColsKnown =
    layoutColsStored > 0
      ? layoutColsStored
      : occupiedColumns(
          entries.map((e) => e.id),
          positions
        );
  useEffect(() => {
    if (layoutColsKnown === configuredColumns) return;
    /* 空板不写标记：此时没有可排序的格位，写 layoutCols 反而会让后续导入/拖入
       的旧两列布局被误判成「已回流过」而跳过重排。 */
    if (entries.length === 0) return;
    const ordered = [...entries].sort((a, b) => {
      const ca = layoutCells.get(a.id);
      const cb = layoutCells.get(b.id);
      return (ca?.y ?? 0) - (cb?.y ?? 0) || (ca?.x ?? 0) - (cb?.x ?? 0);
    });
    const cfg = loadWidgetConfig(instanceId);
    const curPositions = loadShortcutPositions(cfg);
    const rowMajor = rowMajorPositions(
      ordered.map((e) => e.id),
      configuredColumns
    );
    const nextPositions = { ...curPositions };
    let moved = false;
    for (const [id, cell] of Object.entries(rowMajor)) {
      const old = curPositions[id];
      if (!old || old.x !== cell.x || old.y !== cell.y) {
        nextPositions[id] = cell;
        moved = true;
      }
    }
    update({ ...(moved ? { positions: nextPositions } : {}), layoutCols: configuredColumns });
    /* 回流幂等（写入 layoutCols 后下一轮 layoutColsKnown === configuredColumns
       立即返回）；entries / layoutCells 仅作排序基线，其变化不会产生额外写入。 */
  }, [configuredColumns, layoutColsKnown, entries, layoutCells, instanceId, update]);

  /** 当前占用的最大行（拖动落格的纵向钳制：不许把图标拖出已用区域之外）。 */
  const maxRow = useMemo(() => {
    let mr = 0;
    for (const c of layoutCells.values()) mr = Math.max(mr, c.y);
    return mr;
  }, [layoutCells]);

  /* ---- 图板动效编排（Launchpad 参考稿落地）：三段窗口各管一段动效，互不重叠。
          ① is-entering：挂载后一小段窗口内逐枚按格位序位错峰入场（下方 10px、
             0.9 倍抬起）。窗口外摘除——拖拽重排会移动 DOM 节点使 CSS 动画重放，
             常驻会让每次重排全网格闪一遍（与 sfolder 弹层的 is-entering 同一处置）。
          ② is-new：挂载后才出现的条目弹入一次（拖入文件 / 新建文件夹 / 撤销
             回滚都走它）；首帧条目交给 ① 的错峰，二者互斥。
          ③ is-relayout：条目集合或格位变化后的短窗口内给 left/top 挂过渡，删除
             留下的空位由邻居滑移补上（否则图标瞬移）。拖拽松手落格要跳过本窗口
             ——松手瞬间的位置已由 transform 呈现，再叠 left/top 过渡会先弹回
             原格再滑过去。 ---- */
  const [entering, setEntering] = useState(true);
  useEffect(() => {
    // 窗口 = 单枚时长 + 最长序位延迟 + 余量；随「设置 → 动效」速度档缩放。
    const t = window.setTimeout(
      () => setEntering(false),
      animDurations().fxMs + TILE_STAGGER_MS * TILE_STAGGER_MAX + 60
    );
    return () => window.clearTimeout(t);
  }, []);

  const [freshIds, setFreshIds] = useState<ReadonlySet<string>>(() => new Set());
  const freshTimerRef = useRef(0);
  const entryIdsSig = entries.map((e) => e.id).join("|");
  const seenIdsRef = useRef<ReadonlySet<string> | null>(null);
  useEffect(() => {
    const ids = new Set(entryIdsSig ? entryIdsSig.split("|") : []);
    const prev = seenIdsRef.current;
    seenIdsRef.current = ids;
    if (!prev) return; // 首帧：交给 ① 的错峰入场
    const added = [...ids].filter((id) => !prev.has(id));
    if (added.length === 0) return;
    setFreshIds(new Set(added));
    window.clearTimeout(freshTimerRef.current);
    freshTimerRef.current = window.setTimeout(() => setFreshIds(new Set()), animDurations().fxMs + 120);
  }, [entryIdsSig]);
  useEffect(() => () => window.clearTimeout(freshTimerRef.current), []);

  const [relayout, setRelayout] = useState(false);
  const skipRelayoutRef = useRef(false);
  const relayTimerRef = useRef(0);
  /** 布局签名：条目集合 + 各自格位。拖动预演不入签名（拖动期有自己的跟手与
      交换过渡），窗口 resize（cellW 变化）也不入——那一路该跟手不该滑移。 */
  const layoutSig = useMemo(
    () =>
      entries
        .map((e) => {
          const c = layoutCells.get(e.id);
          return `${e.id}:${c ? `${c.x},${c.y}` : "-"}`;
        })
        .join("|"),
    [entries, layoutCells]
  );
  const layoutSigRef = useRef(layoutSig);
  useLayoutEffect(() => {
    if (layoutSig === layoutSigRef.current) return;
    layoutSigRef.current = layoutSig;
    if (skipRelayoutRef.current) {
      skipRelayoutRef.current = false;
      return;
    }
    /* useLayoutEffect 而非 useEffect：窗口类必须在同一帧落定，否则 left/top
       已经改完才开始挂过渡，滑移不会发生（补位仍是瞬移）。 */
    setRelayout(true);
    window.clearTimeout(relayTimerRef.current);
    relayTimerRef.current = window.setTimeout(() => setRelayout(false), animDurations().spatialFastMs + 60);
  }, [layoutSig]);
  useEffect(() => () => window.clearTimeout(relayTimerRef.current), []);

  const addCustom = (items: CustomShortcut[], dropCell?: ShortcutCell) => {
    // 写前现读权威副本：drop 的 classify 是异步的，回来后渲染闭包里的
    // config/positions 可能已落后（watch 标缺失、并发的其它写入），
    // 拿旧闭包当基底会覆盖丢失——与组件其它写路径同一模式。
    const cfg = loadWidgetConfig(instanceId);
    const list = loadCustomShortcuts(cfg);
    // P3（画布直拖不去重）：拖进文件夹的路径有 byNorm 去重，画布直落没有
    // ——同一文件拖两次出两条。同款归一比对：已存在的跳过（位置不动）。
    const byNorm = new Map(list.map((s) => [normShortcutPath(s.path), s]));
    const fresh = items.filter((it) => !byNorm.has(normShortcutPath(it.path)));
    if (fresh.length === 0) return;
    // 以完整布局为占用基线（P2-2：现读现算，含并发写未重渲的最新条目）：
    // 新条目排在现有条目之后，不与它们叠格。
    const taken = liveLayout(cfg);
    const nextPositions = { ...loadShortcutPositions(cfg) };
    let cursor = dropCell;
    for (const it of fresh) {
      const cell = nextFreeCell(taken, columns, cursor);
      taken.set(it.id, cell);
      nextPositions[it.id] = cell;
      cursor = cell.x + 1 < columns ? { x: cell.x + 1, y: cell.y } : { x: 0, y: cell.y + 1 };
    }
    update({ customShortcuts: [...list, ...fresh], positions: nextPositions });
    /* 拖入新增入撤销栈（undo = 撤条目与格位，redo 原样补回）：行级按 id
       增删，与后续并发的其他改动天然可组合；redo 的格位若已被后来者占用，
       由 layoutCells 撞车降级在渲染期化解。 */
    const freshIds = new Set(fresh.map((it) => it.id));
    pushOp({
      label: tr("添加快捷方式"),
      undo: () => {
        const now = loadWidgetConfig(instanceId);
        const nowPos = loadShortcutPositions(now);
        update({
          customShortcuts: loadCustomShortcuts(now).filter((x) => !freshIds.has(x.id)),
          positions: Object.fromEntries(Object.entries(nowPos).filter(([id]) => !freshIds.has(id)))
        });
      },
      redo: () => {
        const now = loadWidgetConfig(instanceId);
        const known = new Set(loadCustomShortcuts(now).map((x) => x.id));
        const add = fresh.filter((x) => !known.has(x.id));
        update({
          customShortcuts: [...loadCustomShortcuts(now), ...add],
          positions: {
            ...loadShortcutPositions(now),
            ...Object.fromEntries(add.map((it) => [it.id, nextPositions[it.id]]))
          }
        });
      }
    });
  };

  /* ---- 自由拖动：pointer 捕获，位移 >4px 视为移动，松手吸附落格；
          落到已占用格 = 与占用者交换（互斥，拖动期 previewCells 实时预演）；
          落到文件夹磁贴 = 收进文件夹（拖动期被拖条目压在磁贴上预演）。
          二.4 rAF 合帧 + CSS 变量直写（GroupCard 同范式）：逐帧像素位移写
          --drag-dx/--drag-dy（合成器 transform，不重渲整树），setState 只在
          「过阈值起拖 / 吸附目标格变化」这两个结构性时刻发生（预演交换与
          占位框跟着走）。 ---- */
  const dragRef = useRef<{
    id: string;
    pointerId: number;
    startX: number;
    startY: number;
    origCell: ShortcutCell;
    moved: boolean;
    /** 最新位移（rAF 回调与松手共用，避免依赖 React 状态时序）。 */
    dx: number;
    dy: number;
    /** 上次发布的吸附格（格没变就不重渲）。 */
    lastCell: ShortcutCell;
    /** 被拖条目元素（CSS 变量直写的落点）。 */
    el: HTMLDivElement;
  } | null>(null);
  const dragRafRef = useRef(0);
  const clearDragVars = (el: HTMLElement | null) => {
    if (!el) return;
    el.style.removeProperty("--drag-dx");
    el.style.removeProperty("--drag-dy");
  };
  /** 刚完成一次拖拽：随后的合成 click 不再触发打开（见 onItemUp）。 */
  const suppressClickRef = useRef(false);
  const [drag, setDrag] = useState<{ id: string; dx: number; dy: number; cell: ShortcutCell; moved: boolean } | null>(
    null
  );
  /* 卸载兜底：在途拖拽会话的 rAF 与元素变量不能带到下一次挂载。 */
  useEffect(
    () => () => {
      if (dragRafRef.current) window.cancelAnimationFrame(dragRafRef.current);
      clearDragVars(dragRef.current?.el ?? null);
    },
    []
  );

  /** 拖动中的互斥预演：目标格已有条目时，把它实时挪到被拖条目的原格
      （两枚互换的落位在拖动期即可见，松手一次性落盘，见 onItemUp）。
      目标是文件夹磁贴时磁贴不动——被拖条目直接压上去，暗示"收进"。 */
  const previewCells = useMemo(() => {
    if (!drag || !drag.moved) return layoutCells;
    const origCell = layoutCells.get(drag.id);
    if (!origCell) return layoutCells;
    const occupant = [...layoutCells.entries()].find(
      ([id, c]) => id !== drag.id && c.x === drag.cell.x && c.y === drag.cell.y
    );
    if (!occupant) return layoutCells;
    const m = new Map(layoutCells);
    m.set(drag.id, drag.cell);
    /* P3-11：预演条件与落点（onItemUp）完全对齐——只有「自定义 → 文件夹」
       才是不移动对家的「收进」；folder→folder 等其余组合都按交换预演
       （此前文件夹被叠放预览、松手却交换，预演与落点不一致）。 */
    const intoFolder = entryById.get(occupant[0])?.kind === "sfolder" && entryById.get(drag.id)?.kind === "custom";
    if (!intoFolder) m.set(occupant[0], origCell);
    return m;
  }, [drag, layoutCells, entryById]);

  const snapCell = (orig: ShortcutCell, dx: number, dy: number): ShortcutCell => {
    const stepX = cellW + CELL_GAP;
    const stepY = CELL_H + CELL_GAP;
    return {
      // 双向钳制：越出网格右缘 / 已用区域下缘的落点会把图标停在可视区外，抓不回来。
      x: Math.min(columns - 1, Math.max(0, Math.round((orig.x * stepX + dx) / stepX))),
      y: Math.min(maxRow, Math.max(0, Math.round((orig.y * stepY + dy) / stepY)))
    };
  };

  const onItemDown = (entry: ShortcutEntry, cell: ShortcutCell, e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    /* P3-9：入场动画运行期 CSS 动画优先级高于元素自身样式——动画仍占着
       `scale`（sf-tile-pop 弹入 / sf-tile-in 抬起），挂载后 0.2s 内起拖会被
       它压住抬升态。起拖点取消本元素的入场动画即可（均无 forwards 填充，
       cancel 回自然样式无闪跳；jsdom 无 getAnimations 时守卫跳过）。 */
    const el = e.currentTarget;
    if (typeof el.getAnimations === "function") {
      for (const a of el.getAnimations()) {
        const name = (a as CSSAnimation).animationName;
        if (name === "sf-tile-in" || name === "sf-tile-pop" || name === "rb-tile-in") a.cancel();
      }
    }
    e.stopPropagation();
    dragRef.current = {
      id: entry.id,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      origCell: cell,
      moved: false,
      dx: 0,
      dy: 0,
      lastCell: cell,
      el: e.currentTarget
    };
    e.currentTarget.setPointerCapture(e.pointerId);
    setDrag({ id: entry.id, dx: 0, dy: 0, cell, moved: false });
  };
  const onItemMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d || e.pointerId !== d.pointerId) return;
    const dx = e.clientX - d.startX;
    const dy = e.clientY - d.startY;
    if (!d.moved && Math.hypot(dx, dy) < 4) return;
    const firstMove = !d.moved;
    d.moved = true;
    d.dx = dx;
    d.dy = dy;
    const cell = snapCell(d.origCell, dx, dy);
    const cellChanged = cell.x !== d.lastCell.x || cell.y !== d.lastCell.y;
    // 结构性时刻才 setState（起拖亮态 / 吸附格变化驱动预演与占位框）；
    // 逐帧位移由 rAF 写 CSS 变量承担，不再每个 pointermove 重渲整树。
    if (firstMove || cellChanged) {
      d.lastCell = cell;
      setDrag({ id: d.id, dx, dy, cell, moved: true });
    }
    if (dragRafRef.current) return;
    dragRafRef.current = window.requestAnimationFrame(() => {
      dragRafRef.current = 0;
      const cur = dragRef.current;
      if (!cur || !cur.moved) return;
      cur.el.style.setProperty("--drag-dx", `${cur.dx}px`);
      cur.el.style.setProperty("--drag-dy", `${cur.dy}px`);
    });
  };
  const onItemUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d || e.pointerId !== d.pointerId) return;
    dragRef.current = null;
    if (dragRafRef.current) {
      window.cancelAnimationFrame(dragRafRef.current);
      dragRafRef.current = 0;
    }
    clearDragVars(d.el);
    const dx = e.clientX - d.startX;
    const dy = e.clientY - d.startY;
    const wasDrag = d.moved && Math.hypot(dx, dy) >= 4;
    setDrag(null);
    if (!wasDrag) return; // 纯点击：交给 onClick 打开
    // 指针捕获元素松手后浏览器会紧接着派发一次 click：拖拽后压住它，否则
    // 每次重排图标都会顺带打开对应文件/文件夹/链接。click 在同一任务内同步
    // 到达，宏任务里复位。
    suppressClickRef.current = true;
    window.setTimeout(() => {
      suppressClickRef.current = false;
    }, 0);
    const cell = snapCell(d.origCell, dx, dy);
    if (cell.x === d.origCell.x && cell.y === d.origCell.y) return;
    /* P2-2：拖动窗口内可能有并发写（watch 标缺失 / undo 回放等）尚未重渲，
       占用基线与对家判定都从权威配置现读现算，不再用渲染期闭包（旧整表
       覆写会丢失那笔改动）。 */
    const cfg = loadWidgetConfig(instanceId);
    const occ = liveLayout(cfg);
    const occupantId = [...occ.entries()].find(([id, c]) => id !== d.id && c.x === cell.x && c.y === cell.y)?.[0];
    const freshCustom = loadCustomShortcuts(cfg);
    // 落到文件夹磁贴 = 收进文件夹（条目从网格消失；格位保留供移出还原）。
    const occupantIsFolder = !!occupantId && loadShortcutFolders(cfg).some((f) => f.id === occupantId);
    if (occupantIsFolder && freshCustom.some((s) => s.id === d.id)) {
      const op = moveIntoFolder(d.id, occupantId!);
      if (op) {
        const moved = freshCustom.find((s) => s.id === d.id);
        pushAppToast(tr("已移入文件夹"), moved?.label ?? "", "info", {
          action: { label: tr("撤销"), run: () => undoOp(op) }
        });
      }
      return;
    }
    // 互斥落格：目标格已有条目则与它交换（与拖动期 previewCells 预演一致），
    // 不再允许两枚图标叠在同一格。交换双方都显式写入 positions。
    // 落格这一笔跳过 ③ 的补位滑移窗口：被拖条目的位移已由 transform 呈现过。
    skipRelayoutRef.current = true;
    const nextPositions = { ...loadShortcutPositions(cfg), [d.id]: cell };
    if (occupantId) nextPositions[occupantId] = d.origCell;
    update({ positions: nextPositions });
    /* 格位调整入撤销栈（补齐与文件夹操作的一致性）：undo/redo 现读权威
       positions 后只改本组 id，其余条目的后续移动不受影响；冲突格由
       layoutCells 的撞车降级在渲染期自然化解。 */
    pushOp({
      label: tr("调整位置"),
      undo: () => {
        const nowPos = { ...loadShortcutPositions(loadWidgetConfig(instanceId)) };
        nowPos[d.id] = d.origCell;
        if (occupantId) nowPos[occupantId] = cell;
        update({ positions: nowPos });
      },
      redo: () => {
        const nowPos = { ...loadShortcutPositions(loadWidgetConfig(instanceId)) };
        nowPos[d.id] = cell;
        if (occupantId) nowPos[occupantId] = d.origCell;
        update({ positions: nowPos });
      }
    });
  };

  const cellOf = (entry: ShortcutEntry): ShortcutCell => {
    const c = previewCells.get(entry.id);
    return c ?? nextFreeCell(previewCells, columns);
  };

  /**/
  const [osHover, setOsHover] = useState(false);
  /* P3-10：板面矩形会话级缓存——over 逐事件重测 getBoundingClientRect 属重复
     布局读取（钩子已保证 enter 时才同步几何）。leave/drop 置空，下一会话重测。 */
  const osRectRef = useRef<DOMRect | null>(null);
  useOsFileDrop((ev) => {
    // 拖拽离开窗口（不投放）：清掉高亮，防滞留（P2，leave 此前被钩子吞掉）。
    if (ev.type === "leave") {
      osRectRef.current = null;
      setOsHover(false);
      setOsFolderHover(null);
      return;
    }
    const rect = (osRectRef.current ??= boardRef.current?.getBoundingClientRect() ?? null);
    if (!rect) return;
    const inside = ev.x >= rect.left && ev.x <= rect.right && ev.y >= rect.top && ev.y <= rect.bottom;
    if (!inside) {
      setOsHover(false);
      setOsFolderHover(null);
      return;
    }
    if (ev.type === "drop") {
      osRectRef.current = null;
      setOsHover(false);
      const target = hitTestCanvas(ev.x, ev.y);
      setOsFolderHover(null);
      if (!isTauri() || ev.paths.length === 0) return;
      // P2-1：classify 限并发 4（保持落点顺序与 Promise.all 一致）。
      void mapLimit(ev.paths, 4, (path) =>
        // .lnk/.url 已由后端解析成目标路径（r.path）：桌面快捷方式被删后
        // 入口仍可用；目标是文件夹时 kind 归位 folder。
        invoke<PathKind>("classify_path", { path })
          .then((r): CustomShortcut | null => ({
            id: crypto.randomUUID(),
            label: r.label,
            path: r.path ?? path,
            kind: normalizeKind(r.kind, "file")
          }))
          .catch(() => null)
      ).then((results) => {
        const items = results.filter((r): r is CustomShortcut => r !== null);
        if (items.length === 0) return;
        if (target?.kind === "folder") addCustomsToFolder(items, target.folderId);
        else addCustom(items, target?.kind === "canvas" ? target.cell : undefined);
      });
    } else {
      setOsHover(true);
      const hit = hitTestCanvas(ev.x, ev.y);
      setOsFolderHover(hit?.kind === "folder" ? hit.folderId : null);
    }
  });

  /** OS 拖放直接落进文件夹磁贴：新条目入列即入夹，画布已有条目原地移入
      （在其它文件夹里的先剔除旧归属）；整批合成一条撤销记录。 */
  const addCustomsToFolder = (items: CustomShortcut[], folderId: string) => {
    const cfg = loadWidgetConfig(instanceId);
    const curList = loadCustomShortcuts(cfg);
    const curFolders = loadShortcutFolders(cfg);
    const target = curFolders.find((f) => f.id === folderId);
    if (!target) return;
    const byNorm = new Map(curList.map((x) => [normShortcutPath(x.path), x]));
    const fresh: CustomShortcut[] = [];
    const movedIds: string[] = [];
    for (const it of items) {
      const exist = byNorm.get(normShortcutPath(it.path));
      if (exist) {
        /* N1：已在目标夹内的条目跳过——此前无守卫会「先剔后追加」把它挤到
           childIds 末尾，等值短路失效，多出无实义的排序写与假撤销项。
           （对照 dropOutsideFolder 的同类守卫。） */
        if (!target.childIds.includes(exist.id) && !movedIds.includes(exist.id)) movedIds.push(exist.id);
      } else {
        fresh.push(it);
      }
    }
    const freshIds = fresh.map((it) => it.id);
    // 应用函数（redo 复用）：先剔除 movedIds 的旧归属，再并入目标文件夹。
    const applyFolders = (folders: ShortcutFolder[]): ShortcutFolder[] =>
      folders
        .map((f) => ({ ...f, childIds: f.childIds.filter((id) => !movedIds.includes(id)) }))
        .map((f) =>
          f.id === folderId ? { ...f, childIds: Array.from(new Set([...f.childIds, ...movedIds, ...freshIds])) } : f
        );
    const nextFolders = applyFolders(curFolders);
    if (fresh.length === 0 && JSON.stringify(nextFolders) === JSON.stringify(curFolders)) return;
    // 撤销要恢复的全部文件夹形状（目标 + 被剔除成员的原属文件夹）。
    const touched = new Set(curFolders.filter((f) => f.childIds.some((id) => movedIds.includes(id))).map((f) => f.id));
    touched.add(folderId);
    const prevShapes = curFolders.filter((f) => touched.has(f.id)).map((f) => ({ id: f.id, childIds: f.childIds }));
    update({
      customShortcuts: [...curList, ...fresh],
      shortcutFolders: nextFolders
    });
    const op = pushOp({
      label: tr("移入文件夹"),
      undo: () => {
        const now = loadWidgetConfig(instanceId);
        const nowList = loadCustomShortcuts(now);
        const restored = foldersWithShapes(loadShortcutFolders(now), prevShapes);
        update({
          customShortcuts: nowList.filter((x) => !freshIds.includes(x.id)),
          shortcutFolders: restored
        });
      },
      redo: () => {
        const now = loadWidgetConfig(instanceId);
        const nowList = loadCustomShortcuts(now);
        const known = new Set(nowList.map((x) => x.id));
        update({
          customShortcuts: [...nowList, ...fresh.filter((x) => !known.has(x.id))],
          shortcutFolders: applyFolders(loadShortcutFolders(now))
        });
      }
    });
    pushAppToast(tr("已移入文件夹"), target.label, "info", {
      action: { label: tr("撤销"), run: () => undoOp(op) }
    });
  };

  const iconFor = (s: CustomShortcut) => {
    const real = icons[s.path];
    if (real) return <img src={real} alt="" draggable={false} />;
    if (s.kind === "url") return <Link2 size={26} />;
    if (s.kind === "folder") return <FolderOpen size={26} />;
    return <FileText size={26} />;
  };

  /** 磁贴缩略图随 folder.sort：name 纯排序无 IO；time 需要目标 mtime——对
      time 排序的文件夹按成员签名批量拉一次（paths_mtimes，与弹层排序同一
      命令），此前磁贴恒为 free 序、弹层内却是排序后的，视觉不一致。 */
  const [tileMtimes, setTileMtimes] = useState<Record<string, number>>({});
  const timeFolders = useMemo(() => folders.filter((f) => f.sort === "time"), [folders]);
  const tileMtimeSig = timeFolders.map((f) => `${f.id}:${f.childIds.join("\u{1}")}`).join("\u{2}");
  useEffect(() => {
    if (!isTauri() || timeFolders.length === 0) return;
    const paths = [
      ...new Set(
        timeFolders.flatMap((f) => f.childIds.map((id) => customById.get(id)?.path).filter((p): p is string => !!p))
      )
    ];
    if (paths.length === 0) return;
    let cancelled = false;
    void invoke<number[]>("paths_mtimes", { paths })
      .then((arr) => {
        if (cancelled || !Array.isArray(arr)) return;
        setTileMtimes(Object.fromEntries(paths.map((p, i) => [p, arr[i] ?? 0])));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
    // 签名驱动：成员增删/换序才重拉；mtime 变化不追（磁贴预览容忍陈旧序）。
    // eslint-disable-next-line react-hooks/exhaustive-deps -- tileMtimeSig 成员签名驱动重拉；mtime 变化不追（磁贴预览容忍陈旧序）
  }, [tileMtimeSig]);

  /** 文件夹磁贴图标：按 folder.sort 排序后的前 4 枚真实图标排 2×2 迷你网格
      （手机桌面同款，与弹层内展示序一致）；空文件夹显示文件夹图标。成员图标
      与画布共享同一份缓存。 */
  const folderTileIcon = (folder: ShortcutFolder) => {
    const kids = sortFolderItems(
      folder.childIds.map((id) => customById.get(id)).filter((x): x is CustomShortcut => !!x),
      folder.sort ?? "free",
      (it) => tileMtimes[it.path] ?? 0
    ).slice(0, 4);
    if (kids.length === 0) return <FolderClosed size={26} />;
    return (
      <span className="widget-shortcut-folder-grid" aria-hidden="true">
        {kids.map((k) =>
          icons[k.path] ? (
            <img key={k.id} src={icons[k.path] ?? undefined} alt="" draggable={false} />
          ) : (
            <span key={k.id} className="widget-shortcut-folder-cell">
              {k.kind === "url" ? (
                <Link2 size={13} />
              ) : k.kind === "folder" ? (
                <FolderClosed size={13} />
              ) : (
                <FileText size={13} />
              )}
            </span>
          )
        )}
      </span>
    );
  };

  const entryIcon = (entry: ShortcutEntry) => {
    if (entry.kind === "builtin")
      return (
        <>
          {builtinIcon(entry.def.icon)}
          {badgeFor(entry.def)}
        </>
      );
    if (entry.kind === "custom") return iconFor(entry.item);
    return folderTileIcon(entry.folder);
  };

  /** 右键菜单（W-080）：统一走 openContextMenu（ContextMenuHost 渲染）——
      自带视口钳制、键盘导航与统一退场，取代此前的私有 .widget-context-menu
      （无钳制：屏幕右/下缘右键菜单会被窗口裁掉；也无键盘导航）。自定义项免
      跳设置页直接编辑/删除；文件夹磁贴就地打开/重命名/移除；「移入文件夹」
      二级选择器完成手机桌面式收纳。 */
  const openMoveMenu = (item: CustomShortcut, x: number, y: number) => {
    openContextMenu(
      // 二级菜单沿一级菜单的原位展开（合成事件对象：菜单项 onSelect 里没有
      // 原生事件可用）。
      { clientX: x, clientY: y, preventDefault() {}, stopPropagation() {} },
      [
        { label: tr("新建文件夹"), icon: <FolderPlus size={15} />, onSelect: () => createFolderWith(item.id) },
        ...folders.map((f) => ({
          label: f.label,
          icon: <FolderClosed size={15} />,
          onSelect: () => {
            const op = moveIntoFolder(item.id, f.id);
            if (op) {
              pushAppToast(tr("已移入文件夹"), item.label, "info", {
                action: { label: tr("撤销"), run: () => undoOp(op) }
              });
            }
          }
        }))
      ]
    );
  };
  const openItemMenu = (
    e: {
      clientX: number;
      clientY: number;
      currentTarget: { getBoundingClientRect(): DOMRect };
      preventDefault(): void;
      stopPropagation(): void;
    },
    entry: ShortcutEntry
  ) => {
    if (!isTauri()) return;
    if (entry.kind === "sfolder") {
      const rect = e.currentTarget.getBoundingClientRect();
      const anchor = sfAnchorFromRect(rect);
      openContextMenu(e, [
        {
          label: tr("打开"),
          onSelect: () => setSfPopup({ folderId: entry.folder.id, anchor })
        },
        { label: tr("重命名"), onSelect: () => void renameFolder(entry.folder) },
        {
          label: tr("移除文件夹"),
          icon: <Trash2 size={15} />,
          danger: true,
          onSelect: () => void removeFolder(entry.folder)
        }
      ]);
      return;
    }
    if (entry.kind !== "custom") return; // 内置项：放行给卡片右键菜单
    const item = entry.item;
    openContextMenu(e, [
      { label: tr("打开"), onSelect: () => openCustom(item) },
      ...(item.missing ? [{ label: tr("重新定位…"), onSelect: () => void relocateCustom(item) }] : []),
      ...(item.kind !== "url" && !item.missing
        ? [
            {
              label: tr("在资源管理器中显示"),
              icon: <FolderOpen size={15} />,
              onSelect: () => revealCustom(item)
            }
          ]
        : []),
      { label: tr("复制路径"), onSelect: () => void copyCustomPath(item) },
      { label: tr("重命名"), onSelect: () => void renameCustom(item) },
      {
        label: tr("移入文件夹"),
        icon: <FolderClosed size={15} />,
        onSelect: () => openMoveMenu(item, e.clientX, e.clientY)
      },
      { label: tr("移除"), icon: <Trash2 size={15} />, danger: true, onSelect: () => void removeCustom(item) }
    ]);
  };

  const renameCustom = async (s: CustomShortcut) => {
    const label = await promptDialog({ title: tr("重命名快捷方式"), initialValue: s.label });
    const next = label?.trim();
    if (!next || next === s.label) return;
    const prev = s.label;
    update({
      customShortcuts: loadCustomShortcuts(loadWidgetConfig(instanceId)).map((x) =>
        x.id === s.id ? { ...x, label: next } : x
      )
    });
    /* 与 renameFolder 对称：重命名入撤销栈（此前文件夹重命名可撤销、条目
       重命名不可，同一右键菜单里体验割裂）。 */
    pushOp({
      label: tr("重命名快捷方式"),
      undo: () => {
        update({
          customShortcuts: loadCustomShortcuts(loadWidgetConfig(instanceId)).map((x) =>
            x.id === s.id ? { ...x, label: prev } : x
          )
        });
      },
      redo: () => {
        update({
          customShortcuts: loadCustomShortcuts(loadWidgetConfig(instanceId)).map((x) =>
            x.id === s.id ? { ...x, label: next } : x
          )
        });
      }
    });
  };
  const removeCustom = async (s: CustomShortcut) => {
    if (
      !(await confirmDialog({
        title: tr("删除快捷方式"),
        message: `${tr("确定移除「")}${s.label}${tr("」吗？")}`,
        confirmLabel: tr("移除"),
        danger: true
      }))
    )
      return;
    // 磁贴先播退场动画，播完再落删（undo 记录在 commit 内按当时状态建）。
    beginTileExit([s.id], () => {
      const cfg = loadWidgetConfig(instanceId);
      const list = loadCustomShortcuts(cfg);
      const index = list.findIndex((x) => x.id === s.id);
      if (index < 0) return;
      const foldersCur = loadShortcutFolders(cfg);
      const hostIds = foldersCur.filter((f) => f.childIds.includes(s.id)).map((f) => f.id);
      const prevCell = loadShortcutPositions(cfg)[s.id];
      const foldersNext = pruneFolderChildren(foldersCur, new Set([s.id]));
      update({
        customShortcuts: list.filter((x) => x.id !== s.id),
        positions: Object.fromEntries(Object.entries(loadShortcutPositions(cfg)).filter(([id]) => id !== s.id)),
        ...(foldersNext !== foldersCur ? { shortcutFolders: foldersNext } : {})
      });
      pushOp({
        label: tr("移除快捷方式"),
        undo: () => {
          const now = loadWidgetConfig(instanceId);
          const nowList = loadCustomShortcuts(now);
          if (nowList.some((x) => x.id === s.id)) return;
          const at = Math.min(index, nowList.length);
          const restored: CustomShortcut = {
            id: s.id,
            label: s.label,
            path: s.path,
            kind: s.kind,
            // 缺失态一并还原（此前重建丢标志，要等 60s 复检才补回）。
            ...(s.missing ? { missing: true } : {})
          };
          const nowPos = { ...loadShortcutPositions(now) };
          if (prevCell) nowPos[s.id] = prevCell;
          update({
            customShortcuts: [...nowList.slice(0, at), restored, ...nowList.slice(at)],
            positions: nowPos,
            ...(hostIds.length > 0
              ? {
                  shortcutFolders: loadShortcutFolders(now).map((f) =>
                    hostIds.includes(f.id) && !f.childIds.includes(s.id) ? { ...f, childIds: [...f.childIds, s.id] } : f
                  )
                }
              : {})
          });
        },
        redo: () => {
          const now = loadWidgetConfig(instanceId);
          const nowFolders = pruneFolderChildren(loadShortcutFolders(now), new Set([s.id]));
          update({
            customShortcuts: loadCustomShortcuts(now).filter((x) => x.id !== s.id),
            positions: Object.fromEntries(Object.entries(loadShortcutPositions(now)).filter(([id]) => id !== s.id)),
            ...(nowFolders !== loadShortcutFolders(now) ? { shortcutFolders: nowFolders } : {})
          });
        }
      });
    });
  };
  /** 缺失条目重新定位：文件对话框选新目标，classify 重挂（id/格位/文件夹归属保留）。
      新目标必然存在（刚从对话框选出）——顺手清 missing 标志，不必等 60s 复检；
      操作入撤销栈，undo 完整还原旧 path/kind/label 与缺失态。 */
  const relocateCustom = async (s: CustomShortcut) => {
    try {
      const path = await pickFilePath({ title: tr("重新定位") });
      if (!path) return;
      const r = await invoke<PathKind>("classify_path", { path });
      const next = {
        path: r.path ?? path,
        kind: normalizeKind(r.kind, s.kind),
        label: r.label || s.label
      };
      /* N2：与 addCustom/addCustomsToFolder 同款归一路径去重——重定位到已被
         其他条目占用的路径会产生两条同目标条目（按 id 寻址不会崩，但重复）。
         显式拒绝并提示，用户可先清掉重复条目再重定位。 */
      const cur = loadCustomShortcuts(loadWidgetConfig(instanceId));
      if (cur.some((x) => x.id !== s.id && normShortcutPath(x.path) === normShortcutPath(next.path))) {
        pushAppToast(tr("重新定位失败"), tr("该路径已有快捷方式"), "error");
        return;
      }
      const prev = { path: s.path, kind: s.kind, label: s.label, missing: s.missing === true };
      const apply = (
        v: { path: string; kind: CustomShortcut["kind"]; label: string; missing?: boolean },
        clearMissing = false
      ) => {
        update({
          customShortcuts: loadCustomShortcuts(loadWidgetConfig(instanceId)).map((x) => {
            if (x.id !== s.id) return x;
            const merged = { ...x, ...v };
            if (clearMissing) delete merged.missing;
            return merged;
          })
        });
      };
      apply(next, true);
      pushOp({
        label: tr("重新定位"),
        undo: () => apply(prev),
        redo: () => apply(next, true)
      });
      pushAppToast(tr("已重新定位"), next.label, "ok");
    } catch {
      /* 用户取消或对话框不可用 */
    }
  };
  const copyCustomPath = async (s: CustomShortcut) => {
    // 走 lib/clipboard 的双路径降级：WebView2 的 Clipboard API 不可用/被拒时
    // 回退 execCommand，而不是直接弹「复制失败」。
    if (!(await copyText(s.path))) void alertDialog({ title: tr("复制失败") });
  };
  const revealCustom = (s: CustomShortcut) => {
    if (!isTauri() || s.kind === "url") return;
    /* P3-31（FW1-06 对齐）：空 catch = 点了没反应且没有任何线索。定位失败
       （路径已删 / 权限 / explorer 拒绝）必须给一条 toast。 */
    void revealInExplorer(s.path).catch((e) => {
      pushAppToast(tr("无法在资源管理器中定位"), String(e), "error");
    });
  };

  const badgeFor = (def: ShortcutDef) =>
    def.badge === "recycle" && binCount != null && binCount > 0 ? (
      // N3（motion-color §16④）：key=计数驱动重挂，让角标计数变化时弹入一次
      //（样式见 feature-animations.css 的 rb-num-pop 门控块）。
      <span key={binCount} className="widget-shortcut-badge">
        {binCount > 99 ? "99+" : binCount}
      </span>
    ) : undefined;

  const renderItem = (entry: ShortcutEntry) => {
    const isBuiltin = entry.kind === "builtin";
    const isFolder = entry.kind === "sfolder";
    const isMissing = entry.kind === "custom" && !!entry.item.missing;
    const dragging = drag && drag.id === entry.id && drag.moved ? drag : null;
    // 跟手关键：被拖条目的基准格始终是它的原格（previewCells 里它已映射到吸附
    // 目标格），指针位移全量交给 transform——否则基准 + 位移双重叠加会超前于指针。
    const cell = dragging ? (layoutCells.get(entry.id) ?? cellOf(entry)) : cellOf(entry);
    const stepX = cellW + CELL_GAP;
    /** 入场错峰序位按格位（行 × 列 + 列）而非数组下标：数组序是「内置 → 自定义
        → 文件夹」的数据序，铺到网格上会跳着亮。上限由 CSS 侧 min() 再兜一层。 */
    const staggerIdx = cell.y * columns + cell.x;
    const style = {
      left: Math.round(cell.x * stepX),
      top: Math.round(cell.y * (CELL_H + CELL_GAP)),
      width: Math.round(cellW),
      "--sf-i": String(Math.min(staggerIdx, TILE_STAGGER_MAX))
    } as React.CSSProperties;
    if (dragging) {
      // 位移走 CSS 变量（onItemMove 的 rAF 直写）：合成器层跟手，不重渲整树。
      style.transform = "translate(var(--drag-dx, 0px), var(--drag-dy, 0px))";
      style.zIndex = 2;
    }
    const folderHovered = osFolderHover === entry.id || (outDrag?.kind === "folder" && outDrag.folderId === entry.id);
    const activate = (rect: DOMRect) => {
      if (isBuiltin) openBuiltin(entry.id);
      else if (entry.kind === "custom") activateEntry(entry.item, rect);
      else if (isFolder) {
        /* hover 模式下意图定时器先取消（点击即定论，不再等 90ms）。FW1-12：
           此前 `if (!sfPopup)` 让「A 的弹层已展开时点击 B」整段被吞掉——键盘
           用户无法在文件夹间切换，只能先 Esc / 移出宽限区。openSfPopup 本身
           就是 toggle（同 id 关闭 / 异 id 切换），直接交给它。 */
        cancelHoverIntent();
        cancelGraceClose();
        openSfPopup(entry.folder, rect);
      }
    };
    return (
      <div
        key={entry.id}
        ref={
          isFolder
            ? (el) => {
                const m = folderTileRefs.current;
                if (el) m.set(entry.id, el);
                else m.delete(entry.id);
              }
            : undefined
        }
        className={`widget-shortcut${dragging ? " is-dragging" : ""}${isMissing ? " is-missing" : ""}${
          folderHovered ? " os-folder-hover" : ""
        }${removingIds.has(entry.id) ? " is-closing" : ""}${!entering && freshIds.has(entry.id) ? " is-new" : ""}`}
        style={style}
        role="button"
        tabIndex={0}
        data-interactive
        aria-label={isMissing ? `${entry.label}（${tr("目标缺失")}）` : entry.label}
        onKeyDown={(e) => {
          if (e.key === "Delete") {
            e.preventDefault();
            // P3-5：与右键「移除」同一入口（自带确认 / 退场动画 / undo）。
            if (entry.kind === "custom") void removeCustom(entry.item);
            else if (isFolder) void removeFolder(entry.folder);
            return; // 内置位置无删除语义
          }
          if (e.key !== "Enter" && e.key !== " ") return;
          e.preventDefault();
          activate(e.currentTarget.getBoundingClientRect());
        }}
        onPointerDown={(e) => onItemDown(entry, cell, e)}
        onPointerMove={onItemMove}
        onPointerUp={onItemUp}
        onPointerCancel={() => {
          const d = dragRef.current;
          dragRef.current = null;
          if (dragRafRef.current) {
            window.cancelAnimationFrame(dragRafRef.current);
            dragRafRef.current = 0;
          }
          clearDragVars(d?.el ?? null);
          setDrag(null);
        }}
        onPointerEnter={isFolder ? () => tilePointerEnter(entry.folder) : undefined}
        onPointerLeave={isFolder ? () => tilePointerLeave(entry.folder) : undefined}
        onClick={(e) => {
          if (suppressClickRef.current) return; // 拖拽重排后的合成 click，不是点击
          activate(e.currentTarget.getBoundingClientRect());
        }}
        onContextMenu={(e) => openItemMenu(e, entry)}
        title={
          isBuiltin
            ? entry.label
            : entry.kind === "custom"
              ? isMissing
                ? `${entry.item.path}（${tr("目标缺失")}）`
                : entry.item.path
              : entry.label
        }
      >
        <span className={`widget-shortcut-icon ${isBuiltin ? entry.def.icon : isFolder ? "sfolder" : "custom"}`}>
          {entryIcon(entry)}
          {isFolder && entry.folder.childIds.length > 0 && (
            /* key = 成员数：数量变化时重挂让角标弹入一次（同回收站角标做法）。 */
            <span key={entry.folder.childIds.length} className="widget-shortcut-count" aria-hidden="true">
              {entry.folder.childIds.length > 99 ? "99+" : entry.folder.childIds.length}
            </span>
          )}
          {isMissing && <span className="widget-shortcut-missing-dot" aria-hidden="true" title={tr("目标缺失")} />}
        </span>
        {showLabels && <span className="widget-shortcut-name">{entry.label}</span>}
      </div>
    );
  };

  return (
    <div className="widget-shortcuts">
      <div
        ref={boardRef}
        className={`widget-shortcuts-board${entering ? " is-entering" : ""}${
          relayout ? " is-relayout" : ""
        }${osHover ? " os-hover" : ""}${drag ? " is-dragging" : ""}`}
        data-interactive
      >
        {entries.length === 0 && (
          <div className="widget-shortcuts-hint">
            <MousePointerClick size={20} />
            <span>{tr("把桌面上的文件或快捷方式拖进来")}</span>
            <span className="widget-shortcuts-hint-sub">{tr("松手自动识别，点击直接打开")}</span>
          </div>
        )}
        {drag && drag.moved && (
          <div
            className="widget-shortcut-placeholder"
            style={{
              left: Math.round(drag.cell.x * (cellW + CELL_GAP)),
              top: Math.round(drag.cell.y * (CELL_H + CELL_GAP)),
              width: Math.round(cellW),
              height: PLACEHOLDER_H
            }}
            aria-hidden="true"
          />
        )}
        {/**/}
        {outDrag?.kind === "canvas" && (
          <div
            className="widget-shortcut-placeholder"
            style={{
              left: Math.round(outDrag.cell.x * (cellW + CELL_GAP)),
              top: Math.round(outDrag.cell.y * (CELL_H + CELL_GAP)),
              width: Math.round(cellW),
              height: PLACEHOLDER_H
            }}
            aria-hidden="true"
          />
        )}
        {entries.map(renderItem)}
      </div>

      {/* key 用初始目录：换目录预览时重挂载，旧实例的关闭计时器随卸载清除。 */}
      {folderPopup && (
        <FolderPopup
          key={folderPopup.path}
          path={folderPopup.path}
          anchor={folderPopup.anchor}
          onClose={() => setFolderPopup(null)}
        />
      )}

      {/* 快捷方式文件夹弹层：文件夹被移除后 sfFolder 落空即随之消失。 */}
      {sfFolder && sfPopup && (
        <ShortcutFolderPopup
          key={sfFolder.id}
          folder={sfFolder}
          items={sfFolder.childIds.flatMap((id) => {
            const item = customById.get(id);
            return item ? [item] : [];
          })}
          anchor={sfPopup.anchor}
          icons={icons}
          openMode={sfOpenMode}
          sort={sfFolder.sort ?? "free"}
          onSortChange={(mode) => setFolderSort(sfFolder.id, mode)}
          onClose={() => setSfPopup(null)}
          onOpenItem={openCustom}
          onMoveOut={(item) => {
            const op = moveOutOfFolder(sfFolder.id, item);
            if (op) {
              pushAppToast(tr("已移出文件夹"), item.label, "info", {
                action: { label: tr("撤销"), run: () => undoOp(op) }
              });
            }
          }}
          onRemoveItem={(item) => void removeCustom(item)}
          onRevealItem={revealCustom}
          onCopyItemPath={(item) => void copyCustomPath(item)}
          onRenameItem={(item) => void renameCustom(item)}
          onRelocateItem={(item) => void relocateCustom(item)}
          onReorder={(childIds) => reorderFolderChildren(sfFolder.id, childIds)}
          onDropOutside={(item, target) => dropOutsideFolder(sfFolder, item, target)}
          onDropTargetMove={onDropTargetMove}
          hitTestOutside={hitTestCanvas}
          onHoverEnter={cancelGraceClose}
          onHoverLeave={scheduleGraceClose}
        />
      )}
    </div>
  );
}
