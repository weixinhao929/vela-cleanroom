/**
 * Spotlight 共享内核（SPOT）：应用索引、使用统计、启动路径、文件搜索、
 * 网页搜索兜底。
 *
 * 命令面板（CommandPalette）使用的应用索引与启动辅助（应用启动器小组件
 * 已下线）套数据与排序；评分复用 match-tier 五级分档。G11 文件搜索模式
 * 已并入：path-like 查询触发，命中经 launch 统计获得频率主序。
 *
 * 搜索引擎等配置暂存 localStorage（focus-desk.spotlight.v1），待 SYS 会话的
 * 可配置设置体系收工后迁移进 settings-store。
 */

import { openHttpUrl, openPath } from "./shell";
import { hashName } from "./shared/hash";
import { invoke, invokeWithTimeout, isTauri } from "./tauri";
import { pinyinInitials } from "./pinyin";
import { scoreMatch, type MatchFields } from "./match-tier";
import {
  APP_INDEX_KEY as APP_INDEX_DISK_KEY,
  SPOTLIGHT_KEY,
  SPOTLIGHT_PINNED_KEY as PINNED_KEY,
  SPOTLIGHT_STATS_KEY as STATS_KEY
} from "./storage-keys";
export { APP_INDEX_DISK_KEY };

/** W-088 自定义应用可带启动参数与搜索别名（Rust list_apps 只回填 name/path）。 */
export type AppInfo = { name: string; path: string; args?: string; alias?: string };

/* ---- W-086 启动频率与置顶（全局 localStorage，随账号漫游而非实例） ---- */

export type LaunchStats = Record<string, { count: number; last: number }>;

