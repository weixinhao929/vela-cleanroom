/**
 * 媒体/展示类小组件的设置页配置表单（音乐、正在播放、频谱、硬件监控等）：
 * 展示密度、可见指标、音频源与播放行为选项。
 */
import { useEffect, useState } from "react";
import { Trash2 } from "lucide-react";
import { deleteGalleryFile, importGalleryFile } from "../../../lib/gallery-api";
import { isTauri } from "../../../lib/tauri";
import { pickAndImportGalleryFile } from "../../../lib/shared/gallery-import";
import { pickFilePath } from "../../../lib/file-dialog";
import { useT } from "../../../i18n-lite";
import { confirmDialog } from "../../../components/PromptDialog";
import { showToast } from "../../../components/ToastHost";
import { useSettingsStore, type MediaBehaviorSettings } from "../../../store/settings-store";
import { useMediaSessions } from "../../../lib/media-sessions";
import { SYNC_EVENTS } from "../../../lib/sync/events";
import { useSliderDraft } from "../../../lib/use-slider-draft";
import { useTauriEvent } from "../../../lib/use-tauri-event";
import type { WidgetConfigFieldProps } from "../widget-configs";
import { SKETCH_BRUSH_MAX, SKETCH_BRUSH_MIN } from "../../../widget/config-schemas";
import { SettingRow } from "../../../components/ui/settings-row";
import {
  evictGalleryFiles,
  loadGallery,
  persistGallery,
  trimGallery,
  type GalleryPhoto
} from "../../../widget/gallery-photos";
import { Stepper, Segmented, SettingToggleRow } from "../shared";
import { M3Slider as Slider } from "../../../components/ui/M3Slider";

