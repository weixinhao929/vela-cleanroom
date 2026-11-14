/**
 * localStorage 键 builder 单一入口（P2-9）。
 *
 * 裸 `focus-desk.*` 字符串散落全仓；instance-data 的副本/删除按前缀扫描，
 * 任一处拼错就是「布局回来了、内容没了」。新代码一律用这里的 builder。
 *
 * 2026-11 收口：门禁 `scripts/check-storage-keys.mjs` 已从「只拦
 * `focus-desk.bookmarks.*` 与 `focus-desk.pending-nav` 两条前缀」升级为
 * 「src/ 下任何 `focus-desk.*` / `mirror:*` 字面量必须来自本文件」，于是
 * 全部键族的字面量集中在这里（常量 / 前缀 / builder 三种形态）。
 * 业务模块只 import，不要再就地拼字符串。
 *
 * 三类东西常被混为一谈，边界在这里划清：
 *  - **业务键**：本文件全部条目，真实读写 localStorage；
 *  - **SQLite 镜像键**（`widget:*` / `app:*` / `lsmirror:*`）：数据库 KV 键，
 *    经 IPC 落盘，不经 localStorage，故不在此登记；
 *  - **DOM / 广播事件名**（`focus-desk:*` 冒号形态、`sync:*`、`vela:*`）：
 *    事件名不是存储键，也不在此登记。
 */

/* ══════════════════════════════════════════════════════════════════
   1 · 命名空间与按屏分区键族
   ══════════════════════════════════════════════════════════════════ */

const STORAGE_KEY_PREFIX = "focus-desk.";

/**
 * 按屏分区的键族前缀：`focus-desk.screen.<n>.…`。
 *
 * 键构建函数一律**显式收 screen 参数**、纯字符串拼接、无模块态
 * （`store/persist/keys.ts` 的 `*For` 系列即薄包装）。导入/导出路径直取任意
 * 分区，绕过 currentScreen；widget-store 里再包一层「调用时求值」。
 */
export const SCREEN_KEY_PREFIX = "focus-desk.screen.";

/** 设置窗最近管理的屏幕分区（跨重启恢复；桌面层窗口不读写）。 */
export const SETTINGS_SCREEN_KEY = "focus-desk.settings.screen";

/** 旧版全局工具条位置键（不分屏）。只读不写，作为本屏无记录时的一次性迁移来源。 */
export const LEGACY_BAR_POS_KEY = "focus-desk.bar-pos.v1";

/** 当前视图键（哪个视图是活动视图）。 */
export function screenViewKey(screen: string): string {
  return `${SCREEN_KEY_PREFIX}${screen}.widgets.view.v1`;
}

/** 视图列表键。 */
export function screenViewsKey(screen: string): string {
  return `${SCREEN_KEY_PREFIX}${screen}.widgets.views.v1`;
}

/** 回收站键。 */
export function screenTrashKey(screen: string): string {
  return `${SCREEN_KEY_PREFIX}${screen}.widgets.trash.v1`;
}

/** 命名布局模板键。 */
export function screenTemplatesKey(screen: string): string {
  return `${SCREEN_KEY_PREFIX}${screen}.widgets.templates.v1`;
}

/** 每个视图一条独立布局键。 */
export function screenLayoutKey(screen: string, view: string): string {
  return `${SCREEN_KEY_PREFIX}${screen}.widgets.${view}.v1`;
}

/**/
export function screenGroupsKey(screen: string, view: string): string {
  return `${SCREEN_KEY_PREFIX}${screen}.groups.${view}.v1`;
}

/** DOCK 配置键（按屏分区）。 */
export function screenDockKey(screen: string): string {
  return `${SCREEN_KEY_PREFIX}${screen}.dock.v1`;
}

/** 工具条位置键（按屏分区，取代 LEGACY_BAR_POS_KEY）。 */
export function screenBarPosKey(screen: string): string {
  return `${SCREEN_KEY_PREFIX}${screen}.bar-pos.v1`;
}

