/**/
import { importGalleryBytes, importGalleryFile } from "./gallery-api";
import { openPath, openPaths, revealInExplorer } from "./shell";
import { isTauri, invoke } from "./tauri";
import { flushNotesToBackend, loadNotes, pickQuickNoteTarget, saveNotes, type Note } from "./layout/notes-store";
import { loadCustomShortcuts } from "../widget/shortcuts-shared";
import { loadWidgetConfig, saveWidgetConfig } from "../widget/widget-config";
import { useWidgetStore } from "../widget/widget-store";
import type { Command } from "./commands";
import type { SearchEngineId } from "./spotlight";

/** 三种互斥粘贴态。 */
export type PalettePayload =
  | { kind: "text"; text: string }
  | { kind: "files"; paths: string[] }
  | { kind: "image"; name: string; dataUrl: string };

/* ---- 模块级状态（与 paletteOpen 同款） ---- */
let payload: PalettePayload | null = null;
const listeners = new Set<() => void>();
function notify(): void {
  for (const fn of [...listeners]) fn();
}
export function subscribePayload(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
export function palettePayload(): PalettePayload | null {
  return payload;
}
export function setPalettePayload(next: PalettePayload | null): void {
  payload = next;
  notify();
}

/** WebView2 里 File 对象可能带宿主路径（Tauri 拖放注入）；能拿到才构成
 *  files 态，纯 blob 降级 image 态。 */
function filePathOf(f: File): string | undefined {
  return (f as File & { path?: string }).path;
}

/** 从 paste/drop 事件提取 payload（无有效内容为 null）。 */
export function payloadFromTransfer(dt: DataTransfer | null): PalettePayload | null {
  if (!dt) return null;
  const files = Array.from(dt.files ?? []);
  if (files.length > 0) {
    const paths = files.map(filePathOf).filter((p): p is string => !!p);
    if (paths.length > 0) return { kind: "files", paths };
    if (files.length === 1 && files[0].type.startsWith("image/")) {
      return {
        kind: "image",
        name: files[0].name || "image.png",
        dataUrl: URL.createObjectURL(files[0])
      };
    }
    return null;
  }
  const text = dt.getData?.("text/plain") ?? "";
  if (text.trim()) return { kind: "text", text: text.trim() };
  return null;
}

/** 敏感长文本截断（便签/任务标题都有长度上限语义）。 */
const MAX_PAYLOAD_TEXT = 8_000;

/** 纯 URL 判定（与 Rust is_pure_url 同口径：整段就是一个 http(s)/www 链接）。 */
export function isPureUrl(text: string): boolean {
  const t = text.trim();
  if (!t || /\s/.test(t)) return false;
  return /^https?:\/\//i.test(t) || /^www\./i.test(t);
}

/** 绝对路径判定（「前往文件夹」直达用；容忍首尾引号）。 */
export function isAbsolutePath(text: string): boolean {
  const t = text.trim().replace(/^["']|["']$/g, "");
  return /^[a-zA-Z]:[\\/]/.test(t) || /^\\\\/.test(t);
}

/** 跨屏布局键（与 widget-store 的 persist/keys.ts 同构）：可带 `.bak` 后备段。
 *  这里只用正则只读扫键——不 import persist 那条链（它会拖 sqlite 仓库 + 窗口
 *  对账进瞬时面板窗）。 */
const LAYOUT_KEY_RE = /^focus-desk\.screen\.\d+\.widgets\.([^.]+)\.v1(\.bak)?$/;
/** 与布局键同前缀的元数据键（活动视图 / 视图表 / 回收站 / 模板），值不是布局。 */
const NON_LAYOUT_VIEW_IDS: ReadonlySet<string> = new Set(["view", "views", "trash", "templates"]);

/** 从一段布局 JSON 里取第一个快捷方式实例 id（坏载荷按「没有」处理）。 */
function shortcutsIdOf(raw: string | null): string | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    for (const it of parsed) {
      if (!it || typeof it !== "object") continue;
      const o = it as { id?: unknown; type?: unknown };
      if (o.type === "shortcuts" && typeof o.id === "string" && o.id) return o.id;
    }
  } catch {
    // 损坏的主键交给调用方试 `.bak`
  }
  return null;
}

/** 找到第一个快捷方式组件实例 id（无则 null）。
 *
 * P1-14 续修（Wave 2）：此前只读 `useWidgetStore.getState().instances`——超级
 * 面板精简入口不水合 widget-store（instances 初值 `[]`，唯一水合点在
 * WidgetCanvas），于是「加入快捷方式组件」恒弹「未找到快捷方式组件」，用户
 * 明明有实例。改为两段式，均不水合：
 *  1. 内存态优先（主窗口 / 已水合窗行为与修复前完全一致，含 300ms 落盘防抖
 *     窗口内刚添加、尚未进 localStorage 的实例）；
 *  2. 未命中则扫跨窗共享的**布局键**——localStorage 是布局的权威源
 *     （widget-store persist/layout：先写 LS 再镜像 DB，读取侧 LS 优先），
 *     因此 SQLite 模式下同样能找到实例。只读、零 store 写入，不存在整表
 *     回填风险（真正写盘的是被选中实例自己的 widget-config 键）。
 */
function firstShortcutsInstance(): string | null {
  const inMemory = useWidgetStore.getState().instances.find((i) => i.type === "shortcuts")?.id;
  if (inMemory) return inMemory;
  try {
    let bakHit: string | null = null;
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key) continue;
      const m = LAYOUT_KEY_RE.exec(key);
      if (!m || NON_LAYOUT_VIEW_IDS.has(m[1])) continue;
      const id = shortcutsIdOf(localStorage.getItem(key));
      if (!id) continue;
      /* 读序与 loadInstances 一致：主键命中即用，只有主键全无命中才退 `.bak`。 */
      if (!m[2]) return id;
      bakHit ??= id;
    }
    return bakHit;
  } catch {
    return null;
  }
}

