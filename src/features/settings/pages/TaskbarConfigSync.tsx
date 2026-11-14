/* eslint-disable react-refresh/only-export-components -- 同 TaskbarPage：本文件
   同时导出组件与对账常量/纯函数（单测与页面共用）。 */
/**
 * F-1 生效链路（模式 B）——O1（审计修复）自 TaskbarPage.tsx 拆出：本组件
 * 与页面 UI 无共享状态，独立成文件后页面 chunk 与单测边界更清晰；
 * TaskbarPage 仍 re-export 保持既有导入路径。
 *
 * 仅设置窗挂载；订阅 general.taskbar → get_taskbar_config 对账 → 不同才
 * apply_taskbar_config 整包下发。apply 返回的非致命失败项与 Err 均 toast
 * 提示，UI 不因空壳期恒 Err 而中断。串行、防抖与代际丢弃由
 * preference-actuator 统一承担。
 */
import { invoke } from "../../../lib/tauri";
import { showToast } from "../../../components/ToastHost";
import { t } from "../../../i18n-lite";
import { usePreferenceActuator, type PreferenceTarget } from "../../../lib/preference-actuator";
import { normalizeTaskbar, type TaskbarSettings } from "../../../store/settings-store";
import { resolveWindowKind } from "../../../app/window-kind";

/** 对账防抖：拖动透明度 / 半径期间切片连续变化，静默此时长后只对账 + apply 一次
 *  （与 settings-store scheduleSave 同窗口；F-13「防抖内连续拖动只触发一次」）。 */
export const TASKBAR_APPLY_DEBOUNCE_MS = 350;

/** 两侧均经 normalizeTaskbar 归一后比较：抹平键序 / `inactiveAppearance: null`
 *  等序列化差异（B4：normalizeTaskbar 现对 monitorOverrides 键排序，与 Rust
 *  HashMap 序列化序无关）。 */
export function taskbarConfigEquals(a: unknown, b: unknown): boolean {
  return JSON.stringify(normalizeTaskbar(a)) === JSON.stringify(normalizeTaskbar(b));
}

const TASKBAR_TARGET: PreferenceTarget<TaskbarSettings> = {
  id: "taskbar-config",
  shouldRun: () => resolveWindowKind() === "settings",
  debounceMs: TASKBAR_APPLY_DEBOUNCE_MS,
  select: (s) => s.general.taskbar,
  apply: async (taskbar, { isCurrent }) => {
    /* D2（审计修复）：get 与 apply 的失败分开报——读失败被报成「应用失败」
       会误导排障方向（原文案把两种失败混在一个 catch 里）。 */
    let stage: "read" | "apply" = "read";
    try {
      const rust = await invoke<TaskbarSettings>("get_taskbar_config");
      if (!isCurrent()) return;
      if (rust && taskbarConfigEquals(rust, taskbar)) return;
      stage = "apply";
      const failed = await invoke<string[]>("apply_taskbar_config", { config: taskbar });
      if (!isCurrent()) return;
      if (failed && failed.length > 0)
        showToast(t("任务栏配置部分未生效：{parts}", { parts: failed.join("、") }), "error");
    } catch (err) {
      if (!isCurrent()) return;
      showToast(
        stage === "read"
          ? t("任务栏配置读取失败：{err}", { err: String(err) })
          : t("任务栏配置应用失败：{err}", { err: String(err) }),
        "error"
      );
    }
  }
};

/**
 * FL-12 说明：本组件渲染 `null`，`t()` 只在「对账结果 / 失败」这类**事件
 * 时刻**（debounce 后的 async run）调用——现读 store 即当下语言，天然正确；
 * 拆成 useT() 反而要把订阅重挂到语言依赖上（会重置防抖、制造对账空窗）。
 */
export function TaskbarConfigSync() {
  usePreferenceActuator(TASKBAR_TARGET);
  return null;
}
