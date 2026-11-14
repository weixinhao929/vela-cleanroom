/**
 * M1 十上下文注册表（机器真值）。
 *
 * 这里只登记「谁归谁」与「允许的依赖方向」，不搬目录、不改运行时行为。
 * 路径匹配按 CONTEXTS 顺序、首个命中为准；一个文件命中多个上下文会被门禁
 * 判为 ambiguous（注册表写错时立即红，而不是静默选一个）。
 *
 * 三类归属：
 *  - frontend / rust：新代码的目标目录（上下文客户端）。目录尚未创建也生效，
 *    M2 起逐上下文落代码；
 *  - legacy：存量文件的归属，仅用于依赖测量，不要求搬目录；
 *  - 未匹配任何上下文 / UI / shared 的文件必须登记在 context-registry.json。
 *
 * 新增跨上下文依赖默认禁止：要么改成事件/公开服务，要么在 ALLOWED_EDGES
 * 显式登记方向并写理由（存量边已由 context-registry.json 冻结）。
 */
export const CONTEXTS = [
  {
    id: "prefs",
    title: "偏好",
    frontend: ["src/lib/prefs/"],
    rust: ["src-tauri/src/prefs/"],
    legacy: [
      "src/store/settings-store.ts",
      "src/lib/appearance",
      "src/lib/theme-engine",
      "src/lib/style-presets",
      "src/lib/theme-ink",
      "src/lib/system-prefs",
      "src-tauri/src/settings_keys.rs",
      "src-tauri/src/settings_mirror.rs",
      "src-tauri/src/wallpaper",
      "src-tauri/src/wallpaper_compat.rs"
    ]
  },
  {
    id: "layout",
    title: "桌面布局",
    frontend: ["src/lib/layout/"],
    rust: ["src-tauri/src/layout/"],
    legacy: [
      "src/widget/widget-store.ts",
      "src/widget/store/",
      "src/widget/dock/",
      "src/widget/appdock/",
      "src/widget/shelf/",
      "src/lib/layout-frame",
      "src-tauri/src/appdock/"
    ]
  },
  {
    id: "focus",
    title: "专注与计划",
    frontend: ["src/lib/focus/"],
    rust: ["src-tauri/src/focus/"],
    legacy: [
      "src/store/app-store.ts",
      "src/store/habits-store.ts",
      "src/store/focus-segment.ts",
      "src/domain/pomodoro",
      "src/domain/focus",
      "src/domain/analytics",
      "src/domain/schedule-ingest",
      "src/lib/pomodoro",
      "src/lib/focus-aggregate",
      "src/lib/ics",
      "src/lib/holiday-update",
      "src-tauri/src/schedule_ingest.rs"
    ]
  },
  {
    id: "notify",
    title: "通知",
    frontend: ["src/lib/notify/"],
    rust: ["src-tauri/src/notify/"],
    legacy: [
      "src/widget/notifications/",
      "src/lib/notifications",
      "src/lib/system-notify",
      "src/lib/osd-events",
      "src-tauri/src/sysnotify.rs",
      "src-tauri/src/os_notify.rs"
    ]
  },
  {
    id: "system",
    title: "系统能力",
    frontend: ["src/lib/system/"],
    rust: ["src-tauri/src/system/"],
    legacy: [
      "src/lib/media",
      "src/lib/clipboard",
      "src/lib/brightness",
      "src/lib/network-info",
      "src/lib/monitors",
      "src/lib/system-stats",
      "src/lib/use-now-playing",
      "src/lib/color",
      "src-tauri/src/media.rs",
      "src-tauri/src/audio",
      "src-tauri/src/audio_events.rs",
      "src-tauri/src/sys_actions.rs",
      "src-tauri/src/clipboard.rs",
      "src-tauri/src/brightness.rs",
      "src-tauri/src/bluetooth.rs",
      "src-tauri/src/gpu.rs",
      "src-tauri/src/net_history.rs",
      "src-tauri/src/system.rs",
      "src-tauri/src/color.rs",
      "src-tauri/src/palette.rs"
    ]
  },
  {
    id: "files",
    title: "文件与启动",
    frontend: ["src/lib/files/"],
    rust: ["src-tauri/src/files/"],
    legacy: [
      "src/lib/file-api",
      "src/lib/file-dialog",
      "src/lib/gallery-api",
      "src/widget/gallery-photos.ts",
      "src/lib/sketch-api",
      "src/lib/appdock-api",
      "src/lib/preset-gallery",
      "src/lib/quarantine-prune",
      "src-tauri/src/files.rs",
      "src-tauri/src/excel.rs",
      "src-tauri/src/file_history.rs",
      "src-tauri/src/auto_organize.rs",
      "src-tauri/src/live_folder.rs",
      "src-tauri/src/launcher.rs",
      "src-tauri/src/preset_package.rs",
      "src-tauri/src/hashfile.rs"
    ]
  },
  {
    id: "shell",
    title: "窗口与桌面",
    frontend: ["src/lib/shell/"],
    rust: ["src-tauri/src/shell/"],
    legacy: [
      "src/lib/shell",
      "src/lib/window-bootstrap",
      "src/lib/layer-fade",
      "src/lib/occlusion",
      "src/lib/click-shield",
      "src/lib/dnd",
      "src-tauri/src/windows.rs",
      "src-tauri/src/window_ops.rs",
      "src-tauri/src/widget.rs",
      "src-tauri/src/monitor.rs",
      "src-tauri/src/monitor_plan.rs",
      "src-tauri/src/desktop_anchor.rs",
      "src-tauri/src/presence.rs",
      "src-tauri/src/game.rs",
      "src-tauri/src/dragdrop_patch.rs",
      "src-tauri/src/anticapture.rs",
      "src-tauri/src/tray.rs",
      "src-tauri/src/shortcuts.rs",
      "src-tauri/src/shortcut_watch.rs",
      "src-tauri/src/double_tap.rs",
      "src-tauri/src/global_input.rs",
      "src-tauri/src/cli.rs",
      "src-tauri/src/win_context.rs",
      "src-tauri/src/win_probe.rs",
      "src-tauri/src/win_shell.rs",
      "src-tauri/src/shell_open.rs",
      "src-tauri/src/snip.rs",
      "src-tauri/src/super_panel.rs",
      "src-tauri/src/process_watch.rs"
    ]
  },
  {
    id: "integrate",
    title: "集成",
    frontend: ["src/lib/integrate/"],
    rust: ["src-tauri/src/integrate/"],
    legacy: [
      "src/lib/email",
      "src/lib/todoist-push",
      "src-tauri/src/todoist.rs",
      "src-tauri/src/todoist_outbox.rs",
      "src-tauri/src/todoist_write.rs",
      "src-tauri/src/email.rs",
      "src-tauri/src/push_server.rs"
    ]
  },
  {
    id: "taskbar",
    title: "任务栏",
    frontend: ["src/lib/taskbar/"],
    rust: ["src-tauri/src/taskbar/"],
    legacy: ["src/lib/taskbar", "src-tauri/src/taskbar/", "src-tauri/src/taskbar_net.rs"]
  },
  {
    id: "ops",
    title: "更新与运维",
    frontend: ["src/lib/ops/"],
    rust: ["src-tauri/src/ops/"],
    legacy: [
      "src/lib/update-flow",
      "src/lib/update-scheduler",
      "src/lib/crash-log",
      "src/lib/boot-profile",
      "src/domain/backup",
      "src-tauri/src/system_integration/",
      "src-tauri/src/crash_dump.rs",
      "src-tauri/src/logging.rs",
      "src-tauri/src/backup.rs",
      "src-tauri/src/update_admission.rs",
      "src-tauri/src/update_sig.rs"
    ]
  }
];

