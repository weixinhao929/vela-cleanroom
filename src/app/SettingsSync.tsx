import { useEffect } from "react";
import { useShallow } from "zustand/react/shallow";
import { themeInputs } from "../lib/appearance-fields";
import { appearanceScopeForWindow, applyAppearance } from "../lib/appearance";
import { useSettingsStore } from "../store/settings-store";

/**
 * 把持久化的外观设置应用到 CSS 变量：启动时与任意外观设置变化时。
 * selector 用浅比较——只有外观相关值真正变化才重渲（settingsOpen 等
 * 无关 store 写入不触发）。
 *
 * 字段清单走 `themeInputs`（C4 单点）：外观字段 + 浮窗明暗档合并成唯一一份
 * 主题输入，与快照解析（resolveAppearanceSnapshot）同源。此前 selector 只有
 * 外观字段，浮窗档翻转不重绘——设置窗把「浮窗明暗」改成 dark 后要等下一次
 * 无关外观变化才上色。
 *
 * 动效环境走 `themeEnvOf`（P1-04 单点口径）：此前这里手写一份 9 字段并用
 * 窗口内的 `settings` 快照拼装，漏了 `lowPowerMotion` → 开关打开后
 * `data-low-power-motion` 恒 "0"、常驻特效继续全速跑。
 *
 * 自 App.tsx 拆出为独立模块：taskbar-net.html 精简入口也要挂它（主题
 * token 跟随），不能因此背上整个 App 组合根（画布/设置窗/托盘全家）。
 */
export function SettingsSync() {
  const settings = useSettingsStore(useShallow(themeInputs));
  const scope = appearanceScopeForWindow();
  useEffect(() => {
    applyAppearance(scope);
  }, [settings, scope]);
  // 主题模式 = 系统 时跟随操作系统明暗切换：matchMedia 变化即重跑主题引擎
  // （设置本身没变，不走落盘 / 广播，纯 CSS 变量重写）。作用域感知——
  // 设置窗 / 速记窗按浮窗深浅档重放，不被全局档盖回。
  useEffect(() => {
    if (useSettingsStore.getState().themeMode !== "system") return;
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    if (!mq) return;
    const onChange = () => applyAppearance(scope);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [settings.themeMode, scope]);
  return null;
}
