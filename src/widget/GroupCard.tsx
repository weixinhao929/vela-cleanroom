/**/
import {
  memo,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent
} from "react";
import { createPortal } from "react-dom";
import { useShallow } from "zustand/react/shallow";
import { ArrowDownToLine, ArrowUpToLine, Copy, GripVertical, Layers, Pencil, Settings, Trash2, X } from "lucide-react";
import { openContextMenu } from "../components/ContextMenu";
import { confirmDialog } from "../components/PromptDialog";
import { pushAppToast } from "../components/ToastHost";
import { promptRenameGroup, promptRenameInstance } from "./rename";
import { isEditChromeTarget, isWidgetControlTarget } from "./edit-chrome";
import { useT } from "../i18n-lite";
import { pickSpatialEase, prefersReducedMotion } from "../lib/anim";
import { useHoverIntent } from "../lib/use-hover-intent";
import { animDurations } from "../lib/durations";
import { makeResettableLazy } from "../lib/make-resettable-lazy";
import { originLimit, toLayout } from "../lib/layout-frame";
import { HIT_RECTS_DIRTY_EVENT } from "./useClickThrough";
import { gestureCommits, resizeRect as computeResizeRect, useCanvasGesture } from "./canvas-gesture";
import { useSettingsStore } from "../store/settings-store";
import { getWidgetMeta, resetWidgetLazy } from "./registry";
import { widgetDisplayName } from "./display-name";
import { ShellErrorRetry, warnShellError } from "./shell-error";
import { WidgetErrorBoundary } from "./WidgetErrorBoundary";
import { ResizeHandles } from "./ResizeHandles";
import {
  useWidgetUIStore,
  useWidgetStore,
  GRID,
  MAX_Z,
  markEntering,
  markPulse,
  snapToGrid,
  ARROW_DELTA
} from "./widget-store";
import { GROUP_MIN_SIZE, findMergeTargetAt, willDisbandAfterExtract } from "./widget-groups";
import { resolveWidgetSize } from "./widget-size";
import { contentHostSizeAttrs, useContentHost } from "./use-content-host";
import {
  applyStripTransitions,
  createStripClickSwallow,
  createStripSession,
  endStripSession,
  measureStrip,
  pinStripSource,
  stripFollowOffset,
  type StripSession,
  type StripState
} from "./strip-reorder";
import { computeAlignAdjust, ALIGN_THRESHOLD_PX } from "./align-guides";
import { GroupBloom, BLOOM_HOVER_INTENT_MS, BLOOM_LEAVE_GRACE_MS, type BloomAnchor } from "./GroupBloom";
import { WidgetConfigPopover } from "./WidgetConfigPopover";

/* 编组配置面板（B1 同款就地弹层：组级透明度 + 成员下一级管理）懒加载：
   M3Slider → motion 引擎只有首次打开配置时才进内存。
   U-4：可重置 lazy——chunk 拉取失败后「重试」经 reset 弃缓存再重新 import
   （本地错误边界见渲染处的 FC-01 说明）。 */
const GroupConfigPanel = makeResettableLazy(
  () => import("./GroupConfigPanel").then((m) => ({ default: m.GroupConfigPanel })),
  "GroupConfigPanel"
);

const TAB_H = 30;
/** 标签拖拽启动阈值：位移超过该值才算「拖动」（对齐 DockTiles/弹层拖拽）。 */
const TAB_DRAG_THRESHOLD = 4;
/** 整组拖拽启动阈值（对齐 WidgetCard DRAG_THRESHOLD_PX）：超过才算拖动，
    成员控件（滑条/弹层把手）上的微动与点击不触发托起、置顶与提交。 */
const GROUP_DRAG_THRESHOLD = 3;

/**
 * 标签拖拽会话（灵动岛 F-3 同款）：条内移动 = 重排——幽灵芯片跟手、源标签
 * 压暗占位、其余标签实时让位 + 插入竖条预告，松手 FLIP 落位 +
 * reorderGroupMembers 一次提交；移出标签条 = 摘出（其余标签收拢让位、幽灵
 * 半透明），拖回条内再切回重排。
 *
 * C2：几何快照 / 槽位状态机 / 让位 / 插入位 / 吞点击 / FLIP 落位全部在
 * `strip-reorder`（与岛磁贴、应用栏图标共用），这里只剩视觉层与提交动作。
 */
type TabDragSession = {
  pointerId: number;
  startX: number;
  startY: number;
  moved: boolean;
  memberId: string;
  memberName: string;
  /** 起拖时 memberIds 快照：松手时组员若已被其它窗口改过则放弃提交。 */
  ids: string[];
  tabEl: HTMLButtonElement;
  ghost: HTMLDivElement | null;
  /** 条带会话（越过阈值后创建；之前为 null）。 */
  session: StripSession | null;
  lastX: number;
  lastY: number;
};

/** 会话涉及的全部 DOM 元素（卡片/组根节点；React 外查询，元素可能已卸载）。 */
function dragElementsOf(d: { cards: { id: string }[]; groups: { id: string }[] }): (HTMLElement | null)[] {
  return [
    ...d.cards.map((c) => document.querySelector<HTMLElement>(`[data-widget-id="${c.id}"]`)),
    ...d.groups.map((g) => document.querySelector<HTMLElement>(`[data-group-id="${g.id}"]`))
  ];
}

