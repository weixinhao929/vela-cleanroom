/**
 * `app:reload-all` 的**单点**接收器（P1-05）。
 *
 * 恢复完整备份 / 重置全部数据（`restore-backup.ts`、`GeneralPage.resetVela`）
 * 之后，Rust 侧 SQLite 已是权威副本，其他窗口必须整体 reload 才能拿到新数据
 * 并解除各自的持久化闸门。此前这条监听的唯一挂载点是 `lib/tray-events.ts`，
 * 而 tray-events 只由 `App.tsx` 的 `useTrayEvents()` 挂载——`snip` /
 * launcher / super-panel / fullscreen / taskbar-net 五个卫星入口压根不经过
 * `App`，于是：
 *  1. 它们永远不 reload，继续用恢复前的主题/语言/选项；
 *  2. 它们在 ack 协议里已被 `suspendPersistence()` 置位，而解除只发生在
 *     reload 后（模块态归零）或 `sync:persist-resume`——成功路径不发 resume，
 *     于是闸门一直挂到进程重启，期间这些窗口的所有落盘被静默丢弃。
 *
 * 因此本模块把「所有窗口都要 reload」从注释升级成实现，由每个入口在
 * bootstrap 阶段调用一次（见 `main.tsx` / `*-main.tsx`）。
 *
 * 幂等：同一 WebView 内 `installed` 为模块级布尔，重复调用不会注册第二条监听
 * （重复 reload 会把窗口刷成死循环般的效果，且 unlisten 无人调用）。
 */
import { isTauri } from "./tauri";

/** 事件名（与 Rust `restore-backup` / `resetVela` 的广播口径一致）。 */
export const RELOAD_ALL_EVENT = "app:reload-all";

let installed = false;

/**
 * 安装 `app:reload-all` 监听（幂等；浏览器模式直接跳过——没有 Tauri 事件面，
 * 也没有需要对齐的兄弟窗口）。
 *
 * 用动态 import 而非静态：本模块被六个入口引用，其中 `main.tsx` 的浏览器
 * 开发分支不需要事件 API；动态 import 也让 jsdom 测试无需 mock `listen`。
 */
export function installReloadAllListener(): void {
  if (installed || !isTauri()) return;
  installed = true;
  void import("@tauri-apps/api/event")
    .then(({ listen }) =>
      listen(RELOAD_ALL_EVENT, () => {
        /* reload 前不写任何东西：此刻 SQLite 已是备份的权威副本，本窗内存态
           是恢复前的旧值，任何冲刷都会反噬刚恢复的数据（这正是闸门要挡的）。 */
        window.location.reload();
      })
    )
    .catch((err: unknown) => {
      /* 注册失败允许重试：下一次入口调用（例如窗口重建）会重新装。 */
      installed = false;
      console.error("[reload-all] listen failed", err);
    });
}

/** 测试隔离：复位幂等标记（生产代码不调用）。 */
export function resetReloadAllForTests(): void {
  installed = false;
}
