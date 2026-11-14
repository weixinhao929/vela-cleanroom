import { useEffect } from "react";
import { listen } from "@tauri-apps/api/event";
import { isTauri, openSettingsWindow, resolvePrimaryWidget, usePrimaryWidgetWindow } from "./tauri";
import { notifyUser } from "./notifications";
import { useAppStore } from "../store/app-store";
import { useSettingsStore } from "../store/settings-store";
import { useWidgetStore } from "../widget/widget-store";
import { t } from "../i18n-lite";
import { showToast } from "../components/ToastHost";

/** Shared handler for tray / shortcut toggles: starts or pauses the pomodoro,
 *  and if a focus start was blocked (no event selected) tells the user why. */
function togglePomodoroFromSystem() {
  const started = useAppStore.getState().togglePomodoro();
  if (!started) {
    void notifyUser(t("无法开始专注"), t("请先在番茄钟小组件中选择一个专注事件。"));
  }
}

/**
 * 订阅托盘/快捷键事件并分发到各 store（中介者模式）。
 *
 * D-2/D-8：番茄钟 toggle、备份、编辑模式切换这类「单点驱动」事件只在
 * 主小组件窗口（widget-0）处理，其余窗口不再各自触发，从根上消除会话
 * 双写、通知 ×N 与幽灵报错；「呼出设置」「恢复后整体 reload」则全窗口处理。
 *
 * FL-01：主窗标记走**响应式** {@link usePrimaryWidgetWindow}（并进依赖）。
 * 旧实现在 `[]` effect 里同步读一次 `isPrimaryWidgetWindow()`——启动期缓存
 * 尚未取回时读到的是乐观值（`label === "widget-0"`），而真实主窗由 Rust 按
 * 槽位判定：没有显示器落在 slot 0 的机器只建 `widget-N`，真实主窗拿到
 * false 且 effect 永不重跑，托盘/快捷键整族静默不注册（「有时好有时坏」）。
 * 现在：缓存就绪前按乐观值决定（与旧行为一致、且随时可被纠正），
 * `widget:primary-changed` 或首次取回一旦改变标记，hook 重渲 → effect 以
 * 新值重跑 → 幂等重排监听（cleanup 先退订旧的）。
 *
 * @returns 无（副作用型 hook）；浏览器开发模式为 no-op。
 * @throws 无（订阅失败静默忽略；卸载时退订全部已建立监听）。
 *
 * @example
 * ```tsx
 * // App.tsx 顶层挂载一次：
 * useTrayEvents();
 * ```
 */
export function useTrayEvents() {
  const primary = usePrimaryWidgetWindow();

  useEffect(() => {
    if (!isTauri()) return;

    /* 兜底预热：本 hook 是托盘/快捷键的唯一注册点，不能只依赖窗口入口里
       与 React 挂载并行的 `void resolvePrimaryWidget()`（入口顺序一变，
       标记就可能迟到）。这里再 kick 一次（幂等、并发共享同一 IPC），
       完成后经 setPrimaryWidgetFlag 通知订阅 → 上面 hook 重渲 → effect 重跑。 */
    void resolvePrimaryWidget();

    const unsubs: (() => void)[] = [];
    let disposed = false;

    /* T-13（第三轮审查修复）：监听注册改逐个 await + 入列——旧实现
       Promise.all 任一 reject 时整组 unlisten 丢失，且 IIFE 无 .catch 直接
       unhandledrejection；已注册的监听全部泄漏（托盘/快捷键从此失联直到
       reload）。失败先拆已注册者再上报（不中断后续窗口逻辑）；成功路径与
       cleanup 迭代同一数组，unlisten 幂等，重复拆除无害。 */
    const register = async (job: Promise<() => void>): Promise<void> => {
      unsubs.push(await job);
    };

    void (async () => {
      try {
        if (primary) {
          await register(
            listen<string>("tray:new-task", (e) => {
              // §4.2 命令面：`vela.exe --new-task "文本"` 经首实例转发时载荷带任务
              // 标题，直接落库（persist-first）；无文本（快捷键 / 命令行不带标题）仍打开输入框。
              const text = typeof e.payload === "string" ? e.payload.trim() : "";
              if (text) {
                useAppStore.getState().addTask(text);
                showToast(`${t("已添加：")}${text}`, "ok");
                return;
              }
              window.dispatchEvent(new CustomEvent("focus-task-input"));
            })
          );
          await register(
            listen("shortcut:toggle-pomodoro", () => {
              togglePomodoroFromSystem();
            })
          );
          await register(
            listen("shortcut:toggle-edit-mode", () => {
              const { editMode, setEditMode } = useWidgetStore.getState();
              setEditMode(!editMode);
            })
          );
          //
          await register(
            listen<boolean>("tray:anticapture", (e) => {
              if (typeof e.payload !== "boolean") return;
              const { extra, setExtra } = useSettingsStore.getState();
              if (extra.antiCapture !== e.payload) setExtra({ antiCapture: e.payload });
            })
          );
          // [TB-TRAY] F-11/B1（审计修复）：托盘勾选项 / 快捷键 taskbar:toggle
          // 翻转任务栏总开关。与 anticapture 同款模式在 widget-0 处理——此前
          // 只有设置窗消费，而设置窗「关闭即销毁」：设置窗不在时托盘翻转后
          // localStorage 权威源不更新，下次启动 reconcile 还会用陈旧 LS 反向
          // 覆盖镜像，用户操作被静默撤销。setTaskbar 落 LS + 防抖镜像 +
          // state:prefs 广播；Rust 侧 apply 由托盘 worker 自己驱动，设置窗
          // 若开着，TaskbarConfigSync 对账不等时自动补齐（apply 失败的重试
          // 路径也在这里）。
          await register(
            listen<boolean>("tray:taskbar-enabled", (e) => {
              if (typeof e.payload !== "boolean") return;
              const { general, setTaskbar } = useSettingsStore.getState();
              if (general.taskbar.enabled !== e.payload) setTaskbar({ enabled: e.payload });
            })
          );
        }

        // 所有窗口都需处理：呼出设置（幂等聚焦）。
        //
        // P1-05：`app:reload-all` 的监听**已移出本 hook**——它只由 App.tsx 的
        // useTrayEvents 挂载，而 snip / launcher / super-panel / fullscreen /
        // taskbar-net 五个卫星入口不经过 App，永远收不到（既不 reload，ack
        // 闸门也解不开）。现由 lib/reload-all.ts 在每个入口 bootstrap 时安装。
        await register(
          listen("tray:open-settings", () => {
            void openSettingsWindow();
          })
        );
      } catch (err) {
        // 先拆已注册者防泄漏（未挂载卸载则由下方 cleanup 兜底），再上报。
        unsubs.forEach((f) => f());
        console.error("[tray-events] listen chain interrupted:", err);
        return;
      }
      if (disposed) {
        unsubs.forEach((f) => f());
      }
    })();

    return () => {
      disposed = true;
      unsubs.forEach((f) => f());
      // 新 effect 已按新标记重排监听前，旧的先全撤（unlisten 幂等）。
    };
  }, [primary]);
}
