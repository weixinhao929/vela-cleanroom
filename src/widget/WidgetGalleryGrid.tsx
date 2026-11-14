/**
 * 图库卡片网格（§2.3）：桌面图库的富卡片与设置页 `WidgetPicker` 的紧凑卡片共用
 * 同一套「点击 = 添加」的键盘/按压/打勾反馈，只有外壳类名不同。
 *
 * 两个入口继续各用既有类名（`.widget-gallery-*` / `.widget-picker-*`）——
 * 视觉在本轮不变；`wg-*` 语义类不作为空壳预留（没有样式规则时会变成死类名）。
 * picker 只传单节且**不包分节容器**：`.widget-picker-grid` 是弹层里唯一的
 * 滚动区（`flex:1; overflow-y:auto`），多包一层会让 34 类长列表被面板裁掉。
 */
import { Check, Dock, Plus } from "lucide-react";
import { useT } from "../i18n-lite";
import type { GalleryGroup } from "./gallery-model";
import { galleryScopeOf } from "./gallery-model";
import type { WidgetMeta } from "./registry";

type Props = {
  variant: "canvas" | "picker";
  /** 分节结果（picker 传单节即可）。 */
  groups: readonly GalleryGroup[];
  /** canvas：「全部」视图显示每节标题。 */
  showCategoryLabels?: boolean;
  categoryLabel?: (category: GalleryGroup["category"]) => string;
  emptyLabel?: string;
  /** 空态容器类名（两个入口各有既有样式：图库 `.widget-gallery-empty`、设置弹层 `.tm-placeholder`）。 */
  emptyClass?: string;
  justAdded?: string | null;
  closingTypes?: ReadonlySet<string>;
  pressedType?: string | null;
  onPress?: (type: string) => void;
  onRelease?: (type: string) => void;
  onAdd: (w: WidgetMeta) => void;
  /** canvas：某类型的「入岛」按钮禁用态（同类型磁贴已在岛上）。 */
  islanded?: (type: string) => boolean;
  onDockAdd?: (w: WidgetMeta) => void;
};

export function WidgetGalleryGrid({
  variant,
  groups,
  showCategoryLabels,
  categoryLabel,
  emptyLabel,
  emptyClass = "widget-gallery-empty",
  justAdded,
  closingTypes,
  pressedType,
  onPress,
  onRelease,
  onAdd,
  islanded,
  onDockAdd
}: Props) {
  const tr = useT();
  const count = groups.reduce((n, g) => n + g.items.length, 0);
  if (count === 0 && emptyLabel) return <div className={emptyClass}>{emptyLabel}</div>;

  const renderCard = (w: WidgetMeta) => {
    const Icon = w.icon;
    const added = justAdded === w.type;
    const closing = closingTypes?.has(w.type) ?? false;
    const pressed = pressedType === w.type;
    const island = islanded?.(w.type) ?? false;
    const scope = galleryScopeOf(w.type, tr);
    /* 两个入口的差异只在外壳：canvas 富卡片（名称 + 描述 + 悬停双圆钮），
       picker 紧凑按钮（图标 + 名称）。键盘契约相同（Enter / Space 添加）。 */
    const cls =
      variant === "canvas"
        ? `widget-gallery-card${added ? " just-added" : ""}${closing ? " is-closing" : ""}${pressed ? " is-pressed" : ""}`
        : "widget-picker-card is-compact";
    return (
      <div
        key={w.type}
        role="button"
        tabIndex={0}
        className={cls}
        /* title 只给富卡片（旧设置页紧凑卡没有 title，且 w.desc 是未翻译的原文）。 */
        title={variant === "canvas" ? (scope ? `${w.desc} · ${scope.label}` : w.desc) : undefined}
        onClick={() => onAdd(w)}
        onKeyDown={(e) => {
          /* P3-27：卡内按钮（「添加到灵动岛」）自己处理 Enter/Space 的激活；
             冒泡到卡根会被当成「添加整卡」，键盘用户按不到那个按钮。 */
          if (e.target !== e.currentTarget) return;
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onAdd(w);
          }
        }}
        onPointerDown={() => onPress?.(w.type)}
        onPointerUp={() => onRelease?.(w.type)}
        onPointerCancel={() => onRelease?.(w.type)}
        onPointerLeave={() => onRelease?.(w.type)}
        data-interactive
      >
        {variant === "canvas" ? (
          <>
            <span className="widget-gallery-card-icon" aria-hidden="true">
              <Icon size={20} />
            </span>
            <span className="widget-gallery-card-text">
              <span className="widget-gallery-card-name">{w.name}</span>
              <span className="widget-gallery-card-desc">{w.desc}</span>
            </span>
            {/* 悬停浮现的双圆钮：右侧「+」添加入画布（添加后短变 ✓，纯展示）；
                左侧「岛」把类型加入灵动岛（原预览面板入口收编），已在岛上→禁用。 */}
            {onDockAdd ? (
              <button
                type="button"
                className="widget-gallery-card-dock"
                onClick={(e) => {
                  e.stopPropagation();
                  onDockAdd(w);
                }}
                disabled={island}
                aria-label={tr(island ? "已在灵动岛" : "添加到灵动岛")}
                title={tr(island ? "已在灵动岛" : "添加到灵动岛")}
                data-interactive
              >
                <Dock size={13} />
              </button>
            ) : null}
            <span className="widget-gallery-card-add" aria-hidden="true">
              {added ? <Check size={14} /> : <Plus size={14} />}
            </span>
          </>
        ) : (
          <>
            <Icon size={18} />
            <span>{tr(w.name)}</span>
          </>
        )}
      </div>
    );
  };

  return (
    <>
      {groups.map((g) =>
        variant === "picker" ? (
          /* picker：单节、无分节容器——保持 `.widget-picker-grid` 是弹层内
             唯一可滚动元素（包一层分节盒会让长列表被 max-height 裁掉）。 */
          <div key={g.category} className={`widget-picker-grid${pressedType ? " absorb" : ""}`}>
            {g.items.map(renderCard)}
          </div>
        ) : (
          <div className="widget-gallery-cat" key={g.category}>
            {showCategoryLabels && categoryLabel ? (
              <div className="widget-gallery-cat-label">{categoryLabel(g.category)}</div>
            ) : null}
            <div className={`widget-gallery-grid${pressedType ? " absorb" : ""}`}>{g.items.map(renderCard)}</div>
          </div>
        )
      )}
      {count === 0 && !emptyLabel ? <div className="widget-gallery-empty">{tr("没有匹配的小组件")}</div> : null}
    </>
  );
}
