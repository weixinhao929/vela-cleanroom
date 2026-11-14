/**
 * 侧栏「视图」分区：视图折叠行 → 编组节点 → 成员三级树，末尾是「添加视图」。
 *
 * 子列表里编组作为中间节点（视图 → 编组 → 成员）：行点击进编组设置页（组级
 * 透明度/成员管理），箭头展开成员子列表；顺序按实例 z 序穿插输出——编组节点
 * 在该组成员首次出现的位置输出（与桌面视觉顺序一致），其余成员归入编组子列表
 * 不再平铺。
 */
import { ChevronDown, Layers, LayoutGrid, Plus } from "lucide-react";
import type { Dispatch, ReactNode, SetStateAction } from "react";

import { useT } from "../../../i18n-lite";
import { widgetDisplayName } from "../../../widget/display-name";
import { getWidgetMeta } from "../../../widget/registry";
import type { ViewDef, WidgetGroup, WidgetInstance } from "../../../widget/widget-store";
import { hueChipStyle, VIEW_HUE } from "./sidebar-hue";
import { SidebarSlideBar } from "./sidebar-slide-bar";

type SidebarViewsProps = {
  page: string;
  navigate: (page: string) => void;
  views: readonly ViewDef[];
  viewWidgetCounts: Record<string, number>;
  viewWidgetIds: Record<string, WidgetInstance[]>;
  viewGroups: Record<string, WidgetGroup[]>;
  expandedViews: Record<string, boolean>;
  onExpandedViews: Dispatch<SetStateAction<Record<string, boolean>>>;
  expandedGroups: Record<string, boolean>;
  onExpandedGroups: Dispatch<SetStateAction<Record<string, boolean>>>;
  activeView: string;
  onActiveView: (view: string) => void;
  onAddView: () => void;
};

