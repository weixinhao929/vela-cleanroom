/**
 * 设置项搜索状态：关键词 + 延迟求值、动态词条（视图 / 画布实例）、结果集、
 * 上下键游标、外点收起与 Ctrl+K 聚焦。
 *
 * 索引检索用 useDeferredValue 延迟——输入框保持同步响应，重活（搜索 + 侧栏
 * 过滤渲染）在空闲帧跟进；tr 传入 searchSettings 作翻译函数，其引用随语言
 * 切换变化，作为 memo 依赖自然获得语言响应。
 */
import {
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction
} from "react";

import { useT } from "../../../i18n-lite";
import { resolveAppShortcut } from "../../../lib/shortcuts";
import { useDismissable } from "../../../lib/use-dismissable";
import { useSettingsStore } from "../../../store/settings-store";
import type { ViewDef, WidgetInstance } from "../../../widget/widget-store";
import { instanceSearchEntries as instanceSearchEntriesFrom } from "../settings-rows";
import { searchSettings, type SettingsSearchEntry } from "../settings-search";

type SettingsSearchState = {
  query: string;
  setQuery: Dispatch<SetStateAction<string>>;
  deferredQuery: string;
  results: SettingsSearchEntry[];
  /** 视图动态词条（`view-<id>` 等静态索引表达不了的页面 id）。 */
  viewEntries: SettingsSearchEntry[];
  /** 画布实例运行期词条（`widget-config-<instanceId>` 页面的设置行）。 */
  instanceEntries: SettingsSearchEntry[];
  activeIndex: number;
  setActiveIndex: Dispatch<SetStateAction<number>>;
  /** kbd 提示（跟随实际快捷键；停用或未绑定时为空）。 */
  kbdHint: string;
  inputRef: RefObject<HTMLInputElement | null>;
  wrapRef: RefObject<HTMLDivElement | null>;
};

export function useSettingsSearch(
  views: readonly ViewDef[],
  viewWidgetIds: Record<string, WidgetInstance[]>
): SettingsSearchState {
  const tr = useT();
  const [searchQ, setSearchQ] = useState("");
  const deferredSearchQ = useDeferredValue(searchQ);
  const searchRef = useRef<HTMLInputElement | null>(null);
  /* 动态视图词条：静态索引表达不了 `view-<id>` 这类动态页面 id——搜视图名
     （如 "work"）此前零结果。逐视图生成词条 + 一条「视图管理」总词条（指向
     第一个视图的管理页，那里有切换/重命名/复制/清空/删除与排序的全部入口）。 */
  const viewSearchEntries = useMemo(() => {
    if (views.length === 0) return [];
    const entries: SettingsSearchEntry[] = [
      {
        page: `view-${views[0].id}`,
        group: "视图",
        title: "视图管理",
        keywords: [
          "view",
          "视图",
          "切换视图",
          "新建视图",
          "添加视图",
          "复制视图",
          "删除视图",
          "重命名视图",
          "排序",
          "多视图"
        ]
      }
    ];
    for (const v of views) {
      entries.push({
        page: `view-${v.id}`,
        group: "视图",
        title: v.name,
        keywords: [v.name, "view", "视图"]
      });
    }
    return entries;
  }, [views]);
  /* FSet-02：实例页词条（番茄钟「每日专注目标」、analytics「统计日界」、
     今日概览「自定义问候语」、快捷方式「文件夹点击预览」…）——这些设置住在
     `widget-config-<instanceId>`，静态索引表达不了运行时实例 id，此前词条
     全部指向「小组件管理」总页，落页不相关且行级定位必然落空。按画布上真实
     存在的实例生成词条，页面与行都指对（同一标题只出一条入口）。 */
  const instanceSearchEntries = useMemo(
    () => instanceSearchEntriesFrom(Object.values(viewWidgetIds).flat()),
    // viewWidgetIds 已由 layoutRev 失效键覆盖（实例增删 / 拖拽后重建）。
    [viewWidgetIds]
  );
  /* 搜索索引同时匹配中文词条与翻译后文本（English 界面）：tr 传入
     searchSettings 作翻译函数——其引用随语言切换变化（useT 的 useCallback
     依赖），作为 memo 依赖自然获得语言响应，无需 language 失效键绕法。 */
  const searchResults = useMemo(
    () => searchSettings(deferredSearchQ, 12, [...instanceSearchEntries, ...viewSearchEntries], tr),
    [deferredSearchQ, viewSearchEntries, instanceSearchEntries, tr]
  );
  /* kbd 提示跟随实际快捷键（此前写死 "Ctrl K"，改绑后提示撒谎）；停用或
     未绑定时隐藏提示。 */
  const searchShortcut = useSettingsStore((s) => s.appShortcuts["settings-search"]);
  const searchKbd = searchShortcut?.enabled && searchShortcut.accel ? searchShortcut.accel.split("+").join(" ") : "";
  /* 搜索结果方向键：ArrowDown/Up 在结果间移动，Enter 打开选中（缺省第一条）。
     语言切换（tr 换引用 → 结果集重算）或词条表变化会让同一查询词命中不同
     结果集——一并重置，防 aria-activedescendant 指向已不存在的选项。 */
  const [resultIdx, setResultIdx] = useState(-1);
  useEffect(() => setResultIdx(-1), [deferredSearchQ, searchResults]);
  /* 结果下拉外点关闭（统一骨架）：有查询词时，按下侧栏其它区域清空收起——
     此前下拉只能靠导航 / 清空键关闭，会常驻在侧栏上。 */
  const searchWrapRef = useRef<HTMLDivElement | null>(null);
  useDismissable(
    searchQ.trim() !== "",
    searchWrapRef,
    () => {
      setSearchQ("");
      setResultIdx(-1);
    },
    { escape: false }
  );
  /* Ctrl+K / Cmd+K（可配置的应用内快捷键「聚焦设置搜索」）：聚焦设置搜索框；
     Escape：清空并失焦。 */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      /* FE-2：IME 组合期 Esc 是「取消候选」——窗级监听不得清空搜索框。 */
      if (e.isComposing) return;
      /* 作用域分发（lib/shortcuts.resolveAppShortcut）：设置窗只认 settings 作用域，
         本层判断赢家是不是 settings-search（默认 Ctrl+K，可改/可停用）。 */
      if (resolveAppShortcut(useSettingsStore.getState().appShortcuts, "settings", e) === "settings-search") {
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
      } else if (e.key === "Escape" && document.activeElement === searchRef.current) {
        setSearchQ("");
        searchRef.current?.blur();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return {
    query: searchQ,
    setQuery: setSearchQ,
    deferredQuery: deferredSearchQ,
    results: searchResults,
    viewEntries: viewSearchEntries,
    instanceEntries: instanceSearchEntries,
    activeIndex: resultIdx,
    setActiveIndex: setResultIdx,
    kbdHint: searchKbd,
    inputRef: searchRef,
    wrapRef: searchWrapRef
  };
}
