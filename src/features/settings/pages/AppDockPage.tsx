/**
 * 设置页 · 应用 Dock 栏（appdock）。
 *
 * 与灵动岛（DockPage）是**并列的两个面**：栏=底边常用，岛=顶边扫一眼。
 * 侧栏里本页紧贴在「灵动岛」上方并成组（SettingsView 的 NAV_ITEMS），
 * 页底给出「相关设置：灵动岛 →」的双向入口。
 *
 * 写入统一走 `useAppDockStore.update`（内部先 `parseAppDockConfig` 钳制再落盘），
 * 所以这里不重复写 clamp——三处校验（表单 / store / Rust）里 store 那一道是权威。
 *
 * ⚠ 新增字段必须三处同改：appdock-model 定义 / AppDockShell 读取 / 本页写入，
 *   否则 `settings-coverage` 与三向对账会红。
 */
import { type ReactNode } from "react";
import {
  CircleDot,
  EyeOff,
  Frame,
  LayoutGrid,
  Link2,
  Maximize2,
  MousePointer2,
  Palette,
  PanelBottom,
  RefreshCw,
  Ruler,
  Sparkles,
  SquareDashedBottom,
  Wallpaper
} from "lucide-react";

import { useT } from "../../../i18n-lite";
import { confirmDialog } from "../../../components/PromptDialog";
import { showToast } from "../../../components/ToastHost";
import { setTaskbarAutohide } from "../../../lib/appdock-api";
import { isTauri } from "../../../lib/tauri";
import { useAppDockCapabilities } from "../../../widget/appdock/use-appdock-capabilities";
import { useSliderDraft } from "../../../lib/use-slider-draft";
import { M3Slider as Slider } from "../../../components/ui/M3Slider";
import {
  APPDOCK_ICON_SIZES,
  type AppDockAlign,
  type AppDockEdge,
  type AppDockIconSize,
  type AppDockMaterial,
  effectiveMaterial
} from "../../../widget/appdock/appdock-model";
import { useAppDockStore } from "../../../widget/appdock/appdock-store";
import { useWidgetStore } from "../../../widget/widget-store";
import { Dropdown, Segmented, SettingRow, SettingToggleRow, SectionTitle } from "../shared";

/** trailing 控件的可达性外包（Segmented / Dropdown 自身无 aria-label）。 */
function Ctl({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="tm-dock-ctl" role="group" aria-label={label}>
      {children}
    </div>
  );
}

