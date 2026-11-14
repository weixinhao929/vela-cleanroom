/**
 * 就地配置弹层的真实现（壳见 WidgetConfigPopover.tsx）。
 *
 * 独立成 chunk 的原因：本文件静态依赖 config-schemas（34 个 zod schema +
 * QUICK_CONFIG_FIELDS）与 features/settings/shared（Slider = M3Slider →
 * WakeSlider → motion/react）——这些只有弹层打开时才需要，随壳静态进主
 * chunk 会让每个窗口（含任务栏网速条）在启动期构建全套 zod schema 并背走
 * motion 引擎。壳保持导出面不变，首次 open 翻真才动态拉取本模块。
 *
 * 行为与拆分前完全一致：锚定定位 / 单例互斥 / 键盘陷阱 / 外点关闭 /
 * quick 字段渲染 / 样式预设 / 世界时钟编辑器，全部原文迁移。
 */
import { useCallback, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronRight, X } from "lucide-react";
import { isTauri, invoke } from "../lib/tauri";
import { commandErrorMessage } from "../lib/command-error";
import { useT } from "../i18n-lite";
import { promptDialog, confirmDialog, alertDialog } from "../components/PromptDialog";
import { pushAppToast } from "../components/ToastHost";
/* A-2：跨层 UI 原语直取 components/ui，widget 不再反向 import features/settings。 */
import { Toggle } from "../components/ui/controls";
import { M3Slider as Slider } from "../components/ui/M3Slider";
import { getWidgetMeta } from "./registry";
import { widgetDisplayName } from "./display-name";
import { promptRenameInstance } from "./rename";
import { useWidgetUIStore, useWidgetStore } from "./widget-store";
import { useWidgetConfigValues, type WidgetConfig } from "./widget-config";
import { defaultWidgetConfig, sanitizeWidgetConfig } from "./config-schemas";
import { QUICK_CONFIG_FIELDS } from "./quick-config-fields";
import { QuickFieldRow, QuickRow } from "./quick-field-row";
import {
  listStylePresets,
  saveStylePreset,
  deleteStylePreset,
  mergeStyleConfig,
  suggestPresetName,
  exportPresetsJson,
  importPresetsFromPackage,
  type StylePreset
} from "../lib/style-presets";
import { openWidgetSettingsPage, type WidgetConfigPopoverProps } from "./WidgetConfigPopover";
import { usePopoverShell } from "./use-popover-shell";
import "../styles/feature-widget-config.css";

export function WidgetConfigPopoverInner({ instanceId, widgetType, anchor, open, onClose }: WidgetConfigPopoverProps) {
  const tr = useT();
  const meta = getWidgetMeta(widgetType);
  /* S3：标题/aria 走显示名（重命名后弹层跟随；派生字符串订阅，改名才重渲）。 */
  const displayName = useWidgetStore((s) => widgetDisplayName(widgetType, instanceId, s.instances, tr));

  /* N-19 / T-9（第三轮审查修复）：透明度拖动会话的了结从「卸载」改挂
     「visible 翻假」——壳 armed 首开后 Inner 常驻挂载，Esc/互斥连坐/外点
     关闭只把 visible 翻假（退场窗后返回 null），组件并不卸载；若用户
     按住滑条超过退场窗才松手，WakeSlider 已随 DOM 移除、pointer capture
     静默丢失，onCommitEnd 永不触发，瞬态 opacityPreview 残留 store。退场窗
     结束即按预览值落盘（等效完成提交，保留用户意图），只碰本面板管辖的 id；
     卸载兜底由壳一并覆盖。 */
  const commitOpacityPreview = useCallback(() => {
    const st = useWidgetStore.getState();
    const pv = useWidgetUIStore.getState().opacityPreview;
    if (pv && pv.id === instanceId) {
      st.setOpacityPreview(null);
      st.updateWidget(instanceId, { opacity: pv.value });
    }
  }, [instanceId]);

  /* 弹层壳（§1.2）：退场保窗 / 锚点快照 / 单例互斥 / 定位与 resize 重排 /
     Esc（分层让路给 .ctx-menu）/ Tab 焦点陷阱 / 外点关闭，全部与编组面板共用。 */
  const { ref, visible, closing, pos, style } = usePopoverShell({
    open,
    anchor,
    onClose,
    commitOnHide: commitOpacityPreview,
    exclusiveToken: true,
    escapeDefer: () => !!document.querySelector(".ctx-menu")
  });

  if (!visible || !meta) return null;

  return createPortal(
    <div
      ref={ref}
      className={`wcfg-popover${closing ? " is-closing" : ""}${pos?.below ? " is-below" : ""}`}
      role="dialog"
      aria-label={`${displayName} ${tr("配置")}`}
      tabIndex={-1}
      data-interactive
      style={style}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => {
        // 输入框保留原生「剪切/复制/粘贴」菜单；其它区域右键即关闭（与右键菜单同语义）。
        if ((e.target as HTMLElement).closest("input, textarea")) return;
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }}
    >
      <div className="wcfg-header">
        <span className="wcfg-title">{displayName}</span>
        <button type="button" className="wcfg-close" onClick={onClose} aria-label={tr("关闭")} data-interactive>
          <X size={13} />
        </button>
      </div>
      <div className="wcfg-body">
        <InstanceRows instanceId={instanceId} />
        <QuickFields instanceId={instanceId} widgetType={widgetType} />
        <PresetRow instanceId={instanceId} widgetType={widgetType} />
      </div>
      <button
        type="button"
        className="wcfg-more"
        onClick={() => {
          onClose();
          openWidgetSettingsPage(instanceId);
        }}
        data-interactive
      >
        <span>{tr("更多设置")}</span>
        <ChevronRight size={13} />
      </button>
    </div>,
    document.body
  );
}

