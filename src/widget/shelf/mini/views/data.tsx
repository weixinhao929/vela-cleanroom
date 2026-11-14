/**
 * 快捷方式 / 文件 / 计算器 / 单位换算 / 取色 / 书签 / 相册 / 涂鸦八张「实例数据」迷你卡：
 * 读本实例的 localStorage 历史（键名统一走 lib/storage-keys）与装配数据，不重新拉 IPC。
 */
import { Bookmark, Calculator, FileText, Folder, Image, LayoutGrid, Palette, Ruler } from "lucide-react";
import { useMemo } from "react";
import { useT } from "../../../../i18n-lite";
import { bookmarkKeyFor, calcHistoryKey, sketchKey, unitHistoryKey } from "../../../../lib/storage-keys";
import { loadPickerHistory } from "../../../color-shared";
import { loadGallery } from "../../../gallery-photos";
import { loadWidgetConfig } from "../../../widget-config";
import { useWidgetStore } from "../../../widget-store";
import { Bar, Stat } from "./shared";

export function ShortcutsView({ instanceId }: { instanceId: string }) {
  const tr = useT();
  /* 实例自定义名优先：悬浮球卡片此前固定显示「个快捷方式」这个类型词，把
     用户给组件起的名字吞掉了（打开悬浮球看到的仍是类型名）。未命名时维持
     原类型词。 */
  const customName = useWidgetStore((s) => {
    /* 持久化载荷不可信：label 非字符串时不能直接 .trim()（会击穿整张迷你卡）。 */
    const label = s.instances.find((i) => i.id === instanceId)?.label;
    return typeof label === "string" ? label.trim() : "";
  });
  const { n, names } = useMemo(() => {
    const raw = loadWidgetConfig(instanceId).customShortcuts;
    const list = Array.isArray(raw) ? (raw as { label?: unknown }[]) : [];
    const labels = list.map((x) => (typeof x?.label === "string" ? x.label.trim() : "")).filter(Boolean);
    /* 前三个名字比「个快捷方式」具体：一眼知道是哪几个。 */
    return { n: list.length, names: labels.slice(0, 3).join("、") };
  }, [instanceId]);
  return (
    <Stat
      icon={LayoutGrid}
      hero={n}
      sub={customName || (n > 0 ? tr("个快捷方式") : tr("未添加快捷方式"))}
      /* 命名后不再把条目名放到第三行：用户反馈「悬浮球里显示的是快捷方式的名字」
         指的正是这一行。命名即身份，条目名留给打开组件后看。 */
      detail={customName ? (n === 0 ? tr("未添加快捷方式") : undefined) : names || undefined}
    />
  );
}

export function FilesView({ instanceId }: { instanceId: string }) {
  const tr = useT();
  const { name, full } = useMemo(() => {
    const raw = loadWidgetConfig(instanceId).root;
    const path = typeof raw === "string" ? raw.replace(/[\\/]+$/, "") : "";
    return { name: path.split(/[\\/]/).pop() ?? "", full: path };
  }, [instanceId]);
  return <Stat icon={Folder} hero={name || tr("桌面")} sub={tr("桌面文件")} detail={full || undefined} compact />;
}

export function CalculatorView({ instanceId }: { instanceId: string }) {
  const tr = useT();
  const { last, count } = useMemo(() => {
    try {
      const raw = localStorage.getItem(calcHistoryKey(instanceId));
      const list = raw ? (JSON.parse(raw) as { expr?: string; result?: string }[]) : [];
      if (!Array.isArray(list)) return { last: null, count: 0 };
      const hit = list[0];
      return { last: hit && typeof hit.result === "string" ? hit : null, count: list.length };
    } catch {
      return { last: null, count: 0 };
    }
  }, [instanceId]);
  return (
    <Stat
      icon={Calculator}
      hero={last?.result ?? "="}
      sub={last?.expr ?? tr("计算器")}
      detail={count > 0 ? tr("历史 {n} 条", { n: count }) : undefined}
      compact={Boolean(last)}
      tone={last ? "accent" : "muted"}
    />
  );
}