async function toast(title: string, message = ""): Promise<void> {
  try {
    const { pushAppToast } = await import("../components/ToastHost");
    const { t } = await import("../i18n-lite");
    pushAppToast(t(title), message ? t(message) : "", "info");
  } catch {
    // ignore
  }
}

/** 存为便签（速记同款：挑便签数最多的实例，无实例落兜底桶）。 */
export function appendQuickNote(text: string): void {
  const target = pickQuickNoteTarget();
  const note: Note = { id: crypto.randomUUID(), text, updatedAt: new Date().toISOString() };
  const next = [note, ...loadNotes(target)];
  saveNotes(target, next);
  /* M6：权威在 SQLite——立即冲刷一次（面板存便签是一次性动作，不等 400ms
     防抖），其它窗口随 `state:layout` 的 notes 切片刷新。P2-1：成功提示
     必须等回执，失败不能显示「已存入」。 */
  void flushNotesToBackend(target, next)
    .then(() => toast("已存入便签"))
    .catch(() => toast("便签写入失败，请稍后重试"));
}

/** 把一个文件/URL 加入快捷方式组件（无实例时 toast 提示）。 */
async function addToShortcuts(path: string, label: string): Promise<boolean> {
  const id = firstShortcutsInstance();
  if (!id) {
    void toast("未找到快捷方式组件", "先在画布添加快捷方式组件");
    return false;
  }
  const config = loadWidgetConfig(id);
  const cur = loadCustomShortcuts(config);
  const kind: "file" | "folder" | "url" = isPureUrl(path)
    ? "url"
    : path.endsWith("/") || path.endsWith("\\")
      ? "folder"
      : "file";
  const next = [...cur, { id: crypto.randomUUID(), label, path, kind }];
  saveWidgetConfig(id, { ...config, customShortcuts: next });
  return true;
}

