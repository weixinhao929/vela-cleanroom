/**
 * 悬浮球（原「组件环绕球 / 组件侧栏」）——桌面层的第二种摆放面：**一颗球 + 静止的扇排迷你卡**。
 *
 * 形态（0.3.17 第六次改形，与 demo「Orbit Lab」同源）：
 *  - 弹开时卡片沿弧线从球心**卷出**（由近及远绽开，旋向统一像星系展开），
 *    落位后**完全静止**——点得准、认得出、记得住；环绕感只留在出场 / 收起动画里。
 *    静止布局由 shelf-logic.fanLayout 决定：弧度阶梯 → 缩卡保扇形 → 网格兜底，
 *    任何球位 / 成员数都不叠卡、不出屏。
 *  - 卡片**单击 = 就地展开成该组件的正常大小**（展开面板常驻：钉住 / 移回画布 /
 *    收起，Esc 与点外面也收）；**左键拖动** = 拖到桌面（松手在球上/原位附近 =
 *    放回扇面）；右键 = 卡片菜单。旧的「右键按住拖动转环」随自转一起移除
 *    ——静止布局没有要转的东西。
 *  - 球：悬停弹开（`trigger=hover`，单击 = 钉住常驻）或单击开合（`trigger=click`）、
 *    拖动移动、右键菜单（添加 / 固定 / 设置 / 开合）。
 *
 * 穿透契约：根节点是**整个视口**的透明盒（`pointer-events: none`），可交互的只有
 * 球 / 卡片 / 展开面板（各自 `data-interactive` + `data-shelf-surface`）。
 * 未固定且已弹开时带 `is-modal`（useClickThrough.OVERLAY_SELECTOR）——那时点
 * 外面要能合上；固定态绝不能带，否则整视口可交互会把桌面盖死。
 *
 * 坐标：根节点是 `position: fixed`，left/top/size 一律是**布局单位**；指针事件
 * 的 `clientX/Y` 与 `getBoundingClientRect()` 是**视觉坐标**（含界面缩放），
 * 所以进布局坐标前统一除 `uiZoom()`。
 */
import {
  Suspense,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent
} from "react";
import {
  ArrowDown,
  ArrowUp,
  CornerUpLeft,
  Orbit,
  PanelRight,
  Pin,
  Plus,
  Settings,
  Settings2,
  Trash2,
  Type,
  X,
  type LucideIcon
} from "lucide-react";
import { useT } from "../../i18n-lite";
import { prefersReducedMotion } from "../../lib/anim";
import { useHoverContainment, useHoverIntent } from "../../lib/use-hover-intent";
import { openContextMenu } from "../../components/ContextMenu";
import { screenWidgetsKeyPrefix } from "../../lib/storage-keys";
import { choiceDialog } from "../../components/PromptDialog";
import { pushAppToast } from "../../components/ToastHost";
import { openSettingsPageTo } from "../../lib/settings-nav";
import { uiZoom } from "../../lib/ui-zoom";
import { toLayout, toLayoutRect, viewport, visualSize, type Viewport } from "../../lib/layout-frame";
import { WidgetConfigPopover, type PopoverAnchor } from "../WidgetConfigPopover";
import { WidgetErrorBoundary } from "../WidgetErrorBoundary";
import { getWidgetMeta } from "../registry";
import { widgetDisplayNameMap } from "../display-name";
import { promptRenameInstance } from "../rename";
import { useWidgetUIStore, setShelfExpandedMember, setShelfOpen } from "../store/ui-store";
import { resumeHitRects, suspendHitRects } from "../useClickThrough";
import { useWidgetStore } from "../widget-store";
import { defaultExpandSize } from "../expand-size";
import { anchorFromCenter, canEnterShelf, clampShelfPos, expandedRect, fanLayout, type FanLayout } from "./shelf-logic";
import { shelfScopeInstances } from "../store/persist/shelf";
import { resolveWidgetSize, widgetSizeVars } from "../widget-size";
import { contentHostSizeAttrs } from "../use-content-host";
import { shelfMiniHeight } from "./shelf-config";
import { ShelfTypePicker } from "./ShelfTypePicker";
import { ShelfMini } from "./mini/ShelfMini";

/* ── 尺寸（px） ── */

/* 球直径来自配置（`ballSize`，设置页可调）：球心 / 拖拽边界 / 命中区 /
   空态提示都以它为基准，不再写死常量。 */

/* ── 出场 / 收起动画参数 ── */

/** 出场单卡时长（ms）与错峰间隔：由近及远绽开（中间先出、两端跟上）。 */
const ENTER_MS = 480;
const ENTER_STAGGER_MS = 55;
/** 收起单卡时长（ms）与反向错峰（两端先回）。 */
const CLOSE_MS = 260;
const CLOSE_STAGGER_MS = 18;
/** 出场卷曲（弧度）：路径从球心卷出，落位即直；网格时收敛一点。 */
const ENTER_CURL = 1.15;
const ENTER_CURL_GRID = 0.55;
/** 拖球 / 拖卡的起手阈值（px）：小于它算单击，避免手抖把组件挪到桌面。 */
const BALL_THRESHOLD = 4;
const PULL_THRESHOLD = 14;
/** 指针离视觉视口右/下边不足这么多（px）时，球直接吸到钳制边（贴边不吃像素）。 */
const EDGE_SNAP_PX = 12;
/** 悬停多久才弹开：避免鼠标“路过”球就弹一下。 */
const HOVER_OPEN_MS = 80;
/** 指针离开环绕面多久才合上：给“从球移到卡片”留出过桥时间。 */
const HOVER_CLOSE_MS = 300;

/** 「指针在环绕面上」的判定：球 / 卡片 / 展开面板本身。 */
const SURFACE_SELECTOR = "[data-shelf-surface]";

function clamp(v: number, min: number, max: number): number {
  return Math.min(Math.max(v, min), Math.max(min, max));
}

/** 角度折进 (-π, π]（出场旋向的判定用）。 */
function normAngPi(a: number): number {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a <= -Math.PI) a += Math.PI * 2;
  return a;
}

type OrbitItem = { id: string; name: string; type: string; Icon: LucideIcon };

/** 每帧要读的最新 props（避免把 frame 绑到几十个依赖上）。 */
type Latest = {
  open: boolean;
  ids: string[];
  layout: FanLayout & { bx: number; by: number };
  cardW: number;
  cardH: number;
};

/** 静止扇排引擎：只有「出场 / 收起」两段动画要跑 rAF，落位即停。 */
type Engine = {
  raf: number;
  /** idle（收起）/ opening / settled / closing。 */
  phase: "idle" | "opening" | "settled" | "closing";
  /** 本段动画的起点时刻（performance.now()）。 */
  t0: number;
  destroyed: boolean;
};

/** 就位态写卡：槽位 + 整排缩放；opacity/zIndex 清掉，交给 CSS（展开退暗等）。 */
function settleCard(el: HTMLDivElement, cfg: Latest, i: number) {
  const s = cfg.layout.slots[i];
  if (!s) return;
  el.style.transform = `translate3d(${(s.x - cfg.cardW / 2).toFixed(2)}px, ${(s.y - cfg.cardH / 2).toFixed(2)}px, 0) scale(${cfg.layout.scale.toFixed(3)})`;
  el.style.opacity = "";
  el.style.zIndex = "";
}

/**
 * 视口尺寸（**布局单位**）+ 真实渲染比例。
 *
 * CSS zoom 模型：`position:fixed` 的 left/top 是布局 px，渲染时再乘界面缩放。
 * 根节点是 `position: fixed; inset: 0`，因此 **它的 `offsetWidth/offsetHeight`
 * 就是布局视口本身**（offset 系列按定义走布局 px），而 `visualViewport` 是
 * 视觉视口——两者之比即真实渲染比例。这比 `innerWidth / --ui-zoom` 可靠：
 *  - `innerWidth` 在个别 WebView2 版本 / 缩放档位下与渲染箱不一致时，
 *    右/下边会留出一段拖不到的死区（实机反馈「只有左侧上侧能贴边」）；
 *  - `--ui-zoom` 只是「期望值」，主题没生效或写入时机不同都会让它失真。
 *
 * C3：这条配方收进 `layout-frame` 的**显式视口来源** `source: "root"`
 * （读根节点 offset + visualViewport 求实测比例），环绕保持原有行为不变。
 *
 * zoom 变化不会触发 resize，另盯 `<html>` 内联 style 与根节点尺寸变化。
 */
