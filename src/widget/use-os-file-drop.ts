/**
 * OS 文件拖放订阅（快捷方式 / 计算器 / 文件浏览 / 灵动岛 / 应用栏共用）。
 *
 * Windows 资源管理器 / 桌面拖动文件悬停到小组件卡片上时，Rust 侧点击穿透
 * 命中测试会把窗口切为可交互（widget.rs），Tauri 的 drag-drop 处理器随即
 * 收到 enter / over / drop 事件（全局物理坐标 + 文件路径）。本钩子把物理
 * 坐标换算成本窗口视口 CSS 像素（(pos − 客户区原点) / (客户区物理尺寸 /
 * 上报视口)，与命中侧同一比例），订阅者拿坐标对自己的根元素
 * getBoundingClientRect 做命中即可。
 *
 * ## 为什么底层监听器是窗口级单例
 *
 * `onDragDropEvent` 是 **webview 级**的：每挂一次就多一个 IPC 监听器。桌面层
 * 里同时可能有 5–10 个订阅者（每个快捷方式组件各一个，再加灵动岛、应用栏、
 * 文件浏览…），而 OS 拖动的 `over` 是几十 Hz。按实例各挂一份的代价是：
 *  - 每个 `over` 事件被处理 N 次（N 次 store 读 + N 次命中判定）；
 *  - 每个实例各存一份窗口几何，等于每轮拖拽多发 2N 次 `outerPosition` /
 *    `scaleFactor` IPC；
 *  - 拖进窗口的那一瞬间（enter）会同时触发 N 次几何重取。
 *
 * 收敛成模块级单例后：一份监听器、一份几何、一次坐标换算，再 fan-out 给
 * 订阅者。订阅者归零时拆掉监听器（不让空窗背着一条常驻 IPC 订阅）。
 */
import { useEffect, useRef } from "react";
import { isTauri } from "../lib/tauri";
import { visualViewport } from "../lib/ui-zoom";
import { useFileDragStore } from "./file-drag-store";

export type OsFileDropEvent = {
  type: "enter" | "over" | "drop" | "leave";
  /** drop / enter 时携带的文件路径；over 可能为空数组。 */
  paths: string[];
  /** 光标在本窗口视口内的 CSS 像素坐标（leave 无有效光标位，透传 0）。 */
  x: number;
  y: number;
};

type OsFileDropListener = (e: OsFileDropEvent) => void;

/** 本窗口的全部订阅者（同一 WebView 共享一份底层监听器）。 */
const listeners = new Set<OsFileDropListener>();
/** 底层监听器的拆卸函数；null = 未安装。 */
let detach: (() => void) | null = null;
/** 安装中的护栏：并发挂载（多个组件同一帧挂）只走一次 setup。 */
let installing = false;
/** 安装期订阅者已清空：装好后立刻拆，别留下空转监听器。 */
let wantsDetach = false;
/** 延迟拆卸定时器：吸收 StrictMode 双挂载 / 快速切视图的挂→卸抖动。 */
let detachTimer = 0;

/** 分发给所有订阅者。回调里可能同步卸载自己（切视图 / 关栏），先快照再遍历。 */
function fanOut(e: OsFileDropEvent): void {
  for (const fn of [...listeners]) {
    try {
      fn(e);
    } catch (err) {
      /* 单个订阅者抛错不得拖垮其它订阅者，更不能让底层监听器整体失效。 */
      console.error("[os-file-drop] listener failed", err);
    }
  }
}

function teardownNow(): void {
  if (!detach) return;
  const fn = detach;
  detach = null;
  fn();
}

/** 订阅者归零后延迟一拍再拆：React 的挂→卸→再挂（StrictMode / 切视图）不该反复装拆。 */
function scheduleTeardown(): void {
  if (detachTimer) return;
  detachTimer = window.setTimeout(() => {
    detachTimer = 0;
    if (listeners.size > 0) return;
    teardownNow();
  }, 0);
}

