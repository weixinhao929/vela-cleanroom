/**
 * 配置弹层壳（§1.2）：卡片配置弹层与编组面板此前各写一遍完整的弹层生命周期
 * （打开快照锚点 + 单例互斥令牌 + 退场保窗 + 透明度预览卸载兜底 + 定位 +
 * resize 重排 + Esc + Tab 焦点陷阱 + 外点关闭），jscpd 在其中三处报精确克隆。
 *
 * 差异用参数表达：
 *  - `exclusiveToken`：参与 `wcfg` 单例互斥（卡片弹层 / 编组面板为 true；
 *    磁贴私有弹层无互斥语义，不迁移）；
 *  - `closeOnResize`：DockTypePicker 的「resize 即关闭」语义（默认重排）；
 *  - `commitOnHide`：退场窗结束与卸载各提交一次未结束的拖动预览；
 *  - `escapeDefer`：Esc 被上层占用时让路（`.ctx-menu` 分层关闭）。
 *
 * 落点 `src/widget/`：与 WidgetConfigPopover 同层（`lint:contexts` 归属 UI），
 * 且可静态依赖 `lib/anim` / `lib/ui-zoom` / `use-dismissable`。
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { useDelayedUnmount } from "../lib/anim";
import { animDurations } from "../lib/durations";
import { useDismissable } from "../lib/use-dismissable";
import { useFocusReturn } from "../lib/use-focus-return";
import { layoutViewport } from "../lib/ui-zoom";
import { useFocusTrap } from "../components/ui/use-focus-trap";
import { placePopover, nextWcfgToken, WCFG_OPEN_EVENT, type PopoverAnchor } from "./WidgetConfigPopover";

type Placement = ReturnType<typeof placePopover>;

type PopoverShellOptions = {
  open: boolean;
  /** 打开瞬间快照的锚点（卡片/组几何，布局单位）。 */
  anchor: PopoverAnchor;
  onClose: () => void;
  /** Esc 的独立回调（选择器要区分「Esc 关闭」与「外点关闭」的焦点策略）。 */
  onEscape?: () => void;
  /** 退场窗结束 + 卸载时提交（透明度预览等未结束的拖动会话）。 */
  commitOnHide?: () => void;
  /** 参与 wcfg 单例互斥；默认 false。 */
  exclusiveToken?: boolean;
  /** resize 时直接关闭（DockTypePicker / ShelfTypePicker 语义）；默认 false（重排）。 */
  closeOnResize?: boolean;
  trapTab?: boolean;
  /** 返回 true = 本次 Esc 归上层（分层关闭）。 */
  escapeDefer?: () => boolean;
  /** 打开时把焦点落到该元素（选择器要落在搜索框，而不是弹层容器）。 */
  initialFocusRef?: React.RefObject<HTMLElement | null>;
  /** 外点判定额外豁免的控件选择器（如侧栏选择器的 `[data-picker-ignore]`）。 */
  ignoreOutsideSelector?: string;
};

export function usePopoverShell({
  open,
  anchor,
  onClose,
  onEscape,
  commitOnHide,
  exclusiveToken = false,
  closeOnResize = false,
  trapTab = true,
  escapeDefer,
  initialFocusRef,
  ignoreOutsideSelector
}: PopoverShellOptions): {
  ref: React.RefObject<HTMLDivElement | null>;
  visible: boolean;
  closing: boolean;
  pos: Placement | null;
  style: CSSProperties;
} {
  const visible = useDelayedUnmount(open, animDurations().fxFastMs);
  const closing = !open && visible;
  useFocusReturn(open);
  const ref = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<PopoverAnchor>(anchor);
  const tokenRef = useRef(0);
  const [pos, setPos] = useState<Placement | null>(null);

  /* 退场窗结束即按预览值落盘（等效完成提交），卸载兜底覆盖面板整体拆除。 */
  useEffect(() => {
    if (!visible) commitOnHide?.();
  }, [visible, commitOnHide]);
  useEffect(() => () => commitOnHide?.(), [commitOnHide]);

  /* open 翻真：快照锚点、（可选）广播单例令牌、下一帧把焦点移入弹层。 */
  useEffect(() => {
    if (!open) return;
    anchorRef.current = anchor;
    if (exclusiveToken) {
      tokenRef.current = nextWcfgToken();
      window.dispatchEvent(new CustomEvent<number>(WCFG_OPEN_EVENT, { detail: tokenRef.current }));
    }
    const target = initialFocusRef?.current ?? ref.current;
    const raf = requestAnimationFrame(() => target?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(raf);
    // anchor 仅在打开瞬间取快照；后续变化不重定位。
    // eslint-disable-next-line react-hooks/exhaustive-deps -- anchor 仅在打开瞬间快照，令牌广播与落焦只在 open 翻真时一次
  }, [open, exclusiveToken]);

  /* 单例互斥：别处的弹层打开时自动关闭。 */
  useEffect(() => {
    if (!open || !exclusiveToken) return;
    const onOther = (e: Event) => {
      if ((e as CustomEvent<number>).detail !== tokenRef.current) onClose();
    };
    window.addEventListener(WCFG_OPEN_EVENT, onOther);
    return () => window.removeEventListener(WCFG_OPEN_EVENT, onOther);
  }, [open, exclusiveToken, onClose]);

  /* 定位：渲染后量实际尺寸（绘制前完成，无闪动）；锚点与视口同为布局单位。 */
  const place = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    setPos(placePopover(anchorRef.current, { w: el.offsetWidth, h: el.offsetHeight }, layoutViewport()));
  }, []);
  useLayoutEffect(() => {
    if (visible) place();
  }, [visible, place]);
  useEffect(() => {
    if (!visible) return;
    const el = ref.current;
    if (!el) return;
    const onResize = closeOnResize ? () => onClose() : place;
    window.addEventListener("resize", onResize);
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(place) : null;
    ro?.observe(el);
    return () => {
      window.removeEventListener("resize", onResize);
      ro?.disconnect();
    };
  }, [visible, place, closeOnResize, onClose]);

  useFocusTrap(ref, open, { trapTab, onEscape: onEscape ?? onClose, escapeDefer });
  /* 外点关闭（统一骨架）；Esc 由 useFocusTrap 分层处理。 */
  useDismissable(open, ref, onClose, { escape: false, ignoreSelector: ignoreOutsideSelector });

  const style: CSSProperties = pos
    ? { left: pos.left, top: pos.top, transformOrigin: pos.below ? "top center" : "bottom center" }
    : { left: -9999, top: -9999 };

  return { ref, visible, closing, pos, style };
}
