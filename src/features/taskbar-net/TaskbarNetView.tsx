/**/
import { useEffect, useRef, useState } from "react";
import { selectNetworkRows, useNetRate, useSystemBroadcast } from "../../lib/system-stats";
import { setTaskbarNetWidth } from "../../lib/taskbar-net";
import { isTauri } from "../../lib/tauri";
import { useT } from "../../i18n-lite";
/* F6：样式随组件走——主入口不再静态携带本窗样式（60KB），App 的懒加载 /
   taskbar-net 精简入口各自经 chunk 引用加载同一份 CSS。 */
import "../../styles/feature-taskbar-net.css";

/**
 * 量出「装下当前两个数字所需宽度」（含内层左右 padding）。
 *
 * FF-08：必须量 `max-content` 的内层，不能量 `inset:0` 的根元素——根元素填满
 * 窗口，内容比窗窄时它的 `scrollWidth` 返回的是**窗宽本身**，于是上报宽度只增
 * 不减（棘轮），窗宽永远停在历史最大值。内层是 `width:max-content; flex:none`
 * 的不可见包装层，`offsetWidth` 恒为真实内容宽。jsdom 无布局时返回 0，
 * 调用方据此跳过上报。
 *
 * @param el - 内层内容元素（`ref` 指向的节点，可能尚未挂载）。
 * @returns 内容宽度（px）；不可测时为 0。
 */
export function measureContentWidth(el: HTMLElement | null): number {
  if (!el) return 0;
  const w = el.offsetWidth;
  return Number.isFinite(w) && w > 0 ? Math.round(w) : 0;
}

/**
 * 是否需要上报宽度变化（纯函数，便于单测）。
 *
 * @param prev - 上次已上报的宽度（0 = 从未上报）。
 * @param next - 本次实测宽度（0 = 不可测 / 无内容）。
 * @returns true 表示宽度有变化且可上报——内容变窄时同样会上报（不再棘轮）。
 */
export function shouldReportWidth(prev: number, next: number): boolean {
  return next > 0 && next !== prev;
}

export function TaskbarNetView() {
  const tr = useT();
  // P2-12：netOnly——本窗只消费 networks，Rust 据此在无全量订阅者时跳过
  // CPU/GPU/磁盘/电池采样，不再把全系统遥测钉在 1Hz。
  const frame = useSystemBroadcast(1, { netOnly: true });
  const { fmt, swap } = useNetRate();
  const agg = selectNetworkRows(frame?.networks ?? [], "aggregate", "", tr("合计"))[0];
  const contentRef = useRef<HTMLDivElement>(null);
  const lastWidthRef = useRef(0);
  const lastFrameAtRef = useRef(0);
  const [stale, setStale] = useState(true);

  // P2-13：陈旧检测——广播停帧（presence 暂停/引擎降级）超 2.5s 视为数据过期。
  useEffect(() => {
    if (frame) {
      lastFrameAtRef.current = Date.now();
      setStale(false);
    }
  }, [frame]);
  useEffect(() => {
    const id = window.setInterval(() => {
      setStale(Date.now() - lastFrameAtRef.current > 2_500);
    }, 1_000);
    return () => window.clearInterval(id);
  }, []);

  const live = frame && !stale ? agg : null;
  const downText = live ? fmt(swap ? live.tx : live.rx) : "—";
  const upText = live ? fmt(swap ? live.rx : live.tx) : "—";
  const downArrow = swap ? "↑" : "↓";
  const upArrow = swap ? "↓" : "↑";

  // P1-5 / FF-08：内容宽度实测上报。量的是 `max-content` 的不可见内层
  // （`.taskbar-net-content`），不是 `inset:0` 的根元素——根元素填满窗口，
  // 内容比窗窄时 scrollWidth 恒等于窗宽，上报宽度只会往上棘轮。
  // 依赖是**渲染出来的文本 / 箭头方向**（格式档位、上下行交换、帧数据都经
  // fmt 落在这里）：只有可见内容变了才重量，不再每次 1Hz 重渲都测量。
  useEffect(() => {
    if (!isTauri()) return;
    const w = measureContentWidth(contentRef.current);
    if (!shouldReportWidth(lastWidthRef.current, w)) return;
    lastWidthRef.current = w;
    void setTaskbarNetWidth(w).catch(() => {});
  }, [downText, upText, downArrow, upArrow]);

  return (
    /* P3-21（第三轮审查修复）：容器去 role="status"、降为普通 div——live
       region 语义下 1Hz 数字刷新会让读屏每秒播报一遍；数字区（两个
       taskbar-net-item）整体 aria-hidden 移出可访问性树，读屏用户不再被
       刷新轰炸（纯展示 HUD，无可操作语义，隐藏无损）。 */
    <div className="taskbar-net">
      <div ref={contentRef} className="taskbar-net-content">
        <span className={`taskbar-net-item ${swap ? "taskbar-net-up" : "taskbar-net-down"}`} aria-hidden="true">
          <span className="taskbar-net-arrow" aria-hidden="true">
            {downArrow}
          </span>
          {downText}
        </span>
        <span className={`taskbar-net-item ${swap ? "taskbar-net-down" : "taskbar-net-up"}`} aria-hidden="true">
          <span className="taskbar-net-arrow" aria-hidden="true">
            {upArrow}
          </span>
          {upText}
        </span>
      </div>
    </div>
  );
}
