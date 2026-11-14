/**
 * 单个小组件卡片：实例渲染外壳 + 编辑态交互。
 *
 * 职责：绝对定位/尺寸/透明度样式；拖拽移动（组内多选刚性平移、网格吸附、
 * 对齐参考线）与 8 向缩放（PERF-1/F-2：rAF 节流 + 位移直写 DOM transform、
 * 会话期挂起跨窗口广播，pointerup 一次性 commit）；就地配置弹层（B1：悬浮
 * 工具条与右键菜单的「配置」不再跳设置窗口）、置顶/底层、复制、穿透开关、
 * 右键删除。内部组件经 registry 懒加载并包错误边界。
 */
import { memo, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useShallow } from "zustand/shallow";
import {
  ArrowDownToLine,
  ArrowUpToLine,
  Copy,
  Maximize2,
  MousePointerClick,
  PanelRight,
  Pencil,
  Settings,
  Trash2,
  X
} from "lucide-react";
import { getWidgetMeta, preloadExpanded, resetWidgetLazy } from "./registry";
import { useWidgetUIStore, createDockTile, useWidgetStore, MAX_Z, snapToGrid, ARROW_DELTA } from "./widget-store";
import { findMergeTargetAt, type MergeTarget } from "./widget-groups";
import { computeAlignAdjust, ALIGN_THRESHOLD_PX } from "./align-guides";
import { ResizeHandles } from "./ResizeHandles";
import { isEditChromeTarget, isWidgetControlTarget } from "./edit-chrome";
import { resolveWidgetSize, widgetSizeVars } from "./widget-size";
import { contentHostSizeAttrs, useContentHost } from "./use-content-host";
import { originLimit, toLayout, toLayoutRect, viewport } from "../lib/layout-frame";
import { useWidgetExpand } from "./expand-store";
import { canEnterShelf, hiddenCanvasIds } from "./shelf/shelf-logic";
import { pointInExpandedRect, resolveDropHit, type DropHits } from "./drop-target";
import { useFileDragStore } from "./file-drag-store";
import { HIT_RECTS_DIRTY_EVENT } from "./useClickThrough";
/* resizeRect 名字在本组件里已被「缩放预览矩形」占用，导入时改别名。 */
import { gestureCommits, resizeRect as computeResizeRect, useCanvasGesture } from "./canvas-gesture";
import { useSettingsStore } from "../store/settings-store";
import { useT } from "../i18n-lite";
import { openContextMenu } from "../components/ContextMenu";
import { pushAppToast } from "../components/ToastHost";
import { promptRenameInstance } from "./rename";
import { pickSpatialEase, prefersReducedMotion, useDelayedUnmount } from "../lib/anim";
import { makeResettableLazy } from "../lib/make-resettable-lazy";
import { animDurations } from "../lib/durations";
import { useSafeTimeout } from "../lib/use-safe-timeout";
import { WidgetErrorBoundary } from "./WidgetErrorBoundary";
import { WidgetConfigPopover } from "./WidgetConfigPopover";

/* C1 沉浸遮罩层懒加载：连其 CSS（feature-immersive.css）一起进独立 chunk，
   首次展开（或悬停「展开」按钮预热）才加载，主 bundle 不背负沉浸样式。
   挂载即播 origin→沉浸矩形 的入场相位（见 WidgetExpandOverlay 相位机）。
   U-4：改用可重置 lazy（默认导出直接透传）——chunk 拉取失败后错误边界
   「重试」（onRetry 接 reset）重新 import，不再永久失效。 */
const WidgetExpandOverlayLazy = makeResettableLazy(() => import("./WidgetExpandOverlay"), "WidgetExpandOverlay");

type Props = {
  id: string;
  type: string;
  x: number;
  y: number;
  w: number;
  h: number;
  z: number;
  opacity?: number;
  clickThrough?: boolean;
};

/* ------------------------------------------------------------------ */
/*  边缘缩放区域：细长条覆盖整个边缘，任意位置均可拖动调整大小           */
/*  角落保持小块以便同时调整两个方向（手柄定义见 resize-handles.ts，    */
/*  GroupCard 缩放共用同一组手柄）。                                    */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/*  工具函数                                                          */
/* ------------------------------------------------------------------ */
// 吸附统一走 widget-store 的唯一实现（Q-24）：本文件此前另有一份
// `Math.round(v / GRID) * GRID`，与 GroupCard / widget-groups / clampAxis
// 共四份，改一处即产生「卡片吸附、组不吸附」的可见分叉。
const snap = snapToGrid;

/** 对齐吸附阈值（I1 收敛到 align-guides 共享常量）。 */
const ALIGN_THRESHOLD = ALIGN_THRESHOLD_PX;

/**
 * 环绕球投放命中的外扩容差（**布局** px，见 shelfDropHit 的坐标空间说明）。
 */
const SHELF_DROP_HIT_PAD = 18;

/**
 * 指针是否落在环绕球的球上（拖到球上松手 = 收进环绕）。
 *
 * 只认球本身（`[data-shelf-ball]`）而不认整个环绕容器：容器是一大块
 * 透明背景盒（球心 700×400），按矩形算会把桌面一大片当成投放区。
 * 球很小，所以命中框外扩一圈（手指/鼠标准心容错）。
 *
 * 坐标空间：gBCR 与 clientX/Y 都是**视觉** px（已含 uiZoom），命中比较前统一
 * 折回**布局** px（`toLayoutRect` + `toLayout`）——球的盒模型尺寸、画布几何、
 * {@link SHELF_DROP_HIT_PAD} 从此同空间。此前两侧都在视觉空间里比，缩放
 * ≠100% 时那块容差在屏幕上被缩放系数放大（1.25 档实得 22.5px），与卡片/编组
 * 的一切命中口径都不一致。外扩与包含判断本身走 drop-target 的共享 helper。
 */
function shelfDropHit(x: number, y: number): boolean {
  const el = document.querySelector<HTMLElement>("[data-shelf-ball]");
  if (!el) return false;
  return pointInExpandedRect(toLayout({ x, y }), toLayoutRect(el.getBoundingClientRect()), SHELF_DROP_HIT_PAD);
}

/**/
function mergeTargetFor(
  cx: number,
  cy: number,
  draggedIds: string[],
  previewRect: { x: number; y: number; w: number; h: number } | null
): MergeTarget | null {
  const st = useWidgetStore.getState();
  /* 指针视觉坐标 → 布局坐标（layout-frame 单点换算）。 */
  const point = toLayout({ x: cx, y: cy });
  const fallback = previewRect ? [{ x: previewRect.x + previewRect.w / 2, y: previewRect.y + previewRect.h / 2 }] : [];
  /* 侧栏成员不可作为合并投放目标：它们没有卡片 DOM，被拖卡片「落到」上面
     等于凭空并进一个看不见的实例。 */
  const shelfIds = hiddenCanvasIds(st.shelf);
  return findMergeTargetAt(
    st.instances.filter((i) => !shelfIds.has(i.id)),
    st.groups,
    point,
    draggedIds,
    fallback
  );
}

