/**
 * 组件环绕球纯逻辑（无 React / 无 store 依赖，便于单测）。
 *
 * 只做三件事：成员表的增删改与对账、移回画布的空位选择、扇排容器几何。
 * 任何需要读写 store 的行为都在 store/domain/shelf-actions.ts。
 */
import type { ShelfConfig, ShelfMember } from "./shelf-config";

/** 与画布网格对齐的空位搜索步长（px）。 */
const SPOT_STEP = 20;
/** 空位搜索的最大环数（防止病态布局下无限循环）。 */
const SPOT_MAX_RING = 12;

export type Rect = { x: number; y: number; w: number; h: number };

/** 成员 id 集合（画布过滤 / 几何遍历排除共用）。 */
export function shelfMemberIdSet(members: readonly ShelfMember[]): Set<string> {
  return new Set(members.map((m) => m.instanceId));
}

/**
 * 追加成员。已在表内 → 原样返回（幂等，调用方据此跳过落盘）。
 * `index` 越界钳到 [0, len]；`view` 只在全局作用域传入（成员来自哪个视图）。
 */
export function insertShelfMember(
  members: readonly ShelfMember[],
  instanceId: string,
  index?: number,
  view?: string
): ShelfMember[] {
  if (!instanceId) return members as ShelfMember[];
  if (members.some((m) => m.instanceId === instanceId)) return members as ShelfMember[];
  const next = [...members];
  const at =
    typeof index === "number" && Number.isFinite(index) ? Math.min(Math.max(0, index), next.length) : next.length;
  next.splice(at, 0, view ? { instanceId, view } : { instanceId });
  return next;
}

/** 移除成员（不存在时返回原引用，调用方据此跳过落盘）。 */
export function removeShelfMember(members: readonly ShelfMember[], instanceId: string): ShelfMember[] {
  if (!members.some((m) => m.instanceId === instanceId)) return members as ShelfMember[];
  return members.filter((m) => m.instanceId !== instanceId);
}

/** 移动到目标下标（先移出再插入；越界钳位）。 */
export function moveShelfMember(members: readonly ShelfMember[], instanceId: string, toIndex: number): ShelfMember[] {
  const from = members.findIndex((m) => m.instanceId === instanceId);
  if (from < 0) return members as ShelfMember[];
  if (!Number.isFinite(toIndex)) return members as ShelfMember[];
  const rest = members.filter((m) => m.instanceId !== instanceId);
  const at = Math.min(Math.max(0, Math.round(toIndex)), rest.length);
  if (at === from) return members as ShelfMember[];
  rest.splice(at, 0, members[from]);
  return rest;
}

/**
 * 对账：剔除实例已不存在（永久删除 / 换视图 / 导入旧载荷）的成员。
 * **幂等**——重复执行结果不变；无变化时返回原引用。
 */
export function reconcileShelfMembers(members: readonly ShelfMember[], liveIds: ReadonlySet<string>): ShelfMember[] {
  const kept = members.filter((m) => liveIds.has(m.instanceId));
  return kept.length === members.length ? (members as ShelfMember[]) : kept;
}

