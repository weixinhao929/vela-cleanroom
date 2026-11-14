/**
 * 模态浮层的 Tab 焦点陷阱（§1.2）：在容器内首尾循环，不逃逸到背后的画布。
 *
 * 此前 12 个文件各写一份（CommandPalette / PromptDialog / WidgetConfigPopover /
 * GroupConfigPanel / WidgetGallery / DockTypePicker / ShelfTypePicker …）。收敛成
 * `useFocusTrap` 后仍有 6 处**在自己的 keydown 里**抄了一遍 querySelectorAll +
 * 首尾循环（PromptDialog / ShortcutCheatsheet / OnboardingOverlay / WidgetGallery /
 * timetable-shared / CommandPalette）——差异被抄没了，缺陷也被抄掉了：
 * `timetable-shared` 那份缺 IME 守卫，`a[href]` 时有时无。
 *
 * R2-6（2026-11-07 架构审查 #6）：Tab 圈现在只有**一份**实现——
 * {@link focusableIn}（选谁进圈）+ {@link trapTabKey}（按键怎么循环）。
 * `useFocusTrap` 是它的事件监听外壳；「keydown 里还有别的键要处理」的组件
 * 直接调 `trapTabKey` 即可，不必再造一个 hook。
 *
 * 约定：
 *  - IME 组合期一律不拦截（`isComposing` 时 Esc 是「取消候选」）；
 *  - `onEscape` 在 **capture** 阶段执行并 `stopPropagation`，避免画布编辑模式的
 *    Esc 监听抢先；
 *  - `escapeDefer` 返回 true 表示本次 Esc 属于上层的分层关闭（如 `.ctx-menu`
 *    开着时第一下只关菜单），本段不拦、不关闭。
 */
import { useEffect, type RefObject } from "react";

/* Q-27：`[href]` 覆盖书签条目等原生链接（旧实现逐个手写选择器时含它，收敛成
   共享钩子时漏了，会把 `<a href>` 跳过、Tab 圈断在链接前后）。 */
const FOCUSABLE = "button, input, select, textarea, a[href], [tabindex]:not([tabindex='-1']), [contenteditable='true']";

/**
 * 容器内可聚焦元素（Tab 圈的成员集合）。**唯一实现**。
 *
 * 隐藏控件（折叠区 / `display:none` / 零尺寸命中区）不得进入 Tab 圈：
 * 旧实现用 getClientRects().length 判可见。jsdom 无布局、body 也拿不到矩形，
 * 此时跳过该过滤（否则单测里 Tab 圈会变成空集）。
 */
function focusableIn(root: HTMLElement): HTMLElement[] {
  const hasLayout = typeof document !== "undefined" && document.body.getClientRects().length > 0;
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => {
    if (el.hasAttribute("disabled")) return false;
    if (el.getAttribute("aria-hidden") === "true") return false;
    /* jsdom 无布局：不做可见性过滤，否则单测里 Tab 圈会变成空集。 */
    if (!hasLayout) return true;
    if (el.getClientRects().length > 0) return true;
    /* R2-6：`visibility:hidden` / `content-visibility:hidden` 的元素也有
       clientRect，纯 rect 判据会把它们放进 Tab 圈。图库的旧实现用
       checkVisibility({checkVisibilityCSS:true}) 才判对——能力上移到共享实现，
       所有弹层一起受益。 */
    const probe = el as HTMLElement & {
      checkVisibility?: (opts?: { checkVisibilityCSS?: boolean }) => boolean;
    };
    return typeof probe.checkVisibility === "function" ? probe.checkVisibility({ checkVisibilityCSS: true }) : true;
  });
}

/** `trapTabKey` 能接受的最小键盘事件形状（原生事件与 React 合成事件都满足）。 */
type TabKeyLike = {
  key: string;
  shiftKey: boolean;
  isComposing?: boolean;
  preventDefault: () => void;
};

/**
 * 处理一次 Tab 按键：在 `root` 内首尾循环，逃到容器外时拉回。
 *
 * 返回 `true` = 本次按键已被本函数消费（调用方不要再处理 Tab）。
 * 非 Tab 键、IME 组合期、容器内无焦点元素时返回 `false`。
 */
export function trapTabKey(e: TabKeyLike, root: HTMLElement | null): boolean {
  if (e.isComposing) return false;
  if (e.key !== "Tab" || !root) return false;
  const focusables = focusableIn(root);
  if (focusables.length === 0) return false;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const ae = document.activeElement;
  if (e.shiftKey && (ae === first || !root.contains(ae))) {
    e.preventDefault();
    last.focus();
    return true;
  }
  if (!e.shiftKey && (ae === last || !root.contains(ae))) {
    e.preventDefault();
    first.focus();
    return true;
  }
  /* 落在中间：交给浏览器默认行为（保持原生 Tab 序），但仍然算「已进入陷阱」。 */
  return true;
}

export function useFocusTrap(
  ref: RefObject<HTMLElement | null>,
  active: boolean,
  opts: {
    /** 是否在容器内循环 Tab；默认 true。 */
    trapTab?: boolean;
    /** Esc 关闭（capture 阶段，含 IME 守卫）。 */
    onEscape?: () => void;
    /** 返回 true = 本次 Esc 归上层处理（分层关闭），本段让路。 */
    escapeDefer?: () => boolean;
  } = {}
): void {
  const { trapTab = true, onEscape, escapeDefer } = opts;
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      /* FE-2：IME 组合期按键（含 Esc）不得触发窗体级行为。 */
      if (e.isComposing) return;
      if (e.key === "Escape" && onEscape) {
        if (escapeDefer?.()) return;
        e.stopPropagation();
        e.preventDefault();
        onEscape();
        return;
      }
      if (!trapTab) return;
      trapTabKey(e, ref.current);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [active, trapTab, onEscape, escapeDefer, ref]);
}