function ensureWatcher(): void {
  if (detach || installing) return;
  if (detachTimer) {
    window.clearTimeout(detachTimer);
    detachTimer = 0;
  }
  installing = true;
  void import("@tauri-apps/api/webviewWindow")
    .then(({ getCurrentWebviewWindow }) => {
      // Tauri API 解析失败（非桌面宿主 / 测试环境注入缺失）时放弃订阅：
      // 拖放本来就是增强能力，绝不产生未处理的异步异常。
      let win: ReturnType<typeof getCurrentWebviewWindow>;
      try {
        win = getCurrentWebviewWindow();
      } catch {
        return null;
      }
      // 窗口原点 / 换算比例懒取一次即可（全屏窗口不移动）；失败则忽略事件，
      // 避免拿错误坐标误加条目。
      let origin: { x: number; y: number } | null = null;
      /* F1-04：换算比例与点击命中的原生侧同源——Rust 用「物理客户区 /
         前端上报视口」求实际比例（widget.rs physical_to_css_point），所以
         这里也必须用 **WebView 客户区物理尺寸 / innerWidth|innerHeight**
         （= `visualViewport()`，与 useClickThrough 上报的是同一对数值）。
         此前用 `scaleFactor()`：DPR 卡死态（窗口 scale 1.5、WebView CSS 视口
         却是 1280 = 200%）下拖放落点与命中矩形差 ≈1.33×，拖到卡片上高亮在
         别处、松手也可能判不中。外框 + scaleFactor 仅作取不到内尺寸时的兜底。 */
      let ratio = { x: 1, y: 1 };
      const syncGeometry = async () => {
        try {
          /* innerSize / innerPosition 即客户区（物理 px）；不存在（老宿主 /
             测试注入）时抛错落到外框兜底，不影响订阅本身。 */
          const [pos, size] = await Promise.all([win.innerPosition(), win.innerSize()]);
          const vp = visualViewport();
          if (!(vp.w > 0 && vp.h > 0 && size.width > 0 && size.height > 0)) throw new Error("bad viewport");
          origin = { x: pos.x, y: pos.y };
          ratio = { x: size.width / vp.w, y: size.height / vp.h };
          return;
        } catch {
          /* 兜底：外框原点 + 窗口 DPI scale。 */
        }
        try {
          const [pos, sf] = await Promise.all([win.outerPosition(), win.scaleFactor()]);
          origin = { x: pos.x, y: pos.y };
          const s = Number.isFinite(sf) && sf > 0 ? sf : 1;
          ratio = { x: s, y: s };
        } catch {
          /* 两条都拿不到：保持上一次几何，事件按上一次换算投递。 */
        }
      };
      /* F-23：几何就绪等待——快速拖放时 drop 可能先于首次 syncGeometry
         落地，此前 `if (!origin) return` 会把这枚 drop 静默吞掉（用户拖
         进去松手毫无反应）。改为等待一次几何再换算投递；enter 时的重取
         保留（显示器热插拔 / 窗口移动后坐标不错位）。 */
      const ensureGeometry = async () => {
        if (!origin) await syncGeometry();
        return !!origin;
      };
      void syncGeometry();
      return win.onDragDropEvent((ev) => {
        // enter = 一次拖动的起点：重取窗口原点/缩放，显示器热插拔或窗口
        // 被移动后缓存的几何信息不会把坐标换算错位（over/drop 复用本次结果）。
        // 全局拖拽态（file-drag-store）不依赖坐标：enter/over 置位、leave/drop
        // 复位，且必须在「origin 尚未取到」的早退之前推进——首次 enter 时
        // syncGeometry 通常还没回来，早退路径不能吞掉显形信号。
        const kind = ev.payload.type;
        if (kind === "enter" || kind === "over") {
          useFileDragStore.getState().setFileDragActive(true);
        } else if (kind === "leave" || kind === "drop") {
          useFileDragStore.getState().setFileDragActive(false);
        }
        if (kind === "enter") void syncGeometry();
        // P2：leave 也转发给订阅者——拖出窗口不投放时组件侧的高亮
        //（osHover / is-over）此前永久滞留到下一次拖入。leave 无有效
        // 光标位，坐标透传 0（订阅方按 type 判断，不使用坐标）。
        if (kind === "leave") {
          fanOut({ type: "leave", paths: [], x: 0, y: 0 });
          return;
        }
        // TS 的判别收窄在 async 闭包内不保留：位置/路径先在闭包外提取
        //（此处仍在 leave 早退的收窄支配范围内，payload 为非 leave 成员）。
        const position = ev.payload.position;
        const paths = "paths" in ev.payload ? ev.payload.paths : [];
        void (async () => {
          if (!origin && !(await ensureGeometry())) return;
          /* 一次换算，所有订阅者共用同一份坐标（视觉 px，与 gBCR 同空间）。 */
          fanOut({
            type: kind,
            paths,
            x: (position.x - origin!.x) / ratio.x,
            y: (position.y - origin!.y) / ratio.y
          });
        })();
      });
    })
    .then((un) => {
      installing = false;
      if (!un) return;
      if (wantsDetach || listeners.size === 0) {
        wantsDetach = false;
        un();
        return;
      }
      detach = un;
    })
    .catch(() => {
      installing = false;
    });
}

/**
 * 订阅 OS 文件拖放事件。
 *
 * @param onEvent - 事件回调。经 ref 持有，始终取最新闭包；回调身份变化
 *                  不会触发重新订阅（底层监听器窗口级共用）。
 * @param enabled - false 时不订阅（如应用栏未启用）。变化会即时生效。
 */
export function useOsFileDrop(onEvent: (e: OsFileDropEvent) => void, enabled = true): void {
  const cb = useRef(onEvent);
  cb.current = onEvent;
  useEffect(() => {
    if (!isTauri() || !enabled) return;
    const listener: OsFileDropListener = (e) => cb.current(e);
    listeners.add(listener);
    /* 安装期曾被要求卸载（StrictMode 的挂→卸→再挂、切视图抖动）：
       新订阅者把这个请求撤销。
       ⚠ 不撤销的后果不是“多装一个”，而是**永久失效**：安装完成时检测到
       `wantsDetach` 会立刻 `un()` 并把 `detach` 留在 null，而此后没有任何
       路径再触发 `ensureWatcher()`（`installing` 已回落、订阅者又非空）。 */
    wantsDetach = false;
    ensureWatcher();
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) {
        if (detach) scheduleTeardown();
        else wantsDetach = true;
      }
    };
  }, [enabled]);
}

/* 测试辅助：模块级单例跨用例存活，用例间显式复位防串扰。 */
export function __resetOsFileDropForTest(): void {
  if (detachTimer) {
    window.clearTimeout(detachTimer);
    detachTimer = 0;
  }
  teardownNow();
  listeners.clear();
  installing = false;
  wantsDetach = false;
}
