/**/
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent
} from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { invoke, isTauri } from "../../lib/tauri";
import { useTauriEvent } from "../../lib/use-tauri-event";
import { prefersReducedMotion } from "../../lib/anim";
import { animDurations } from "../../lib/durations";
import { clampActiveIndex, isComposingEvent } from "../../lib/overlay-keyboard";
import { useT } from "../../i18n-lite";
import { buildPayloadCommands, setPalettePayload, type PalettePayload } from "../../lib/palette-payload";
import { openWebSearch, loadSpotlightSettings, type SearchEngineId } from "../../lib/spotlight";
import type { Command } from "../../lib/commands";
import "./super-panel.css";

type SuperPanelContent = {
  kind: "text" | "files";
  text?: string;
  files?: string[];
  x: number;
  y: number;
};

/** 载荷转换（Rust 载荷 → palette-payload 的三态形状；仅本文件使用）。 */
function payloadOfContent(c: SuperPanelContent): PalettePayload {
  if (c.kind === "files" && c.files && c.files.length > 0) {
    return { kind: "files", paths: c.files };
  }
  return { kind: "text", text: c.text ?? "" };
}

/** C-11：Rust 载荷守卫——kind/坐标/文本/文件列表任一形状不对就当畸形丢弃，
 * 不再 as 断言直喂动作构建器（畸形载荷会渲染出 undefined 摘要与空动作）。 */
function isSuperPanelContent(c: unknown): c is SuperPanelContent {
  if (!c || typeof c !== "object") return false;
  const o = c as Record<string, unknown>;
  if (o.kind !== "text" && o.kind !== "files") return false;
  if (typeof o.x !== "number" || typeof o.y !== "number") return false;
  if (o.kind === "files") return Array.isArray(o.files) && o.files.every((f) => typeof f === "string");
  return o.text === undefined || typeof o.text === "string";
}

const win = () => getCurrentWindow();

type SuperPanelViewProps = {
  /**
   * P1-14（2026-10-26 全局审查 / Wave 2 续修）：本窗是否水合了 app-store。
   *
   * 精简入口（`super-panel-main.tsx`）只水合 settings-store——它传 `false`，
   * 动作层据此把「创建任务」改为明确提示，而不是在空任务表上写盘（localStorage
   * 后端会整表覆盖）或让 `add_task` 被 `require_trusted` 拒后只留一条「保存失败」。
   * 「加入快捷方式组件」已不再依赖本开关：目标实例从跨窗共享的布局键只读解析
   * （见 `palette-payload.firstShortcutsInstance`），无 widget-store 水合。
   * 旧 `#super-panel` hash 兜底（`App.tsx`）跑在主窗内，store 已水合，不传 →
   * 缺省 `true`，行为与修复前一致。
   */
  localStoresReady?: boolean;
};

