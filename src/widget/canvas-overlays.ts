/**
 * 画布浮层的唯一开关账本。
 *
 * 编辑态浮层此前是 4 个 useState 布尔 + 5 个 useDelayedUnmount keep-flag：
 * 互斥写在每个工具栏按钮里，Esc 梯子写在窗级监听里，退出编辑的兜底又写在
 * 另一个 effect 里——新增一个浮层要手工接进全部六处。
 *
 * 这里把「谁开着」收成一个 reducer，三个编辑面板与全屏图库共用同一张
 * 互斥表；画布只消费派生状态，退场 keep-flag 由本模块按浮层的动画档统一
 * 派生。`batch` 不是可开关浮层（它由编辑态 + 多选派生），只参与让位与退场，
 * 因此不出现在 reducer 的 open 集合里。
 */
import { useCallback, useEffect, useReducer } from "react";
import { useDelayedUnmount } from "../lib/anim";
import { animDurations } from "../lib/durations";

/** 可开关的浮层。同一时刻至多一个打开（图库是模态，三个编辑面板同锚位）。
 *  R2-3（2026-11-07 导出面审计）：此前是 `const CANVAS_OVERLAYS = [...] as const`
 *  再 `typeof [number]` 派生——值本身零消费，只服务类型，eslint 记成未使用变量。
 *  直接写成字面量联合，少一层间接。 */
type CanvasOverlayId = "gallery" | "templates" | "history" | "dockPanel";

/** Esc 退层顺序：栈顶在前。图库自己播退场动画，画布只负责让出这一次 Esc。 */
export const OVERLAY_ESCAPE_ORDER: readonly CanvasOverlayId[] = ["gallery", "templates", "history", "dockPanel"];

/** 同锚位的编辑面板：打开任一，其余自动收起（由单一 open 状态保证）。 */
const EDIT_ANCHOR_OVERLAYS = ["templates", "history", "dockPanel"] as const;

export type CanvasOverlayState = { open: CanvasOverlayId | null };

type CanvasOverlayAction =
  | { type: "open"; id: CanvasOverlayId }
  | { type: "close"; id: CanvasOverlayId }
  | { type: "toggle"; id: CanvasOverlayId }
  | { type: "dismiss-top" }
  | { type: "close-all" };

export const initialCanvasOverlayState: CanvasOverlayState = { open: null };

/** 纯 reducer：open 覆盖、toggle 往返、dismiss-top 只退当前一层。 */
export function canvasOverlayReducer(state: CanvasOverlayState, action: CanvasOverlayAction): CanvasOverlayState {
  switch (action.type) {
    case "open":
      return state.open === action.id ? state : { open: action.id };
    case "close":
      return state.open === action.id ? { open: null } : state;
    case "toggle":
      return { open: state.open === action.id ? null : action.id };
    case "dismiss-top":
    case "close-all":
      return state.open ? { open: null } : state;
  }
}

/** 当前栈顶（没有打开项时为 null）。顺序只在 OVERLAY_ESCAPE_ORDER 里写一次。 */
export function topCanvasOverlay(state: CanvasOverlayState): CanvasOverlayId | null {
  for (const id of OVERLAY_ESCAPE_ORDER) if (state.open === id) return id;
  return null;
}

type CanvasOverlayOptions = {
  editMode: boolean;
  multiSelected: boolean;
};

type CanvasOverlays = {
  open: CanvasOverlayId | null;
  gallery: boolean;
  templates: boolean;
  history: boolean;
  /** 灵动岛配置面板只在编辑态渲染（退出编辑时随 keep 窗口退场）。 */
  dockPanel: boolean;
  /** 多选批量工具栏：编辑态 + 有选区 + 没有编辑面板让位。 */
  batch: boolean;
  anyEditPanel: boolean;
  keep: Record<CanvasOverlayId | "batch", boolean>;
  openOverlay: (id: CanvasOverlayId) => void;
  closeOverlay: (id: CanvasOverlayId) => void;
  toggleOverlay: (id: CanvasOverlayId) => void;
  /** 退当前一层，返回被退掉的 id（没有可退项时为 null）。 */
  dismissTop: () => CanvasOverlayId | null;
  closeAll: () => void;
};

const isEditAnchor = (id: CanvasOverlayId | null): boolean =>
  id !== null && (EDIT_ANCHOR_OVERLAYS as readonly CanvasOverlayId[]).includes(id);

/**
 * 画布浮层 hook：开关状态 + 退场 keep-flag + 编辑模式联动。
 *
 * 退出编辑模式时由本 hook 统一 closeAll（含跨窗事件直改 editMode 的路径），
 * 浮层在 keep 窗口内播完退场再卸载。
 */
export function useCanvasOverlays({ editMode, multiSelected }: CanvasOverlayOptions): CanvasOverlays {
  const [state, dispatch] = useReducer(canvasOverlayReducer, initialCanvasOverlayState);

  useEffect(() => {
    if (!editMode) dispatch({ type: "close-all" });
  }, [editMode]);

  const gallery = state.open === "gallery";
  const templates = state.open === "templates";
  const history = state.open === "history";
  const showDockPanel = state.open === "dockPanel";
  const dockPanel = showDockPanel && editMode;
  const anyEditPanel = isEditAnchor(state.open) && editMode;

  const fxFast = animDurations().fxFastMs;
  const fx = animDurations().fxMs + 20;
  const galleryKeep = useDelayedUnmount(gallery, fx);
  const templatesKeep = useDelayedUnmount(templates, fxFast);
  const historyKeep = useDelayedUnmount(history, fxFast);
  const dockPanelKeep = useDelayedUnmount(dockPanel, fxFast);

  const batch = editMode && multiSelected && !anyEditPanel;
  const batchKeep = useDelayedUnmount(batch, fxFast);

  const openOverlay = useCallback((id: CanvasOverlayId) => dispatch({ type: "open", id }), []);
  const closeOverlay = useCallback((id: CanvasOverlayId) => dispatch({ type: "close", id }), []);
  const toggleOverlay = useCallback((id: CanvasOverlayId) => dispatch({ type: "toggle", id }), []);
  const closeAll = useCallback(() => dispatch({ type: "close-all" }), []);
  const dismissTop = useCallback(() => {
    const id = topCanvasOverlay(state);
    if (id) dispatch({ type: "dismiss-top" });
    return id;
  }, [state]);

  return {
    open: state.open,
    gallery,
    templates,
    history,
    dockPanel,
    batch,
    anyEditPanel,
    keep: {
      gallery: galleryKeep,
      templates: templatesKeep,
      history: historyKeep,
      dockPanel: dockPanelKeep,
      batch: batchKeep
    },
    openOverlay,
    closeOverlay,
    toggleOverlay,
    dismissTop,
    closeAll
  };
}
