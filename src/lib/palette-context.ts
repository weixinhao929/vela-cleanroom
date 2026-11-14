/**/
import { openPath } from "./shell";
import { SYNC_EVENTS } from "./sync/events";
import { isTauri, invoke } from "./tauri";
import type { Command } from "./commands";

/** 常见桌面浏览器进程名（小写，含尾缀变体）。 */
const BROWSERS = new Set([
  "chrome.exe",
  "msedge.exe",
  "firefox.exe",
  "opera.exe",
  "brave.exe",
  "vivaldi.exe",
  "arc.exe",
  "chromium.exe"
]);

/** 前台是否是资源管理器 / 浏览器（进程名小写匹配）。 */
export function classifyForeground(processName: string): "explorer" | "browser" | null {
  const p = processName.toLowerCase();
  if (p === "explorer.exe") return "explorer";
  if (BROWSERS.has(p)) return "browser";
  return null;
}

import { BOOKMARKS_KEY_PREFIX, bookmarkKeyFor } from "./storage-keys";
export { BOOKMARKS_KEY_PREFIX, bookmarkKeyFor };

/** 布局主键与保留视图名同命名空间（`…widgets.<view>.v1` 的 view 取 trash 等名字
 *  时其实是元数据键），扫实例时必须排除——与 widget/store/persist/keys 同口径。 */
const LAYOUT_MAIN_RE = /^focus-desk\.screen\.\d+\.widgets\.(.+?)\.v1$/;
const RESERVED_VIEWS = new Set(["view", "views", "trash", "templates"]);

/**
 * 找一块**存活**的书签组件实例 id（任一屏 / 视图的布局里 type === "bookmarks"）。
 *
 * 面板收藏此前只按「已存在的 focus-desk.bookmarks.* 键」选落点：用户从没在
 * 组件里编辑过（默认书签表只在内存里，没落盘）时没有键 → 收藏写进 `palette`
 * 兜底桶，桌面上的书签组件永远看不到。按布局里的真实实例落点才能「收藏即出现」。
 */
function liveBookmarkInstanceId(): string | null {
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key) continue;
    const m = LAYOUT_MAIN_RE.exec(key);
    if (!m || RESERVED_VIEWS.has(m[1])) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(localStorage.getItem(key) ?? "[]");
    } catch {
      continue;
    }
    if (!Array.isArray(parsed)) continue;
    for (const x of parsed) {
      if (!x || typeof x !== "object") continue;
      const { id, type } = x as { id?: unknown; type?: unknown };
      if (typeof id === "string" && type === "bookmarks") return id;
    }
  }
  return null;
}

/**
 * 广播书签表已变（P1-10）：同窗事件覆盖命令面板与桌面组件同处一个 WebView
 * 的情形（launcher 的“收藏到书签组件”就跑在主小组件窗内），Tauri emit 覆盖
 * 跨窗（多屏各一块书签组件）。**载荷只有实例 id**——接收方以共享 localStorage
 * 为唯一真源重读，避免事件包与落盘表在竞态中互相覆盖。
 *
 * @param instanceId - 被写入的书签组件实例 id。
 */
function emitBookmarksSync(instanceId: string): void {
  const detail = { instanceId };
  try {
    window.dispatchEvent(new CustomEvent(SYNC_EVENTS.bookmarks, { detail }));
  } catch {
    // CustomEvent 不可用（极端环境）：下面还有 Tauri 通道。
  }
  if (!isTauri()) return;
  void import("@tauri-apps/api/event")
    .then(({ emit }) => emit(SYNC_EVENTS.bookmarks, detail))
    .catch(() => {
      // 静默：已落共享 localStorage，远端下次挂载/编辑时以 LS 为准。
    });
}

/** 书签组件实例的收藏落点：localStorage 键型与 BookmarksWidget 一致
 *  （focus-desk.bookmarks.<instanceId>，数组 {id,name,url}）。
 *
 *  P1-10：写入后广播 `sync:bookmarks`，已挂载的组件即时重读（此前注释宣称
 *  「widget-config 的广播让组件自愈」+「30s 自刷」，代码里两样都不存在：
 *  组件只在挂载时读一次，于是面板收藏后桌面组件永不出现、其下一次本地编辑
 *  还会以内存旧表整表回写把新收藏抹掉）。 */
