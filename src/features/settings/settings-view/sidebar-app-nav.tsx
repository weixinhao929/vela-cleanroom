/**
 * 侧栏「应用设置」分区（M3 单行列表）：彩色圆形图标芯片（--h 色相）+ 名称 +
 * 行尾计数/箭头。
 *
 * 「灵动岛」是折叠行：下方常驻挂载磁贴子列表，点磁贴直达其配置页（绑定实例 →
 * 实例页；无实例 → 磁贴页），与「视图」的折叠子列表同一交互。
 *
 * `group` 把**相邻**的几项标成一组（渲染时包一层 `.tm-nav-group` + `is-group-*`
 * 标记，样式钩子留给后续的分隔间距 / 背景块）：
 * 「应用 Dock 栏 + 灵动岛」同为桌面常驻面（栏=底边常用，岛=顶边扫一眼），
 * 顺序必须是应用栏在前——它贴着灵动岛上方，也是用户要求的「连着」的形态。
 * 分组左轨（竖线）已按用户反馈移除，见 settings.css 的 `.tm-nav-group`。
 */
import { ChevronDown, LayoutGrid } from "lucide-react";
import type { Dispatch, SetStateAction } from "react";

import { useT } from "../../../i18n-lite";
import { getWidgetMeta } from "../../../widget/registry";
import type { DockTile } from "../../../widget/widget-store";
import { MISC_TYPE } from "../../../widget/widgets/misc/MiscBoardPanel";
import { sanitizeMiscItems } from "../../../widget/widgets/misc/misc-layout";
import { SETTINGS_NAV_ITEMS, settingsPageParam } from "../settings-pages";
import { hueChipStyle } from "./sidebar-hue";
import { SidebarSlideBar } from "./sidebar-slide-bar";

const NAV_ITEMS = SETTINGS_NAV_ITEMS;

type SidebarAppNavProps = {
  page: string;
  navigate: (page: string) => void;
  dockTiles: readonly DockTile[];
  dockOpen: boolean;
  onDockOpenChange: Dispatch<SetStateAction<boolean>>;
  miscOpen: Record<string, boolean>;
  onMiscOpenChange: Dispatch<SetStateAction<Record<string, boolean>>>;
};