/** 表示层：新 UI 文件允许落在这里；上下文规则优先于本前缀。 */
export const UI_PREFIXES = ["src/features/", "src/components/", "src/app/", "src/widget/", "src/main.tsx"];

/** 新共享基础设施的指定落点（不归属任何上下文，但也不要求搬存量）。 */
export const SHARED_PREFIXES = ["src/lib/shared/", "src-tauri/src/shared/"];

/** 生成物 / 测试夹具不参与归属检查。 */
export const SKIP_PREFIXES = ["src/types/", "src/test/"];

/**
 * 允许新增的跨上下文方向（`from->to`，UI 记为 `from->ui`）。
 * 存量边不在这里——它们冻结在 context-registry.json；这里只放「新代码也允许」
 * 的方向，新增一条必须附理由。
 */
export const ALLOWED_EDGES = new Set([
  /* layout / notify 的存量归属包含 dock/appdock/shelf/通知中心的 UI 组合；
     允许它们引用通用 UI 组件，其他上下文仍禁止反向依赖 UI。 */
  "layout->ui",
  "notify->ui",
  /* R2-9（2026-11-07）：提醒调度骨架在 notify，勿扰判据（dndSuppressing）在
     shell——「提醒该不该发」必须先问勿扰，这是 notify 消费 shell 的公开服务，
     不是反向依赖。 */
  "notify->shell",
  /* R2-8（2026-11-07）：`general.taskbar` 是偏好切片（prefs 拥有），任务栏的
     类型 / 默认值 / 归一机制随切片移入 taskbar 上下文；设置 store 读写它属于
     「偏好拥有配置」，与 prefs→layout 的同类关系一致。 */
  "prefs->taskbar",
  /* 便签数据（widget 实例数据）归 layout：提醒复用 notify 的 sourceNotify，
     损坏隔离复用 files 的 quarantine-prune；两者都是既有方向，不再新增全局例外。 */
  "layout->notify",
  "layout->files",
  /* R2-8b（2026-11-08）：番茄控制态的实现搬进 focus（`lib/focus/pomodoro-actions`）
     后，两处真实依赖跟着搬家（此前在 app-store 里，同属 focus 上下文所以不需登记）：
     - focus->notify：番茄的「结束前 30 秒预告 / 完成提示」必须经统一通知层
       （勿扰、静音、跨窗去重都在 notify），不是在这儿自造 toast；
     - focus->prefs：今日完成轮数按虚拟午夜归日，口径的唯一来源是偏好里的
       `virtualMidnightHour`（只读，不写）。 */
  "focus->notify",
  "focus->prefs",
  /* M2：托盘（shell）的「自定义任务栏外观」开关写 general.taskbar.enabled，
     写完后必须调用 prefs::service::publish 广播 state:prefs；托盘是设置写者
     之一，这条是公开服务方向的真实依赖，不是偷读内部实现。 */
  "shell->prefs"
]);