function WidgetCardBase({ id, type, x, y, w, h, z, opacity, clickThrough }: Props) {
  const tr = useT();
  const meta = getWidgetMeta(type);
  /* P2-4：把「本卡的三个派生标量」合并成**一次** selector + 浅比较。
     原先是 3 个独立订阅（hideOnHover / instanceIndex / customLabel），每次
     instances 换引用都要各扫一遍全表；拖拽 commit、置顶、改任意一张卡的
     配置都会换引用。合并后单次扫描同时取三个值，再用 useShallow 保证
     「只要这三个标量没变就不重渲」——与原语义完全一致，但每卡少两次 O(N)。 */
  const { hideOnHover, instanceIndex, customLabel } = useWidgetStore(
    useShallow((s) => {
      let sameTypeCount = 0;
      let idx = -1;
      let hide = false;
      let label: string | null = null;
      for (const i of s.instances) {
        if (i.type === type) {
          if (i.id === id) idx = sameTypeCount;
          sameTypeCount += 1;
        }
        if (i.id !== id) continue;
        hide = i.hideOnHover === true;
        const l = i.label;
        label = typeof l === "string" && l.trim() ? l : null;
      }
      return {
        hideOnHover: hide,
        // 同类型实例 ≥2 个时按创建序追加序号；只有一个时保持注册名原样。
        instanceIndex: sameTypeCount > 1 ? idx : -1,
        // 重命名标签优先：卡片标题与组标签/花瓣/设置页同一显示名口径。
        customLabel: label
      };
    })
  );
  // 全局不透明度驱动整窗透明度（组件设置里的每窗 opacity 作为乘数）。
  const globalOpacity = useSettingsStore((s) => s.widgetOpacity);
  // 透明度滑条拖动中的瞬态预览（仅本卡订阅）：拖动期间 instances 未写，
  // 画布与其余卡片不重渲；松手后 updateWidget 一次性提交。
  const previewOpacity = useWidgetUIStore((s) =>
    s.opacityPreview && s.opacityPreview.id === id ? s.opacityPreview.value : null
  );
  const editMode = useWidgetStore((s) => s.editMode);
  // P2（审计修复）：订阅派生布尔而非原始 selectedId/selectedIds 引用——原始
  // 值订阅下任一选择变化（框选逐个命中、Ctrl+点击）都会让全部 N 张 memo 卡片
  // 重渲染（memo 只挡 props，挡不住 hook 变化）。
  const isSelected = useWidgetStore((s) => s.selectedId === id || s.selectedIds.includes(id));
  // 键盘微移/缩放只由「主单元」（selectedId，setSelected 恒取选中集最后一个）
  // 挂监听：多选时若每张选中卡都各挂一个全局 keydown，一次方向键会被
  // moveSelectedBy（本身就平移全部选中项）执行 N 次，整组跳 N×GRID。
  const isPrimarySelection = useWidgetStore((s) => s.selectedId === id);
  const selectWidget = useWidgetStore((s) => s.selectWidget);
  const toggleSelect = useWidgetStore((s) => s.toggleSelect);
  const update = useWidgetStore((s) => s.updateWidget);
  const removeAnimated = useWidgetStore((s) => s.removeWidgetsAnimated);
  const moveSelectedBy = useWidgetStore((s) => s.moveSelectedBy);
  const bringToFront = useWidgetStore((s) => s.bringToFront);
  const sendToBack = useWidgetStore((s) => s.sendToBack);
  const setEditMode = useWidgetStore((s) => s.setEditMode);
  const duplicateW = useWidgetStore((s) => s.duplicateWidget);
  /* 组件侧栏：只在侧栏开启**且本类型能进侧栏**时提供入口。类型门径必须与
     侧栏的“＋ 添加”选择器同口径（`canEnterShelf`，dockOnly / hidden 一律拒绝）——
     否则右键菜单能把杂项这类只有迷你形态的类型收进去，面板里只剩一块提示牌。
     只订阅布尔，避免侧栏成员变化重渲全部卡片。 */
  const shelfEnabled = useWidgetStore((s) => s.shelf.enabled);
  const shelfEntryOk = shelfEnabled && canEnterShelf(meta);
  const addShelfMember = useWidgetStore((s) => s.addShelfMember);
  /* D 节动画标记订阅 */
  const exiting = useWidgetStore((s) => s.exitingIds.includes(id));
  const entering = useWidgetStore((s) => s.enteringIds.includes(id));
  const pulsing = useWidgetStore((s) => s.pulseIds.includes(id));
  const posAnim = useWidgetStore((s) => s.posAnimIds.includes(id));
  /* A3 小增量降档：pos-anim（批量对齐 / #76 越界 clamp）的一次性 left/top 过渡
     按本次提交的位移量选档——≤20px 走 elementMove 快档（350ms），更大位移走
     cardReflow 默认档（500ms）。渲染期用 prevPos（上一提交位置）算 delta，选档
     结果与新坐标同帧内联，过渡才会以所选曲线起步；posLatched 把声明保留到
     过渡结束（durMs+60）——store 的 .pos-anim 类 280ms 就摘，若声明随之消失，
     运行中的过渡会被浏览器取消而瞬移（CSS Transitions §3 规则 3）。
     reduce-motion 下不内联，交给 CSS 的 transition:none !important 压制。 */
  const prevPos = useRef({ x, y });
  const posSeq = useRef(0);
  const [posLatched, setPosLatched] = useState<string | undefined>();
  const posMoved = posAnim ? Math.max(Math.abs(x - prevPos.current.x), Math.abs(y - prevPos.current.y)) : 0;
  let posCss: string | undefined;
  let posDur = 0;
  if (posMoved >= 1 && !prefersReducedMotion()) {
    const { ease, durMs } = pickSpatialEase(posMoved);
    posCss = `left ${durMs}ms ${ease}, top ${durMs}ms ${ease}`;
    posDur = durMs;
  }
  const posTransition = posCss ?? posLatched;
  /* PERF-1（v2）：拖拽预览不再走 store——位移在 onDragMove 里直写各卡 DOM
     transform，pointerup 一次性 commit。旧版逐帧 setDragPreview 生成新引用，
     组内每张卡每帧 reconcile（dragPreview[id] 订阅随之移除）。 */
  /* 缩放瞬态预览矩形：只有正在缩放的卡片读到非空值；其余卡片恒为 null。 */
  const resizeRect = useWidgetUIStore((s) => (s.resizePreview && s.resizePreview.id === id ? s.resizePreview : null));
  /* #74 开启鼠标穿透时的确认反馈：卡片短暂降透明 + 角标。 */
  const [ctFlash, setCtFlash] = useState(false);
  const [dragging, setDragging] = useState(false);
  /* [DROP] 松手命中灵动岛后卡片不提交位移、回原位：挂 .dock-drop-back 播 160ms 回弹。 */
  const [dockSpring, setDockSpring] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [pinned, setPinned] = useState(false);
  /* B1 就地配置弹层：悬浮工具条/右键菜单的「配置」打开，不再跳设置窗口。 */
  const [configOpen, setConfigOpen] = useState(false);
  const closeConfig = useCallback(() => setConfigOpen(false), []);
  /* C1 展开态：expandedId 单值互斥（expand-store）；expandedOnce 后遮罩常驻
     （active=false → display:none，内容层不重建）。派生布尔订阅，非展开卡
     恒 false，memo 不受其他卡展开影响。 */
  const hasExpanded = !!meta?.ExpandedComponent;
  /**/
  const fileDropCandidate = useFileDragStore((s) => s.active && !!meta?.acceptsOsFiles);
  const fileDropTarget = fileDropCandidate;
  /**/
  const isMergeTarget = useWidgetUIStore((s) => s.mergeTargetId === id);
  const expandedActive = useWidgetExpand((s) => s.expandedId === id);
  const expandedOnce = useWidgetExpand((s) => s.mountedIds.includes(id));
  const hoverHideTimer = useRef<number | null>(null);
  /* 拖拽启动阈值：位移超过该值才升级为拖拽会话（对齐 useBarDrag 3px /
     DockTiles 4px / DockPanel 6px）——此前按下即算拖，单击也经历
     dragging→false 一轮（scale(1.01) 托起有 1 帧闪现风险），手颤就触发
     跨窗同步挂起。engaged 之前不挂起同步、不挂起命中采集、不进拖拽渲染。 */
  const DRAG_THRESHOLD_PX = 3;
  /* C1：拖拽与缩放的**指针会话**统一交给 canvas-gesture（阈值、rAF 合帧、
     Esc 取消、editMode 翻假终结、卸载清理都在那里）。本卡只保留「提交适配器」：
     拖拽挂起命中采集并在松手时一次性 commitDragMove；缩放只写瞬态预览。
     会话快照（随行实例/组、原点矩形、手柄）由下面的闭包捕获。 */
  const gesture = useCanvasGesture(editMode);
  const safeTimeout = useSafeTimeout();

  /* 卸载时清理 hover 驻留定时器，避免组件移除后仍触发 setState。
     拖拽/缩放会话的卸载清理在 canvas-gesture（hook 的 unmount effect）里：
     会话进行中实例被移出内存态（切视图快捷键、跨窗整包替换、撤销等）时
     pointerup 永不到达——挂起闸是非计数布尔，必须在那里复位，否则跨窗广播
     与穿透命中采集双双挂起。画布瞬态（参考线 / 合并环 / dockDrag）由各会话
     的 onEnd("unmount") 分支就地复位。 */
  useEffect(() => {
    return () => {
      if (hoverHideTimer.current) window.clearTimeout(hoverHideTimer.current);
    };
  }, []);

  /* pos-anim 选档配套：提交后记录位置供下次算 delta；有选档结果时 latch 声明，
     到期按序号清理（560ms 内连续两次对齐时旧定时器不得清掉新声明）。 */
  useEffect(() => {
    prevPos.current = { x, y };
  }, [x, y]);
  useEffect(() => {
    if (!posCss) return;
    const seq = ++posSeq.current;
    setPosLatched(posCss);
    safeTimeout(() => {
      if (posSeq.current === seq) {
        setPosLatched(undefined);
        /* F1-05：过渡真正结束（声明摘掉）后补发一次命中重采。摘类/改 style
           虽然会被 MutationObserver 看到，但那一路走的是 400ms 合帧的
           style 收集；而命中表在过渡中段采到的仍是旧坐标——卡片刚被对齐
           拉到新位置时，新落点上的首次点击可能还是穿透。补一拍终值采集
           （与 DockShell 收合后的范式同口径）。 */
        window.dispatchEvent(new CustomEvent(HIT_RECTS_DIRTY_EVENT));
      }
    }, posDur + 60);
  }, [posCss, posDur, safeTimeout]);

  /* 进入编辑模式时收起就地配置弹层、沉浸展开态与双击置顶（编辑手势与
     三者冲突；pinned 的常显工具条会挡住编辑手柄）。 */
  useEffect(() => {
    if (!editMode) return;
    setConfigOpen(false);
    setPinned(false);
    useWidgetExpand.getState().collapseIf(id);
  }, [editMode, id]);

  /* C1 卸载清理：卡片移除/视图切换时清掉展开与挂载记录，避免 expandedId
     指向已消失的实例（互斥状态机悬死、Esc 失效）。 */
  useEffect(() => () => useWidgetExpand.getState().forget(id), [id]);
  /* 卸载时同步清掉在途的 hover 置顶 dwell 定时器（迟到的 bringToFront 不应
     打在已卸载的卡片上）。 */
  useEffect(() => () => cancelRaise(), []);

  /* ---- Hover 悬停显示快捷操作 ----
     快捷操作条画在卡片外部（右上角外伸），鼠标从卡片移到操作条的途中
     会触发 mouseleave。这里用 200ms 延迟隐藏 + 操作条 onMouseEnter 立即续上，
     保证鼠标移上操作条不会消失，真正移开后才收起。 */
  const scheduleHide = () => {
    if (hoverHideTimer.current) window.clearTimeout(hoverHideTimer.current);
    hoverHideTimer.current = window.setTimeout(() => setHovered(false), 200);
  };
  const cancelHide = () => {
    if (hoverHideTimer.current) {
      window.clearTimeout(hoverHideTimer.current);
      hoverHideTimer.current = null;
    }
  };
  /* F5（写放大治理）：hover 置顶走 140ms dwell。鼠标扫过 N 张部分堆叠的卡，
     逐张即时置顶 = N 次 store 写 → 整表布局写后端 + 全表落盘（此前的
     唯一纯 hover 高频写源）；dwell 让「扫过」不写、短暂停留才抬升。双击与
     右键「置顶显示」仍即时。 */
  const raiseTimer = useRef(0);
  const cancelRaise = () => {
    if (raiseTimer.current) {
      window.clearTimeout(raiseTimer.current);
      raiseTimer.current = 0;
    }
  };

  /* ---- Keyboard nudge：方向键移动、Shift+方向键缩放、Delete 删除 ---- */
  // The global keydown listener is attached once per editMode (the primary /
  // last-selected card) instead of being torn down/re-added on every x/y change
  // during a drag (which would churn the DOM event listener).
  /* 键盘缩放：与指针缩放同约束（吸附网格、不小于 minSize），整组选中一并生效。 */
  const resizeSelectedBy = useCallback(
    (dw: number, dh: number) => {
      const st = useWidgetStore.getState();
      const sel = st.instances.filter((i) => st.selectedIds.includes(i.id));
      for (const inst of sel) {
        const m = getWidgetMeta(inst.type);
        if (!m) continue;
        update(inst.id, {
          w: Math.max(m.minSize.w, snap(inst.w + dw)),
          h: Math.max(m.minSize.h, snap(inst.h + dh))
        });
      }
    },
    [update]
  );
  useEffect(() => {
    // 见 isPrimarySelection 注释：只有主单元挂全局 keydown，多选微移不再 ×N。
    if (!editMode || !isPrimarySelection) return;
    const onKey = (e: KeyboardEvent) => {
      // Only the SELECTED widget responds. Without this, every card mounted its
      // own global keydown in edit mode and one arrow press moved every widget
      // at once (and Delete removed the focused card regardless of selection).
      if (!isSelected) return;
      const target = e.target as HTMLElement | null;
      const typing =
        target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);
      if (typing || e.ctrlKey || e.altKey || e.metaKey) return;
      /* 焦点在编辑铬件（工具栏 / 弹层 / 各类菜单）或**其它卡片的内部控件**上
         时不接管键盘：工具栏上按方向键是 ARIA 导航、Delete 是编辑操作；焦点
         在 select/slider 等控件上时方向键归控件原生行为（此前的
         preventDefault 会吞掉它们）。与 GroupCard 共用同一判定
         （edit-chrome.ts），两侧口径一致。 */
      if (isEditChromeTarget(target) || isWidgetControlTarget(target)) return;
      // 方向键位移表走 widget-store 的模块级常量（Q-25）：此前此处、
      // GroupCard、WidgetCanvas 各写一份字面量，每次按键都新建对象，且三处
      // 类型标注不一致（Canvas 侧缺 `| null`）。
      const delta = ARROW_DELTA[e.key];
      if (delta && e.shiftKey) {
        e.preventDefault();
        resizeSelectedBy(delta[0], delta[1]);
      } else if (delta) {
        e.preventDefault();
        moveSelectedBy(delta[0], delta[1]);
      } else if (e.key === "Delete") {
        e.preventDefault();
        // I4：选中集合可混装实例与组（id 同池），统一走分流删除。
        useWidgetStore.getState().removeSelectionAnimated();
      } else if (e.key === "F2") {
        /* S7：F2 重命名（资源管理器习惯，应用内任务面板同款）——与右键菜单/
           设置页同一共享入口。 */
        e.preventDefault();
        void promptRenameInstance(id, tr);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editMode, isPrimarySelection, isSelected, id, moveSelectedBy, resizeSelectedBy, tr]);

  /* #62 编辑 UI 退场：退出编辑模式后延迟 150ms 播 .is-closing 淡出再卸载。
     （必须在早期 return 之前调用，遵守 Rules of Hooks） */
  const editUiVisible = useDelayedUnmount(editMode, animDurations().fxFastMs);
  const showEditUi = editMode || editUiVisible;
  const editUiClosing = !editMode && editUiVisible;

  /* 快捷操作条退场：hover 结束后保留 150ms 播缩放淡出（入场 qa-in 已有）。
     就地配置弹层打开期间隐藏操作条：弹层锚在卡片上方，两者会重叠，且弹层
     自身已是配置会话，操作条没有保留意义。沉浸展开期间同理（遮罩已置顶）。
     F9 补全 pinned 语义：双击置顶后操作条保持常显（pin 不随 mouseleave 清除，
     再双击才解除）——否则图钉环只是一个悬停期高亮，锁不住任何东西。 */
  const quickOpen = (hovered || pinned) && !clickThrough && !hideOnHover && !configOpen && !expandedActive;
  const quickVisible = useDelayedUnmount(quickOpen, animDurations().fxFastMs);
  const quickClosing = !quickOpen && quickVisible;

  /** 拖拽丢弃（Esc / editMode 翻假共用）：原位 FLIP 回弹 + 清画布瞬态。
      元素列表来自会话快照（随行选中实例/组与主卡同一位移语义）；Esc 监听
      与挂起闸的收尾由 canvas-gesture 的会话负责，这里只剩画布这一侧的视觉。
      （hooks 须在下方 `!meta` 提前 return 之前调用。） */
  const discardDrag = useCallback((els: (HTMLElement | null)[]) => {
    /* 五.1 FLIP 回弹：清变量前先读当前位移，挂 transform 过渡后再归零——
       卡片从松手处弹回原位（对齐 GroupCard 吸附回弹 / DockTiles Esc 语义），
       此前是 removeProperty 瞬移。reduce-motion 或位移 <1px 直接清。 */
    const reduce = prefersReducedMotion();
    for (const el of els) {
      if (!el) continue;
      const cs = getComputedStyle(el);
      const dx = Number.parseFloat(cs.getPropertyValue("--drag-dx")) || 0;
      const dy = Number.parseFloat(cs.getPropertyValue("--drag-dy")) || 0;
      if (reduce || (Math.abs(dx) < 1 && Math.abs(dy) < 1)) {
        el.style.removeProperty("--drag-dx");
        el.style.removeProperty("--drag-dy");
        continue;
      }
      const { ease, durMs } = pickSpatialEase(Math.max(Math.abs(dx), Math.abs(dy)));
      el.style.transition = `transform ${durMs}ms ${ease}`;
      el.style.removeProperty("--drag-dx");
      el.style.removeProperty("--drag-dy");
      window.setTimeout(() => {
        el.style.transition = "";
      }, durMs + 60);
    }
    const st = useWidgetStore.getState();
    st.setMergeTargetId(null);
    st.setAlignGuides([], []);
    st.clearDockDrag();
  }, []);

  /* ---- J-2 溢出可发现性：卡体内容高出视口时挂 has-more-below（CSS 底缘
     渐隐提示可滚动）。观察面（卡体盒子 + 内容根）、内容根转挂与卸载清理
     统一在 use-content-host（卡片 / 编组 / 悬浮球展开面板同一份判定）；
     本卡只声明宿主 ref，并把返回的 sync 接到 onScroll（滚到底渐隐消失）。
     须在 `if (!meta) return null` 之前：hooks 不允许条件调用。 */
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const syncMoreBelow = useContentHost(bodyRef);

  /* 重命名标签（instance.label）优先：卡片标题与组标签/花瓣/设置页同一显示名
     口径，改名一处、处处同步。P2-4：已并入上方合并 selector。 */

  if (!meta) return null;
  const Content = meta.component;
  const Expanded = meta.ExpandedComponent;
  /* 尺寸自适应（widget-size）：按**当帧实际渲染尺寸**求空间档——缩放预览
     期间 resizeRect 才是用户看到的几何，用持久化的 w/h 会让拖手柄时留白
     等到松手才跳变。结果落到根节点的 data-wsize/data-waxis 与 --wpad-*
     变量，CSS 侧据此收紧留白、隐藏次要信息、切换横竖排。 */
  const sizeProfile = resolveWidgetSize(resizeRect?.w ?? w, resizeRect?.h ?? h);
  /* 显示名：重命名优先；自动名序号追加在翻译后的名称上（en 用户得到
     Shortcuts2 而非 快捷方式2）。 */
  const displayName = customLabel ?? (instanceIndex >= 0 ? `${tr(meta.name)}${instanceIndex + 1}` : tr(meta.name));

  /* ---- C1 展开 / 收起 ----
     展开：登记 expand-store（互斥，其余自动收起）+ 置顶本卡。悬停「展开」
     按钮即预热沉浸组件与遮罩两个 chunk，消除首展骨架。 */
  const openExpanded = () => {
    if (!Expanded) return;
    setHovered(false);
    setConfigOpen(false);
    bringToFront(id);
    useWidgetExpand.getState().expand(id);
  };
  const closeExpanded = () => useWidgetExpand.getState().collapseIf(id);
  const warmExpanded = () => {
    if (!Expanded) return;
    preloadExpanded(type);
    void import("./WidgetExpandOverlay").catch(() => {});
  };

  /* ---- 拖动（编辑模式下卡片任意位置） ---- */
  const onDragStart = (e: React.PointerEvent) => {
    if (!editMode) return;
    e.stopPropagation();
    // Ctrl/Shift+点击：切换选中（多选的一部分）；否则若非已选中，单选该卡。
    const multi = e.ctrlKey || e.metaKey || e.shiftKey;
    if (multi) {
      toggleSelect(id);
      if (!useWidgetStore.getState().selectedIds.includes(id)) return; // 反选取消 → 不拖拽
    } else if (!useWidgetStore.getState().selectedIds.includes(id)) {
      selectWidget(id);
    }
    bringToFront(id);
    // 快照整组原点，拖拽时整组刚性平移、保持相对位置。
    const sel = useWidgetStore.getState().selectedIds;
    const group = useWidgetStore
      .getState()
      .instances.filter((i) => sel.includes(i.id))
      .map((i) => ({ id: i.id, x: i.x, y: i.y }));
    const dragGroups = useWidgetStore
      .getState()
      .groups.filter((g) => sel.includes(g.id))
      .map((g) => ({ id: g.id, x: g.x, y: g.y }));
    /* 主卡原点（本次渲染的 props）：逐帧位移与松手提交都以它为基准。 */
    const origin = { x, y };
    /* 吸附 + 钳位后的**最终位移**（落帧时刷新，松手提交与 FLIP 回弹同源）。 */
    const live = { dx: 0, dy: 0 };
    const elsOf = (): (HTMLElement | null)[] => [
      ...group.map((g) => document.querySelector<HTMLElement>(`[data-widget-id="${g.id}"]`)),
      ...dragGroups.map((g) => document.querySelector<HTMLElement>(`[data-group-id="${g.id}"]`))
    ];
    gesture.begin({
      kind: "drag",
      start: e,
      threshold: DRAG_THRESHOLD_PX,
      /* 拖拽挂起命中采集（WidgetCard 口径）；编组容器拖拽不挂（GroupCard 差异）。 */
      suspendHitRects: true,
      onEngage: () => setDragging(true),
      onFrame: (frame) => {
        /* frame.dx/dy 已是**布局**单位（视觉位移 ÷ uiZoom，见 canvas-gesture 与
           layout-frame），否则界面缩放 ≠100% 时卡片以 zoom 倍速脱离指针。 */
        /* 原始（未网格化）位置：灵动岛顶边吸附线要用它判定「是否拖到了岛顶
           附近」——拿 snap 后的 20px 整数倍判定，岛顶 10px 会永远差 10，要么
           对不齐、要么把 y=20 也拽回 10。 */
        const rawX = origin.x + frame.dx;
        const rawY = origin.y + frame.dy;
        let nx = Math.max(0, snap(rawX));
        let ny = Math.max(0, snap(rawY));
        /* 智能对齐（I1 收敛到 align-guides 共享纯函数，编组容器拖拽同源）：
           候选 = 非本拖拽组的实例 ∪ 全部编组容器（排除随行的选中组——它们跟着
           走，不是吸附锚），与视口零线的贴边吸附同在纯函数内。 */
        /* 侧栏成员不参与吸附：它在侧栏里渲染、几何仍是画布坐标——当成锚点会
           出现「吸附到看不见的组件」。hiddenCanvasIds 在侧栏关闭时返回空集。 */
        const dragState = useWidgetStore.getState();
        const shelfIds = hiddenCanvasIds(dragState.shelf);
        const others: { x: number; y: number; w: number; h: number }[] = [
          ...dragState.instances.filter((i) => !group.some((g) => g.id === i.id) && !shelfIds.has(i.id)),
          ...dragState.groups.filter((g) => !dragGroups.some((x) => x.id === g.id))
        ];
        /* 灵动岛顶边也是吸附线（见 align-guides 的 EXTRA_TOP_ALIGN_THRESHOLD_PX）：
           常规模格吸附是 20px 的整数倍，岛顶边却常是 10px——不加这一条，长条
           组件（系统监控等）永远无法和灵动岛顶部对齐。 */
        const dockState = dragState.dock;
        const islandTop = dockState.enabled ? (dockState.style === "bangs" ? 0 : dockState.topInset) : null;
        const adj = computeAlignAdjust(
          nx,
          ny,
          w,
          h,
          others,
          ALIGN_THRESHOLD,
          islandTop == null ? [] : [islandTop],
          rawY
        );
        nx = adj.x;
        ny = adj.y;
        const guideXs = adj.guideXs;
        const guideYs = adj.guideYs;
        // 主单元已吸附。预览位移直写各卡 --drag-dx/--drag-dy（不写 instances、不落盘、
        // 拖拽期间不进 store）——逐帧 setDragPreview 会给组内每张卡每帧生成新
        // {dx,dy} 引用，React 逐帧 reconcile；直写 CSS 变量只碰合成器 transform
        // （.dragging 的 transform 组合 translate3d(var(--drag-dx)…) 与 scale(1.01)，
        // 变量改值不整体覆盖类 transform，托起缩放在整个拖拽期保持），pointerup
        // 时把最终位移一次性交给 commitDragMove 提交。
        /* 视口上限取布局视口（layout-frame.originLimit）：nx/ny 已是布局单位，
           缩放 ≠100% 时上限差 1/zoom 倍（>100% 拖出屏、<100% 留死区）。 */
        const limit = originLimit(40);
        const dx = Math.min(Math.max(0, nx), limit.x) - origin.x;
        const dy = Math.min(Math.max(0, ny), limit.y) - origin.y;
        live.dx = dx;
        live.dy = dy;
        for (const g of group) {
          const el = document.querySelector<HTMLElement>(`[data-widget-id="${g.id}"]`);
          if (el) {
            el.style.setProperty("--drag-dx", `${dx}px`);
            el.style.setProperty("--drag-dy", `${dy}px`);
          }
        }
        // I4 混合拖动：随行的选中组壳同样直写变量（GroupCard 根节点订阅 dragging
        // 态的 transform 组合，变量名与卡片同源）。
        for (const g of dragGroups) {
          const el = document.querySelector<HTMLElement>(`[data-group-id="${g.id}"]`);
          if (el) {
            el.style.setProperty("--drag-dx", `${dx}px`);
            el.style.setProperty("--drag-dy", `${dy}px`);
          }
        }
        // 对齐参考线只在数值变化时写 store：参考线层无需逐帧 reconcile。
        const guides = useWidgetUIStore.getState().alignGuides;
        if (guides.xs.join() !== guideXs.join() || guides.ys.join() !== guideYs.join()) {
          useWidgetStore.getState().setAlignGuides(guideXs, guideYs);
        }
        // 合并投放目标高亮：主卡预览矩形（指针点 + 卡中心两路探测）下的候选
        // 卡/编组容器实时亮出提示，与松手判定同函数，高亮即落点。
        const target = mergeTargetFor(
          frame.clientX,
          frame.clientY,
          group.map((g) => g.id),
          {
            x: origin.x + dx,
            y: origin.y + dy,
            w,
            h
          }
        );
        useWidgetStore.getState().setMergeTargetId(target?.id ?? null);
        /* [DROP] 岛拖入：每帧只写指针视口坐标，零几何——命中判定（岛矩形外扩 24px）
           与插入位由 DockDropZone 同步订阅计算并回写，这里原样保留上一帧的结果。 */
        const dd = useWidgetStore.getState().dockDrag;
        useWidgetStore.getState().setDockDrag({
          pointer: { x: frame.clientX, y: frame.clientY },
          overIsland: dd?.overIsland ?? false,
          insertIndex: dd?.insertIndex ?? 0
        });
      },
      onEnd: (end) => {
        /* 未过启动阈值的按压：无拖拽语义，直接结束（不写 dragPreview、不提交、
           不触碰任何挂起闸——engage 时才挂起，这里自然无需恢复）。 */
        if (!end.engaged) return;
        if (end.reason === "unmount") {
          /* X-13：拖拽中切视图（Ctrl+1/2/3）卸载本卡时，画布瞬态就地复位——
             残留的对齐参考线 / 合并提示环会挂到下一次拖拽，dockDrag 残留则让
             灵动岛投放态悬空（挂起闸已由 canvas-gesture 解挂）。 */
          const st = useWidgetStore.getState();
          st.setMergeTargetId(null);
          st.setAlignGuides([], []);
          st.clearDockDrag();
          return;
        }
        setDragging(false);
        if (!gestureCommits(end.reason)) {
          /* Esc / editMode 翻假 = 原位放回：不提交位移，FLIP 弹回（对齐 DockTiles/
             GroupCard 的取消语义）。 */
          discardDrag(elsOf());
          return;
        }
        const draggedIds = group.map((g) => g.id);
        /* 拖拽期间位移直写在 --drag-dx/--drag-dy 上（见 onFrame），松手时一次性：
           ① 把最终位移写进 dragPreview（commitDragMove 的数据源，入岛/合并分支会清掉）；
           ② 清除直写的 CSS 变量——React 对命令式样式无感知，不清会与提交后的
              left/top 双重偏移；同帧清+提交由 drag-commit 两帧过渡抑制兜住。 */
        /* [DROP] 松手同帧补写最终指针：拖动期的指针写在合帧里，pointerup 与最后一次
           pointermove 同帧到达时，挂起帧已被收尾取消（起拖即甩的极端情形 store 里
           甚至还没有 dockDrag）——overIsland/insertIndex 判定会停在上一帧（快速甩动
           ≈16ms 行程，足以跨过 24px 命中边缘）。用松手坐标补写一次，DockDropZone
           的同步订阅链会即时修正 overIsland/insertIndex，下方 getState 读取即最新。 */
        if (end.reason === "pointerup") {
          const dd = useWidgetStore.getState().dockDrag;
          useWidgetStore.getState().setDockDrag({
            pointer: { x: end.pointer.clientX, y: end.pointer.clientY },
            overIsland: dd?.overIsland ?? false,
            insertIndex: dd?.insertIndex ?? 0
          });
        }
        const st = useWidgetStore.getState();
        st.setMergeTargetId(null);
        const finalPreview: Record<string, { dx: number; dy: number }> = {};
        for (const g of group) finalPreview[g.id] = { dx: live.dx, dy: live.dy };
        // I4：随行选中组的位移进同一份 preview（id 同池），commitDragMove 分别写回两张表。
        for (const g of dragGroups) finalPreview[g.id] = { dx: live.dx, dy: live.dy };
        st.setDragPreview(finalPreview);
        for (const el of elsOf()) {
          if (!el) continue;
          el.style.removeProperty("--drag-dx");
          el.style.removeProperty("--drag-dy");
        }
        /* [DROP] 三块投放目标（岛 / 环绕球 / 合并编组）同池竞争，优先级与解析
           统一在 drop-target（岛 → 球 → 合并 → 画布），不在本函数里再写一套
           if 级联。逐级懒算：岛命中时球（读 DOM + gBCR）与合并（扫全部实例/组）
           都不跑；球命中时合并同样跳过——低优先级结果反正会被表丢弃。
           F-2 入口 a：松手命中岛 → 本卡成为岛磁贴（D1 默认复制：磁贴绑定本实例、
           卡片留在画布回原位；Alt = 移动：实例再走既有回收站可撤销路径），不提交拖拽
           位移。pointercancel（Alt-Tab / 系统手势接管）不视为投放。 */
        const dropped = end.reason === "pointerup";
        const hits: DropHits = { island: dropped && !!st.dockDrag?.overIsland };
        /* 环绕球：拖到球上松手 = 收进环绕，与右键「收进环绕」同语义。
           命中后同样不提交位移——实例几何原封不动，「移回画布」就天然回原位。
           环绕是环形，没有「插到第几格」：一律追到末尾。 */
        if (dropped && !hits.island) {
          hits.shelf = shelfEntryOk && shelfDropHit(end.pointer.clientX, end.pointer.clientY);
        }
        /**/
        let mergeTarget: MergeTarget | null = null;
        if (dropped && !hits.island && !hits.shelf) {
          mergeTarget = mergeTargetFor(end.pointer.clientX, end.pointer.clientY, draggedIds, {
            x: origin.x + live.dx,
            y: origin.y + live.dy,
            w,
            h
          });
          hits.merge = mergeTarget != null;
        }
        const drop = resolveDropHit(hits);
        if (drop === "island") {
          const tile = createDockTile(type, id);
          st.addDockTile(tile, st.dockDrag!.insertIndex);
          st.setDragPreview({});
          st.setAlignGuides([], []);
          // 入岛去重（widget-store.findDockTileConflict）：本实例已绑定在岛上时 addDockTile
          // 是 no-op——不复制、不移动，回弹 + 提示，与图库入口的「已在灵动岛」同口径。
          const added = useWidgetStore.getState().dock.tiles.some((t) => t.id === tile.id);
          if (!added) {
            pushAppToast(tr("已在灵动岛"), "", "info");
            setDockSpring(true);
            safeTimeout(() => setDockSpring(false), 220);
          } else if (end.pointer.altKey) {
            removeAnimated([id]);
            pushAppToast(tr("已移入灵动岛"), "", "info", {
              action: {
                label: tr("撤销"),
                run: () => {
                  const s = useWidgetStore.getState();
                  s.restoreWidget(id);
                  s.removeDockTile(tile.id);
                }
              }
            });
          } else {
            setDockSpring(true);
            safeTimeout(() => setDockSpring(false), 220);
          }
        } else if (drop === "shelf") {
          /* 多选拖动：逐张收，类型不允许的跳过（与「＋ 添加」选择器同口径）。 */
          const added: string[] = [];
          for (const wid of draggedIds) {
            const inst = st.instances.find((i) => i.id === wid);
            if (!inst || !canEnterShelf(getWidgetMeta(inst.type))) continue;
            /* 环绕是环形，没有「插到第几格」：一律追到末尾（多选时保持拖拽顺序）。 */
            st.addShelfMember(wid);
            added.push(wid);
          }
          if (added.length === 0) {
            st.commitDragMove();
          } else {
            st.setDragPreview({});
            st.setAlignGuides([], []);
            pushAppToast(tr("已收进悬浮球"), "", "info", {
              action: {
                label: tr("撤销"),
                run: () => {
                  const s = useWidgetStore.getState();
                  for (const wid of added) s.moveShelfMemberToCanvas(wid);
                }
              }
            });
          }
        } else if (drop === "merge") {
          /* mergeTarget 非空由 hits.merge 保证；mergeIntoGroup 仍可能拒绝
             （目标自己也在被拖 / 目标已被编组 / 目标实例已消失）——拒绝即回落成
             普通位移，与旧级联的 `else if (!merged)` 同口径。 */
          const merged = mergeTarget ? st.mergeIntoGroup(draggedIds, mergeTarget) : null;
          if (merged) {
            st.setDragPreview({});
            st.setAlignGuides([], []);
            const { groupId, appendedIds } = merged;
            pushAppToast(tr("已合并编组"), "", "info", {
              action: {
                label: tr("撤销"),
                run: () => {
                  const s = useWidgetStore.getState();
                  // 静默摘除（U3）：撤销动作本身不再逐成员弹「已移出编组」toast。
                  for (let k = appendedIds.length - 1; k >= 0; k--)
                    s.removeGroupMember(groupId, appendedIds[k], { feedback: false });
                }
              }
            });
          } else {
            st.commitDragMove();
          }
        } else {
          st.commitDragMove();
        }
        st.clearDockDrag();
      }
    });
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
  };

  /* ---- 8 方向缩放 ----
     几何数学收敛在 canvas-gesture.resizeRect（与 GroupCard 同源纯函数）：
     方向外推 → 网格吸附 → 左上边界 → 最小尺寸；这里只写瞬态预览。 */
  const onResizeStart = (handle: string, e: React.PointerEvent) => {
    if (!editMode) return;
    e.stopPropagation();
    selectWidget(id);
    /* PERF-1/F-2：缩放与拖拽同属「编辑会话」，期间只写瞬态 resizePreview，
       挂起跨窗口广播，pointerup 解除时一次性 commit + 补发最终快照。 */
    const rect = { x, y, w, h };
    gesture.begin({
      kind: "resize",
      start: e,
      /* 缩放不挂起命中采集（拖拽才挂）。 */
      suspendHitRects: false,
      onFrame: (frame) => {
        /* 只写瞬态 resizePreview（不写 instances、不落盘），pointerup 时一次性
           commit；否则每 rAF 重建 instances 会让所有订阅它的组件逐帧重算。 */
        useWidgetStore.getState().setResizePreview({
          id,
          ...computeResizeRect({ handle, rect, dx: frame.dx, dy: frame.dy, min: meta.minSize, snap })
        });
      },
      onEnd: (end) => {
        const pv = useWidgetUIStore.getState().resizePreview;
        /* T-10：Esc / editMode 翻假 / 卸载走丢弃路径——清预览不 commit，回到缩放前
           几何。退出编辑视为放弃本次未确认的缩放。 */
        if (!gestureCommits(end.reason)) {
          if (pv && pv.id === id) useWidgetStore.getState().setResizePreview(null);
          return;
        }
        /* 只提交本卡的预览：resizePreview 是单值瞬态，别的卡的会话不得被连坐。 */
        if (pv && pv.id === id) useWidgetStore.getState().commitResize();
      }
    });
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
  };

  /* ---- 统一 pointermove / pointerup ----
     C1：拖拽与缩放共用一个指针会话（canvas-gesture），事件只做转发；会话内部
     按 kind 分流到各自的 onFrame / onEnd，收尾幂等（手柄与卡根的 pointerup
     会各冒泡一次）。 */
  const onPointerMove = (e: React.PointerEvent) => {
    gesture.current()?.move(e);
  };

  const onPointerUp = (e: React.PointerEvent) => {
    /* FC-08：没有在途会话（非编辑模式的普通单击，或编辑模式点在卡片空白/内部
       控件上没起拖）时直接早退。此前照样走收尾：白减一次全局挂起计数
       （resumeHitRects 在 0→0 时还会广播一次全量命中重采——querySelectorAll +
       逐元素 gBCR），并白写一次瞬态与整包布局提交。没有会话就没有收尾动作。 */
    const session = gesture.current();
    if (!session) return;
    /* P1（审计修复）：Windows 上拖拽/缩放中 Alt-Tab 或系统手势接管会派发
       pointercancel 而非 pointerup——cancel 的收尾语义与 up 完全一致（提交已
       预览的位移、解除挂起），会话按 reason 分流。 */
    session.end(e.type === "pointercancel" ? "pointercancel" : "pointerup", e);
  };

  /* G13 键盘选中：编辑模式下卡片可 Tab 聚焦（非编辑模式不进 Tab 序——卡片
     内容控件已各自可聚焦，壳层再加一站只会污染遍历顺序）。聚焦壳层即选中
     （与指针按下选中同语义），选中后方向键微移 / Shift+方向键缩放 / Delete
     删除（见上方 Keyboard nudge）随之可用；e.target 校验保证焦点来自壳层
     本身，聚焦内部控件不劫持选中。 */
  const onCardFocus = (e: React.FocusEvent) => {
    if (!editMode || e.target !== e.currentTarget) return;
    if (!useWidgetStore.getState().selectedIds.includes(id)) selectWidget(id);
    bringToFront(id);
  };

  /* ---- 右键：统一上下文菜单。编辑模式同样弹菜单而非直接删除——右键的
     心智是「操作菜单」，秒删极易误伤；菜单里的删除项自带撤销 toast。 ---- */
  const onContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    // 输入框等编辑控件右键交给全局「剪切/复制/粘贴」编辑菜单。
    const target = e.target as HTMLElement;
    if (target.closest("input, textarea, [contenteditable='true'], [contenteditable='']")) return;
    bringToFront(id);
    openContextMenu(e, [
      // 编辑模式下「编辑布局」是冗余项（已经在编辑了）。
      ...(editMode ? [] : [{ label: tr("编辑布局"), icon: <Pencil size={15} />, onSelect: () => setEditMode(true) }]),
      { label: tr("配置"), icon: <Settings size={15} />, onSelect: () => setConfigOpen(true) },
      /* R2：独立卡片的重命名入口（与编组标签双击/设置页同一实现）——label
         渲染层早已支持，此前只有编组成员改得了名。 */
      { label: tr("重命名"), icon: <Pencil size={15} />, onSelect: () => void promptRenameInstance(id, tr) },
      ...(hasExpanded
        ? [{ label: tr("展开沉浸视图"), icon: <Maximize2 size={15} />, onSelect: () => openExpanded() }]
        : []),
      ...(shelfEntryOk
        ? [
            {
              label: tr("收进悬浮球"),
              icon: <PanelRight size={15} />,
              onSelect: () => addShelfMember(id)
            }
          ]
        : []),
      { type: "separator" },
      {
        label: tr(clickThrough ? "鼠标穿透：开" : "鼠标穿透：关"),
        icon: <MousePointerClick size={15} />,
        onSelect: () => {
          update(id, { clickThrough: !clickThrough });
          /* #74 开启瞬间：卡片闪一下作为状态确认（原「穿透」角标已按用户要求移除）。 */
          if (!clickThrough) {
            setCtFlash(true);
            safeTimeout(() => setCtFlash(false), 600);
          }
        }
      },
      { type: "separator" },
      { label: tr("置顶显示"), icon: <ArrowUpToLine size={15} />, onSelect: () => bringToFront(id) },
      { label: tr("移到底层"), icon: <ArrowDownToLine size={15} />, onSelect: () => sendToBack(id) },
      { type: "separator" },
      { label: tr("复制小组件"), icon: <Copy size={15} />, onSelect: () => duplicateW(id) },
      { type: "separator" },
      { label: tr("删除"), icon: <Trash2 size={15} />, danger: true, onSelect: () => removeAnimated([id]) }
    ]);
  };

  /* ---- B1 就地配置弹层 ----
     「配置」不再跳设置窗口：悬浮工具条与右键菜单都打开锚定在卡片上方的
     WidgetConfigPopover（常用项就地改，「更多设置」再跳深度页）。open 无需
     防抖——setState 幂等，pointerdown 与 click 双触发无害。 */

  return (
    <div
      className={`widget-card${editMode ? " editing" : ""}${dragging ? " dragging" : ""}${dockSpring ? " dock-drop-back" : ""}${hovered ? " hovered" : ""}${pinned ? " pinned" : ""}${isMergeTarget ? " merge-target" : ""}${isSelected ? " selected" : ""}${exiting ? " is-exiting" : ""}${entering ? " fly-in" : ""}${pulsing ? " pulse-in" : ""}${posAnim ? " pos-anim" : ""}${ctFlash ? " ct-flash" : ""}${fileDropTarget ? " file-drop-target" : ""}`}
      data-widget-id={id}
      data-widget-type={type}
      {...contentHostSizeAttrs(sizeProfile)}
      data-click-through={clickThrough ? "true" : undefined}
      style={
        {
          left: resizeRect?.x ?? x,
          top: resizeRect?.y ?? y,
          width: resizeRect?.w ?? w,
          height: resizeRect?.h ?? h,
          // 拖拽中必须压在所有卡片之上：z 随每次置顶单调 +1、只在超过 MAX_Z 才
          // 归一，长期会话里轻易越过此前写死的 9999，拖动的卡片会钻到别的卡下面。
          zIndex: dragging ? MAX_Z + 1 : z,
          transition: posTransition,
          "--widget-bg-alpha": (globalOpacity / 100) * (previewOpacity ?? opacity ?? 1),
          ...widgetSizeVars(sizeProfile)
        } as React.CSSProperties
      }
      onPointerDown={editMode ? onDragStart : undefined}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      /* P1（审计修复）：Windows 上拖拽/缩放中 Alt-Tab 或系统手势接管会派发
         pointercancel 而非 pointerup——不处理会让 drag/resize ref 残留、
         widgetsSyncSuspended 永久为 true，此后所有布局编辑不再同步到其他窗口。
         cancel 的收尾语义与 up 完全一致（提交已预览的位移、解除挂起）。 */
      onPointerCancel={onPointerUp}
      onContextMenu={onContextMenu}
      onFocus={onCardFocus}
      tabIndex={editMode ? 0 : undefined}
      role={editMode ? "group" : undefined}
      aria-label={
        editMode ? `${displayName}（${tr("已选中，方向键移动，Shift+方向键缩放，Delete 删除，F2 重命名")}）` : undefined
      }
      onMouseEnter={() => {
        cancelHide();
        if (!editMode && !clickThrough) {
          cancelRaise();
          raiseTimer.current = window.setTimeout(() => bringToFront(id), 140);
        }
        setHovered(!clickThrough);
      }}
      onMouseLeave={() => {
        cancelRaise();
        scheduleHide();
      }}
      onDoubleClick={() => {
        bringToFront(id);
        setPinned((p) => !p);
      }}
    >
      <div className="widget-card-body" ref={bodyRef} onScroll={syncMoreBelow}>
        {/* Suspense 在 ErrorBoundary 内层：chunk 加载失败时由错误边界兜住，
            显示可重试的错误卡片而不是让整个画布白屏（P4 懒加载配套）。
            U-4：重试经 onRetry 先弃缓存的 rejected import（真重试）。 */}
        <WidgetErrorBoundary instanceId={id} type={type} onRetry={() => resetWidgetLazy(type)}>
          <Suspense fallback={<div className="widget-skeleton" aria-busy="true" />}>
            <Content instanceId={id} />
          </Suspense>
        </WidgetErrorBoundary>
      </div>

      {/* 编辑模式底部弹出工具栏（#62：延迟卸载补退场） */}
      {showEditUi && (
        <div
          className={`widget-editbar-bottom${editUiClosing ? " is-closing" : ""}`}
          style={{
            position: "absolute",
            bottom: 8,
            left: "50%",
            transform: "translateX(-50%)",
            display: "flex",
            alignItems: "center",
            gap: 6,
            /* 高度与左下角视图切换器一致：4px padding + 28px 内容 + 1px 边框 */
            padding: "4px 8px",
            borderRadius: 14,
            background: "var(--paper-solid)",
            border: "1px solid var(--line)",
            color: "var(--muted)",
            fontSize: 12,
            fontWeight: 600,
            /* 不设阴影：每卡编辑栏浮在卡片底部，带阴影会盖到下方悬浮窗上 */
            boxShadow: "none",
            zIndex: 5,
            pointerEvents: "auto"
          }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <span>{displayName}</span>
          <button
            className="widget-del"
            onClick={() => removeAnimated([id])}
            aria-label={tr("删除小组件")}
            data-interactive
            style={{
              display: "grid",
              placeItems: "center",
              width: 28,
              height: 28,
              border: 0,
              borderRadius: 9,
              background: "transparent",
              color: "var(--muted)",
              cursor: "pointer",
              marginLeft: 4
            }}
          >
            <X size={14} />
          </button>
        </div>
      )}

      {/* 8 个缩放手柄（编辑模式）：与 GroupCard 共用 ResizeHandles。 */}
      <ResizeHandles active={editMode} onArrow={resizeSelectedBy} onResizeStart={onResizeStart} />

      {/* 非编辑模式 hover 快捷操作。
          Portal 到 body：卡片设 overflow:hidden 强制裁剪边界（防止内容阴影越界
          "黑影"盖到相邻悬浮窗），因此悬浮在卡片上边缘之外的快捷操作条必须脱离
          卡片 DOM 树，否则会被裁剪掉、设置按钮不可见。用 fixed 定位到卡片右上角。
          #62 同款延迟卸载：hover 结束后播 .is-closing 退场再卸载。 */}
      {!editMode &&
        quickVisible &&
        createPortal(
          <div
            className={`widget-quickactions${quickClosing ? " is-closing" : ""}`}
            data-interactive
            onClick={(e) => e.stopPropagation()}
            onMouseEnter={cancelHide}
            onMouseLeave={scheduleHide}
            style={{
              position: "fixed",
              /* 卡片贴近屏幕顶部时（上方放不下），改为在卡片下方显示，
               保证设置按钮始终可达、不会悬到屏幕外点不到。 */
              top: y < 40 ? y + h + 4 : y - 32,
              /* P1-05：x/w 是布局单位，fixed 的 right 也是布局单位——视口宽取
                 layout-frame 的 viewport()，缩放 ≠100% 时快捷条不再偏出卡片右缘。 */
              right: viewport().w - (x + w) + 10
            }}
          >
            <span className="widget-quick-name">{displayName}</span>
            <span className="widget-quick-divider" />
            {/* C1 展开入口：仅登记了 ExpandedComponent 的类型显示（悬浮工具条第五键）。 */}
            {hasExpanded && (
              <button
                className="quick-btn"
                onPointerEnter={warmExpanded}
                onClick={(e) => {
                  e.stopPropagation();
                  openExpanded();
                }}
                title={tr("展开沉浸视图")}
                aria-label={tr("展开沉浸视图")}
                aria-haspopup="dialog"
                aria-expanded={expandedActive}
                data-interactive
              >
                <Maximize2 size={13} />
              </button>
            )}
            <button
              className="quick-btn"
              onPointerDown={(e) => {
                e.stopPropagation();
                setConfigOpen(true);
              }}
              onClick={(e) => {
                e.stopPropagation();
                setConfigOpen(true);
              }}
              title={tr("配置此小组件")}
              aria-label={tr("配置此小组件")}
              aria-haspopup="dialog"
              aria-expanded={configOpen}
              data-interactive
            >
              <Settings size={13} />
            </button>
            <button
              className="quick-btn"
              onClick={() => bringToFront(id)}
              title={tr("置顶显示")}
              aria-label={tr("置顶显示")}
              data-interactive
            >
              <ArrowUpToLine size={13} />
            </button>
            <button
              className="quick-btn"
              onClick={() => sendToBack(id)}
              title={tr("移到底层")}
              aria-label={tr("移到底层")}
              data-interactive
            >
              <ArrowDownToLine size={13} />
            </button>
            <button
              className="quick-btn danger"
              onClick={() => removeAnimated([id])}
              title={tr("删除小组件")}
              aria-label={tr("删除小组件")}
              data-interactive
            >
              <Trash2 size={13} />
            </button>
          </div>,
          document.body
        )}

      {/* B1 就地配置弹层：非编辑模式常挂载（内部自管延迟卸载），锚定卡片矩形。
          弹层虽 Portal 到 body，React 合成事件仍沿组件树冒泡回卡片——弹层容器
          已对 pointerdown/click/contextmenu/doubleclick stopPropagation，不会
          误触发卡片的拖拽/右键/双击钉住。 */}
      {!editMode && (
        <WidgetConfigPopover
          instanceId={id}
          widgetType={type}
          anchor={{ x, y, w, h }}
          open={configOpen}
          onClose={closeConfig}
        />
      )}

      {/* C1 沉浸展开遮罩：首次展开后常驻挂载（expandedOnce），收起只切
          active（遮罩 display:none + 内容暂停），重开不重建。Portal 到 body
          脱离卡片 overflow 裁剪；外层 Suspense 兜遮罩 chunk，内层兜沉浸组件
          chunk（骨架在面板内显示），错误边界隔离沉浸组件崩溃。 */}
      {expandedOnce &&
        Expanded &&
        createPortal(
          <Suspense fallback={null}>
            {/* 遮罩外壳自身抛错也要兜住（内层边界只包沉浸组件）：崩溃即收起展开态，
              否则 expand-store 里仍是展开、Esc 由已崩溃的遮罩接管、整窗白屏。
              U-4：重试同时弃缓存遮罩 chunk 的 rejected import。 */}
            <WidgetErrorBoundary
              instanceId={id}
              type={`${type}:expand-overlay`}
              fallback={null}
              onError={closeExpanded}
              onRetry={WidgetExpandOverlayLazy.reset}
            >
              <WidgetExpandOverlayLazy.Component
                active={expandedActive}
                origin={{ x, y, w, h }}
                title={displayName}
                onClose={closeExpanded}
                sizeKey={`widget:${type}`}
                floating={!!meta?.expandFloating}
              >
                <WidgetErrorBoundary instanceId={id} type={type} onRetry={() => resetWidgetLazy(type)}>
                  <Suspense
                    fallback={
                      <div className="widget-skeleton" aria-busy="true" style={{ position: "absolute", inset: 16 }} />
                    }
                  >
                    <Expanded instanceId={id} active={expandedActive} />
                  </Suspense>
                </WidgetErrorBoundary>
              </WidgetExpandOverlayLazy.Component>
            </WidgetErrorBoundary>
          </Suspense>,
          document.body
        )}
    </div>
  );
}

/* PERF-1：卡片默认 memo——拖拽/缩放期间只有参与的卡片因 props/预览位移变化
   重渲，未参与的卡片 props 稳定（原始值）跳过渲染，避免全画布组件树逐帧重渲。 */
export const WidgetCard = memo(WidgetCardBase);
