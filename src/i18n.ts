/**
 * 中英词典聚合器（R3 按域拆分；运行时 API 见 i18n-lite.ts）。
 *
 * 3,308 条键按**使用点**分到 src/i18n/ 下 6 个域文件：general / style /
 * widgets / dock-taskbar / integrations / toast-errors。历史上「按第几轮审查
 * 新增」堆叠的分块注释因此消失——现在看文件名就知道该往哪加。
 *
 * 本文件只做合并，保持两个对外契约不变：
 *   - `export const ZH_TO_EN` 是词典唯一出口（i18n-lite 动态 import 它）；
 *   - 合并顺序即覆盖顺序，6 个域之间键不重复（有测试守门），故顺序无关。
 *
 * 为什么仍然合并成一个大对象而不是按域懒加载：英文模式的查表是每次渲染
 * 都可能命中的热路径（`t()` 同步返回），拆成 6 个 chunk 只是把一次加载变成
 * 六次，省不下首屏（词典本来就只在切到 English 时才拉）。
 */
import { general } from "./i18n/general";
import { style } from "./i18n/style";
import { widgets } from "./i18n/widgets";
import { dockTaskbar } from "./i18n/dock-taskbar";
import { integrations } from "./i18n/integrations";
import { toastErrors } from "./i18n/toast-errors";

export const ZH_TO_EN: Record<string, string> = {
  ...general,
  ...style,
  ...widgets,
  ...dockTaskbar,
  ...integrations,
  ...toastErrors
};
