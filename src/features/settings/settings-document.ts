/**
 * 设置文件（导出 / 导入）的唯一形状层。
 *
 * 此前这两个函数住在 1604 行的 GeneralPage 里（≈255 行、零 JSX）：导出载荷、
 * 已知键白名单、逐字段 setter、旧字段兼容、导入后的 Rust 对账全在页面里；
 * 同一组设置字段在页面与 store 侧共有五处枚举，页面的两处没有漂移锁。
 *
 * 现在：
 *  - 字段清单来自 domain/settings-schema（与持久化 / 跨窗同步同源）；
 *  - `serializeSettingsDocument` 只负责把 store + 屏幕快照拼成文件载荷；
 *  - `parseSettingsDocument` 只做纯解析（类型核对、白名单、旧字段兼容），
 *    返回 patch / 布局数据 / warnings；
 *  - `applySettingsPatch` 用一张 setter 表落库，页面只保留对话框与 toast。
 *
 * 与「完整备份」的边界（B8）：本文件是「设置导出」这一独立产品功能的形状层，
 * 文件带 `version` + 设置字段 + 布局快照；完整备份（`vela-backup-*.json` /
 * vela-*.json）的形状与版本迁移归 `domain/backup-validate.ts`。两者都不混用
 * 对方的载荷——`parseSettingsDocument` 的已知键白名单天然拒收备份文件
 * （备份带 `schemaVersion` 而非 `version`，且没有设置字段），反之亦然。
 */
import { APP_SHORTCUT_IDS } from "../../lib/shortcuts";
import { applySystemPreferences } from "../../lib/system-prefs";
import { useSettingsStore, type SettingsState } from "../../store/settings-store";
import {
  currentScreenId,
  exportScreenLayoutSnapshots,
  importScreenLayoutSnapshot,
  loadGroups,
  loadInstances,
  reconcileDockTiles,
  useWidgetStore
} from "../../widget/widget-store";
import { pickSettingsFields, SETTINGS_PERSIST_FIELDS, type SettingsPersistField } from "../../domain/settings-schema";

const SETTINGS_DOCUMENT_VERSION = 2;

/** 布局 / 视图相关顶层键（设置字段之外的文件内容）。 */
const SETTINGS_DOCUMENT_LAYOUT_KEYS = [
  "activeView",
  "viewsList",
  "views",
  "groups",
  "screens",
  "widgetLayout"
] as const;

const KNOWN_KEYS = new Set<string>(["version", ...SETTINGS_PERSIST_FIELDS, ...SETTINGS_DOCUMENT_LAYOUT_KEYS]);

type FieldKind = "string" | "number" | "object" | "array";

const FIELD_KINDS: Record<SettingsPersistField, FieldKind> = {
  preset: "string",
  themeMode: "string",
  floatingThemeMode: "string",
  primaryColor: "string",
  customColors: "object",
  zoom: "number",
  font: "string",
  fontSize: "number",
  widgetBackground: "string",
  widgetOpacity: "number",
  settingsWindowOpacity: "number",
  wallpaperFolder: "string",
  recentWallpapers: "array",
  cornerRadius: "number",
  spacing: "number",
  blur: "number",
  general: "object",
  extra: "object",
  notifications: "object",
  shortcuts: "object",
  appShortcuts: "object"
};

function matchesKind(kind: FieldKind, value: unknown): boolean {
  switch (kind) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "array":
      return Array.isArray(value);
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value);
  }
}

type SettingsDocumentPatch = Partial<Record<SettingsPersistField, unknown>>;

type SettingsDocumentLayout = {
  activeView?: string;
  screens?: Record<string, unknown>;
  viewsList?: unknown[];
  views?: unknown;
  groups?: unknown;
  widgetLayout?: Record<string, unknown>;
};

type SettingsDocumentParse =
  | { ok: false }
  | {
      ok: true;
      version: number;
      patch: SettingsDocumentPatch;
      layout: SettingsDocumentLayout;
      warnings: string[];
    };

/** 导出载荷：设置字段 + 全屏布局快照 + 旧版三字段兼容副本。 */
type SettingsDocument = {
  version: number;
  activeView: string;
  viewsList: { id: string; name: string }[];
  views: Record<string, unknown>;
  groups: Record<string, unknown>;
  screens: Record<string, unknown>;
} & Record<SettingsPersistField, unknown>;

/**
 * 仅做 JSON 解析与字段择取（纯函数，可单测）：未知键忽略，已知字段类型
 * 不符时记一条 warning 并跳过，绝不把坏值交给 setter。
 */
