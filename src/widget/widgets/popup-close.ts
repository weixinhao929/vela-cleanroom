/**
 * 弹层生命周期骨架（FolderPopup / ShortcutFolderPopup 共用）：
 *  - `usePopupClose`：点击/Esc 触发 requestClose → 播 `.is-closing` 动画 →
 *    动画时长后回调 onClose（两处差异只有退场余量，由 extraDelayMs 显式化，
 *    避免各自再写一遍计时与幂等守卫）；
 *  - `isTopPopupLayer`：多层同时打开时 Esc 只在最上层消费（F3-14）；
 *  - `usePopupDismiss`：外点 + 分层 Esc 的监听骨架（右键菜单内按下不算外点、
 *    IME 组合期 Esc 不关、pin 模式不吃外点、展开锁窗内忽略外点）。
 *
 * 实例卸载时计时器与监听随 effect 清理，不误关后来者（§1.7）。
 *
 * ── 弹层四件套的分工（R2-6 写明，避免再各自猜「谁先响应 Esc」）──
 * | 能力 | 归属 | 备注 |
 * | --- | --- | --- |
 * | Tab 圈 | `components/ui/use-focus-trap` 的 `focusableIn` + `trapTabKey` | **唯一实现**；含 IME 守卫、`a[href]`、`checkVisibility` 可见性判据 |
 * | Esc 分层栈 | 本文件 `isTopPopupLayer` / `lib/overlay-keyboard.ts` 的 `escLayers` | 两者管不同层：本文件按 DOM 挂载序判「最上层弹层」，`escLayers` 是页级注册表 |
 * | 外点关闭 | 本文件 `usePopupDismiss`（含 ctx-menu 例外、pin 模式、展开锁）与 `lib/use-dismissable`（通用钩子） | 弹层用前者；后者给非弹层的下拉 |
 * | 退场动画 | 本文件 `usePopupClose` / `useDelayedUnmount` | `.is-closing` + 时长后卸载 |
 * Esc 的优先级：ctx-menu 开着 → 只关菜单；多层弹层 → 只关最上层；搜索展开 →
 * 先收搜索（`onEscape` 返回 true 表示已消费）。四件正交，不要在一个组件里
 * 同时手写其中两件。
 */
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { animDurations } from "../../lib/durations";
import { armPopupClickShield } from "../../lib/click-shield";
import { isContextMenuOpen } from "../../components/ContextMenu";

/**
 * 同时打开的浮层（都 Portal 到 body）：文件夹预览 + 快捷方式文件夹弹层。
 * 供 isTopPopupLayer 判断层级。
 */
const POPUP_LAYER_SELECTOR = ".folder-popup, .sfolder-popup";

/**
 * F3-14 分层 Esc：两层浮层同时开着时一次 Esc 只关最上面那层。两个监听都挂
 * `window` 的 capture 阶段，同一个 target 同一阶段的其它监听器不会被
 * `stopPropagation()` 拦下——靠「不是最上层就不处理」来分层。浮层都挂到
 * body，文档顺序即挂载顺序，最后挂载的那层在最上面。
 */
function isTopPopupLayer(el: HTMLElement | null): boolean {
  if (!el || typeof document === "undefined") return true;
  const layers = document.querySelectorAll<HTMLElement>(POPUP_LAYER_SELECTOR);
  for (let i = layers.length - 1; i >= 0; i--) {
    const node = layers[i];
    // 退场中的层已不再响应 Esc：跳过，让下面那层接手。
    if (node.classList.contains("is-closing")) continue;
    return node === el;
  }
  return true;
}

export function usePopupClose(onClose: () => void, extraDelayMs = 0) {
  const [closing, setClosing] = useState(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const requestClose = useCallback(() => {
    if (closing) return;
    //
    armPopupClickShield();
    setClosing(true);
  }, [closing]);
  useEffect(() => {
    if (!closing) return;
    const t = window.setTimeout(() => onCloseRef.current(), animDurations().fxFastMs + extraDelayMs);
    return () => window.clearTimeout(t);
  }, [closing, extraDelayMs]);
  return { closing, requestClose };
}

type DismissOptions = {
  /** 外点是否忽略（pin 模式常开、展开锁窗内防双击误关）。 */
  ignoreOutside?: () => boolean;
  /** Esc 的第一处理权（如先收起内联搜索）：返回 true = 已消费，不再关弹层。 */
  onEscape?: () => boolean;
};

/**
 * 外点 / Esc 关闭的监听骨架：capture 阶段挂载（先于画布与编辑模式的 Esc）。
 *
 * 两个弹层的差异只有「什么时候不该关」，因此这里固定顺序守卫、差异走选项：
 *  - 右键菜单（ctx-menu，app 级 Host 渲染）内的按下不算「弹层外点」——菜单
 *    开着时点它的菜单项不应连坐收弹层（菜单本体自己管理关闭）；
 *  - Esc 同理不在菜单开着时消费（否则 ContextMenuHost 的 document 捕获监听
 *    收不到，菜单关不掉）；
 *  - IME 组合期 Esc 是「取消候选」（FE-2），窗级监听不得关弹层。
 *
 * 回调与选项经 ref 读到最新值：监听器只在 rootRef 变化时重挂，不会因为
 * 父组件每次渲染的新闭包反复增删 window 捕获监听。
 */
export function usePopupDismiss(
  rootRef: RefObject<HTMLElement | null>,
  onClose: () => void,
  opts: DismissOptions = {}
) {
  const latest = useRef({ onClose, opts });
  latest.current = { onClose, opts };
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const cur = latest.current;
      if (cur.opts.ignoreOutside?.()) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest?.(".ctx-menu")) return;
      if (rootRef.current && !rootRef.current.contains(target as Node)) cur.onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if (e.key !== "Escape") return;
      if (isContextMenuOpen()) return;
      if (!isTopPopupLayer(rootRef.current)) return;
      e.stopPropagation();
      e.preventDefault();
      if (latest.current.opts.onEscape?.()) return;
      latest.current.onClose();
    };
    document.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [rootRef]);
}
