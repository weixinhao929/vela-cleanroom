/**
 * 快捷方式类小组件的设置页配置表单（应用清单 / 自动归类规则 / 内置位置）。
 *
 * R5：从 widget-configs.tsx 搬出。自动归类的预设扩展名表与 `AutoOrganizeCfg`
 * 随组件一起走，避免两处各存一份。
 */
import { useState } from "react";
import { Trash2 } from "lucide-react";
import { pickFolder } from "../../../lib/shell";
import { invoke, isTauri } from "../../../lib/tauri";
import { commandErrorMessage } from "../../../lib/command-error";
import type { PathKind } from "../../../types/bindings/PathKind";
import { pickFilePath } from "../../../lib/file-dialog";
import { loadWidgetConfig as loadSharedWidgetConfig, type WidgetConfig } from "../../../widget/widget-config";
import type { WidgetConfigFieldProps } from "../widget-configs";
import { SettingRow } from "../../../components/ui/settings-row";
import {
  loadCustomShortcuts,
  loadShortcutFolders,
  loadShortcutPositions,
  pruneFolderChildren,
  normShortcutPath,
  mapLimit,
  type CustomShortcut
} from "../../../widget/shortcuts-shared";
import { useT } from "../../../i18n-lite";
import { Stepper, Segmented, SettingToggleRow } from "../shared";
import { ROW_FOLDER_PREVIEW } from "../settings-rows";
import { suggestGroups, stemOf, type SuggestedGroup } from "../../../widget/grouping-suggest";

const BUILTIN_LOCATIONS: { id: string; label: string }[] = [
  { id: "recycle", label: "回收站" },
  { id: "computer", label: "此电脑" },
  { id: "documents", label: "文档" },
  { id: "downloads", label: "下载" },
  { id: "pictures", label: "图片" },
  { id: "music", label: "音乐" },
  { id: "videos", label: "视频" },
  { id: "desktop", label: "桌面" }
];
//
const AUTO_ORGANIZE_EXT_PRESETS = [
  ".pdf",
  ".doc",
  ".docx",
  ".xls",
  ".xlsx",
  ".ppt",
  ".pptx",
  ".jpg",
  ".png",
  ".mp4",
  ".zip",
  ".exe"
];

type AutoOrganizeCfg = {
  watchPath: string;
  extensions: string[];
  nameTokens: string[];
  extEnabled: boolean;
  nameEnabled: boolean;
  notify: boolean;
  /**/
  olderThanDays: number;
  olderBy: "modified" | "created";
  minSizeMb: number;
};

