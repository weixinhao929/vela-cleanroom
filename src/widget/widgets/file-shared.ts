/**
 * 文件条目共享域（F-14/F-17 收口）：FileEntry 类型、扩展名分类表、排序、
 * 格式化与路径工具——FileBrowserWidget / FolderPopup / DockCoverBg 等消费方
 * 单点维护，避免同一数据模型三份实现各自漂移（新增扩展名只改一处）。
 */
import {
  File,
  FileArchive,
  FileCode,
  FileImage,
  FileMusic,
  FileSpreadsheet,
  FileText,
  FileVideo,
  type LucideIcon
} from "lucide-react";
import { appLocale } from "../../i18n-lite";
import type { FileEntry } from "../../lib/file-api";

export type { FileEntry } from "../../lib/file-api";

type SortBy = "name" | "size" | "modified" | "type";
type SortOrder = "asc" | "desc";
/**/
type NameDisplay = "full" | "noext" | "noname";

/* ---- F-14 扩展名分类表（单一事实源）：图标 / 颜色 / 图片判定 / 文本可预览
        全部由它派生；图标与颜色清单此前在 fileIcon/fileColor 各写一遍。 ---- */

type ExtKind = "image" | "video" | "audio" | "archive" | "code" | "sheet" | "doc";

const EXT_KIND: Record<string, ExtKind> = (() => {
  const table: Record<string, ExtKind> = {};
  const add = (kind: ExtKind, exts: string[]) => {
    for (const e of exts) table[e] = kind;
  };
  add("image", ["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "ico"]);
  add("video", ["mp4", "mkv", "avi", "mov", "webm", "flv"]);
  add("audio", ["mp3", "wav", "flac", "ogg", "m4a"]);
  add("archive", ["zip", "rar", "7z", "tar", "gz"]);
  add("code", ["js", "ts", "tsx", "jsx", "py", "rs", "go", "java", "c", "cpp", "html", "css", "json"]);
  add("sheet", ["xls", "xlsx", "csv"]);
  add("doc", ["txt", "md", "doc", "docx", "pdf"]);
  return table;
})();

const KIND_ICON: Record<ExtKind, LucideIcon> = {
  image: FileImage,
  video: FileVideo,
  audio: FileMusic,
  archive: FileArchive,
  code: FileCode,
  sheet: FileSpreadsheet,
  doc: FileText
};

/** 按文件类型返回主题化图标色，增强可辨识度。 */
const KIND_COLOR: Record<ExtKind, string> = {
  image: "var(--tm-image, #38bdf8)",
  video: "var(--tm-video, #a78bfa)",
  audio: "var(--tm-audio, #f472b6)",
  archive: "var(--tm-archive, #f59e0b)",
  code: "var(--tm-code, #34d399)",
  sheet: "var(--tm-sheet, #4ade80)",
  doc: "var(--tm-doc, #60a5fa)"
};

/** 扩展名取法（split-pop 语义，与旧实现逐字对齐：".gitignore" → "gitignore"）。 */
export function extOf(name: string): string {
  return name.split(".").pop()?.toLowerCase() ?? "";
}

function kindOf(name: string): ExtKind | null {
  return EXT_KIND[extOf(name)] ?? null;
}

export function fileIcon(name: string): LucideIcon {
  const kind = kindOf(name);
  return kind ? KIND_ICON[kind] : File;
}

export function fileColor(name: string): string {
  const kind = kindOf(name);
  return kind ? KIND_COLOR[kind] : "var(--muted)";
}

/** 预览模式的内容分类（B5）。 */
export function isImageFile(name: string): boolean {
  return kindOf(name) === "image";
}

const TEXT_PREVIEW_EXTS: ReadonlySet<string> = new Set([
  "txt",
  "md",
  "json",
  "csv",
  "log",
  "xml",
  "html",
  "htm",
  "css",
  "js",
  "ts",
  "tsx",
  "jsx",
  "py",
  "rs",
  "go",
  "java",
  "ini",
  "yml",
  "yaml",
  "toml"
]);

export function isTextPreviewable(name: string): boolean {
  return TEXT_PREVIEW_EXTS.has(extOf(name));
}

/* ---- 名称显示 / 排序键 ---- */

/** 去掉扩展名（无扩展名或点开头的文件名原样返回）。B9 三态显示用。 */
export function stripExt(name: string): string {
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(0, i) : name;
}

/** B9 名称显示：full 完整 / noext 去扩展名 / noname 只留图标（返回空串）。 */
export function displayFileName(name: string, mode: NameDisplay): string {
  if (mode === "noext") return stripExt(name);
  if (mode === "noname") return "";
  return name;
}

/** B9 类型排序键：小写扩展名（无扩展名排最后）。 */
function extKey(name: string): string {
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(i + 1).toLowerCase() : "\uffff";
}

/** W-074 修改时间的排序键。 */
function modifiedKey(iso: string | null): number {
  if (!iso) return 0;
  const t = new Date(iso).getTime();
  return Number.isFinite(t) ? t : 0;
}

/** 名称比较器缓存（F-11）：localeCompare 每次比较都构造 ICU 比较器。 */
const collators = new Map<string, Intl.Collator>();
function collatorFor(locale: string): Intl.Collator {
  let c = collators.get(locale);
  if (!c) {
    c = new Intl.Collator(locale);
    collators.set(locale, c);
  }
  return c;
}

/**
 * W-074 排序（F-11 decorate-sort）：目录始终在前，组内按 sortBy/sortOrder。
 * B9 补「类型」（扩展名聚簇，同名扩展内再按名称）；nameOf 传入别名感知的
 * 显示名（B8：排序跟随用户看到的名字）。比较键预计算，O(n log n) 次比较
 * 不再逐对解析日期/转小写/查别名。locale 供 FolderPopup 等消费方显式指定
 * （默认跟随应用内语言）。
 */
export function sortEntries(
  list: FileEntry[],
  by: SortBy,
  order: SortOrder,
  nameOf: (e: FileEntry) => string = (e) => e.name,
  locale: string = appLocale()
): FileEntry[] {
  const dir = order === "asc" ? 1 : -1;
  const cmp = collatorFor(locale);
  const keyed = list.map((e) => ({
    e,
    lower: nameOf(e).toLowerCase(),
    ext: extKey(e.name),
    mk: modifiedKey(e.modified)
  }));
  keyed.sort((a, b) => {
    if (a.e.is_dir !== b.e.is_dir) return a.e.is_dir ? -1 : 1;
    switch (by) {
      case "size":
        return ((a.e.size ?? 0) - (b.e.size ?? 0)) * dir;
      case "modified":
        return (a.mk - b.mk) * dir;
      case "type": {
        if (a.ext !== b.ext) return cmp.compare(a.ext, b.ext) * dir;
        return cmp.compare(a.lower, b.lower) * dir;
      }
      default:
        return cmp.compare(a.lower, b.lower) * dir;
    }
  });
  return keyed.map((k) => k.e);
}

/* ---- 格式化 ---- */

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

/** F-12：Intl.DateTimeFormat 构造器按「locale|sameYear」缓存——此前每行每帧
 *  新建一次（40 行列表每帧 40 个构造器）。 */
const dtfCache = new Map<string, Intl.DateTimeFormat>();

export function formatDate(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  // P3（年份缺失）：只显「月/日」时旧文件的年份不可推断——非当年补年份。
  const sameYear = d.getFullYear() === new Date().getFullYear();
  const locale = appLocale();
  const key = `${locale}|${sameYear ? "m" : "ymd"}`;
  let dtf = dtfCache.get(key);
  if (!dtf) {
    dtf = new Intl.DateTimeFormat(
      locale,
      sameYear ? { month: "numeric", day: "numeric" } : { year: "numeric", month: "numeric", day: "numeric" }
    );
    dtfCache.set(key, dtf);
  }
  return dtf.format(d);
}
