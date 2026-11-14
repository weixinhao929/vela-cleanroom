/**
 * 侧栏「显示器」动态分区：枚举到的每块屏一行（点击切换小组件管理分区并直达
 * 该屏页面），带「正在管理此屏」标记；枚举失败给可见反馈 + 重试入口，枚举为空
 * 时退回单条「显示器」入口。
 */
import { Monitor, RefreshCw } from "lucide-react";
import type { CSSProperties } from "react";

import { useT } from "../../../i18n-lite";
import type { MonitorInfo } from "../pages/DisplayPage";
import { hueChipStyle, MONITOR_HUE } from "./sidebar-hue";
import { SidebarSlideBar } from "./sidebar-slide-bar";

type SidebarMonitorsProps = {
  page: string;
  navigate: (page: string) => void;
  monitors: MonitorInfo[];
  managedScreen: string;
  failed: boolean;
  onRetry: () => void;
  onOpenMonitor: (slot: number) => void;
};

export function SidebarMonitors({
  page,
  navigate,
  monitors,
  managedScreen,
  failed,
  onRetry,
  onOpenMonitor
}: SidebarMonitorsProps) {
  const tr = useT();
  return (
    <div className="tm-sidebar-section">
      <div className="tm-sidebar-label">{tr("显示器")}</div>
      <SidebarSlideBar page={page} />
      {monitors.map((m) => {
        const active = page === `display-${m.id}`;
        const managed = managedScreen === String(m.id);
        return (
          <button
            key={m.id}
            type="button"
            className={`tm-sidebar-item${active ? " active" : ""}`}
            style={hueChipStyle(MONITOR_HUE)}
            onClick={() => onOpenMonitor(m.id)}
            aria-current={active ? "page" : undefined}
          >
            <span className="tm-nav-ic" aria-hidden="true">
              <Monitor size={16} />
            </span>
            <span className="tm-sidebar-item-title">
              {m.name}
              {m.is_primary ? tr("（主显示器）") : ""}
            </span>
            {/* P2：装饰点此前 aria-hidden——读屏对「正在管理此屏」完全
                无感；role=img + aria-label 承载 title 信息。 */}
            {managed && (
              <span
                className="tm-sidebar-managed-dot"
                title={tr("正在管理此屏的小组件")}
                role="img"
                aria-label={tr("正在管理此屏的小组件")}
              />
            )}
          </button>
        );
      })}
      {/* P2：枚举失败的可见反馈 + 重试入口（风格随侧栏空态行与 accent
          文字按钮，令牌全走 CSS 变量）。 */}
      {failed && (
        <div
          className="tm-sidebar-sub-empty"
          style={{ display: "flex", alignItems: "center", gap: 6, paddingLeft: 46 }}
        >
          <span>{tr("显示器列表获取失败")}</span>
          <button
            type="button"
            onClick={onRetry}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 4,
              color: "var(--accent)",
              font: "inherit",
              background: "none",
              border: "none",
              padding: 0,
              cursor: "pointer"
            }}
          >
            <RefreshCw size={12} />
            {tr("重试")}
          </button>
        </div>
      )}
      {monitors.length === 0 && (
        <button
          type="button"
          className={`tm-sidebar-item${page === "display" ? " active" : ""}`}
          style={{ "--h": MONITOR_HUE } as CSSProperties}
          onClick={() => navigate("display")}
        >
          <span className="tm-nav-ic" aria-hidden="true">
            <Monitor size={16} />
          </span>
          <span className="tm-sidebar-item-title">{tr("显示器")}</span>
        </button>
      )}
    </div>
  );
}