export function SidebarAppNav({
  page,
  navigate,
  dockTiles,
  dockOpen,
  onDockOpenChange,
  miscOpen,
  onMiscOpenChange
}: SidebarAppNavProps) {
  const tr = useT();
  return (
    <div className="tm-sidebar-section">
      <div className="tm-sidebar-label">{tr("应用设置")}</div>
      <SidebarSlideBar page={page} />
      {NAV_ITEMS.map((item, navIdx) => {
        /* 成组标记：同一 `group` 的**相邻**项共享一条左轨（CSS 画）。
           不做 DOM 包裹——灵动岛那一项本身就是折叠容器（.tm-sidebar-view），
           再包一层会让子列表的缩进与展开状态跟着改，风险远大于收益。 */
        const prevGroup = navIdx > 0 ? NAV_ITEMS[navIdx - 1].group : undefined;
        const nextGroup = navIdx + 1 < NAV_ITEMS.length ? NAV_ITEMS[navIdx + 1].group : undefined;
        const groupCls = item.group
          ? ` tm-nav-group${item.group !== prevGroup ? " is-group-start" : ""}${
              item.group !== nextGroup ? " is-group-end" : ""
            }`
          : "";
        if (item.id !== "dock") {
          const Icon = item.icon;
          const active = page === item.id;
          return (
            <button
              key={item.id}
              type="button"
              className={`tm-sidebar-item${active ? " active" : ""}${groupCls}`}
              style={hueChipStyle(item.hue)}
              onClick={() => navigate(item.id)}
              aria-current={active ? "page" : undefined}
            >
              <span className="tm-nav-ic" aria-hidden="true">
                <Icon size={16} />
              </span>
              <span className="tm-sidebar-item-title">{tr(item.name)}</span>
            </button>
          );
        }
        /* 灵动岛折叠行：子列表 = 岛上磁贴，点击直达磁贴 / 实例配置页（类似视图）。 */
        const active =
          page === "dock" ||
          settingsPageParam(page, "dock-tile") !== null ||
          settingsPageParam(page, "dock-tile-item") !== null;
        const expanded = dockOpen || active;
        return (
          <div key={item.id} className={`tm-sidebar-view${groupCls}`}>
            {/* 外层用 div[role=button]：行内还嵌着「展开/收起」真按钮，
                button 套 button 是非法 HTML（validateDOMNesting 报错、a11y 树降级）。 */}
            <div
              role="button"
              tabIndex={0}
              className={`tm-sidebar-item${active ? " active" : ""}`}
              style={hueChipStyle(item.hue)}
              onClick={() => {
                navigate("dock");
                onDockOpenChange(true);
              }}
              onKeyDown={(e) => {
                /* P2-38：箭头按钮的 Enter / Space 会冒泡到这里——
                   不判 target 就 preventDefault 掉原生 click，反而把
                   用户从侧栏拽到「灵动岛」页。只有焦点在本行时才处理。 */
                if (e.target !== e.currentTarget) return;
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  navigate("dock");
                  onDockOpenChange(true);
                }
              }}
              aria-current={page === "dock" ? "page" : undefined}
            >
              <span className="tm-nav-ic" aria-hidden="true">
                <item.icon size={16} />
              </span>
              <span className="tm-sidebar-item-title">{tr(item.name)}</span>
              <span className="tm-sidebar-count">{dockTiles.length}</span>
              <button
                type="button"
                className="tm-sidebar-chevron-btn"
                aria-expanded={expanded}
                aria-label={expanded ? tr("收起") : tr("展开")}
                onClick={(e) => {
                  e.stopPropagation();
                  onDockOpenChange((v) => !v);
                }}
              >
                <ChevronDown size={14} className={`tm-sidebar-chevron${expanded ? " open" : ""}`} />
              </button>
            </div>
            <div className={`tm-sidebar-sub-wrap${expanded ? " open" : ""}`} aria-hidden={!expanded} inert={!expanded}>
              <div className="tm-sidebar-sub">
                {dockTiles.length === 0 && <div className="tm-sidebar-sub-empty">{tr("未添加磁贴")}</div>}
                {dockTiles.map((tile) => {
                  const meta = getWidgetMeta(tile.type);
                  const Icon = meta?.icon ?? LayoutGrid;
                  /* 「杂项」磁贴 = 下级目录：下一级是面板里的组件，组件的设置页
                     再下一级（dock-tile-item-<tileId>:<itemId>），与视图折叠同级交互。 */
                  if (tile.type === MISC_TYPE) {
                    const items = sanitizeMiscItems(tile.config?.items);
                    const target = `dock-tile-${tile.id}`;
                    const tileActive = page === target;
                    const subActive = page.startsWith(`dock-tile-item-${tile.id}:`);
                    const tileExpanded = miscOpen[tile.id] || tileActive || subActive;
                    return (
                      <div key={tile.id} className="tm-sidebar-view">
                        <div
                          role="button"
                          tabIndex={0}
                          className={`tm-sidebar-sub-item${tileActive || subActive ? " active" : ""}`}
                          onClick={() => {
                            navigate(target);
                            onMiscOpenChange((prev) => ({ ...prev, [tile.id]: true }));
                          }}
                          onKeyDown={(e) => {
                            /* P2-38：同上——箭头的 Enter / Space 不得
                               被外层行截获（否则被拽去别的页）。 */
                            if (e.target !== e.currentTarget) return;
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              navigate(target);
                              onMiscOpenChange((prev) => ({ ...prev, [tile.id]: true }));
                            }
                          }}
                          aria-current={tileActive ? "page" : undefined}
                        >
                          <Icon size={14} />
                          {meta ? tr(meta.name) : tile.type}
                          <span className="tm-sidebar-count">{items.length}</span>
                          <button
                            type="button"
                            className="tm-sidebar-chevron-btn"
                            aria-expanded={tileExpanded}
                            aria-label={tileExpanded ? tr("收起") : tr("展开")}
                            onClick={(e) => {
                              e.stopPropagation();
                              onMiscOpenChange((prev) => ({ ...prev, [tile.id]: !tileExpanded }));
                            }}
                          >
                            <ChevronDown size={14} className={`tm-sidebar-chevron${tileExpanded ? " open" : ""}`} />
                          </button>
                        </div>
                        <div
                          className={`tm-sidebar-sub-wrap${tileExpanded ? " open" : ""}`}
                          aria-hidden={!tileExpanded}
                          inert={!tileExpanded}
                        >
                          <div className="tm-sidebar-sub tm-sidebar-sub2">
                            {items.length === 0 && <div className="tm-sidebar-sub-empty">{tr("面板里还没有组件")}</div>}
                            {items.map((item) => {
                              const itemMeta = getWidgetMeta(item.type);
                              const ItemIcon = itemMeta?.icon ?? LayoutGrid;
                              const itemPage = `dock-tile-item-${tile.id}:${item.id}`;
                              return (
                                <button
                                  key={item.id}
                                  type="button"
                                  className={`tm-sidebar-sub-item${page === itemPage ? " active" : ""}`}
                                  onClick={() => navigate(itemPage)}
                                >
                                  <ItemIcon size={14} />
                                  {itemMeta ? tr(itemMeta.name) : item.type}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      </div>
                    );
                  }
                  // 磁贴设置页统一是 dock-tile-<id>：完整组件设置 + 灵动岛磁贴区
                  //（绑定实例时页面内部读写实例配置，含透明度 / 穿透）。
                  const target = `dock-tile-${tile.id}`;
                  return (
                    <button
                      key={tile.id}
                      type="button"
                      className={`tm-sidebar-sub-item${page === target ? " active" : ""}`}
                      onClick={() => navigate(target)}
                    >
                      <Icon size={14} />
                      {meta ? tr(meta.name) : tile.type}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}