function useViewport(rootRef: React.RefObject<HTMLDivElement | null>, active: boolean): Viewport {
  const read = useCallback(() => viewport({ source: "root", root: rootRef.current }), [rootRef]);
  const [vp, setVp] = useState<Viewport>(read);
  useEffect(() => {
    const sync = () =>
      setVp((prev) => {
        const next = read();
        return prev.w === next.w && prev.h === next.h && prev.scale === next.scale ? prev : next;
      });
    window.addEventListener("resize", sync);
    const mo = typeof MutationObserver !== "undefined" ? new MutationObserver(sync) : null;
    mo?.observe(document.documentElement, { attributes: true, attributeFilter: ["style"] });
    /* 根节点挂载后才量得到布局视口：ResizeObserver 覆盖窗口/缩放变化，
       首帧 rAF 补一次（enabled 从未开变开启时 ref 在 effect 前刚挂上）。 */
    const el = rootRef.current;
    const ro = el && typeof ResizeObserver !== "undefined" ? new ResizeObserver(sync) : null;
    if (el) ro?.observe(el);
    const raf = requestAnimationFrame(sync);
    return () => {
      window.removeEventListener("resize", sync);
      mo?.disconnect();
      ro?.disconnect();
      cancelAnimationFrame(raf);
    };
  }, [active, read, rootRef]);
  return vp;
}