function GroupCardBase({ group }: { group: import("./widget-groups").WidgetGroup }) {
  const tr = useT();
  /* Q-22（第四轮审查修复）：原「整订 instances 引用 + useMemo 过滤」在
     zustand Object.is 语义下挡住了同引用写入，但任何实例变化（拖拽提交/
     改任意一张卡/置顶/回收站进出）都换数组引用 → 全部组卡重渲并重算过滤。
     改为 useShallow 的成员过滤订阅：selector 每次返回新数组，但浅比较按
     元素引用判等——成员对象走不可变更新，无关实例的变化浅相等不重渲；
     成员自身被编辑或成员增删才失效（与 WidgetCard 的「同类型成员签名」
     订阅同一条重渲纪律，F1 的目标由浅比较而非引用稳定达成）。 */
  const memberInstances = useWidgetStore(useShallow((s) => s.instances.filter((i) => i.groupId === group.id)));
  /* 第十一轮审查 Q-29：此前本 selector 每次 store 变更都遍历全表 `s.instances`
     **两次**并拼接一个长字符串。改用 `useShallow` 比较以避免无关 store 写触发
     重渲。

     注意：useShallow 是**浅**比较（逐元素 `Object.is`），所以 selector 必须返回
     **原始值**数组（字符串/数字）。早先一版返回 `{type,id}` 对象数组，每个元素
     每次都是新对象引用 → 浅比较恒不等 → 每次 store 变更都换引用，配合下游
     useMemo 依赖直接形成 "Maximum update depth exceeded" 循环。故拼接回
     字符串数组：元素是原始值，浅比较才真正生效，且比拼接长字符串少一次
     拼接开销（下游 nameInstances 直接映射，无需再 split/join）。 */
  const sameTypeIds = useWidgetStore(
    useShallow((s) => {
      const types = new Set<string>();
      for (const i of s.instances) {
        if (i.groupId === group.id && !types.has(i.type)) types.add(i.type);
      }
      const ids: string[] = [];
      for (const i of s.instances) {
        if (types.has(i.type)) ids.push(`${i.type} ${i.id}`);
      }
      return ids;
    })
  );
  const switchTab = useWidgetStore((s) => s.switchGroupTab);
  const removeMember = useWidgetStore((s) => s.removeGroupMember);
  const bringToFront = useWidgetStore((s) => s.bringGroupToFront);
  const sendToBack = useWidgetStore((s) => s.sendGroupToBack);
  const editMode = useWidgetStore((s) => s.editMode);
  const setEditMode = useWidgetStore((s) => s.setEditMode);
  /* D 节动画标记订阅（派生布尔，组 id 与实例 id 同池）：新建/撤销重建入场、
     并入/摘出/定位脉冲、退场、一次性 left/top 过渡（时间线恢复/视口回收）。 */
  const exiting = useWidgetStore((s) => s.exitingIds.includes(group.id));
  const entering = useWidgetStore((s) => s.enteringIds.includes(group.id));
  const pulsing = useWidgetStore((s) => s.pulseIds.includes(group.id));
  const posAnim = useWidgetStore((s) => s.posAnimIds.includes(group.id));
  /* F1-05（组卡侧）：容器位移过渡结束后补一次命中重采；组体整块是命中面，
     过渡中段采到的仍是旧矩形。 */
  useEffect(() => {
    if (!posAnim) return;
    const t = window.setTimeout(
      () => window.dispatchEvent(new Event(HIT_RECTS_DIRTY_EVENT)),
      Math.round(animDurations().spatialMs) + 60
    );
    return () => window.clearTimeout(t);
  }, [posAnim]);
  /**/
  const isMergeTarget = useWidgetUIStore((s) => s.mergeTargetId === group.id);
  /* I4 编辑模式选中态（派生布尔）：框选/Ctrl 点选可包含组，与卡片 .selected
     同语言（对齐根因：组此前在编辑模式完全不可选中）。 */
  const selected = useWidgetStore((s) => s.selectedId === group.id || s.selectedIds.includes(group.id));
  /* S7：组是主选中单元（selectedId）——此前键盘路径只挂在 WidgetCard 的主
     单元 handler 上，纯组选中（无卡片在选中集）时方向键/Delete/F2 全哑。
     主单元唯一（卡或组只挂一处），moveSelectedBy 不会 ×2 触发。 */
  const primarySelected = useWidgetStore((s) => s.selectedId === group.id);
  /* 编辑模式 8 向缩放：瞬态 resizePreview 以组 id 为键（与卡片缩放同一闸门，
     拖拽期挂起跨窗同步、松手一次提交）。 */
  const resizeRect = useWidgetUIStore((s) =>
    s.resizePreview && s.resizePreview.id === group.id ? s.resizePreview : null
  );
  /* 全局不透明度驱动整窗透明度，组级 opacity 作为乘数（与卡片同式）；
     配置面板滑条拖动中的瞬态预览只读本组。 */
  const globalOpacity = useSettingsStore((s) => s.widgetOpacity);
  /* U-3（重渲纪律）：组级透明度预览走派生标量订阅，不订阅整个
     opacityPreview 对象——原始引用订阅下，任一编组面板/成员弹层拖透明度
     滑条（预览逐帧写 store、每帧换对象引用）都会让全部编组卡一起重渲；
     只匹配本组 id 时无关预览期间 selector 输出恒为 null（Object.is 稳定），
     与 WidgetCard 的 previewOpacity 订阅同一条纪律。 */
  const previewOpacity = useWidgetUIStore((s) =>
    s.opacityPreview && s.opacityPreview.id === group.id ? s.opacityPreview.value : null
  );
  /* B1 编组配置弹层：右键「配置」打开（组级透明度 + 成员下一级管理）。 */
  const [cfgOpen, setCfgOpen] = useState(false);
  const [cfgArmed, setCfgArmed] = useState(false);
  useEffect(() => {
    if (cfgOpen) setCfgArmed(true);
  }, [cfgOpen]);
  /* 进入编辑模式收起配置弹层（编辑手势与弹层外点语义冲突）——组级面板与
     成员下一级「配置此小组件」弹层都要收（后者开着会让整窗保持可交互，
     与编辑手势/拖拽抢事件；WidgetCard 对自己的弹层同款处理）。 */
  useEffect(() => {
    if (editMode) {
      setCfgOpen(false);
      setMemberCfgOpen(false);
    }
  }, [editMode]);
  /* 成员「配置此小组件」：面板外（本组件）承载成员的就地配置弹层——面板与
     成员弹层共用单例互斥事件，弹层若挂在面板内会被互斥关闭连坐卸载。 */
  const [memberCfg, setMemberCfg] = useState<{ id: string; type: string } | null>(null);
  const [memberCfgOpen, setMemberCfgOpen] = useState(false);
  const openMemberConfig = useCallback((memberId: string, widgetType: string) => {
    setCfgOpen(false);
    setMemberCfg({ id: memberId, type: widgetType });
    setMemberCfgOpen(true);
  }, []);

  // memberIds 顺序为准（sanitize 已保证全部存在）；标签拖拽重排会话期间用
  // 本地 override 预览新顺序，松手才提交 store。
  /* 标签拖拽态（只在离散变化时写 React——源标签压暗 + 插入竖条位置）；
     跟手位移、让位与幽灵全走命令式 DOM，逐指针事件不过 React。 */
  const [tabDrag, setTabDrag] = useState<{ id: string; mode: "reorder" | "extract"; barX: number | null } | null>(null);
  const orderedIds = group.memberIds;
  const members = orderedIds
    .map((id) => memberInstances.find((i) => i.id === id))
    .filter((i): i is NonNullable<typeof i> => !!i);
  const active = members.find((m) => m.id === group.activeId) ?? members[0];
  const meta = active ? getWidgetMeta(active.type) : null;
  const Content = meta?.component;
  /* 成员下一级透明度：U6 组级乘数同时作用于壳与内容（全局 × 组 × 成员逐级
     相乘）——滑条拖低时整组（含成员内容）一起变淡，与「组透明度」直觉一致
     （此前只淡壳背景，内容恒不透明读作「滑条坏了」）；面板滑条经
     opacityPreview（单值、按 id 匹配组或激活成员）即时预览。激活成员的
     预览同样是派生标量订阅（U-3）：selector 闭包捕获 active.id，切标签后
     组件重渲即换新 selector，只精确订阅当前激活成员。 */
  const activePreviewOpacity = useWidgetUIStore((s) =>
    s.opacityPreview && active && s.opacityPreview.id === active.id ? s.opacityPreview.value : null
  );
  const groupAlpha = previewOpacity ?? group.opacity ?? 1;
  const activeMemberAlpha = (globalOpacity / 100) * groupAlpha * (activePreviewOpacity ?? active?.opacity ?? 1);

  /* ---- 成员内容命中面（穿透契约 + 空间档 + 溢出可发现性）----
     组内成员没有 `.widget-card` 根节点，内容直接渲染在 `.widget-group-body`
     里。三件事都只能挂在组体上才能与独立卡片等价：
      1) 命中面：useClickThrough 的 SELECTOR 收 `.widget-group-body`，整块成员
         内容上报交互矩形——否则内容空白、滚动条槽位与滚轮通道全落在穿透区
         （实测：待办并入编组后滚动条拖不动、滚轮时灵时不灵）；
      2) 空间档：尺寸档 CSS 全挂在 `.widget-card[data-wsize|waxis|compact]`，
         组内换宿主到组体（CSS 侧 `:is(.widget-card, .widget-group-body)`），
         否则小尺寸组里成员仍按默认留白排版，内容无谓溢出；
      3) 溢出渐隐：滚动条与卡片同一设计语言（隐藏），`has-more-below` 底缘
         渐隐承担「还能滚」的信号（同 `.widget-card-body`）。 */
  const bodyGeom = resizeRect ?? group;
  const bodySize = resolveWidgetSize(Math.max(1, bodyGeom.w - 2), Math.max(1, bodyGeom.h - TAB_H - 2 - 16));
  const bodyRef = useRef<HTMLDivElement | null>(null);
  /* 观察面（组体盒子 + 内容根）、内容根转挂与卸载清理走 use-content-host
     （卡片 / 编组 / 悬浮球展开面板同一份判定）；resetKey 用激活成员 id：
     切签等于整棵内容根替换，重挂一次比等 MutationObserver 更确定。 */
  const syncBodyOverflow = useContentHost(bodyRef, { resetKey: active?.id });
  /* 切 tab 回到顶部：组体是同一个滚动容器，沿用上一个成员滚到底的位置会在
     新成员内容较短时直接露出一片空白（读作「内容没了」）。与标签页语义一致，
     换成员即从首屏开始。 */
  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    el.scrollTop = 0;
    syncBodyOverflow();
  }, [active?.id, syncBodyOverflow]);

  /** 显示名：同类型 ≥2 实例时追加创建序号（与 WidgetCard 卡片标题同口径）。
      Q-22：实例视图由同类型签名重建（有序 {id,type}，覆盖全表同类型成员），
      成员的 label 从成员对象补回——widgetDisplayName 的两个输入
      （find(id).label / 同类型计数与序号）分别闭合，渲染输出与整订全表时
      逐字节一致（含跨组/自由实例带来的序号）。 */
  const nameInstances = useMemo(() => {
    const labelById = new Map(memberInstances.map((i) => [i.id, i.label]));
    /* Q-29：sameTypeIds 是 `type id` 原始值数组（浅比较友好），这里解析回对象。 */
    return sameTypeIds.map((token) => {
      const sep = token.indexOf(" ");
      const id = token.slice(sep + 1);
      return { id, type: token.slice(0, sep), label: labelById.get(id) };
    });
  }, [memberInstances, sameTypeIds]);
  const memberName = (m: { id: string; type: string }) => widgetDisplayName(m.type, m.id, nameInstances, tr);

  /* ---- 编辑模式拖动整组（吸附网格 + 智能对齐 + 视口钳位；拖拽期局部
          state，松手提交）。I4 混合拖动：选中集合里的实例与其它组随行刚性
          平移（与 WidgetCard 多选拖拽同一语言）。 ---- */
  const rootRef = useRef<HTMLDivElement>(null);
  /* V8：组卡卸载（解散/删除）时的焦点承接。用「焦点踪迹」判定焦点曾在
     卡内——卸载瞬间被聚焦的标签按钮已随 DOM 移除、activeElement 掉到
     body，cleanup 里直接查 root.contains(activeElement) 恒为假。承接目标
     选激活成员（用户正看着的标签），下一帧其新卡片挂载完成后再聚焦。 */
  const focusWithinRef = useRef(false);
  const activeMemberIdRef = useRef(active?.id ?? "");
  activeMemberIdRef.current = active?.id ?? "";
  useEffect(
    () => () => {
      if (!focusWithinRef.current || document.activeElement !== document.body) return;
      const target = activeMemberIdRef.current;
      if (!target) return;
      requestAnimationFrame(() => {
        const el = document.querySelector<HTMLElement>(`[data-widget-id="${target}"]`);
        /* 解散后成员卡片与组卡卸载同批提交，下一帧可查到；切视图/合并时目标
           卡片不存在，落空即静默。卡片仅编辑模式可聚焦（tabIndex 按模式门控），
           非编辑模式下 focus() 自然无效，不强抢。 */
        if (el) el.focus({ preventScroll: true });
      });
    },
    []
  );
  /* V9：组体悬停 dwell 置顶——卡片有 140ms hover-dwell 自动抬升，编组此前
     只有点标签条/拖拽/右键可置顶，被高 z 卡片压住大半时难以翻身。非编辑
     模式才触发（编辑模式有明确选中语义，不掺自动 z 写入）。 */
  const raiseTimerRef = useRef(0);
  const cancelRaise = useCallback(() => window.clearTimeout(raiseTimerRef.current), []);
  useEffect(() => cancelRaise, [cancelRaise]);
  /* 拖拽中的托起态（.dragging：变量位移 + scale(1.01) + 主色环 + 深投影，
     zIndex 抬到 MAX_Z+1 压过全部卡片/组——对齐 WidgetCard 拖拽语言）。
     二.4 的 rAF 合帧 + CSS 变量直写（--drag-dx/--drag-dy，合成器 transform，
     不重渲整组内容树）现在由 canvas-gesture 的会话承担。 */
  const [dragging, setDragging] = useState(false);
  /* C1：整组拖拽 / 缩放的指针会话统一交给 canvas-gesture（启动阈值、rAF 合帧、
     Esc 取消、editMode 翻假终结、卸载清理都在那里）。与 WidgetCard 的差异只
     体现为适配器：编组拖拽**不挂起命中采集**（suspendHitRects: false），提交走
     updateWidget / updateGroup 的批量循环而不是 commitDragMove。 */
  const gesture = useCanvasGesture(editMode);
  const clearDragVars = (el: HTMLElement) => {
    el.style.removeProperty("--drag-dx");
    el.style.removeProperty("--drag-dy");
  };
  /** 收尾共核：清变量，把一组元素从当前跟手位 FLIP 回弹到 (tx,ty)（吸附差值
      或原位；对齐 WidgetCard / DockShell 吸附回弹语言，reduce-motion 直落）。 */
  const settleDrag = useCallback((pairs: { el: HTMLElement | null; tx: number; ty: number }[]) => {
    const reduce = prefersReducedMotion();
    for (const { el, tx, ty } of pairs) {
      if (!el) continue;
      clearDragVars(el);
      if (reduce || (Math.abs(tx) < 1 && Math.abs(ty) < 1)) {
        el.style.transition = "";
        el.style.transform = "";
        continue;
      }
      const { ease, durMs } = pickSpatialEase(Math.max(Math.abs(tx), Math.abs(ty)));
      el.style.transition = "none";
      el.style.transform = `translate3d(${tx}px, ${ty}px, 0)`;
      void el.getBoundingClientRect();
      window.requestAnimationFrame(() => {
        el.style.transition = `transform ${durMs}ms ${ease}`;
        el.style.transform = "translate3d(0px, 0px, 0)";
        window.setTimeout(() => {
          el.style.transition = "";
          el.style.transform = "";
        }, durMs + 60);
      });
    }
  }, []);
  const onHeadDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!editMode || e.button !== 0) return;
    e.stopPropagation();
    /* I4 组一等公民：编辑模式按下 = 卡片同款选中语义（Ctrl/Shift 翻转多选，
       反选取消则不起拖；否则未选中先单选）。标签按钮自带拖标签会话
       （onTabDown 已截停冒泡），覆盖到的是标签条空白/把手/组体三类起点。 */
    const multi = e.ctrlKey || e.metaKey || e.shiftKey;
    const st0 = useWidgetStore.getState();
    if (multi) {
      st0.toggleSelect(group.id);
      if (!useWidgetStore.getState().selectedIds.includes(group.id)) return;
    } else if (!st0.selectedIds.includes(group.id)) {
      st0.selectWidget(group.id);
    }
    /* 打断尚未播完的吸附回弹（transition/transform/变量内联残留会让新一轮
       拖拽滞后或带旧位移起步）。 */
    const el = rootRef.current;
    if (el) {
      el.style.transition = "";
      el.style.transform = "";
      clearDragVars(el);
    }
    const stNow = useWidgetStore.getState();
    const selSet = new Set(stNow.selectedIds);
    const cards = stNow.instances.filter((i) => selSet.has(i.id)).map((i) => ({ id: i.id, x: i.x, y: i.y }));
    const groups = stNow.groups.filter((g) => selSet.has(g.id)).map((g) => ({ id: g.id, x: g.x, y: g.y }));
    if (!groups.some((g) => g.id === group.id)) groups.push({ id: group.id, x: group.x, y: group.y });
    /* 主矩形原点（吸附基准）与「吸附 + 钳位后的最终位移」（提交与回弹同源）。 */
    const origin = { x: group.x, y: group.y };
    const live = { dx: 0, dy: 0 };
    const draggingIds = new Set<string>([...cards.map((c) => c.id), ...groups.map((g) => g.id)]);
    gesture.begin({
      kind: "drag",
      start: e,
      threshold: GROUP_DRAG_THRESHOLD,
      /* 编组容器拖拽不挂起命中采集（WidgetCard 拖拽才挂——两张卡的行为差异）。 */
      suspendHitRects: false,
      onEngage: () => {
        setDragging(true);
        /* 拖起置顶 + 挂起跨窗广播（对齐 WidgetCard onDragStart；本会话逐帧写
           参考线与投放目标，不能整包广播）。 */
        bringToFront(group.id);
      },
      onFrame: (frame) => {
        const st = useWidgetStore.getState();
        /* I1 智能对齐（与卡片拖拽同源纯函数）：主矩形 = 自身组，候选 = 未编组
           实例 ∪ 未随行组（随行者跟着走，不是吸附锚；编组成员坐标不代表视觉
           位置，本就不参与）。 */
        let nx = Math.max(0, snap(origin.x + frame.dx));
        let ny = Math.max(0, snap(origin.y + frame.dy));
        const others: { x: number; y: number; w: number; h: number }[] = [
          ...st.instances.filter((i) => !i.groupId && !draggingIds.has(i.id)),
          ...st.groups.filter((g) => !draggingIds.has(g.id))
        ];
        const islandTop = st.dock.enabled ? (st.dock.style === "bangs" ? 0 : st.dock.topInset) : null;
        const adj = computeAlignAdjust(
          nx,
          ny,
          group.w,
          group.h,
          others,
          ALIGN_THRESHOLD_PX,
          islandTop == null ? [] : [islandTop],
          origin.y + frame.dy
        );
        nx = adj.x;
        ny = adj.y;
        /* I2 视口钳位（与卡片拖拽同款 40px 抓边）：拖拽期间组不再整只出屏，
           松手不再需要大距离回弹。上限取布局视口（layout-frame.originLimit）——
           nx/ny 已是布局单位，缩放 ≠100% 时上限差 1/zoom 倍。 */
        const limit = originLimit(40);
        live.dx = Math.min(Math.max(0, nx), limit.x) - origin.x;
        live.dy = Math.min(Math.max(0, ny), limit.y) - origin.y;
        for (const el of dragElementsOf({ cards, groups })) {
          if (!el) continue;
          el.style.setProperty("--drag-dx", `${live.dx}px`);
          el.style.setProperty("--drag-dy", `${live.dy}px`);
        }
        st.setAlignGuides(adj.guideXs, adj.guideYs);
        /* I6 组×组投放探测：指针（布局坐标）下 z 最高的非随行组 = 目标——提示环
           与松手判定同源（高亮即落点）；卡片不参与，组拖到卡上仍是移动语义。 */
        const point = toLayout({ x: frame.clientX, y: frame.clientY });
        let probe: string | null = null;
        let probeZ = -Infinity;
        for (const g of st.groups) {
          if (draggingIds.has(g.id)) continue;
          if (point.x < g.x || point.x > g.x + g.w || point.y < g.y || point.y > g.y + g.h) continue;
          if (g.z > probeZ) {
            probeZ = g.z;
            probe = g.id;
          }
        }
        st.setMergeTargetId(probe);
      },
      onEnd: (end) => {
        const st = useWidgetStore.getState();
        /* 未过阈值的按压：无拖拽语义，清干净即返回（不置顶、不提交）。 */
        if (!end.engaged) {
          for (const el of dragElementsOf({ cards, groups })) if (el) clearDragVars(el);
          return;
        }
        if (end.reason === "unmount") {
          /* X-13：拖拽中切视图（Ctrl+1/2/3）卸载本组时，画布瞬态就地复位——
             残留的对齐参考线/合并提示环会挂到下一次拖拽（挂起闸已由
             canvas-gesture 解挂）。 */
          st.setMergeTargetId(null);
          st.setAlignGuides([], []);
          for (const el of dragElementsOf({ cards, groups })) if (el) clearDragVars(el);
          const root = rootRef.current;
          if (root) clearDragVars(root);
          return;
        }
        const mergeTo = useWidgetUIStore.getState().mergeTargetId;
        st.setAlignGuides([], []);
        st.setMergeTargetId(null);
        setDragging(false);
        /* 指针取消（系统手势 / Alt-Tab / editMode 翻假 / Esc）走原位放回：组拖拽
           的取消语义与 Esc 同口径（WidgetCard 的 pointercancel 走提交，两卡不同）。 */
        if (end.reason !== "pointerup") {
          settleDrag(dragElementsOf({ cards, groups }).map((el) => ({ el, tx: live.dx, ty: live.dy })));
          return;
        }
        if (mergeTo && mergeTo !== group.id) {
          /* I6 组×组合并：位移不提交，随行元素弹回原位；源组 DOM 由 mergeGroups
             即刻移除，目标组脉冲确认吞并。 */
          const src = st.mergeGroups(group.id, mergeTo);
          settleDrag(dragElementsOf({ cards, groups }).map((el) => ({ el, tx: live.dx, ty: live.dy })));
          if (src) {
            pushAppToast(tr("已合并编组"), "", "info", {
              action: {
                label: tr("撤销"),
                run: () => {
                  const s = useWidgetStore.getState();
                  for (const id of src.memberIds) s.removeGroupMember(mergeTo, id, { feedback: false });
                  s.restoreGroup(src);
                }
              }
            });
          }
          return;
        }
        /* 常规提交：整组（含随行卡片/组）按吸附 + 钳位后的位移一次落位
           （updateWidget/updateGroup 内部再钳视口，位移为 0 的项是 no-op 写）。 */
        for (const c of cards) st.updateWidget(c.id, { x: c.x + live.dx, y: c.y + live.dy });
        for (const g of groups) st.updateGroup(g.id, { x: g.x + live.dx, y: g.y + live.dy });
        /* 回弹差值以提交后的实际值为准（钳位与吸附值不一致时弹回而非瞬跳）。 */
        const after = useWidgetStore.getState();
        const settlePairs = [
          ...cards.map((c) => {
            const a = after.instances.find((i) => i.id === c.id);
            return {
              el: document.querySelector<HTMLElement>(`[data-widget-id="${c.id}"]`),
              tx: c.x + live.dx - (a?.x ?? c.x + live.dx),
              ty: c.y + live.dy - (a?.y ?? c.y + live.dy)
            };
          }),
          ...groups.map((g) => {
            const a = after.groups.find((x) => x.id === g.id);
            return {
              el: document.querySelector<HTMLElement>(`[data-group-id="${g.id}"]`),
              tx: g.x + live.dx - (a?.x ?? g.x + live.dx),
              ty: g.y + live.dy - (a?.y ?? g.y + live.dy)
            };
          })
        ];
        settleDrag(settlePairs);
      }
    });
    /* 捕获打在按下最深元素上（同 WidgetCard onDragStart）：组体现在盖着成员
       交互内容，捕获到 currentTarget 会把随后的合成 click 改道到容器、成员
       控件收不到点击；捕获到 target 则点击语义不变，拖拽跟手经冒泡到根。 */
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
  };

  /* ---- 编辑模式 8 向缩放整组（与 WidgetCard 缩放同范式）：位移瞬态写
          resizePreview（组 id 为键、挂起跨窗同步），松手一次提交几何；
          只改容器 w/h（含 n/w 边连带 x/y），成员坐标不动（编组是渲染态）。
          C1：几何数学在 canvas-gesture.resizeRect（与卡片同一份纯函数）。 ---- */
  const onResizeStart = (handle: string, e: ReactPointerEvent) => {
    if (!editMode || e.button !== 0) return;
    e.stopPropagation();
    const rect = { x: group.x, y: group.y, w: group.w, h: group.h };
    gesture.begin({
      kind: "resize",
      start: e,
      suspendHitRects: false,
      onFrame: (frame) => {
        useWidgetStore.getState().setResizePreview({
          id: group.id,
          ...computeResizeRect({ handle, rect, dx: frame.dx, dy: frame.dy, min: GROUP_MIN_SIZE, snap })
        });
      },
      onEnd: (end) => {
        const st = useWidgetStore.getState();
        const pv = useWidgetUIStore.getState().resizePreview;
        /* 提交（pointerup / pointercancel）：先清预览再写回组几何——组没有
           commitResize（那是实例级），updateGroup 内部再钳视口。 */
        if (gestureCommits(end.reason)) {
          st.setResizePreview(null);
          if (pv && pv.id === group.id) st.updateGroup(group.id, { x: pv.x, y: pv.y, w: pv.w, h: pv.h });
          return;
        }
        /* T-10：editMode 翻假 / 卸载 / Esc 走丢弃路径（清预览不提交，回到缩放前几何）。 */
        if (pv && pv.id === group.id) st.setResizePreview(null);
      }
    });
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
  };

  /* 拖拽与缩放共用一个指针会话：组根与 8 个手柄的事件都只做转发（end 幂等，
     手柄的 pointerup 会再冒泡到组根一次）。 */
  const onGestureMove = (e: ReactPointerEvent<HTMLElement>) => gesture.current()?.move(e);
  const onGestureUp = (e: ReactPointerEvent<HTMLElement>) => gesture.current()?.end("pointerup", e);
  const onGestureCancel = (e: ReactPointerEvent<HTMLElement>) => gesture.current()?.end("pointercancel", e);
  /* S7：主选中组的键盘路径（与 WidgetCard 同款守卫：输入控件/修饰键/编辑铬件
     忽略——焦点在工具栏/弹层上时按键不得作用到画布层，判定见 edit-chrome.ts）。
     moveSelectedBy/removeSelectionAnimated 本就覆盖混装集合（I4），这里只是
     把「组当主单元」时的触发入口补上。 */
  useEffect(() => {
    if (!editMode || !primarySelected) return;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const typing =
        target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);
      if (typing || e.ctrlKey || e.altKey || e.metaKey) return;
      if (isEditChromeTarget(target) || isWidgetControlTarget(target)) return;
      // 方向键位移表走 widget-store 的模块级常量（Q-25，见该常量注释）。
      const delta = ARROW_DELTA[e.key];
      if (delta) {
        e.preventDefault();
        if (e.shiftKey) {
          // 第十一轮审查 Q-26：组此前**只有移动、没有键盘缩放**，而 WidgetCard
          // 有 `Shift+方向键 → resizeSelectedBy`。组明明有 8 向缩放手柄，键盘
          // 用户却完全触不到（aria-label 自述也只提了「方向键移动」）。此处补齐
          // 与卡片侧对等的缩放能力，约束与指针缩放同款（吸附网格 + GROUP_MIN_SIZE）。
          const st0 = useWidgetStore.getState();
          const g0 = st0.groups.find((x) => x.id === group.id);
          if (g0) {
            st0.updateGroup(group.id, {
              w: Math.max(GROUP_MIN_SIZE.w, snapToGrid(g0.w + delta[0])),
              h: Math.max(GROUP_MIN_SIZE.h, snapToGrid(g0.h + delta[1]))
            });
          }
        } else {
          useWidgetStore.getState().moveSelectedBy(delta[0], delta[1]);
        }
      } else if (e.key === "Delete") {
        e.preventDefault();
        useWidgetStore.getState().removeSelectionAnimated();
      } else if (e.key === "F2") {
        e.preventDefault();
        void promptRenameGroup(group.id, tr);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editMode, primarySelected, group.id, tr]);

  /**/
  const tabsRef = useRef<HTMLDivElement>(null);
  const [bloomAnchor, setBloomAnchor] = useState<BloomAnchor | null>(null);
  /* 花瓣开合的计时器卫生 / grace 往返统一走 useHoverIntent：停留 300ms 打开，
     组与花瓣双双离开 200ms 后收回；编辑模式 / 配置弹层 / 拖拽期间不打开。 */
  const bloomIntent = useHoverIntent({
    openAfterMs: BLOOM_HOVER_INTENT_MS,
    graceMs: BLOOM_LEAVE_GRACE_MS,
    canOpen: () =>
      !editMode && !cfgOpen && !memberCfgOpen && members.length >= 2 && !tabDragRef.current && !bloomAnchor,
    onOpen: () => {
      const r = tabsRef.current?.getBoundingClientRect();
      if (r) setBloomAnchor({ left: r.left, top: r.top, width: r.width, bottom: r.bottom });
    },
    onClose: () => setBloomAnchor(null)
  });
  const disarmBloom = () => {
    bloomIntent.cancel();
    setBloomAnchor(null);
  };
  const armOpen = () => {
    bloomIntent.cancelClose();
    bloomIntent.armOpen();
  };
  const armClose = () => {
    if (editMode) {
      bloomIntent.cancel();
      setBloomAnchor(null);
      return;
    }
    bloomIntent.cancelOpen();
    bloomIntent.armClose();
  };
  const keepOpen = () => bloomIntent.cancelClose();

  /* 标签重排 FLIP：顺序变化（成员增删 / 拖拽提交）时，先记各标签旧位置、DOM 更新后把位差写成起始 transform 再过渡回 0——
     重排是滑动让位而非瞬跳（与浏览器标签条同一手势语言）。 */
  const prevTabLefts = useRef<Map<string, number> | null>(null);
  /* 拖拽提交那一跳由 flipReorder 承载（First=幽灵跟手位）：跳过本 effect 一轮，
     避免两套 FLIP 同帧互写同一批内联 transform。 */
  const suppressTabFlipRef = useRef(false);
  const tabOrderKey = orderedIds.join("\n");
  /* R7：改名改变标签宽度——FLIP 基线与溢出渐隐都不能只看顺序：改名后宽度
     引起的位移若不进基线，下次增删成员时 FLIP 会按改名前的旧坐标起步
     （先跳回旧位再滑回）；溢出渐隐同样要在宽度变化时重算。
     S6：键取**计算后的显示名**（memberName）而非原始 label——自动名也会变
     （同类型兄弟增删让「时钟 ↔ 时钟2」翻转、宽度变化），原始 label 键盖不住。 */
  const tabNamesKey = useMemo(
    () => members.map((m) => memberName(m)).join("\n"),
    /* 第十一轮审查 Q-28：此前这句在**渲染期无条件执行**——memberName →
       widgetDisplayName → widgetAutoName 内部对 `nameInstances` 做一次线性扫描
       计数，于是 M 个成员 × N 个实例 = O(M·N)，且结果喂给下面两个
       useLayoutEffect 的依赖数组，在拖拽对齐的逐帧路径上叠加。
       依赖取全部真实输入：成员列表与顺序、显示名依赖的实例集合、组内同类型
       签名（自动序号由它决定，见上方 sameTypeSig）、语言。 */
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 窄依赖已显式列全真实输入（成员/顺序、显示名依赖的实例集合、同类型签名、语言）；memberName 是本文件内每次渲染重建的闭包，若列入依赖会让 memo 永失效，等于回到修复前的逐帧重算。
    [members, nameInstances, sameTypeIds, tr]
  );
  useLayoutEffect(() => {
    const strip = tabsRef.current;
    if (!strip) return;
    const tabs = Array.from(strip.querySelectorAll<HTMLElement>(".widget-group-tab"));
    const next = new Map<string, number>();
    for (const t of tabs) next.set(t.dataset.tabId ?? "", t.offsetLeft);
    const prev = prevTabLefts.current;
    prevTabLefts.current = next;
    if (suppressTabFlipRef.current) {
      suppressTabFlipRef.current = false;
      return;
    }
    if (!prev || prefersReducedMotion()) return;
    const durMs = animDurations().fxFastMs;
    for (const t of tabs) {
      const id = t.dataset.tabId ?? "";
      const before = prev.get(id);
      const after = next.get(id);
      if (before === undefined || after === undefined || before === after) continue;
      t.style.transition = "none";
      t.style.transform = `translateX(${before - after}px)`;
      void t.offsetWidth;
      t.style.transition = `transform ${durMs}ms var(--ease-fx, ease)`;
      t.style.transform = "";
      window.setTimeout(() => {
        t.style.transition = "";
      }, durMs + 60);
    }
    // 依赖序列串而非数组引用：拖拽提交/成员增删/改名宽度变化才换键，
    // 引用无关的重渲不重播。
  }, [tabOrderKey, tabNamesKey]);

  /* I7 标签条溢出提示：成员多到溢出时左右缘渐隐（滚动条本就隐藏，垂直滚轮
     又不滚横向容器——花瓣可直达，但条内滚动本身需要可发现性）。 */
  const [tabScroll, setTabScroll] = useState({ left: false, right: false });
  const syncTabScroll = useCallback(() => {
    const el = tabsRef.current;
    if (!el) return;
    const left = el.scrollLeft > 1;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setTabScroll((p) => (p.left === left && p.right === right ? p : { left, right }));
  }, []);
  useLayoutEffect(() => {
    syncTabScroll();
  }, [syncTabScroll, tabOrderKey, tabNamesKey]);

  /* ---- 标签拖拽（灵动岛 F-3 范式）：条内 = 重排（幽灵芯片跟手 + 源标签压暗
          占位 + 其余标签 reorderShifts 实时让位 + 插入竖条），移出标签条 =
          摘出/转投（让位收拢、幽灵半透明），拖回条内切回重排。 ---- */
  const tabDragRef = useRef<TabDragSession | null>(null);
  /* 松手吞点击（C2 条带口径）：布尔标记 + 新手势复位（见 strip-reorder）。 */
  const swallowTabClick = useRef(createStripClickSwallow());
  /* R6：竖滚轮接横滚（标签条 overflow-x 的滚动条隐藏、垂直滚轮默认不滚横向
     容器——成员多时除花瓣外没有滚动路径；灵动岛 DockTiles 同款手势）。
     React 的 onWheel 是 passive 监听、preventDefault 无效，挂原生非 passive。
     拖拽会话期间冻结：起拖时的矩形快照不随 scrollLeft 补偿，滚了会让插入
     竖条与让位位移和实际矩形错位（DockTiles P3 同口径）。 */
  useEffect(() => {
    const el = tabsRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (tabDragRef.current) return;
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX) || el.scrollWidth <= el.clientWidth) return;
      e.preventDefault();
      e.stopPropagation();
      el.scrollLeft += e.deltaY;
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);
  /** 拖拽会话的命令式残留统一清点：其余标签的内联 transform/transition。 */
  const clearTabDragInline = useCallback(() => {
    const strip = tabsRef.current;
    if (!strip) return;
    for (const el of strip.querySelectorAll<HTMLElement>(".widget-group-tab")) {
      el.style.transform = "";
      el.style.transition = "";
    }
  }, []);
  /** I3 标签拖拽 Esc 取消：与整组/卡片拖拽同一键盘语义——不提交重排/摘出，
      会话原位终止（此前只有系统手势 pointercancel 一条取消路径）。 */
  const onTabEscKey = useCallback(
    (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      const s = tabDragRef.current;
      if (!s) return;
      e.stopPropagation();
      e.preventDefault();
      tabDragRef.current = null;
      window.removeEventListener("keydown", onTabEscKey, true);
      try {
        s.tabEl.releasePointerCapture(s.pointerId);
      } catch {
        // pointerup 已隐式释放：忽略。
      }
      if (s.moved) clearTabDragInline();
      s.ghost?.remove();
      s.ghost = null;
      setTabDrag(null);
      // 随后的合成 click 不切标签（同 endTabDrag 的压制）。
      if (s.moved) swallowTabClick.current.mark();
    },
    [clearTabDragInline]
  );
  useEffect(
    () => () => {
      tabDragRef.current?.ghost?.remove();
      tabDragRef.current = null;
      window.removeEventListener("keydown", onTabEscKey, true);
    },
    [onTabEscKey]
  );
  /** 其余标签按让位规则平移（每帧重写，值相同也无妨——FLIP 兜底定时器可能在
      会话中清掉内联 transform，幂等跳过会让让位预览缺失，同 DockTiles P2）。
      C2：让位几何来自条带会话（布局单位）。 */
  const applyTabShifts = (session: StripSession) => {
    const strip = tabsRef.current;
    if (!strip) return;
    const tabs = Array.from(strip.querySelectorAll<HTMLElement>(".widget-group-tab"));
    const shifts = session.shifts();
    for (let j = 0; j < tabs.length; j++) {
      if (j === session.state.from) continue;
      const v = shifts.get(j) ?? 0;
      tabs[j].style.transform = v ? `translate3d(${v}px, 0, 0)` : "";
    }
  };
  /** 越过阈值起拖：冻结标签矩形、挂幽灵芯片与让位过渡、写初始拖拽态。 */
  const beginTabDrag = (s: TabDragSession, x: number, y: number): boolean => {
    const strip = tabsRef.current;
    const wrap = strip?.parentElement;
    if (!strip || !wrap || s.ids.length < 2) return false;
    const tabs = Array.from(strip.querySelectorAll<HTMLElement>(".widget-group-tab"));
    const from = tabs.indexOf(s.tabEl);
    if (from < 0) return false;
    /* 冻结快照（C2）：视觉矩形 + 包裹层原点（条带滚动折算）+ 步长折布局单位。 */
    const snapshot = measureStrip({ elements: tabs, from, container: strip, origin: wrap, fallbackGap: 2 });
    if (!snapshot) return false;
    /* 离散态变化：让位 + 源标签压暗/幽灵半透明 + 插入竖条（React 态只按槽位变化写）。 */
    const paint = (state: StripState) => {
      const sess = s.session;
      if (!sess) return;
      applyTabShifts(sess);
      setTabDrag({ id: s.memberId, mode: state.outside ? "extract" : "reorder", barX: sess.barX() });
    };
    s.session = createStripSession({
      snapshot,
      /* 跟手零点 = pointerdown 位置（幽灵与本体落位同口径）。 */
      start: { x: s.startX, y: s.startY },
      /* 拖出条带 = 摘出：±6px 纵向容差（手腕轻微上下抖动不把重排误判成摘出）。 */
      outside: (pointer) => {
        const r = tabsRef.current?.getBoundingClientRect();
        if (!r) return true;
        return pointer.x < r.left || pointer.x > r.right || pointer.y < r.top - 6 || pointer.y > r.bottom + 6;
      },
      onChange: paint
    });
    s.lastX = x;
    s.lastY = y;
    /* 幽灵芯片：源标签克隆，起于源位、按指针位移跟手（body 直挂不被条的
       overflow 裁切；data-interactive 让穿透采集上报矩形，非编辑模式拖动
       期间窗口保持可交互——同 dock-drag-ghost）。 */
    const ghost = document.createElement("div");
    ghost.className = "group-tab-ghost is-dragging";
    /* W2：读屏会话期静音（克隆文本是纯视觉跟手件，DockTiles 幽灵同款）——
       插入竖条/图标/把手都有 aria-hidden，唯独幽灵漏了。 */
    ghost.setAttribute("aria-hidden", "true");
    ghost.setAttribute("data-interactive", "");
    const sr = s.tabEl.getBoundingClientRect();
    const zoom = snapshot.zoom;
    ghost.style.left = `${sr.left / zoom}px`;
    ghost.style.top = `${sr.top / zoom}px`;
    ghost.innerHTML = s.tabEl.innerHTML;
    document.body.appendChild(ghost);
    s.ghost = ghost;
    /* 其余标签挂让位过渡（会话内有效，收尾 clearTabDragInline 统一清）。 */
    applyStripTransitions(tabs, s.session, s.tabEl);
    /* 初始拖动态同步写一次（源压暗 + 竖条在原槽位），离散变化再由 onMove 补。 */
    setTabDrag({ id: s.memberId, mode: "reorder", barX: s.session.barX() });
    return true;
  };
  const updateTabDrag = (s: TabDragSession, x: number, y: number) => {
    const session = s.session;
    if (!session) return;
    s.lastX = x;
    s.lastY = y;
    if (s.ghost) {
      const follow = stripFollowOffset(session, { x, y });
      s.ghost.style.transform = `translate3d(${follow.dx}px, ${follow.dy}px, 0)`;
    }
    /* 会话负责槽位判定 / 让位 / 插入竖条（onChange）；幽灵拟移除态跟着离散变化走。 */
    if (session.move({ x, y })) s.ghost?.classList.toggle("is-removing", session.state.outside);
  };
  /** S8：中键摘出成员——走 removeGroupMember 的反馈路径（「已移出编组」/
   *  「已解散编组」toast + 撤销回组），落位在组右侧偏移一格（中键没有拖拽
   *  落点语义；updateWidget 内部吸附网格并夹回视口）。 */
  const middleExtract = (memberId: string) => {
    const st = useWidgetStore.getState();
    const g = st.groups.find((x) => x.id === group.id);
    const inst = st.instances.find((i) => i.id === memberId);
    if (!g || !g.memberIds.includes(memberId) || !inst) return;
    st.removeGroupMember(group.id, memberId);
    st.updateWidget(memberId, { x: g.x + g.w + GRID, y: g.y });
    st.bringToFront(memberId);
    markPulse([memberId]);
  };
  const onTabDown = (m: { id: string; type: string }, e: ReactPointerEvent<HTMLButtonElement>) => {
    /* S8：中键 = 摘出该成员（浏览器标签中键习惯；应用内通知列表/dock 中键
       同款先例）。preventDefault 顺带压掉 Windows 中键自动滚动光标。 */
    if (e.button === 1) {
      e.preventDefault();
      e.stopPropagation();
      middleExtract(m.id);
      return;
    }
    if (e.button !== 0) return;
    // 标签按下不再当整组拖拽把手：编辑模式下移动整组走标签条空白区。
    e.stopPropagation();
    disarmBloom();
    /* 上一次会话遗留的吞点击标记随新手势复位（click 只在 pointerdown 之后到达）。 */
    swallowTabClick.current.reset();
    tabDragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      moved: false,
      memberId: m.id,
      memberName: memberName(m),
      ids: group.memberIds,
      tabEl: e.currentTarget,
      ghost: null,
      session: null,
      lastX: e.clientX,
      lastY: e.clientY
    };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
      // I3：会话期挂 Esc 取消（capture）——pointer capture 下键盘是唯一取消路径。
      window.addEventListener("keydown", onTabEscKey, true);
    } catch {
      // 极少数环境不支持捕获：放弃拖拽，点击切签不受影响。
      tabDragRef.current = null;
    }
  };
  const onTabMove = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const s = tabDragRef.current;
    if (!s || e.pointerId !== s.pointerId) return;
    if (!s.moved) {
      if (Math.hypot(e.clientX - s.startX, e.clientY - s.startY) < TAB_DRAG_THRESHOLD) return;
      s.moved = true;
      if (!beginTabDrag(s, e.clientX, e.clientY)) {
        tabDragRef.current = null;
        window.removeEventListener("keydown", onTabEscKey, true);
      }
      return;
    }
    updateTabDrag(s, e.clientX, e.clientY);
  };
  /** 摘出成员到落点（常规路径：摘出 + 中心对齐指针 + 落位脉冲）。 */
  const extractMember = (memberId: string, clientX: number, clientY: number) => {
    const st = useWidgetStore.getState();
    const g = st.groups.find((x) => x.id === group.id);
    const inst = st.instances.find((i) => i.id === memberId);
    if (!g || !g.memberIds.includes(memberId) || !inst) return;
    /* P2：摘出会令组解散（2 人组）时走反馈路径——「已解散编组」toast + 撤销
       （restoreGroup 重建，摘出者是自由身可被回收）。此前恒静默：整组消失
       零反馈零撤销，而同一结果从右键菜单走却有完整反馈（U3 批的不对称）。
       ≥3 人组维持静默 + 落位脉冲（I5 既有设计：拖出所见即所得）。 */
    const willDisband = willDisbandAfterExtract(g.memberIds.length);
    st.removeGroupMember(g.id, memberId, { feedback: willDisband });
    // 落点即新位：组件中心对齐指针（updateWidget 内部吸附网格并夹回视口）。
    const point = toLayout({ x: clientX, y: clientY });
    st.updateWidget(memberId, { x: point.x - inst.w / 2, y: point.y - inst.h / 2 });
    st.bringToFront(memberId);
    if (st.editMode) st.selectWidget(memberId);
    /* 摘出落位脉冲：幽灵瞬消后新卡以 accent 描边脉冲确认落点（与拖拽落位/
       图库新增同一语言，此前是原地瞬现无任何反馈）。解散路径不再叠脉冲——
       反馈分支已给全组成员 markEntering（fly-in 回场），两个动画类同帧会
       互抢 animation 属性（addWidget 的「先入场再脉冲」时序同理）。 */
    if (!willDisband) markPulse([memberId]);
  };
  const endTabDrag = (e: ReactPointerEvent<HTMLButtonElement>, cancelled: boolean) => {
    const s = tabDragRef.current;
    if (!s || e.pointerId !== s.pointerId) return;
    tabDragRef.current = null;
    window.removeEventListener("keydown", onTabEscKey, true);
    try {
      s.tabEl.releasePointerCapture(e.pointerId);
    } catch {
      // pointerup 已隐式释放：忽略。
    }
    const finishCommon = () => {
      clearTabDragInline();
      s.ghost?.remove();
      s.ghost = null;
      setTabDrag(null);
    };
    if (cancelled || !s.moved || !s.session) {
      finishCommon();
      return;
    }
    // 松手后紧随的合成 click 会切换标签：压住（同 DockTiles 吞 click）。
    swallowTabClick.current.mark();
    const session = s.session;
    const { from, to, outside } = session.state;
    if (!outside) {
      /* 条内松手 = 重排落位（灵动岛同款）：源标签先跳到幽灵跟手位（视觉
         连续），FLIP 以此为 First、以提交后的新槽位为 Last 回弹。
         组员快照过期（其它窗口改过成员）或位置未变则安静收场。 */
      const current = useWidgetStore.getState().groups.find((g) => g.id === group.id)?.memberIds;
      const stale = !current || current.length !== s.ids.length || current.some((v, i) => v !== s.ids[i]);
      if (!stale && to !== from) {
        pinStripSource(s.tabEl, session, { x: s.lastX, y: s.lastY });
        s.ghost?.remove();
        s.ghost = null;
        setTabDrag(null);
        const rest = s.ids.filter((v) => v !== s.memberId);
        rest.splice(to, 0, s.memberId);
        /* 提交那一跳由这次 FLIP 承载：跳过顺序 effect 的下一轮，避免两套 FLIP
           同帧互写同一批内联 transform。 */
        suppressTabFlipRef.current = true;
        endStripSession({
          commit: true,
          container: tabsRef.current,
          selector: ".widget-group-tab",
          cleanup: clearTabDragInline,
          apply: () => useWidgetStore.getState().reorderGroupMembers(group.id, rest)
        });
        return;
      }
      finishCommon();
      return;
    }
    /* 条外松手 = 摘出（I5 口径）：先收命令式残留再走转投/常规摘出。 */
    finishCommon();
    const st = useWidgetStore.getState();
    const point = toLayout({ x: e.clientX, y: e.clientY });
    const target = findMergeTargetAt(
      st.instances,
      st.groups.filter((g) => g.id !== group.id),
      point,
      [s.memberId]
    );
    if (target) {
      /* P2：转投若令源组解散（2 人组），补「已解散编组」反馈——但撤销不能
         用 removeGroupMember 内置的 restoreGroup（成员转投后已非自由身，
         restoreGroup 的 ≥2 自由成员守卫会静默 no-op），须先从目标组摘回再
         重建源组（与 mergeGroups 的撤销同构）。非解散转投维持静默（并入
         反馈由 mergeIntoGroup 的目标组脉冲承担）。
         W4：反馈在 willDisband 判定处统一给——竞态失败回退路径（目标恰好
         消失）同样解散了源组，此前只有 merged 成功分支有 toast。 */
      const src = st.groups.find((x) => x.id === group.id);
      const willDisband = !!src && willDisbandAfterExtract(src.memberIds.length);
      st.removeGroupMember(group.id, s.memberId, { feedback: false });
      const merged = st.mergeIntoGroup([s.memberId], target);
      if (merged) {
        /* 并入=目标组脉冲 / 建组=新组入场（mergeIntoGroup 内已带反馈）。
           FC-02：这里必须用**组级**置顶——merged.groupId 是组 id，走实例级
           bringToFront 在 instances 里找不到目标（空写一次整表 instances、
           落盘 + 80ms 整包广播），组 z 却没抬：被高 z 卡片压住时「拖进去看不
           见」。bringGroupToFront 自带「已是顶层即 no-op」守卫。 */
        st.bringGroupToFront(merged.groupId);
      }
      if (willDisband && src) {
        if (src.activeId === s.memberId) {
          /* 摘走的是显示中的标签：源组随之消失，留下的成员原位回场。 */
          const stay = src.memberIds.find((id) => id !== s.memberId);
          if (stay) markEntering([stay]);
        }
        /* 撤销：先把成员从（若成功的）目标组摘回，再重建源组；竞态失败
           回退时成员已是自由身，直接重建。 */
        const undoFrom = merged ? merged.groupId : null;
        pushAppToast(tr("已解散编组"), "", "info", {
          action: {
            label: tr("撤销"),
            run: () => {
              const s2 = useWidgetStore.getState();
              if (undoFrom) s2.removeGroupMember(undoFrom, s.memberId, { feedback: false });
              s2.restoreGroup(src);
            }
          }
        });
      }
      if (merged) return;
      /* 合并失败（竞态：目标此刻已消失）→ 回退为常规摘出：成员已静默离组，
         直接按落点定位（extractMember 的守卫会因已离组而 no-op，不能复用）。 */
      const inst = st.instances.find((i) => i.id === s.memberId);
      if (inst) {
        st.updateWidget(s.memberId, { x: point.x - inst.w / 2, y: point.y - inst.h / 2 });
        st.bringToFront(s.memberId);
      }
      markPulse([s.memberId]);
      return;
    }
    extractMember(s.memberId, e.clientX, e.clientY);
  };
  const onTabUp = (e: ReactPointerEvent<HTMLButtonElement>) => endTabDrag(e, false);
  const onTabCancel = (e: ReactPointerEvent<HTMLButtonElement>) => endTabDrag(e, true);
  /** 解散编组（桌面侧）：两步确认 + 撤销 toast（设置页同款确认文案；快照经
   *  restoreGroup 原样重建，几何/层级/激活标签都不丢）。 */
  const requestDisband = useCallback(async () => {
    const ok = await confirmDialog({
      title: tr("解散编组"),
      message: tr("解散后成员回到编组前的原位（不删除小组件）。确定继续？"),
      confirmLabel: tr("解散编组"),
      danger: true
    });
    if (!ok) return;
    const snap = useWidgetStore.getState().disbandGroup(group.id);
    if (!snap) return;
    pushAppToast(tr("已解散编组"), "", "info", {
      action: {
        label: tr("撤销"),
        run: () => useWidgetStore.getState().restoreGroup(snap)
      }
    });
  }, [group.id, tr]);
  /** 删除整组（U2 摩擦对齐）：解散（不删组件）有两步确认，删除整组（N 个
   *  组件全进回收站）此前反而零确认——危险度更高的动作不该更轻易。确认后
   *  走 removeGroup（组壳退场 + 成员进回收站 + 统一撤销 toast）。 */
  const requestRemoveGroup = useCallback(async () => {
    const ok = await confirmDialog({
      title: tr("删除整组"),
      message: tr("将删除组内全部小组件并移入回收站（可撤销）。确定继续？"),
      confirmLabel: tr("删除整组"),
      danger: true
    });
    if (!ok) return;
    useWidgetStore.getState().removeGroup(group.id);
  }, [group.id, tr]);
  /** 重命名标签（双击标签 / 右键菜单 / 配置面板与设置页共用）：R3 收口到
   *  共享 promptRenameInstance——写 instance.label、toast 带撤销、超长按
   *  码点截断；widgetDisplayName 全局优先读取（标签 / 花瓣 / 卡片标题 /
   *  配置面板 / 设置页即刻同步），留空恢复默认名。预填自定义名原值 +
   *  placeholder 示默认名（预填自动名会让原样提交把自动名固化成 label）。 */
  const renameMember = useCallback(
    async (memberId: string) => {
      await promptRenameInstance(memberId, tr);
    },
    [tr]
  );
  const onTabMenu = (m: { id: string; type: string }, e: React.MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    e.stopPropagation();
    disarmBloom();
    openContextMenu(e, [
      // 标签条是组的固定右键入口（组体已经被成员内容独占，右键先落到成员
      // 内容/组根菜单上）：配置/编辑在此总是可达。
      ...(editMode ? [] : [{ label: tr("编辑布局"), icon: <Pencil size={15} />, onSelect: () => setEditMode(true) }]),
      { label: tr("配置"), icon: <Settings size={15} />, onSelect: () => setCfgOpen(true) },
      { label: tr("重命名标签"), icon: <Pencil size={15} />, onSelect: () => void renameMember(m.id) },
      {
        /* U-8：整句模板 + {name} 占位符（英文按语序重排），不再拼接翻译段。 */
        label: tr("移除成员：{name}", { name: memberName(m) }),
        icon: <X size={15} />,
        onSelect: () => removeMember(group.id, m.id)
      },
      {
        label: tr("解散编组"),
        icon: <Layers size={15} />,
        onSelect: () => void requestDisband()
      }
    ]);
  };

  const onMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    openContextMenu(e, [
      ...(editMode ? [] : [{ label: tr("编辑布局"), icon: <Pencil size={15} />, onSelect: () => setEditMode(true) }]),
      { label: tr("配置"), icon: <Settings size={15} />, onSelect: () => setCfgOpen(true) },
      /* R9：组名入口（侧栏/设置页/无障碍标签显示用；留空回落「编组」）。 */
      { label: tr("重命名编组"), icon: <Pencil size={15} />, onSelect: () => void promptRenameGroup(group.id, tr) },
      /* V5：整组复制（对齐卡片的「复制小组件」）——组壳/成员同偏移、数据深
         拷贝、组名与自定义名按 R11 副本哲学回落默认。
         ZW-8：store 侧对 <2 存活成员 no-op（解散中间态可产出单员组），菜单
         项按存活数条件渲染——点了没反馈与项目交互纪律不符。 */
      ...(members.length >= 2
        ? [
            {
              label: tr("复制编组"),
              icon: <Copy size={15} />,
              onSelect: () => useWidgetStore.getState().duplicateGroup(group.id)
            }
          ]
        : []),
      { type: "separator" as const },
      /* 层级操作（与卡片右键同款两条）：组此前只有双击标签条一条隐藏置顶路径，
         「移到底层」则完全不存在（sendGroupToBack 本批补齐）。 */
      { label: tr("置顶显示"), icon: <ArrowUpToLine size={15} />, onSelect: () => bringToFront(group.id) },
      { label: tr("移到底层"), icon: <ArrowDownToLine size={15} />, onSelect: () => sendToBack(group.id) },
      { type: "separator" as const },
      { label: tr("解散编组"), icon: <Layers size={15} />, onSelect: () => void requestDisband() },
      ...(active
        ? [
            {
              /* U-8：同上，整句模板 + {name} 占位符。 */
              label: tr("移除成员：{name}", { name: memberName(active) }),
              icon: <X size={15} />,
              onSelect: () => removeMember(group.id, active.id)
            }
          ]
        : []),
      { type: "separator" as const },
      { label: tr("删除整组"), icon: <Trash2 size={15} />, danger: true, onSelect: () => void requestRemoveGroup() }
    ]);
  };

  if (!active || !Content) return null;

  return (
    <div
      ref={rootRef}
      data-group-id={group.id}
      /* W3：组根 aria-label 对齐卡片——选中态播报可用快捷键（S7 批补的
         键盘路径此前无自述；组无缩放，清单比卡片少一项）。 */
      aria-label={`${group.name?.trim() || tr("编组")} · ${members.length}${
        editMode && selected ? `（${tr("已选中，方向键移动，Shift+方向键缩放，Delete 删除，F2 重命名")}）` : ""
      }`}
      className={`widget-group${editMode ? " editing" : ""}${dragging ? " dragging" : ""}${isMergeTarget ? " merge-target" : ""}${selected ? " selected" : ""}${exiting ? " is-exiting" : ""}${entering ? " fly-in" : ""}${pulsing ? " pulse-in" : ""}${posAnim ? " pos-anim" : ""}`}
      style={
        {
          left: resizeRect?.x ?? group.x,
          top: resizeRect?.y ?? group.y,
          width: resizeRect?.w ?? group.w,
          height: resizeRect?.h ?? group.h,
          // 拖拽中压在全部卡片/组之上（对齐 WidgetCard 的 MAX_Z+1 抬升）。
          zIndex: dragging ? MAX_Z + 1 : group.z,
          "--widget-bg-alpha": (globalOpacity / 100) * groupAlpha
        } as React.CSSProperties
      }
      onContextMenu={onMenu}
      /* FC-07：组的键盘入口。此前组根节点既无 tabIndex 也无 onFocus——组的
         主选中单元（selectedId=组 id）只能由指针路径写入，纯键盘用户永远摸不到
         方向的键盘路径（方向键 / Shift+方向键 / Delete / F2）。对齐 WidgetCard：
         编辑模式才进 Tab 序（非编辑模式组不该占一个停靠点），聚焦壳层即选中组。
         内部标签按钮获得焦点时 e.target !== currentTarget，不抢选中。 */
      tabIndex={editMode ? 0 : undefined}
      role={editMode ? "group" : undefined}
      /* V8 焦点踪迹：React 合成 focus/blur 会冒泡（focusin/focusout），
         焦点在卡内标签按钮间移动时 relatedTarget 仍在卡内，不清迹。 */
      onFocus={(e) => {
        focusWithinRef.current = true;
        if (!editMode || e.target !== e.currentTarget) return;
        const st = useWidgetStore.getState();
        if (st.selectedId !== group.id || !st.selectedIds.includes(group.id)) st.selectWidget(group.id);
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) focusWithinRef.current = false;
      }}
      /* V9：悬停 140ms dwell 自动置顶（对齐 WidgetCard 的卡片行为）。 */
      onMouseEnter={() => {
        if (!editMode) {
          cancelRaise();
          raiseTimerRef.current = window.setTimeout(() => bringToFront(group.id), 140);
        }
      }}
      onMouseLeave={cancelRaise}
      /* 整组拖拽的跟手/收尾挂根：捕获打在按下最深元素上（body 也能起拖），
         位移事件经冒泡回到这里，标签条/组体/把手三类起点共用同一会话。 */
      onPointerMove={onGestureMove}
      onPointerUp={onGestureUp}
      onPointerCancel={onGestureCancel}
    >
      {/* I7：外层只承载溢出渐隐指示（伪元素覆盖层），滚动/命中/花锚点都仍在
          内层标签条上。 */}
      <div
        className={`widget-group-tabs-wrap${tabScroll.left ? " can-left" : ""}${tabScroll.right ? " can-right" : ""}`}
      >
        <div
          ref={tabsRef}
          className="widget-group-tabs"
          style={{ height: TAB_H }}
          role="tablist"
          aria-label={tr("编组成员")}
          onPointerDown={onHeadDown}
          onDoubleClick={() => bringToFront(group.id)}
          onPointerEnter={armOpen}
          onPointerLeave={armClose}
          onScroll={syncTabScroll}
          data-interactive
        >
          {/* 编辑模式可见的整组拖动把手：标签铺满标签条时（无空白区）仍可抓握
              移动整组；pointerdown 冒泡给标签条的 onHeadDown，无需独立会话。 */}
          {editMode && (
            <span className="widget-group-grip" aria-hidden="true">
              <GripVertical size={12} />
            </span>
          )}
          {members.map((m) => {
            const Icon = getWidgetMeta(m.type)?.icon;
            return (
              <button
                key={m.id}
                type="button"
                role="tab"
                aria-selected={m.id === active.id}
                /* V7：APG tabs 的 roving tabindex——仅激活标签可 Tab 聚焦，
                   其余 -1（方向键巡览已带焦点随行）。此前所有标签都占一个
                   Tab 停靠点，键盘用户要逐个穿过整个标签条。 */
                tabIndex={m.id === active.id ? 0 : -1}
                /* P3：WAI-ARIA tabs 模式的成对关联——tab ↔ tabpanel 互相引用，
                   屏幕阅读器才能把切换的内容区与标签对上（id 派生自组/成员 id，
                   全局唯一）。 */
                id={`group-${group.id}-tab-${m.id}`}
                aria-controls={`group-${group.id}-panel`}
                className={`widget-group-tab${m.id === active.id ? " active" : ""}${
                  tabDrag?.id === m.id ? " extracting" : ""
                }`}
                onDoubleClick={(e) => {
                  /* R13：双击改名不冒泡到标签条的 onDoubleClick（bringToFront）——
                     每次改名不该顺带一次 z 序写入。 */
                  e.stopPropagation();
                  void renameMember(m.id);
                }}
                onClick={() => {
                  if (swallowTabClick.current.consume()) return;
                  switchTab(group.id, m.id);
                  bringToFront(group.id);
                }}
                onKeyDown={(e) => {
                  /* I8 方向键切签：tablist 的键盘巡览（Home/End 同束），焦点
                     随激活标签走。 */
                  const ids = orderedIds;
                  const cur = ids.indexOf(m.id);
                  let next = -1;
                  if (e.key === "ArrowLeft") next = Math.max(0, cur - 1);
                  else if (e.key === "ArrowRight") next = Math.min(ids.length - 1, cur + 1);
                  else if (e.key === "Home") next = 0;
                  else if (e.key === "End") next = ids.length - 1;
                  else return;
                  e.preventDefault();
                  if (next === cur || next < 0) return;
                  const nid = ids[next];
                  switchTab(group.id, nid);
                  bringToFront(group.id);
                  tabsRef.current?.querySelector<HTMLButtonElement>(`[data-tab-id="${nid}"]`)?.focus();
                }}
                onPointerDown={(e) => onTabDown(m, e)}
                onPointerMove={onTabMove}
                onPointerUp={onTabUp}
                onPointerCancel={onTabCancel}
                onContextMenu={(e) => onTabMenu(m, e)}
                /* R12：tooltip 顺带告知双击手势（右键菜单藏一层，双击零成本）。 */
                title={`${memberName(m)}（${tr("双击重命名")}）`}
                data-tab-id={m.id}
                data-interactive
              >
                {/* A4：类型图标 + 名称（浏览器标签 favicon 语言；摘出幽灵克隆
                    本节点内容，图标随行）。 */}
                <span className="widget-group-tab-ico" aria-hidden="true">
                  {Icon ? <Icon size={12} /> : null}
                </span>
                <span className="widget-group-tab-name">{memberName(m)}</span>
              </button>
            );
          })}
        </div>
        {/* 灵动岛同款插入竖条：条内拖动时预告落位空槽（barX = 包裹层内布局
            坐标，竖条中心；离散跨槽才更新，不逐帧过 React）。 */}
        {tabDrag?.barX != null && (
          <span
            className="widget-group-insert-bar"
            style={{ transform: `translate3d(${tabDrag.barX - 1}px, 0, 0)` }}
            aria-hidden="true"
          />
        )}
      </div>
      {/* 组体在编辑模式下同卡片一样整体可拖（对齐 WidgetCard：pointerdown 起
          会话、不移动则点击语义原样透传给成员内容）。P3：role=tabpanel 与
          标签成对（aria-labelledby 指向激活标签的 id，随切签更新）。 */}
      <div
        className="widget-group-body"
        role="tabpanel"
        id={`group-${group.id}-panel`}
        aria-labelledby={`group-${group.id}-tab-${active.id}`}
        ref={bodyRef}
        /* 成员「鼠标穿透」开关（设置页/编组配置同源）：卡片靠根节点的
           data-click-through 生效，组内成员没有卡片根，必须把同一契约挂到
           组体上——collect() 的 closest 会连同内部控件一起跳过上报。 */
        data-click-through={active.clickThrough === true ? "true" : undefined}
        /* 尺寸档换宿主：CSS 侧统一写成 :is(.widget-card, .widget-group-body)[data-…]。 */
        {...contentHostSizeAttrs(bodySize)}
        onScroll={syncBodyOverflow}
        onPointerDown={onHeadDown}
      >
        {/* U-4：重试先弃缓存的 rejected import（成员内容经 registry 工厂
            懒加载，resetWidgetLazy 一并覆盖沉浸 / 迷你形态）。 */}
        {/* P3-26：错误边界必须随激活成员重挂（key=active.id）——boundary 的
            错误状态是组件本地 state，切 tab 后仍停留在「上一成员崩了」的界面上，
            直到整组卸载。 */}
        <WidgetErrorBoundary
          key={active.id}
          instanceId={active.id}
          type={active.type}
          onRetry={() => resetWidgetLazy(active.type)}
        >
          {/* key=激活成员：切 tab 重挂播纯 opacity 淡入（桌面透明画布禁 transform，
              G-4 纪律），成员内容不再硬切。组壳是组级 alpha，成员内容子树再乘
              成员自身 opacity（下一级；面板滑条经 opacityPreview 即时预览）。 */}
          <div
            className="widget-group-body-swap"
            key={active.id}
            style={{ "--widget-bg-alpha": activeMemberAlpha } as React.CSSProperties}
          >
            <Suspense fallback={<div className="widget-skeleton" aria-busy="true" />}>
              <Content instanceId={active.id} />
            </Suspense>
          </div>
        </WidgetErrorBoundary>
      </div>
      {bloomAnchor && (
        <GroupBloom
          members={members.map((m) => ({ id: m.id, type: m.type, name: memberName(m) }))}
          activeId={active.id}
          anchor={bloomAnchor}
          onSelect={(id) => {
            switchTab(group.id, id);
            bringToFront(group.id);
          }}
          onClose={() => setBloomAnchor(null)}
          onHoverEnter={keepOpen}
          onHoverLeave={armClose}
        />
      )}
      {/* 编辑模式 8 向缩放手柄（与卡片共用 ResizeHandles）。 */}
      <ResizeHandles
        active={editMode}
        onArrow={(dw, dh) => {
          const st0 = useWidgetStore.getState();
          const g0 = st0.groups.find((x) => x.id === group.id);
          if (!g0) return;
          st0.updateGroup(group.id, {
            w: Math.max(GROUP_MIN_SIZE.w, snapToGrid(g0.w + dw)),
            h: Math.max(GROUP_MIN_SIZE.h, snapToGrid(g0.h + dh))
          });
        }}
        onResizeStart={onResizeStart}
        onGestureMove={onGestureMove}
        onGestureUp={onGestureUp}
        onGestureCancel={onGestureCancel}
      />
      {/* B1 编组配置弹层：右键「配置」打开，锚定组矩形（懒加载，首次打开才拉 chunk）。
          FC-01：本地错误边界——此前只有 <Suspense>，面板 chunk 拉取失败（更新
          窗口期旧 chunk 404 / 杀软锁文件）会冒泡到 main.tsx 根边界，整屏小组件
          一起消失。现在只牺牲这一个弹层；「重试」先弃缓存（reset）再重挂子树。
          占位经 portal 落 body：面板本体 portal 到 body，边界占位留在组内会被
          组体 overflow 裁掉。 */}
      {cfgArmed && (
        <WidgetErrorBoundary
          instanceId={`${group.id}:cfg`}
          type="group-config-panel"
          onError={() => warnShellError(tr("编组配置面板未能加载，点击重试可恢复"))}
          onRetry={GroupConfigPanel.reset}
          fallback={(retry) =>
            createPortal(
              <ShellErrorRetry
                label={tr("编组配置面板未能加载")}
                onRetry={retry}
                style={{
                  position: "fixed",
                  left: group.x + group.w / 2,
                  top: group.y + TAB_H + 8,
                  transform: "translateX(-50%)"
                }}
              />,
              document.body
            )
          }
        >
          <Suspense fallback={null}>
            <GroupConfigPanel.Component
              groupId={group.id}
              anchor={{
                x: resizeRect?.x ?? group.x,
                y: resizeRect?.y ?? group.y,
                w: resizeRect?.w ?? group.w,
                h: resizeRect?.h ?? group.h
              }}
              open={cfgOpen}
              onClose={() => setCfgOpen(false)}
              onOpenMemberConfig={openMemberConfig}
            />
          </Suspense>
        </WidgetErrorBoundary>
      )}
      {/* 成员下一级「配置此小组件」的就地弹层（互斥事件打开时编组面板自行收起）。 */}
      {memberCfg && (
        <WidgetConfigPopover
          key={memberCfg.id}
          instanceId={memberCfg.id}
          widgetType={memberCfg.type}
          anchor={{ x: group.x, y: group.y, w: group.w, h: group.h }}
          open={memberCfgOpen}
          onClose={() => setMemberCfgOpen(false)}
        />
      )}
    </div>
  );
}

function snap(v: number): number {
  // 统一走 widget-store 的唯一实现（Q-24，见该函数注释：此处曾是四份
  // `Math.round(v / GRID) * GRID` 之一，改一处即造成组与卡片吸附不一致）。
  return snapToGrid(v);
}

/** memo：props 仅 group 单引用——框选逐帧 setState、参考线变化、透明度滑条等
 *  画布级重渲不再波及每个组卡（含 GroupBloom 子树），组结构变化才失效。
 *  与 WidgetCard 的 memo 同一纪律（此前二者不对称）。 */
export const GroupCard = memo(GroupCardBase);
