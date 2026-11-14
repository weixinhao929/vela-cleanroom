/**
 * P1 空屏窗口对账（前端侧触发器）。
 *
 * Rust 侧按各屏持久化内容的 SQLite 镜像决定 widget-N / widget-top-N 窗口
 * 的建/销（`reconcile_widget_windows` 命令，见 monitor.rs）。本模块在每次
 * 布局/dock 落盘（**镜像写完成后**）触发一次对账：
 * - 清空某屏全部小组件/磁贴 → 该屏窗口被销毁，不再白养一个 WebView2
 *   渲染进程（约 120–170MB/屏）；
 * - 给空屏放入第一个小组件/磁贴 → 窗口即时重建；
 * - 某屏「有无置顶层内容」翻转 → 置顶窗建/销。
 *
 * 防抖 1.2s：连续拖拽/批量落盘只对账尾沿一次。此前注释把防抖当成「留给
 * SQLite 镜像写落库的时间」——那是猜时间，不是因果保证：镜像写可能因库锁/
 * 磁盘延迟超过 1.2s，Rust 读到旧内容就会漏建置顶窗（组件在两层都不显示）。
 * 现在由调用方在 setSetting 的完成回调里触发，防抖只负责合并抖动。
 */
import { invoke, isTauri } from "../lib/tauri";

const RECONCILE_DEBOUNCE_MS = 1200;

let timer: number | null = null;

function fire(): void {
  timer = null;
  // 命令失败（信任闸门 / 库读失败 / 窗口集合异常）不能静默吞掉：现场要能区分
  // 「内容判定为无」「建窗失败」「命令被拒」三种完全不同的原因。
  invoke("reconcile_widget_windows").catch((e) => {
    console.warn("[widget] window reconcile failed", e);
  });
}

/**
 * 触发一次 Rust 侧窗口对账（浏览器模式 no-op）。
 *
 * @param immediate - 立即对账（跳过 1.2s 防抖）。仅用于「层级归属翻转」这类
 *   由用户操作直接决定、且组件正在等待新窗口出现的边沿：延后 1.2s 意味着
 *   组件在桌面层已被过滤掉、置顶层还没建出来，用户看到的就是「设置完就消失
 *   了」。其余内容边沿继续防抖。
 */
export function scheduleWidgetWindowReconcile(immediate = false): void {
  if (!isTauri()) return;
  if (timer !== null) {
    window.clearTimeout(timer);
    timer = null;
  }
  if (immediate) {
    fire();
    return;
  }
  timer = window.setTimeout(fire, RECONCILE_DEBOUNCE_MS);
}