/** 沉浸面板尺寸键（按屏分区）。 */
export function screenExpandSizeKey(screen: string): string {
  return `${SCREEN_KEY_PREFIX}${screen}.expand-size.v1`;
}

/** 布局时间线键（`view` 为视图 id，仅存显著变更）。 */
export function screenTimelineKey(screen: string, view: string): string {
  return `${SCREEN_KEY_PREFIX}${screen}.timeline.${view}.v1`;
}

/** 组件侧栏配置前缀（成员表按 (屏, 视图) 分区，与布局键同构）。 */
export function screenShelfKeyPrefix(screen: string): string {
  return `${SCREEN_KEY_PREFIX}${screen}.shelf.`;
}

/** 该屏全部布局键的公共前缀（`storage` 事件按它过滤其它视图的改动）。 */
export function screenWidgetsKeyPrefix(screen: string): string {
  return `${SCREEN_KEY_PREFIX}${screen}.widgets.`;
}

/* ══════════════════════════════════════════════════════════════════
   2 · 按实例 id 寻址的数据桶 / 历史键
   ══════════════════════════════════════════════════════════════════ */

export const BOOKMARKS_KEY_PREFIX = "focus-desk.bookmarks.";
export function bookmarkKeyFor(instanceId: string): string {
  return `${BOOKMARKS_KEY_PREFIX}${instanceId}`;
}

export const NOTES_KEY_PREFIX = "focus-desk.notes.";
export function notesKey(instanceId: string): string {
  return `${NOTES_KEY_PREFIX}${instanceId}`;
}
export function notesTrashKey(instanceId: string): string {
  return `${notesKey(instanceId)}.trash`;
}

/**
 * 便签草稿键前缀。**刻意不**与 NOTES_KEY_PREFIX 同命名空间：`focus-desk.notes.*`
 * 会被实例枚举（listNoteInstances / 提醒扫描）当便签桶读取，而草稿不是 Note
 * 数组，会被 `loadNotes` 判成损坏并整块隔离。
 */
const NOTE_DRAFT_KEY_PREFIX = "focus-desk.note-draft.";
export function noteDraftKey(instanceId: string): string {
  return `${NOTE_DRAFT_KEY_PREFIX}${instanceId}`;
}

export const CALENDAR_KEY_PREFIX = "focus-desk.calendar.";
export function calendarKey(instanceId: string): string {
  return `${CALENDAR_KEY_PREFIX}${instanceId}.v1`;
}

export const SKETCH_KEY_PREFIX = "focus-desk.sketch.";
export function sketchKey(instanceId: string): string {
  return `${SKETCH_KEY_PREFIX}${instanceId}`;
}

export const COUNTDOWN_STATE_PREFIX = "focus-desk.countdown.state.";
export function countdownStateKey(instanceId: string): string {
  return `${COUNTDOWN_STATE_PREFIX}${instanceId}`;
}
const STOPWATCH_STATE_PREFIX = "focus-desk.stopwatch.state.";
export function stopwatchStateKey(instanceId: string): string {
  return `${STOPWATCH_STATE_PREFIX}${instanceId}`;
}

export const WIDGET_CONFIG_KEY_PREFIX = "focus-desk.widget-config.";
export function widgetConfigKey(instanceId: string): string {
  return `${WIDGET_CONFIG_KEY_PREFIX}${instanceId}.v1`;
}

const GALLERY_KEY_PREFIX = "focus-desk.gallery.";
export function galleryKey(instanceId: string): string {
  return `${GALLERY_KEY_PREFIX}${instanceId}`;
}

/** 取色器历史（结构化条目；`listAllPickerHistory` 按前缀聚合全部实例）。 */
export const COLOR_HISTORY_KEY_PREFIX = "focus-desk.cp.history.";
export function colorHistoryKey(instanceId: string): string {
  return `${COLOR_HISTORY_KEY_PREFIX}${instanceId}`;
}

/* ---- 计算器 / 单位换算：状态、历史、变量、旧分类 ---- */

