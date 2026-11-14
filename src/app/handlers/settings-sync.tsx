/**
 * F7（组合根瘦身）：设置→Rust 单向推送桥 + 设置窗专属水合/对账组件。
 * 职责原居 App.tsx，按域拆出；行为与注释原样迁移。
 *
 * 2026-11-04：下发策略统一到 `usePreferenceActuator`——挂载对账、串行、
 * 合并、代际丢弃与失败可见各一处；本文件只保留每个偏好自己的 get/apply
 * 握手。目标对象定义在模块级，保证 select 身份稳定。
 */
import { useEffect } from "react";
import { invoke } from "../../lib/tauri";
import { usePreferenceActuator, type PreferenceTarget } from "../../lib/preference-actuator";
import { AUTOSTART_TARGET, DESKTOP_ICONS_TARGET } from "../../lib/system-prefs";
import { SHORTCUT_ACTIONS, normalizeAccelerator, toRustAccelerator } from "../../lib/shortcuts";
import { useWidgetStore, readPersistedSettingsScreen } from "../../widget/widget-store";
import type { SettingsState } from "../../store/settings-store";
import { resolveWindowKind } from "../window-kind";

/**
 * Hydrates the widget store in the settings window so it can list, configure
 * and manage the same widgets that live on the desktop layer. The settings
 * window renders SettingsView (not WidgetCanvas), so it must populate the
 * shared widget store itself.
 */
export function WidgetHydrate() {
  useEffect(() => {
    const store = useWidgetStore.getState();
    // P3：then 无 catch 会让 hydrate 失败变成 unhandledrejection 进崩溃日志
    //（本组件没有可降级的 UI，仅记日志）。
    void store
      .hydrate()
      .then(() => {
        // 恢复上次管理的屏幕分区：设置窗口默认只看主屏（screen 0），多显示器
        // 下用户上次切到外接屏管理时，重启后应回到同一屏（分区不存在时
        // switchScreen 会按该屏已存数据重建，拔掉的屏数据仍在，安全）。
        const saved = readPersistedSettingsScreen();
        if (saved !== "0" && saved !== useWidgetStore.getState().screenId) {
          useWidgetStore.getState().switchScreen(saved);
        }
      })
      .catch(console.error);
  }, []);
  return null;
}

/* P3（对账链串行化）：连续改键时两个 get→apply 链交错（上一轮的 get 未返回、
   下一轮已 apply），Rust 注册态在两次 apply 之间漂移。串行链现由
   preference-actuator 统一持有；run 内部吞 IPC 异常，链条永不 reject。 */
const SHORTCUT_TARGET: PreferenceTarget<SettingsState["shortcuts"]> = {
  id: "shortcuts",
  shouldRun: () => resolveWindowKind() === "settings",
  select: (s) => s.shortcuts,
  apply: async (shortcuts) => {
    const sameAsRust = (rust: Record<string, string>) =>
      SHORTCUT_ACTIONS.every((a) => normalizeAccelerator(rust[a] ?? "") === normalizeAccelerator(shortcuts[a]));
    const rust = await invoke<Record<string, string>>("get_shortcut_config");
    if (sameAsRust(rust ?? {})) return;
    const config = Object.fromEntries(SHORTCUT_ACTIONS.map((a) => [a, toRustAccelerator(shortcuts[a])]));
    await invoke<string[]>("apply_shortcut_config", { config });
  }
};

/**
 * §4.5 快捷键配置对账（仅设置窗挂载）：store.shortcuts 每次变化（录制保存/
 * 导入/远端同步/重置后重启）把整表下发给 Rust 重注册；与 Rust 当前配置等价
 * 时跳过 IPC。注册失败（组合被其他应用占用）经 `shortcut:register-failed`
 * → SystemFeedbackListeners toast 反馈，无需在此重复提示。
 */
export function ShortcutConfigSync() {
  usePreferenceActuator(SHORTCUT_TARGET);
  return null;
}

/**
 * W-131 媒体监控行为偏好下发：settings.general.media 变更（含挂载首帧）
 * 单向推送给 Rust media watcher（独占播放开关 + 会话黑名单）。持久化在前
 * 端设置层；Rust 只保存运行期副本，重启后由本 hook 的首帧推送恢复。幂等
 * 推送（set 而非 toggle），多窗口并发调用无副作用。
 *
 * blockedSessions 是整节替换的数组（每次广播/落盘后引用必变），select 用
 * NUL join 的内容摘要作依赖，避免每个无关广播包都重发一次 set_media_behavior。
 */
const MEDIA_TARGET: PreferenceTarget<{ pauseOthers: boolean; blockedKey: string }> = {
  id: "media-behavior",
  shouldRun: () => {
    const kind = resolveWindowKind();
    return kind === "settings" || kind === "widget" || kind === "snip" || kind === "taskbar-net";
  },
  select: (s) => ({
    pauseOthers: s.general.media?.pauseOthers ?? false,
    blockedKey: (s.general.media?.blockedSessions ?? []).join("\u0000")
  }),
  apply: async ({ pauseOthers, blockedKey }) => {
    const blockedSessions = blockedKey ? blockedKey.split("\u0000") : [];
    /* R4-3：推送失败此前被静默吞掉且无对账路径。先 get_media_behavior
       回读对账，Rust 侧停留旧值（IPC 失败/水合前推默认值覆盖镜像初值的启动
       窗口）时立即重推；回读失败按不一致处理推一次。 */
    let mismatch = true;
    try {
      const r = await invoke<{ pauseOthers: boolean; blockedSessions: string[] }>("get_media_behavior");
      mismatch = r.pauseOthers !== pauseOthers || r.blockedSessions.join("\u0000") !== blockedKey;
    } catch {
      /* 回读失败：按不一致处理，重推一次 */
    }
    if (!mismatch) return;
    await invoke("set_media_behavior", { pauseOthers, blockedSessions });
  }
};

export function useMediaPrefsSync() {
  usePreferenceActuator(MEDIA_TARGET);
}

/**/
const DESKTOP_DOUBLE_CLICK_TARGET: PreferenceTarget<boolean> = {
  id: "desktop-double-click",
  select: (s) => s.general.desktopDoubleClick !== false,
  apply: async (enabled) => {
    await invoke("set_desktop_double_click", { enabled });
  }
};

export function useDesktopDoubleClickSync() {
  usePreferenceActuator(DESKTOP_DOUBLE_CLICK_TARGET);
}

/**
 * 系统副作用对账（S4；仅设置窗挂载，见 `window-plan` 的 settings 表）。
 *
 * 开机启动与桌面图标显隐的**写路径**统一收敛到这里：设置页开关只写 store
 * （即时视觉反馈 + 落盘），挂载对账 / 串行下发 / 失败回标由执行器承担。
 * 此前这两项在 GeneralPage 里手写「乐观写回 → invoke → 回读校正 → 就地报错」，
 * 与执行器是两套机制；GeneralPage 里那套已随本次收敛删除。
 *
 * 目标定义在 `lib/system-prefs`（同一份定义被导入设置 / 恢复备份路径复用，
 * 后者经 `applySystemPreferences()` 走执行器同一条串行链）。
 */
export function SystemPrefsSync() {
  usePreferenceActuator(AUTOSTART_TARGET);
  usePreferenceActuator(DESKTOP_ICONS_TARGET);
  return null;
}