export function MusicConfig({
  config,
  update,
  showLayout = true
}: WidgetConfigFieldProps<"music"> & { showLayout?: boolean }) {
  const tr = useT();
  /* P1-1：频谱四滑杆（高度/频带/灵敏度/平滑）拖动期只进草稿、松手
     （onCommitEnd）一次 update()——此前逐 input 事件全量走配置写回链。 */
  const visualHeight = useSliderDraft((v) => update({ visualHeight: v }));
  const bandCount = useSliderDraft((v) => update({ bandCount: v }));
  const gain = useSliderDraft((v) => update({ gain: v }));
  const smoothing = useSliderDraft((v) => update({ smoothing: v }));
  /* F7-02：music 类型的 layout 切到「正在播放 / 两者」后，MusicWidget 渲染的
     NowPlayingCard 无条件读这四个卡面开关（MusicWidget.tsx cardOptions），但
     设置页与就地弹层（quick 表 music 段）此前都没有入口——只有 nowplaying
     独立类型才有。这里按 layout 条件补上：纯频谱布局下这些行是死控件，不渲染。 */
  const layout = config.layout;
  const showCardOptions = layout === "nowplaying" || layout === "both";
  return (
    <>
      {/* nowplaying 类型布局被组件锁定为「正在播放」卡片，展示该选项只会误导。 */}
      {showLayout && (
        <SettingRow title={tr("布局方式")} desc={tr("频谱、正在播放卡片或两者")}>
          <Segmented
            value={config.layout}
            onChange={(v) => update({ layout: v })}
            options={[
              { id: "spectrum", label: "频谱" },
              { id: "nowplaying", label: "正在播放" },
              { id: "both", label: "两者" }
            ]}
          />
        </SettingRow>
      )}
      {showCardOptions && (
        <>
          <SettingToggleRow
            title={tr("标题与歌手居中")}
            desc={tr("关闭时标题与歌手左对齐")}
            on={config.centerTitle}
            onChange={(v) => update({ centerTitle: v })}
          />
          <SettingToggleRow
            title={tr("显示进度条")}
            desc={tr("隐藏后播放控制仍在，仅收起可点/可拖的进度行")}
            on={config.showSeekbar}
            onChange={(v) => update({ showSeekbar: v })}
          />
          <SettingToggleRow
            title={tr("显示随机/循环按钮")}
            desc={tr("播放器上报对应能力时出现在卡片上，与音乐沉浸页同款")}
            on={config.showModeButtons}
            onChange={(v) => update({ showModeButtons: v })}
          />
          <SettingToggleRow
            title={tr("滚轮调节应用音量")}
            desc={tr("在卡片上滚动滚轮步进当前播放源的应用音量")}
            on={config.wheelVolume}
            onChange={(v) => update({ wheelVolume: v })}
          />
        </>
      )}
      <SettingRow title={tr("检测源")} desc={tr("采集播放音频、麦克风或两者（麦克风需系统授权并可正常采集）")}>
        <Segmented
          value={config.mode}
          onChange={(v) => update({ mode: v })}
          options={[
            { id: "playback", label: "播放音频" },
            { id: "microphone", label: "麦克风" },
            { id: "both", label: "两者" }
          ]}
        />
      </SettingRow>
      <SettingRow title={tr("可视化样式")} desc={tr("频谱动画的呈现形式")}>
        <Segmented
          value={config.visualStyle}
          onChange={(v) => update({ visualStyle: v })}
          options={[
            { id: "bars", label: "频谱条" },
            { id: "wave", label: "波形" },
            { id: "mirror", label: "镜像" },
            { id: "minimal", label: "极简" },
            { id: "radial", label: "环形" },
            { id: "butterfly", label: "蝴蝶" }
          ]}
        />
      </SettingRow>
      <SettingRow title={tr("配色模式")} desc={tr("跟随主题 / 单色 / 彩虹渐变")}>
        <Segmented
          value={config.colorMode}
          onChange={(v) => update({ colorMode: v })}
          options={[
            { id: "theme", label: "主题色" },
            { id: "mono", label: "单色" },
            { id: "rainbow", label: "彩虹" }
          ]}
        />
      </SettingRow>
      <SettingRow title={tr("可视化高度")} desc={tr("频谱占卡片内容区高度的比例，放大卡片时频谱跟着变大")}>
        <Slider
          label="可视化高度"
          value={visualHeight.draft ?? config.visualHeight}
          min={10}
          max={100}
          step={5}
          suffix="%"
          onChange={visualHeight.slide}
          onCommitEnd={visualHeight.commitEnd}
        />
      </SettingRow>
      <SettingRow title={tr("频带数")} desc={tr("窄卡片用少、宽卡片用多")}>
        <Slider
          label="频带数"
          value={bandCount.draft ?? config.bandCount}
          min={16}
          max={96}
          step={8}
          suffix={tr("根")}
          onChange={bandCount.slide}
          onCommitEnd={bandCount.commitEnd}
        />
      </SettingRow>
      <SettingRow title={tr("灵敏度")} desc={tr("小音量场景把频谱抬起来")}>
        <Slider
          label="灵敏度"
          value={gain.draft ?? config.gain}
          min={0.5}
          max={3}
          step={0.1}
          suffix="×"
          onChange={gain.slide}
          onCommitEnd={gain.commitEnd}
        />
      </SettingRow>
      <SettingRow title={tr("平滑度")} desc={tr("越高动画越柔和但响应越慢")}>
        <Slider
          label="平滑度"
          value={smoothing.draft ?? config.smoothing}
          min={0}
          max={1}
          step={0.05}
          onChange={smoothing.slide}
          onCommitEnd={smoothing.commitEnd}
        />
      </SettingRow>
      <SettingRow title={tr("频带分布")} desc={tr("log 音乐低频细分 / linear 语音均匀")}>
        <Segmented
          value={config.dist}
          onChange={(v) => update({ dist: v })}
          options={[
            { id: "log", label: "对数" },
            { id: "linear", label: "线性" }
          ]}
        />
      </SettingRow>
      <SettingToggleRow
        title={tr("显示状态文字")}
        desc={tr("频谱下方的监听状态与来源提示行，隐藏后仅保留频谱")}
        on={config.showStatusText}
        onChange={(v) => update({ showStatusText: v })}
      />
      <SettingToggleRow
        title={tr("透明（无底板）")}
        desc={tr("去掉小组件底板，只显示频谱与播放内容（对齐时钟透明模式）")}
        on={config.transparent}
        onChange={(v) => update({ transparent: v })}
      />
      <SettingToggleRow
        title="峰值保持"
        desc="每根条上方显示缓慢下落的峰值帽线"
        on={config.peakHold}
        onChange={(v) => update({ peakHold: v })}
      />
      <p className="tm-note">{tr("提示：点击频谱区域可快速切换系统静音；「正在播放」卡片右键可选择播放源。")}</p>
    </>
  );
}

