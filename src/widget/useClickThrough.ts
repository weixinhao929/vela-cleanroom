import { useEffect } from "react";
import { invoke, isTauri } from "../lib/tauri";
import { coveredTickGate } from "../lib/use-covered";
import { useTauriEvent } from "../lib/use-tauri-event";
import { uiZoom, visualViewport } from "../lib/ui-zoom";
import { VIEWPORT_FIT_EVENT } from "./use-dpi-fit";
import { useWidgetStore } from "./widget-store";

/* 命中区域选择器归 registry 侧契约（ADR-0014 决策 4）：本模块只做 DOM 扫描，
   不再持有选择器字面量。契约与理由见 `hit-regions.ts`。 */
import { INTERACTIVE_SELECTOR, OVERLAY_SELECTOR } from "./hit-regions";

type Rect = { x: number; y: number; w: number; h: number; id?: string; z?: number };

/** 包含判定的容差（CSS px）：gBCR 的亚像素抖动不应让「子元素恰好与父元素
 *  同边」被判成溢出，否则去冗余在缩放/混合 DPI 下会随机失效。 */
const CONTAIN_EPS = 0.5;

/** `inner`（gBCR 视觉坐标）是否完全落在已上报矩形 `outer` 内。 */
function rectContains(outer: Rect, inner: DOMRect): boolean {
  return (
    inner.left >= outer.x - CONTAIN_EPS &&
    inner.top >= outer.y - CONTAIN_EPS &&
    inner.right <= outer.x + outer.w + CONTAIN_EPS &&
    inner.bottom <= outer.y + outer.h + CONTAIN_EPS
  );
}

/**
 * 元素是否被 `visibility: hidden` 挡掉（不参与命中上报）。
 *
 * 优先用 `Element.checkVisibility()`：它是浏览器内部的合成判定，比
 * `getComputedStyle(el).visibility`（每次都是一次样式解析入口）便宜一个量级。
 * 采集路径上这行会随交互元素数量线性叠加——应用 Dock 栏与组件侧栏上线后，
 * 一个桌面窗口动辄上百个 `button` / `[data-interactive]`，而 collect() 在
 * 悬停放大期间每 200ms 就跑一次，`getComputedStyle` 是那里最贵的一项。
 * 旧引擎（无 checkVisibility）走回退，语义保持一致。
 */
function isVisibilityHidden(el: HTMLElement): boolean {
  const probe = el as HTMLElement & {
    checkVisibility?: (opts?: { checkVisibilityCSS?: boolean }) => boolean;
  };
  if (typeof probe.checkVisibility === "function") {
    /* checkVisibilityCSS 才是看 `visibility`；不加它默认只判 display / content-visibility。 */
    return !probe.checkVisibility({ checkVisibilityCSS: true });
  }
  return getComputedStyle(el).visibility === "hidden";
}

/**
 * 「命中区已变、请重采」事件：几何只靠 transform / translate 过渡改变而 DOM 没有任何
 * class / style 变化时（灵动岛 QQ 式收合 / 弹出滑到位），MutationObserver 收不到
 * 通知、900ms 兜底也因 dirty 未置位而早退，上报的仍是过渡起点的矩形——收合后岛
 * 原来那块区域会变成吃掉点击的死区。发起方在过渡结束后 dispatch 一次即可。
 */
export const HIT_RECTS_DIRTY_EVENT = "vela:hit-rects-dirty";

/* ══ 拖拽会话挂起（P-perf 三轮）══
   卡片拖拽每帧写 --drag-dx/--drag-dy（style 属性），旧实现会放大成每帧一次
   全文档采集（querySelectorAll + 逐元素 gBCR + JSON 签名）——拖拽期间穿透
   命中矩形本就无需更新（指针被 capture、窗口整层可交互语义不变）。发起方在
   拖拽会话开始/结束调用 suspend/resume；resume 时补一次采集，期间累积的
   几何变化一次追平。 */
let hitSuspendCount = 0;
const onResumeCallbacks = new Set<() => void>();