/** 两个矩形是否相交（贴边不算相交）。 */
export function rectsOverlap(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

/** 点是否落在矩形内（边界算命中）。拖放「收进侧栏」的落点判定用它，
 *  调用方负责把 gBCR 换成 `{x,y,w,h}`（两边同一坐标系）。 */
export function pointInRect(x: number, y: number, rect: Rect): boolean {
  return x >= rect.x && x <= rect.x + rect.w && y >= rect.y && y <= rect.y + rect.h;
}

function clampAxis(v: number, size: number, limit: number): number {
  // 与画布同口径：至少留 40px 可抓握区在屏内。
  return Math.min(Math.max(0, v), Math.max(0, limit - Math.min(size, 40)));
}

/**
 * 「移回画布」落点：原位可用则原位（搬入时从未改过几何 → 天然回原位）；
 * 原位被判为占用 / 越界时按网格向外找最近的一圈空位，钳在视口内。
 */
export function resolveReturnSpot(
  target: Rect,
  others: readonly Rect[],
  viewport: { w: number; h: number }
): { x: number; y: number } {
  const base = { x: clampAxis(target.x, target.w, viewport.w), y: clampAxis(target.y, target.h, viewport.h) };
  const free = (p: { x: number; y: number }) => !others.some((o) => rectsOverlap({ ...target, x: p.x, y: p.y }, o));
  if (free(base)) return base;
  for (let ring = 1; ring <= SPOT_MAX_RING; ring++) {
    const d = ring * SPOT_STEP;
    // 由近及远的八个方向；越界候选被 clamp 压回屏内，重复点由 free() 自然过滤。
    const candidates = [
      { x: base.x + d, y: base.y },
      { x: base.x, y: base.y + d },
      { x: base.x - d, y: base.y },
      { x: base.x, y: base.y - d },
      { x: base.x + d, y: base.y + d },
      { x: base.x + d, y: base.y - d },
      { x: base.x - d, y: base.y + d },
      { x: base.x - d, y: base.y - d }
    ].map((p) => ({ x: clampAxis(p.x, target.w, viewport.w), y: clampAxis(p.y, target.h, viewport.h) }));
    for (const p of candidates) if (free(p)) return p;
  }
  // 实在找不到（屏太小 / 组件太大）：原样回原位，交给用户手动挪。
  return base;
}

/**
 * 扇排几何（0.3.17 第六次改形）：**静止布局 + 环绕出场**。
 *
 * 旧形态是永远在转的椭圆——动目标难点、后景压暗认不出、位置无肌肉记忆。
 * 新形态：卡片沿弧线从球心飞出（出场动画保留“环绕感”），落位后完全静止。
 *
 * 布局原则（与 demo「Orbit Lab」同源，参数经过数值验证）：
 *  - **间距优先**：卡与卡不叠是硬约束，之后才谈美观；
 *  - 弧度阶梯（130°→205°）：放不下就逐档加宽；
 *  - 小空间降级：整排卡统一缩小（≥0.8）保住扇形；
 *  - 网格兜底：成员 >8 或弧实在排不下 → 网格绽放（列数随窗口、整体可缩）。
 */

/** 轨道与视口边缘的最小留白（px）：只作用于**卡片**，球可以贴边。 */
export const SHELF_EDGE_PAD = 8;

/** 相邻卡的最小留隙：横向 / 纵向（px）。 */
const FAN_GAP_X = 12;
const FAN_GAP_Y = 14;

/** 弧的纵向压扁比（1 = 正圆）：轻微压扁让扇面更贴水平阅读线。 */
const FAN_SQUASH = 0.9;

/** 弧度阶梯（度）：从优雅的 130° 一路放宽到近似半圆。 */
const FAN_SPAN_STEPS = [130, 150, 170, 190, 205];

/** 弧半径的软上限（px）：再大就喧宾夺主，宁可缩卡或切网格。 */
const FAN_R_MAX = 320;

/** 小空间降级：整排卡允许缩到的下限（再小认不出内容，不如网格）。 */
export const FAN_SCALE_MIN = 0.8;

/** 网格绽放的缩放下限。 */
export const GRID_SCALE_MIN = 0.62;

/** 网格最多 4 列；更窄的窗口按宽度收列。 */
const GRID_MAX_COLS = 4;

/** 网格与球的净距（px）：网格块不许盖住球。 */
const GRID_BALL_CLEAR = 70;

type FanSlot = { x: number; y: number };

export type FanLayout = {
  /** 卡片中心（视口布局坐标 px），顺序与成员表一致。 */
  slots: FanSlot[];
  /** 整排卡的统一缩放（1 = 原尺寸；小空间降级时 <1）。渲染层只管乘上去。 */
  scale: number;
  /** true = 网格绽放（成员 >8，或弧在可用空间里实在排不下）。 */
  isGrid: boolean;
  /** 展开方向（球指向屏心的参数角，弧度）：出场动画的旋向基准。 */
  facing: number;
};

type FanLayoutInput = {
  viewportW: number;
  viewportH: number;
  /** 球心（布局 px）——扇排以它为圆心、朝屏心方向展开。 */
  bx: number;
  by: number;
  /** 配置半径（px，引力滑条的落盘形态）：作为「期望半径」的偏好值。 */
  radius: number;
  cardW: number;
  cardH: number;
  count: number;
  /** 底部避让（任务栏 + 呼吸），与 WidgetCanvas 的 bottomInset 同源。 */
  bottomInset: number;
};

export function fanLayout(input: FanLayoutInput): FanLayout {
  const vw = Math.max(0, input.viewportW);
  const vh = Math.max(0, input.viewportH - Math.max(0, input.bottomInset));
  const pad = SHELF_EDGE_PAD;
  const hw = Math.max(0, input.cardW) / 2;
  const hh = Math.max(0, input.cardH) / 2;
  const b = {
    x: clampNum(input.bx, hw + pad, Math.max(hw + pad, vw - hw - pad)),
    y: clampNum(input.by, hh + pad, Math.max(hh + pad, vh - hh - pad))
  };
  const n = Math.max(0, Math.round(input.count));

  /* 展开方向：朝屏心；球在正中时给一个稳定的默认（右上），避免 atan2(0,0) 摇摆。 */
  let dirX = vw / 2 - b.x,
    dirY = vh / 2 - b.y;
  if (Math.hypot(dirX, dirY) < 60) {
    dirX = 1;
    dirY = -0.6;
  }
  const th0 = Math.atan2(dirY, dirX);

  if (n === 0) return { slots: [], scale: 1, isGrid: false, facing: th0 };

  /** 弧上某方向的切向单位向量（含纵向压扁）。 */
  const tangent = (th: number) => {
    const len = Math.hypot(Math.sin(th), FAN_SQUASH * Math.cos(th)) || 1;
    return { tx: Math.abs(Math.sin(th)) / len, ty: (FAN_SQUASH * Math.abs(Math.cos(th))) / len };
  };
  /** 这个方向上「不叠卡」需要的相邻弦长：任一轴的投影间距过线即可。 */
  const chordNeed = (th: number) => {
    const { tx, ty } = tangent(th);
    return Math.min((input.cardW + FAN_GAP_X) / Math.max(tx, 1e-4), (input.cardH + FAN_GAP_Y) / Math.max(ty, 1e-4));
  };
  /**
   * 弧度 → 所需半径。采样必须包含**每个相邻卡对的中点方向**（真正决定弦向的
   * 地方）：等分网格会跳过它、低估所需半径（实测差 10–20% 会叠角）；再叠一层
   * 细网格兜住两对之间的极值。
   */
  const needFor = (span: number) => {
    if (n < 2) return 90;
    const chordPerR = 2 * Math.sin(span / (n - 1) / 2);
    let worst = 0;
    for (let i = 0; i < n - 1; i++) worst = Math.max(worst, chordNeed(th0 + ((i + 0.5) / (n - 1) - 0.5) * span));
    for (let k = 0; k <= 60; k++) worst = Math.max(worst, chordNeed(th0 + (k / 60 - 0.5) * span));
    return worst / chordPerR;
  };
  /** 弧度 → 可用半径上限：弧上所有采样方向都不能把卡顶出屏（不做事后单卡 clamp 堆边）。 */
  const spaceFor = (span: number) => {
    const angs: number[] = [th0 - span / 2, th0 + span / 2];
    for (const k of [0, Math.PI / 2, Math.PI, -Math.PI / 2]) {
      angs.push(th0 + clampNum(normPi(k - th0), -span / 2, span / 2));
    }
    let rMax = Infinity;
    for (const a of angs) {
      const ux = Math.cos(a),
        uy = FAN_SQUASH * Math.sin(a);
      if (ux > 0.02) rMax = Math.min(rMax, (vw - pad - hw - b.x) / ux);
      else if (ux < -0.02) rMax = Math.min(rMax, (b.x - pad - hw) / -ux);
      if (uy > 0.02) rMax = Math.min(rMax, (vh - pad - hh - b.y) / uy);
      else if (uy < -0.02) rMax = Math.min(rMax, (b.y - pad - hh) / -uy);
    }
    return Math.max(0, rMax);
  };
  const arcSlots = (span: number, R: number): FanSlot[] => {
    const out: FanSlot[] = [];
    for (let i = 0; i < n; i++) {
      const t = n === 1 ? 0.5 : i / (n - 1);
      const th = th0 + (t - 0.5) * span;
      out.push({
        x: clampNum(b.x + Math.cos(th) * R, pad + hw, Math.max(pad + hw, vw - pad - hw)),
        y: clampNum(b.y + Math.sin(th) * R * FAN_SQUASH, pad + hh, Math.max(pad + hh, vh - pad - hh))
      });
    }
    return out;
  };

  /* 期望半径：配置值（引力）偏好 + 视口比例上限，钳进人眼舒服的区间。 */
  const prefer = clampNum(Math.max(0, Number.isFinite(input.radius) ? input.radius : 0), 150, 250);
  if (n <= 8) {
    for (const deg of FAN_SPAN_STEPS) {
      const span = (deg * Math.PI) / 180;
      const need = needFor(span),
        space = spaceFor(span);
      if (need > space) continue; /* 这个弧度撑不开 → 试更宽的 */
      const R = clampNum(prefer, need, Math.max(need, Math.min(space, FAN_R_MAX)));
      return { slots: arcSlots(span, R), scale: 1, isGrid: false, facing: th0 };
    }
    /* 差一点放不下：整排卡轻微缩小（≥0.8）保住扇形，别急着退网格。
       所需半径与卡尺寸线性相关 → need×scale 一定 ≤ space。 */
    const span = (FAN_SPAN_STEPS[FAN_SPAN_STEPS.length - 1] * Math.PI) / 180;
    const need = needFor(span),
      space = spaceFor(span);
    const scale = space > 0 ? Math.min(1, space / need) : 0;
    if (scale >= FAN_SCALE_MIN) {
      const R = clampNum(prefer * scale, need * scale, Math.max(need * scale, Math.min(space, FAN_R_MAX)));
      return { slots: arcSlots(span, R), scale, isGrid: false, facing: th0 };
    }
  }

  /* 网格绽放：列数随窗口收窄，整块按可用空间统一缩放，且不许盖住球。 */
  const gap = 14;
  const cols = Math.min(n, GRID_MAX_COLS, Math.max(1, Math.floor((vw - pad * 2 + gap) / (input.cardW + gap))));
  const rows = Math.ceil(n / cols);
  const fitW = (vw - pad * 2 - (cols - 1) * gap) / (cols * input.cardW);
  const fitH = (vh - pad * 2 - (rows - 1) * gap) / (rows * input.cardH);
  const scale = clampNum(Math.min(fitW, fitH), GRID_SCALE_MIN, 1);
  const cw = input.cardW * scale,
    ch = input.cardH * scale;
  const bw = cols * cw + (cols - 1) * gap,
    bh = rows * ch + (rows - 1) * gap;
  const dl = Math.hypot(dirX, dirY) || 1,
    ux = dirX / dl,
    uy = dirY / dl;
  let ox = b.x + ux * 190 - bw / 2,
    oy = b.y + uy * 190 - bh / 2;
  const nx = clampNum(b.x, ox, ox + bw),
    ny = clampNum(b.y, oy, oy + bh);
  const nd = Math.hypot(b.x - nx, b.y - ny);
  if (nd < GRID_BALL_CLEAR) {
    ox += ux * (GRID_BALL_CLEAR - nd);
    oy += uy * (GRID_BALL_CLEAR - nd);
  }
  ox = clampNum(ox, pad, Math.max(pad, vw - pad - bw));
  oy = clampNum(oy, pad, Math.max(pad, vh - pad - bh));
  const slots: FanSlot[] = [];
  for (let i = 0; i < n; i++) {
    slots.push({
      x: ox + (i % cols) * (cw + gap) + cw / 2,
      y: oy + Math.floor(i / cols) * (ch + gap) + ch / 2
    });
  }
  return { slots, scale, isGrid: true, facing: th0 };
}

/** 把角度折进 (-π, π]（采样夹取用）。 */
function normPi(a: number): number {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a <= -Math.PI) a += Math.PI * 2;
  return a;
}

