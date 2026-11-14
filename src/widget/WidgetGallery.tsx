import { trapTabKey } from "../components/ui/use-focus-trap";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { ArrowLeft, Search, X } from "lucide-react";
import {
  preloadWidgets,
  useCategoryNames,
  useTranslatedWidgetRegistry,
  type WidgetCategory,
  type WidgetMeta
} from "./registry";
import { createDockTileAutoBound, findDockTileConflict, useWidgetStore } from "./widget-store";
import { useT } from "../i18n-lite";
import { useFocusReturn } from "../lib/use-focus-return";
import { useSafeTimeout } from "../lib/use-safe-timeout";
import { animDurations } from "../lib/durations";
import { armPopupClickShield } from "../lib/click-shield";
import { WidgetGalleryGrid } from "./WidgetGalleryGrid";
import { canAddAgain, filterGalleryItems, groupGalleryItems } from "./gallery-model";

/**
 * 桌面「添加小组件」图库：形式与设置页「添加小组件」（WidgetGalleryPage /
 * .tm-gallery-*）一致——返回 + 胶囊搜索、带计数的分类芯片、分类分节的两列
 * 圆形图标卡片，单击卡片即入画布并打勾反馈。差异只有两点：
 * ① 容器是画布上的玻璃模态而非设置页内嵌页（所有打开入口都已先进入编辑
 *   模式，收起图库即可拖拽摆放新组件）；
 * ② 卡片悬停多一枚「入岛」圆钮——原预览面板的灵动岛入口收编进卡片。
 *
 * 关闭语义：所有退出路径（遮罩 / 返回 / 关闭按钮 / Esc）都必须调用 onClose
 * 卸载本组件本身。此前这些路径只调 setEditMode(false)，导致全屏遮罩永久
 * 驻留、用户被困在添加面板里。添加本身不关闭图库（旧版双击添加即关）：
 * 与设置页一致保持打开可连续添加，反馈靠卡片打勾。
 */
/** 数据作用域标注、搜索匹配与分节口径统一在 `gallery-model`（§2.3）。 */

