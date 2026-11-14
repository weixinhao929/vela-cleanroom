/**
 * 小组件 UI 瞬态 store（R1 第 4 步：瞬态与持久布局分离）。
 *
 * 为什么单独一个 store：拖拽 / 缩放 / 透明度滑条是**逐帧**写入的（每个 rAF
 * 一次 set），此前它们与 `instances` 同处一个 store——每次逐帧写入都会重建
 * 状态对象并通知全部订阅者（画布上每张卡、每个设置页控件）重跑选择器。
 * 分离后逐帧写入只惊动真正读这些预览的十来个订阅者，持久布局的订阅者
 * 完全不受影响。
 *
 * 这里只放「不持久化、不同步、不参与 undo」的编辑会话瞬态：
 *  - `dragPreview`     拖拽期间的位移（id → dx/dy）
 *  - `resizePreview`   缩放期间的矩形
 *  - `opacityPreview`  透明度滑条拖动期间的取值
 *  - `alignGuides`     拖拽对齐参考线
 *  - `mergeTargetId`   拖拽合并的落点候选
 *
 * setter 仍挂在 widget-store 的 action 表上（`setDragPreview` 等），写入落到
 * 本 store——组件层的调用点因此不需要改名，只有**读**要换 store。
 */
import { create } from "zustand";

type WidgetUIState = {
  /** 拖拽预览位移：被拖卡片 id → 相对拖拽起点的 (dx,dy)。 */
  dragPreview: Record<string, { dx: number; dy: number }>;
  /** 缩放预览矩形（只对 id 匹配的卡片生效）。 */
  resizePreview: { id: string; x: number; y: number; w: number; h: number } | null;
  /** 透明度预览（滑条拖动期间）。 */
  opacityPreview: { id: string; value: number } | null;
  /** 拖拽对齐参考线（画布坐标）。 */
  alignGuides: { xs: number[]; ys: number[] };
  /** 拖拽合并投放目标（光标下的候选卡/组 id）。 */
  mergeTargetId: string | null;
  /* ---- 组件侧栏（收纳栏）的展开态 ----
     全部瞬态：规格 §3.2「展开态本身不持久化」——重启 / 切视图后回到全部折叠。
     放在这个 store 而不是 ShelfShell 的 useState：Esc 的分层优先级由画布的
     窗级监听统一裁决（收成员 → 收侧栏 → 退编辑），跨组件读不到 useState。 */
  /** 侧栏是否处于临时打开（目录可见）态。固定的展开态不在这里：它属于配置
      （`shelf.pinnedOpen`），否则重启就忘。 */
  shelfOpen: boolean;
  /** 当前正在「查看」的成员 id（抽屉主从视图里的详情页；null = 列表）。 */
  shelfExpandedMember: string | null;
};

/** 编辑会话复位：切视图 / 换屏 / 结束拖拽后统一清空（对齐原 set() 的批量复位）。 */
export const RESET_TRANSIENT: Omit<WidgetUIState, never> = {
  dragPreview: {},
  resizePreview: null,
  opacityPreview: null,
  alignGuides: { xs: [], ys: [] },
  mergeTargetId: null,
  shelfOpen: false,
  shelfExpandedMember: null
};

export const useWidgetUIStore = create<WidgetUIState>()(() => ({
  dragPreview: {},
  resizePreview: null,
  opacityPreview: null,
  alignGuides: { xs: [], ys: [] },
  mergeTargetId: null,
  shelfOpen: false,
  shelfExpandedMember: null
}));

/** 清空全部编辑会话瞬态（切视图 / 换屏路径共用）。 */
export function resetTransientState(): void {
  useWidgetUIStore.setState({ ...RESET_TRANSIENT, alignGuides: { xs: [], ys: [] } });
}

/* ---- 侧栏展开态的读写口（组件与窗级适配器共用；不走主 store） ---- */

/** 临时打开 / 关闭抽屉。关闭时连带清掉详情页（再开是干净的列表）。
 *  固定的展开态不在这里——那是配置，由 `setShelf({ pinnedOpen })` 控制。 */
export function setShelfOpen(open: boolean): void {
  useWidgetUIStore.setState(open ? { shelfOpen: true } : { shelfOpen: false, shelfExpandedMember: null });
}

/** 打开 / 关闭详情页（抽屉主从视图的右半）。 */
export function setShelfExpandedMember(instanceId: string | null): void {
  useWidgetUIStore.setState((s) => (s.shelfExpandedMember === instanceId ? s : { shelfExpandedMember: instanceId }));
}

/**
 * Esc 的侧栏层：先退出详情页（回到列表），再收抽屉。
 *
 * 返回 **是否消费了这次 Esc**——画布的窗级监听据此决定要不要继续往下
 * （退编辑模式）。两个消费点共用本函数，保证「一次 Esc 只退一层」。
 *
 * 固定的抽屉（pinned）不靠 Esc 关：那是用户明确要求“常驻”的状态，
 * 只能从抽屉头部取消固定或收起；否则一次误按就把驻留面撤了。
 */
export function collapseShelfOnEscape(pinned: boolean): boolean {
  const s = useWidgetUIStore.getState();
  if (!s.shelfOpen && !pinned) return false;
  if (s.shelfExpandedMember) {
    setShelfExpandedMember(null);
    return true;
  }
  if (pinned) return false;
  setShelfOpen(false);
  return true;
}