export function ShelfShell({ bottomInset }: { bottomInset: number }) {
  const tr = useT();
  const config = useWidgetStore((s) => s.shelf);
  const setShelf = useWidgetStore((s) => s.setShelf);
  const instances = useWidgetStore((s) => s.instances);
  const views = useWidgetStore((s) => s.views);
  const activeView = useWidgetStore((s) => s.activeView);
  const screenId = useWidgetStore((s) => s.screenId);
  const layoutRev = useWidgetStore((s) => s.layoutRev);
  const transientOpen = useWidgetUIStore((s) => s.shelfOpen);
  const detailId = useWidgetUIStore((s) => s.shelfExpandedMember);
  const rootRef = useRef<HTMLDivElement>(null);
  const vp = useViewport(rootRef, config.enabled);
  /* bottomInset 由画布层按视觉 px 算（任务栏 + 呼吸），与 vp 一样换成布局单位。 */
  const inset = toLayout(Math.max(0, bottomInset));
  const cardRefs = useRef(new Map<string, HTMLDivElement>());
  /* 卡片注册：**稳定**的注册函数 + 卡自己的 id，由子组件内部再包一层 ref
     回调。父级直接传内联箭头会把 memo 逐帧推翻（拖球时整排卡跟着重渲）。 */
  const registerCard = useCallback((id: string, el: HTMLDivElement | null) => {
    if (el) cardRefs.current.set(id, el);
    else cardRefs.current.delete(id);
  }, []);

  const cardW = config.miniW;
  const cardH = shelfMiniHeight(config.miniW);
  const ball = config.ballSize;

  /* 命中矩形挂起是**计数式**的（多个拖动会话可共存），所以每个会话各自持一个
     标记：只有自己挂起过才解挂，不会把别人的挂起提前抵消（那种情况会让整个
     桌面层的穿透命中停止刷新）。 */
  const hitHolds = useRef({ ball: false, pull: false });
  const holdHit = useCallback((key: "ball" | "pull") => {
    if (hitHolds.current[key]) return;
    hitHolds.current[key] = true;
    suspendHitRects();
  }, []);
  const releaseHit = useCallback((key: "ball" | "pull") => {
    if (!hitHolds.current[key]) return;
    hitHolds.current[key] = false;
    resumeHitRects();
  }, []);
  useEffect(
    () => () => {
      releaseHit("ball");
      releaseHit("pull");
    },
    [releaseHit]
  );

  /** 任意拖动会话进行中：期间不许“指针离开就合上”。 */
  const dragging = useRef(false);
  /** 拖出落点选择（对话框）期间保持展开：对话框盖住球，指针判定不到环绕面。 */
  const holdOpen = useRef(false);

  /* 固定与临时打开取或：固定是配置（重启仍在），临时打开只是这一次。 */
  const pinned = config.pinnedOpen;
  const open = pinned || transientOpen;

  /* ══════════ 几何：球心 + 静止扇排 ══════════ */

  /* 拖动球期间只写本地草稿（球心布局坐标）——逐帧落盘会连带 SQLite 镜像与
     跨窗广播。草稿也按帧合并：pointermove 速率与刷新率无关。 */
  const [posDraft, setPosDraft] = useState<{ cx: number; cy: number } | null>(null);
  /* 展开面板的「钉住」：合上环绕 / 点外面都不收，只有 ✕ / Esc / 移回画布收。
     声明在 closeOrbit 之前——合上路径要按它分流（TDZ）。 */
  const [panelPinned, setPanelPinned] = useState(false);

  /* ══════════ 成员 ══════════ */

  /* 其它视图的布局在 localStorage 里，本窗口的内存态只有活动视图。全局作用域
     下别的窗口改了某个视图的布局（storage 事件）时重读一次，免得卡片停在
     一个已经不存在的实例上。 */
  const [externalRev, setExternalRev] = useState(0);
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (!e.key || e.key.startsWith(screenWidgetsKeyPrefix(screenId))) setExternalRev((v) => v + 1);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [screenId]);

  /* 全局环绕的实例池：当前视图用内存态，其它视图读持久化快照。跟随视图模式
     就是当前视图这一份——两种作用域只在「从哪取实例」上有差别。 */
  const scopeInstances = useMemo(() => {
    /* layoutRev / externalRev 只作为「其它视图布局变了」的重取信号，
       不参与取值本身。 */
    void layoutRev;
    void externalRev;
    return shelfScopeInstances({ scope: config.scope }, views, activeView, instances);
  }, [config.scope, views, activeView, instances, layoutRev, externalRev]);

  const byId = useMemo(() => new Map(scopeInstances.map((i) => [i.id, i])), [scopeInstances]);

  /* 显示名统一下发：球上的计数、卡片、展开面板三处共用一份，避免逐卡订阅
     `instances`（成员多时那是 N 次全表扫描）。 */
  const memberNames = useMemo(() => {
    const ids: string[] = [];
    for (const m of config.members) if (byId.has(m.instanceId)) ids.push(m.instanceId);
    return widgetDisplayNameMap(ids, scopeInstances, tr);
  }, [config.members, byId, scopeInstances, tr]);

  /* 只把**有实例**的成员放上扇面：实例没了的成员在画布上也渲染不出来，
     留在扇里就是一张点不动的空卡（store 侧的 reconcile 会把它剔掉）。 */
  const items = useMemo<OrbitItem[]>(() => {
    const out: OrbitItem[] = [];
    for (const m of config.members) {
      const inst = byId.get(m.instanceId);
      if (!inst) continue;
      out.push({
        id: inst.id,
        name: memberNames.get(inst.id) ?? inst.id,
        type: inst.type,
        Icon: getWidgetMeta(inst.type)?.icon ?? PanelRight
      });
    }
    return out;
  }, [config.members, byId, memberNames]);

  const ids = useMemo(() => items.map((i) => i.id), [items]);

  /* 静止扇排几何：`count` 必须与**渲染出来的卡**同口径（F5-12）。此前取
     `config.members.length`，而 items 只收「有实例」的成员——成员表里有死成员
     （实例已删 / 跨窗被替换，store 的 reconcile 还没跑到）时，扇面末尾会留出
     空槽、半径按多出来的卡放大，整排偏一侧。改成 items.length 后槽数与卡数
     恒等，对账丢了实例也只是少一张卡，扇面不歪。 */
  const layout = useMemo<FanLayout & { bx: number; by: number }>(() => {
    const bx = posDraft ? posDraft.cx : clampShelfPos(config.x) * vp.w;
    const by = posDraft ? posDraft.cy : clampShelfPos(config.y) * vp.h;
    return {
      ...fanLayout({
        viewportW: vp.w,
        viewportH: vp.h,
        bx,
        by,
        radius: config.radius,
        cardW,
        cardH,
        count: items.length,
        bottomInset: inset
      }),
      bx,
      by
    };
  }, [vp.w, vp.h, posDraft, config.x, config.y, config.radius, items.length, cardW, cardH, inset]);

  /* ══════════ 静止扇排引擎 ══════════ */

  const engine = useRef<Engine>({ raf: 0, phase: "idle", t0: 0, destroyed: false });

  /* 卡片是否挂着：弹开时立刻挂上（第一帧还没跑，卡要先在 DOM 里），
     收起动画跑完才卸载——迷你卡有定时器，不能长期空转。 */
  const [mounted, setMounted] = useState(open);
  const mountedRef = useRef(mounted);
  mountedRef.current = mounted;

  const latest = useRef<Latest>({ open: false, ids: [], layout, cardW, cardH });
  latest.current = { open, ids, layout, cardW, cardH };

  const writeSettled = useCallback(() => {
    const cfg = latest.current;
    cfg.ids.forEach((id, i) => {
      const el = cardRefs.current.get(id);
      if (el) settleCard(el, cfg, i);
    });
  }, []);

  const frameRef = useRef<(now: number) => void>(() => {});
  /* 减少动态：逐帧调 matchMedia 会每帧新建对象，这里缓存一份。 */
  const reduced = useRef(prefersReducedMotion());

  const wake = useCallback(() => {
    const st = engine.current;
    if (st.raf || st.destroyed) return;
    st.raf = requestAnimationFrame((t) => frameRef.current(t));
  }, []);

  /**
   * 出场 / 收起：时间驱动的两段动画，跑完即停（没有常转循环）。
   * 出场沿「球心 → 槽位」的卷曲弧线插值；收起反向吸回球心。
   */
  const frame = useCallback(
    (now: number) => {
      const st = engine.current;
      st.raf = 0;
      if (st.destroyed || document.hidden) return;
      const cfg = latest.current;
      const els: HTMLDivElement[] = [];
      cfg.ids.forEach((id) => {
        const el = cardRefs.current.get(id);
        if (el) els.push(el);
      });
      if (st.phase === "settled" || st.phase === "idle" || !els.length) return;

      const opening = st.phase === "opening";
      const dur = opening ? ENTER_MS : CLOSE_MS;
      const n = els.length;
      /* 出场由近及远绽开；收起反向（离球最远的先回）。 */
      const dir = normAngPi(cfg.layout.facing) > 0 ? -1 : 1;
      const curl = cfg.layout.isGrid ? ENTER_CURL_GRID : ENTER_CURL;
      let done = true;
      els.forEach((el, i) => {
        const s = cfg.layout.slots[i];
        if (!s) return;
        const stagger = opening ? Math.abs(i - (n - 1) / 2) * ENTER_STAGGER_MS : (n - 1 - i) * CLOSE_STAGGER_MS;
        const p = clamp((now - st.t0 - stagger) / dur, 0, 1);
        if (p < 1) done = false;
        const R = Math.hypot(s.x - cfg.layout.bx, s.y - cfg.layout.by);
        const thS = Math.atan2(s.y - cfg.layout.by, s.x - cfg.layout.bx);
        let x: number, y: number, scale: number, opacity: number;
        if (opening) {
          const e = 1 - Math.pow(1 - p, 3);
          const th = thS + dir * (1 - e) * curl;
          const r = R * e;
          x = cfg.layout.bx + Math.cos(th) * r;
          y = cfg.layout.by + Math.sin(th) * r;
          scale = cfg.layout.scale * (0.3 + 0.7 * e);
          opacity = e;
        } else {
          const q = p * p;
          x = cfg.layout.bx + (s.x - cfg.layout.bx) * (1 - q);
          y = cfg.layout.by + (s.y - cfg.layout.by) * (1 - q);
          scale = cfg.layout.scale * (1 - 0.72 * q);
          opacity = 1 - q;
        }
        el.style.transform = `translate3d(${(x - cfg.cardW / 2).toFixed(2)}px, ${(y - cfg.cardH / 2).toFixed(2)}px, 0) scale(${scale.toFixed(3)})`;
        el.style.opacity = opacity.toFixed(3);
      });
      if (done) {
        if (opening) {
          writeSettled();
          st.phase = "settled";
        } else {
          st.phase = "idle";
          if (mountedRef.current) setMounted(false);
        }
        return;
      }
      st.raf = requestAnimationFrame((t) => frameRef.current(t));
    },
    [writeSettled]
  );
  frameRef.current = frame;

  /* 减少动态开关变化时立刻重算（出场直接落位），不必等到下一次交互。 */
  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    if (!mq) return;
    const sync = () => {
      reduced.current = mq.matches;
      const st = engine.current;
      if (st.phase === "opening") {
        if (reduced.current) {
          st.phase = "settled";
          writeSettled();
        }
      }
    };
    sync();
    mq.addEventListener?.("change", sync);
    return () => mq.removeEventListener?.("change", sync);
  }, [writeSettled]);

  /* 弹开：先挂 DOM，下一轮再起出场动画；收起：跑完吸回动画才卸载。 */
  useLayoutEffect(() => {
    const st = engine.current;
    if (open) {
      if (!mounted) {
        setMounted(true);
        return;
      }
      st.t0 = performance.now();
      if (reduced.current) {
        st.phase = "settled";
        writeSettled();
      } else {
        st.phase = "opening";
        wake();
      }
      return;
    }
    if (mounted) {
      st.t0 = performance.now();
      if (reduced.current) {
        st.phase = "idle";
        setMounted(false);
      } else {
        st.phase = "closing";
        wake();
      }
    } else {
      st.phase = "idle";
    }
  }, [open, mounted, wake, writeSettled]);

  /* 位置 / 尺寸 / 成员一变就重摆：已落位的卡直接写新槽位（拖球时扇面跟手），
     出场 / 收起中则交给下一帧（动画自然用新槽位）。新卡片是全新 DOM、没有
     transform——不补一帧就会停在容器左上角。 */
  useLayoutEffect(() => {
    if (!mounted) return;
    const st = engine.current;
    if (st.phase === "settled") writeSettled();
    else wake();
  }, [mounted, ids, layout, cardW, cardH, writeSettled, wake]);

  useEffect(() => {
    const st = engine.current;
    st.destroyed = false;
    return () => {
      st.destroyed = true;
      if (st.raf) cancelAnimationFrame(st.raf);
      st.raf = 0;
    };
  }, []);

  useEffect(() => {
    const onVisibility = () => {
      if (!document.hidden) wake();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [wake]);

  /* ══════════ 开 / 合 ══════════ */

  /** 环绕自己的一切「合上」路径（球单击 / 指针离开 / 点外面）都经这里：
   *  钉住的面板不受牵连。 */
  const closeTransient = useCallback(() => {
    if (panelPinned) useWidgetUIStore.setState({ shelfOpen: false });
    else setShelfOpen(false);
  }, [panelPinned]);

  /* 开 / 合统一走 useHoverIntent：停留 80ms 弹开、面外 300ms 收起；
     计时器卫生、指针 containment 与「拖拽 / 按住时不收」的兜底只写一份。 */
  const hoverIntent = useHoverIntent({
    openAfterMs: HOVER_OPEN_MS,
    graceMs: HOVER_CLOSE_MS,
    restartClose: false,
    canOpen: () => config.trigger === "hover" && !config.pinnedOpen && !useWidgetUIStore.getState().shelfOpen,
    onOpen: () => setShelfOpen(true),
    onClose: () => closeTransient(),
    holdOpen: () => dragging.current || holdOpen.current
  });

  /** 合上环绕：固定的先取消固定，否则下次一开又是常驻。
   *  钉住的面板例外——它只有在 ✕ / Esc / 移回画布 / 取消钉住时才收，
   *  所以这里绕过 `setShelfOpen`（它会连带清掉展开成员），只合环绕。 */
  const closeOrbit = useCallback(() => {
    hoverIntent.cancel();
    if (config.pinnedOpen) setShelf({ pinnedOpen: false });
    if (panelPinned) useWidgetUIStore.setState({ shelfOpen: false });
    else setShelfOpen(false);
  }, [hoverIntent, config.pinnedOpen, panelPinned, setShelf]);

  /** 球的单击：单击模式 = 开 / 合；悬停模式 = 钉住 / 取消钉住。 */
  const toggleByClick = useCallback(() => {
    if (config.trigger === "click") {
      if (open) closeOrbit();
      else setShelfOpen(true);
      return;
    }
    if (config.pinnedOpen) {
      /* 取消钉住后保持“这一次开着”，指针离开时才合上——否则点击的瞬间
         环绕就消失，手感像“点坏了”。 */
      setShelf({ pinnedOpen: false });
      setShelfOpen(true);
      pushAppToast(tr("已取消钉住"), "", "info");
      return;
    }
    setShelf({ pinnedOpen: true });
    setShelfOpen(true);
    pushAppToast(tr("已钉住：环绕常驻展开"), "", "info");
  }, [closeOrbit, config.pinnedOpen, config.trigger, open, setShelf, tr]);

  /** 指针在环绕面上：（悬停模式）延迟弹开。 */
  const onSurfaceEnter = useCallback(() => {
    hoverIntent.cancelClose();
    if (config.trigger !== "hover" || config.pinnedOpen) return;
    if (useWidgetUIStore.getState().shelfOpen) return;
    hoverIntent.armOpen();
  }, [config.pinnedOpen, config.trigger, hoverIntent]);

  const onSurfaceLeave = useCallback(() => {
    hoverIntent.cancelOpen();
  }, [hoverIntent]);

  /* 合上只认**这一条**路径：窗口级 pointermove 判定「指针还在不在环绕面上」。
     以前用 enter/leave 计数，卡片被拖走或卸载时 leave 永远不来，计数卡在 1，
     环绕再也合不上（实机“卡住 / 悬停没反应”的主因）。 */
  useHoverContainment(hoverIntent, {
    enabled: open && !pinned,
    contains: (target) => {
      const el = target as Element | null;
      return !!el?.closest?.(SURFACE_SELECTOR) || !!el?.closest?.("#panel");
    },
    holdOpen: () => dragging.current || holdOpen.current
  });

  /** 未固定时：点外面合上（钉住的面板不受牵连）。 */
  useEffect(() => {
    if (!open || pinned) return;
    const onDown = (e: PointerEvent) => {
      if (dragging.current || holdOpen.current) return;
      const el = e.target as Element | null;
      if (el?.closest?.(SURFACE_SELECTOR) || el?.closest?.("#panel")) return;
      closeTransient();
    };
    window.addEventListener("pointerdown", onDown, true);
    return () => window.removeEventListener("pointerdown", onDown, true);
  }, [open, pinned, closeTransient]);

  /* F5-02：钉住的面板在**环绕已合上**之后是唯一存活的表面，但窗级 Esc 适配器
     （`collapseShelfOnEscape`）的首行是「!shelfOpen && !pinned → return false」，
     Esc 因此直接从面板上滑过去，落到「退编辑模式」——本文件注释承诺的
     「✕ / Esc / 移回画布收」里 Esc 这一条在钉住态失效。
     这一条把会话出口补回面板自己身上：面板在场时在**捕获阶段**接管 Esc
     （先于 WidgetCanvas 的冒泡监听），只收面板、不吃别的层：先取消钉住再清
     展开成员（与 ✕ 同语义），并 stopPropagation 让同一次 Esc 不再顺带退编辑模式。
     IME 组合期不接管（中文输入法用 Esc 取消候选词）。
     「点外面」不在此列：钉住态根节点刻意不带 `is-modal`（否则整视口可交互会
     把桌面盖死），外点穿到桌面本就是设计口径，见渲染处注释。 */
  useEffect(() => {
    if (!detailId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing || e.defaultPrevented) return;
      /* 环绕仍开着时交给窗级适配器走既有分层（它先收详情页、再收抽屉）；
         这里只补「环绕已合、面板独自常驻」这一段。 */
      if (open) return;
      /* 其它层正在进行的拖动会话（如 dock 磁贴排序）优先消费 Esc。 */
      if (useWidgetStore.getState().dockDrag) return;
      e.preventDefault();
      e.stopPropagation();
      setPanelPinned(false);
      setShelfExpandedMember(null);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [detailId, open]);

  /* ══════════ 拖球 = 移动球心 ══════════ */

  const [posMoving, setPosMoving] = useState(false);
  const ballDrag = useRef<{ z: number; startX: number; startY: number; cx: number; cy: number } | null>(null);
  /** 本次按下是否真的拖过：拖过就不算单击（指针弹起后 click 事件还会再来一次）。 */
  const ballMoved = useRef(false);
  const ballValue = useRef({ cx: 0, cy: 0 });
  const ballRaf = useRef(0);

  /* 球贴底时只避让**真实存在**的任务栏：画布的 bottomInset 含「检测不到任务栏
     时的 52px 兜底 + 16px 呼吸」，那是给卡片扇排留的。球是浮动的，自动隐藏 /
     竖排任务栏时凭空少掉 68px，用户就永远贴不到屏幕底边。 */
  const ballInset = useMemo(() => {
    const taskbar =
      typeof window !== "undefined" && window.screen
        ? Math.max(0, window.screen.height - window.screen.availHeight)
        : 0;
    return Math.min(inset, taskbar / (vp.scale > 0 ? vp.scale : 1));
  }, [inset, vp.scale]);

  const ballBounds = useMemo(() => {
    /* 球心可以贴到屏幕边（0 留白），底部仍让开真实任务栏——球边沿与屏边相切
       就是用户能拖到的“最边上”。 */
    const half = ball / 2;
    return {
      minX: half,
      maxX: Math.max(half, vp.w - half),
      minY: half,
      maxY: Math.max(half, vp.h - ballInset - half)
    };
  }, [vp.w, vp.h, ball, ballInset]);

  const onBallDown = (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    try {
      e.currentTarget.setPointerCapture?.(e.pointerId);
    } catch {
      /* 合成事件 / 非指针环境：不影响窗口级监听的常规路径。 */
    }
    /* z 用**实测渲染比例**（视觉视口 ÷ 根节点布局宽），不用 --ui-zoom 名义值：
       后者与真实渲染不一致时，指针位移会被除错一次——球在右/下侧永远差一截，
       而左/上侧因为钳到 0 看起来“还能贴边”。 */
    const z = vp.scale > 0 ? vp.scale : uiZoom();
    ballDrag.current = { z, startX: e.clientX / z, startY: e.clientY / z, cx: layout.bx, cy: layout.by };
    ballValue.current = { cx: layout.bx, cy: layout.by };
    ballMoved.current = false;
    if (ballRaf.current) {
      cancelAnimationFrame(ballRaf.current);
      ballRaf.current = 0;
    }
    holdHit("ball");
    dragging.current = true;
    setPosMoving(true);
  };

  const onBallMove = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const s = ballDrag.current;
    if (!s) return;
    const dx = e.clientX / s.z - s.startX;
    const dy = e.clientY / s.z - s.startY;
    if (!ballMoved.current) {
      if (Math.hypot(dx, dy) < BALL_THRESHOLD) return;
      ballMoved.current = true;
    }
    /* 指针贴到视觉视口的最边上一格时直接吸附到钳制边：部分环境下最后一两个
       像素的 clientX 到不了（指针中心被任务栏/屏幕边界吃掉），留 1–2px 的缝
       会让“贴边”永远差一点点。 */
    const visual = visualSize();
    const nearRight = e.clientX >= visual.w - EDGE_SNAP_PX;
    const nearBottom = e.clientY >= visual.h - EDGE_SNAP_PX;
    ballValue.current = {
      cx: nearRight ? ballBounds.maxX : clamp(s.cx + dx, ballBounds.minX, ballBounds.maxX),
      cy: nearBottom ? ballBounds.maxY : clamp(s.cy + dy, ballBounds.minY, ballBounds.maxY)
    };
    if (ballRaf.current) return;
    ballRaf.current = requestAnimationFrame(() => {
      ballRaf.current = 0;
      if (ballDrag.current) setPosDraft(ballValue.current);
    });
  };

  const onBallUp = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const s = ballDrag.current;
    ballDrag.current = null;
    if (ballRaf.current) {
      cancelAnimationFrame(ballRaf.current);
      ballRaf.current = 0;
    }
    setPosDraft(null);
    setPosMoving(false);
    dragging.current = false;
    releaseHit("ball");
    if (!s || !ballMoved.current || e.type === "pointercancel") return;
    /* 落盘用**钳过的球心**：与布局同口径，来回拖不会漂。 */
    setShelf(anchorFromCenter(vp.w, vp.h, ballValue.current.cx, ballValue.current.cy));
  };

  const onBallKey = (dx: number, dy: number) =>
    setShelf(
      anchorFromCenter(
        vp.w,
        vp.h,
        clamp(layout.bx + dx, ballBounds.minX, ballBounds.maxX),
        clamp(layout.by + dy, ballBounds.minY, ballBounds.maxY)
      )
    );

  /* ══════════ 卡片：单击展开 / 左键拖到桌面 ══════════ */

  const [pulling, setPulling] = useState<{ id: string; x: number; y: number } | null>(null);
  const pullRef = useRef<{
    id: string;
    z: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    active: boolean;
  } | null>(null);
  const pullPos = useRef({ x: 0, y: 0 });
  const pullRaf = useRef(0);
  /** 拖动松手后紧跟的那次 click 不能当成「展开」。 */
  const suppressClick = useRef(false);

  /* P1-09（侧栏拖动泄漏）：拖动会话只在卡片自己的 pointerup / pointercancel 里
     收尾。指针被卡片 capture 后按 Esc（或跨窗关掉悬浮球）会先收起环绕、260ms
     后把卡片整批卸载——`pullRef` / `pulling` / `pullRaf` / `dragging` /
     `holdOpen` 与「命中矩形挂起」计数全部留在原处：下次打开时幽灵卡先画在旧
     坐标，命中表又因挂起计数 >0 永不刷新（移动过的组件点不到、老位置吃点）。
     收尾不能挂卡片的 `onLostPointerCapture`：那时节点已脱离文档树，React 的
     根容器委托收不到（同 DockTiles 的 document 级原生监听注释）。所以挂在
     「会话结束」这件事本身：环绕合上 / 悬浮球被关掉。 */
  useEffect(() => {
    if (open && config.enabled) return;
    pullRef.current = null;
    if (pullRaf.current) {
      cancelAnimationFrame(pullRaf.current);
      pullRaf.current = 0;
    }
    setPulling(null);
    releaseHit("pull");
    dragging.current = false;
    holdOpen.current = false;
  }, [open, config.enabled, releaseHit]);

  const onCardPointerDown = (e: ReactPointerEvent<HTMLDivElement>, item: OrbitItem) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    const el = e.currentTarget;
    try {
      el.setPointerCapture?.(e.pointerId);
    } catch {
      /* 合成事件 / 非指针环境：不影响常规路径。 */
    }
    /* 卡片当前的**视觉**中心 → 布局坐标：松手时用「离原点多远」判“放回扇面”。 */
    const r = toLayoutRect(el.getBoundingClientRect());
    const start = toLayout({ x: e.clientX, y: e.clientY });
    pullRef.current = {
      id: item.id,
      z: uiZoom(),
      startX: start.x,
      startY: start.y,
      originX: r.x + r.w / 2,
      originY: r.y + r.h / 2,
      active: false
    };
    pullPos.current = start;
  };

  const onCardPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const pull = pullRef.current;
    if (!pull) return;
    const px = e.clientX / pull.z;
    const py = e.clientY / pull.z;
    if (!pull.active) {
      if (Math.hypot(px - pull.startX, py - pull.startY) < PULL_THRESHOLD) return;
      pull.active = true;
      holdHit("pull");
      dragging.current = true;
    }
    pullPos.current = { x: px, y: py };
    if (pullRaf.current) return;
    pullRaf.current = requestAnimationFrame(() => {
      pullRaf.current = 0;
      const p = pullRef.current;
      if (p?.active) setPulling({ id: p.id, x: pullPos.current.x, y: pullPos.current.y });
    });
  };

  const onCardPointerUp = (e: ReactPointerEvent<HTMLDivElement>, item: OrbitItem) => {
    const pull = pullRef.current;
    pullRef.current = null;
    if (pullRaf.current) {
      cancelAnimationFrame(pullRaf.current);
      pullRaf.current = 0;
    }
    setPulling(null);
    if (!pull) return;
    /* FC-04：pointercancel 不是单击——Alt-Tab / UAC / 系统夺走指针 / 触屏与
       笔的滑出取消都会走到这里，此前与 pointerup 共用分支，未拖动时无条件
       openMember，凭空展开成员面板（并改命中矩形与层级）。取消手势只做上面
       的收尾（清 pull 会话与逐帧 rAF），不进入单击 / 搬出分支。口径与同文件
       其它路径一致。 */
    if (e.type === "pointercancel") {
      if (pull.active) {
        dragging.current = false;
        releaseHit("pull");
        /* 卡片回槽位（引擎一帧重写 transform；停摆时 wake 点火）。 */
        wake();
      }
      return;
    }
    if (!pull.active) {
      /* 没拖动 = 单击：展开成正常大小的组件。 */
      openMember(item.id);
      return;
    }
    dragging.current = false;
    releaseHit("pull");
    suppressClick.current = true;
    window.setTimeout(() => {
      suppressClick.current = false;
    }, 0);

    const px = e.clientX / pull.z;
    const py = e.clientY / pull.z;
    /* 松手在原点附近（手抖）或落回球上 = 放回扇面，不搬走。 */
    const nearOrigin = Math.hypot(px - pull.originX, py - pull.originY) < Math.max(cardW, cardH) * 0.5;
    const overBall = Math.hypot(px - layout.bx, py - layout.by) < ball / 2 + 20;
    if (nearOrigin || overBall) {
      wake();
      return;
    }
    chooseMoveOut(item, { x: px - cardW / 2, y: py - cardH / 2 });
  };

  /* ══════════ 展开面板（就地放大成正常组件，常驻直到用户收起） ══════════ */

  const [expandAt, setExpandAt] = useState<{ cx: number; cy: number } | null>(null);
  const [pickerAnchor, setPickerAnchor] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const [cfgTarget, setCfgTarget] = useState<{ id: string; anchor: PopoverAnchor } | null>(null);
  const [announce, setAnnounce] = useState("");

  /** 单击卡片 / 菜单「展开」：以卡片当前所在位置为中心铺开。 */
  const openMember = useCallback(
    (id: string) => {
      if (suppressClick.current) return;
      setPanelPinned(false);
      const el = cardRefs.current.get(id);
      const r = el ? toLayoutRect(el.getBoundingClientRect()) : null;
      setExpandAt(r && r.w > 0 ? { cx: r.x + r.w / 2, cy: r.y + r.h / 2 } : { cx: layout.bx, cy: layout.by });
      setShelfExpandedMember(id);
    },
    [layout.bx, layout.by]
  );

  /* 展开的主人没了（实例被删 / 切视图 / 跨窗替换）：退回环绕，别停在空白面板。 */
  useEffect(() => {
    if (detailId && !byId.has(detailId)) setShelfExpandedMember(null);
  }, [detailId, byId]);
  useEffect(() => {
    if (!detailId) setExpandAt(null);
  }, [detailId]);

  /* 合上时把展开态一并收掉（钉住的面板除外——它要能在环绕收起后独自常驻）：
     否则下次一开就是开着面板的形态。 */
  useEffect(() => {
    if (open) return;
    if (!panelPinned) setShelfExpandedMember(null);
    setPickerAnchor(null);
    setCfgTarget(null);
  }, [open, panelPinned]);

  /* ══════════ 移回画布 + 撤销 ══════════ */

  const moveOut = useCallback(
    (id: string, at?: { x: number; y: number }, target: "origin" | "active" = "origin") => {
      const st = useWidgetStore.getState();
      const index = st.shelf.members.findIndex((m) => m.instanceId === id);
      if (index < 0) return;
      const member = st.shelf.members[index];
      const memberView = member.view ?? st.activeView;
      const crossView = memberView !== st.activeView;
      const toActive = crossView && target === "active";
      const inst = crossView ? undefined : st.instances.find((i) => i.id === id);
      const origin = inst ? { x: inst.x, y: inst.y } : null;
      setPanelPinned(false);
      setShelfExpandedMember(null);
      st.moveShelfMemberToCanvas(id, { target: toActive ? "active" : "origin", at: toActive ? at : undefined });
      if (toActive) {
        pushAppToast(tr("已移到当前视图"), "", "info");
        return;
      }
      /* 先回画布（负责移出成员表 + 找合法落点 + 落盘），再覆写坐标到松手处。
         别的视图的成员不能落到当前画布上——它回自己的视图，落点由该视图
         的空闲区决定，也不提供「撤销改几何」（本窗没有它的内存态）。 */
      if (at && !crossView) useWidgetStore.getState().updateWidget(id, at);
      if (crossView) {
        pushAppToast(tr("已移回原视图"), "", "info");
        return;
      }
      pushAppToast(tr("已移回画布"), "", "info", {
        action: {
          label: tr("撤销"),
          run: () => {
            const s = useWidgetStore.getState();
            s.addShelfMember(id, index);
            if (origin) s.updateWidget(id, origin);
          }
        }
      });
    },
    [tr]
  );

  /** 拖出去的落点：成员属于别的视图时先让用户选「原视图 / 当前视图」。
   *  同视图没有可选项，直接沿用原路径。 */
  const chooseMoveOut = useCallback(
    (item: OrbitItem, at: { x: number; y: number }) => {
      const st = useWidgetStore.getState();
      const member = st.shelf.members.find((m) => m.instanceId === item.id);
      const memberView = member?.view ?? st.activeView;
      if (!member || memberView === st.activeView) {
        moveOut(item.id, at);
        return;
      }
      const viewName = st.views.find((v) => v.id === memberView)?.name ?? memberView;
      const activeName = st.views.find((v) => v.id === st.activeView)?.name ?? tr("当前视图");
      /* 选择期间别让「指针离开环绕面」把扇面合上：对话框盖住了球，指针判定
         不到环绕面，300ms 后环绕会消失，选完再看就只剩空桌面。 */
      holdOpen.current = true;
      void choiceDialog({
        title: tr("放到哪个视图？"),
        message: tr("{name} 属于「{view}」视图。拖到桌面时放到哪里？", { name: item.name, view: viewName }),
        choices: [
          { label: tr("放到当前视图（{name}）", { name: activeName }), value: "active" },
          { label: tr("移回原视图（{name}）", { name: viewName }), value: "origin" }
        ]
      }).then((choice) => {
        holdOpen.current = false;
        if (choice === "active") moveOut(item.id, at, "active");
        else if (choice === "origin") moveOut(item.id, at);
        else wake();
      });
    },
    [moveOut, tr, wake]
  );

  /* ══ 弹层 / 焦点 ══ */

  const focusMember = useCallback((id: string) => {
    const el = cardRefs.current.get(id)?.querySelector<HTMLElement>("[data-shelf-member]");
    el?.focus({ preventScroll: true });
  }, []);

  /* 展开面板关掉后把焦点还给那张卡（键盘用户不该掉回文档头）。环绕已合上
     （钉住面板独自常驻）时卡片不在 DOM——没有可还的焦点，静默跳过。 */
  const lastExpanded = useRef<string | null>(null);
  useEffect(() => {
    const prev = lastExpanded.current;
    lastExpanded.current = detailId;
    if (!prev || detailId) return;
    const raf = requestAnimationFrame(() => focusMember(prev));
    return () => cancelAnimationFrame(raf);
  }, [detailId, focusMember]);

  const openPicker = useCallback((anchor: { x: number; y: number; w: number; h: number }) => {
    setPickerAnchor(anchor);
  }, []);

  /* 首次开启且成员为空：提示一次「要把桌面上的组件收进来吗」。 */
  const promptedRef = useRef(false);
  const prevEnabled = useRef(config.enabled);
  useEffect(() => {
    const wasEnabled = prevEnabled.current;
    prevEnabled.current = config.enabled;
    if (!config.enabled || wasEnabled || promptedRef.current) return;
    promptedRef.current = true;
    if (config.members.length > 0) return;
    const candidates = instances.filter((i) => !i.groupId && canEnterShelf(getWidgetMeta(i.type)));
    if (candidates.length === 0) return;
    void choiceDialog({
      title: tr("悬浮球已开启"),
      message: tr("要把桌面上的组件收进来吗？收进来的组件会从画布移到悬浮球里，随时可以移回。"),
      choices: [
        { label: tr("全部收进来"), value: "all" },
        { label: tr("保持现状"), value: "keep" }
      ],
      cancelLabel: tr("保持现状")
    }).then((choice) => {
      if (choice !== "all") return;
      const add = useWidgetStore.getState().addShelfMember;
      for (const inst of candidates) add(inst.id);
    });
    // 只在开启的那一刻判定一次；成员/实例后续变化不再重复弹窗。
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 同上
  }, [config.enabled]);

  /* 关掉时把「临时弹开」与展开一并收掉：ShelfShell 常驻（enabled=false 只是
     return null），瞬态留在 ui-store 里的话，下次一开就是弹着的状态。 */
  useEffect(() => {
    if (config.enabled) return;
    const s = useWidgetUIStore.getState();
    if (s.shelfOpen || s.shelfExpandedMember) setShelfOpen(false);
  }, [config.enabled]);

  /* 几何变化后主动请求重采命中矩形（变换不会触发 MutationObserver 的常规路径）。 */
  useLayoutEffect(() => {
    if (!open) return;
    window.dispatchEvent(new Event("vela:hit-rects-dirty"));
  }, [open, layout]);

  /* 键盘 Alt+↑/↓：在环绕里调整顺序（焦点跟着走）。 */
  const reorderTo = useCallback(
    (id: string, to: number) => {
      const list = useWidgetStore.getState().shelf.members;
      if (to < 0 || to >= list.length) return;
      useWidgetStore.getState().moveShelfMember(id, to);
      setAnnounce(tr("已移到第 {n} 位").replace("{n}", String(to + 1)));
      requestAnimationFrame(() => focusMember(id));
    },
    [focusMember, tr]
  );

  /* ══════════ 右键菜单 ══════════ */

  const onCardMenu = useCallback(
    (
      e: { clientX: number; clientY: number; preventDefault(): void; stopPropagation(): void },
      item: OrbitItem,
      index: number
    ) => {
      const store = useWidgetStore.getState();
      const member = store.shelf.members.find((m) => m.instanceId === item.id);
      /* 别的视图的成员：配置弹层的实例级行（名称 / 透明度 / 穿透）与删除都
         只处理活动视图的内存态（会静默失败），这里只保留本窗能真正执行的项；
         要配置、改名或删除请到它自己的视图操作。 */
      const crossView = (member?.view ?? store.activeView) !== store.activeView;
      const moveBy = (delta: number) => {
        const s = useWidgetStore.getState();
        const at = s.shelf.members.findIndex((m) => m.instanceId === item.id);
        if (at < 0) return;
        s.moveShelfMember(item.id, at + delta);
      };
      /* 锚点契约（WidgetConfigPopover.PopoverAnchor）是**布局单位**，而指针
         clientX/Y 是视觉坐标——除回 uiZoom 再交给弹层（与 DockTile 的右键
         配置同一范式）。不除会在 125% 下把弹层吹到指针右下方约 1/4 屏处。 */
      const point = toLayout({ x: e.clientX, y: e.clientY });
      const anchor = { x: point.x, y: point.y, w: 0, h: 0 };
      openContextMenu(e, [
        { label: tr("展开"), icon: <PanelRight size={15} />, onSelect: () => openMember(item.id) },
        ...(crossView
          ? []
          : [
              {
                label: tr("组件配置"),
                icon: <Settings size={15} />,
                onSelect: () => setCfgTarget({ id: item.id, anchor })
              }
            ]),
        { type: "separator" as const },
        ...(crossView
          ? [
              {
                label: tr("移到当前视图"),
                icon: <PanelRight size={15} />,
                onSelect: () => moveOut(item.id, undefined, "active")
              },
              {
                label: tr("移回原视图"),
                icon: <CornerUpLeft size={15} />,
                onSelect: () => moveOut(item.id)
              }
            ]
          : [{ label: tr("移回画布"), icon: <CornerUpLeft size={15} />, onSelect: () => moveOut(item.id) }]),
        ...(crossView
          ? []
          : [
              { label: tr("重命名"), icon: <Type size={15} />, onSelect: () => void promptRenameInstance(item.id, tr) }
            ]),
        { label: tr("上移"), icon: <ArrowUp size={15} />, disabled: index === 0, onSelect: () => moveBy(-1) },
        {
          label: tr("下移"),
          icon: <ArrowDown size={15} />,
          disabled: index === ids.length - 1,
          onSelect: () => moveBy(1)
        },
        ...(crossView
          ? []
          : [
              { type: "separator" as const },
              {
                label: tr("删除小组件"),
                icon: <Trash2 size={15} />,
                danger: true,
                onSelect: () => store.removeWidgetsAnimated([item.id])
              }
            ])
      ]);
    },
    [ids.length, moveOut, openMember, tr]
  );

  /* 球的右键：环绕自己的动作（添加 / 固定 / 设置 / 开合）。 */
  const onShellMenu = (e: { clientX: number; clientY: number; preventDefault(): void; stopPropagation(): void }) => {
    openContextMenu(e, [
      {
        label: tr("添加小组件"),
        icon: <Plus size={15} />,
        onSelect: () => openPicker({ x: e.clientX, y: e.clientY, w: 0, h: 0 })
      },
      { type: "separator" },
      {
        label: config.pinnedOpen ? tr("取消固定") : tr("固定弹开"),
        icon: <Orbit size={15} />,
        onSelect: () => {
          setShelf({ pinnedOpen: !config.pinnedOpen });
          if (!config.pinnedOpen) setShelfOpen(true);
        }
      },
      { label: tr("悬浮球设置"), icon: <Settings2 size={15} />, onSelect: () => openSettingsPageTo("shelf") },
      {
        label: open ? tr("合上环绕") : tr("弹开环绕"),
        icon: <Orbit size={15} />,
        onSelect: open ? closeOrbit : () => setShelfOpen(true)
      }
    ]);
  };

  /* ══════════ 渲染 ══════════ */

  const detail = cfgTarget ? byId.get(cfgTarget.id) : undefined;

  if (!config.enabled) return null;

  return (
    <div
      ref={rootRef}
      /* `is-modal` 是穿透契约（useClickThrough.OVERLAY_SELECTOR）：只在
         「弹开且未固定」时带——那时外面点一下要能合上；固定态不能带，合着也
         不能带（合着时整视口可交互 = 桌面图标与其它小组件全部点不动）。
         根节点铺满视口但 `pointer-events: none`，可交互的是球 / 卡片 / 面板。 */
      className={`widget-shelf${open ? " is-open" : " is-collapsed"}${
        pinned ? " is-pinned" : open ? " is-modal" : ""
      }${detailId ? " has-expanded" : ""}${posMoving ? " is-moving" : ""}`}
      style={
        {
          "--shelf-font-scale": config.fontScale,
          "--shelf-ball-scale": ball / 64,
          /* 球面玻璃参数（设置页滑条）：着色 alpha / 磨砂 / 饱和，见 shelf.css。 */
          "--shelf-ball-alpha": config.ballAlpha,
          "--shelf-ball-blur": `${config.ballBlur}px`,
          "--shelf-ball-sat": config.ballSat
        } as React.CSSProperties
      }
      role="complementary"
      aria-label={tr("悬浮球")}
      data-shell=""
    >
      {/* 卡片：只在弹开（或收起动画未走完）时挂载——迷你卡有定时器。 */}
      {mounted &&
        items.map((item, index) => (
          <OrbitCard
            key={item.id}
            item={item}
            index={index}
            total={items.length}
            width={cardW}
            height={cardH}
            source={detailId === item.id}
            pulled={pulling?.id === item.id}
            register={registerCard}
            onPointerDown={onCardPointerDown}
            onPointerMove={onCardPointerMove}
            onPointerUp={onCardPointerUp}
            onContextMenu={(e) => onCardMenu(e, item, index)}
            onClick={openMember}
            onReorder={reorderTo}
            onFocusMember={focusMember}
          />
        ))}

      {/* 球：悬停弹开 / 单击（钉住或开合）/ 拖动移动 / 右键菜单。 */}
      <button
        type="button"
        className={`widget-shelf-ball${open ? " is-open" : ""}`}
        style={{ left: layout.bx - ball / 2, top: layout.by - ball / 2, width: ball, height: ball }}
        aria-label={open ? tr("合上环绕") : tr("弹开环绕")}
        aria-expanded={open}
        aria-pressed={pinned}
        onPointerDown={onBallDown}
        onPointerMove={onBallMove}
        onPointerUp={onBallUp}
        onPointerCancel={onBallUp}
        onPointerEnter={onSurfaceEnter}
        onPointerLeave={onSurfaceLeave}
        onClick={() => {
          if (ballMoved.current) return;
          toggleByClick();
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          onShellMenu(e);
        }}
        onKeyDown={(e) => {
          const step = e.shiftKey ? 48 : 12;
          const dx = e.key === "ArrowRight" ? step : e.key === "ArrowLeft" ? -step : 0;
          const dy = e.key === "ArrowDown" ? step : e.key === "ArrowUp" ? -step : 0;
          if (dx === 0 && dy === 0) return;
          e.preventDefault();
          onBallKey(dx, dy);
        }}
        data-shelf-ball=""
        data-shelf-surface=""
        data-interactive
      >
        <span className="widget-shelf-ball-face">
          {items.length > 0 && config.ballShowCount ? (
            <span className="widget-shelf-ball-count" aria-hidden="true">
              {items.length > 99 ? "99+" : items.length}
            </span>
          ) : (
            <Orbit size={Math.max(16, Math.round(ball * 0.34))} className="widget-shelf-ball-icon" />
          )}
        </span>
      </button>

      {/* 空态提示：弹开着但一个成员都没有。不接指针，免得挡住“点外面合上”。 */}
      {open && items.length === 0 && (
        <div
          className="widget-shelf-hint"
          style={{ left: layout.bx, top: layout.by - ball / 2 - 44 }}
          aria-live="polite"
        >
          {tr("悬浮球里还是空的：右键这颗球添加组件，或右键桌面组件选「收进悬浮球」")}
        </div>
      )}

      {/* 拖出去的那一刻：跟随指针的实体卡（fixed = 视口坐标，不受扇面变换影响）。 */}
      {pulling && (
        <div
          className="widget-shelf-pulled"
          style={{ left: pulling.x - cardW / 2, top: pulling.y - cardH / 2, width: cardW, height: cardH }}
          aria-hidden="true"
        >
          <div className="widget-shelf-card-face is-pulled">
            {(() => {
              const inst = byId.get(pulling.id);
              return inst ? <ShelfMini type={inst.type} instanceId={inst.id} /> : null;
            })()}
          </div>
        </div>
      )}

      {/* 展开面板：就地放大成组件正常大小，常驻直到用户收起（✕ / Esc / 点外面
          合上环绕；钉住后环绕收起也保留）。右上角操作条 = 钉住 / 移回画布 / 收起。 */}
      {detailId &&
        (() => {
          const inst = byId.get(detailId);
          if (!inst) return null;
          const at = expandAt ?? { cx: layout.bx, cy: layout.by };
          const meta = getWidgetMeta(inst.type);
          /* 统一的「完整视图」尺寸（与画布卡的沉浸展开同一来源）：一个舒适
             尺寸覆盖所有组件，元素齐全不再各自挤在画布默认尺寸里；实例被
             用户放得更大时保留大尺寸。 */
          const expand = defaultExpandSize(vp.w, vp.h);
          const want = { w: Math.max(inst.w, expand.w), h: Math.max(inst.h, expand.h) };
          const rect = expandedRect({
            cx: at.cx,
            cy: at.cy,
            w: want.w,
            h: want.h,
            viewportW: vp.w,
            viewportH: vp.h,
            bottomInset: inset
          });
          const profile = resolveWidgetSize(rect.w, rect.h);
          const Body = meta?.component;
          /* 全局环绕的成员可能来自别的视图：面板上给出「移到当前视图」，
             「移回」按原视图口径显示，避免把人送回看不见的另一个视图。 */
          const member = config.members.find((m) => m.instanceId === detailId);
          const crossView = (member?.view ?? activeView) !== activeView;
          const memberName = memberNames.get(detailId) ?? tr("组件缺失");
          return (
            <div
              className="widget-shelf-expanded"
              style={{ left: rect.x, top: rect.y, width: rect.w, height: rect.h }}
              role="dialog"
              aria-label={memberName}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
              }}
              data-shelf-surface=""
              data-interactive
            >
              <div
                className="widget-shelf-expanded-actions"
                onPointerDown={(e) => e.stopPropagation()}
                data-shelf-surface=""
                data-interactive
              >
                {/* 展开面板此前没有可见标题：重命名后用户仍只能从内容猜是哪张卡
                    （快捷方式卡内容全是条目名）。标题始终跟随实例显示名。 */}
                <span className="widget-shelf-expanded-name" title={memberName}>
                  {memberName}
                </span>
                <button
                  type="button"
                  className={panelPinned ? "is-on" : ""}
                  onClick={() => {
                    setPanelPinned((v) => !v);
                    pushAppToast(
                      panelPinned ? tr("已取消钉住：合上环绕时面板一并收起") : tr("面板已钉住：合上环绕后仍保留"),
                      "",
                      "info"
                    );
                  }}
                >
                  <Pin size={13} />
                  {panelPinned ? tr("已钉住") : tr("钉住")}
                </button>
                {crossView && (
                  <button type="button" onClick={() => moveOut(inst.id, undefined, "active")}>
                    <PanelRight size={13} />
                    {tr("移到当前视图")}
                  </button>
                )}
                <button type="button" onClick={() => moveOut(inst.id)}>
                  <CornerUpLeft size={13} />
                  {crossView ? tr("移回原视图") : tr("移回画布")}
                </button>
                <button
                  type="button"
                  className="is-close"
                  aria-label={tr("收起")}
                  onClick={() => {
                    setPanelPinned(false);
                    setShelfExpandedMember(null);
                  }}
                >
                  <X size={13} />
                </button>
              </div>
              {/* 复用画布卡的滚动容器 + 尺寸档宿主（与 GroupCard 的组体同款）：
                  组件内容按 .widget-card / .widget-group-body 的档位选择器排版，
                  少了这层宿主，紧凑内边距与显隐规则全部失效——专注统计的
                  「放弃」格就是这样被推出面板的。 */}
              <div
                className="widget-group-body widget-shelf-expanded-body"
                {...contentHostSizeAttrs(profile)}
                style={widgetSizeVars(profile)}
              >
                <WidgetErrorBoundary instanceId={inst.id} type={inst.type}>
                  <Suspense fallback={<div className="widget-skeleton" aria-busy="true" />}>
                    {Body ? <Body instanceId={inst.id} /> : null}
                  </Suspense>
                </WidgetErrorBoundary>
              </div>
            </div>
          );
        })()}

      {/* 顺序调整的读屏播报（Alt+↑/↓ 与右键上移/下移共用一条）。 */}
      <span className="shelf-sr-only" role="status" aria-live="polite">
        {announce}
      </span>

      <ShelfTypePicker
        anchor={pickerAnchor ?? { x: 0, y: 0, w: 0, h: 0 }}
        open={pickerAnchor !== null}
        fontScale={config.fontScale}
        onClose={() => setPickerAnchor(null)}
        onPick={(type) => {
          const meta = getWidgetMeta(type);
          if (!meta) return;
          const id = useWidgetStore.getState().addWidgetToShelf(type, meta.defaultSize);
          requestAnimationFrame(() => focusMember(id));
        }}
      />

      {detail && (
        <WidgetConfigPopover
          instanceId={detail.id}
          widgetType={detail.type}
          anchor={cfgTarget?.anchor ?? { x: 0, y: 0, w: 0, h: 0 }}
          open={cfgTarget !== null}
          onClose={() => setCfgTarget(null)}
        />
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  扇排卡片                                                           */
/* ------------------------------------------------------------------ */

/**
 * 扇排卡片：位置与缩放由引擎在出场 / 收起动画里写 inline transform，落位后
 * 静止（布局变化时由重摆逻辑直接写），组件本身只在 props 变化时重渲。
 * 回调一律稳定（父级 useCallback），否则拖动时每一帧都会把迷你卡重渲一遍。
 */
const OrbitCard = memo(function OrbitCard({
  item,
  index,
  total,
  width,
  height,
  source,
  pulled,
  register,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onContextMenu,
  onClick,
  onReorder,
  onFocusMember
}: {
  item: OrbitItem;
  index: number;
  total: number;
  width: number;
  height: number;
  /** 展开面板正来自这张卡（描边高亮，其余卡退暗）。 */
  source: boolean;
  pulled: boolean;
  register: (id: string, el: HTMLDivElement | null) => void;
  onPointerDown: (e: ReactPointerEvent<HTMLDivElement>, item: OrbitItem) => void;
  onPointerMove: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerUp: (e: ReactPointerEvent<HTMLDivElement>, item: OrbitItem) => void;
  onContextMenu: (e: { clientX: number; clientY: number; preventDefault(): void; stopPropagation(): void }) => void;
  onClick: (id: string) => void;
  onReorder: (id: string, to: number) => void;
  onFocusMember: (id: string) => void;
}) {
  return (
    <div
      ref={(el) => register(item.id, el)}
      className={`widget-shelf-card${pulled ? " is-pulled" : ""}${source ? " is-source" : ""}`}
      data-shelf-id={item.id}
      style={{ width, height }}
      onPointerDown={(e) => onPointerDown(e, item)}
      onPointerMove={onPointerMove}
      onPointerUp={(e) => onPointerUp(e, item)}
      onPointerCancel={(e) => onPointerUp(e, item)}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onContextMenu(e);
      }}
      data-shelf-surface=""
      data-interactive
    >
      <div className="widget-shelf-card-face">
        <button
          type="button"
          className="widget-shelf-card-hit"
          title={item.name}
          aria-label={item.name}
          onClick={() => onClick(item.id)}
          onKeyDown={(e) => {
            if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
              e.preventDefault();
              const to = e.key === "ArrowUp" ? index - 1 : index + 1;
              if (to >= 0 && to < total) onReorder(item.id, to);
              return;
            }
            if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
              e.preventDefault();
              const to = index + (e.key === "ArrowRight" ? 1 : -1);
              const list = useWidgetStore.getState().shelf.members;
              const target = list[Math.min(list.length - 1, Math.max(0, to))];
              if (target) onFocusMember(target.instanceId);
            }
          }}
          data-shelf-member={item.id}
          data-interactive
        >
          <ShelfMini type={item.type} instanceId={item.id} />
        </button>
      </div>
    </div>
  );
});