/* ------------------------------------------------------------------ */
/*  通用行：实例级透明度 / 鼠标穿透（widget-store，而非 config）           */
/* ------------------------------------------------------------------ */

function InstanceRows({ instanceId }: { instanceId: string }) {
  const tr = useT();
  const inst = useWidgetStore((s) => s.instances.find((i) => i.id === instanceId));
  const updateWidget = useWidgetStore((s) => s.updateWidget);
  /* 透明度拖动会话：onChange 只写瞬态预览（画布不重渲），松手/键盘步进时
     一次性写回 instances；受控 value 读预览避免拖动中回跳。 */
  const previewOpacity = useWidgetUIStore((s) =>
    s.opacityPreview && s.opacityPreview.id === instanceId ? s.opacityPreview.value : null
  );
  const commitOpacity = useCallback(() => {
    const st = useWidgetStore.getState();
    const pv = useWidgetUIStore.getState().opacityPreview;
    st.setOpacityPreview(null);
    if (pv && pv.id === instanceId) updateWidget(instanceId, { opacity: pv.value });
  }, [instanceId, updateWidget]);
  return (
    <>
      {/* S3：显示名入口（与卡片右键/设置页同一共享实现，独立卡最高频的就地面
          此前无重命名入口）。按钮文案即当前自定义名，留空回落「重命名」。 */}
      <QuickRow label={tr("名称")}>
        <button
          type="button"
          className="wcfg-mini-btn"
          onClick={() => void promptRenameInstance(instanceId, tr)}
          data-interactive
        >
          {inst?.label?.trim() || tr("重命名")}
        </button>
      </QuickRow>
      <QuickRow label={tr("透明度")}>
        <Slider
          label="透明度"
          value={Math.round((previewOpacity ?? inst?.opacity ?? 1) * 100)}
          min={0}
          max={100}
          step={1}
          suffix="%"
          onChange={(v) => useWidgetStore.getState().setOpacityPreview({ id: instanceId, value: v / 100 })}
          onCommitEnd={commitOpacity}
        />
      </QuickRow>
      <QuickRow label={tr("鼠标穿透")}>
        <Toggle
          on={inst?.clickThrough === true}
          onChange={(v) => updateWidget(instanceId, { clickThrough: v })}
          ariaLabel={tr("鼠标穿透")}
        />
      </QuickRow>
    </>
  );
}

/* ------------------------------------------------------------------ */
/*  quick 字段：schema 驱动                                             */
/* ------------------------------------------------------------------ */

function QuickFields({ instanceId, widgetType }: { instanceId: string; widgetType: string }) {
  const fields = QUICK_CONFIG_FIELDS[widgetType] ?? [];
  /* 读：schema 洗掉损坏字段、补默认（与桌面卡片同一读径）；写：合并后再过
     一遍 schema 校验，但**只落本次改动的键**（F1-09）。此前把 sanitize 的
     整包结果写回，首次改动就把整张 schema 的默认值固化进实例配置——模块
     默认值（以及 catch 兜底值）以后再也下不来：默认值演进对老实例永久
     失效，配置里还会多出一堆用户从未设过的键。 */
  const { config: clean, update } = useWidgetConfigValues(instanceId, widgetType);
  const defaults = useMemo(() => defaultWidgetConfig(widgetType), [widgetType]);
  const commit = useCallback(
    (patch: Partial<WidgetConfig>) => {
      const next = sanitizeWidgetConfig(widgetType, { ...clean, ...patch });
      const diff: Partial<WidgetConfig> = {};
      /* 只回写 patch 里出现过的键；`update` 本来就是增量合并，其余字段保持
         未落盘状态，读取侧照旧走 sanitize 补默认。 */
      for (const key of Object.keys(patch)) diff[key] = next[key];
      update(diff);
    },
    [update, widgetType, clean]
  );
  if (fields.length === 0) return null;
  return (
    <>
      <div className="wcfg-divider" role="separator" />
      {fields.map((f) => (
        <QuickFieldRow
          key={f.key}
          def={f}
          value={clean[f.key]}
          fallback={defaults[f.key]}
          onChange={(v) => commit({ [f.key]: v })}
        />
      ))}
    </>
  );
}

