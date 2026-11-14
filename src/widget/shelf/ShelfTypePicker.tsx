/**
 * 侧栏「＋ 添加组件」的类型选择器（玻璃弹层）。
 *
 * 与灵动岛的 DockTypePicker 同形，但筛选口径不同：侧栏只允许**画布型**组件
 * （`dockOnly` / `hidden` 一律不出现——杂项这类只有迷你形态的类型进了侧栏
 * 只剩一块提示牌）。搜索走 match-tier 五级评分 + 拼音首字母，键序与命中
 * 排序复用同一套，不另造打分表。
 */
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Search, X } from "lucide-react";
import { useT } from "../../i18n-lite";
import { scoreMatch } from "../../lib/match-tier";
import { pinyinInitials } from "../../lib/pinyin";
import { uiZoom } from "../../lib/ui-zoom";
import { WIDGET_REGISTRY, type WidgetMeta } from "../registry";
import { usePopoverShell } from "../use-popover-shell";
import type { PopoverAnchor } from "../WidgetConfigPopover";
import { canEnterShelf } from "./shelf-logic";

/** 弹层的内联样式：滚动定位之外还要带一份侧栏字号倍率（portal 到 body 后
    不再继承 `.widget-shelf` 的自定义属性）。 */
type PickerStyle = React.CSSProperties & { "--shelf-font-scale": number };

type ShelfTypePickerProps = {
  /** 「＋」按钮的视口矩形（open 翻真时取一次快照）。 */
  anchor: PopoverAnchor;
  open: boolean;
  /** 侧栏字号倍率（弹层 portal 到 body 后不再继承 `.widget-shelf` 的令牌）。 */
  fontScale: number;
  onClose: () => void;
  onPick: (type: string) => void;
};

/** 可选类型（画布型）：侧栏不接受 dockOnly / hidden。 */
function shelfPickableTypes(): WidgetMeta[] {
  return WIDGET_REGISTRY.filter((m) => canEnterShelf(m));
}

export function ShelfTypePicker({ anchor, open, fontScale, onClose, onPick }: ShelfTypePickerProps) {
  const tr = useT();
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  /* 列表 / 选项的 id：输入框靠 aria-activedescendant 把高亮项报给读屏——
     否则键盘上下移动时光标选中项在视觉上变了、读屏一声不响。 */
  const listId = useId();
  const optionId = (type: string) => `${listId}-${type}`;

  /* 锚点来自「＋」按钮 gBCR（视觉坐标）：除回布局单位再交给弹层壳。
     选择器语义：resize 即关闭（锚点快照已陈旧）、不循环 Tab（选项靠
     aria-activedescendant 导航）、落焦到搜索框、`[data-picker-ignore]` 控件
     （侧栏头部钉住按钮）不触发外点关闭。 */
  const layoutAnchor = useMemo(() => {
    const z = uiZoom();
    return { x: anchor.x / z, y: anchor.y / z, w: anchor.w / z, h: anchor.h / z };
  }, [anchor]);
  const { ref, visible, closing, style } = usePopoverShell({
    open,
    anchor: layoutAnchor,
    onClose,
    closeOnResize: true,
    trapTab: false,
    initialFocusRef: inputRef,
    ignoreOutsideSelector: "[data-picker-ignore]"
  });

  /* open 翻真：清空搜索与高亮（锚点快照与落焦由弹层壳统一处理）。 */
  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActive(0);
  }, [open]);

  const items = useMemo(() => {
    const list = shelfPickableTypes();
    const q = query.trim();
    if (!q) return list;
    return list
      .map((meta) => ({
        meta,
        score: scoreMatch(
          {
            name: tr(meta.name),
            generic: tr(meta.desc),
            keywords: pinyinInitials(meta.name) || undefined,
            id: meta.type
          },
          q
        )
      }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((x) => x.meta);
  }, [query, tr]);

  /* 高亮下标可能因搜索缩减而越界（active 是独立 state）：钳一次再拿去读屏与回车，
     否则 aria-activedescendant 会指向一个不存在的 option、回车也招不到人。 */
  const activeIdx = items.length === 0 ? -1 : Math.min(active, items.length - 1);
  const activeItem = activeIdx >= 0 ? items[activeIdx] : undefined;

  /* 外点关闭 / Esc / resize 关闭均由弹层壳统一处理（见上方 usePopoverShell；
     钉住按钮的 `[data-picker-ignore]` 豁免也在壳的参数里）。 */

  if (!visible) return null;

  const pick = (meta: WidgetMeta | undefined) => {
    if (!meta) return;
    onPick(meta.type);
    onClose();
  };

  /* 壳给的是滚动定位的内联样式；侧栏字号倍率必须随 style 一起带——portal 到
     body 后不再继承 `.widget-shelf` 的自定义属性。 */
  const pickerStyle: PickerStyle = { ...style, "--shelf-font-scale": fontScale };

  /* Portal 到 body：`.widget-shelf` 带 backdrop-filter + overflow:hidden，
     会为 fixed 后代建立包含块并裁剪，弹层留在里面会被面板边缘切掉。 */
  return createPortal(
    <div
      ref={ref}
      className={`widget-shelf-picker${closing ? " is-closing" : ""}`}
      style={pickerStyle}
      role="dialog"
      aria-label={tr("添加组件到侧栏")}
      data-interactive
    >
      <div className="widget-shelf-picker-search">
        <Search size={14} />
        <input
          ref={inputRef}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
          }}
          placeholder={tr("搜索小组件")}
          aria-label={tr("搜索小组件")}
          role="combobox"
          aria-expanded
          aria-haspopup="listbox"
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={activeItem ? optionId(activeItem.type) : undefined}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setActive((i) => Math.min(items.length - 1, i + 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setActive((i) => Math.max(0, i - 1));
            } else if (e.key === "Enter") {
              /* IME 组合期回车是「选字」，不是「提交选中项」。 */
              if (e.nativeEvent.isComposing) return;
              e.preventDefault();
              pick(activeItem);
            }
          }}
        />
        {query && (
          <button
            className="widget-shelf-picker-clear"
            onClick={() => setQuery("")}
            aria-label={tr("清空")}
            data-interactive
          >
            <X size={13} />
          </button>
        )}
      </div>
      <div className="widget-shelf-picker-list" role="listbox" id={listId} aria-label={tr("组件类型")}>
        {items.length === 0 && <div className="widget-shelf-picker-empty">{tr("没有匹配的小组件")}</div>}
        {items.map((meta, i) => {
          const Icon = meta.icon;
          return (
            <button
              key={meta.type}
              id={optionId(meta.type)}
              role="option"
              aria-selected={i === activeIdx}
              /* 选项用 aria-activedescendant 导航，不再占 Tab 位（否则 Tab 会
                 逐个穿过几十个选项，才轮到弹层外的控件）。 */
              tabIndex={-1}
              className={`widget-shelf-picker-item${i === activeIdx ? " active" : ""}`}
              title={tr(meta.desc)}
              onPointerEnter={() => setActive(i)}
              onClick={() => pick(meta)}
              data-interactive
            >
              <Icon size={15} />
              <span className="widget-shelf-picker-name">{tr(meta.name)}</span>
              <span className="widget-shelf-picker-desc">{tr(meta.desc)}</span>
            </button>
          );
        })}
      </div>
    </div>,
    document.body
  );
}