export function parseSettingsDocument(raw: string): SettingsDocumentParse {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { ok: false };
  }
  /* P1：至少含一个已知顶层字段才当设置文件处理——此前任意合法 JSON
     （空对象 / vela-backup 完整备份 / 无关文件）也都报「导入成功」。 */
  if (typeof data !== "object" || data === null || Array.isArray(data)) return { ok: false };
  const record = data as Record<string, unknown>;
  if (!Object.keys(record).some((k) => KNOWN_KEYS.has(k) && record[k] !== undefined)) return { ok: false };

  const patch: SettingsDocumentPatch = {};
  const warnings: string[] = [];
  for (const field of SETTINGS_PERSIST_FIELDS) {
    if (!(field in record)) continue;
    if (matchesKind(FIELD_KINDS[field], record[field])) patch[field] = record[field];
    else warnings.push(`${field}: type mismatch, ignored`);
  }

  const layout: SettingsDocumentLayout = {};
  if (typeof record.activeView === "string") layout.activeView = record.activeView;
  else if (record.activeView !== undefined) warnings.push("activeView: type mismatch, ignored");
  if (Array.isArray(record.viewsList)) layout.viewsList = record.viewsList;
  else if (record.viewsList !== undefined) warnings.push("viewsList: type mismatch, ignored");
  for (const key of ["views", "groups"] as const) {
    if (record[key] === undefined) continue;
    if (typeof record[key] === "object" && record[key] !== null && !Array.isArray(record[key]))
      layout[key] = record[key];
    else warnings.push(`${key}: type mismatch, ignored`);
  }
  if (record.screens !== undefined) {
    if (typeof record.screens === "object" && record.screens !== null && !Array.isArray(record.screens)) {
      layout.screens = record.screens as Record<string, unknown>;
    } else {
      warnings.push("screens: type mismatch, ignored");
    }
  }
  if (record.widgetLayout !== undefined) {
    if (
      typeof record.widgetLayout === "object" &&
      record.widgetLayout !== null &&
      !Array.isArray(record.widgetLayout)
    ) {
      layout.widgetLayout = record.widgetLayout as Record<string, unknown>;
    } else {
      warnings.push("widgetLayout: type mismatch, ignored");
    }
  }

  const version = typeof record.version === "number" && Number.isFinite(record.version) ? record.version : 1;
  return { ok: true, version, patch, layout, warnings };
}

type FieldSetter = (state: SettingsState, value: unknown) => void;

/* 字段 → setter：导入侧不再逐字段手写 if。所有 setter 自带清洗，解析层
   只保证「类型大类」正确。 */
const FIELD_SETTERS: Record<SettingsPersistField, FieldSetter> = {
  preset: (st, v) => {
    if (typeof v === "string" && v) st.setPreset(v as SettingsState["preset"]);
  },
  themeMode: (st, v) => st.setThemeMode(v as SettingsState["themeMode"]),
  floatingThemeMode: (st, v) => st.setFloatingThemeMode(v as SettingsState["floatingThemeMode"]),
  primaryColor: (st, v) => {
    if (typeof v === "string" && v) st.setPrimaryColor(v);
  },
  customColors: (st, v) => st.setCustomColors(v as Parameters<SettingsState["setCustomColors"]>[0]),
  zoom: (st, v) => st.setZoom(v as number),
  font: (st, v) => st.setFont(v as string),
  fontSize: (st, v) => st.setFontSize(v as number),
  widgetBackground: (st, v) => st.setWidgetBackground(v as string),
  widgetOpacity: (st, v) => st.setWidgetOpacity(v as number),
  settingsWindowOpacity: (st, v) => st.setSettingsWindowOpacity(v as number),
  wallpaperFolder: (st, v) => st.setWallpaperFolder(v as string),
  recentWallpapers: (st, v) => {
    if (!Array.isArray(v)) return;
    for (const p of v) if (typeof p === "string" && p) st.pushRecentWallpaper(p);
  },
  cornerRadius: (st, v) => st.setCornerRadius(v as number),
  spacing: (st, v) => st.setSpacing(v as number),
  blur: (st, v) => st.setBlur(v as number),
  general: (st, v) => st.setGeneral(v as Parameters<SettingsState["setGeneral"]>[0]),
  extra: (st, v) => st.setExtra(v as Parameters<SettingsState["setExtra"]>[0]),
  notifications: (st, v) => st.setNotifications(v as Parameters<SettingsState["setNotifications"]>[0]),
  shortcuts: (st, v) => st.setShortcuts(v as Parameters<SettingsState["setShortcuts"]>[0]),
  appShortcuts: (st, v) => {
    if (typeof v !== "object" || v === null || Array.isArray(v)) return;
    const source = v as Record<string, { enabled?: unknown; accel?: unknown }>;
    for (const id of APP_SHORTCUT_IDS) {
      const raw = source[id];
      if (!raw) continue;
      const patch: { enabled?: boolean; accel?: string } = {};
      if (typeof raw.enabled === "boolean") patch.enabled = raw.enabled;
      if (typeof raw.accel === "string" && raw.accel.trim()) patch.accel = raw.accel.trim();
      if (Object.keys(patch).length > 0) st.setAppShortcut(id, patch);
    }
  }
};

