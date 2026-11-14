/**
 * 外壳挂载计划（灵动岛 / 悬浮球 / 应用 Dock 各自「这一层要不要渲染」的唯一判据）。
 *
 * 背景：三层外壳此前由两个画布各自的互补布尔就地决定，同一个「谁在哪层渲染」
 * 的问题被拆成两处手写：底层 `WidgetCanvas` 用 `editMode || dock.alwaysOnTop !== true`
 * 与 `!shelf.float || editMode`，顶层 `TopWidgetCanvas` 用 `dock.alwaysOnTop === true`
 * 与 `shelf.enabled && shelf.float`，再用一个外层 `!editing` 整体包住。互补关系
 * （「不在底层就在顶层」）只存在于两行代码的巧合里——改一侧会静默出现**两处各渲染
 * 一份**或**哪层都不渲染**（前者是双岛 / 双悬浮球，后者是编辑时球凭空消失）。
 * 本模块把这份计划写成一张表：同一份输入问两次（bottom / top），互斥由同一段
 * 代码保证。
 *
 * 两条刻意保留的不对称（都不是笔误，改前先读被挂载组件自己的约定）：
 *
 *  1. **`dock.enabled` 不参与挂载**（两层都只看 `alwaysOnTop`）：`DockShell` 自己
 *     消费 `enabled`——关闭时要保持挂载播收出动画（`useIslandMounted`），硬拆会
 *     让关岛变成「瞬间消失」。热键 `DockShortcuts` 更是恒挂在 `enabled` 门控之外
 *     （关岛后还得能开岛），见 WidgetCanvas 的注释。
 *  2. **`shelf.enabled` 只在顶层参与**：`ShelfShell` 的约定是「常驻宿主，
 *     enabled=false 时 return null」（见其 `if (!config.enabled) return null` 与
 *     「首次开启提示一次」的 effect——`prevEnabled` 初值即当前 enabled，被卸载后
 *     再挂载会把首次开启提示吞掉，`enabled` 翻 false 时清理瞬态弹开的 effect 也
 *     不会再跑）。所以底层恒挂宿主、只按 `float` 分层；顶层只画真正要显示的那颗球，
 *     否则 `float=true` 时两个窗口会各画一颗（顶层是独立窗口，不共享底层的过滤）。
 *
 * 编辑态规则沿用现状：编辑时顶层窗口整体不渲染（`TopWidgetCanvas` 的 `!editing`），
 * 置顶的岛 / 悬浮球临时由底层接管，否则编辑时它们会消失且无法拖动。
 */
import { shouldMountAppDock } from "./appdock/appdock-model";

/** 画布层：桌面层窗口（bottom）/ 置顶层窗口（top）。 */
type ShellLayer = "bottom" | "top";

/** 挂载计划入参（结构化：`DockConfig` / `ShelfConfig` 可直接传入）。 */
export type ShellMountInput = {
  layer: ShellLayer;
  /** 全局编辑模式（`widget-store.editMode`）。 */
  editing: boolean;
  /** 灵动岛配置：只看 `alwaysOnTop`（`enabled` 由 DockShell 自管，见文件头）。 */
  dock: { alwaysOnTop?: boolean };
  /** 悬浮球配置：`float` 决定落在哪一层，`enabled` 只在顶层参与。 */
  shelf: { enabled: boolean; float: boolean };
  /** 本窗是不是主屏窗口（应用 Dock 仅主屏一份，判据在 shouldMountAppDock）。
   *  只有 bottom 层消费；top 层不渲染应用 Dock，可省略。 */
  primaryWindow?: boolean;
};

/** 计划结果：该层要不要渲染对应外壳。 */
type ShellMounts = {
  dock: boolean;
  shelf: boolean;
  appdock: boolean;
};

const NONE: ShellMounts = { dock: false, shelf: false, appdock: false };

/**
 * 该层的外壳挂载计划。
 *
 * 互斥（非编辑态）：`bottom.dock` 与 `top.dock` 互补，`bottom.shelf` 与 `top.shelf`
 * 互补——同一份输入问两层，必得一真一假。
 *
 * @param input - 层 / 编辑态 / 两份外壳配置 / 是否主屏窗。
 */
export function shellMounts(input: ShellMountInput): ShellMounts {
  const { layer, editing, dock, shelf, primaryWindow } = input;
  if (layer === "top") {
    /* 编辑态：置顶层整窗不渲染（WidgetCanvas 的注释：编辑时顶层窗隐藏，否则
       置顶组件 / 外壳在编辑态既看不见又拖不到）。 */
    if (editing) return NONE;
    return {
      dock: dock.alwaysOnTop === true,
      // 顶层只画「悬浮最上方」的那颗球，且只在悬浮球开着时画（见文件头不对称 2）。
      shelf: shelf.enabled && shelf.float,
      // 应用 Dock 只有桌面层一份（主屏窗口内），置顶层不渲染。
      appdock: false
    };
  }
  return {
    // 编辑态必须能拖岛；非编辑态只在「不置顶」时留在底层。
    dock: editing || dock.alwaysOnTop !== true,
    // 置顶（float）时由顶层渲染，仅编辑态临时回到底层；enabled 不参与（不对称 2）。
    shelf: editing || !shelf.float,
    appdock: shouldMountAppDock(primaryWindow === true)
  };
}
