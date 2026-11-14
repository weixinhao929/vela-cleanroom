/** 侧栏「小组件」分区：图库入口（带可选类型计数）与「编辑小组件」进入桌面编辑态。 */
import { Pencil, Plus } from "lucide-react";

import { useT } from "../../../i18n-lite";
import { WIDGET_REGISTRY } from "../../../widget/registry";
import { EDIT_HUE, hueChipStyle } from "./sidebar-hue";
import { SidebarSlideBar } from "./sidebar-slide-bar";

type SidebarWidgetsProps = {
  page: string;
  navigate: (page: string) => void;
  onEditMode: () => void;
};

export function SidebarWidgets({ page, navigate, onEditMode }: SidebarWidgetsProps) {
  const tr = useT();
  return (
    <div className="tm-sidebar-section">
      <div className="tm-sidebar-label">{tr("小组件")}</div>
      <SidebarSlideBar page={page} />
      <button
        type="button"
        className="tm-sidebar-item"
        style={hueChipStyle("var(--accent)")}
        onClick={() => navigate("gallery")}
      >
        <span className="tm-nav-ic" aria-hidden="true">
          <Plus size={16} />
        </span>
        <span className="tm-sidebar-item-title">{tr("添加小组件")}</span>
        {/* 侧栏计数与图库页「全部」同口径：排除 dockOnly 与 hidden（内部类型）。 */}
        <span className="tm-sidebar-count">{WIDGET_REGISTRY.filter((w) => !w.dockOnly && !w.hidden).length}</span>
      </button>
      <button type="button" className="tm-sidebar-item" style={hueChipStyle(EDIT_HUE)} onClick={onEditMode}>
        <span className="tm-nav-ic" aria-hidden="true">
          <Pencil size={16} />
        </span>
        <span className="tm-sidebar-item-title">{tr("编辑小组件")}</span>
      </button>
    </div>
  );
}