const UNIT_STATE_KEY_PREFIX = "focus-desk.uc.state.";
export function unitStateKey(instanceId: string): string {
  return `${UNIT_STATE_KEY_PREFIX}${instanceId}`;
}
const UNIT_HISTORY_KEY_PREFIX = "focus-desk.uc.history.";
export function unitHistoryKey(instanceId: string): string {
  return `${UNIT_HISTORY_KEY_PREFIX}${instanceId}`;
}
/** 旧版「记住分类」键（迁移来源，读到即并入 state）。 */
const UNIT_CATEGORY_KEY_PREFIX = "focus-desk.uc.cat.";
export function unitCategoryKey(instanceId: string): string {
  return `${UNIT_CATEGORY_KEY_PREFIX}${instanceId}`;
}
/** 汇率缓存（全局一份，不按实例）。 */
export const UNIT_FX_KEY = "focus-desk.uc.fx.v1";

const CALC_HISTORY_KEY_PREFIX = "focus-desk.calc.history.";
export function calcHistoryKey(instanceId: string): string {
  return `${CALC_HISTORY_KEY_PREFIX}${instanceId}`;
}
const CALC_VARS_KEY_PREFIX = "focus-desk.calc.vars.";
export function calcVarsKey(instanceId: string): string {
  return `${CALC_VARS_KEY_PREFIX}${instanceId}`;
}

/* ---- 跨窗去重键（键尾都带当日 ISO 日期，由清扫逻辑顺带回收） ---- */

/** 截止日多档提醒去重键（`<deadlineId>.<档位>.<yyyy-mm-dd>`）。 */
export const DDL_TIER_KEY_PREFIX = "focus-desk.ddl-tier.";
export function ddlTierKey(deadlineId: string, tier: string, day: string): string {
  return `${DDL_TIER_KEY_PREFIX}${deadlineId}.${tier}.${day}`;
}

/** 番茄通知去重键（`<dedupeKey>.<yyyy-mm-dd>`）。 */
export const POMO_NOTIFY_KEY_PREFIX = "focus-desk.pomo-notify.";
export function pomoNotifyKey(dedupeKey: string, day: string): string {
  return `${POMO_NOTIFY_KEY_PREFIX}${dedupeKey}.${day}`;
}

/** 日历提醒去重键（`<instanceId>.<eventId>.<yyyy-mm-dd>`）。 */
export const CAL_REMIND_KEY_PREFIX = "focus-desk.cal-remind.";
export function calRemindKey(instanceId: string, eventId: string, day: string): string {
  return `${CAL_REMIND_KEY_PREFIX}${instanceId}.${eventId}.${day}`;
}

/** 上课提醒去重键前缀（`<sessionId>.<yyyy-mm-dd>`）。 */
export const TT_REMIND_KEY_PREFIX = "focus-desk.tt-remind.";

/* ══════════════════════════════════════════════════════════════════
   3 · 单例业务键（全局一份，无实例 / 屏维度）
   ══════════════════════════════════════════════════════════════════ */