/**/
export function NowPlayingConfig({ config, update }: WidgetConfigFieldProps<"nowplaying">) {
  const tr = useT();
  const media = useSettingsStore((s) => s.general.media);
  const pauseOthers = media?.pauseOthers ?? false;
  const focusPause = media?.focusPause === true;
  return (
    <>
      <SettingToggleRow
        title={tr("独占播放")}
        desc={tr("某播放源开播时自动暂停其余在播播放源")}
        on={pauseOthers}
        onChange={(v) => patchMediaBehavior({ pauseOthers: v })}
      />
      <SettingToggleRow
        title={tr("专注时暂停音乐")}
        desc={tr("专注开始自动暂停在播媒体，结束或休息时智能恢复（别的播放器在播则不顶掉）")}
        on={focusPause}
        onChange={(v) => patchMediaBehavior({ focusPause: v })}
      />
      <SettingToggleRow
        title={tr("标题与歌手居中")}
        desc={tr("关闭时标题与歌手左对齐")}
        on={config.centerTitle === true}
        onChange={(v) => update({ centerTitle: v })}
      />
      <SettingToggleRow
        title={tr("显示进度条")}
        desc={tr("隐藏后播放控制仍在，仅收起可点/可拖的进度行")}
        on={config.showSeekbar !== false}
        onChange={(v) => update({ showSeekbar: v })}
      />
      <SettingToggleRow
        title={tr("显示随机/循环按钮")}
        desc={tr("播放器上报对应能力时出现在卡片上，与音乐沉浸页同款")}
        on={config.showModeButtons !== false}
        onChange={(v) => update({ showModeButtons: v })}
      />
      <SettingToggleRow
        title={tr("滚轮调节应用音量")}
        desc={tr("在卡片上滚动滚轮步进当前播放源的应用音量")}
        on={config.wheelVolume !== false}
        onChange={(v) => update({ wheelVolume: v })}
      />
      <SettingToggleRow
        title={tr("透明（无底板）")}
        desc={tr("去掉小组件底板，只显示封面、文字与控制键（对齐时钟透明模式）")}
        on={config.transparent === true}
        onChange={(v) => update({ transparent: v })}
      />
      <p className="tm-note">
        {tr("提示：右键卡片或点卡片上的齿轮可锁定播放源、维护已隐藏播放源；不支持的控件会按播放器上报的能力自动置灰。")}
      </p>
    </>
  );
}

/**
 * MF-1（F4 同型）：general.media 是整节替换切片（setGeneral → prefs_apply
 * 广播 → 各窗 applySettings 整对象覆盖）。写前必须现取最新基底再合并本次
 * 变更——渲染闭包快照会把在途的跨窗写入（如桌面层右键「隐藏播放源」的
 * blockedSessions）整节回退。设置页两个分区与卡片右键菜单（MusicWidget
 * 内联同款）三入口统一口径。
 */
function patchMediaBehavior(patch: Partial<MediaBehaviorSettings>): void {
  const { setGeneral, general } = useSettingsStore.getState();
  setGeneral({ media: { ...general.media, ...patch } });
}

/**
 * R4-10：全局媒体行为（general.media）的常规页常驻分区。此前唯一表单入口
 * 挂在「正在播放」实例配置页——删光音频监控/正在播放小组件后，「独占播放」
 * 等全局行为仍在 Rust watcher 里持续生效，却没有任何 UI 能关掉（设置搜索
 * 也搜不到）。与实例配置页、卡片右键菜单读写同一份 store（三入口同源）。
 * 黑名单复用共享会话订阅（Rust 的 media:sessions 已扩投到设置窗）。
 */