/** 图片 dataUrl → 字节 → 图库（gallery_import_bytes）。 */
async function importImageToGallery(dataUrl: string, name: string): Promise<void> {
  const blob = await fetch(dataUrl).then((r) => r.blob());
  const buf = new Uint8Array(await blob.arrayBuffer());
  await importGalleryBytes(buf, name);
  void toast("已存入图库");
}

/**
 * 构建当前 payload 的动作命令段（面板与超级面板共用）。
 * @param tr 翻译函数
 * @param opts 引擎 / 网页搜索动作 / 面板收起回调
 */
export function buildPayloadCommands(
  tr: (zh: string) => string,
  opts: {
    engine: SearchEngineId;
    openWeb: (engine: SearchEngineId, q: string) => void;
    close: () => void;
    /**
     * P1-14（2026-10-26 全局审查 / Wave 2 续修）：本窗是否水合了 app-store。
     *
     * 超级面板精简入口（`super-panel-main.tsx`）只水合 settings-store：
     * `useAppStore.getState().addTask()` 在未水合的 store 上会以**空任务表**追加
     * 一条（localStorage 后端的整表防抖落盘会把用户全部任务覆盖成这 1 条；
     * SQLite 后端则是 `add_task` 被 `require_trusted` 拒——super-panel 不在该
     * 名单，见「创建任务」动作内的注释）。两条都不是「点一下就好」的失败，
     * 所以动作层直接给明确提示，而不是写盘或盲目 `hydrate()`。
     *
     * `加入快捷方式组件` **不再**受本开关约束：目标实例改由
     * {@link firstShortcutsInstance} 从跨窗共享的布局键解析（只读、零水合）。
     *
     * 缺省 `true` = 主窗口径（CommandPalette 与旧 `#super-panel` hash 兜底，
     * 两处都已完成水合），行为与修复前一致。
     */
    localStoresReady?: boolean;
  }
): Command[] {
  if (!payload) return [];
  const { close } = opts;
  /* 未水合窗（超级面板精简入口）的任务写动作降级为「明确提示」。
     提示文案按本模块既有约定直接传中文给 toast()——toast 内部已过 t()，
     词典（src/i18n/*，本分区不改）补齐后自动生效，无需再动调用点。 */
  const storesReady = opts.localStoresReady !== false;
  const group = tr("粘贴内容");
  if (payload.kind === "text") {
    const text = payload.text.slice(0, MAX_PAYLOAD_TEXT);
    const cmds: Command[] = [
      {
        id: "paste-note",
        label: tr("存为便签"),
        group,
        keywords: ["note", "便签", "paste", "粘贴"],
        run: () => {
          close();
          appendQuickNote(text);
        }
      },
      {
        id: "paste-task",
        label: tr("创建任务"),
        group,
        keywords: ["task", "todo", "任务", "待办"],
        run: () => {
          close();
          /* P1-11：super-panel 未水合 app-store —— 按需 hydrate 后再写单条，
             避免未水合 store 的整表落盘覆盖全部任务。`add_task` 已收口到
             Cap::Ui（super-panel 在名单内），hydrate 后可以正常写回并广播。 */
          void (async () => {
            try {
              const { hydrateApp, useAppStore } = await import("../store/app-store");
              if (!storesReady) await hydrateApp();
              useAppStore.getState().addTask(text.split("\n")[0].slice(0, 200));
              void toast(tr("已创建任务"));
            } catch (err) {
              console.error("[palette] create task failed", err);
              void toast(tr("创建任务失败"));
            }
          })();
        }
      },
      {
        id: "paste-search",
        label: tr("搜索该内容"),
        group,
        keywords: ["search", "搜索"],
        run: () => {
          close();
          opts.openWeb(opts.engine, text.split("\n")[0].slice(0, 300));
        }
      }
    ];
    if (isPureUrl(text)) {
      cmds.unshift({
        id: "paste-open-url",
        label: tr("打开网址"),
        group,
        hint: text.slice(0, 60),
        keywords: ["open", "url", "网址", "链接"],
        run: () => {
          close();
          /* P1-14：闸门拒绝（untrusted window）此前被 `.catch(() => {})` 吞掉，
             用户点「打开网址」毫无反馈。现在按真实结果提示。 */
          if (isTauri())
            void openPath(text).catch((e: unknown) => {
              console.warn("[palette] 打开网址失败", e);
              void toast(tr("打开失败"));
            });
        }
      });
    }
    return cmds;
  }
  if (payload.kind === "files") {
    const paths = payload.paths.slice(0, 32);
    const first = paths[0] ?? "";
    const many = paths.length > 1;
    const label = many ? tr("{n} 个文件").replace("{n}", String(paths.length)) : first;
    const cmds: Command[] = [
      {
        id: "paste-files-open",
        label: tr("打开"),
        group,
        hint: label,
        keywords: ["open", "打开"],
        run: () => {
          close();
          /* P1-14：逐个 `.catch(() => {})` 会把闸门拒绝变成「什么都没发生」。
             改成按实际结果提示（成功/失败都留痕，只在有失败时打扰用户）；
             仍是并发下发，多选打开的手感不变。 */
          if (!isTauri()) return;
          const targets = paths.slice(0, 8);
          void openPaths(targets).then((errs) => {
            const failed = errs.map((e, i) => (e ? { path: targets[i], error: e } : null)).filter(Boolean);
            if (failed.length === 0) return;
            for (const f of failed) console.warn("[palette] 打开失败", f!.path, f!.error);
            void toast(tr("打开失败"));
          });
        }
      },
      {
        id: "paste-files-shortcut",
        label: tr("加入快捷方式组件"),
        group,
        keywords: ["shortcut", "快捷方式", "pin"],
        run: () => {
          close();
          /* P1-14 续修（Wave 2）：不再要求本窗水合 widget-store——目标实例改由
             firstShortcutsInstance() 扫共享布局键解析（见其注释），写入的是该
             实例自己的 `focus-desk.widget-config.<id>.v1`（localStorage 缓存 +
             `layout_set_widget_config` 写后端 + `state:layout` 投影，桌面层即时生效）。
             真正的「无实例」
             才由 addToShortcuts 提示。 */
          void (async () => {
            let ok = 0;
            for (const p of paths.slice(0, 8)) if (await addToShortcuts(p, p.split(/[\\/]/).pop() ?? p)) ok++;
            if (ok > 0) void toast("已加入快捷方式");
          })();
        }
      },
      {
        id: "paste-files-copy-path",
        label: tr("复制路径"),
        group,
        keywords: ["copy", "path", "复制", "路径"],
        run: () => {
          close();
          /* P2：此前浏览器模式（无 Tauri）根本不拷，却照样提示「已复制路径」；
             IPC 失败也被 `.catch(() => {})` 吞掉。两条路径都改为真实结果回调。 */
          const text = paths.join("\n");
          if (!isTauri()) {
            void navigator.clipboard
              ?.writeText(text)
              .then(() => toast(tr("已复制路径")))
              .catch((e: unknown) => {
                console.warn("[palette] 复制路径失败", e);
                void toast(tr("复制失败，请检查剪贴板权限"));
              });
            return;
          }
          void invoke("copy_text_to_clipboard", { text })
            .then(() => toast(tr("已复制路径")))
            .catch((e: unknown) => {
              console.warn("[palette] 复制路径失败", e);
              void toast(tr("复制失败，请检查剪贴板权限"));
            });
        }
      },
      {
        id: "paste-files-reveal",
        label: tr("打开所在文件夹"),
        group,
        keywords: ["folder", "reveal", "explorer", "所在"],
        run: () => {
          close();
          if (isTauri() && first)
            void revealInExplorer(first).catch((e: unknown) => {
              console.warn("[palette] 打开所在文件夹失败", e);
              void toast(tr("打开失败"), tr("打开所在文件夹"));
            });
        }
      },
      {
        id: "paste-files-recycle",
        label: tr("移入回收站"),
        group,
        keywords: ["delete", "recycle", "删除", "回收站"],
        run: () => {
          close();
          if (isTauri())
            void (async () => {
              const { confirmDialog } = await import("../components/PromptDialog");
              const ok = await confirmDialog({
                title: tr("移入回收站"),
                message: tr("将移入 {n} 个文件").replace("{n}", String(paths.length)),
                danger: true
              });
              if (!ok) return;
              /* P2（不报假成功）：此前逐个 `.catch(() => {})` 后无条件提示
                 「已移入回收站」——文件被占用 / 无权限 / 已被移走时删除会失败，
                 用户却以为清干净了（回收站里也找不到）。现在按实际计数报。 */
              let failed = 0;
              for (const p of paths) {
                try {
                  await invoke("delete_to_recycle_bin", { path: p });
                } catch (e) {
                  failed++;
                  console.warn("[palette] 移入回收站失败", p, e);
                }
              }
              if (failed === 0) {
                void toast(tr("已移入回收站"));
              } else if (failed === paths.length) {
                void toast(tr("移入回收站失败"));
              } else {
                void toast(
                  tr("已移入 {ok} 个，{fail} 个失败")
                    .replace("{ok}", String(paths.length - failed))
                    .replace("{fail}", String(failed))
                );
              }
            })();
        }
      }
    ];
    // 单个图片文件可直入图库。
    if (paths.length === 1 && /\.(png|jpe?g|webp|gif|bmp)$/i.test(first)) {
      cmds.splice(1, 0, {
        id: "paste-files-gallery",
        label: tr("存入图库"),
        group,
        keywords: ["gallery", "图库", "image"],
        run: () => {
          close();
          if (isTauri())
            void importGalleryFile(first)
              .then(() => toast("已存入图库"))
              .catch((e: unknown) => {
                // P2-15：此前失败连 toast 都没有，用户以为存进去了。
                console.warn("[palette] 存入图库失败", e);
                toast(tr("存入图库失败"));
              });
        }
      });
    }
    return cmds;
  }
  // image blob：入图库 / 复制到剪贴板。
  const img = payload;
  return [
    {
      id: "paste-image-gallery",
      label: tr("存入图库"),
      group,
      keywords: ["gallery", "图库", "image", "图片"],
      run: () => {
        close();
        if (isTauri())
          void importImageToGallery(img.dataUrl, img.name).catch((e: unknown) => {
            /* P1-14：失败只有 console.warn 时，闸门拒绝与「已存入图库」在
               用户眼里没有区别（本条成功路径会弹 toast）。 */
            console.warn("[palette] 存入图库失败", e);
            void toast(tr("存入图库失败"));
          });
      }
    },
    {
      id: "paste-image-copy",
      label: tr("复制图片"),
      group,
      keywords: ["copy", "复制"],
      run: () => {
        close();
        // blob URL 不是 dataURL：Rust 收 base64 段，这里转一次。
        if (isTauri())
          void (async () => {
            const blob = await fetch(img.dataUrl).then((r) => r.blob());
            const reader = new FileReader();
            const dataUrl = await new Promise<string>((resolve) => {
              reader.onload = () => resolve(String(reader.result));
              reader.readAsDataURL(blob);
            });
            await invoke("copy_image_to_clipboard", { dataUrl })
              .then(() => toast(tr("已复制图片")))
              .catch((e: unknown) => {
                // P2：与路径复制同口径——失败不能再报「已复制」。
                console.warn("[palette] 复制图片失败", e);
                void toast(tr("复制失败，请检查剪贴板权限"));
              });
          })();
      }
    }
  ];
}
