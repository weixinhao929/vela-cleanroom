/**
 * 侧栏设置搜索：输入框（Ctrl+K 聚焦、Escape 清空）+ kbd/清空交叉淡化 +
 * 结果下拉（方向键 + Enter，与鼠标点击走同一条行级定位路径）。
 */
import { Search, X } from "lucide-react";
import type { Dispatch, RefObject, SetStateAction } from "react";

import { useT } from "../../../i18n-lite";
import { enterResults } from "../../../lib/enter-results";
import { requestSettingsJump } from "../settings-jump";
import { searchSettings, type SettingsSearchEntry } from "../settings-search";

type SettingsSearchFieldProps = {
  query: string;
  onQueryChange: Dispatch<SetStateAction<string>>;
  deferredQuery: string;
  results: SettingsSearchEntry[];
  instanceEntries: SettingsSearchEntry[];
  viewEntries: SettingsSearchEntry[];
  activeIndex: number;
  onActiveIndexChange: Dispatch<SetStateAction<number>>;
  kbdHint: string;
  inputRef: RefObject<HTMLInputElement | null>;
  wrapRef: RefObject<HTMLDivElement | null>;
  navigate: (page: string) => void;
};

export function SettingsSearchField({
  query,
  onQueryChange,
  deferredQuery,
  results,
  instanceEntries,
  viewEntries,
  activeIndex,
  onActiveIndexChange,
  kbdHint,
  inputRef,
  wrapRef,
  navigate
}: SettingsSearchFieldProps) {
  const tr = useT();
  return (
    /* 设置搜索：按关键词定位设置项，Ctrl+K 快速聚焦。 */
    <div className="tm-sidebar-search" ref={wrapRef}>
      <Search size={14} />
      <input
        ref={inputRef}
        className="tm-sidebar-search-input"
        value={query}
        placeholder={tr("搜索设置…")}
        aria-label={tr("搜索设置")}
        role="combobox"
        aria-expanded={query.trim() !== ""}
        aria-controls="tm-settings-search-list"
        aria-activedescendant={activeIndex >= 0 ? `tm-search-opt-${activeIndex}` : undefined}
        aria-autocomplete="list"
        onChange={(e) => onQueryChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" && results.length > 0) {
            e.preventDefault();
            onActiveIndexChange((i) => Math.min(results.length - 1, i + 1));
          } else if (e.key === "ArrowUp" && results.length > 0) {
            e.preventDefault();
            onActiveIndexChange((i) => Math.max(0, i - 1));
          } else if (e.key === "Enter" && !e.nativeEvent.isComposing && query.trim() !== "") {
            /* FE-B3（第九轮审查）：搜索框可处于 IME 组合态，组合期回车
               （确认候选词）不当作跳转——与 X-4 已修的 CommandPalette
               Enter 同型，原「选中项激活范式」ALLOWLIST 锚随之删除。
               P2-14：Enter 与鼠标点击走**同一条**行级定位路径
               （requestSettingsJump）——此前只有鼠标点击带标题，
               键盘选中只跳页、到页后没有任何高亮，用户得自己再找一遍。
               P2-39：命中集必须与搜索框此刻的值同源——`useDeferredValue`
               落后一拍时（打完最后一个字立刻回车）用同步 query 现算，
               否则跳的是上一轮查询的第 0 项（落错页）。 */
            const live = enterResults(query, deferredQuery, results, (q) =>
              searchSettings(q, 12, [...instanceEntries, ...viewEntries], tr)
            );
            if (live.length === 0) return;
            const pick = live[activeIndex >= 0 ? Math.min(activeIndex, live.length - 1) : 0];
            /* FSet-02：pageOnly 词条（编组管理 / 重命名小组件）只跳页——
               它们的入口是按钮/徽标而不是设置行，不该闪行也不该报落空。 */
            requestSettingsJump(
              pick.page,
              pick.pageOnly ? undefined : pick.title,
              pick.pageOnly ? undefined : pick.rowId
            );
            navigate(pick.page);
            onQueryChange("");
          }
        }}
        spellCheck={false}
      />
      {/* kbd ↔ 清空常驻挂载交叉淡化（不瞬换，也不挤动布局）。 */}
      <kbd
        className={`tm-sidebar-search-kbd${query || !kbdHint ? " is-hidden" : ""}`}
        aria-hidden={!!query || !kbdHint}
      >
        {kbdHint}
      </kbd>
      <button
        type="button"
        className={`tm-sidebar-search-clear${query ? "" : " is-hidden"}`}
        tabIndex={query ? 0 : -1}
        onClick={() => onQueryChange("")}
        aria-label={tr("清空")}
        aria-hidden={!query}
      >
        <X size={12} />
      </button>
      {/* 结果下拉常驻挂载 + is-open 过渡（fd-tip 范式）：出入场都平滑，免去卸载时序。 */}
      <div
        id="tm-settings-search-list"
        role="listbox"
        aria-label={tr("搜索设置")}
        className={`tm-sidebar-search-results${results.length > 0 || (query.trim() !== "" && results.length === 0) ? " is-open" : ""}`}
        aria-hidden={results.length === 0 && query.trim() === ""}
      >
        {query.trim() !== "" && results.length === 0 ? (
          <div className="tm-sidebar-search-empty">{tr("没有匹配的设置")}</div>
        ) : (
          results.map((r, ri) => (
            <button
              key={`${r.page}:${r.title}`}
              role="option"
              id={`tm-search-opt-${ri}`}
              aria-selected={ri === activeIndex}
              className={`tm-sidebar-search-item${ri === activeIndex ? " kb-focus" : ""}`}
              onMouseEnter={() => onActiveIndexChange(ri)}
              onClick={() => {
                // 行级定位：词条标题随跳转携带（同页时经同窗事件
                // 即时脉冲，跨页时等页面落地后由 effect 消费）。
                // pageOnly 词条只跳页（见 Enter 分支同注）。
                requestSettingsJump(r.page, r.pageOnly ? undefined : r.title, r.pageOnly ? undefined : r.rowId);
                navigate(r.page);
                onQueryChange("");
              }}
            >
              <Search size={12} />
              <span className="tm-sidebar-search-title">{tr(r.title)}</span>
              <span className="tm-sidebar-search-group">{tr(r.group)}</span>
            </button>
          ))
        )}
      </div>
    </div>
  );
}
