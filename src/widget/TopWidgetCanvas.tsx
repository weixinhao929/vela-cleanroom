import { useEffect, useMemo } from "react";
import { listen } from "@tauri-apps/api/event";
import { useWidgetStore } from "./widget-store";
import { WidgetCard } from "./WidgetCard";
import { GroupCard } from "./GroupCard";
import { DockShell } from "./dock/DockShell";
import { useClickThrough } from "./useClickThrough";
import { useDpiFit } from "./use-dpi-fit";
import { groupAlwaysOnTop, rendersOnLayer } from "./layer-preferences";
import { hiddenCanvasIds } from "./shelf/shelf-logic";
import { useBringToFrontCapture } from "./use-bring-to-front-capture";
import { ShelfShell } from "./shelf/ShelfShell";
import { shellMounts } from "./shell-plan";
import { invoke } from "../lib/tauri";
import { uiZoom } from "../lib/ui-zoom";
import { useT } from "../i18n-lite";
import { WidgetErrorBoundary } from "./WidgetErrorBoundary";
import { ShellErrorRetry, warnShellError } from "./shell-error";

export function TopWidgetCanvas() {
  /* FL-12：本画布是常驻渲染面，文案必须订阅语言变化；`t()` 只在崩溃回调
     （事件时刻）里用——那时读到的才是当下语言。 */
  const tr = useT();
  const instances = useWidgetStore((s) => s.instances);
  const groups = useWidgetStore((s) => s.groups);
  const dock = useWidgetStore((s) => s.dock);
  const editing = useWidgetStore((s) => s.editMode);
  /* F1-06（置顶层）：bottomInset 是视觉 px，Dock/Shelf 按布局单位消费。 */
  const bottomInset = (Math.max(window.screen.height - window.screen.availHeight, 52) + 16) / uiZoom();
  /* 侧栏成员在**任何**画布层都不得再渲染一份：置顶层窗口不共享底部画布的
     hiddenCanvasIds 过滤，漏掉这里就会出现「置顶组件收进侧栏后画布上仍有一张、
     侧栏里又一张」的双渲染。
     useMemo 是必要的：hiddenCanvasIds 每次都新建 Set，本窗的高频重渲（z 序 / 
     拖拽预览）会白白重算并让下游 filter 每次拿新引用。 */
  const shelf = useWidgetStore((s) => s.shelf);
  const shelfIds = useMemo(() => hiddenCanvasIds(shelf), [shelf]);
  useDpiFit();
  useClickThrough(true);
  /* R10-P3：补齐 DOM 捕获级「点到即置顶」（与 WidgetCanvas 同源）——此前只靠
     Rust 轮询 hit + 140ms hover dwell，无悬停历史的快速点击会等到 dwell 才
     提升 z；捕获相位确保卡片内部 stopPropagation 也拦不住。 */
  useBringToFrontCapture();
  useEffect(() => {
    let stopped = false;
    let off: (() => void) | undefined;
    let offFront: (() => void) | undefined;
    void listen<string>("widget:bring-to-front", (event) => {
      if (!useWidgetStore.getState().editMode) useWidgetStore.getState().bringToFront(event.payload);
    })
      .then((dispose) => {
        if (stopped) dispose();
        else offFront = dispose;
      })
      .catch(console.error);
    void listen<boolean>("widget:edit-mode", (event) => useWidgetStore.setState({ editMode: event.payload }))
      .then((dispose) => {
        if (stopped) dispose();
        else off = dispose;
      })
      .catch(console.error);
    void invoke<{ edit_mode: boolean }>("get_widget_state")
      .then((state) => {
        if (!stopped) useWidgetStore.setState({ editMode: state.edit_mode });
      })
      .catch(console.error);
    void useWidgetStore.getState().hydrate().catch(console.error);
    return () => {
      stopped = true;
      off?.();
      offFront?.();
    };
  }, []);
  /* 外壳挂载计划：与桌面层问同一个 shell-plan.shellMounts（编辑态整层不渲染、
     与底层互补的岛 / 悬浮球分层都在那一处判定）。 */
  const mounts = shellMounts({ layer: "top", editing, dock, shelf });
  return (
    <div className="widget-canvas">
      {!editing && (
        <div className="widget-canvas-viewport">
          {instances
            // R10-P3：层级谓词走 layer-preferences.rendersOnLayer 单一事实源；
            // R10-P3-2：崩溃降级与底部画布对齐（toast 告警 + 可点重试条）。
            .filter((i) => !i.groupId && !shelfIds.has(i.id) && rendersOnLayer(i.alwaysOnTop, true, editing))
            .map((i) => (
              <WidgetCard key={i.id} {...i} />
            ))}
          {groups
            .filter((g) => groupAlwaysOnTop(g.activeId, instances))
            .map((g) => (
              <GroupCard key={g.id} group={g} />
            ))}
        </div>
      )}
      {mounts.dock && (
        <WidgetErrorBoundary
          instanceId="dock"
          type="dock-shell"
          onError={() => warnShellError(tr("灵动岛出现问题，点击重试可恢复"))}
          fallback={(retry) => (
            <ShellErrorRetry
              label={tr("灵动岛出现问题")}
              onRetry={retry}
              style={{
                position: "fixed",
                left: "50%",
                bottom: 16,
                transform: "translateX(-50%)",
                zIndex: "var(--z-float-menu)"
              }}
            />
          )}
        >
          <DockShell bottomInset={bottomInset} />
        </WidgetErrorBoundary>
      )}
      {/* 「悬浮最上方」的环绕球：与置顶小组件共用这一层窗口。底层的
          ShelfShell 在 float=true 时不渲染，避免两窗各画一颗球。 */}
      {mounts.shelf && (
        <WidgetErrorBoundary
          instanceId="shelf"
          type="widget-shelf"
          fallback={null}
          onError={() => warnShellError(tr("悬浮球出现问题，已合上"))}
        >
          <ShelfShell bottomInset={bottomInset} />
        </WidgetErrorBoundary>
      )}
    </div>
  );
}