function AutoOrganizeEditor({
  config,
  update,
  classify,
  instanceId
}: {
  config: WidgetConfig;
  update: (p: Partial<WidgetConfig>) => void;
  classify: (path: string, fallbackLabel: string) => Promise<CustomShortcut>;
  /** 写前现读权威配置用（F7-01）：classify 是异步窗，期间桌面侧可能并入新条目。 */
  instanceId: string;
}) {
  const tr = useT();
  const [tokenText, setTokenText] = useState("");
  const [scanning, setScanning] = useState(false);
  const [scanMsg, setScanMsg] = useState<string | null>(null);
  /**/
  const [suggestions, setSuggestions] = useState<SuggestedGroup[] | null>(null);
  const [groupOn, setGroupOn] = useState<Record<string, boolean>>({});
  const [filePick, setFilePick] = useState<Record<string, Set<string>>>({});
  const [applying, setApplying] = useState(false);
  const raw = config.autoOrganize as Partial<AutoOrganizeCfg> | undefined;
  const cfg: AutoOrganizeCfg = {
    watchPath: typeof raw?.watchPath === "string" ? raw.watchPath : "",
    extensions: Array.isArray(raw?.extensions) ? raw!.extensions : [],
    nameTokens: Array.isArray(raw?.nameTokens) ? raw!.nameTokens : [],
    extEnabled: raw?.extEnabled !== false,
    nameEnabled: raw?.nameEnabled === true,
    notify: raw?.notify === true,
    olderThanDays: typeof raw?.olderThanDays === "number" ? raw.olderThanDays : 0,
    olderBy: raw?.olderBy === "created" ? "created" : "modified",
    minSizeMb: typeof raw?.minSizeMb === "number" ? raw.minSizeMb : 0
  };
  const patch = (p: Partial<AutoOrganizeCfg>) => update({ autoOrganize: { ...cfg, ...p } });

  const pickWatch = async () => {
    if (!isTauri()) return;
    try {
      const path = await pickFolder();
      if (path) patch({ watchPath: path });
    } catch {
      // ignore
    }
  };

  const scan = async () => {
    if (!isTauri() || !cfg.watchPath) return;
    setScanning(true);
    setScanMsg(null);
    setSuggestions(null);
    try {
      const paths = await invoke<string[]>("scan_auto_organize", {
        watchPath: cfg.watchPath,
        extensions: cfg.extensions,
        nameTokens: cfg.nameTokens,
        extEnabled: cfg.extEnabled,
        nameEnabled: cfg.nameEnabled,
        olderThanDays: cfg.olderThanDays,
        olderBy: cfg.olderBy,
        minSizeMb: cfg.minSizeMb
      });
      const groups = suggestGroups(paths);
      if (groups.length === 0) {
        setScanMsg(paths.length === 0 ? tr("没有扫描到符合条件的文件") : tr("没有发现可分组的文件"));
        return;
      }
      setSuggestions(groups);
      setGroupOn(Object.fromEntries(groups.map((g) => [g.id, true])));
      setFilePick(Object.fromEntries(groups.map((g) => [g.id, new Set(g.paths)])));
    } catch (e) {
      setScanMsg(commandErrorMessage(e));
    } finally {
      setScanning(false);
    }
  };

  /** 应用勾选的建议：与旧「直接入列」同一 classify + 按 path 去重路径。 */
  const applySuggestions = async () => {
    if (!suggestions) return;
    setApplying(true);
    try {
      const picked = new Set<string>();
      for (const g of suggestions) {
        if (!groupOn[g.id]) continue;
        for (const p of filePick[g.id] ?? new Set(g.paths)) picked.add(p);
      }
      const current = loadCustomShortcuts(config);
      // P3-2：与画布拖入同款归一路径去重（大小写/斜杠变体不再重复入列）。
      const seen = new Set(current.map((x) => normShortcutPath(x.path)));
      const fresh = [...picked].filter((p) => !seen.has(normShortcutPath(p)));
      // P2-1：classify 限并发 4（磁盘 IO + COM 初始化，批量全发会打满 blocking 池）。
      const items = await mapLimit(fresh, 4, (p) => classify(p, tr("文件")));
      if (items.length > 0) {
        /* F7-01：上面两段（`current` / `seen`）取自 props 派生的闭包快照，而
           `classify` 是逐文件的异步 IPC 窗（几十个文件可达数百 ms）。期间桌面
           卡片侧完全可能并发入列（拖入 / 监视目录落地触发的
           auto-organize:add(-batch)），拿旧快照整表写回会把这些新增静默抹掉。
           与同文件 addFolder / addFile / addUrl / remove 统一口径：写前现读权威
           配置，按 normShortcutPath 去重后再合并（已在表内的路径不重复入列）。 */
        const latest = loadCustomShortcuts(loadSharedWidgetConfig(instanceId));
        const seenLatest = new Set(latest.map((x) => normShortcutPath(x.path)));
        const merged = [...latest, ...items.filter((it) => !seenLatest.has(normShortcutPath(it.path)))];
        update({ customShortcuts: merged });
      }
      /* P2-5：整句模板（拼接式 i18n 破坏英文语序）。 */
      setScanMsg(
        fresh.length > items.length
          ? tr("已整理 {n} 项（{m} 项已存在）", { n: items.length, m: fresh.length - items.length })
          : tr("已整理 {n} 项", { n: items.length })
      );
      setSuggestions(null);
    } finally {
      setApplying(false);
    }
  };

  const suggestionName = (g: SuggestedGroup): string => (g.source === "ext" ? tr(g.name) : g.name);

  const toggleExt = (ext: string) =>
    patch({
      extensions: cfg.extensions.includes(ext) ? cfg.extensions.filter((x) => x !== ext) : [...cfg.extensions, ext]
    });
  const addToken = () => {
    const t = tokenText.trim();
    if (!t || cfg.nameTokens.includes(t)) return;
    patch({ nameTokens: [...cfg.nameTokens, t] });
    setTokenText("");
  };

  return (
    <>
      <div className="tm-divider" />
      <SettingRow
        title={tr("自动整理")}
        desc={tr("监视目录里的新文件命中规则后自动收进本组件（只加引用，不移动文件）")}
      ></SettingRow>
      <SettingRow title={tr("监视目录")} desc={cfg.watchPath || tr("未设置（不监视）")}>
        <div className="tm-location-controls">
          <button className="tm-btn-secondary" onClick={() => void pickWatch()} data-interactive>
            {tr("选择目录")}
          </button>
          {cfg.watchPath && (
            <button className="tm-btn-secondary" onClick={() => patch({ watchPath: "" })} data-interactive>
              {tr("停止监视")}
            </button>
          )}
        </div>
      </SettingRow>
      <SettingRow
        stack
        title={tr("扩展名规则")}
        desc={tr("点击选用常见类型，命中任一即算匹配（与关键字同时启用时取两者同时满足）")}
      >
        <div className="tm-shortcut-builtin">
          {AUTO_ORGANIZE_EXT_PRESETS.map((ext) => {
            const on = cfg.extensions.includes(ext);
            return (
              <button
                key={ext}
                className={`tm-builtin-chip${on ? " on" : ""}`}
                onClick={() => toggleExt(ext)}
                data-interactive
              >
                {ext}
              </button>
            );
          })}
        </div>
      </SettingRow>
      <SettingToggleRow
        title="扩展名规则启用"
        desc="关闭后规则保留但不参与匹配"
        on={cfg.extEnabled}
        onChange={(v) => patch({ extEnabled: v })}
      />
      {/**/}
      <SettingToggleRow
        title="整理时通知"
        desc="命中规则的新文件入列时发系统通知"
        on={cfg.notify}
        onChange={(v) => patch({ notify: v })}
      />
      <SettingRow title={tr("文件名关键字")} desc={tr("文件名包含任一关键字即算匹配（不区分大小写）")}>
        <div className="tm-location-controls">
          <input
            className="tm-text-input"
            value={tokenText}
            placeholder={tr("输入关键字后添加")}
            aria-label={tr("添加关键字")}
            onChange={(e) => setTokenText(e.target.value)}
            onKeyDown={(e) => {
              /* IME 组合期回车是「选字」而非「提交关键字」。 */
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                addToken();
              }
            }}
            data-interactive
          />
          <button className="tm-btn-secondary" onClick={addToken} data-interactive>
            {tr("添加")}
          </button>
        </div>
      </SettingRow>
      {cfg.nameTokens.length > 0 && (
        <div className="tm-setting-row tm-setting-row-stack">
          <div className="tm-shortcut-builtin">
            {cfg.nameTokens.map((t) => (
              <button
                key={t}
                className="tm-builtin-chip on"
                onClick={() => patch({ nameTokens: cfg.nameTokens.filter((x) => x !== t) })}
                data-interactive
              >
                {t}
              </button>
            ))}
          </div>
        </div>
      )}
      <SettingToggleRow
        title="关键字规则启用"
        desc="关闭后规则保留但不参与匹配"
        on={cfg.nameEnabled}
        onChange={(v) => patch({ nameEnabled: v })}
      />
      {/**/}
      <SettingRow
        title={tr("文件年龄下限")}
        desc={tr("只整理指定天数前创建或修改的文件（0 = 不限），与上面的规则同时满足")}
      >
        <div className="tm-location-controls">
          <Segmented
            value={cfg.olderBy}
            options={[
              { id: "modified", label: tr("按修改时间") },
              { id: "created", label: tr("按创建时间") }
            ]}
            onChange={(v) => patch({ olderBy: v })}
          />
          <Stepper
            value={cfg.olderThanDays}
            min={0}
            max={3650}
            suffix={tr("天")}
            onChange={(v) => patch({ olderThanDays: Math.max(0, Math.min(3650, v)) })}
          />
        </div>
      </SettingRow>
      <SettingRow title={tr("最小体积")} desc={tr("只整理不小于该体积的文件（0 = 不限）")}>
        <div className="tm-location-controls">
          {/* F4：Stepper 的手输提交不经边界钳制（num() catch 会静默归 0），
              与其余调用点同口径补 Math.min/max。 */}
          <Stepper
            value={cfg.minSizeMb}
            min={0}
            max={16384}
            suffix="MB"
            onChange={(v) => patch({ minSizeMb: Math.max(0, Math.min(16384, v)) })}
          />
        </div>
      </SettingRow>
      <SettingRow title={tr("扫描存量文件")} desc={tr("按当前规则扫描监视目录，生成可勾选的分组建议，确认后才入列")}>
        <div className="tm-location-controls">
          <button
            className="tm-btn-secondary"
            onClick={() => void scan()}
            disabled={!cfg.watchPath || scanning}
            data-interactive
          >
            {scanning ? tr("扫描中…") : tr("立即扫描")}
          </button>
        </div>
      </SettingRow>
      {/**/}
      {suggestions && suggestions.length > 0 && (
        <SettingRow stack title={tr("分组建议")} desc={tr("勾选要整理的分组，点击文件名可逐个剔除；确认后才入列")}>
          {suggestions.map((g) => {
            const pick = filePick[g.id] ?? new Set(g.paths);
            return (
              <div key={g.id} className="ao-suggest-group">
                <label className="ao-suggest-head">
                  <input
                    type="checkbox"
                    checked={groupOn[g.id] !== false}
                    onChange={(e) => setGroupOn({ ...groupOn, [g.id]: e.target.checked })}
                    data-interactive
                  />
                  <span className="ao-suggest-name">
                    {suggestionName(g)} · {pick.size}/{g.paths.length}
                  </span>
                  <span className="ao-suggest-conf" title={tr("置信度")}>
                    {Math.round(g.confidence * 100)}%
                  </span>
                </label>
                <div className="tm-shortcut-builtin">
                  {g.paths.map((p) => {
                    const on = pick.has(p);
                    return (
                      <button
                        key={p}
                        className={`tm-builtin-chip${on ? " on" : ""}`}
                        title={p}
                        onClick={() => {
                          const next = new Set(pick);
                          if (next.has(p)) next.delete(p);
                          else next.add(p);
                          setFilePick({ ...filePick, [g.id]: next });
                        }}
                        data-interactive
                      >
                        {stemOf(p)}
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })}
          <div className="tm-location-controls">
            <button
              className="tm-btn-secondary"
              disabled={applying}
              onClick={() => void applySuggestions()}
              data-interactive
            >
              {applying ? tr("整理中…") : tr("整理所选")}
            </button>
            <button className="tm-btn-secondary" onClick={() => setSuggestions(null)} data-interactive>
              {tr("取消")}
            </button>
          </div>
        </SettingRow>
      )}
      {scanMsg && <span className="tm-setting-desc">{scanMsg}</span>}
    </>
  );
}

export function ShortcutsConfig({ config, update, instanceId }: WidgetConfigFieldProps<"shortcuts">) {
  const tr = useT();
  const [urlText, setUrlText] = useState("");
  const custom = loadCustomShortcuts(config);
  const builtin = (Array.isArray(config.builtinShortcuts) ? config.builtinShortcuts : []).filter((id) =>
    BUILTIN_LOCATIONS.some((b) => b.id === id)
  );

  /* .lnk/.url 经 classify_path 解析成目标路径（桌面删除快捷方式后仍可用），
     目标是文件夹时 kind 归位 folder；解析失败回退原路径。 */
  const classify = async (path: string, fallbackLabel: string): Promise<CustomShortcut> => {
    try {
      const r = await invoke<PathKind>("classify_path", { path });
      return {
        id: crypto.randomUUID(),
        label: r.label || fallbackLabel,
        path: r.path ?? path,
        kind: (["url", "folder", "file"].includes(r.kind) ? r.kind : "file") as CustomShortcut["kind"]
      };
    } catch {
      const name = path.split(/[\\/]/).pop() || fallbackLabel;
      return { id: crypto.randomUUID(), label: name, path, kind: "file" as const };
    }
  };

  /* 增删都写前现读权威配置：文件对话框是异步的，期间桌面卡片侧可能并发
     写入（拖入图标、watch 标缺失），渲染闭包里的 custom 已过期，拿它当
     基底会把并发改动覆盖丢失。 */
  const addFolder = async () => {
    if (!isTauri()) return;
    try {
      const path = await pickFolder();
      if (!path) return;
      const item = await classify(path, tr("文件夹"));
      update({ customShortcuts: [...loadCustomShortcuts(loadSharedWidgetConfig(instanceId)), item] });
    } catch {
      // ignore
    }
  };

  const addFile = async () => {
    if (!isTauri()) return;
    try {
      const path = await pickFilePath({ title: tr("选择文件") });
      if (!path) return;
      const item = await classify(path, tr("文件"));
      update({ customShortcuts: [...loadCustomShortcuts(loadSharedWidgetConfig(instanceId)), item] });
    } catch {
      // ignore
    }
  };

  const addUrl = () => {
    const text = urlText.trim();
    if (!text) return;
    const path = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`;
    const label = text.replace(/^https?:\/\//i, "").split(/[/?#]/)[0] || text;
    const item = { id: crypto.randomUUID(), label, path, kind: "url" as const };
    update({ customShortcuts: [...loadCustomShortcuts(loadSharedWidgetConfig(instanceId)), item] });
    setUrlText("");
  };

  const remove = (id: string) => {
    const cfg = loadSharedWidgetConfig(instanceId);
    const folders = loadShortcutFolders(cfg);
    const pruned = pruneFolderChildren(folders, new Set([id]));
    update({
      customShortcuts: loadCustomShortcuts(cfg).filter((s) => s.id !== id),
      // 悬挂引用一并清理：格位与文件夹 childIds 不在落盘数据里积累
      // （组件渲染期虽有过滤防御，清掉才不会依赖防御长期兜底）。
      positions: Object.fromEntries(Object.entries(loadShortcutPositions(cfg)).filter(([k]) => k !== id)),
      ...(pruned !== folders ? { shortcutFolders: pruned } : {})
    });
  };

  return (
    <>
      <SettingToggleRow
        title="显示名称标签"
        desc="每枚图标下方的名称；隐藏后仅显示图标，悬停仍可见全名"
        on={config.showLabels}
        onChange={(v) => update({ showLabels: v })}
      />
      {/* FSet-08：folderPreview 此前只在磁贴齿轮弹层（quick-config-fields）有
          入口——从「设置 → 快捷方式配置」进的用户关不掉它，只能回桌面卡片
          点齿轮。补齐设置页行与搜索词条。 */}
      <SettingToggleRow
        id="widget.config.shortcuts.folder-preview"
        title={ROW_FOLDER_PREVIEW}
        desc={tr("点击文件夹图标先在卡片内展开条目网格（再点同一条打开）；关闭后单击直接打开资源管理器")}
        on={config.folderPreview}
        onChange={(v) => update({ folderPreview: v })}
      />
      <SettingRow
        title={tr("文件夹打开方式")}
        desc={tr("文件夹磁贴展开条目网格的方式：单击、悬停（离开自动收回）或钉住")}
      >
        <Segmented
          value={
            config.sfolderOpenMode === "hover" || config.sfolderOpenMode === "pin"
              ? (config.sfolderOpenMode as string)
              : "click"
          }
          onChange={(v) => update({ sfolderOpenMode: v })}
          options={[
            { id: "click", label: tr("单击") },
            { id: "hover", label: tr("悬停") },
            { id: "pin", label: tr("钉住") }
          ]}
        />
      </SettingRow>
      <SettingRow title={tr("列数")} desc={tr("快捷方式图标的网格列数上限（窄卡自动少排）")}>
        <Stepper
          value={config.columns}
          suffix="列"
          onChange={(v) => update({ columns: Math.max(1, Math.min(6, v)) })}
        />
      </SettingRow>

      {/* 内置位置可选：勾选要显示的系统位置。整行流式布局（8 个位置
        挤在行右侧会溢出），chips 随主题主色染色的选中态见 settings.css。 */}
      <div className="tm-setting-row tm-setting-row-stack">
        <div className="tm-setting-text">
          <span className="tm-setting-title">{tr("内置位置")}</span>
          <span className="tm-setting-desc">{tr("默认不带；按需勾选系统位置，回收站带真实角标")}</span>
        </div>
        <div className="tm-shortcut-builtin">
          {BUILTIN_LOCATIONS.map((b) => {
            const on = builtin.includes(b.id);
            return (
              <button
                key={b.id}
                className={`tm-builtin-chip${on ? " on" : ""}`}
                onClick={() =>
                  update({
                    builtinShortcuts: on ? builtin.filter((x) => x !== b.id) : [...builtin, b.id]
                  })
                }
                data-interactive
              >
                {tr(b.label)}
              </button>
            );
          })}
        </div>
      </div>

      <div className="tm-divider" />

      <SettingRow
        title={tr("自定义快捷方式")}
        desc={tr("从桌面把文件或 .lnk 拖进卡片即可添加；此处也可手动添加文件、文件夹或链接")}
      ></SettingRow>
      <div className="tm-shortcut-actions">
        <button className="tm-btn-secondary" onClick={() => void addFolder()} data-interactive>
          {tr("添加文件夹")}
        </button>
        <button className="tm-btn-secondary" onClick={() => void addFile()} data-interactive>
          {tr("添加文件")}
        </button>
      </div>
      <div className="tm-link-add">
        <input
          className="tm-text-input"
          value={urlText}
          onChange={(e) => setUrlText(e.target.value)}
          onKeyDown={(e) => {
            /* IME 组合期回车是「选字」而非「提交链接」。 */
            if (e.key === "Enter" && !e.nativeEvent.isComposing) addUrl();
          }}
          placeholder={tr("粘贴链接，如 example.com")}
          aria-label={tr("添加链接")}
        />
        <button className="tm-btn-secondary" onClick={addUrl} data-interactive>
          {tr("添加链接")}
        </button>
      </div>

      {custom.length > 0 && (
        <div className="tm-shortcut-list">
          {custom.map((s) => (
            <div className="tm-shortcut-item" key={s.id}>
              <span className={`tm-shortcut-kind ${s.kind}`}>
                {s.kind === "url" ? tr("链接") : s.kind === "folder" ? tr("文件夹") : tr("文件")}
              </span>
              <span className="tm-shortcut-path" title={s.path}>
                {s.label}
              </span>
              <button
                className="tm-shortcut-del"
                onClick={() => remove(s.id)}
                aria-label={tr("删除快捷方式")}
                data-interactive
              >
                <Trash2 size={14} />
              </button>
            </div>
          ))}
        </div>
      )}

      {/**/}
      <AutoOrganizeEditor config={config} update={update} classify={classify} instanceId={instanceId} />
    </>
  );
}