export function SuperPanelView({ localStoresReady = true }: SuperPanelViewProps = {}) {
  const tr = useT();
  const [engine, setEngine] = useState<SearchEngineId>(() => loadSpotlightSettings().engine);
  const [payload, setLocalPayload] = useState<PalettePayload | null>(null);
  /* 进出场（对齐 CommandPalette/ContextMenu 手感）：accept 重挂载根节点重播
     入场；收起先播 .is-closing 再 hide 窗口。epoch/key 让每次取词都重放。 */
  const [closing, setClosing] = useState(false);
  const [epoch, setEpoch] = useState(0);
  const hideTimer = useRef(0);

  /* U-9：键盘巡览状态——hi 为高亮动作下标（listbox 语义，容器持有焦点经
     aria-activedescendant 播报）。每次取词（epoch 重挂）归零。 */
  const [hi, setHi] = useState(0);
  /* 指针扫过高亮合帧（CommandPalette 同范式）：onPointerEnter 逐行 setState
     会整面板重渲；rAF 合帧让快速扫过 N 行至多每帧一次。 */
  const hiRaf = useRef(0);
  const hoverHi = useCallback((i: number) => {
    if (hiRaf.current) cancelAnimationFrame(hiRaf.current);
    hiRaf.current = requestAnimationFrame(() => {
      hiRaf.current = 0;
      setHi(i);
    });
  }, []);
  useEffect(() => () => cancelAnimationFrame(hiRaf.current), []);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const hidePanel = useCallback(() => {
    if (hideTimer.current) return; // 已在退场窗口内
    setClosing(true);
    const exitMs = prefersReducedMotion() ? 0 : Math.round(animDurations().fxXfastMs) + 10;
    hideTimer.current = window.setTimeout(() => {
      hideTimer.current = 0;
      setClosing(false);
      setPalettePayload(null);
      setLocalPayload(null);
      // P3-60：隐藏自己同样走 Rust 命令（capability 的 allow-hide 可按 label
      // 作用于任意窗口，已被移除）。
      void invoke("self_window_action", { action: "hide" }).catch(() => {});
    }, exitMs);
  }, []);

  const accept = useCallback((c: SuperPanelContent) => {
    // 退场中途来新取词：取消挂起的 hide，重置回展示态并重播入场。
    if (hideTimer.current) {
      window.clearTimeout(hideTimer.current);
      hideTimer.current = 0;
      setClosing(false);
    }
    setEpoch((e) => e + 1);
    // U-9：新载荷 = 新列表，键盘高亮归零（防止残留越界下标）。
    setHi(0);
    const p = payloadOfContent(c);
    setLocalPayload(p);
    setPalettePayload(p);
  }, []);

  useEffect(
    () => () => {
      if (hideTimer.current) window.clearTimeout(hideTimer.current);
    },
    []
  );

  /* 就绪握手 + 补拉：窗口创建 visible(false)，拉到载荷才显示。C-11：补拉
     结果同样过形状守卫——畸形载荷按「未取到内容」处理，不喂动作构建器。 */
  useEffect(() => {
    if (!isTauri()) return;
    let alive = true;
    void invoke<SuperPanelContent | null>("get_super_panel_payload")
      .then((c) => {
        if (!alive) return;
        if (isSuperPanelContent(c)) {
          accept(c);
          // P3-60：显示自己走 Rust 命令（只作用于调用者本窗）。
          void invoke("self_window_action", { action: "show" }).catch(() => {});
        } else if (c) {
          console.warn("[super-panel] 补拉载荷形状异常，已忽略", c);
        }
        /* F8-07：无载荷不 show——空面板比不出现更差。 */
      })
      .catch((err: unknown) => {
        if (alive) console.warn("[super-panel] 补拉载荷失败，保持隐藏", err);
      });
    return () => {
      alive = false;
    };
  }, [accept]);

  /* 后续取词（窗口已复用）：Rust 定位 + show 后 emit。C-11：畸形载荷不再
     as 断言透传，直接收起面板（宁可无动作也不渲染垃圾）。 */
  useTauriEvent<SuperPanelContent>("super-panel:content", (c) => {
    if (!isSuperPanelContent(c)) {
      hidePanel();
      return;
    }
    accept(c);
  });

  /* 失焦收起：点了别处 / 切窗口。 */
  useEffect(() => {
    if (!isTauri()) return;
    const un = win().onFocusChanged((focused) => {
      if (!focused) hidePanel();
    });
    return () => {
      void un.then((f) => f()).catch(() => {});
    };
  }, [hidePanel]);

  /* Esc 收起。 */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      /* FE-2：IME 组合期 Esc 是「取消候选」——窗级监听不得收面板。
         K1：判定统一走 `isComposingEvent`（nativeEvent.isComposing || 229）。 */
      if (isComposingEvent(e)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        hidePanel();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [hidePanel]);

  const commands: Command[] = useMemo(() => {
    if (!payload) return [];
    return buildPayloadCommands(tr, {
      engine,
      openWeb: (eng, q) => {
        setEngine(eng);
        openWebSearch(eng, q);
      },
      close: hidePanel,
      localStoresReady
    });
  }, [payload, tr, engine, hidePanel, localStoresReady]);

  /* U-9：打开（每次取词 epoch 重挂面板节点）即把焦点移进面板——role=dialog
     无初始焦点时方向键落空在 body 上。P3-51：焦点落在**列表**上（`role=listbox`
     + tabIndex=-1），`aria-activedescendant` 也挂在它身上——挂在 role=dialog
     的容器上不是合法组合，读屏软件不会播报巡览项。键盘事件仍由面板根冒泡处理。 */
  useEffect(() => {
    if (epoch > 0) (listRef.current ?? panelRef.current)?.focus({ preventScroll: true });
  }, [epoch]);

  /* U-9：列表收缩（畸形载荷收起 / 换词重建）时钳制高亮，防止
     aria-activedescendant 指向已不存在的选项。K1：钳制口径统一走
     `clampActiveIndex`（空列表回 -1，越界收边）。 */
  useEffect(() => {
    setHi((h) => clampActiveIndex(h, commands.length));
  }, [commands.length]);

  /* U-9：高亮项滚入视野（面板定高、列表可滚）。 */
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-item-index="${hi}"]`)?.scrollIntoView({ block: "nearest" });
  }, [hi]);

  const commandsRef = useRef(commands);
  const hiRef = useRef(hi);
  /* FF-12：这两个 ref 此前在**渲染期**赋值。项目约定「渲染期零副作用」：
     并发渲染下被丢弃/重放的渲染会把未提交的 commands/hi 写进 ref，键盘
     巡览（onPanelKeyDown 全程读 ref）可能激活一条从未显示的条目；StrictMode
     双跑也会与单跑不一致。移到单个 useLayoutEffect：DOM 提交后同步赋值，
     早于浏览器绘制、也早于任何 keydown（CommandPalette 同款修法）。 */
  useLayoutEffect(() => {
    commandsRef.current = commands;
    hiRef.current = hi;
  }, [commands, hi]);

  /* U-9：容器级键盘巡览（CommandPalette 同款语义）：
     - ArrowUp/Down 循环移动高亮（焦点恒在容器，经 aria-activedescendant 播报）；
     - Enter 激活高亮项——焦点在面板根或列表容器上（打开时的初始落点）由这里
       激活；焦点已落在某个动作按钮上时（Tab 进入）让浏览器原生激活，避免双
       触发。P2-36：P3-51 把初始焦点从 role=dialog 根移到了 role=listbox 列表，
       而旧守卫只放行「target === 面板根」，于是最常见的「↑↓ 选中 + Enter 执行」
       完全没有响应；列表容器的 Enter 也在这里处理；
     - Tab 在面板内循环（陷阱），shift+Tab 反向，不逃逸到 body；
     - Esc 由上方 window 级监听收起（保留原行为）。 */
  const onPanelKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const cur = commandsRef.current;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (cur.length === 0) return;
      e.preventDefault();
      const delta = e.key === "ArrowDown" ? 1 : -1;
      setHi((h) => (h + delta + cur.length) % cur.length);
    } else if (e.key === "Enter") {
      /* P2-36：只有「焦点落在某个动作按钮上」（Tab 进入）才放行原生激活；
         焦点在面板根 / 列表容器（打开即落在这里）时由本处理器执行高亮项。 */
      const t = e.target as Node;
      if (t !== e.currentTarget && t !== listRef.current) return;
      if (cur.length === 0) return;
      e.preventDefault();
      const c = cur[clampActiveIndex(hiRef.current, cur.length)];
      c?.run();
    } else if (e.key === "Tab") {
      const box = panelRef.current;
      if (!box) return;
      e.preventDefault();
      const focusables = Array.from(box.querySelectorAll<HTMLElement>("button:not([disabled])")).filter(
        (el) => el.offsetParent !== null || el === document.activeElement
      );
      if (focusables.length === 0) return;
      const idx = focusables.indexOf(document.activeElement as HTMLElement);
      const next = e.shiftKey
        ? focusables[(idx <= 0 ? focusables.length : idx) - 1]
        : focusables[(idx + 1) % focusables.length];
      next?.focus();
    }
  };

  const summary = payload
    ? payload.kind === "text"
      ? payload.text.split("\n")[0].slice(0, 80)
      : payload.kind === "files"
        ? payload.paths.length > 1
          ? tr("{n} 个文件").replace("{n}", String(payload.paths.length))
          : ((payload.paths[0] ?? "").split(/[\\/]/).pop() ?? "")
        : payload.name
    : "";

  return (
    <div
      key={epoch}
      ref={panelRef}
      className={`super-panel${closing ? " is-closing" : ""}`}
      role="dialog"
      aria-label={tr("超级面板")}
      /* U-9：容器可聚焦（打开即 focus 列表）——巡览高亮经 listbox 的
         aria-activedescendant 播报；焦点不逐项移动，Tab 陷阱 / Enter 激活见
         onPanelKeyDown。P3-51：activedescendant 已移到 listbox（合法组合）。 */
      tabIndex={-1}
      onKeyDown={onPanelKeyDown}
    >
      <div className="super-panel-summary" title={summary}>
        {summary || tr("未取到内容")}
      </div>
      <div
        className="super-panel-list"
        ref={listRef}
        role="listbox"
        aria-label={tr("可用操作")}
        tabIndex={-1}
        aria-activedescendant={commands.length > 0 ? `sp-opt-${hi}` : undefined}
      >
        {commands.map((c, i) => (
          <button
            key={c.id}
            type="button"
            role="option"
            id={`sp-opt-${i}`}
            aria-selected={i === hi}
            data-item-index={i}
            className={`super-panel-item${i === hi ? " active" : ""}`}
            style={{ animationDelay: `${Math.min(i, 7) * 0.02}s` }}
            onPointerEnter={() => hoverHi(i)}
            onClick={() => c.run()}
          >
            <span className="super-panel-item-label">{c.label}</span>
            {c.hint && <span className="super-panel-item-hint">{c.hint}</span>}
          </button>
        ))}
        {commands.length === 0 && <div className="super-panel-empty">{tr("未取到内容")}</div>}
      </div>
    </div>
  );
}