export function AppDockPage({ onNavigate }: { onNavigate?: (page: string) => void }) {
  const tr = useT();
  const cfg = useAppDockStore((s) => s.config);
  const update = useAppDockStore((s) => s.update);
  const reset = useAppDockStore((s) => s.reset);
  const removeItem = useAppDockStore((s) => s.removeItem);
  // P2-25：偏移滑条走草稿（拖动期只预览，松手提交一次）。
  const offsetDraft = useSliderDraft((v) => update({ offset: v / 100 }));
  /* 灵动岛固定在顶边（持久化层已把 edge 归为 top）：栏也贴顶时自动让位，
     这里只做提示，实际下移由 AppDockShell 的 style 负责。 */
  const islandOn = useWidgetStore((s) => s.dock.enabled);

  /* §2.2：能力协商（getAppDockCapabilities + 卸载守卫）与桌面栏共用同一 hook。 */
  const caps = useAppDockCapabilities();

  const material = effectiveMaterial(cfg.material, caps.snapshot);
  const fellBack = cfg.material === "liquid" && !caps.snapshot;
  /* FSet-01：禁用态必须同时传给控件本身（fieldset[disabled] 只管原生表单
     控件，Segmented 是 div[role=radio]、滑条是指针面 div）——否则灰掉的
     贴边/对齐/偏移仍可点并静默写盘，而 AppDockShell 完全忽略这些字段。 */
  const freePosLocked = !!cfg.freePos;

  const tint = useSliderDraft((v) => update({ tint: v / 100 }));
  const alpha = useSliderDraft((v) => update({ surfaceAlpha: v / 100 }));
  const amp = useSliderDraft((v) => update({ hoverAmp: v / 100 }));
  const delay = useSliderDraft((v) => update({ hideDelayMs: v }));

  return (
    <>
      <section className="tm-section">
        <SectionTitle fx text={tr("应用 Dock 栏")} />
        <SettingToggleRow
          icon={PanelBottom}
          id="appdock.enabled"
          title="启用应用 Dock 栏"
          desc="屏幕边缘的应用启动条，与桌面小组件同层显示"
          on={cfg.enabled}
          onChange={(v) => update({ enabled: v })}
        />
        {/* 贴边 / 对齐 / 偏移三行是「自动贴边」的参数：自由摆放后不再生效，
            置灰而不是隐起来——用户恢复贴边后不用重新找入口。 */}
        <SettingRow icon={SquareDashedBottom} id="appdock.edge" title="贴边" desc="装在屏幕底边还是顶边">
          <fieldset className="tm-dock-fieldset" disabled={freePosLocked} aria-label={tr("贴边")}>
            <Segmented<AppDockEdge>
              value={cfg.edge}
              disabled={freePosLocked}
              options={[
                { id: "bottom", label: "底边" },
                { id: "top", label: "顶边" }
              ]}
              onChange={(edge) => update({ edge })}
            />
          </fieldset>
        </SettingRow>
        {cfg.edge === "top" && islandOn && (
          <p className="tm-appdock-note" role="status">
            {tr("贴顶时会自动为灵动岛让出一段距离（岛固定在顶边）。")}
          </p>
        )}
        <SettingRow icon={Ruler} id="appdock.align" title="对齐" desc="居中或靠左右，配合偏移微调">
          <fieldset className="tm-dock-fieldset" disabled={freePosLocked} aria-label={tr("对齐")}>
            <Segmented<AppDockAlign>
              value={cfg.align}
              disabled={freePosLocked}
              options={[
                { id: "left", label: "左" },
                { id: "center", label: "居中" },
                { id: "right", label: "右" }
              ]}
              onChange={(align) => update({ align })}
            />
          </fieldset>
        </SettingRow>
        <SettingRow icon={MousePointer2} id="appdock.offset" title="偏移" desc="靠左右时的边距（居中时无效）">
          <fieldset
            className="tm-dock-fieldset"
            disabled={cfg.align === "center" || freePosLocked}
            aria-label={tr("偏移")}
          >
            {/* P2-25（FSet-06 同类未清）：偏移直连 `update({offset})` 时，
                appdock-store 每次 persist 都整包 parseAppDockConfig +
                localStorageWriteWithBackup + emitWithRetry——拖一次上百轮。
                与同页其它滑条一致走草稿，松手才提交一次。 */}
            <Slider
              label="偏移"
              value={offsetDraft.draft ?? Math.round(cfg.offset * 100)}
              min={0}
              max={100}
              step={1}
              suffix="%"
              disabled={cfg.align === "center" || freePosLocked}
              onChange={offsetDraft.slide}
              onCommitEnd={offsetDraft.commitEnd}
            />
          </fieldset>
        </SettingRow>
        {/* 自由摆放：位置由编辑模式里的拖动把手写入（freePos）。
            摆过之后上面三行（贴边/对齐/偏移）不再生效——必须说清楚，
            否则用户会以为“改了设置没反应”；同时给一条退回贴边的路径。 */}
        {cfg.freePos ? (
          <p className="tm-appdock-note" role="status">
            {tr("已自由摆放（{x}, {y}），贴边 / 对齐 / 偏移不再生效", {
              x: cfg.freePos.x,
              y: cfg.freePos.y
            })}
            <button
              type="button"
              className="tm-appdock-note-btn"
              onClick={() => update({ freePos: null })}
              data-interactive
            >
              {tr("恢复默认贴边")}
            </button>
          </p>
        ) : (
          <p className="tm-appdock-note">{tr("在编辑小组件时拖动 Dock 左上角的把手，可把整条栏摆到任意位置。")}</p>
        )}
      </section>

      <div className="tm-divider" />

      <section className="tm-section">
        <SectionTitle text={tr("外观")} />
        <SettingRow icon={Maximize2} id="appdock.icon-size" title="图标大小" desc="档位式尺寸，避免滑条调不回默认">
          <Ctl label={tr("图标大小")}>
            <Segmented<string>
              value={String(cfg.iconSize)}
              options={APPDOCK_ICON_SIZES.map((s) => ({ id: String(s), label: String(s) }))}
              onChange={(v) => update({ iconSize: Number(v) as AppDockIconSize })}
            />
          </Ctl>
        </SettingRow>
        <SettingRow icon={Ruler} id="appdock.gap" title="图标间距" desc="相邻图标之间的距离">
          <Ctl label={tr("图标间距")}>
            <Dropdown<string>
              value={String(cfg.gap)}
              options={["4", "6", "8", "10", "12"].map((v) => ({ id: v, label: `${v} px` }))}
              onChange={(v) => update({ gap: Number(v) })}
            />
          </Ctl>
        </SettingRow>
        <SettingToggleRow
          icon={LayoutGrid}
          id="appdock.launcher"
          title="启动台按钮"
          desc="在 Dock 栏左端显示「开始」按钮，点开应用启动台（快捷键 Ctrl+Alt+L）"
          on={cfg.showLauncher}
          onChange={(v) => update({ showLauncher: v })}
        />
        <SettingToggleRow
          icon={PanelBottom}
          id="appdock.collapse-taskbar"
          title="折叠 Windows 任务栏"
          desc="把任务栏切到系统「自动隐藏」，底边让给 Dock（鼠标触底可唤回；关闭后恢复始终显示）"
          on={cfg.collapseTaskbar}
          onChange={(v) => {
            /* P2-41：先执行系统动作、成功才落盘（与「开机启动」同一口径）。
               此前先 `update({ collapseTaskbar })` 再 invoke，失败只 console.warn
               ——组策略 / 权限拒绝时配置已写盘、开关停在「开」，系统任务栏纹丝
               不动，用户只能反复点。 */
            if (!isTauri()) {
              update({ collapseTaskbar: v });
              return;
            }
            void setTaskbarAutohide(v)
              .then((active) => {
                /* 系统接受调用但没切换（Win11 部分版本）同样不能落盘。 */
                if (active === false && v) {
                  showToast(tr("系统未接受任务栏折叠，任务栏仍会显示"), "error");
                  return;
                }
                update({ collapseTaskbar: v });
              })
              .catch((err: unknown) => {
                console.warn("[appdock] taskbar autohide failed", err);
                showToast(tr("任务栏折叠失败"), "error");
              });
          }}
        />
        <SettingToggleRow
          icon={Frame}
          id="appdock.background"
          title="栏体背景"
          desc="显示玻璃底板；关闭后图标直接浮在桌面（材质与染色随之失效）"
          on={cfg.showBackground}
          onChange={(v) => update({ showBackground: v })}
        />
        {/* 底板关闭时，材质 / 染色 / 底色三行没有作用对象：置灰而不是隐藏，
            用户打开底板后无需重新找入口。 */}
        <SettingRow icon={Sparkles} id="appdock.material" title="材质" desc="纯色 / 磨砂 / 液态玻璃（折射）">
          <fieldset className="tm-dock-fieldset" disabled={!cfg.showBackground} aria-label={tr("材质")}>
            <Segmented<string>
              value={cfg.material}
              disabled={!cfg.showBackground}
              options={[
                { id: "solid", label: "纯色" },
                { id: "frosted", label: "磨砂" },
                { id: "liquid", label: "液态" }
              ]}
              onChange={(v) => update({ material: v as AppDockMaterial })}
            />
          </fieldset>
        </SettingRow>
        {fellBack && cfg.showBackground && (
          <p className="tm-appdock-note" role="status">
            {tr("当前设备暂不支持折射，已按磨砂玻璃渲染（设置已保留）。")}
            {caps.reason ? ` ${caps.reason}` : ""}
          </p>
        )}
        <SettingRow icon={Palette} id="appdock.tint" title="主色染色" desc="叠一层壁纸主色，让玻璃更贴近桌面">
          <fieldset className="tm-dock-fieldset" disabled={!cfg.showBackground} aria-label={tr("主色染色")}>
            <Slider
              label="主色染色"
              value={tint.draft ?? Math.round(cfg.tint * 100)}
              min={0}
              max={24}
              step={1}
              suffix="%"
              disabled={!cfg.showBackground}
              onChange={tint.slide}
              onCommitEnd={tint.commitEnd}
            />
          </fieldset>
        </SettingRow>
        <SettingRow
          icon={Wallpaper}
          id="appdock.surface-alpha"
          title="底色不透明度"
          desc="越低越透，太高会看起来像塑料板"
        >
          <fieldset className="tm-dock-fieldset" disabled={!cfg.showBackground} aria-label={tr("底色不透明度")}>
            <Slider
              label="底色不透明度"
              value={alpha.draft ?? Math.round(cfg.surfaceAlpha * 100)}
              min={2}
              max={18}
              step={1}
              suffix="%"
              disabled={!cfg.showBackground}
              onChange={alpha.slide}
              onCommitEnd={alpha.commitEnd}
            />
          </fieldset>
        </SettingRow>
      </section>

      <div className="tm-divider" />

      <section className="tm-section">
        <SectionTitle text={tr("行为")} />
        <SettingRow icon={CircleDot} id="appdock.hover-amp" title="悬停放大" desc="指针附近的图标放大并上浮">
          <Slider
            label="悬停放大"
            value={amp.draft ?? Math.round(cfg.hoverAmp * 100)}
            min={0}
            max={60}
            step={2}
            suffix="%"
            onChange={amp.slide}
            onCommitEnd={amp.commitEnd}
          />
        </SettingRow>
        <SettingToggleRow
          icon={RefreshCw}
          id="appdock.reflect"
          title="图标倒影"
          desc="图标下方淡出倒影（会略微增加栏体高度）"
          on={cfg.reflect}
          onChange={(v) => update({ reflect: v })}
        />
        <SettingToggleRow
          icon={EyeOff}
          id="appdock.auto-hide"
          title="自动收起"
          desc="指针离开后收到底边，只留一条细边唤回"
          on={cfg.autoHide}
          onChange={(v) => update({ autoHide: v })}
        />
        <SettingRow icon={MousePointer2} id="appdock.hide-delay" title="收起延迟" desc="指针离开后多久收起">
          <fieldset className="tm-dock-fieldset" disabled={!cfg.autoHide} aria-label={tr("收起延迟")}>
            <Slider
              label="收起延迟"
              value={delay.draft ?? cfg.hideDelayMs}
              min={200}
              max={3000}
              step={100}
              suffix=" ms"
              disabled={!cfg.autoHide}
              onChange={delay.slide}
              onCommitEnd={delay.commitEnd}
            />
          </fieldset>
        </SettingRow>
        <SettingToggleRow
          icon={CircleDot}
          id="appdock.running-dot"
          title="运行指示点"
          desc="正在运行的应用图标下方显示小圆点"
          on={cfg.showRunning}
          onChange={(v) => update({ showRunning: v })}
        />
      </section>

      <div className="tm-divider" />

      <section className="tm-section">
        <SectionTitle>
          {tr("已添加")} · {cfg.items.length}
        </SectionTitle>
        {cfg.items.length === 0 ? (
          <p className="tm-appdock-note">{tr("还没有条目。把 exe / 快捷方式 / 文件夹 / 网址直接拖到栏上即可添加。")}</p>
        ) : (
          <ul className="tm-appdock-list">
            {cfg.items.map((it) => (
              <li key={it.id} className="tm-appdock-list-item">
                <span className="tm-appdock-list-label" title={it.path}>
                  {it.label}
                </span>
                <button
                  type="button"
                  className="tm-appdock-list-remove"
                  onClick={() => removeItem(it.id)}
                  aria-label={`${tr("从栏中移除")}：${it.label}`}
                >
                  ×
                </button>
              </li>
            ))}
          </ul>
        )}
        {cfg.items.length > 1 && <p className="tm-appdock-note">{tr("拖动图标可排序（Alt + ←/→ 也可排序）")}</p>}
        <div className="tm-appdock-footer">
          <button
            type="button"
            className="tm-appdock-link"
            onClick={async () => {
              /* 一键会清空全部条目并关闭栏体（不可撤销）：与回收站删除同档，
                 必须过一次确认，避免误点把用户的整条 Dock 清掉。 */
              if (
                await confirmDialog({
                  title: tr("重置应用 Dock 栏"),
                  message: tr("将清空栏内全部应用，并恢复默认外观与位置。此操作无法撤销。"),
                  confirmLabel: tr("重置"),
                  danger: true
                })
              ) {
                reset();
              }
            }}
          >
            {tr("重置为默认")}
          </button>
          {onNavigate && (
            <button type="button" className="tm-appdock-link" onClick={() => onNavigate("dock")}>
              <Link2 size={13} aria-hidden="true" />
              {tr("相关设置：灵动岛")}
            </button>
          )}
        </div>
        <p className="tm-appdock-note">
          {tr("当前生效材质：")}
          {tr(material)}
        </p>
        <p className="tm-appdock-note">{tr("与桌面小组件同层（仅主屏）：普通窗口会盖住它，全屏应用会完全遮住。")}</p>
      </section>
    </>
  );
}