function appendBookmark(url: string, name: string): boolean {
  let target: string | null = liveBookmarkInstanceId();
  if (!target) {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && key.startsWith(BOOKMARKS_KEY_PREFIX)) {
        target = key.slice(BOOKMARKS_KEY_PREFIX.length);
        break;
      }
    }
  }
  const id = target ?? "palette";
  const key = bookmarkKeyFor(id);
  // 写前现读：面板与组件同处一个 LS，读-改-写之间没有 await，单线程内不会
  // 与组件的整表写交错；组件侧负责「写前重读合并」（见 BookmarksWidget.persist）。
  let arr: unknown;
  try {
    arr = JSON.parse(localStorage.getItem(key) ?? "[]");
  } catch {
    arr = [];
  }
  if (!Array.isArray(arr)) arr = [];
  // id 形如 BookmarksWidget 的新增条目（时间戳前缀 + 随机后缀），排序口径一致。
  const next = [
    ...(arr as { id?: string; name?: string; url?: string }[]),
    { id: `${Date.now()}-${crypto.randomUUID().slice(0, 8)}`, name, url }
  ];
  try {
    localStorage.setItem(key, JSON.stringify(next));
  } catch {
    return false;
  }
  emitBookmarksSync(id);
  return true;
}

/** 探测结果：前台进程 + 解析出的路径/URL。 */
export type ForegroundContext = {
  type: "explorer" | "browser";
  value: string;
};

/** 一次性探测（面板打开时调；非 Tauri / 全屏 / 失败为 null）。
 *  前台信息取「呼出前快照」（get_summon_foreground）：全局热键 dispatch
 *  在窗口编排前抓的真正前台——面板打开后再取只会得到 Vela 自己。 */
export async function probeForegroundContext(): Promise<ForegroundContext | null> {
  if (!isTauri()) return null;
  try {
    const fg = await invoke<{ process_name: string; window_title: string; is_fullscreen: boolean } | null>(
      "get_summon_foreground"
    );
    if (!fg || fg.is_fullscreen) return null;
    const kind = classifyForeground(fg.process_name);
    if (kind === "explorer") {
      const path = await invoke<string | null>("read_explorer_path");
      if (path && path.trim()) return { type: "explorer", value: path.trim() };
      return null;
    }
    if (kind === "browser") {
      const url = await invoke<string | null>("read_browser_url");
      if (url && /^https?:\/\//i.test(url.trim())) return { type: "browser", value: url.trim() };
      return null;
    }
    return null;
  } catch {
    return null;
  }
}

/** 由探测结果构建上下文命令段。 */
export function buildContextCommands(ctx: ForegroundContext, tr: (zh: string) => string, close: () => void): Command[] {
  const group = tr("当前窗口");
  const copyPath = (text: string, done: string) => () => {
    close();
    if (isTauri()) void invoke("copy_text_to_clipboard", { text }).catch(() => {});
    void import("../components/ToastHost").then(async ({ pushAppToast }) => {
      const { t } = await import("../i18n-lite");
      pushAppToast(t(done), "", "info");
    });
  };
  if (ctx.type === "explorer") {
    return [
      {
        id: "ctx-copy-folder",
        label: tr("复制当前文件夹路径"),
        group,
        hint: ctx.value,
        keywords: ["copy", "path", "folder", "复制", "路径", "explorer"],
        run: copyPath(ctx.value, "已复制路径")
      },
      {
        id: "ctx-terminal",
        label: tr("在终端打开"),
        group,
        keywords: ["terminal", "wt", "powershell", "cmd", "终端"],
        run: () => {
          close();
          if (isTauri()) void invoke("open_terminal_at", { path: ctx.value }).catch(() => {});
        }
      }
    ];
  }
  return [
    {
      id: "ctx-copy-url",
      label: tr("复制当前页网址"),
      group,
      hint: ctx.value.slice(0, 80),
      keywords: ["copy", "url", "复制", "网址", "browser"],
      run: copyPath(ctx.value, "已复制网址")
    },
    {
      id: "ctx-bookmark",
      label: tr("收藏到书签组件"),
      group,
      keywords: ["bookmark", "书签", "收藏", "star"],
      run: () => {
        close();
        const name = titleFromUrl(ctx.value);
        const ok = appendBookmark(ctx.value, name);
        void import("../components/ToastHost").then(async ({ pushAppToast }) => {
          const { t } = await import("../i18n-lite");
          pushAppToast(ok ? t("已收藏到书签") : t("收藏失败"), "", ok ? "info" : "error");
        });
      }
    },
    {
      id: "ctx-open-url",
      label: tr("打开该网址"),
      group,
      keywords: ["open", "url", "打开"],
      run: () => {
        close();
        if (isTauri()) void openPath(ctx.value).catch(() => {});
      }
    }
  ];
}

/** URL → 展示名（host + 首段路径；解析失败回原串）。 */
export function titleFromUrl(url: string): string {
  try {
    const u = new URL(url);
    const seg = u.pathname.split("/").filter(Boolean)[0];
    return seg ? `${u.hostname}/${seg}`.slice(0, 80) : u.hostname;
  } catch {
    return url.slice(0, 80);
  }
}
