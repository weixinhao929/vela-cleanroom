/**
 * Tauri environment detection and IPC wrapper.
 * Keeps browser dev mode working by feature-detecting the Tauri runtime.
 */
import { useSyncExternalStore } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { TaskbarAppearance, TaskbarStateKey } from "../store/settings-store";

/** Rust → widget-\* 窗：主小组件窗易主（windows.rs::EVENT_PRIMARY_CHANGED）。 */
const PRIMARY_WIDGET_CHANGED_EVENT = "widget:primary-changed";

/**
 * 特性检测当前是否运行在 Tauri（桌面）环境。
 *
 * @returns true 表示 WebView 内已注入 `__TAURI_INTERNALS__`，可安全 invoke/listen。
 * @example
 * ```ts
 * if (isTauri()) void invoke("set_edit_mode", { enabled: true });
 * ```
 */
export function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/**
 * 读取当前 WebView 窗口的 label。
 *
 * @returns 窗口标识（如 `"widget-0"` / `"settings"` / `"quick-note"`）；
 *          浏览器模式或读取失败时返回 null。O(1)。
 * @throws 无。
 *
 * @example
 * ```ts
 * if (currentWindowLabel() === "settings") renderSettingsChrome();
 * ```
 */
export function currentWindowLabel(): string | null {
  if (!isTauri()) return null;
  try {
    return getCurrentWindow().label;
  } catch {
    return null;
  }
}

/** 主小组件窗标记缓存：null = 尚未从 Rust 取回。 */
let primaryWidgetFlag: boolean | null = null;
/** 取回中的 promise（并发调用共享同一次 IPC）。 */
let primaryWidgetResolving: Promise<void> | null = null;
/** `widget:primary-changed` 监听是否已挂（模块级只挂一次）。 */
let primaryWidgetWatched = false;
const primaryWidgetSubs = new Set<() => void>();

/** 写入缓存并在值变化时通知订阅者（React 订阅者据此重渲）。 */
function setPrimaryWidgetFlag(v: boolean): void {
  if (v === primaryWidgetFlag) return;
  primaryWidgetFlag = v;
  for (const cb of primaryWidgetSubs) cb();
}

/**
 * 判断本窗口是否为主小组件窗口（单例职责模式）。
 *
 * 主小组件窗（现存 `widget-*` 中槽位最小者）唯一负责驱动番茄钟 tick /
 * 通知 / 托盘 / 快捷键监听 / 外部日程落盘。多显示器下每个物理屏幕各有一个
 * widget-<i> 窗口，若全部独立跑表会把同一段专注双写、通知 ×N（D-1/D-2）。
 *
 * 取值来自 Rust 的 `is_primary_widget_window`（口径与 `windows.rs::
 * primary_widget_label` 同源），由 [`resolvePrimaryWidget`] 在启动期取回并
 * 缓存。**不写死 `"widget-0"`**：槽位映射按显示器设备名持久化，没有显示器
 * 落在 slot 0 的机器上只建 `widget-N`，写死会让整族单例职责静默停摆。
 * 缓存未就绪时的乐观值与旧行为一致（槽位 0 存在时即正确）。
 *
 * 浏览器模式（label 为 null，仅单窗口）视为 primary。
 *
 * @returns true 表示本窗口应承担全局副作用。
 * @example
 * ```ts
 * if (isPrimaryWidgetWindow()) startGlobalTicker();
 * ```
 */
export function isPrimaryWidgetWindow(): boolean {
  const label = currentWindowLabel();
  if (label === null) return true;
  if (primaryWidgetFlag !== null) return primaryWidgetFlag;
  return label === "widget-0";
}