/** 挂起命中矩形采集（拖拽会话开始；可重入）。 */
export function suspendHitRects(): void {
  hitSuspendCount += 1;
}

/** 恢复命中矩形采集（拖拽会话结束）并请求一次补采集。
 *  只在 1→0 的跳变点补采集：计数本就是 0 时（非编辑模式的普通单击、并发会话
 *  的后者）不得广播——那会凭空触发一次全文档 querySelectorAll + 逐元素 gBCR
 *  （FC-08：此前 `0 - 1 → 0` 也走通知分支）。 */
export function resumeHitRects(): void {
  if (hitSuspendCount === 0) return;
  hitSuspendCount -= 1;
  if (hitSuspendCount === 0) for (const cb of onResumeCallbacks) cb();
}

/**
 * Continuously reports the bounding boxes of interactive elements to the Rust
 * core so the click-through hit tester can enable input exactly over controls.
 * Only active inside the Tauri runtime and when the widget layer is not in
 * edit mode (edit mode keeps the whole window interactive).
 *
 * 坐标系说明：`getBoundingClientRect()` 返回的是**视口 CSS 像素**（已包含
 * 界面缩放的视觉效果），而 Rust 侧把光标物理坐标除以 scale_factor 得到的
 * 也是视口 CSS 像素 —— 两者天然同坐标系，直接上报即可。此前按 zoom 因子
 * 反向缩放矩形会导致命中区域与组件视觉位置错位（缩放 ≠100% 时点空白处
 * 也会命中小组件，触发误置顶）。
 */
/**
 * 持续向 Rust 上报可交互元素的包围盒，使「鼠标穿透」命中测试只在控件
 * 上方启用输入、其余区域直达桌面。仅在 Tauri 且非编辑模式时活动；
 * rAF 节流 + 内容指纹去重（无变化不上报），DOM/尺寸变化与 hover 状态
 * 翻转触发重采集；覆盖层打开期间上报全视口矩形保持窗口可交互。
 *
 * @param active - 是否启用穿透模式（false 时 no-op）。
 * @returns 无（副作用型 hook）。
 */