export function WidgetGallery({ onClose, forceClosing }: { onClose: () => void; forceClosing?: boolean }) {
  const tr = useT();
  const safeTimeout = useSafeTimeout();
  /* D3：模态对称退场——关闭后保留一拍播淡出缩离（wg-overlay/panel-out =
     --dur-fx）再真正卸载；时长经 animDurations 同步速度档，+20ms 余量防掐尾。
     forceClosing：父级强制关闭路径（退出编辑模式的防御性同步）不经过
     closeAnimated——经此标志同样进入退场态，由父级的延迟卸载窗口收尾，
     两条路径播同一套动画。 */
  const [closing, setClosing] = useState(false);
  const isClosing = closing || !!forceClosing;
  const closeAnimated = () => {
    if (closing) return;
    //
    armPopupClickShield();
    setClosing(true);
    safeTimeout(onClose, animDurations().fxMs + 20);
  };
  const catNames = useCategoryNames();
  const registry = useTranslatedWidgetRegistry();
  /* FC-06：模态的焦点契约（对齐 WidgetExpandOverlay）。图库由父级条件挂载，
     所以「打开」恒为 true、「关闭」= 进入退场态：挂载时记录触发元素，关闭时
     归还焦点，否则关闭后焦点跌回 body，键盘用户要从头 Tab 一遍。 */
  const panelRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  useFocusReturn(!isClosing);
  /* FC-06：进面板即聚焦搜索框（主路径「输入 → 回车添加」）。这里用 effect 而
     不是 input 的 autoFocus：autoFocus 在提交期就抢走焦点，而 useFocusReturn
     在 layout effect 里记录触发元素——顺序反了会把「触发按钮」记成搜索框，
     关闭时焦点无处可还。effect 在 layout effect 之后跑，记录才算数。 */
  useEffect(() => {
    searchRef.current?.focus({ preventScroll: true });
  }, []);
  const addWidget = useWidgetStore((s) => s.addWidget);
  const addDockTile = useWidgetStore((s) => s.addDockTile);
  const dockTiles = useWidgetStore((s) => s.dock.tiles);
  const [query, setQuery] = useState("");
  const [cat, setCat] = useState<"all" | WidgetCategory>("all");
  /* 刚添加的组件类型：卡片上短暂打勾反馈（与设置页图库同一交互）。 */
  const [justAdded, setJustAdded] = useState<string | null>(null);
  const addedTimer = useRef(0);
  useEffect(() => () => window.clearTimeout(addedTimer.current), []);

  // Esc 关闭图库（但不退出编辑模式，用户还能继续摆放刚添加的小组件）。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      /* FE-2：IME 组合期 Esc 是「取消候选」——窗级监听不得收图库。 */
      if (e.isComposing) return;
      if (e.key === "Escape") closeAnimated();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- closeAnimated 为本地关闭函数且自带 closing 门卫，监听随 closing 变化重挂
  }, [closing]);

  /* FC-06：Tab 焦点圈。图库是 aria-modal 的全屏模态，但打开入口（编辑工具栏 /
     空白右键）都已先进入编辑模式——背后每张卡片根节点都带 tabIndex=0，裸 Tab
     会走进遮罩后的卡片并触发选中/置顶。这里复刻 WidgetExpandOverlay 的圈法：
     capture 相位拦 Tab，焦点只在面板内循环（焦点漂到面板外则拉回），面板内
     无可聚焦元素时把焦点钉在面板本身。关闭（退场态）期间不再拦——那时应该
     让焦点回到触发元素上（useFocusReturn）。 */
  useEffect(() => {
    if (isClosing) return;
    /* 可见性判定：getClientRects 空 ⇒ 不可聚焦。jsdom（无布局引擎）对一切
       元素都返回空矩形，那不代表不可见——退回 checkVisibility（旧引擎无此
       API 时按可见处理），否则单测里圈里永远是空的。 */
    const onKey = (e: KeyboardEvent) => {
      /* R2-6：Tab 圈走 trapTabKey（唯一实现）。此前这里自带一份，
         `checkVisibility` 判据已上移到 focusableIn，其余弹层一起受益。 */
      if (e.key !== "Tab" || trapTabKey(e, panelRef.current)) return;
      /* 圈内一个可聚焦元素都没有（全隐藏）：把焦点收回面板本身，
         避免 Tab 跑到背后的卡片根节点（每张卡都带 tabIndex=0）。 */
      e.preventDefault();
      panelRef.current?.focus({ preventScroll: true });
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [isClosing]);

  /* C10：图库打开后空闲时预热全部小组件 chunk（本地文件加载成本≈0），
     首次添加不再出现「骨架屏→内容」的等待。 */
  useEffect(() => {
    const idle = (window as unknown as { requestIdleCallback?: (cb: () => void) => number }).requestIdleCallback;
    if (idle) {
      idle(() => preloadWidgets());
      return;
    }
    safeTimeout(() => preloadWidgets(), 800);
  }, [safeTimeout]);

  /* 数据作用域标注与搜索/分节口径收在 `gallery-model`（§2.3，与设置页图库同源）。 */

  /* 添加即入画布（旧版单击选中 + 双击添加）：反馈与设置页同款——卡片打勾
     1.2s；图库保持打开，方便一次加多块。
     U-10：同一卡片 300ms 内的第二次激活忽略（见 ADD_DEBOUNCE_MS）——
     单击立即添加的体感不变，误双击不再产出两个实例。 */
  const lastAddAtRef = useRef(new Map<string, number>());
  const handleAdd = (w: WidgetMeta) => {
    const now = Date.now();
    if (!canAddAgain(lastAddAtRef.current.get(w.type), now)) return;
    lastAddAtRef.current.set(w.type, now);
    addWidget(w.type, w.defaultSize);
    setJustAdded(w.type);
    window.clearTimeout(addedTimer.current);
    addedTimer.current = window.setTimeout(() => setJustAdded(null), 1200);
  };

  /* 入岛禁用态与 addDockTile 的去重规则同一事实（findDockTileConflict）：
     同类型无实例磁贴已在岛上即禁用。 */
  const onIsland = (type: string) => !!findDockTileConflict(dockTiles, { type });

  const filtered = useMemo(
    () => filterGalleryItems(registry, query, tr, { category: cat }),
    [registry, query, cat, tr]
  );

  /* 分类芯片（全部 / 专注 / 工具 / 系统 / 在线）：计数与设置页同源
     （useTranslatedWidgetRegistry 已滤掉 dockOnly / hidden）。 */
  const cats: { id: "all" | WidgetCategory; label: string; count: number }[] = [
    { id: "all", label: tr("全部"), count: registry.length },
    ...(["focus", "tools", "system", "online"] as WidgetCategory[]).map((c) => ({
      id: c,
      label: catNames[c],
      count: registry.filter((w) => w.category === c).length
    }))
  ];

  /* U-14：分类芯片键盘巡览（roving tabindex）——role=tablist 此前只能
     鼠标点 / 逐个 Tab。只有激活芯片 tabIndex=0（其余 -1，Tab 一次进出整组），
     ArrowLeft/Right 循环移动焦点并切换分类（同时激活）；芯片始终横向排列
     （RTL 布局未启用），Left=前一个 / Right=后一个。鼠标点击语义不变。 */
  const chipRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const onChipsKeyDown = (e: ReactKeyboardEvent) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const delta = e.key === "ArrowRight" ? 1 : -1;
    const idx = cats.findIndex((c) => c.id === cat);
    const nextIdx = (idx + delta + cats.length) % cats.length;
    const next = cats[nextIdx];
    if (!next) return;
    setCat(next.id);
    chipRefs.current[nextIdx]?.focus();
  };

  /* #72 过滤退场：被滤掉的卡片保留 160ms 播 .is-closing 淡出再卸载，
     期间不可点击；重新匹配时立即摘除退场标记。 */
  const [closingTypes, setClosingTypes] = useState<Set<string>>(new Set());
  const prevTypes = useRef<Set<string>>(new Set(filtered.map((w) => w.type)));
  useEffect(() => {
    const prev = prevTypes.current;
    const cur = new Set(filtered.map((w) => w.type));
    prevTypes.current = cur;
    setClosingTypes((old) => {
      const next = new Set([...old].filter((t) => !cur.has(t)));
      for (const t of prev) if (!cur.has(t)) next.add(t);
      return next.size === old.size && [...next].every((t) => old.has(t)) ? old : next;
    });
  }, [filtered]);
  useEffect(() => {
    if (!closingTypes.size) return;
    /* 卡片退场 gal-tile-out = --dur-fx-fast，+30ms 余量；随速度档。 */
    safeTimeout(() => setClosingTypes(new Set()), animDurations().fxFastMs + 30);
  }, [closingTypes, safeTimeout]);
  const displayItems = useMemo(() => {
    if (!closingTypes.size) return filtered;
    return registry.filter((w) => filtered.some((f) => f.type === w.type) || closingTypes.has(w.type));
  }, [registry, filtered, closingTypes]);

  /* 「全部」= 按分类分节展示（节标题 + 两列网格）；选了具体分类则平铺该类。 */
  const groups = useMemo(() => groupGalleryItems(displayItems, cat), [displayItems, cat]);

  /* [POLISH] A4 按压几何「挤压 + 邻块吸收」：按住的卡片外圆角张大、邻卡圆角
     收缩并微降透明（widget/shell.css 图库区段）。图库面板带 backdrop-filter，透明
     窗口里子元素 transform 会触发合成层重建导致卡片消失（见 .widget-gallery-card
     hover 注释），因此形变全部用 border-radius / 颜色 / 透明度表达，不动 transform。
     按压态用 JS 类名而非 :has(:active)——check-transitions 门禁按「首个 :active 之前
     的选择器」比对基线，:has() 内的伪类会被截断成无效基线。 */
  const [pressedType, setPressedType] = useState<string | null>(null);
  const releasePress = (type: string) => setPressedType((t) => (t === type ? null : t));

  return (
    <div className={`widget-gallery-overlay${isClosing ? " is-closing" : ""}`} onClick={closeAnimated}>
      <div
        ref={panelRef}
        /* FC-06：模态语义 + 可编程聚焦（Tab 圈空转时的落点）。 */
        role="dialog"
        aria-modal="true"
        aria-label={tr("添加小组件")}
        tabIndex={-1}
        className={`widget-gallery-panel${isClosing ? " is-closing" : ""}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="widget-gallery-topbar">
          <button type="button" className="widget-gallery-back" onClick={closeAnimated}>
            <ArrowLeft size={15} />
            {tr("返回")}
          </button>
          <div className="widget-gallery-search">
            <Search size={14} />
            <input
              ref={searchRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              /* X-15（第五轮审查修复）：补上注释自述却从未实现的「输入 → 回车添加」
                 ——回车即添加首条过滤结果（含当前分类过滤；空结果不动）。
                 X-4/X-5 教训：中文 IME 的「回车选词」也派发 key==="Enter"
                 （isComposing===true），裸判断会把拼音串误当确认——先判
                 nativeEvent.isComposing（门禁 lint:ime 按此口径检查）。 */
              onKeyDown={(e) => {
                if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
                const first = filtered[0];
                if (first) handleAdd(first);
              }}
              placeholder={tr("搜索小组件…")}
              aria-label={tr("搜索小组件")}
              /* 打开即聚焦搜索框（见上方 searchRef 的 effect）：图库的主路径就是
                 「输入 → 回车添加」，键盘用户不必再 Tab 一次。不用 autoFocus——
                 它会抢在 useFocusReturn 记录触发元素之前拿走焦点（FC-06）。 */
              data-interactive
            />
          </div>
          <button type="button" className="widget-gallery-close" onClick={closeAnimated} aria-label={tr("关闭")}>
            <X size={15} />
          </button>
        </div>

        <div className="widget-gallery-chips" role="tablist" aria-label={tr("分类")} onKeyDown={onChipsKeyDown}>
          {cats.map((c, i) => (
            <button
              key={c.id}
              ref={(el) => {
                chipRefs.current[i] = el;
              }}
              type="button"
              role="tab"
              aria-selected={cat === c.id}
              /* U-14：roving tabindex——仅激活芯片可 Tab 聚焦，方向键在组内移动。 */
              tabIndex={cat === c.id ? 0 : -1}
              className={`widget-gallery-chip${cat === c.id ? " active" : ""}`}
              onClick={() => setCat(c.id)}
              data-interactive
            >
              {c.label}
              <span className="widget-gallery-chip-count">{c.count}</span>
            </button>
          ))}
        </div>

        {/* key 只含分类——搜索每敲一个字符不重挂整网格（与设置页图库同策略）；
            换分类保留整页入场语义。卡片渲染与键盘契约见 `WidgetGalleryGrid`（§2.3）。 */}
        <div className="widget-gallery-scroll" key={cat}>
          <WidgetGalleryGrid
            variant="canvas"
            groups={groups}
            showCategoryLabels={cat === "all"}
            categoryLabel={(c) => catNames[c]}
            justAdded={justAdded}
            closingTypes={closingTypes}
            pressedType={pressedType}
            onPress={setPressedType}
            onRelease={releasePress}
            onAdd={handleAdd}
            islanded={onIsland}
            onDockAdd={(w) => addDockTile(createDockTileAutoBound(w.type))}
          />
        </div>
      </div>
    </div>
  );
}