/** 把解析出的设置字段逐项交给 setter（顺序即清单顺序，preset 最先）。 */
export function applySettingsPatch(patch: SettingsDocumentPatch): void {
  const state = useSettingsStore.getState();
  for (const field of SETTINGS_PERSIST_FIELDS) {
    if (field in patch) FIELD_SETTERS[field](state, patch[field]);
  }
}

/** 导出：设置字段 + 全屏布局快照（跨窗权威源直读 localStorage）。 */
export function serializeSettingsDocument(): SettingsDocument {
  const state = useSettingsStore.getState();
  const ws = useWidgetStore.getState();
  // 编组随布局同出；screens 携带全部屏幕分区（多显示器布局此前不进备份）。
  const screens = exportScreenLayoutSnapshots();
  /* B6：旧三字段从 screens 快照派生——快照直读 localStorage（跨窗权威源），
     不受设置窗 widget-store 水合竞态影响。快照缺当前屏时退回内存 store。 */
  const curScreen = screens[currentScreenId()];
  const viewsList = curScreen?.views ?? ws.views;
  const layouts: Record<string, unknown> = {};
  const groupsByView: Record<string, unknown> = {};
  if (curScreen) {
    Object.assign(layouts, curScreen.layouts);
    Object.assign(groupsByView, curScreen.groups);
  } else {
    for (const v of ws.views) {
      layouts[v.id] = loadInstances(v.id);
      groupsByView[v.id] = loadGroups(v.id);
    }
  }
  for (const v of viewsList) {
    if (layouts[v.id] === undefined) layouts[v.id] = [];
    if (groupsByView[v.id] === undefined) groupsByView[v.id] = [];
  }
  return {
    version: SETTINGS_DOCUMENT_VERSION,
    ...pickSettingsFields(state, SETTINGS_PERSIST_FIELDS),
    activeView: ws.activeView,
    viewsList,
    views: layouts,
    groups: groupsByView,
    screens
  } as SettingsDocument;
}

function restoreLayout(layout: SettingsDocumentLayout): void {
  const viewsList = (layout.viewsList ?? []).filter(
    (v): v is { id: string; name: string } =>
      !!v &&
      typeof v === "object" &&
      typeof (v as Record<string, unknown>).id === "string" &&
      typeof (v as Record<string, unknown>).name === "string"
  );
  let restoredViews = false;
  if (layout.screens) {
    for (const [sid, snap] of Object.entries(layout.screens)) {
      if (!/^\d+$/.test(sid)) continue;
      restoredViews =
        importScreenLayoutSnapshot(sid, snap as { views?: unknown; layouts?: unknown; groups?: unknown }) ||
        restoredViews;
    }
  } else if (viewsList.length > 0 || layout.views) {
    restoredViews = importScreenLayoutSnapshot(currentScreenId(), {
      views: viewsList.length > 0 ? viewsList : useWidgetStore.getState().views,
      layouts: layout.views,
      groups: layout.groups
    });
  }
  if (restoredViews) {
    // 落定活动视图：导入数据已在盘上，重载目标视图（含编组）到本窗内存。
    const candidate = layout.activeView || "home";
    const wsNow = useWidgetStore.getState();
    const target = wsNow.views.some((v) => v.id === candidate) ? candidate : (wsNow.views[0]?.id ?? "home");
    if (target !== wsNow.activeView) wsNow.setActiveView(target);
  } else if (layout.widgetLayout?.instances) {
    useWidgetStore.getState().importLayout(JSON.stringify({ instances: layout.widgetLayout.instances }));
  }
  if (restoredViews || layout.widgetLayout?.instances) {
    // 绑定实例可能已随导入消失：磁贴对账降级（读防抖缓冲，不必先落盘）。
    reconcileDockTiles();
  }
}

/** 导入文本的应用入口（桌面对话框与浏览器 input 两条取文路径共用）。 */
export async function importSettingsDocument(raw: string): Promise<"ok" | "fail"> {
  const parsed = parseSettingsDocument(raw);
  if (!parsed.ok) return "fail";
  try {
    applySettingsPatch(parsed.patch);
    restoreLayout(parsed.layout);
    /* P2 / S4：系统级开关的 Rust 副作用只挂在手动拨开关的路径上——导入后
       store 与注册表/桌面实际状态脱节，下次打开常规页会被对账「纠正」回来
       （导入值静默失效）。落定后经偏好执行器下发并 **await 到落定**：与设置
       页开关共用同一条串行链、同一份「get 对账 + 失败回标」，不再是
       fire-and-forget（导入路径此前真的把桌面图标写成反的：0x7402 是切换）。 */
    await applySystemPreferences();
    return "ok";
  } catch {
    return "fail";
  }
}