/**
 * 启动期向 Rust 取一次「本窗是否主小组件窗」并缓存（幂等，并发共享同一 IPC）。
 *
 * 必须在依赖单例职责的异步路径（如 app-store 水合期的一次性迁移）之前
 * `await`，否则缓存未就绪时读到乐观值会静默跳过迁移/备份。
 *
 * 同时挂 `widget:primary-changed` 监听：widget 窗集增减（显示器热插拔 / 空屏
 * 对账）会让主屏职责易主，缓存不刷新的话幸存窗永远认为「不是我」，整族单例
 * 职责（外部日程落盘等）静默停摆（Rust 侧定向投递到了没挂宿主的窗口）。
 *
 * @returns 缓存就绪后 resolve；浏览器模式 / IPC 失败立即 resolve（保留乐观值）。
 * @throws 无（失败静默——桌面端缺失属正常场景，乐观值兜底）。
 */
export function resolvePrimaryWidget(): Promise<void> {
  if (!isTauri()) return Promise.resolve();
  if (!primaryWidgetWatched) {
    primaryWidgetWatched = true;
    // 事件 API 惰性动态引入：本模块是全前端的基础依赖，静态引入
    // @tauri-apps/api/event 会在模块图顶层展开它的 mock 工厂，触发
    // notification-store.sync.test 等测试的 hoist TDZ（emitMock 未初始化）。
    void import("@tauri-apps/api/event")
      .then(({ listen }) =>
        listen<string>(PRIMARY_WIDGET_CHANGED_EVENT, () => {
          // 重查而不是拿事件载荷算：口径唯一在 Rust 的 is_primary_widget_window。
          void invoke<boolean>("is_primary_widget_window")
            .then(setPrimaryWidgetFlag)
            .catch(() => {});
        })
      )
      .catch(() => {
        primaryWidgetWatched = false;
      });
  }
  if (primaryWidgetFlag !== null) return Promise.resolve();
  primaryWidgetResolving ??= invoke<boolean>("is_primary_widget_window")
    .then(setPrimaryWidgetFlag)
    .catch(() => {})
    .finally(() => {
      primaryWidgetResolving = null;
    });
  return primaryWidgetResolving;
}

/**
 * 订阅主小组件窗标记变化（`useSyncExternalStore` 的 subscribe 端）。
 *
 * @param cb - 值变化回调。
 * @returns 退订函数。
 */
export function subscribePrimaryWidget(cb: () => void): () => void {
  primaryWidgetSubs.add(cb);
  return () => {
    primaryWidgetSubs.delete(cb);
  };
}

/**
 * React 绑定：本窗是否主小组件窗（标记变化时重渲）。
 *
 * @returns 同 [`isPrimaryWidgetWindow`]，但会在 Rust 取回结果后触发重渲。
 * @example
 * ```tsx
 * const primary = usePrimaryWidgetWindow();
 * return primary ? <GlobalHosts /> : null;
 * ```
 */
export function usePrimaryWidgetWindow(): boolean {
  return useSyncExternalStore(subscribePrimaryWidget, isPrimaryWidgetWindow);
}

type InvokeArgs = Record<string, unknown>;

/**
 * 调用 Tauri 命令（IPC 门面）。
 *
 * @typeParam T - Rust 命令返回值反序列化后的类型。
 * @param cmd - 命令名（与 `src-tauri` `generate_handler!` 注册项一致）。
 * @param args - 参数对象，键为 camelCase（Tauri 自动映射到 Rust snake_case）。
 * @returns 命令执行结果 Promise。
 * @throws 浏览器模式抛 Error（调用方应据此回退 localStorage 适配器）；
 *         Rust 侧命令错误原样 reject。
 *
 * @example
 * ```ts
 * const tasks = await invoke<RustTask[]>("list_tasks");
 * ```
 */
export async function invoke<T>(cmd: string, args?: InvokeArgs): Promise<T> {
  if (!isTauri()) {
    throw new Error(`[Vela] Tauri command "${cmd}" called outside Tauri runtime`);
  }
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(cmd, args);
}

