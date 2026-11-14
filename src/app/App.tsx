/**
 * 应用根组件（按窗口类型分派渲染，组合根模式）。
 *
 * F7（组合根瘦身）：全局副作用 handler（专注/presence/通知/设置桥）按域
 * 拆到 ./handlers/*，窗口类型判定收敛到 ./window-kind；本文件只保留
 * 全局钩子与窗口分派。
 *
 * 2026-11-04：每种窗口需要挂载的 host 清单移到 `window-plan.tsx` 的
 * WINDOW_HOSTS（声明式数据，顺序即挂载顺序）；本文件不再手写分支列表。
 *
 * 三种主要形态：速记窗 / 设置窗 / 桌面小组件层。挂载托盘事件与跨窗口
 * 同步；多显示器下仅主窗口（widget-0）驱动 tick/通知（D-1），其余只读。
 */
import { useEffect } from "react";
import { useTrayEvents } from "../lib/tray-events";
import { useCrossWindowSync } from "../lib/cross-window";
import { useWallpaperTheme } from "../lib/use-wallpaper-theme";
import { usePrimaryWidgetWindow } from "../lib/tauri";
import { useMediaPrefsSync, useDesktopDoubleClickSync } from "./handlers/settings-sync";
import { resolveWindowKind } from "./window-kind";
import { planKeyFor, WINDOW_HOSTS, WindowPlanHosts } from "./window-plan";

/**
 * 应用根组件（组合根）。按 resolveWindowKind() 分派渲染；全局副作用按域
 * 挂载在 ./handlers/ 下。各窗口形态的 host 清单见 window-plan.tsx。
 *
 * @returns 当前窗口对应的界面树。
 */
export function App() {
  useTrayEvents();
  // F7：窗口类型单点解析（原 6 个 isXxxWindow 谓词收敛于此）。
  const kind = resolveWindowKind();
  // 设置窗口与桌面小组件层是两个独立 WebView：这里双向同步设置项、
  // 小组件布局与小组件配置，保证"设置改了桌面立即生效"。
  // P2-3：速记窗是无画布/无布局的卫星窗，只消费设置与主题——传
  // `settings-only` 后不再注册 widgets/dock/app/pomodoro/habits 五条通道
  // （每条都要 listen + store 订阅 + 接收时的整包清洗与 4 键 LS 写）。
  useCrossWindowSync(kind === "quick-note" ? "settings-only" : "full");
  // §4.4 壁纸派生 token：每个窗口独立拉取 + 监听 wallpaper:changed（速记窗也要跟随）。
  useWallpaperTheme();
  // W-131 媒体监控行为偏好 → Rust watcher 单向推送（幂等，多窗并发无副作用）。
  useMediaPrefsSync();
  //
  useDesktopDoubleClickSync();
  const isSettings = kind === "settings";
  // D-1：多显示器下仅主小组件窗驱动番茄钟 tick/通知与游戏暂停，其余
  // widget-* 窗口只读展示，避免同一段专注双写、通知 ×N。取值来自 Rust
  // 的 is_primary_widget_window（现存 widget-* 中槽位最小者），不再写死
  // widget-0——没有 slot 0 的机器上单例职责会静默停摆。
  const primary = usePrimaryWidgetWindow();

  // 根据窗口类型控制背景：小组件层透明（露出桌面），设置窗口也透明
  // （html + body，露出桌面的份额由「设置窗口不透明度」的 color-mix 控制）。
  useEffect(() => {
    document.body.classList.toggle("tm-widget-layer", kind === "widget" || kind === "taskbar-net");
    document.body.classList.toggle("tm-settings-layer", isSettings);
    document.documentElement.classList.toggle("tm-settings-layer", isSettings);
    return () => {
      document.body.classList.remove("tm-widget-layer", "tm-settings-layer");
      document.documentElement.classList.remove("tm-settings-layer");
    };
  }, [kind, isSettings]);

  return <WindowPlanHosts hosts={WINDOW_HOSTS[planKeyFor(kind)]} primary={primary} />;
}
