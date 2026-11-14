/**
 * 灵动岛磁贴 / 杂项面板条目的设置页（R5：从 widget-configs.tsx 搬出）。
 *
 * 三类页面的共同点：都挂在「无实例」的磁贴或杂项条目上，配置直接落
 * `tile.config`（有 instanceId 时转写实例 widget-config）。`MiniSurfaceSection`
 * 先列「磁贴表面即时生效」的字段（`miniConfigFields()` 白名单），完整配置
 * 折叠在下方——这是「右键有效、更多设置无效」那次事故后定下的口径。
 */

import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { LayoutGrid, Trash2 } from "lucide-react";
import { getWidgetMeta } from "../../widget/registry";
import { miniConfigFields } from "../../widget/quick-config-fields";
import { QuickFieldRow } from "../../widget/quick-field-row";
import { useWidgetStore, type DockTile } from "../../widget/widget-store";
import { CHANGE_EVENT, type WidgetConfig } from "../../widget/widget-config";
import { sanitizeWidgetConfig, defaultWidgetConfig } from "../../widget/config-schemas";
import { MISC_TYPE } from "../../widget/widgets/misc/MiscBoardPanel";
import { removeItem, sanitizeMiscItems } from "../../widget/widgets/misc/misc-layout";
import { locateWidgetCrossWindow } from "../../widget/locate-widget";
import { useT } from "../../i18n-lite";
import { loadWidgetConfig, saveWidgetConfig } from "../../widget/widget-config";
import { InstanceBehaviorRows, WidgetTypeConfigFields } from "./widget-configs";
import { widgetDisplayName } from "../../widget/display-name";
import { type Page, SettingRow, SectionTitle } from "./shared";

/* ---- 各小组件配置子组件 ---- */