export function useClickThrough(active: boolean) {
  /* 设置页「校准此屏」在重建窗口后让本窗重报视口/命中矩形；同时覆盖
     「窗口几何没变但 DPI/视口变了」的手动校准路径。走已有的脏事件通道，
     不新增一套采集逻辑。 */
  useTauriEvent("widget:calibrate", () => {
    window.dispatchEvent(new Event(HIT_RECTS_DIRTY_EVENT));
  });

  useEffect(() => {
    if (!isTauri() || !active) return;

    let raf = 0;
    let lastSent = "";
    // 隐藏不移除 DOM，不再依赖 mouseleave；保留入场前矩形直到全局指针离开。
    const hidden = new Map<HTMLElement, { rect: DOMRect; visibility: string }>();
    let polling = false;
    let stopped = false;
    const restore = (el: HTMLElement) => {
      const saved = hidden.get(el);
      if (!saved) return;
      el.style.visibility = saved.visibility;
      delete el.dataset.hoverAvoided;
      hidden.delete(el);
    };
    const avoidanceTargets = () => {
      const state = useWidgetStore.getState();
      const targets = new Set<HTMLElement>();
      document.querySelectorAll<HTMLElement>("[data-widget-id], [data-group-id], .dock").forEach((el) => {
        const instanceId = el.dataset.widgetId ?? state.groups.find((g) => g.id === el.dataset.groupId)?.activeId;
        const enabled = el.classList.contains("dock")
          ? state.dock.hideOnHover === true
          : state.instances.find((i) => i.id === instanceId)?.hideOnHover === true;
        if (enabled) targets.add(el);
      });
      return targets;
    };
    /** store 级快速预判（R10-P3）：未开任何「鼠标靠近时隐藏」的默认态用户
     *  不应承担 20Hz 的 DOM 查询——轮询与无 selector 的订阅回调都先过这里。 */
    const avoidanceEnabled = () => {
      const state = useWidgetStore.getState();
      return state.dock.hideOnHover === true || state.instances.some((i) => i.hideOnHover === true);
    };
    const pollAvoidance = async () => {
      if (polling || stopped || coveredTickGate()) return;
      if (!avoidanceEnabled()) {
        // 开关刚被关掉：把已隐藏的元素恢复回来，然后空转退出。
        for (const el of hidden.keys()) restore(el);
        return;
      }
      const targets = avoidanceTargets();
      const suspended = hitSuspendCount > 0 || document.querySelector(OVERLAY_SELECTOR) !== null;
      for (const el of hidden.keys()) if (!targets.has(el) || suspended || !el.isConnected) restore(el);
      if (suspended || targets.size === 0) return;
      polling = true;
      try {
        const [x, y] = await invoke<[number, number]>("widget_cursor_position");
        if (stopped || hitSuspendCount > 0 || document.querySelector(OVERLAY_SELECTOR)) return;
        for (const el of targets) {
          const saved = hidden.get(el);
          const rect = saved?.rect ?? el.getBoundingClientRect();
          const inside =
            rect.width > 0 && rect.height > 0 && x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom;
          if (inside && !saved) {
            hidden.set(el, { rect, visibility: el.style.visibility });
            el.style.visibility = "hidden";
            el.dataset.hoverAvoided = "true";
          } else if (!inside) restore(el);
        }
      } catch (error) {
        for (const el of hidden.keys()) restore(el);
        console.warn("[widget] cursor avoidance failed", error);
      } finally {
        polling = false;
      }
    };
    /* P2-1：轮询只在真的开了「鼠标靠近时隐藏」时才跑。
       此前无条件 20Hz（50ms）——绝大多数用户从未开过这个开关，却常驻
       一条定时器 + 每拍一次 store 读。现在：
         - 开关全关 → 停表（下方 store 订阅负责重开）；
         - 有目标时 50ms，无目标时降到 250ms（远未靠近任何卡片）；
         - 关闭瞬间恢复已隐藏元素并停表。 */
    const AVOID_FAST_MS = 50;
    const AVOID_IDLE_MS = 250;
    let avoidIv = 0;
    let avoidDelay = 0;
    const scheduleAvoidance = (delay = AVOID_FAST_MS) => {
      if (stopped) return;
      if (avoidDelay === delay && avoidIv !== 0) return;
      if (avoidIv !== 0) window.clearInterval(avoidIv);
      avoidDelay = delay;
      avoidIv = window.setInterval(() => void pollAvoidance(), delay);
    };
    const stopAvoidance = () => {
      if (avoidIv !== 0) window.clearInterval(avoidIv);
      avoidIv = 0;
      avoidDelay = 0;
    };
    /** 按当前 store 状态决定轮询节奏：全关 → 停；有目标 → 快档；否则慢档。 */
    const retuneAvoidance = () => {
      if (stopped) return;
      if (!avoidanceEnabled()) {
        for (const el of hidden.keys()) restore(el);
        stopAvoidance();
        return;
      }
      scheduleAvoidance(avoidanceTargets().size > 0 ? AVOID_FAST_MS : AVOID_IDLE_MS);
    };
    retuneAvoidance();
    const unsubscribeAvoidance = useWidgetStore.subscribe(() => {
      // 开关/目标集合变化时重调节奏；pollAvoidance 自身仍会做完整的脏检查。
      retuneAvoidance();
      void pollAvoidance();
    });
    void pollAvoidance();
    /** DOM 变化 / 尺寸变化后置位；下一轮采集消费。 */
    let dirty = true;
    /** 上次采集时处于 hover 的卡片 id（hover 会改变命中矩形——上方 34px 扩展区）。 */
    let lastHoverId: string | null = null;
    /* style-only 变更的节流闸（P-perf 三轮）：番茄钟进度环 / 音乐进度条 /
       电平条等常驻 style 写在桌面层 1-5Hz 起步，拖拽期每帧一次——全部放大成
       全量采集。节流为「领先 1 次 + 尾随合帧」，至多 STYLE_COLLECT_GAP_MS
       一次；结构性 / class / disabled 变化仍走同步路径不受影响。
       400ms（原 200ms）：组件侧栏常驻时，音乐迷你卡的进度条 250ms 就会写一次
       style——200ms 阀几乎每拍都开，等于把全文档 gBCR 又拉回 4Hz；纯 style
       变化不会改变可交互矩形（几何变了就走 resize/结构路径），再稀一档不影响
       首击。 */
    const STYLE_COLLECT_GAP_MS = 400;
    let lastStyleCollectAt = 0;
    let styleTrailingTimer = 0;

    /* ══ P1-08（命中死区）：看得见 / 收得到指针的才算命中面 ══
       `checkVisibility()`（见 isVisibilityHidden）只判 display / content-visibility /
       visibility——`opacity: 0` 与 `pointer-events: none` 的元素照旧上报矩形，Rust
       在这块矩形里放行输入，而 DOM 侧没有任何接收者：点下去既不到桌面也不到组件，
       就是死区。专注沉浸把非番茄卡淡成透明、锁屏态整层收指针时，卡片本体与它内部
       的快捷操作条/按钮都会留下这样的死区。
       两条判定口径不同：
         - `pointer-events` 是**继承属性**，子元素可以显式改回 `auto`
           （`.widget-canvas.focus-locked` 就靠 `.widget-card[data-widget-type=pomodoro]`
           重新放行番茄钟），所以只读元素**自身**的 computed 值；沿祖先找会把合法
           可交互的子元素一起误杀。
         - `opacity` 不继承，但祖先透明时整棵子树一起看不见（子元素退不出来），
           所以沿祖先链找 `opacity: 0`，到 body 为止（body / html 的整体淡入淡出
           归 layer-fade + occlusion 门管，不进命中口径）。
       开销：只在「有面积」的候选上算，每个元素至多一次 getComputedStyle，按本次
       采集缓存——DOM 顺序下父级先算，子元素沿祖先链走缓存；其余节流 / 指纹去重
       路径完全不变。 */
    type HitStyle = { opacity: string; pointerEvents: string };
    const styleCache = new Map<Element, HitStyle>();
    const styleOf = (el: Element): HitStyle => {
      const hit = styleCache.get(el);
      if (hit) return hit;
      const cs = getComputedStyle(el);
      const value: HitStyle = { opacity: cs.opacity, pointerEvents: cs.pointerEvents };
      styleCache.set(el, value);
      return value;
    };
    const isHitInert = (el: HTMLElement): boolean => {
      if (styleOf(el).pointerEvents === "none") return true;
      for (let node: Element | null = el; node && node !== document.body; node = node.parentElement) {
        if (styleOf(node).opacity === "0") return true;
      }
      return false;
    };

    /** 上报一轮命中矩形（签名去重后发 IPC）。 */
    const commit = (regions: Rect[], viewport: { w: number; h: number }) => {
      const sig = JSON.stringify({ regions, viewport });
      if (sig !== lastSent) {
        lastSent = sig;
        /* viewport 与 gBCR 同为视觉 CSS 坐标：Rust 用「物理客户区 / 该视口」
           得到实际换算比例，不再盲信 window.scale_factor。混合 DPI / 建窗
           期 DPI 滞后时，这是边缘命中的自校准依据。viewport 一并进签名：
           窗口尺寸变了但矩形恰好没变时也必须重报。 */
        invoke("set_interactive_regions", { regions, viewport }).catch(() => {});
      }
    };

    /** 本元素是否已被「本轮已上报的祖先」的矩形完全覆盖。
     *  只认本次 collect 中实际 push 过的元素：祖先被 `isHitInert` /
     *  `checkVisibility` 过滤掉时它不在表里，子元素仍要正常走后面的判定
     *  （专注锁定下番茄钟卡片 `pointer-events:auto` 是依赖这一点的合法形态）。 */
    const coveredByReportedAncestor = (el: Element, r: DOMRect, reported: Map<Element, Rect>) => {
      for (let node = el.parentElement; node; node = node.parentElement) {
        const owner = reported.get(node);
        // 任一已上报祖先覆盖即冗余；最近的祖先通常最先命中。
        if (owner && rectContains(owner, r)) return true;
      }
      return false;
    };

    const collect = () => {
      /* Rust 契约是视觉坐标（与下方 gBCR 同空间，见上方坐标系说明）——
         全视口矩形直接取视觉视口尺寸（FC-05 单一事实源）；此前误按「布局
         →视觉」再乘一次 uiZoom，缩放 ≠100% 时上报了一块比屏幕大 1/zoom 的
         矩形（与 gBCR 的视觉矩形不同源）。 */
      const vv = visualViewport();

      // 覆盖层打开期间：上报一个覆盖整个视口的矩形，保证窗口保持可交互。
      // 全视口矩形已经覆盖一切，其余元素的矩形纯属浪费（数百条 → 1 条），
      // 直接返回；关闭遮罩后的第一次采集由 MutationObserver 同步触发。
      if (document.querySelector(OVERLAY_SELECTOR)) {
        commit([{ x: 0, y: 0, w: vv.w, h: vv.h }], { w: vv.w, h: vv.h });
        return;
      }

      const regions: Rect[] = [];
      /* 命中口径每次采集重算：CSS 状态（透明度 / 收指针）会在两次采集之间改变。 */
      styleCache.clear();
      const z = uiZoom();
      /** 本轮已上报元素 → 其命中矩形。查询结果是文档序（祖先先于后代），
          因此后面遇到的子元素总能在这里找到自己的祖先。 */
      const reported = new Map<Element, Rect>();

      document.querySelectorAll<HTMLElement>(INTERACTIVE_SELECTOR).forEach((el) => {
        // 开启「鼠标穿透」的卡片：其自身及内部所有控件都不上报交互矩形，
        // 点击直达桌面。closest 包含自身，卡片本体（.widget-card）同样命中。
        if (el.closest("[data-click-through='true'], [data-hover-avoided='true']")) return;
        if (isVisibilityHidden(el)) return;
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          /* 顶层命中面去冗余（P0-A）：卡片根 / 组体 / Dock 根已经把整块内容区
             报成可交互，落在其中的 button/input/[data-interactive] 对穿透判定
             不提供任何新信息——Rust 侧只问「窗口是否可交互」的布尔值。跳过它们
             把常态数百条矩形降到几十条：钩子热路径的线性扫描、IPC 载荷与
             JSON 签名都随之缩小。必须在 isHitInert 之前判定（省掉逐元素的
             getComputedStyle），且只认「已上报祖先」——祖先自己没上报时
             （transparent/inert），子元素照旧参与上报判定。 */
          if (coveredByReportedAncestor(el, r, reported)) return;
          /* P1-08：透明 / 收不到指针的（含透明卡片内部的控件）一律不上报，
             否则 Rust 放行输入却没有接收者 = 点不动的死区。 */
          if (isHitInert(el)) return;
          const rect: Rect = { x: r.x, y: r.y, w: r.width, h: r.height };
          // Widget cards carry their id + stacking z so the native poller can
          // bring the clicked widget to the front directly (race-proof).
          if (el.classList.contains("widget-card")) {
            rect.id = el.dataset.widgetId;
            rect.z = Number(el.style.zIndex) || 0;
            // 仅当卡片处于 hover 且未编辑时，把命中矩形向上扩展 34px 覆盖
            // 快捷操作条区域（top:-30px）。这样操作条出现前后该区域都保持
            // 可交互，鼠标从卡片移到右上角设置按钮时窗口不会退回穿透——
            // 消除设置按钮首击被吞的竞态。**只在 hover 时扩展**：若无条件
            // 扩展，每张卡上方会永久形成一条 34px 的"死区"，把桌面空白处
            // 也变成不可点击（用户反馈"空白地方不能点击"的诱因之一）。
            // 快捷操作条本身（Portal 到 body、data-interactive）也会被单独
            // 上报，因此鼠标进入操作条后该区域由操作条自身矩形接管。
            // （本 effect 在编辑模式下提前 return，collect 只在非编辑模式运行，
            // 因此无需再判断 editMode。）
            if (el.matches(":hover")) {
              // H-审计修复：快捷操作条在卡片贴近屏幕顶部时翻转到卡片下方
              // （WidgetCard: y<40 → top=y+h+4）。命中矩形的扩展方向必须
              // 跟随翻转，否则顶部行卡片上方恒有 34px 桌面点击死区、而真正
              // 的操作条区域反而不受保护。
              const inst = useWidgetStore.getState().instances.find((i) => i.id === el.dataset.widgetId);
              /* 34 是快捷操作条的布局像素（CSS 常量），rect 是视觉坐标——
                 ×uiZoom 把常量换算到视觉空间再参与扩展。 */
              if ((inst?.y ?? Number.POSITIVE_INFINITY) < 40) {
                rect.h += 34 * z;
              } else {
                rect.y -= 34 * z;
                rect.h += 34 * z;
              }
            }
          }
          regions.push(rect);
          /* 任何已上报元素都可以成为后续子元素的「包含祖先」：卡片 hover
             扩展后的矩形也一并参与，否则快捷操作条首次出现时会被判成卡外。 */
          reported.set(el, rect);
        }
      });

      commit(regions, { w: vv.w, h: vv.h });
    };

    /** 增量门控：无 DOM/尺寸变化且 hover 卡片未变时直接跳过全量采集。
     *  鼠标划过桌面时 pointermove 每帧都会进来，旧实现每帧做一次全文档
     *  querySelectorAll + JSON.stringify 签名比对，组件越多开销越大；
     *  现在绝大多数帧只花一次 `.widget-card:hover` 查询。 */
    const maybeCollect = () => {
      /* 拖拽会话挂起：只置脏不采集，resume 时统一补一次。 */
      if (hitSuspendCount > 0) return;
      /* 全屏遮挡 / 层隐藏：命中表无人消费，查询与 gBCR 采集一律跳过。 */
      if (coveredTickGate()) return;
      const hoverId = document.querySelector<HTMLElement>(".widget-card:hover")?.dataset.widgetId ?? null;
      if (!dirty && hoverId === lastHoverId) return;
      lastHoverId = hoverId;
      dirty = false;
      collect();
    };

    const schedule = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(maybeCollect);
    };

    /** style-only 变更的节流调度：距上次采集 ≥ GAP 立即采，否则合帧到尾沿。 */
    const scheduleStyleCollect = () => {
      const elapsed = performance.now() - lastStyleCollectAt;
      if (elapsed >= STYLE_COLLECT_GAP_MS) {
        lastStyleCollectAt = performance.now();
        schedule();
        return;
      }
      if (!styleTrailingTimer) {
        styleTrailingTimer = window.setTimeout(() => {
          styleTrailingTimer = 0;
          lastStyleCollectAt = performance.now();
          schedule();
        }, STYLE_COLLECT_GAP_MS - elapsed);
      }
    };

    maybeCollect();
    /* 拖拽挂起结束后的补采集（resumeHitRects → 这里置脏 + 立即采一次）。 */
    const onResume = () => {
      dirty = true;
      schedule();
    };
    onResumeCallbacks.add(onResume);
    // DOM 变化分级处理（P1 合帧优化）：
    //  - 结构性变化（节点增删，如快捷操作条/菜单/弹层 Portal 到 body）与
    //    class/disabled 翻转（可能切换可见性 → 命中矩形集合变化）**同步**
    //    重算并上报——鼠标刚移到新出现的可交互元素上时窗口必须立刻退出
    //    穿透，否则首击被吞（点击落到桌面），原语义保留。
    //  - 纯 style 属性变化（番茄钟/倒计时进度环每秒写 transform、时钟类
    //    组件的 CSS 变量 tick——桌面层常驻 1-5Hz）合帧到 rAF：每帧至多一次
    //    全量采集（querySelectorAll + 逐元素 gBCR + 签名序列化），签名去重
    //    不变；一帧的延迟对 style 变化无首击风险（几何矩形一般不变，即便
    //    变了也只影响 16ms 窗口）。
    const mo = new MutationObserver((records) => {
      dirty = true;
      const needsSync = records.some(
        (r) =>
          (r.type === "childList" && (r.addedNodes.length > 0 || r.removedNodes.length > 0)) ||
          (r.type === "attributes" && r.attributeName !== "style")
      );
      if (needsSync) maybeCollect();
      else scheduleStyleCollect();
    });
    mo.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      /* data-click-through：卡片根/编组组体的「鼠标穿透」开关——翻真/翻假
         必须立即重采（否则开关后命中矩形还停在旧态，要靠 5s 兜底自愈）。 */
      attributeFilter: ["class", "style", "disabled", "data-hover-avoided", "data-click-through"]
    });
    const ro = new ResizeObserver(() => {
      dirty = true;
      schedule();
    });
    ro.observe(document.body);
    const onLayoutChange = () => {
      dirty = true;
      schedule();
    };
    window.addEventListener("resize", onLayoutChange);
    window.addEventListener("scroll", onLayoutChange, true);
    window.addEventListener(HIT_RECTS_DIRTY_EVENT, onLayoutChange);
    /* DPI 补偿改变 html zoom → 所有 gBCR 视觉坐标同步变化，命中表必须重采。 */
    window.addEventListener(VIEWPORT_FIT_EVENT, onLayoutChange);
    // 鼠标移动时也重算一次（限帧）：光标移入刚出现的快捷操作条/菜单时，
    // 立即上报其交互矩形，把「穿透→可交互」的切换提前到下一次轮询，
    // 避免首击落在仍处于穿透状态的窗口上被吞掉。
    window.addEventListener("pointermove", schedule, true);

    // Periodic fallback in case layout changes without mutation events.
    // maybeCollect 无变化时早退，因此 900ms 兜底的常态开销只是一次
    // `.widget-card:hover` 查询。
    const iv = setInterval(maybeCollect, 900);
    /* J-1 兜底加固：纯 class 驱动的 CSS 过渡（收合/弹出以外的岛几何变化）
       不产生任何 mutation，dirty 不置位 → 900ms 兜底也早退，命中矩形可
       无限期停留在过渡起点——磁贴视觉已到位但点击穿透直达桌面（实测
       「通知中心磁贴点击零响应」的候选成因）。每 5s 强制一次全量重采
       （签名去重照旧，无变化不发 IPC）：0.2Hz 的 querySelectorAll+gBCR
       相对 P-perf 优化针对的每帧路径可忽略，换来任何来源的陈旧矩形
       至多 5s 自愈。 */
    const forceIv = setInterval(() => {
      if (hitSuspendCount > 0 || coveredTickGate()) return;
      dirty = true;
      collect();
    }, 5000);

    return () => {
      stopped = true;
      stopAvoidance();
      unsubscribeAvoidance();
      for (const el of hidden.keys()) restore(el);
      cancelAnimationFrame(raf);
      clearInterval(iv);
      clearInterval(forceIv);
      window.clearTimeout(styleTrailingTimer);
      onResumeCallbacks.delete(onResume);
      mo.disconnect();
      ro.disconnect();
      window.removeEventListener("resize", onLayoutChange);
      window.removeEventListener("scroll", onLayoutChange, true);
      window.removeEventListener(HIT_RECTS_DIRTY_EVENT, onLayoutChange);
      window.removeEventListener(VIEWPORT_FIT_EVENT, onLayoutChange);
      window.removeEventListener("pointermove", schedule, true);
    };
  }, [active]);
}
