/**
 * 小组件 store 的状态契约（R1 第 3 步：从 widget-store.ts 抽出）。
 *
 * 只有类型与函数式别名，无任何运行时依赖——domain 层的 action 工厂以
 * `ActionContext` 取 set/get/api，避免为了一个类型反向 import 主模块。
 */
import type { StoreApi } from "zustand";
import type { WidgetConfig } from "../widget-config";
import type { MergeTarget, WidgetGroup } from "../widget-groups";
import type { ShelfConfig } from "../shelf/shelf-config";
import type {
  DockConfig,
  DockDrag,
  DockEdge,
  DockSnap,
  DockTile,
  LayoutTemplate,
  TrashWidget,
  ViewDef,
  WidgetInstance
} from "./types";

export type WidgetState = {
  instances: WidgetInstance[];
  /** P2-5：布局修订号（单调 +1）。任何布局写路径都会推进它，供「只需要知道
   *  布局变了」的订阅者（设置窗侧栏计数）使用——它们不消费 instances 本身，
   *  订阅整表会为每次拖拽/置顶重渲整个设置页。 */
  layoutRev: number;
  /**/
  groups: WidgetGroup[];
  /** 当前管理的屏幕分区 id：桌面层=本窗口 URL screen（不变）；设置窗可切换。 */
  screenId: string;
  editMode: boolean;
  /** The widget currently selected (focused) in edit mode — the only one that
   *  responds to arrow-key nudging / Delete. Transient UI state, never synced. */
  selectedId: string | null;
  /** 多选集合（I3）：编辑模式下框选/批量选中的全部小组件 id。
   *  「主单元」= selectedId（最后点选/框选中的最后一个），作为对齐基准与键盘响应者。
   *  瞬态 UI 状态，不持久化、不同步。 */
  selectedIds: string[];
  activeView: string;
  views: ViewDef[];
  /** Deleted widgets awaiting restore (30-day retention). */
  trash: TrashWidget[];
  /* 以下五个 setter 写的是 store/ui-store 的瞬态（R1 第 4 步分离），字段本身
     不在本契约里：dragPreview / resizePreview / opacityPreview / alignGuides /
     mergeTargetId 见 store/ui-store.ts。 */
  setMergeTargetId(id: string | null): void;
  /** 命名布局模板（I2）。 */
  templates: LayoutTemplate[];
  /** DOCK（C2 → 灵动岛 2.0）：本屏的贴边聚合容器配置 v2，按屏持久化。 */
  dock: DockConfig;
  /** 局部更新 dock 配置并立即落盘（岛级开关项；tiles 传入时做合法性过滤 + 去重）。 */
  setDock(patch: Partial<DockConfig>): void;
  /** 加入磁贴：index 省略 = 追加末尾，越界钳到合法区间；同 id 已存在则忽略（幂等）。 */
  addDockTile(tile: DockTile, index?: number): void;
  removeDockTile(id: string): void;
  /** 移动磁贴到目标下标（先移出再插入，toIndex 按移出后的数组钳位）。 */
  moveDockTile(id: string, toIndex: number): void;
  /** 岛级位置（F-4 拖动松手一次 commit）：边 / 偏移（钳 0–1）/ 吸附点，非法值忽略。 */
  setDockPlacement(placement: { edge?: DockEdge; offset?: number; snap?: DockSnap }): void;
  /** 逐磁贴配置合并（F-7）：只对无 instanceId 的磁贴有意义——有实例的写实例 widget-config。 */
  setDockTileConfig(id: string, patch: WidgetConfig): void;
  /** 拖拽瞬态（不落盘）：DROP / REORDER 会话每帧写入；null = 无拖拽。 */
  dockDrag: DockDrag | null;
  setDockDrag(drag: DockDrag): void;
  clearDockDrag(): void;
  /* ---- 组件侧栏（收纳栏，规格 docs/specs/widget-shelf.md） ----
     按 (屏, 视图) 持久化；展开/钉住等瞬态在 store/ui-store。 */
  shelf: ShelfConfig;
  /** 局部更新并立即落盘（标量逐项钳制、成员表洗白，与解析侧同口径）。 */
  setShelf(patch: Partial<ShelfConfig>): void;
  /** 收进侧栏：已在表内 no-op；编组成员先离组；不改实例几何。 */
  addShelfMember(instanceId: string, index?: number): void;
  /** 排序（先移出再插入，越界钳位）。 */
  moveShelfMember(instanceId: string, toIndex: number): void;
  /** 移回画布（= 从侧栏移除）：回原坐标，被占用 / 越界时找最近空位。
   *  全局作用域下成员可能属于别的视图：`target="active"` 时把实例搬到当前
   *  视图（离开原视图布局），缺省 `origin` = 回成员自己的视图。`at` 是
   *  松手处的布局坐标（仅对当前视图生效）。 */
  moveShelfMemberToCanvas(
    instanceId: string,
    options?: { target?: "origin" | "active"; at?: { x: number; y: number } }
  ): void;
  /** 新建实例并直接进侧栏（侧栏「＋」与图库入口共用）；返回新实例 id。 */
  addWidgetToShelf(type: string, size: { w: number; h: number }): string;
  /**/
  groupSelected(): void;
  /**/
  mergeIntoGroup(draggedIds: string[], target: MergeTarget): { groupId: string; appendedIds: string[] } | null;
  /** 解散编组：成员回到编组前的原位（坐标从未被改写）。返回被解散的组快照
   *  （供撤销 toast 经 restoreGroup 重建；无效输入返回 null）。 */
  disbandGroup(groupId: string): WidgetGroup | null;
  /** 撤销解散：按快照重建同 id 的组并挂回仍存活的成员（≥2 人，不足则 no-op）。 */
  restoreGroup(group: WidgetGroup): void;
  /** 切换组内显示的成员（标签点击）。 */
  switchGroupTab(groupId: string, memberId: string): void;
  /** 从组里摘除一个成员（剩 1 人即解散）；组不存在时 no-op。options.feedback
   *  = false 走静默路径（内部调用方：删除成员 / 拖标签摘出自带反馈，不叠
   *  toast 与回场动画）。 */
  removeGroupMember(groupId: string, memberId: string, options?: { feedback?: boolean }): void;
  /** 标签拖拽重排：memberIds 必须是既有成员的完整重排（多余/缺失 id 拒绝）。 */
  reorderGroupMembers(groupId: string, memberIds: string[]): void;
  /** 更新组几何 / 不透明度 / 组名（编辑模式拖动、缩放提交、配置弹层与重命名
   *  共用）。x/y 提交时钳回视口（与 updateWidget 同口径：至少留 40px 可抓握条）；
   *  name 传 undefined 即恢复默认（键存在时覆盖展开）。 */
  updateGroup(id: string, patch: Partial<Pick<WidgetGroup, "x" | "y" | "w" | "h" | "opacity" | "name">>): void;
  /** 组置顶（标签点击时唤起；已是实例∪组的唯一顶层时 no-op，防高频写放大）。 */
  bringGroupToFront(id: string): void;
  /** 组移到底层（与卡片 sendToBack 同语义：实例∪组取最小 z 再 −1）。 */
  sendGroupToBack(id: string): void;
  /** 删除整组（成员一并进回收站）。 */
  removeGroup(id: string): void;
  /** 组×组合并（拖整组到另一组上）：源组成员全部并入目标组、源组移除；
   *  返回源组快照供撤销 toast（摘回成员 + restoreGroup 重建）。 */
  mergeGroups(sourceId: string, targetId: string): WidgetGroup | null;
  /** 退场中的卡片/编组 id：播 .is-exiting 后由 removeWidgetsAnimated /
   *  removeGroup 真正移除（组 id 与实例 id 同池，互不冲突）。 */
  exitingIds: string[];
  /** 新恢复的卡片/编组 id：画布上播 .fly-in 入场。 */
  enteringIds: string[];
  /** 新增/恢复/复制的卡片/编组 id：落位后播一次 accent 描边脉冲。 */
  pulseIds: string[];
  /** 需要一次性 left/top 过渡的卡片/编组 id（批量对齐 / 视口 resize clamp / 时间线恢复）。 */
  posAnimIds: string[];
  /** V2：时间线纪元——applyTimelineState（undo/redo/快照跳转）每次自增；
   *  退场延迟回调捕获调度时的纪元，到期不一致即放弃变更（撤销赢过在途删除）。 */
  historyEpoch: number;
  /** 动画化删除（#63）：先标记 exitingIds 播 fx 档退场，再真正移入回收站。
   *  V1：groupSnapshot 用于「删除整组」——成员逐个恢复后追加 restoreGroup，
   *  撤销找回编组身份（组名/几何/激活标签），而不是散落一地。 */
  removeWidgetsAnimated(ids: string[], groupSnapshot?: WidgetGroup): void;
  /** 批量删除（I4 组一等公民）：选中集合按 id 池分流——组走 removeGroup（组壳
   *  退场 + 成员进回收站），实例走 removeWidgetsAnimated。 */
  removeSelectionAnimated(): void;
  /** 标记一批卡片做一次性位置过渡（#65/#76）。 */
  setPosAnim(ids: string[]): void;
  /** 保存当前视图布局为命名模板；重名返回 false。 */
  saveTemplate(name: string): boolean;
  /** 套用模板：用模板实例替换当前视图。返回是否成功。 */
  applyTemplate(id: string): boolean;
  deleteTemplate(id: string): void;
  /** 新增实例并返回其 id（[SNIP] 钉图等流程需要紧接着写新实例的配置）。 */
  addWidget(type: string, size: { w: number; h: number }): string;
  duplicateWidget(id: string): void;
  /** V5：复制整组——组壳/成员几何同偏移 GRID，新 id 池，组名与成员自定义名
   *  均不带走（R11 副本回落默认名哲学），成员实例数据深拷贝互不共享。 */
  duplicateGroup(id: string): void;
  removeWidget(id: string): void;
  restoreWidget(id: string): void;
  purgeWidget(id: string): void;
  emptyWidgetTrash(): void;
  updateWidget(id: string, patch: Partial<Omit<WidgetInstance, "id" | "type">>): void;
  bringToFront(id: string): void;
  sendToBack(id: string): void;
  selectWidget(id: string | null): void;
  /** 多选（I3）：Ctrl/Shift+点击切换选中。 */
  toggleSelect(id: string): void;
  /** 框选（I3）：把 id 数组设为选中集合，最后一个为主单元。 */
  setSelected(ids: string[]): void;
  clearSelection(): void;
  /** 批量移动（I3）：把选中的全部小组件按 (dx,dy) 平移（吸附网格 + clamp）。 */
  moveSelectedBy(dx: number, dy: number): void;
  /* BA-5（第八轮审查）：removeSelected 已删除（无调用方，见实现处墓碑注释）。 */
  /** 批量对齐 / 等距（I3）：以主单元（selectedId）为基准对齐，或按包围盒等距分布。 */
  alignSelected(mode: "left" | "center" | "right" | "top" | "middle" | "bottom" | "hspace" | "vspace"): void;
  /**/
  arrangeSelected(mode: "grid" | "row" | "column"): void;
  setEditMode(mode: boolean): void;
  setAlignGuides(xs: number[], ys: number[]): void;
  /** 拖拽移动：坐标由调用方 snap / 吸附，这里只 clamp 到视口（不二次网格化，
   * 否则会把吸附到其它组件边缘的目标位置拉回 20px 网格）。 */
  alignMoveWidget(id: string, x: number, y: number): void;
  /** 拖拽期间更新预览位移（不写 instances，不落盘）。 */
  setDragPreview(preview: Record<string, { dx: number; dy: number }>): void;
  /** 拖拽结束：把 dragPreview 的位移一次性写入 instances 并落盘，随后清空预览。 */
  commitDragMove(): void;
  /** 缩放期间更新预览矩形（不写 instances，不落盘）。 */
  setResizePreview(preview: { id: string; x: number; y: number; w: number; h: number } | null): void;
  /** 缩放结束：把预览矩形一次性写入 instances 并落盘，随后清空预览。 */
  commitResize(): void;
  /** 透明度滑条拖动期间更新瞬态预览（不写 instances，不落盘）。 */
  setOpacityPreview(preview: { id: string; value: number } | null): void;
  setActiveView(view: string): void;
  /** 新建视图（重名自动加「 2/3…」序号）；返回新视图 id，空名返回 ""。 */
  addView(name: string): string;
  removeView(id: string): void;
  /** 重命名视图；撞其它视图同名时拒绝（静默 no-op，UI 层负责提示）。 */
  renameView(id: string, name: string): void;
  /** 复制视图（同屏克隆）：实例重造 id 并搬数据桶（applyTemplate 同契约），
   *  编组不随行（成员 id 已全部换新）。返回新视图 id；源视图不存在返回 ""。 */
  duplicateView(id: string, name: string): string;
  /** 视图排序：把 moveId 移动到 beforeId 所在位置（视图页拖拽 / 上移下移共用）。 */
  reorderViews(moveId: string, beforeId: string): void;
  hydrate(): Promise<void>;
  /** 切换本窗口管理的屏幕分区（仅设置窗口调用）：重绑持久化 key 并按
   *  目标屏的已存数据整体重建 store，随后异步合并 SQLite 镜像。 */
  switchScreen(screen: string): void;
  exportLayout(): string;
  importLayout(json: string): boolean;
  resetView(view: string): void;
};

/** 与 zustand `set` 同签名（含函数式更新）；domain action 工厂以此收参。 */
type WidgetSetter = StoreApi<WidgetState>["setState"];
/** 与 zustand `get` 同签名。 */
type WidgetGetter = () => WidgetState;

/**
 * domain action 工厂的入参：`create()` 的 (set, get, api)。带 api 是为了让
 * 延迟回调（退场窗口到点、toast 的撤销 run）能读「到点那一刻」的状态，
 * 而不是 import 主模块的 useWidgetStore（那会造出 domain → widget-store 的回环）。
 */
export type ActionContext = {
  set: WidgetSetter;
  get: WidgetGetter;
};

/** 需要读「到点那一刻」状态的域（退场回调 / toast 撤销）用这个变体。 */
export type ActionContextWithApi = ActionContext & { api: StoreApi<WidgetState> };