/**
 * 带超时的 IPC：给「可能被外部组件卡住」的重 IO 命令用。
 *
 * 超时只放弃**等待**（调用方按失败处理、走自己的重试节拍），不会中断 Rust
 * 侧已开始的阻塞任务。这道防线守的是「UI 不被一个永不返回的 Promise 冻住」：
 * 批量取图标用 `Promise.all` 汇总，只要有一条永不 settle，那个并发池就会
 * 永远空转，图标一个也出不来——而失败重试路径本就可以弥补一次超时。
 *
 * @param cmd - 命令名。
 * @param args - 参数对象。
 * @param timeoutMs - 超时阈值（默认 8s：正常图标提取在 100ms 量级）。
 * @returns 命令结果；超时或失败时 reject（与 {@link invoke} 同语义）。
 */
export async function invokeWithTimeout<T>(cmd: string, args?: InvokeArgs, timeoutMs = 8000): Promise<T> {
  let timer = 0;
  const timeout = new Promise<never>((_, reject) => {
    timer = window.setTimeout(
      () => reject(new Error(`[Vela] Tauri command "${cmd}" timed out after ${timeoutMs}ms`)),
      timeoutMs
    );
  });
  try {
    return await Promise.race([invoke<T>(cmd, args), timeout]);
  } finally {
    if (timer) window.clearTimeout(timer);
  }
}

/**
 * 呼出独立设置窗口（label `"settings"`）。
 *
 * 已存在的实例会先还原（unminimize）再聚焦；浏览器开发模式为 no-op，
 * 改为打开内嵌设置面板，保证设置功能在纯前端环境仍可用。
 *
 * P2-14：不再走 `WebviewWindow.getByLabel("settings")` + 直接
 * `unminimize / show / setFocus`——Tauri 2 的窗口写权限按 label 定位，
 * `getByLabel` 不校验目标，被注入的调用窗可借此弹 / 抢焦点于任意窗口。
 * 改走 Rust 侧的受控命令 `reopen_settings_window`（建窗参数的单一事实源在
 * `create_settings_window`，唤起源主线程派发，不会内联冷建 WebView2）。
 *
 * @returns 命令已提交后 resolve（窗口显示由 Rust 在主线程完成）。
 * @throws 非受信窗口 / 浏览器模式下不适用（浏览器分支直接返回）。
 */
export async function openSettingsWindow(): Promise<void> {
  if (!isTauri()) {
    const { useSettingsStore } = await import("../store/settings-store");
    useSettingsStore.getState().setSettingsOpen(true);
    return;
  }
  /* FE-1（第八轮审查 P2）：P0「关闭即销毁」后窗可能已不存在——此前这里静默
     返回，卡片深度设置/命令面板/DockTile/画布/更新提醒六个前端入口全部
     失效。Rust 命令 create-or-show 两分支齐全，调用方写入的 pending-nav 由
     新窗挂载期正常消费。 */
  await invoke("reopen_settings_window");
}

/* ---------------- 任务栏 · F-8 实时预览通道（TB-PREVIEW） ---------------- */

/**
 * 任务栏实时预览（需求 F-8）：把 `state` 的外观（合并 `overrides`）临时强制到
 * 全部任务栏并挂起状态机输出 60s；`state=null` 取消预览，回到真实求值结果。
 *
 * 与 `apply_taskbar_config`（切片变化 350ms 防抖后整包落定）是两条独立通道：
 * 预览不改配置、不落盘。Rust 端把滑动期的高频调用按 ≤80ms 步进合并下发，
 * 60s 无新提交自动取消；真实 apply / reset 亦结束预览。
 *
 * @param state - 目标状态键；null = 取消预览。
 * @param overrides - 部分外观覆盖。拖动时把编辑器里整套外观全传，保证任务栏
 *        所见与滑条一致（不依赖 Rust 侧配置存底是否已对账）。
 * @returns Rust 命令完成后 resolve；模块未就绪 / 非可信窗口 / 浏览器模式 reject。
 *
 * @example
 * ```ts
 * await previewTaskbarState("maximizedWindow", { color: "#00000080" });
 * await previewTaskbarState(null); // 取消
 * ```
 */
export async function previewTaskbarState(
  state: TaskbarStateKey | null,
  overrides?: Partial<TaskbarAppearance> | null
): Promise<void> {
  await invoke<void>("preview_taskbar_state", { state, overrides: overrides ?? null });
}