export function loadLaunchStats(): LaunchStats {
  try {
    const raw = localStorage.getItem(STATS_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" ? (parsed as LaunchStats) : {};
  } catch {
    return {};
  }
}

function saveLaunchStats(stats: LaunchStats) {
  try {
    localStorage.setItem(STATS_KEY, JSON.stringify(stats));
  } catch {
    /* ignore */
  }
}

/** 累计一次启动（count+1、last=now）并落盘，返回新快照。 */
export function bumpLaunchStat(path: string): LaunchStats {
  const stats = loadLaunchStats();
  const cur = stats[path] ?? { count: 0, last: 0 };
  stats[path] = { count: cur.count + 1, last: Date.now() };
  saveLaunchStats(stats);
  return stats;
}

export function loadPinnedApps(): string[] {
  try {
    const raw = localStorage.getItem(PINNED_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === "string") : [];
  } catch {
    return [];
  }
}

/* ---- 应用索引（磁盘 + 内存两级缓存，经典开始菜单先行、UWP 后台合并） ---- */

/**
 * 磁盘缓存的存储键。
 *
 * 为什么需要磁盘：内存缓存随进程消失，Vela 关掉再开时启动台与命令面板都要
 * 重走一遍「递归用户/公共开始菜单 + 两个桌面 + PowerShell 扫 UWP」——用户
 * 看到的就是「每次打开 Dock 栏都要重新扫描已安装应用」。清单本身是渲染快照，
 * Rust 每次扫描的结果就是权威值，所以这里只做**结果缓存**：解析失败就丢掉
 * 重扫，不需要事务与迁移。localStorage 随 WebView2 用户数据目录跨进程存活。
 */

/**
 * 缓存视为「够新」的窗口：6 小时。
 *
 * 够新 → 连后台重扫都不发（UWP 那一支是 PowerShell 子进程，1–2s CPU）；
 * 不够新 → 仍然**先回旧表**再后台重扫，调用方不会看到空白或转圈。
 * 新装软件想立刻出现走启动台的「重新扫描」按钮（force），比调小这个窗口可控。
 */
const APP_INDEX_FRESH_MS = 6 * 60 * 60 * 1000;

/** 应用清单的两级缓存快照（`at` = 落盘/落内存的时间戳）。 */
type AppIndexCache = { apps: AppInfo[]; at: number };

let appIndexCache: AppIndexCache | null = null;
/**
 * 在途扫描（并发去重）。
 *
 * 启动台与命令面板共用本内核，两者可能在同一帧各调一次（用户先按 Ctrl+K
 * 再点开始按钮）。不共享的话会同时跑两份 `list_apps` + 两份 `list_uwp_apps`
 * （后者是 PowerShell 子进程，1–2s）——白白多了一个子进程与一轮磁盘递归。
 */
let scanInflight: Promise<void> | null = null;
/**
 * 扫描代号（FF-03）：每次真正开扫自增。
 *
 * 旧代扫描若在**超时复位之后**才真正 settle（Rust 侧子进程跑完），它的结果
 * 与 `finally` 都不能再动模块状态——否则会把新代刚建立的在途锁/订阅者清掉，
 * 或者用旧表覆盖新表。所有写入路径都先比对代号。
 */
let scanGen = 0;
/** 单条 IPC 的等待上限：`list_apps` 是递归开始菜单（几十 ms），`list_uwp_apps`
 *  是 PowerShell 子进程（1–2s）。取 8s 既留足余量，又保证一次挂起的 IPC 不会
 *  把「启动台 + 命令面板」的应用搜索永久锁死（此前只在 finally 复位，而
 *  finally 永不到来）。 */
export const APP_SCAN_TIMEOUT_MS = 8000;

/** 本轮扫描的订阅者：两阶段结果（经典 / 合并 UWP）都会回给全部等待者。
 *  `served` 标记“至少收到过一次回调”——中途搭车的调用者会错过已经发过的
 *  关键列表，而 UWP 为空时不会再 emit，不补发就会永远无回调（调用方的
 *  `scanning` 标志就永久停在 true）。 */
let scanWaiters: Array<{ fn: (apps: AppInfo[]) => void; served: boolean }> = [];

function mergeDedupe(prev: AppInfo[], add: AppInfo[]): AppInfo[] {
  const seen = new Set(prev.map((a) => a.name.toLowerCase()));
  return [...prev, ...add.filter((a) => !seen.has(a.name.toLowerCase()))];
}

/** 单条结构校验：坏条目（缺 name/path、非对象、截断）直接过滤，不整包作废。 */
function isAppInfo(v: unknown): v is AppInfo {
  if (!v || typeof v !== "object") return false;
  const r = v as Record<string, unknown>;
  return typeof r.name === "string" && r.name.length > 0 && typeof r.path === "string" && r.path.length > 0;
}

/**
 * 读磁盘缓存。结构不符 / 空表一律视为「没有」——重扫一次比信一份坏数据便宜，
 * 而空表会把「一次失败的扫描」冻结成 6 小时的「一个应用都没有」。
 */
function readAppIndexDisk(): AppIndexCache | null {
  try {
    const raw = localStorage.getItem(APP_INDEX_DISK_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return null;
    const r = parsed as Record<string, unknown>;
    if (typeof r.at !== "number" || !Number.isFinite(r.at) || !Array.isArray(r.apps)) return null;
    const apps = r.apps.filter(isAppInfo);
    return apps.length > 0 ? { apps, at: r.at } : null;
  } catch {
    return null;
  }
}

function writeAppIndexDisk(apps: AppInfo[], at: number): void {
  if (apps.length === 0) return;
  try {
    localStorage.setItem(APP_INDEX_DISK_KEY, JSON.stringify({ at, apps } satisfies AppIndexCache));
  } catch {
    /* 配额 / 隐私模式：内存缓存仍然生效，下次启动重扫即可。 */
  }
}

function cacheApps(apps: AppInfo[]): AppInfo[] {
  const at = Date.now();
  appIndexCache = { apps, at };
  /* 两阶段扫描各落一次盘：UWP 合并那一发才是最终表，中途那一发保证
     「经典列表已就绪但 UWP 还没回来」时退出也不会把整份清单丢掉。 */
  writeAppIndexDisk(apps, at);
  return apps;
}

/**
 * 加载已安装应用索引（经典开始菜单 .lnk + UWP 商店应用），两阶段回调：
 * 经典列表先行（文件系统遍历，几十 ms 内），UWP 合并（PowerShell 扫描
 * 1-2s）到达后第二次回调。
 *
 * 缓存语义是 **stale-while-revalidate**（内存 → 磁盘两级）：
 *  - 内存缓存够新（6h 内）：直接回，连磁盘都不碰；
 *  - 内存为空（刚启动）：先把**上次运行落盘的清单**捞回来立刻回调——
 *    这是「退出 Vela 再进来又要重新扫描」的修复点；
 *  - 缓存过期：**先回旧表**（调用方立刻有内容），同时后台重扫，扫完再
 *    回调一次新表；
 *  - `force = true`：跳过缓存强制重扫（重扫按钮 / 新装软件后）。
 *
 * 并发调用共享同一次扫描，不会起两份 PowerShell。
 * 浏览器开发模式回调空列表。
 *
 * @param onUpdate - 结果到达时以当前全量列表回调（至多两次/轮）。
 * @param force - 跳过缓存与 stale 回填，强制重扫。
 */
export function loadAppIndex(onUpdate: (apps: AppInfo[]) => void, force = false): void {
  if (!isTauri()) {
    onUpdate([]);
    return;
  }
  if (!force) {
    /* 内存优先；冷启动时内存是空的，退到磁盘。 */
    const cached = appIndexCache ?? readAppIndexDisk();
    if (cached) {
      appIndexCache = cached;
      /* 先把旧表发出去（首帧就有内容），再决定要不要重扫。 */
      onUpdate(cached.apps);
      /* 够新就到此为止：退出再进不会重跑一次全盘递归 + PowerShell。 */
      if (Date.now() - cached.at < APP_INDEX_FRESH_MS) return;
    }
  }

  scanWaiters.push({ fn: onUpdate, served: false });
  if (scanInflight) return;

  /* FF-03：本代扫描的代号。超时/异常复位后若旧代才 settle，它必须自己让路。 */
  const gen = ++scanGen;
  const stale = () => gen !== scanGen;
  /** 派发结果给当前订阅者；单个订阅者抛错不得把在途锁带死（调用方是 React
   *  回调，抛错会跳过 `scanning` 复位——正是「扫描中」永久转圈的成因之一）。 */
  const emit = (apps: AppInfo[]) => {
    if (stale()) return;
    for (const w of scanWaiters) {
      try {
        w.fn(apps);
      } catch (e) {
        console.error("[spotlight] app index subscriber failed", e);
      }
      w.served = true;
    }
  };
  /** 复位在途锁：只允许当前代执行（旧代的 finally 不能清掉新代的状态）。 */
  const settle = () => {
    if (stale()) return;
    for (const w of scanWaiters) {
      if (w.served) continue;
      try {
        w.fn(appIndexCache?.apps ?? []);
      } catch (e) {
        console.error("[spotlight] app index subscriber failed", e);
      }
    }
    scanInflight = null;
    scanWaiters = [];
  };

  scanInflight = (async () => {
    try {
      const list = await invokeWithTimeout<AppInfo[]>("list_apps", undefined, APP_SCAN_TIMEOUT_MS);
      if (stale()) return;
      const classic = Array.isArray(list) ? list : [];
      emit(cacheApps(classic));
      try {
        const uwp = await invokeWithTimeout<AppInfo[]>("list_uwp_apps", undefined, APP_SCAN_TIMEOUT_MS);
        if (!stale() && Array.isArray(uwp) && uwp.length > 0) emit(cacheApps(mergeDedupe(classic, uwp)));
      } catch {
        /* UWP 不可用/超时只影响商店应用，经典列表已回调 */
      }
    } catch (e) {
      /* 扫描失败/超时：有缓存就回缓存（至少不是空白），否则回空表。
         **必须回调一次**——调用方的 `scanning` 标志只在 onUpdate 里落回 false，
         不回调就会永久停在「正在扫描已安装应用…」（转圈不停）。
         空表不写缓存：一次失败不该把列表锁死 6 小时。
         超时同样走这里：`invokeWithTimeout` 只放弃等待，Rust 侧可能还在跑，
         所以还要靠代号丢弃它迟到的结果。 */
      console.warn("[spotlight] app index scan failed", e);
      emit(appIndexCache?.apps ?? []);
    } finally {
      /* 兜底：给“一条结果都没收到”的等待者补一次。典型场景是扫描进行到
         UWP 阶段时才搭车进来的调用（错过了经典列表那一发，而 UWP 为空就
         不再 emit）——不补就会永远停在扫描态。 */
      settle();
    }
  })();
}

/* ---- 启动路径（exe/带参数走 launch_app，其余经 open_path 默认处理器） ---- */

/**
 * 启动结果（FF-13）。
 *
 * 此前 `openApp` 对失败只 `console.warn`（返回 void），启动台点完就退场——
 * 应用被卸载 / 权限不足 / 带参数启动失败时，用户只看到面板一闪，零反馈。
 * 现在把结果回给调用方：成功才收起面板，失败保留面板并提示。
 */
type LaunchResult = { ok: boolean; error?: unknown };

/** 真正下发启动 IPC（失败向上抛，由 {@link openApp} 统一收口）。 */
async function invokeLaunch(app: AppInfo): Promise<void> {
  if (app.args || app.path.endsWith(".exe")) {
    await invoke("launch_app", { path: app.path, args: app.args ?? null });
  } else {
    await openPath(app.path);
  }
}

/**
 * 只启动不计数（小组件用 FLIP 包裹 bumpLaunchStat 后自行调用）。
 *
 * @param app - 目标应用。
 * @returns `{ ok: true }` = IPC 已受理；`{ ok: false, error }` = 失败（调用方
 *          应保留 UI 并提示）。**不 reject**——调用点多且多为 fire-and-forget，
 *          让失败变成未捕获拒绝只会把提示吞进崩溃日志。
 */
function openApp(app: AppInfo): Promise<LaunchResult> {
  /* 浏览器开发模式：没有 IPC 可下发，按成功处理（保持原有 no-op 语义）。 */
  if (!isTauri()) return Promise.resolve({ ok: true });
  return invokeLaunch(app).then(
    () => ({ ok: true }) as LaunchResult,
    (error: unknown) => {
      console.warn("[spotlight] 启动应用失败", app.path, error);
      return { ok: false, error } as LaunchResult;
    }
  );
}

/** 启动并累计使用统计（命令面板 / 启动台路径）。返回值语义同 {@link openApp}。 */
export function launchApp(app: AppInfo): Promise<LaunchResult> {
  return openApp(app).then((r) => {
    /* P3-49：只有真正启动成功才计入使用统计——此前先 bump 再启动，被卸载 /
       无权限的坏应用每点一次就加一分，几轮后反而被推到「常用」首位。 */
    if (r.ok) bumpLaunchStat(app.path);
    return r;
  });
}

/* ---- G11 文件搜索模式（path-like 查询触发，Rust 预算式扫描） ---- */

export type FileHit = { name: string; path: string; isDir: boolean; modified?: string | null };

/**
 * 文件意图判定：包含路径分隔符或盘符前缀（`report\`、`D:/work`、`C:`）。
 * 普通词不触发——避免每个 2 字查询都扫盘；文件需求天然带路径痕迹。
 */
export function isPathLikeQuery(q: string): boolean {
  const t = q.trim();
  if (!t) return false;
  return t.includes("/") || t.includes("\\") || /^[a-zA-Z]:/.test(t);
}

/** 异步搜索用户常用目录（桌面/文档/下载/图片/音乐/视频），失败静默回空。 */
export async function searchFiles(query: string, limit = 8): Promise<FileHit[]> {
  if (!isTauri() || query.trim().length < 2) return [];
  try {
    const list = await invoke<FileHit[]>("search_files", { query: query.trim(), limit });
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

/** 打开文件命中并累计使用统计（与 launchApp 同一频率口径，key = 完整路径）。 */
export function launchFileHit(hit: FileHit): Promise<LaunchResult> {
  /* 浏览器开发模式：没有 IPC，按成功处理（与 openApp 同口径）。 */
  if (!isTauri()) return Promise.resolve({ ok: true });
  return openPath(hit.path).then(
    () => {
      // P3-49：成功才计数（同 launchApp）。
      bumpLaunchStat(hit.path);
      return { ok: true } as LaunchResult;
    },
    (error: unknown) => {
      console.warn("[spotlight] 打开文件失败", hit.path, error);
      return { ok: false, error } as LaunchResult;
    }
  );
}

/* ---- 搜索：频率主序 + match-tier 次级（纯函数，可单测） ---- */

/** 单应用评分：名称 / 别名 / 名称首字母 / 别名首字母四路字段取最大。 */
function scoreApp(app: AppInfo, query: string): number {
  const fields: MatchFields = {
    name: app.name,
    generic: app.alias,
    keywords: pinyinInitials(app.name) || undefined,
    id: app.alias ? pinyinInitials(app.alias) : undefined
  };
  return scoreMatch(fields, query);
}

type SearchAppsOptions = {
  /** 截断条数（不传 = 不截断）。 */
  limit?: number;
  /** false 时跳过频率排序、保持传入顺序（小组件「按名称」配置的语义）。默认 true。 */
  frequency?: boolean;
};

/**
 * 过滤并排序应用：置顶 > launchCount > lastUsedAt 为主序（W-086 频率排序是
 * Vela 的既有优势，保留），match-tier 得分为次级键（prefix 命中排在
 * subsequence 命中前），同级再按名称字典序稳定化。空查询 = 全部命中
 * （是否在空查询时调用由调用方决定）。
 */
export function searchApps(
  apps: AppInfo[],
  query: string,
  stats: LaunchStats,
  pinned: string[],
  opts: SearchAppsOptions = {}
): AppInfo[] {
  const q = query.trim();
  const scored = apps.map((a) => ({ a, s: q ? scoreApp(a, q) : 0 }));
  const matched = q ? scored.filter((x) => x.s > 0) : scored;
  const sorted =
    opts.frequency === false
      ? matched
      : [...matched].sort((x, y) => {
          const rx: [number, number, number, number] = [
            pinned.includes(x.a.path) ? 0 : 1,
            -(stats[x.a.path]?.count ?? 0),
            -(stats[x.a.path]?.last ?? 0),
            -x.s
          ];
          const ry: [number, number, number, number] = [
            pinned.includes(y.a.path) ? 0 : 1,
            -(stats[y.a.path]?.count ?? 0),
            -(stats[y.a.path]?.last ?? 0),
            -y.s
          ];
          for (let i = 0; i < 4; i++) if (rx[i] !== ry[i]) return rx[i] - ry[i];
          return x.a.name.toLowerCase().localeCompare(y.a.name.toLowerCase());
        });
  const out = sorted.map((x) => x.a);
  return opts.limit !== undefined ? out.slice(0, opts.limit) : out;
}

/* ---- 应用头像（无真实图标时的字母磁贴配色，小组件与面板同款） ---- */

const AVATAR_PALETTES: readonly [string, string][] = [
  ["#5c8df6", "#3f6fe0"],
  ["#4fc3f7", "#2f9ed8"],
  ["#7c8cf8", "#5a6ae0"],
  ["#38bdf8", "#0ea5e9"],
  ["#6aa8f0", "#4a86d8"],
  ["#5a9ef0", "#3a7ad0"],
  ["#67c3f0", "#3fa3d8"],
  ["#8b9cf8", "#6b7ce0"]
];

/** 字母磁贴的渐变配色（同名恒定）。 */
export function appAvatarColors(name: string): readonly [string, string] {
  return AVATAR_PALETTES[hashName(name) % AVATAR_PALETTES.length];
}

/** 字母磁贴的首字符（大写化；空名兜底 "?"）。 */
export function appInitial(name: string): string {
  const t = name.trim();
  return t.charAt(0).toUpperCase() || "?";
}

/* ---- 网页搜索兜底（Bing/Google/百度/DuckDuckGo 精简目录） ---- */

export type SearchEngineId = "bing" | "google" | "baidu" | "duckduckgo";

type SearchEngine = {
  id: SearchEngineId;
  /** 中文显示名（英文模式经 i18n 字典翻译）。 */
  label: string;
  makeUrl: (query: string) => string;
};

export const SEARCH_ENGINES: readonly SearchEngine[] = [
  { id: "bing", label: "必应", makeUrl: (q) => `https://www.bing.com/search?q=${encodeURIComponent(q)}` },
  { id: "google", label: "Google", makeUrl: (q) => `https://www.google.com/search?q=${encodeURIComponent(q)}` },
  { id: "baidu", label: "百度", makeUrl: (q) => `https://www.baidu.com/s?wd=${encodeURIComponent(q)}` },
  { id: "duckduckgo", label: "DuckDuckGo", makeUrl: (q) => `https://duckduckgo.com/?q=${encodeURIComponent(q)}` }
];

const DEFAULT_ENGINE: SearchEngineId = "bing";

/** 面板本地配置（暂存 localStorage，SYS 设置体系收工后迁移 settings-store）。 */
type SpotlightSettings = { engine: SearchEngineId };

function isEngineId(v: unknown): v is SearchEngineId {
  return SEARCH_ENGINES.some((e) => e.id === v);
}

export function loadSpotlightSettings(): SpotlightSettings {
  try {
    const raw = localStorage.getItem(SPOTLIGHT_KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && isEngineId((parsed as SpotlightSettings).engine)) {
        return { engine: (parsed as SpotlightSettings).engine };
      }
    }
  } catch {
    /* 损坏配置回退默认引擎 */
  }
  return { engine: DEFAULT_ENGINE };
}

export function saveSpotlightSettings(s: SpotlightSettings): void {
  try {
    localStorage.setItem(SPOTLIGHT_KEY, JSON.stringify(s));
  } catch {
    /* ignore */
  }
}

/** 目录内的下一个引擎（未知 id 从头开始，保证恒有返回）。 */
export function cycleSearchEngine(id: SearchEngineId): SearchEngineId {
  const i = SEARCH_ENGINES.findIndex((e) => e.id === id);
  return SEARCH_ENGINES[(i + 1) % SEARCH_ENGINES.length].id;
}

/** 构造搜索 URL（查询词 encodeURIComponent；未知引擎回退默认）。 */
export function webSearchUrl(id: SearchEngineId, query: string): string {
  const e = SEARCH_ENGINES.find((x) => x.id === id) ?? SEARCH_ENGINES[0];
  return e.makeUrl(query.trim());
}

/** 用默认浏览器打开搜索（Tauri 下经 open_path 的 URL 分支；浏览器模式 window.open）。 */
export function openWebSearch(id: SearchEngineId, query: string): void {
  const url = webSearchUrl(id, query);
  void openHttpUrl(url).catch((e) => console.warn("[spotlight] 打开搜索失败", url, e));
}