export function MediaBehaviorConfig() {
  const tr = useT();
  const media = useSettingsStore((s) => s.general.media);
  const pauseOthers = media?.pauseOthers ?? false;
  const focusPause = media?.focusPause === true;
  const blockedIds = media?.blockedSessions ?? [];
  const { sessions } = useMediaSessions(true);
  const setBlocked = (list: string[]) => patchMediaBehavior({ blockedSessions: list });
  /* 播放源按「可见 → 已隐藏」排序：隐藏入口常用在前，已隐藏项沉底便于恢复。 */
  const ordered = [...sessions].sort((a, b) => Number(!!a.blocked) - Number(!!b.blocked));
  return (
    <>
      <SettingToggleRow
        id="general.media-exclusive"
        title={tr("独占播放")}
        desc={tr("某播放源开播时自动暂停其余在播播放源")}
        on={pauseOthers}
        onChange={(v) => patchMediaBehavior({ pauseOthers: v })}
      />
      <SettingToggleRow
        id="general.media-focus-pause"
        title={tr("专注时暂停音乐")}
        desc={tr("专注开始自动暂停在播媒体，结束或休息时智能恢复（别的播放器在播则不顶掉）")}
        on={focusPause}
        onChange={(v) => patchMediaBehavior({ focusPause: v })}
      />
      {ordered.length > 0 && (
        <>
          <SettingRow
            id="general.media-hidden-sources"
            title={tr("隐藏播放源")}
            desc={tr("被隐藏的应用不参与会话选择，也不被媒体功能打扰")}
          ></SettingRow>
          {ordered.map((s) => (
            <SettingRow
              title={`${s.name}${s.blocked ? ` · ${tr("已隐藏")}` : ""}`}
              desc={s.playing ? tr("正在播放") : s.id}
            >
              <button
                className="tm-btn-secondary"
                onClick={() =>
                  s.blocked ? setBlocked(blockedIds.filter((b) => b !== s.id)) : setBlocked([...blockedIds, s.id])
                }
              >
                {s.blocked ? tr("恢复") : tr("隐藏")}
              </button>
            </SettingRow>
          ))}
        </>
      )}
      <p className="tm-note">{tr("这些是全局媒体行为，对所有正在播放/音频监控小组件生效。")}</p>
    </>
  );
}

/** 贴图（钉图）配置（F7-08）：`pin` 的 `src` 由截图套件 `snip:pin` 事件写入，
 *  但此前既没有 schema 也没有 CONFIG_FIELDS 行——图片被移动 / 磁盘清理后卡片
 *  只剩「图片已不存在」，用户只能删卡重钉。这里补「重新选择图片」入口：选中的
 *  图片经 gallery_import_file 复制进 asset 可读目录（与图库导入同一通道，
 *  权限档与体积/格式校验同源），再写回 src。 */