/**
 * 已评审的归属例外：门禁只做提示，不改判定。
 * 每条都要有 owner 与关闭阶段；新增例外需同步 docs/bounded-contexts.md。
 */
export const DEFERRED_OWNERSHIP = [
  {
    paths: ["src/widget/appdock/AppDockShell.tsx"],
    owner: "layout",
    reason: "启动 IPC 已在 files 的 lib/appdock-api.ts，layout 仅为调用方；layout->files 边已冻结"
  }
];

/**
 * legacy 路径匹配：
 *  - 以 `/` 结尾 = 目录前缀；
 *  - 带文件扩展名 = 精确文件；
 *  - 其余 = 模块前缀（匹配 `name`、`name.*`、`name/`、`name-*`）。
 */
export function matchesLegacy(relPath, pattern) {
  if (pattern.endsWith("/")) return relPath.startsWith(pattern);
  if (/\.[a-z0-9]+$/i.test(pattern)) return relPath === pattern;
  return (
    relPath === pattern ||
    relPath.startsWith(`${pattern}.`) ||
    relPath.startsWith(`${pattern}/`) ||
    relPath.startsWith(`${pattern}-`)
  );
}

/** 返回 { kind: "context"|"ui"|"shared"|"unowned"|"ambiguous", context?, matches? }。 */
export function classify(relPath) {
  const matches = [];
  for (const ctx of CONTEXTS) {
    const patterns = [...ctx.frontend, ...ctx.rust, ...ctx.legacy];
    if (patterns.some((p) => matchesLegacy(relPath, p))) matches.push(ctx.id);
  }
  if (matches.length > 1) return { kind: "ambiguous", matches };
  if (matches.length === 1) return { kind: "context", context: matches[0] };
  if (UI_PREFIXES.some((p) => relPath.startsWith(p))) return { kind: "ui" };
  if (SHARED_PREFIXES.some((p) => relPath.startsWith(p))) return { kind: "shared" };
  return { kind: "unowned" };
}

/** 生成稳定的边键（文件级，路径移动即换键，需显式登记）。 */
export function edgeKey(fromRel, toRel) {
  return `${fromRel} -> ${toRel}`;
}