/** 设置切片快照（SQLite 模式下镜像键为 `app:settings:v1`）。 */
export const SETTINGS_KEY = "focus-desk.settings.v1";
/** pagehide 时尚未确认的 prefs 叶子补丁（下次水合重放一次）。 */
export const PREFS_PENDING_KEY = "focus-desk.prefs-pending.v1";
/** 番茄钟配置。 */
export const POMODORO_CONFIG_KEY = "focus-desk.config.v1";
/** 番茄钟计时态（跨窗恢复用）。 */
export const POMODORO_STATE_KEY = "focus-desk.pomodoro-state.v1";
/** 跨窗番茄计时快照（活动段的实时态，重启按它续跑）。 */
export const POMODORO_LIVE_KEY = "focus-desk.pomodoro-live.v1";
/** 番茄整态快照（含模式/剩余秒数等完整字段）。 */
export const POMODORO_SNAPSHOT_KEY = "focus-desk.pomodoro-snapshot.v1";
/** 段完成待入账载荷前缀（`<mode>.<startedAt>.<yyyy-mm-dd>`）。 */
export const POMO_SEG_DONE_KEY_PREFIX = "focus-desk.pomo-seg-done.";
/** 中断待入账载荷前缀（`<毫秒时刻>.<yyyy-mm-dd>`）。 */
export const POMO_INT_LOG_KEY_PREFIX = "focus-desk.pomo-int-log.";
/** 自定义番茄事项清单。 */
export const CUSTOM_EVENTS_KEY = "focus-desk.custom-events.v1";
/** 环境音偏好（场景 + 音量）。 */
export const AMBIENCE_KEY = "focus-desk.ambience.v1";
/** 启动阶段时间轴（主窗口本地存档）。 */
export const BOOT_PROFILE_KEY = "focus-desk.boot-profile.v1";
/** 主窗口发布的共享时间轴（`{ bootAt, marks }`，跨窗口可读）。 */
export const BOOT_PROFILE_SHARED_KEY = "focus-desk.boot-profile.shared.v1";
/** 免打扰时段计划。 */
export const DND_KEY = "focus-desk.dnd.v1";
/** 远程节假日缓存。 */
export const HOLIDAYS_REMOTE_KEY = "focus-desk.holidays.remote.v1";
/** IP 归属地缓存（24h TTL）。 */
export const IPGEO_CACHE_KEY = "focus-desk.ipgeo.v1";
/** 歌词缓存（v2：含译文；升版即作废旧缓存）。 */
export const LYRICS_CACHE_KEY = "focus-desk.lyrics.cache.v2";
/** 命令面板搜索偏好（查询词 → 上次选中的条目 id）。 */
export const PALETTE_PREF_KEY = "focus-desk.palette-pref.v1";
/** 命名色板（跨实例共享）。 */
export const PALETTES_KEY = "focus-desk.palettes.v1";
/** 样式预设。 */
export const STYLE_PRESETS_KEY = "focus-desk.style-presets.v1";
/** 版本历史（更新渠道切换的记录）。 */
export const VERSION_HISTORY_KEY = "focus-desk.version-history.v1";
/** 习惯列表（全局唯一权威；旧版为按实例的 `focus-desk.habits.<id>`）。 */
export const HABITS_KEY = "focus-desk.habits.v1";
/** 习惯的旧版按实例键前缀（首次加载时迁移合并）。 */
export const LEGACY_HABITS_KEY_PREFIX = "focus-desk.habits.";
/** 应用 Dock 栏（全局一份）。 */
export const APPDOCK_KEY = "focus-desk.appdock.v1";
/** 启动台本地偏好（面板不透明度；独立窗，不进设置镜像）。 */
export const LAUNCHER_KEY = "focus-desk.launcher.v1";
/** 启动频率统计。 */
export const SPOTLIGHT_STATS_KEY = "focus-desk.launch-stats.v1";
/** 置顶应用。 */
export const SPOTLIGHT_PINNED_KEY = "focus-desk.launch-pinned.v1";
/** 已安装应用清单的磁盘缓存（6h 视为新鲜）。 */
export const APP_INDEX_KEY = "focus-desk.app-index.v1";
/** 搜索面板本地配置（引擎选择）。 */
export const SPOTLIGHT_KEY = "focus-desk.spotlight.v1";
/** 天气共享缓存槽（lat/lon 三位小数取键）。 */
export const WEATHER_CACHE_KEY = "focus-desk.weather.cache.v1";
/** 气候常年值缓存。 */
export const WEATHER_NORMALS_KEY = "focus-desk.weather.normals.v1";
/** 已推送天气预警的去重键（跨窗口共享）。 */
export const WEATHER_NOTIFIED_KEY = "focus-desk.weather.notified.v1";
/** 剪贴板卡片「明文预览遮盖」偏好。 */
export const CLIPBOARD_HIDE_PREVIEW_KEY = "focus-desk.clipboard.hidePreview.v1";
/** 任务栏升级残留：允许自动重启资源管理器。 */
export const TASKBAR_AUTORESTART_KEY = "focus-desk.taskbar.autoRestartExplorer";
/** 任务栏升级残留：本会话已自动重启过（防风暴守卫）。 */
export const TASKBAR_AUTORESTART_DONE_KEY = "focus-desk.taskbar.autoRestartDone";

