/**
 * WebView2 DPI 卡死的运行时补偿（待机 / 锁屏唤醒后实测）。
 *
 * 现场：系统与窗口 `scale_factor=1.5`（物理 2560×1440），但 WebView 的 CSS
 * 视口是 1280×720（等效 200% DPR）。布局视口从 1707×960 缩成 1280×720，
 * 右侧/底部组件被挤出可视区；手动挪动或重建窗口只能撑到下一次唤醒。
 *
 * 这里不跟 WebView2 的 DPR 硬碰：按「实际 innerWidth / 应有逻辑宽」给 html
 * 叠一个 `--dpi-fit`，让布局坐标系回到应有尺寸。点击命中仍用 Rust 侧的实际
 * 视口换算，两者独立；WebView 自愈后 fit 自动回到 1。
 */
import { useEffect, useState } from "react";
import { listMonitors } from "../lib/monitors";
import { currentWindowLabel, isTauri } from "../lib/tauri";

/** 视口补偿已生效（或不需要补偿）时，布局回收才允许落盘。 */
export const VIEWPORT_FIT_EVENT = "vela:viewport-fit";

type MonitorRow = {
  id: number;
  width: number;
  height: number;
  scale?: number;
};

/**
 * 实际视口 / 应有视口 → 补偿 zoom。
 *
 * 正常 150%：actual=1707、expected=1707 → 1；
 * DPR 卡成 200%：actual=1280、expected=1707 → 0.75。
 */
export function computeDpiFit(actualW: number, actualH: number, expectedW: number, expectedH: number): number {
  if (!(actualW > 0 && actualH > 0 && expectedW > 0 && expectedH > 0)) return 1;
  const fitW = actualW / expectedW;
  const fitH = actualH / expectedH;
  if (!Number.isFinite(fitW) || !Number.isFinite(fitH)) return 1;
  // 两轴应同比例；取较小值保证内容不会溢出。差异过大（滚动条/异常窗口）
  // 也按较小值兜底，宁可留一点空也不裁内容。
  const fit = Math.min(fitW, fitH);
  if (Math.abs(fit - 1) < 0.01) return 1;
  /* 只补偿“视口变小”（DPR 偏高）方向。待机/解锁瞬间 window scale 可能
     短暂报成 200%（此时 expected=1280、actual=1722），fit>1 若照单全收会
     把本来正确的画面放大裁掉；放大方向一律不补偿。 */
  if (fit > 1) return 1;
  // 0.1% 精度足够：显示器尺寸是整数、scale 半档，1/10000 只会带来无意义抖动。
  return Math.round(Math.max(0.5, fit) * 1000) / 1000;
}

/** claim 期间禁止自动 clump 落盘；显示器枚举失败时放行，避免永久跳过。 */
let fitReady = false;

/**
 * 布局回收是否可以按当前视口写盘。
 *
 * 浏览器模式 / 非 widget 窗直接放行；widget 窗在首次完成两次一致的视口
 * 读数后放行，resize/唤醒期间重新置 false，防止瞬态视口把坐标夹坏。
 */
export function isDpiFitReady(): boolean {
  return !isTauri() || fitReady;
}

const readAppliedFit = (): number => {
  const raw = parseFloat(document.documentElement.style.getPropertyValue("--dpi-fit"));
  return Number.isFinite(raw) && raw > 0 ? raw : 1;
};

export function useDpiFit(): void {
  const label = isTauri() ? currentWindowLabel() : null;
  const isWidget = label?.startsWith("widget-") ?? false;
  const screen = /#screen=(\d+)/.exec(window.location.hash)?.[1] ?? "0";
  // fit 变化时重渲本画布：Dock / 侧栏 / 弹层在 render 期读 layoutViewport()。
  const [, forceRender] = useState(0);

  useEffect(() => {
    if (!isTauri() || !isWidget) {
      fitReady = true;
      return;
    }
    let disposed = false;
    let timer = 0;
    let candidate = -1;
    let stable = 0;

    const setFit = (fit: number) => {
      const root = document.documentElement;
      const prev = readAppliedFit();
      if (Math.abs(prev - fit) < 0.005) return;
      if (fit === 1) root.style.removeProperty("--dpi-fit");
      else root.style.setProperty("--dpi-fit", String(fit));
      forceRender((n) => n + 1);
      window.dispatchEvent(new Event(VIEWPORT_FIT_EVENT));
    };

    const apply = async () => {
      try {
        const monitors = (await listMonitors()) as MonitorRow[];
        if (disposed) return;
        const m = monitors?.find((x) => String(x.id) === screen);
        if (!m) {
          fitReady = true;
          return;
        }
        const scale = typeof m.scale === "number" && m.scale > 0 ? m.scale : 1;
        const next = computeDpiFit(window.innerWidth, window.innerHeight, m.width / scale, m.height / scale);
        if (Math.abs(next - candidate) > 0.005) {
          candidate = next;
          stable = 1;
        } else {
          stable += 1;
        }
        // 连续两拍一致才认：待机/解锁瞬间 scale 与 WebView DPR 会短暂交叉，
        // 单拍就把 fit 落到 DOM 会让画面来回跳。
        if (stable < 2) {
          schedule(320);
          return;
        }
        fitReady = true;
        setFit(next);
      } catch (err) {
        // 枚举失败不把布局回收永久闸死；保留上一次 fit（通常为 1）。
        console.warn("[dpi-fit] list_monitors failed", err);
        fitReady = true;
      }
    };

    /**
     * @param soft - 软调度：不改 `fitReady`（F1-10）。
     *
     * 硬调度（resize / 可见性 / 唤醒后补拍）时视口可能是瞬态值，必须先闸死
     * 「允许回收」等两拍一致；但 `window.focus` 本身不改变视口尺寸——若它也
     * 翻 `fitReady=false`，一次恰好落在 1s 回收防抖窗口内的 focus 会让
     * `reclampLayoutToViewport` 直接早退，等价于静默跳过回收。软调度只重读
     * 一遍监控器：真变了会在 `apply` 里因 candidate 抖动自动转成硬调度。
     */
    const schedule = (delay = 320, soft = false) => {
      if (disposed) return;
      if (!soft) fitReady = false;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void apply(), delay);
    };

    fitReady = false;
    void apply();
    const onResize = () => schedule(320);
    const onFocus = () => schedule(320, true);
    const onVisible = () => {
      if (document.visibilityState === "visible") schedule(320);
    };
    window.addEventListener("resize", onResize);
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    // 唤醒后 WebView2 的 DPR 可能晚于拓扑事件几秒才落定，补两拍。
    const late = [window.setTimeout(() => schedule(0), 1500), window.setTimeout(() => schedule(0), 4000)];

    return () => {
      disposed = true;
      window.clearTimeout(timer);
      for (const t of late) window.clearTimeout(t);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
      /* F1-10：卸载时复位闸门并补一次命中重采。`fitReady` 是模块级状态，
         这里不复位的话下一次挂载会继承 false（要等两拍读数才回 true）；撤掉
         `--dpi-fit` 会让整页 gBCR 视觉坐标同步变化，命中表若还在（窗口销毁
         顺序不保证）必须收到一次「几何已变」的通知。 */
      const hadFit = readAppliedFit() !== 1;
      document.documentElement.style.removeProperty("--dpi-fit");
      fitReady = true;
      if (hadFit) window.dispatchEvent(new Event(VIEWPORT_FIT_EVENT));
    };
  }, [isWidget, screen]);
}