function MiniSurfaceSection({
  type,
  config,
  commit
}: {
  type: string;
  config: WidgetConfig;
  commit: (p: Partial<WidgetConfig>) => void;
}) {
  const tr = useT();
  const fields = miniConfigFields(type);
  const defaults = useMemo(() => defaultWidgetConfig(type), [type]);
  if (fields.length === 0) return null;
  return (
    <div className="tm-config-scope">
      <div className="tm-config-scope-head">
        <span className="tm-config-scope-title">{tr("磁贴表面")}</span>
        <span className="tm-config-scope-desc">{tr("以下项在灵动岛磁贴上直接生效")}</span>
      </div>
      <div className="tm-config-grid">
        {fields.map((f) => (
          <QuickFieldRow
            key={f.key}
            def={f}
            value={config[f.key]}
            fallback={defaults[f.key]}
            variant="settings"
            allowZones={false}
            desc={f.kind === "toggle" ? tr("在磁贴表面生效") : f.kind === "color" ? tr("留空跟随主题") : ""}
            onChange={(v) => commit({ [f.key]: v })}
          />
        ))}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ *
 * 灵动岛磁贴配置页（侧栏「灵动岛」折叠列表的落点）：岛就是一个独立视图，
 * 磁贴在这里像桌面组件一样正常配置。
 *  - 绑定的实例**仍在画布上** → 跳转实例配置页（共享同一份 widget-config）；
 *  - 实例已被删除 / 仅存于回收站 → 停在本页按 tile.config 配置（此前会弹到
 *    「当前视图小组件」列表，用户点课程表看到的正是这个错误界面）；
 *  - 「杂项」磁贴 → 渲染面板组件列表（下级目录：磁贴 → 组件 → 设置）。
 * ------------------------------------------------------------------ */

export function DockTileConfigPage({ tileId, onNavigate }: { tileId: string; onNavigate: (p: Page) => void }) {
  const tr = useT();
  const dock = useWidgetStore((s) => s.dock);
  const setDockTileConfig = useWidgetStore((s) => s.setDockTileConfig);
  const removeDockTile = useWidgetStore((s) => s.removeDockTile);
  const tile = dock.tiles.find((t) => t.id === tileId);
  const meta = tile ? getWidgetMeta(tile.type) : undefined;
  // 绑定的画布实例（存在才用实例的配置源；实例被删后磁贴仍在 → 回落磁贴私有配置）。
  const inst = useWidgetStore((s) =>
    tile?.instanceId ? s.instances.find((i) => i.id === tile.instanceId) : undefined
  );
  /* S4：绑定实例的标题走实例显示名（重命名后跟随）。 */
  const instDisplayName = useWidgetStore((s) =>
    tile?.instanceId ? widgetDisplayName(tile.type, tile.instanceId, s.instances, tr) : null
  );
  const hasTile = !!tile;

  useEffect(() => {
    if (!hasTile) onNavigate("dock");
  }, [hasTile, onNavigate]);

  /* 配置状态与读写。两个来源，读写键与磁贴展开面（dockTileInstanceId）严格一致：
     - 绑定实例：读写实例的 widget-config 键（画布卡片 / 展开面同源），外部改动
       （桌面端弹窗、其他窗口）经 CHANGE_EVENT / state:layout 投影重读；
     - 无实例（含实例已删的悬空绑定）：tile.config 为权威（store 订阅重读），
       写入时双写 tile.config（store + 后端 + 备份）与 widget-config 键
       （已展开的面板即时生效）。 */
  const configKey = tile ? (tile.instanceId ?? `dock-tile-${tile.id}`) : "";
  const type = inst?.type ?? tile?.type ?? "";
  /* P1-4：无实例磁贴的单一合并读取（挂载 / CHANGE_EVENT 重读 / tile.config
     变化 effect 三处共用同一口径）：tile.config（展示开关等落种字段）打底、
     widget-config 合成键（展开面组件写入的课程表 data/profiles 等用户数据）
     叠加。任何一处只回读单一源，随后的 commit 以 config 为基底整键写回就会
     把另一源的数据冲掉。绑定/悬空实例（instanceId 在场）只读实例配置键。 */
  const readMergedTileConfig = (t: DockTile | undefined, key: string): WidgetConfig =>
    t && !t.instanceId ? { ...(t.config ?? {}), ...loadWidgetConfig(key) } : loadWidgetConfig(key);
  const [config, setConfig] = useState<WidgetConfig>(() => {
    if (!tile) return {};
    if (inst) return sanitizeWidgetConfig(type, loadWidgetConfig(configKey));
    // 无实例磁贴：合成键里除 tile.config 落种的展示开关外，还可能有组件自己
    // 写入的用户数据（如课程表 data/profiles）——必须以键内容为基底合并，
    // 否则保存展示开关时会把那些数据整键冲掉。
    return sanitizeWidgetConfig(type, readMergedTileConfig(tile, configKey));
  });
  const configRef = useRef(config);
  configRef.current = config;

  // 重读监听（同 WidgetConfigPage 的理由：外部改动不能被本页的旧 state 覆盖）。
  // P1：无实例磁贴**同样**重读——此前两条通道都以 `!inst` 早退，桌面端展开面
  // 组件经合成键写入的用户数据（课程表 data/profiles 等）不触发本页重读，
  // 随后拨任一开关 commit 会用挂载时的陈旧基线整键覆盖、把新数据冲掉。
  const reloadConfig = () => {
    const st = useWidgetStore.getState();
    const tile0 = st.dock.tiles.find((t) => t.id === tileId);
    const t0 = st.instances.find((i) => i.id === configKey)?.type ?? tile0?.type;
    if (!t0) return;
    setConfig(sanitizeWidgetConfig(t0, readMergedTileConfig(tile0, configKey)));
  };
  useEffect(() => {
    if (!configKey) return;
    const onChanged = (e: Event) => {
      if ((e as CustomEvent<string>).detail === configKey) reloadConfig();
    };
    window.addEventListener(CHANGE_EVENT, onChanged);
    return () => window.removeEventListener(CHANGE_EVENT, onChanged);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reloadConfig 每次经 getState 现取真值，监听仅在 configKey/tileId 变化时重挂
  }, [configKey, tileId]);
  // 无实例：tile.config 变化（就地配置弹层 / 其他窗口 / 撤销恢复）重读。
  const tileConfigRaw = useWidgetStore((s) => (tile ? s.dock.tiles.find((t) => t.id === tile.id)?.config : undefined));
  useEffect(() => {
    if (inst || !tile) return;
    // P1-4：与挂载同口径的合并读取——此前这里只回读 tileConfigRaw，丢掉
    // widget-config 合成键里的用户数据（课程表 profiles 等），随后 commit
    // 整键写回即丢数据。
    setConfig(sanitizeWidgetConfig(tile.type, readMergedTileConfig(tile, configKey)));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- tile 以 id/type/config 快照为失效信号，configKey 与读取函数为当渲染派生值
  }, [inst, tile?.id, tile?.type, tileConfigRaw]);

  const commit = (patch: Partial<WidgetConfig>) => {
    if (!tile) return;
    const next = sanitizeWidgetConfig(type, { ...configRef.current, ...patch });
    configRef.current = next;
    setConfig(next);
    if (inst) {
      saveWidgetConfig(configKey, next);
    } else {
      setDockTileConfig(tile.id, next);
      saveWidgetConfig(configKey, next);
    }
  };

  if (!tile || !meta) return null;

  /* 同一份配置被两种形态读（磁贴表面 / 展开面板）：把表面生效的字段单独成组，
     完整配置收进折叠区。只有真正没有表面配置的类型（miniFields 空）才默认展开
     —— 那种类型折叠区就是全部内容，收起会让页面看起来是空的。 */
  const miniFields = miniConfigFields(tile.type);

  /* 「杂项」磁贴：面板自己是一块组件板 —— 本页列出板上的组件（下级目录），
     点组件进入其设置页（dock-tile-item-<tileId>:<itemId>）。 */
  if (tile.type === MISC_TYPE) {
    return <MiscBoardConfigPage tileId={tileId} onNavigate={onNavigate} />;
  }

  const locate = () => {
    if (tile.instanceId) void locateWidgetCrossWindow(tile.instanceId);
  };

  return (
    <section className="tm-section">
      <SectionTitle>
        {instDisplayName ?? tr(meta.name)} · {tr("灵动岛磁贴")}
      </SectionTitle>
      {inst && (
        <div className="tm-config-grid">
          <InstanceBehaviorRows instanceId={inst.id} />
        </div>
      )}
      <MiniSurfaceSection type={tile.type} config={config} commit={commit} />
      <details className="tm-config-scope tm-config-scope-details" open={miniFields.length === 0 || undefined}>
        <summary className="tm-config-scope-head">
          <span className="tm-config-scope-title">{inst ? tr("完整卡片设置") : tr("展开面板设置")}</span>
          <span className="tm-config-scope-desc">
            {inst
              ? tr("作用于画布上的卡片与点开磁贴后的展开面板")
              : tr("点开磁贴后生效；磁贴表面请用上方「磁贴表面」组")}
          </span>
        </summary>
        <div className="tm-config-grid">
          <WidgetTypeConfigFields type={tile.type} instanceId={configKey} config={config} update={commit} />
        </div>
      </details>
      {/* 灵动岛磁贴区：定位 / 移除磁贴。磁贴移除不影响画布实例。 */}
      <div className="tm-config-danger">
        {inst && (
          <SettingRow title={tr("在画布中定位")} desc={tr("选中并置顶画布上的此小组件，桌面层高亮 1.2 秒")}>
            <button className="tm-btn-secondary" data-interactive onClick={locate}>
              {tr("定位")}
            </button>
          </SettingRow>
        )}
        <SettingRow title={tr("从灵动岛移除")} desc={tr("磁贴从岛上消失，画布实例与组件设置不受影响")}>
          <button className="tm-btn-danger" data-interactive onClick={() => removeDockTile(tile.id)}>
            {tr("移除")}
          </button>
        </SettingRow>
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------ *
 * 「杂项」面板的两级设置页：
 *  - MiscBoardConfigPage：列出面板上的组件（进入设置 / 移除）；
 *  - MiscItemConfigPage：单个组件的设置，读写 `<tileId>:<itemId>` 的
 *    widget-config（与 MiscBoardPanel 里画布组件的取数键一致，改动即时生效）。
 * ------------------------------------------------------------------ */
function MiscBoardConfigPage({ tileId, onNavigate }: { tileId: string; onNavigate: (p: Page) => void }) {
  const tr = useT();
  const dock = useWidgetStore((s) => s.dock);
  const setDockTileConfig = useWidgetStore((s) => s.setDockTileConfig);
  const removeDockTile = useWidgetStore((s) => s.removeDockTile);
  const tile = dock.tiles.find((t) => t.id === tileId);
  const items = useMemo(() => sanitizeMiscItems(tile?.config?.items), [tile?.config]);

  const hasTile = !!tile;
  useEffect(() => {
    if (!hasTile) onNavigate("dock");
  }, [hasTile, onNavigate]);
  if (!tile) return null;

  return (
    <section className="tm-section">
      <SectionTitle>
        {tr("杂项")} · {tr("灵动岛磁贴")}
      </SectionTitle>
      <SettingRow
        title={tr("面板里的组件")}
        desc={tr("点「设置」配置单个组件；在灵动岛展开面板可拖动排布、添加组件")}
      ></SettingRow>
      {items.length === 0 ? (
        <SettingRow
          title={tr("面板里还没有组件")}
          desc={tr("在灵动岛展开杂项面板，点右上角「+」添加小组件")}
        ></SettingRow>
      ) : (
        <div className="tm-misc-set-grid">
          {items.map((item, i) => {
            const meta = getWidgetMeta(item.type);
            const Icon = meta?.icon ?? LayoutGrid;
            return (
              <div className="tm-misc-set-card" key={item.id} style={{ "--sti": i } as CSSProperties}>
                <Icon size={15} aria-hidden="true" />
                <span className="tm-misc-set-name">{meta ? tr(meta.name) : item.type}</span>
                <button
                  className="tm-btn-secondary"
                  onClick={() => onNavigate(`dock-tile-item-${tileId}:${item.id}`)}
                  data-interactive
                >
                  {tr("设置")}
                </button>
                <button
                  className="tm-btn-danger tm-misc-set-del"
                  aria-label={tr("移除 {name}", { name: meta ? tr(meta.name) : item.type })}
                  title={tr("从面板移除")}
                  onClick={() => setDockTileConfig(tile.id, { items: removeItem(items, item.id) })}
                  data-interactive
                >
                  <Trash2 size={13} />
                </button>
              </div>
            );
          })}
        </div>
      )}
      <div className="tm-config-danger">
        <SettingRow title={tr("从灵动岛移除")} desc={tr("磁贴从岛上消失，面板组件的排布与设置保留在磁贴数据里")}>
          <button className="tm-btn-danger" data-interactive onClick={() => removeDockTile(tile.id)}>
            {tr("移除")}
          </button>
        </SettingRow>
      </div>
    </section>
  );
}

/** 杂项面板单个组件的设置页：`dock-tile-item-<tileId>:<itemId>`。 */
export function MiscItemConfigPage({ pageId, onNavigate }: { pageId: string; onNavigate: (p: Page) => void }) {
  const tr = useT();
  // pageId 形如 "dock-tile-item-<tileId>:<itemId>"：tile id（uuid）不含冒号，
  // 以第一个冒号切分即可无歧义还原两级 id。
  const rest = pageId.slice("dock-tile-item-".length);
  const sep = rest.indexOf(":");
  const tileId = sep > 0 ? rest.slice(0, sep) : rest;
  const itemId = sep > 0 ? rest.slice(sep + 1) : "";

  const dock = useWidgetStore((s) => s.dock);
  const setDockTileConfig = useWidgetStore((s) => s.setDockTileConfig);
  const tile = dock.tiles.find((t) => t.id === tileId);
  const items = useMemo(() => sanitizeMiscItems(tile?.config?.items), [tile?.config]);
  const item = items.find((i) => i.id === itemId);
  const meta = item ? getWidgetMeta(item.type) : undefined;
  const configId = `${tileId}:${itemId}`;

  // 磁贴或条目被移除 → 回杂项面板页（面板页再无磁贴时自己回灵动岛页）。
  const hasItem = !!item;
  useEffect(() => {
    if (!hasItem) onNavigate(`dock-tile-${tileId}`);
  }, [hasItem, tileId, onNavigate]);

  // 与 WidgetConfigPage 相同的配置读写与实时同步（改设置 → 岛上面板即时生效）。
  const [config, setConfig] = useState<WidgetConfig>(() => loadWidgetConfig(configId));
  useEffect(() => {
    setConfig(loadWidgetConfig(configId));
  }, [configId]);
  useEffect(() => {
    const reload = () => setConfig(loadWidgetConfig(configId));
    const onChanged = (e: Event) => {
      if ((e as CustomEvent<string>).detail === configId) reload();
    };
    window.addEventListener(CHANGE_EVENT, onChanged);
    return () => window.removeEventListener(CHANGE_EVENT, onChanged);
  }, [configId]);

  if (!tile || !item || !meta) return null;

  const update = (patch: Partial<WidgetConfig>) => {
    const next = { ...config, ...patch };
    setConfig(next);
    saveWidgetConfig(configId, sanitizeWidgetConfig(item.type, next));
  };

  return (
    <section className="tm-section">
      <SectionTitle>
        {tr(meta.name)} · {tr("杂项组件")}
      </SectionTitle>
      <div className="tm-config-grid">
        <WidgetTypeConfigFields type={item.type} instanceId={configId} config={config} update={update} />
      </div>
      <div className="tm-config-danger">
        <button
          className="tm-btn-danger"
          onClick={() => {
            setDockTileConfig(tile.id, { items: removeItem(items, item.id) });
            onNavigate(`dock-tile-${tileId}`);
          }}
          data-interactive
        >
          <Trash2 size={14} /> {tr("从杂项移除")}
        </button>
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------ */
/*  编组设置页（group-config-<groupId>）：对编组这一栏（容器）本身的设置   */
/* ------------------------------------------------------------------ */

/**
 * 编组（标签条容器）在设置窗口的配置页：组级透明度作用于容器壳背景
 * （全局 × 组 × 成员逐级相乘）、成员列表（切换显示 / 移出编组）、解散编组。
 * 与桌面右键「配置」弹层同读一份 widget-store.groups，改动即时按屏落盘并
 * 经 state:layout 投影回桌面。
 */
