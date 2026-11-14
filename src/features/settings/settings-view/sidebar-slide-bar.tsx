/* 五.7 侧栏滑移指示条（组内）：量测本组顶层 .active 项几何，3px accent 圆棒
   平滑跟随（与 Segmented 滑动胶囊同语言）；active 不在本组时淡出。只做组内
   滑移——跨组共享一根指示条的 #90 方案此前已被产品决策否决（M3 药丸取代），
   组内滑动 + 跨组淡出淡入不与之冲突。折叠展开 / 界面缩放经 ResizeObserver
   与每次渲染后的重测保持对位。 */
import { useLayoutEffect, useRef, useState } from "react";

export function SidebarSlideBar({ page }: { page: string }) {
  const sectionRef = useRef<HTMLDivElement>(null);
  const [bar, setBar] = useState<{ y: number; h: number; on: boolean }>({ y: 0, h: 0, on: false });
  useLayoutEffect(() => {
    const section = sectionRef.current;
    if (!section) return;
    const el =
      section.querySelector<HTMLElement>(
        ":scope > .tm-sidebar-item.active, :scope > .tm-sidebar-view > .tm-sidebar-item.active"
      ) ?? null;
    if (!el) {
      setBar((b) => (b.on ? { ...b, on: false } : b));
      return;
    }
    const y = el.offsetTop;
    const h = el.offsetHeight;
    setBar((b) => (b.y === y && b.h === h && b.on ? b : { y, h, on: true }));
  }, [page]);
  useLayoutEffect(() => {
    const section = sectionRef.current;
    if (!section || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      const el =
        section.querySelector<HTMLElement>(
          ":scope > .tm-sidebar-item.active, :scope > .tm-sidebar-view > .tm-sidebar-item.active"
        ) ?? null;
      setBar((b) => (el ? { y: el.offsetTop, h: el.offsetHeight, on: true } : b.on ? { ...b, on: false } : b));
    };
    const ro = new ResizeObserver(measure);
    ro.observe(section);
    return () => ro.disconnect();
  }, []);
  return (
    <span
      className={`tm-sidebar-slidebar${bar.on ? " on" : ""}`}
      style={{ transform: `translateY(${bar.y}px)`, height: bar.h }}
      aria-hidden="true"
    />
  );
}