export function PinConfig({ config, update }: WidgetConfigFieldProps<"pin">) {
  const tr = useT();
  const [busy, setBusy] = useState(false);
  const src = config.src;
  const repick = async () => {
    if (!isTauri() || busy) return;
    setBusy(true);
    try {
      const picked = await pickFilePath({
        title: tr("选择图片"),
        filters: [{ name: tr("图片"), extensions: ["png", "jpg", "jpeg", "webp", "gif", "bmp", "avif"] }]
      });
      if (!picked) return;
      const res = await importGalleryFile(picked);
      update({ src: res.path });
    } catch (e) {
      console.error("[pin] 重新指定贴图失败", e);
      showToast(tr("重新指定贴图失败"), "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="tm-setting-row">
      <div className="tm-setting-text">
        <span className="tm-setting-title">{tr("贴图")}</span>
        <span className="tm-setting-desc" title={src}>
          {src || tr("未设置图片：截图钉到桌面时会自动填入")}
        </span>
      </div>
      <button className="tm-btn-secondary" onClick={() => void repick()} disabled={busy} data-interactive>
        {tr("重新选择图片")}
      </button>
    </div>
  );
}

export function GalleryConfig({ config, update, instanceId }: WidgetConfigFieldProps<"gallery">) {
  const tr = useT();
  const [photos, setPhotos] = useState<GalleryPhoto[]>(() => loadGallery(instanceId)?.photos ?? []);
  const [urlText, setUrlText] = useState("");
  /* P2-4：链接输入的行内错误提示（非法 URL / 重复添加），输入即清除。 */
  const [urlError, setUrlError] = useState<string | null>(null);
  /* P1-1：间距滑杆走草稿、松手一次 update()。 */
  const gap = useSliderDraft((v) => update({ gap: v }));

  /** 写回 localStorage 并广播：本窗口走 CustomEvent，设置窗 ↔ 桌面层跨窗
      口走 Tauri 事件（`sync:gallery` 轻量重读）。
      G12：写入统一经 trimGallery 截断（与桌面组件同上限），被挤出的本地
      导入图连带清理磁盘副本。
      P1-2(a)：写前现读权威 loadGallery 为基底再应用本次变更（对齐
      ShortcutsConfig「写前现读」口径）——渲染闭包里的 photos 在确认
      对话框 / 文件选择等异步间隙可能已被桌面侧删除更新，拿它当基底整表
      写回会把已删图片复活。 */
  const commit = (apply: (base: GalleryPhoto[]) => GalleryPhoto[]) => {
    const base = loadGallery(instanceId)?.photos ?? [];
    const { kept, evicted } = trimGallery(apply(base));
    evictGalleryFiles(evicted);
    setPhotos(kept);
    persistGallery(instanceId, kept);
    window.dispatchEvent(new CustomEvent("focus-desk:gallery-changed", { detail: instanceId }));
    if (isTauri()) {
      void import("@tauri-apps/api/event")
        .then(({ emit }) => emit(SYNC_EVENTS.gallery, { instanceId }))
        .catch((err: unknown) => {
          console.warn("[gallery] sync 广播失败", err);
        });
    }
  };

  /* P1-2(b)：监听外部变更（桌面图库组件删除图片后 GalleryWidget 广播同款
      CustomEvent + sync:gallery）重读列表，保持本地面与权威存储一致。 */
  useEffect(() => {
    const onExternal = (e: Event) => {
      if ((e as CustomEvent).detail === instanceId) setPhotos(loadGallery(instanceId)?.photos ?? []);
    };
    window.addEventListener("focus-desk:gallery-changed", onExternal);
    return () => window.removeEventListener("focus-desk:gallery-changed", onExternal);
  }, [instanceId]);
  useTauriEvent<{ instanceId: string }>(SYNC_EVENTS.gallery, (payload) => {
    if (payload?.instanceId === instanceId) setPhotos(loadGallery(instanceId)?.photos ?? []);
  });

  // G12：装载时收敛导入/备份恢复带入的超量列表。commit 稳定性无意义
  // （组件无其它提交源），只随 instanceId 跑一次。
  useEffect(() => {
    const res = loadGallery(instanceId);
    if (!res || res.evicted.length === 0) return;
    evictGalleryFiles(res.evicted);
    commit(() => res.photos);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- commit 为本地函数且组件无其它提交源，收敛只随 instanceId 跑一次
  }, [instanceId]);

  const addUrl = () => {
    const text = urlText.trim();
    if (!text) return;
    /* P2-4：ShortcutsConfig 同款归一化——无 scheme 的裸域名补 https://，
       归一化后仍解析失败 / 与现有图片按 url 去重时行内提示，不入库。 */
    const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`;
    try {
      new URL(url);
    } catch {
      setUrlError(tr("请输入有效的图片链接"));
      return;
    }
    const base = loadGallery(instanceId)?.photos ?? [];
    if (base.some((p) => p.url === url)) {
      setUrlError(tr("该图片链接已存在，请勿重复添加"));
      return;
    }
    commit((list) => [...list, { id: crypto.randomUUID(), url, label: tr("图片") }]);
    setUrlText("");
  };

  const addLocal = async () => {
    if (!isTauri()) return;
    try {
      const imported = await pickAndImportGalleryFile(tr);
      if (!imported) return;
      commit((list) => [
        ...list,
        {
          id: crypto.randomUUID(),
          url: imported.url,
          storedPath: imported.path,
          thumbUrl: imported.thumbUrl,
          label: imported.pickedPath.split(/[\\/]/).pop() || tr("图片")
        }
      ]);
    } catch {
      // 取消或导入失败：保持现状
    }
  };

  const removePhoto = async (id: string) => {
    const victim = photos.find((p) => p.id === id);
    /* B1：本地导入的图片会连同磁盘文件一起物理删除（不可恢复），必须确认。 */
    if (victim?.storedPath) {
      const ok = await confirmDialog({
        title: tr("删除图片"),
        message: tr("本地图片文件将被一并从磁盘删除，无法恢复。"),
        confirmLabel: tr("删除"),
        danger: true
      });
      if (!ok) return;
    }
    /* F7-09：先删磁盘、成功后再改列表。此前先 commit（写 localStorage + 广播，
       桌面图库立即同步成「已删」）再 fire-and-forget 删文件，磁盘删除失败
       （文件被占用 / 路径已失效）时列表已无该条，留下孤儿文件且用户再也看不到、
       清理不掉。失败则整条撤销意图：列表不动 + 明确提示。 */
    if (victim?.storedPath && isTauri()) {
      try {
        await deleteGalleryFile(victim.storedPath);
      } catch (e) {
        console.error("[gallery] 删除本地图片失败", e);
        showToast(tr("删除本地图片文件失败，图片未从列表移除"), "error");
        return;
      }
    }
    commit((list) => list.filter((p) => p.id !== id));
  };

  return (
    <>
      <SettingToggleRow
        title="漂移墙"
        desc="Drift Wall：图片以多列错速漂移的 3D 墙呈现（悬停暂停，点击查看大图）"
        on={config.driftWall}
        onChange={(v) => update({ driftWall: v })}
      />
      <SettingRow title={tr("每行列数")} desc={tr("图库网格的列数（漂移墙模式下固定三列）")}>
        <Stepper
          value={config.columns}
          suffix="列"
          onChange={(v) => update({ columns: Math.max(2, Math.min(6, v)) })}
        />
      </SettingRow>
      <SettingRow title={tr("间距")} desc={tr("缩略图之间的空隙")}>
        <Slider
          label="间距"
          value={gap.draft ?? config.gap}
          min={2}
          max={24}
          step={2}
          suffix="px"
          onChange={gap.slide}
          onCommitEnd={gap.commitEnd}
        />
      </SettingRow>
      <SettingRow title={tr("缩略图形状")} desc={tr("缩略图四角的圆润程度")}>
        <Segmented
          value={config.thumbShape}
          onChange={(v) => update({ thumbShape: v })}
          options={[
            { id: "square", label: "直角" },
            { id: "rounded", label: "圆角" },
            { id: "circle", label: "圆形" }
          ]}
        />
      </SettingRow>
      <SettingToggleRow
        title="显示标签"
        desc="在图片上显示标签"
        on={config.showTags}
        onChange={(v) => update({ showTags: v })}
      />

      <div className="tm-divider" />

      <SettingRow title={tr("图片管理")} desc={tr("在这里添加的图片会同步到图库小组件")}></SettingRow>
      <div className="tm-shortcut-actions">
        {isTauri() && (
          <button className="tm-btn-secondary" onClick={() => void addLocal()} data-interactive>
            {tr("添加本地图片")}
          </button>
        )}
      </div>
      <div className="tm-link-add">
        <input
          className="tm-text-input"
          value={urlText}
          onChange={(e) => {
            setUrlText(e.target.value);
            setUrlError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") addUrl();
          }}
          placeholder={tr("粘贴图片 URL…")}
          aria-label={tr("添加图片链接")}
          aria-invalid={urlError ? true : undefined}
          data-interactive
        />
        <button className="tm-btn-secondary" onClick={addUrl} data-interactive>
          {tr("添加链接")}
        </button>
      </div>
      {/* P2-4：非法 / 重复链接的行内提示（复用条件输入的错误文案样式）。 */}
      {urlError && <span className="auto-cond-error">{urlError}</span>}
      {photos.length > 0 && (
        <div className="tm-shortcut-list">
          {photos.map((p) => (
            <div className="tm-shortcut-item" key={p.id}>
              <span className="tm-shortcut-kind folder">{tr("图片")}</span>
              <span className="tm-shortcut-path" title={p.label}>
                {p.label}
              </span>
              <button
                className="tm-shortcut-del"
                onClick={() => void removePhoto(p.id)}
                aria-label={tr("删除图片")}
                data-interactive
              >
                <Trash2 size={14} />
              </button>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

/** 速写小组件配置：默认画笔大小与导出质量（JPEG 质量百分比）。 */
export function SketchConfig({ config, update }: WidgetConfigFieldProps<"sketch">) {
  const tr = useT();
  /* P1-1：画笔大小 / 导出质量两滑杆走草稿、松手一次 update()。 */
  const defaultBrushSize = useSliderDraft((v) => update({ defaultBrushSize: v }));
  const exportQuality = useSliderDraft((v) => update({ exportQuality: Math.round(v * 100) / 100 }));
  return (
    <>
      <SettingRow title={tr("默认画笔大小")} desc={tr("新建涂鸦时的默认画笔粗细")}>
        <Slider
          label="默认画笔大小"
          value={defaultBrushSize.draft ?? config.defaultBrushSize}
          /* F7-04：范围取 schema 导出的单一来源常量（此前这里写死 1–20，是第
             四处事实源；schema / 快捷字段 / 画布内滑条任一收窄都会让本页漂移）。 */
          min={SKETCH_BRUSH_MIN}
          max={SKETCH_BRUSH_MAX}
          step={1}
          suffix="px"
          onChange={defaultBrushSize.slide}
          onCommitEnd={defaultBrushSize.commitEnd}
        />
      </SettingRow>
      <SettingRow title={tr("默认颜色")} desc={tr("新建涂鸦时的默认画笔颜色")}>
        <Segmented
          value={config.defaultColor}
          onChange={(v) => update({ defaultColor: v })}
          options={[
            { id: "white", label: "白色" },
            { id: "gray", label: "灰色" },
            { id: "blue", label: "蓝色" },
            { id: "green", label: "绿色" }
          ]}
        />
      </SettingRow>
      <SettingRow title={tr("画布背景")} desc={tr("透明画布导出 PNG 时保留透明度")}>
        <Segmented
          value={config.bgMode}
          onChange={(v) => update({ bgMode: v })}
          options={[
            { id: "transparent", label: "透明" },
            { id: "grid", label: "网格" },
            { id: "white", label: "白底" },
            { id: "dark", label: "深色" }
          ]}
        />
      </SettingRow>
      <SettingRow title={tr("JPEG 导出质量")} desc={tr("导出 JPEG 时的压缩质量")}>
        <Slider
          label="JPEG 导出质量"
          value={exportQuality.draft ?? config.exportQuality}
          min={0.5}
          max={1}
          step={0.02}
          suffix=""
          onChange={exportQuality.slide}
          onCommitEnd={exportQuality.commitEnd}
        />
      </SettingRow>
    </>
  );
}

export function ColorPickerConfig({ config, update }: WidgetConfigFieldProps<"colorpicker">) {
  const tr = useT();
  return (
    <>
      <SettingToggleRow
        title="自动复制"
        desc="选色时自动把 HEX 复制到剪贴板"
        on={config.autoCopy}
        onChange={(v) => update({ autoCopy: v })}
      />
      <SettingToggleRow
        title="显示 HEX"
        desc="显示并支持复制 HEX 值"
        on={config.showHex}
        onChange={(v) => update({ showHex: v })}
      />
      <SettingToggleRow
        title="显示 RGB"
        desc="显示并支持复制 RGB 值"
        on={config.showRgb}
        onChange={(v) => update({ showRgb: v })}
      />
      <SettingToggleRow
        title="显示 HSL"
        desc="显示并支持复制 HSL 值"
        on={config.showHsl}
        onChange={(v) => update({ showHsl: v })}
      />
      <SettingToggleRow
        title="显示 HSV"
        desc="设计师常用的 HSB 色值"
        on={config.showHsv}
        onChange={(v) => update({ showHsv: v })}
      />
      <SettingToggleRow
        title="显示 CMYK"
        desc="印刷用四色分量的近似换算"
        on={config.showCmyk}
        onChange={(v) => update({ showCmyk: v })}
      />
      <SettingToggleRow
        title="显示 RGBA"
        desc="带透明度滑杆的 RGBA 值"
        on={config.showRgba}
        onChange={(v) => update({ showRgba: v })}
      />
      <SettingToggleRow
        title="显示 CSS 变量"
        desc="复制即用的 CSS 自定义属性写法"
        on={config.showCssVar}
        onChange={(v) => update({ showCssVar: v })}
      />
      <SettingToggleRow
        title="显示历史颜色"
        desc="在下方显示最近选过的颜色，可固定/删除"
        on={config.showHistory}
        onChange={(v) => update({ showHistory: v })}
      />
      <SettingRow title={tr("历史容量")} desc={tr("固定到历史中的颜色不会被自动淘汰")}>
        <Stepper
          value={config.historyCap}
          suffix=" 色"
          onChange={(v) => update({ historyCap: Math.min(24, Math.max(4, Math.round(v))) })}
        />
      </SettingRow>
    </>
  );
}