/** 设置深链的冷启动兜底键（settings-nav / 命令面板 / 更新提示共用）。 */
export const PENDING_NAV_KEY = "focus-desk.pending-nav";

/* ══════════════════════════════════════════════════════════════════
   4 · 备份镜像契约（local-backup 的收集规则与键定义同处）
   ══════════════════════════════════════════════════════════════════ */

/** 浏览器时代的 legacy 快照键：仅 localStorage 持久化模式写入，不参与镜像。 */
export const LEGACY_STATE_KEY = "focus-desk.state.v1";
export const LEGACY_LOG_KEY = "focus-desk.log.v1";
/** 一次性迁移标记。 */
export const MIGRATION_FLAG_KEY = "focus-desk.migrated.v1";
/** 自动备份的当日标记与快照。 */
export const BACKUP_FLAG_KEY = "focus-desk.backup.flag";
export const BACKUP_SNAPSHOT_KEY = "focus-desk.backup.v1";
/** 崩溃日志（诊断数据，不进备份）。 */
export const CRASH_LOG_KEY = "focus-desk.crash-log.v1";

/* ---- 待办镜像基线（docs/specs/todoist-mirror.md §4） ---- */

/**
 * 镜像基线：上一次成功镜像落地后本地行的形态，是 local-wins 与删除回传的
 * 唯一事实源。主小组件窗的 window-local localStorage，单写单读。
 *
 * 2026-11 迁入 `focus-desk.*` 命名空间（旧键 `mirror:lastBaseline` 不在任何
 * 命名空间里，备份收集 / 前缀扫描都看不见它）。旧键由 `lib/mirror-baseline.ts`
 * 一次性读取回退并迁移，见 {@link LEGACY_MIRROR_BASELINE_KEY}。
 */
export const MIRROR_BASELINE_KEY = "focus-desk.mirror.lastBaseline";
/** 旧键（历史遗留，仅迁移期读一次；不要再写）。 */
export const LEGACY_MIRROR_BASELINE_KEY = "mirror:lastBaseline";

/** 命令行开关：打开跨窗同步的诊断日志（DEV 下默认开）。 */
export const DEBUG_SYNC_KEY = "focus-desk.debug-sync";

/**
 * 不参与备份的瞬态键：导航标记、迁移标记、备份标志本身、崩溃日志；
 * 另含 legacy 快照——Tauri 模式下它们只是迁移后的回滚残留，若随镜像进
 * 备份，新机器恢复时会被写回而迁移标记不会，reload 后迁移逻辑按「legacy
 * 行数更多则整表替换」把刚恢复的 SQLite 数据反向覆盖。
 *
 * 镜像基线同理排除：它是**本机派生态**（每条待办在上次镜像落地后的形态），
 * 随备份搬到另一台机器只会让 local-wins 拿错误的基线判「用户改过」，反而
 * 把陈旧行推上远端；新机器没有基线时按「未改动」处理是刻意设计的安全降级。
 */
const TRANSIENT_STORAGE_KEYS: ReadonlySet<string> = new Set([
  PENDING_NAV_KEY,
  MIGRATION_FLAG_KEY,
  BACKUP_FLAG_KEY,
  BACKUP_SNAPSHOT_KEY,
  CRASH_LOG_KEY,
  LEGACY_STATE_KEY,
  LEGACY_LOG_KEY,
  MIRROR_BASELINE_KEY,
  DEBUG_SYNC_KEY
]);

/**
 * 该 localStorage 键是否应进备份镜像。
 * `.corrupt-*` 抢救副本不进（避免损坏存证污染恢复集）。
 */
export function isMirroredStorageKey(key: string): boolean {
  return key.startsWith(STORAGE_KEY_PREFIX) && !TRANSIENT_STORAGE_KEYS.has(key) && !key.includes(".corrupt-");
}