/**/

function PresetRow({ instanceId, widgetType }: { instanceId: string; widgetType: string }) {
  const tr = useT();
  const { config, raw, update } = useWidgetConfigValues(instanceId, widgetType);
  const inst = useWidgetStore((s) => s.instances.find((i) => i.id === instanceId));
  const updateWidget = useWidgetStore((s) => s.updateWidget);
  const [presets, setPresets] = useState<StylePreset[]>(() => listStylePresets(widgetType));
  const [selId, setSelId] = useState("");

  const refresh = () => setPresets(listStylePresets(widgetType));

  const apply = (preset: StylePreset) => {
    update(sanitizeWidgetConfig(widgetType, mergeStyleConfig(config, preset)));
    if (preset.opacity != null) updateWidget(instanceId, { opacity: preset.opacity });
  };

  const save = async () => {
    const label = await promptDialog({ title: tr("保存样式预设"), initialValue: suggestPresetName(widgetType) });
    const name = label?.trim();
    if (!name) return;
    const preset = saveStylePreset({ widgetType, name, config: raw, opacity: inst?.opacity ?? null });
    refresh();
    setSelId(preset.id);
  };

  const remove = async (preset: StylePreset) => {
    if (
      !(await confirmDialog({
        title: tr("删除样式预设"),
        /* U-8：整句模板 + {name} 占位符——拼接式（「确定删除预设「」+名+「」吗？」）
           的语序在英文里不成立，占位符模板才能给出自然译文。 */
        message: tr("确定删除预设「{name}」吗？", { name: preset.name }),
        danger: true
      }))
    )
      return;
    deleteStylePreset(preset.id);
    refresh();
    setSelId("");
  };

  /**/
  const exportPackage = async () => {
    if (listStylePresets().length === 0) {
      void alertDialog({ title: tr("暂无可导出的预设") });
      return;
    }
    try {
      const saved = await invoke<string | null>("export_preset_package", { presetsJson: exportPresetsJson() });
      if (saved) pushAppToast(tr("已导出预设包"), saved, "info");
    } catch (e) {
      void alertDialog({ title: tr("导出失败"), message: commandErrorMessage(e) });
    }
  };
  const importPackage = async () => {
    try {
      const raw = await invoke<string | null>("import_preset_package");
      if (raw == null) return;
      const r = importPresetsFromPackage(raw);
      refresh();
      pushAppToast(tr("预设包已导入"), `${r.added} ${tr("项新增")} · ${r.skipped} ${tr("项跳过")}`, "info");
    } catch (e) {
      void alertDialog({ title: tr("导入失败"), message: commandErrorMessage(e) });
    }
  };

  const selected = presets.find((p) => p.id === selId) ?? null;

  return (
    <>
      <div className="wcfg-divider" role="separator" />
      <div className="wcfg-row wcfg-row-stack wcfg-preset">
        <span className="wcfg-label">{tr("样式预设")}</span>
        <div className="wcfg-preset-controls">
          <select
            className="wcfg-input wcfg-preset-select"
            value={selId}
            aria-label={tr("选择样式预设")}
            data-interactive
            onChange={(e) => {
              const id = e.target.value;
              setSelId(id);
              const preset = presets.find((p) => p.id === id);
              if (preset) apply(preset);
            }}
          >
            <option value="">{presets.length > 0 ? tr("选择预设…") : tr("暂无预设")}</option>
            {presets.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <button type="button" className="wcfg-mini-btn" onClick={() => void save()} data-interactive>
            {tr("存为预设")}
          </button>
          {selected && (
            <button type="button" className="wcfg-mini-btn" onClick={() => void remove(selected)} data-interactive>
              {tr("删除")}
            </button>
          )}
          {isTauri() && (
            <>
              <button type="button" className="wcfg-mini-btn" onClick={() => void exportPackage()} data-interactive>
                {tr("导出包")}
              </button>
              <button type="button" className="wcfg-mini-btn" onClick={() => void importPackage()} data-interactive>
                {tr("导入包")}
              </button>
            </>
          )}
        </div>
      </div>
    </>
  );
}
