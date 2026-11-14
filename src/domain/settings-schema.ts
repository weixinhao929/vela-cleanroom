/**
 * 设置持久化的字段清单（单一事实源）。
 *
 * 同一组字段此前在四处各写一遍：settings-store 的 snapshotFor、跨窗同步的
 * SETTINGS_FIELDS、设置文件的导出载荷与 KNOWN_KEYS。新增一个持久字段要改
 * 四份，漏改同步清单的字段会在其他窗口保持旧值直到重启（已发生过）。
 *
 * 这里只放字段名与通用挑选函数——不 import store，避免领域层反向依赖。
 */
export const SETTINGS_PERSIST_FIELDS = [
  "preset",
  "themeMode",
  // 浮窗深浅档（消费方 app/FloatingThemeSync.tsx）：漏进清单时设置窗改档后
  // 其他浮窗保持旧档直到重启。
  "floatingThemeMode",
  "primaryColor",
  // 自定义主题的底色/文字配色：与 preset 配对（preset="custom" 时由它供色）。
  "customColors",
  "zoom",
  "font",
  "fontSize",
  "widgetBackground",
  "widgetOpacity",
  "settingsWindowOpacity",
  // 壁纸挑选偏好：文件夹路径 + 最近使用路径表。
  "wallpaperFolder",
  "recentWallpapers",
  "cornerRadius",
  "spacing",
  "blur",
  "general",
  "extra",
  "notifications",
  "shortcuts",
  // 应用内快捷键：与 shortcuts 同步，改键后其他窗口实时跟随。
  "appShortcuts"
] as const;

export type SettingsPersistField = (typeof SETTINGS_PERSIST_FIELDS)[number];

/** 按清单挑字段（保持清单顺序）；用于持久化快照 / 导出 / 跨窗快照。 */
export function pickSettingsFields<T, K extends keyof T>(source: T, fields: readonly K[]): Pick<T, K> {
  const out = {} as Pick<T, K>;
  for (const key of fields) out[key] = source[key];
  return out;
}
