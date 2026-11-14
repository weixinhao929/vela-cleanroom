/**
 * 无实例磁贴的私有配置弹层（自 DockTile.tsx 原文迁出，行为不变）：
 * QUICK_CONFIG_FIELDS 驱动，读写 DockTile.config（setDockTileConfig，随
 * dock 配置按屏落盘）。
 *
 * 独立成 chunk 的原因：本文件静态依赖 config-schemas（34 个 zod schema）
 * 与 M3Slider（→ WakeSlider → motion/react）——DockShell 处于主 chunk，
 * 私有配置弹层只有用户右键/长按「配置」时才需要，不能随磁贴静态加载。
 * DockTile 以 lazy 壳按 open 门控引用（与 WidgetConfigPopover 同范式）。
 */
import { useMemo } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { useT } from "../../i18n-lite";
import { uiZoom } from "../../lib/ui-zoom";
import { defaultWidgetConfig, sanitizeWidgetConfig } from "../config-schemas";
import { miniConfigFields } from "../quick-config-fields";
import { QuickFieldRow } from "../quick-field-row";
import { getWidgetMeta } from "../registry";
import { usePopoverShell } from "../use-popover-shell";
import { useWidgetStore, type DockTile as DockTileModel } from "../widget-store";
import type { WidgetConfig } from "../widget-config";
import type { PopoverAnchor } from "../WidgetConfigPopover";

export function DockTileConfigPopover({
  tile,
  anchor,
  open,
  onClose
}: {
  tile: DockTileModel;
  anchor: PopoverAnchor;
  open: boolean;
  onClose: () => void;
}) {
  const tr = useT();
  const meta = getWidgetMeta(tile.type);
  const setDockTileConfig = useWidgetStore((s) => s.setDockTileConfig);
  /* 锚点来自磁贴 gBCR（**视觉**坐标，界面缩放下 = 布局 × uiZoom）——先除回
     布局单位再交给弹层壳（fixed left/top 渲染会再乘 zoom，不换算时弹层随缩放
     漂移）。壳在 open 翻真时快照，与旧实现的 useLayoutEffect 同口径。 */
  const layoutAnchor = useMemo(() => {
    const z = uiZoom();
    return { x: anchor.x / z, y: anchor.y / z, w: anchor.w / z, h: anchor.h / z };
  }, [anchor]);
  const { ref, visible, closing, pos, style } = usePopoverShell({ open, anchor: layoutAnchor, onClose });
  /* 只渲染迷你形态真正生效的字段（见 quick-config-fields 的 MINI_HONORED_FIELDS）：
     此前整张 quick 表重写，磁贴根本没有的形态（表盘样式/视图/可视化）摆出来就是假开关。 */
  const fields = miniConfigFields(tile.type);
  const defaults = useMemo(() => defaultWidgetConfig(tile.type), [tile.type]);
  /* 读：过 schema 洗掉损坏字段、补默认；写：合并后再过一遍 schema 落盘（与 B1 弹层同协议）。 */
  const clean = useMemo(() => sanitizeWidgetConfig(tile.type, tile.config ?? {}), [tile.type, tile.config]);
  const commit = (patch: Partial<WidgetConfig>) =>
    setDockTileConfig(tile.id, sanitizeWidgetConfig(tile.type, { ...clean, ...patch }));

  if (!visible || !meta) return null;

  return createPortal(
    <div
      ref={ref}
      className={`wcfg-popover dock-tile-cfg${closing ? " is-closing" : ""}${pos?.below ? " is-below" : ""}`}
      role="dialog"
      aria-label={`${tr(meta.name)} ${tr("配置")}`}
      tabIndex={-1}
      data-interactive
      style={style}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => {
        if ((e.target as HTMLElement).closest("input, textarea")) return;
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }}
    >
      <div className="wcfg-header">
        <span className="wcfg-title">{tr(meta.name)}</span>
        <button type="button" className="wcfg-close" onClick={onClose} aria-label={tr("关闭")} data-interactive>
          <X size={13} />
        </button>
      </div>
      <div className="wcfg-body">
        {fields.map((f) => (
          <QuickFieldRow
            key={f.key}
            def={f}
            value={clean[f.key]}
            fallback={defaults[f.key]}
            onChange={(v) => commit({ [f.key]: v })}
            allowZones={false}
          />
        ))}
      </div>
    </div>,
    document.body
  );
}