export function SidebarViews({
  page,
  navigate,
  views,
  viewWidgetCounts,
  viewWidgetIds,
  viewGroups,
  expandedViews,
  onExpandedViews,
  expandedGroups,
  onExpandedGroups,
  activeView,
  onActiveView,
  onAddView
}: SidebarViewsProps) {
  const tr = useT();
  return (
    <div className="tm-sidebar-section">
      <div className="tm-sidebar-label">{tr("视图")}</div>
      <SidebarSlideBar page={page} />
      {views.map((v) => {
        const expanded = expandedViews[v.id] ?? page === `view-${v.id}`;
        const viewWidgetCount = viewWidgetCounts[v.id] ?? 0;
        return (
          <div key={v.id} className="tm-sidebar-view">
            <div
              role="button"
              tabIndex={0}
              className={`tm-sidebar-item${page === `view-${v.id}` ? " active" : ""}`}
              style={hueChipStyle(VIEW_HUE)}
              onClick={() => {
                navigate(`view-${v.id}`);
                onExpandedViews((prev) => ({ ...prev, [v.id]: true }));
              }}
              onKeyDown={(e) => {
                /* P2-38：视图行同理——箭头的 Enter / Space 冒泡到这里
                   会被 preventDefault 掉原生 click 并跳去视图页。 */
                if (e.target !== e.currentTarget) return;
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  navigate(`view-${v.id}`);
                  onExpandedViews((prev) => ({ ...prev, [v.id]: true }));
                }
              }}
              aria-current={page === `view-${v.id}` ? "page" : undefined}
            >
              <span className="tm-nav-ic" aria-hidden="true">
                <LayoutGrid size={16} />
              </span>
              <span className="tm-sidebar-item-title">{v.name}</span>
              <span className="tm-sidebar-count">{viewWidgetCount}</span>
              <button
                type="button"
                className="tm-sidebar-chevron-btn"
                aria-expanded={expanded}
                aria-label={expanded ? tr("收起") : tr("展开")}
                onClick={(e) => {
                  e.stopPropagation();
                  onExpandedViews((prev) => ({ ...prev, [v.id]: !expanded }));
                }}
              >
                <ChevronDown size={14} className={`tm-sidebar-chevron${expanded ? " open" : ""}`} />
              </button>
            </div>
            {/* #89 折叠子列表：常驻挂载 + grid-rows 展开/收拢过渡，收起不再瞬间消失。
                inert：收起时子树整体移出焦点序列与交互——CSS 的
                pointer-events:none 挡不住键盘 Tab，且 aria-hidden 包可聚焦
                元素本身违规（焦点会"消失"在隐形按钮上）。 */}
            <div className={`tm-sidebar-sub-wrap${expanded ? " open" : ""}`} aria-hidden={!expanded} inert={!expanded}>
              <div className="tm-sidebar-sub">
                {(() => {
                  const instances = viewWidgetIds[v.id] ?? [];
                  const groups = viewGroups[v.id] ?? [];
                  if (instances.length === 0 && groups.length === 0) {
                    return <div className="tm-sidebar-sub-empty">{tr("无小组件")}</div>;
                  }
                  const memberButton = (inst: WidgetInstance) => {
                    const meta = getWidgetMeta(inst.type);
                    const Icon = meta?.icon ?? LayoutGrid;
                    return (
                      <button
                        key={inst.id}
                        type="button"
                        className="tm-sidebar-sub-item"
                        onClick={() => {
                          if (activeView !== v.id) onActiveView(v.id);
                          onExpandedViews((prev) => ({ ...prev, [v.id]: true }));
                          navigate(`widget-config-${inst.id}`);
                        }}
                      >
                        <Icon size={14} />
                        {widgetDisplayName(inst.type, inst.id, instances, tr)}
                      </button>
                    );
                  };
                  /* 编组作为中间节点（视图 → 编组 → 成员）：行点击进编组
                     设置页（组级透明度/成员管理），箭头展开成员子列表。 */
                  const groupNode = (g: (typeof groups)[number]) => {
                    const members = g.memberIds
                      .map((id) => instances.find((i) => i.id === id))
                      .filter((i): i is WidgetInstance => !!i);
                    const gOpen = expandedGroups[g.id] ?? page === `group-config-${g.id}`;
                    return (
                      <div key={g.id} className="tm-sidebar-sub-group">
                        <div
                          role="button"
                          tabIndex={0}
                          className={`tm-sidebar-sub-item tm-sidebar-sub-group-row${page === `group-config-${g.id}` ? " active" : ""}`}
                          onClick={() => {
                            if (activeView !== v.id) onActiveView(v.id);
                            onExpandedViews((prev) => ({ ...prev, [v.id]: true }));
                            navigate(`group-config-${g.id}`);
                          }}
                          onKeyDown={(e) => {
                            /* P2-38：编组行的箭头同理（外层 row 是
                               role=button，Enter 冒泡会 preventDefault
                               掉原生 click 并跳到组配置页）。 */
                            if (e.target !== e.currentTarget) return;
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              if (activeView !== v.id) onActiveView(v.id);
                              navigate(`group-config-${g.id}`);
                            }
                          }}
                        >
                          <Layers size={14} />
                          <span className="tm-sidebar-sub-group-name">
                            {/* R9：组名（未命名回落「编组」）——两个以上编组
                                靠「编组 · N」无法区分。 */}
                            {g.name?.trim() || tr("编组")} · {members.length}
                          </span>
                          <button
                            type="button"
                            className="tm-sidebar-chevron-btn"
                            aria-expanded={gOpen}
                            aria-label={gOpen ? tr("收起") : tr("展开")}
                            onClick={(e) => {
                              e.stopPropagation();
                              onExpandedGroups((prev) => ({ ...prev, [g.id]: !gOpen }));
                            }}
                          >
                            <ChevronDown size={12} className={`tm-sidebar-chevron${gOpen ? " open" : ""}`} />
                          </button>
                        </div>
                        <div
                          className={`tm-sidebar-sub-wrap${gOpen ? " open" : ""}`}
                          aria-hidden={!gOpen}
                          inert={!gOpen}
                        >
                          <div className="tm-sidebar-sub">
                            {members.map((m) => {
                              const meta = getWidgetMeta(m.type);
                              const Icon = meta?.icon ?? LayoutGrid;
                              return (
                                <button
                                  key={m.id}
                                  type="button"
                                  className={`tm-sidebar-sub-item${page === `widget-config-${m.id}` ? " active" : ""}`}
                                  onClick={() => {
                                    if (activeView !== v.id) onActiveView(v.id);
                                    onExpandedViews((prev) => ({ ...prev, [v.id]: true }));
                                    onExpandedGroups((prev) => ({ ...prev, [g.id]: true }));
                                    navigate(`widget-config-${m.id}`);
                                  }}
                                >
                                  <Icon size={14} />
                                  {widgetDisplayName(m.type, m.id, instances, tr)}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      </div>
                    );
                  };
                  /* 顺序：按实例 z 序穿插输出——编组节点在该组成员首次
                     出现的位置输出（与桌面视觉顺序一致），其余成员归入
                     编组子列表不再平铺。布局存储序 ≠ z 序，先按 z 排序。 */
                  const emitted = new Set<string>();
                  const nodes: ReactNode[] = [];
                  const byZ = [...instances].sort((a, b) => a.z - b.z);
                  for (const inst of byZ) {
                    const owner = groups.find((g) => g.memberIds.includes(inst.id));
                    if (!owner) {
                      nodes.push(memberButton(inst));
                      continue;
                    }
                    if (!emitted.has(owner.id)) {
                      emitted.add(owner.id);
                      nodes.push(groupNode(owner));
                    }
                  }
                  return nodes;
                })()}
              </div>
            </div>
          </div>
        );
      })}
      <button type="button" className="tm-sidebar-item" style={hueChipStyle("var(--accent)")} onClick={onAddView}>
        <span className="tm-nav-ic" aria-hidden="true">
          <Plus size={16} />
        </span>
        <span className="tm-sidebar-item-title">{tr("添加视图")}</span>
      </button>
    </div>
  );
}