/** 位置比例钳到 [0,1]（非有限值回落 0，与配置文件洗白同口径）。 */
export function clampShelfPos(v: number): number {
  return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0;
}

function clampNum(v: number, min: number, max: number): number {
  return Math.min(Math.max(v, min), Math.max(min, max));
}

/**
 * 反向换算：把拖动后的球心折回比例（落盘用）。与球心口径一致
 * （球心比例 × 视口 → 布局坐标），未钳制时两者互为逆运算。
 */
export function anchorFromCenter(
  viewportW: number,
  viewportH: number,
  cx: number,
  cy: number
): { x: number; y: number } {
  return {
    x: viewportW > 0 ? clampShelfPos(cx / viewportW) : 0,
    y: viewportH > 0 ? clampShelfPos(cy / viewportH) : 0
  };
}

/**
 * 展开面板的矩形：以卡片的当前屏幕位置为中心，按组件自己的尺寸铺开，钳进
 * 视口（放不下就压到可用区域）。纯函数——渲染层只负责摆上去。
 */
export function expandedRect(input: {
  cx: number;
  cy: number;
  w: number;
  h: number;
  viewportW: number;
  viewportH: number;
  bottomInset: number;
}): Rect {
  const pad = SHELF_EDGE_PAD;
  const inset = Math.max(0, Number.isFinite(input.bottomInset) ? input.bottomInset : 0);
  const maxW = Math.max(160, input.viewportW - pad * 2);
  const maxH = Math.max(120, input.viewportH - pad * 2 - inset);
  const w = Math.round(clampNum(Number.isFinite(input.w) ? input.w : maxW, Math.min(240, maxW), maxW));
  const h = Math.round(clampNum(Number.isFinite(input.h) ? input.h : maxH, Math.min(180, maxH), maxH));
  return {
    x: Math.round(clampNum(input.cx - w / 2, pad, input.viewportW - pad - w)),
    y: Math.round(clampNum(input.cy - h / 2, pad, input.viewportH - pad - inset - h)),
    w,
    h
  };
}

/** 成员是否允许进侧栏：`dockOnly`（如杂项）/ 内部隐藏类型一律拒绝。 */
export function canEnterShelf(meta: { dockOnly?: boolean; hidden?: boolean } | undefined): boolean {
  if (!meta) return false;
  return meta.dockOnly !== true && meta.hidden !== true;
}

/** 画布应跳过的实例 id 集合：侧栏关闭时为空集（成员渲染回画布）。 */
export function hiddenCanvasIds(config: Pick<ShelfConfig, "enabled" | "members">): Set<string> {
  return config.enabled ? shelfMemberIdSet(config.members) : new Set<string>();
}