/** 单位换算的历史条目（`focus-desk.uc.history.<id>`，新→旧；字段均可能缺失）。 */
type UnitHistoryEntry = { from?: string; to?: string; value?: string; out?: string };

export function UnitConverterView({ instanceId }: { instanceId: string }) {
  const tr = useT();
  const { last, count } = useMemo(() => {
    try {
      const raw = localStorage.getItem(unitHistoryKey(instanceId));
      const list = raw ? (JSON.parse(raw) as UnitHistoryEntry[]) : [];
      if (!Array.isArray(list) || list.length === 0) return { last: null, count: 0 };
      const hit = list[0];
      const ok = !!hit && typeof hit.value === "string" && typeof hit.out === "string";
      return { last: ok ? hit : null, count: list.length };
    } catch {
      return { last: null, count: 0 };
    }
  }, [instanceId]);
  if (!last) return <Stat icon={Ruler} hero={tr("单位换算")} sub={tr("长度 · 重量 · 温度")} compact />;
  return (
    <Stat
      icon={Ruler}
      hero={last.out}
      sub={`${last.value ?? ""} ${last.from ?? ""} → ${last.to ?? ""}`.trim()}
      detail={tr("历史 {n} 条", { n: count })}
      compact
    />
  );
}

export function ColorPickerView({ instanceId }: { instanceId: string }) {
  const tr = useT();
  const history = useMemo(() => loadPickerHistory(instanceId), [instanceId]);
  const hex = history[0]?.hex ?? "";
  if (!hex) return <Stat icon={Palette} hero={tr("取色器")} sub={tr("拾取颜色")} compact />;
  return (
    <div className="shelf-mini is-swatch">
      <span className="shelf-mini-swatch" style={{ background: hex }} aria-hidden="true" />
      <span className="shelf-mini-hero is-compact">{hex.toUpperCase()}</span>
      <span className="shelf-mini-detail">{tr("历史 {n} 条", { n: history.length })}</span>
    </div>
  );
}

export function BookmarksView({ instanceId }: { instanceId: string }) {
  const tr = useT();
  const list = useMemo(() => {
    try {
      const raw = localStorage.getItem(bookmarkKeyFor(instanceId));
      const parsed = raw ? (JSON.parse(raw) as { name?: string; url?: string }[]) : [];
      return Array.isArray(parsed) ? parsed.filter((b) => typeof b?.name === "string") : [];
    } catch {
      return [];
    }
  }, [instanceId]);
  /* 最近一条的域名：名字之后最有用的定位信息。 */
  const host = useMemo(() => {
    const url = list[0]?.url ?? "";
    if (!url) return "";
    try {
      return new URL(url).hostname.replace(/^www\./, "");
    } catch {
      return "";
    }
  }, [list]);
  return (
    <Stat
      icon={Bookmark}
      hero={list.length}
      sub={list[0]?.name ?? tr("个书签")}
      detail={host || undefined}
      compact={Boolean(list[0]?.name)}
      footer={<Bar value={Math.min(1, list.length / 12)} />}
    />
  );
}

export function GalleryView({ instanceId }: { instanceId: string }) {
  const tr = useT();
  const photos = useMemo(() => loadGallery(instanceId)?.photos ?? [], [instanceId]);
  const first = photos[0];
  if (!first) return <Stat icon={Image} hero="0" sub={tr("张图片")} tone="muted" />;
  return (
    <div className="shelf-mini is-cover">
      <img className="shelf-mini-cover" src={first.thumbUrl ?? first.url} alt="" draggable={false} />
      <span className="shelf-mini-cover-count">{photos.length}</span>
    </div>
  );
}

export function SketchView({ instanceId }: { instanceId: string }) {
  const tr = useT();
  const src = useMemo(() => {
    try {
      const raw = localStorage.getItem(sketchKey(instanceId));
      return raw && raw.startsWith("data:image") ? raw : "";
    } catch {
      return "";
    }
  }, [instanceId]);
  if (!src) return <Stat icon={FileText} hero={tr("涂鸦板")} sub={tr("手写与绘制")} compact />;
  return (
    <div className="shelf-mini is-cover">
      <img className="shelf-mini-cover" src={src} alt="" draggable={false} />
    </div>
  );
}
