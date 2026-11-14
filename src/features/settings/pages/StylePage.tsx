/**
 * 设置页 · 样式页：2 主题预设（每个自带深 / 浅两套，由「主题模式」选档）、
 * 明暗模式、主色、圆角、模糊与背景玻璃色等外观参数；另设「壁纸」区——
 * 选择壁纸文件夹后可从中一键更换桌面壁纸（Rust SPI_SETDESKWALLPAPER，
 * 真实生效），并按 Windows 个性化背景的方式缓存最近用过的 5 张。
 */
import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  AppWindow,
  Check,
  Droplets,
  FolderOpen,
  History,
  Image as ImageIcon,
  Layers,
  Monitor,
  Moon,
  Pipette,
  RotateCw,
  Square,
  StretchHorizontal,
  Sun,
  SunMoon,
  Type,
  Wind,
  ZoomIn
} from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { commandErrorMessage } from "../../../lib/command-error";
import {
  PRESETS,
  RECENT_WALLPAPERS_MAX,
  useSettingsStore,
  DEFAULT_CUSTOM_COLORS,
  type ThemeMode,
  type ThemePreset
} from "../../../store/settings-store";
import { PRESET_DEFAULT_OPACITY, UI_FONT_STACKS } from "../../../lib/theme-engine";
import { applyAppearance, previewAppearance } from "../../../lib/appearance";
import { armThemeInk } from "../../../lib/theme-ink";
import { ColorRow, DraftSlider, Dropdown, PresetCard, Segmented, SettingRow, SectionTitle } from "../shared";
import { EmptyState } from "../../../components/ui/EmptyState";
import { ROW_THEME_INK } from "../settings-rows";
import { useT } from "../../../i18n-lite";
import { pushAppToast } from "../../../components/ToastHost";
import { pickFolder } from "../../../lib/shell";
import { isTauri } from "../../../lib/tauri";
import { listDirectory, readImageThumbnails } from "../../../lib/file-api";
import { setDesktopWallpaper } from "../../../lib/wallpaper-api";
import { pickFilePath } from "../../../lib/file-dialog";
import { useWallpaperStore } from "../../../lib/use-wallpaper-theme";
import {
  fetchGalleryManifest,
  installGalleryPreset,
  resolveGalleryManifestUrl,
  type GalleryPreset
} from "../../../lib/preset-gallery";
import { extractPalette, paletteToCustomColors, type ExtractedPalette } from "../../../domain/palette-extract";
import { copyText } from "../../../lib/clipboard";
import { listStylePresets } from "../../../lib/style-presets";
import { isFontAvailable } from "../../../lib/font-availability";

/**
 * 字体下拉选项（2026-10-19）：跨平台字体栈里「苹方 / 思源黑体 / Outfit /
 * JetBrains Mono」在 Windows 上多数未安装，选中后静默回落系统字体——看起来
 * 就是「字体改了没反应」。
 *
 * P1-8：**只留数据，标签在渲染期生成**。此前这里在模块加载时就拼好
 * `${label}（未安装）`，三个问题：
 *  1. 整串命中不了词典（词典按单个字体名建键），英文界面永远显示中文；
 *  2. 运行中切换语言不会重新生成（模块级常量）；
 *  3. `isFontAvailable` 在导入期就访问 canvas，测试/SSR 环境刷
 *     `HTMLCanvasElement.getContext not implemented`。
 */
const FONT_OPTIONS: { id: string; label: string; fontFamily: string }[] = (
  [
    ["系统", "系统默认"],
    ["Segoe UI", "Segoe UI"],
    ["Microsoft YaHei", "微软雅黑"],
    ["PingFang SC", "苹方"],
    ["Noto Sans SC", "思源黑体"],
    ["Outfit", "Outfit"],
    ["JetBrains Mono", "JetBrains Mono"]
  ] as const
).map(([id, label]) => ({ id, label, fontFamily: UI_FONT_STACKS[id] }));

/**
 * 字体下拉的显示标签（渲染期计算）：字体名走词典，未安装后缀用模板键拼，
 * 英文语序与语言切换都能正确反映。`tr` 变化时调用方用 useMemo 重算。
 */
function fontOptionLabel(
  opt: { id: string; label: string },
  tr: (key: string, vars?: Record<string, string | number>) => string
): string {
  const name = tr(opt.label);
  // 「系统」是始终可用的逻辑项，不做探测。
  if (opt.id === "系统") return name;
  return isFontAvailable(opt.id) ? name : tr("{font}（未安装）", { font: name });
}

/** 壁纸候选拓展名（list_directory 结果按此过滤）。 */
const IMAGE_EXT = /\.(jpe?g|png|bmp|gif|webp|jfif)$/i;
/** 文件夹网格一次加载的缩略图上限。 */
const FOLDER_GRID_CAP = 30;

/* 模块级缩略图缓存（path → 320px PNG dataURL）。每次应用壁纸都会把该路径
   去重置顶进 recentWallpapers → stripPaths 重排 → 若无缓存则 30+ 张全量
   重新 IPC + 解码一遍，且网格整体闪回占位符。缓存命中后只补拉新增路径，
   已解码的图直接复用；容量上限防长会话无限膨胀（约 5 个文件夹的量）。 */
const THUMB_CACHE_CAP = 160;
const thumbCache = new Map<string, string>();

function cacheThumb(path: string, url: string): void {
  if (thumbCache.has(path)) return;
  thumbCache.set(path, url);
  if (thumbCache.size > THUMB_CACHE_CAP) {
    const oldest = thumbCache.keys().next().value;
    if (oldest !== undefined) thumbCache.delete(oldest);
  }
}

/** 批量取缩略图（Rust read_image_thumbnails，单批 ≤32 张 320px PNG）。
 *  路径表超 32 条时自动分批合并结果——页面级合批（最近使用 + 文件夹去重）
 *  后总数可达 35，不分批则第 33 张起静默无缩略图。键按排序归一（recent
 *  置顶重排不触发重拉），缓存命中的条目同步先行供图，仅补拉缺失路径，
 *  完成后增量合并（不清空既有条目，失败时保留缓存）。 */
function useThumbnails(paths: string[]): Record<string, string> {
  const [thumbs, setThumbs] = useState<Record<string, string>>({});
  const key = useMemo(() => [...paths].sort().join("|"), [paths]);
  useEffect(() => {
    const list = key ? key.split("|") : [];
    // 先同步吐缓存命中（换页/重排回来时无占位符闪断）。
    const cached: Record<string, string> = {};
    for (const p of list) {
      const hit = thumbCache.get(p);
      if (hit) cached[p] = hit;
    }
    setThumbs(cached);
    const pending = list.filter((p) => !thumbCache.has(p));
    if (!isTauri() || pending.length === 0) return;
    let disposed = false;
    readImageThumbnails(pending)
      .then((results) => {
        if (disposed) return;
        const fresh: Record<string, string> = {};
        pending.forEach((p, i) => {
          const url = results[i];
          if (url) {
            cacheThumb(p, url);
            fresh[p] = url;
          }
        });
        if (Object.keys(fresh).length > 0) setThumbs((prev) => ({ ...prev, ...fresh }));
      })
      .catch(() => {
        // 拉取失败：保留已供的缓存条目（此前整体清空，网络/IO 抖动一次全网格
        // 闪占位符）；未命中的路径下次键变化自然重试。
      });
    return () => {
      disposed = true;
    };
  }, [key]);
  return thumbs;
}

/**
 * 壁纸缩略图条（「最近使用」与「从文件夹选择」共用）：缩略图由页面级
 * useThumbnails 统一拉取注入（两条 strip 的路径合批去重，同图不重复解码），
 * 点击任一张即应用为桌面壁纸；当前生效的壁纸带勾徽。系统把壁纸转码成
 * TranscodedWallpaper 时无法按路径精确匹配，此时回退匹配「最近经 Vela
 * 应用的一张」（调用方传入的 current 已做该归一）。
 */
function WallpaperStrip({
  paths,
  thumbs,
  current,
  onPick
}: {
  paths: string[];
  thumbs: Record<string, string>;
  current: string;
  onPick: (path: string) => void;
}) {
  const tr = useT();
  return (
    <div className="tm-wallpaper-strip">
      {paths.map((p) => {
        const name = p.split(/[\\/]/).pop() || p;
        const isCurrent = p === current;
        return (
          <button
            key={p}
            type="button"
            className={`tm-wallpaper-thumb-btn${isCurrent ? " current" : ""}`}
            title={name}
            aria-label={`${tr("设为壁纸")}：${name}`}
            aria-pressed={isCurrent}
            onClick={() => onPick(p)}
            data-interactive
          >
            {thumbs[p] ? (
              <img src={thumbs[p]} alt="" loading="lazy" draggable={false} />
            ) : (
              <span className="tm-wallpaper-thumb-placeholder">
                <ImageIcon size={16} />
              </span>
            )}
            {isCurrent && (
              <span className="tm-check-badge">
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="3"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <polyline points="20 6 9 17 4 12" />
                </svg>
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

export function StylePage() {
  // F2（审计）：字段级订阅——外观页只消费样式相关标量与 setter。
  const s = useSettingsStore(
    useShallow((st) => ({
      preset: st.preset,
      themeMode: st.themeMode,
      floatingThemeMode: st.floatingThemeMode,
      setFloatingThemeMode: st.setFloatingThemeMode,
      primaryColor: st.primaryColor,
      customColors: st.customColors,
      zoom: st.zoom,
      font: st.font,
      fontSize: st.fontSize,
      widgetBackground: st.widgetBackground,
      widgetOpacity: st.widgetOpacity,
      settingsWindowOpacity: st.settingsWindowOpacity,
      cornerRadius: st.cornerRadius,
      spacing: st.spacing,
      blur: st.blur,
      wallpaperFolder: st.wallpaperFolder,
      recentWallpapers: st.recentWallpapers,
      setPreset: st.setPreset,
      setThemeMode: st.setThemeMode,
      setCustomColors: st.setCustomColors,
      setPrimaryColor: st.setPrimaryColor,
      setZoom: st.setZoom,
      setFont: st.setFont,
      setFontSize: st.setFontSize,
      setWidgetBackground: st.setWidgetBackground,
      setWidgetOpacity: st.setWidgetOpacity,
      setSettingsWindowOpacity: st.setSettingsWindowOpacity,
      setCornerRadius: st.setCornerRadius,
      setSpacing: st.setSpacing,
      setBlur: st.setBlur,
      setWallpaperFolder: st.setWallpaperFolder,
      pushRecentWallpaper: st.pushRecentWallpaper,
      resetPrimaryColor: st.resetPrimaryColor,
      resetWidgetBackground: st.resetWidgetBackground
    }))
  );
  const tr = useT();
  const presets = Object.keys(PRESETS) as ThemePreset[];
  /* P1-8：标签在渲染期算（依赖 tr，切语言即重算）；字体集合在会话内不变，
     故按 tr 记忆即可。 */
  const fontOptions = useMemo(
    () => FONT_OPTIONS.map((o) => ({ id: o.id, label: fontOptionLabel(o, tr), fontFamily: o.fontFamily })),
    [tr]
  );

  /* ---- 滴墨晕开（lib/theme-ink）：主题切换水墨过渡 ----
     点击发起的主题切换（预设 / 明暗 / 主色 / 浮窗深浅）在 commit 后接管
     上色时机：defer / 墨层播放 / 覆盖满回放 / 兜底全部收进
     lib/appearance 的 applyAppearance("settings", { transition: "ink" })——
     这里只负责检测主题键变化。非点击路径（跨窗同步、系统明暗跟随）无
     arm，applyAppearance 直接返回，由同步写入即时生效。 */
  const inkKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const key = `${s.preset}|${s.themeMode}|${s.primaryColor}|${s.floatingThemeMode}|${JSON.stringify(s.customColors)}`;
    const prev = inkKeyRef.current;
    inkKeyRef.current = key;
    if (prev === null || prev === key) return;
    applyAppearance("settings", { transition: "ink" });
  }, [s.preset, s.themeMode, s.primaryColor, s.floatingThemeMode, s.customColors]);

  /* ---- 壁纸区状态 ---- */
  const wpInfo = useWallpaperStore((w) => w.info);
  /* [INK-DUR]：主题切换水墨时长滑条（300–3000ms，拖动防抖落盘）。 */
  const inkDurationMs = useSettingsStore((st) => st.extra.themeInkDurationMs);
  const setExtraDebounced = useSettingsStore((st) => st.setExtraDebounced);
  const [folderImages, setFolderImages] = useState<string[]>([]);
  /* F4：文件夹内图片总数（slice 前）——网格只展示前 FOLDER_GRID_CAP 张，
     截断时用真实总数提示「共 N 张，显示前 30 张」，避免误导只有 30 张。 */
  const [folderTotal, setFolderTotal] = useState(0);
  /* 文件夹枚举的刷新 nonce：文件夹内容在会话中变化（新下载图片等）时点
     「刷新」重列，不必重选文件夹。 */
  const [folderNonce, setFolderNonce] = useState(0);
  // 「当前壁纸」判定：路径精确匹配；系统把壁纸转码成 TranscodedWallpaper 时
  // 回退匹配「最近经 Vela 应用的一张」（recent[0]）。
  const transcoded = !!wpInfo && /TranscodedWallpaper/i.test(wpInfo.path);
  const currentWallpaper = wpInfo
    ? transcoded && s.recentWallpapers[0]
      ? s.recentWallpapers[0]
      : wpInfo.path
    : (s.recentWallpapers[0] ?? "");

  // 选择壁纸文件夹 → 记忆到设置（跨窗口同步），并枚举其中的图片。
  const pickWallpaperFolder = async () => {
    if (!isTauri()) return;
    try {
      const path = await pickFolder();
      if (path) s.setWallpaperFolder(path);
    } catch {
      // 用户取消 / 对话框失败：静默。
    }
  };
  useEffect(() => {
    if (!isTauri() || !s.wallpaperFolder) {
      setFolderImages([]);
      setFolderTotal(0);
      return;
    }
    let disposed = false;
    listDirectory(s.wallpaperFolder, false)
      .then(({ entries: list }) => {
        if (disposed) return;
        const imgs = list.filter((e) => !e.is_dir && IMAGE_EXT.test(e.name)).map((e) => e.path);
        setFolderTotal(imgs.length);
        setFolderImages(imgs.slice(0, FOLDER_GRID_CAP));
      })
      .catch(() => {
        if (!disposed) {
          setFolderImages([]);
          setFolderTotal(0);
        }
      });
    return () => {
      disposed = true;
    };
  }, [s.wallpaperFolder, folderNonce]);

  /* 页面级合批缩略图：最近使用 + 文件夹两条 strip 的路径去重后一次拉取
     （此前两条 strip 各自 IPC，同一张图在两边时重复解码一次）。 */
  const stripPaths = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const p of [...s.recentWallpapers, ...folderImages]) {
      if (p && !seen.has(p)) {
        seen.add(p);
        out.push(p);
      }
    }
    return out;
  }, [s.recentWallpapers, folderImages]);
  const stripThumbs = useThumbnails(stripPaths);

  // 应用壁纸：Rust SPI 真实切换 + 登记「最近使用」（去重置顶、最多 5 张）。
  const applyWallpaper = async (path: string) => {
    if (!isTauri()) return;
    try {
      await setDesktopWallpaper(path);
      s.pushRecentWallpaper(path);
      pushAppToast(tr("壁纸已更换"), path.split(/[\\/]/).pop() || path, "ok");
    } catch (err) {
      pushAppToast(tr("壁纸更换失败"), String(err).replace(/^Error:\s*/, ""), "error");
    }
  };

  // 「浏览照片」：从任意目录挑一张（不限于壁纸文件夹），应用后同样进最近使用。
  const browseWallpaper = async () => {
    try {
      // 过滤器补 jfif（IMAGE_EXT 认它，Windows 相机导出常见，此前选不了）。
      const path = await pickFilePath({
        title: tr("选择壁纸图片"),
        filters: [{ name: tr("图片"), extensions: ["jpg", "jpeg", "png", "bmp", "gif", "webp", "jfif"] }]
      });
      if (path) void applyWallpaper(path);
    } catch {
      // 浏览器模式 / 取消：静默。
    }
  };

  return (
    <>
      {/* 主题切换动效只保留水墨晕开（lib/theme-ink）；原 PixelSwap 像素翻牌
          与水墨叠加观感杂乱（用户反馈「翻转那个不要出现」），已整体移除。 */}
      <section className="tm-section">
        <SectionTitle fx text={tr("外观")} />
        <div className="tm-preset-grid">
          {presets.map((p, i) => (
            <PresetCard
              key={p}
              id={p}
              selected={s.preset === p}
              onSelect={() => {
                armThemeInk();
                s.setPreset(p);
              }}
              style={{ "--sti": i } as CSSProperties}
            />
          ))}
        </div>
      </section>

      {s.preset === "custom" && (
        <>
          <div className="tm-divider" />
          <section className="tm-section">
            <SectionTitle text={tr("自定义配色")} />
            <SettingRow icon={Moon} title="深色档背景" desc="自定义主题深色档的底色">
              <ColorRow
                color={s.customColors.dark.bg}
                onChange={(c) => {
                  armThemeInk();
                  s.setCustomColors({ dark: { bg: c } });
                }}
                onReset={() => {
                  armThemeInk();
                  s.setCustomColors({ dark: { bg: DEFAULT_CUSTOM_COLORS.dark.bg } });
                }}
              />
            </SettingRow>
            <SettingRow icon={Type} title="深色档文字" desc="自定义主题深色档的文字色">
              <ColorRow
                color={s.customColors.dark.ink}
                onChange={(c) => {
                  armThemeInk();
                  s.setCustomColors({ dark: { ink: c } });
                }}
                onReset={() => {
                  armThemeInk();
                  s.setCustomColors({ dark: { ink: DEFAULT_CUSTOM_COLORS.dark.ink } });
                }}
              />
            </SettingRow>
            <SettingRow icon={Sun} title="浅色档背景" desc="自定义主题浅色档的底色">
              <ColorRow
                color={s.customColors.light.bg}
                onChange={(c) => {
                  armThemeInk();
                  s.setCustomColors({ light: { bg: c } });
                }}
                onReset={() => {
                  armThemeInk();
                  s.setCustomColors({ light: { bg: DEFAULT_CUSTOM_COLORS.light.bg } });
                }}
              />
            </SettingRow>
            <SettingRow icon={SunMoon} title="浅色档文字" desc="自定义主题浅色档的文字色">
              <ColorRow
                color={s.customColors.light.ink}
                onChange={(c) => {
                  armThemeInk();
                  s.setCustomColors({ light: { ink: c } });
                }}
                onReset={() => {
                  armThemeInk();
                  s.setCustomColors({ light: { ink: DEFAULT_CUSTOM_COLORS.light.ink } });
                }}
              />
            </SettingRow>
            <SettingRow icon={Pipette} title="强调色" desc="自定义主题的界面强调色（即「主题」区主色）">
              <ColorRow
                color={s.primaryColor}
                onChange={(c) => {
                  armThemeInk();
                  s.setPrimaryColor(c);
                }}
                onReset={() => {
                  armThemeInk();
                  s.resetPrimaryColor();
                }}
              />
            </SettingRow>
          </section>
        </>
      )}

      <div className="tm-divider" />

      <section className="tm-section">
        <SectionTitle text={tr("主题")} />
        {/* B2 行规范示范：三段式（leading 图标芯片 + title/subtitle + trailing） */}
        <SettingRow id="style.theme-mode" title="主题模式" desc="选择应用的外观主题" icon={SunMoon}>
          <Segmented<ThemeMode>
            value={s.themeMode}
            onChange={(m) => {
              armThemeInk();
              s.setThemeMode(m);
            }}
            options={[
              { id: "system", label: "系统", icon: Monitor },
              { id: "dark", label: "深色", icon: Moon },
              { id: "light", label: "浅色", icon: Sun }
            ]}
          />
        </SettingRow>
        {/**/}
        <SettingRow
          id="style.floating-theme"
          title="浮窗深浅"
          desc="设置窗口与速记窗的独立明暗档（桌面小组件层不受影响）"
          icon={AppWindow}
        >
          <Segmented<"follow" | "light" | "dark">
            value={s.floatingThemeMode}
            onChange={(m) => {
              // P2-3：与相邻的主题模式控件同款水墨接管——arm 后由下方 ink
              // effect 统一 defer（全局写 + FloatingThemeSync 覆盖重放），
              // 覆盖满后携带分体快照上色；此前这里是先行硬切，同一页双标。
              armThemeInk();
              s.setFloatingThemeMode(m);
            }}
            options={[
              { id: "follow", label: "跟随全局" },
              { id: "dark", label: "深色", icon: Moon },
              { id: "light", label: "浅色", icon: Sun }
            ]}
          />
        </SettingRow>
        <SettingRow id="style.primary-color" title="主色" desc="自定义界面强调色" icon={Pipette}>
          <ColorRow
            color={s.primaryColor}
            onChange={(c) => {
              armThemeInk();
              s.setPrimaryColor(c);
            }}
            onReset={() => {
              armThemeInk();
              s.resetPrimaryColor();
            }}
          />
        </SettingRow>
        {/* [INK-DUR]：切换动效时长滑条——调小更快、调大更舒展；双击回默认。
            行标题与搜索词条共用 ROW_THEME_INK（settings-rows）：两边各写一遍
            就会出现「词条叫水墨时长、行叫动效」的行级定位空跳。 */}
        <SettingRow
          id="style.theme-ink"
          title={ROW_THEME_INK}
          desc="切换主题 / 明暗 / 主色时水墨晕开的时长（越小越快）"
          icon={Droplets}
        >
          <DraftSlider
            label={ROW_THEME_INK}
            value={inkDurationMs}
            min={300}
            max={3000}
            step={50}
            suffix="ms"
            defaultValue={1400}
            onCommit={(v) => setExtraDebounced({ themeInkDurationMs: v })}
          />
        </SettingRow>
      </section>

      <div className="tm-divider" />

      {/* 壁纸：选文件夹 → 列出图片 → 点击真实更换桌面壁纸；最近用过的 5 张
          像 Windows 个性化背景一样缓存在最前面，点一下即可回切。 */}
      <section className="tm-section">
        <SectionTitle id="style.wallpaper" text={tr("壁纸")} />
        <SettingRow
          icon={FolderOpen}
          id="style.wallpaper-folder"
          title="壁纸文件夹"
          desc={s.wallpaperFolder || "选择一个文件夹，从中挑选桌面壁纸"}
        >
          <button className="tm-btn-secondary" onClick={() => void pickWallpaperFolder()} data-interactive>
            {tr("选择文件夹")}
          </button>
        </SettingRow>
        {s.recentWallpapers.length > 0 && (
          <SettingRow
            stack
            title={tr("最近使用")}
            desc={tr("最近应用过的 {n} 张壁纸，点击即回切").replace(
              "{n}",
              String(Math.min(RECENT_WALLPAPERS_MAX, s.recentWallpapers.length))
            )}
          >
            <WallpaperStrip
              paths={s.recentWallpapers}
              thumbs={stripThumbs}
              current={currentWallpaper}
              onPick={(x) => void applyWallpaper(x)}
            />
          </SettingRow>
        )}
        {s.wallpaperFolder && (
          <div className="tm-setting-row tm-setting-row-stack">
            <div className="tm-setting-row-head">
              <div className="tm-setting-text">
                <span className="tm-setting-title">{tr("从文件夹选择")}</span>
                <span className="tm-setting-desc">
                  {folderImages.length > 0
                    ? `${s.wallpaperFolder} · ${
                        /* F4：截断时展示真实总数（整句模板，避免拼接式破坏英文语序）。 */
                        folderTotal > FOLDER_GRID_CAP
                          ? tr("共 {n} 张图片，显示前 {cap} 张", { n: folderTotal, cap: FOLDER_GRID_CAP })
                          : tr("{n} 张图片", { n: folderTotal })
                      }`
                    : tr("该文件夹中没有可用图片")}
                </span>
              </div>
              {/* 刷新：重列文件夹（新下载 / 删除的图片即时反映，此前只在
                  重选文件夹时才重新枚举）。 */}
              <button
                className="tm-btn-secondary tm-wallpaper-refresh"
                onClick={() => setFolderNonce((v) => v + 1)}
                data-interactive
              >
                <RotateCw size={13} />
                {tr("刷新")}
              </button>
            </div>
            {folderImages.length > 0 && (
              <WallpaperStrip
                paths={folderImages}
                thumbs={stripThumbs}
                current={currentWallpaper}
                onPick={(x) => void applyWallpaper(x)}
              />
            )}
          </div>
        )}
        <SettingRow icon={History} title="浏览照片" desc="从任意位置选择一张图片设为桌面壁纸">
          <button className="tm-btn-secondary" onClick={() => void browseWallpaper()} data-interactive>
            {tr("浏览照片")}
          </button>
        </SettingRow>
      </section>

      <div className="tm-divider" />

      <section className="tm-section">
        <SettingRow id="style.zoom" title="界面缩放" desc="调整界面整体大小" icon={ZoomIn}>
          <DraftSlider
            label="界面缩放"
            value={s.zoom}
            min={60}
            max={160}
            step={5}
            suffix="%"
            defaultValue={100}
            onPreview={(v) => previewAppearance({ zoom: v })}
            onCommit={s.setZoom}
          />
        </SettingRow>
        <SettingRow id="style.font" title="字体" desc="选择界面字体；标注「未安装」的字体会回退到系统字体" icon={Type}>
          <Dropdown value={s.font} onChange={s.setFont} options={fontOptions} />
        </SettingRow>
        <SettingRow id="style.font-size" title="字号" desc="调整文字大小" icon={Type}>
          <DraftSlider
            label="字号"
            value={s.fontSize}
            min={80}
            max={140}
            step={5}
            suffix="%"
            defaultValue={100}
            onPreview={(v) => previewAppearance({ fontSize: v })}
            onCommit={s.setFontSize}
          />
        </SettingRow>
      </section>

      <div className="tm-divider" />

      <section className="tm-section">
        <SectionTitle text={tr("小组件 主体")} />
        <SettingRow title="背景" desc="小组件卡片背景色" icon={Layers}>
          <ColorRow color={s.widgetBackground} onChange={s.setWidgetBackground} onReset={s.resetWidgetBackground} />
        </SettingRow>
        <SettingRow id="style.opacity" title="不透明度" desc="0 磨砂透视 · 100 不透明" icon={Layers}>
          <DraftSlider
            label="不透明度"
            value={s.widgetOpacity}
            min={0}
            max={100}
            step={1}
            suffix="%"
            /* 默认值跟随当前预设的玻璃质感档（PRESET_DEFAULT_OPACITY）。 */
            defaultValue={PRESET_DEFAULT_OPACITY[s.preset] ?? 55}
            onPreview={(v) => previewAppearance({ widgetOpacity: v })}
            onCommit={s.setWidgetOpacity}
          />
        </SettingRow>
        <SettingRow id="style.radius" title="圆角" desc="小组件卡片圆角大小" icon={Square}>
          <DraftSlider
            label="圆角"
            value={s.cornerRadius}
            min={0}
            max={40}
            step={2}
            suffix="px"
            defaultValue={24}
            onPreview={(v) => previewAppearance({ cornerRadius: v })}
            onCommit={s.setCornerRadius}
          />
        </SettingRow>
        <SettingRow id="style.spacing" title="间距" desc="小组件内部边距" icon={StretchHorizontal}>
          <DraftSlider
            label="间距"
            value={s.spacing}
            min={4}
            max={48}
            step={2}
            suffix="px"
            defaultValue={16}
            onPreview={(v) => previewAppearance({ spacing: v })}
            onCommit={s.setSpacing}
          />
        </SettingRow>
        <SettingRow id="style.blur" title="毛玻璃模糊" desc="小组件背景模糊强度（0 为实心）" icon={Wind}>
          <DraftSlider
            label="毛玻璃模糊"
            value={s.blur}
            min={0}
            max={60}
            step={2}
            suffix="px"
            defaultValue={32}
            onPreview={(v) => previewAppearance({ blur: v })}
            onCommit={s.setBlur}
          />
        </SettingRow>
      </section>

      <div className="tm-divider" />

      <section className="tm-section">
        <SettingRow
          id="style.settings-opacity"
          title="设置窗口不透明度"
          desc="设置窗口自身的透明度（降低可看到桌面背景）"
          icon={AppWindow}
        >
          <DraftSlider
            label="设置窗口不透明度"
            value={s.settingsWindowOpacity}
            min={0}
            max={100}
            step={1}
            suffix="%"
            defaultValue={100}
            onPreview={(v) => previewAppearance({ settingsWindowOpacity: v })}
            onCommit={s.setSettingsWindowOpacity}
          />
        </SettingRow>
      </section>

      <div className="tm-divider" />

      <ImagePaletteSection />

      <div className="tm-divider" />

      <PresetGallerySection />
    </>
  );
}

/**/
function ImagePaletteSection() {
  const tr = useT();
  const [palette, setPalette] = useState<ExtractedPalette | null>(null);
  const [error, setError] = useState<string | null>(null);
  /* 五.8 复制反馈态：最近复制的色块 hex + 回退定时器。 */
  const [copiedHex, setCopiedHex] = useState<string | null>(null);
  const copiedTimer = useRef(0);
  /* F4：复制反馈定时器补卸载清理——设置页 lazy 化后换页卸载更频繁，
     迟到的 setCopiedHex(null) 会打到已卸载组件（setState-after-unmount）。 */
  useEffect(() => () => window.clearTimeout(copiedTimer.current), []);
  const armInk = armThemeInk;
  const setPrimaryColor = useSettingsStore((st) => st.setPrimaryColor);
  const setPreset = useSettingsStore((st) => st.setPreset);
  const setCustomColors = useSettingsStore((st) => st.setCustomColors);

  const pickAndExtract = async () => {
    setError(null);
    setPalette(null);
    try {
      const path = await pickFilePath({
        title: tr("选择要提取色板的图片"),
        filters: [{ name: tr("图片"), extensions: ["png", "jpg", "jpeg", "webp", "bmp", "gif"] }]
      });
      if (!path) return;
      const thumbs = await readImageThumbnails([path]);
      const dataUrl = thumbs[0];
      if (!dataUrl) throw new Error(tr("无法解码该图片"));
      const img = new Image();
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error(tr("无法解码该图片")));
        img.src = dataUrl;
      });
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) throw new Error(tr("无法解码该图片"));
      ctx.drawImage(img, 0, 0);
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const p = extractPalette(data);
      if (!p) throw new Error(tr("图片中没有可用的彩色像素"));
      setPalette(p);
    } catch (e) {
      setError(commandErrorMessage(e));
    }
  };

  return (
    <section className="tm-section">
      <SectionTitle id="style.palette-extract" fx text={tr("从图片提取色板")} />
      <SettingRow icon={Pipette} title="提取源图片" desc="从任意图片提取 7 档主题色阶（本机处理，不上传）">
        <button className="tm-btn-secondary" onClick={() => void pickAndExtract()}>
          {tr("选择图片")}
        </button>
      </SettingRow>
      {error && <div className="tm-monitor-msg">{error}</div>}
      {palette && (
        <div className="tm-setting-row tm-setting-row-stack" data-interactive>
          <div className="tm-setting-text">
            <span className="tm-setting-title">{tr("色板")}</span>
            <span className="tm-setting-desc">{tr("点击色块复制 hex；中间档为基准色")}</span>
          </div>
          <div className="tm-palette-strip">
            {palette.shades.map((hex, i) => (
              <button
                key={`${hex}-${i}`}
                className={`tm-palette-swatch${copiedHex === hex ? " copied" : ""}`}
                style={{ background: hex }}
                title={hex}
                onClick={() => {
                  void copyText(hex);
                  /* 五.8 复制反馈：对勾弹入 1.2s（rb-badge-pop 同语言）——此前
                     点击零反馈（copyText 返回值被丢弃），与全项目复制语言脱节。 */
                  setCopiedHex(hex);
                  window.clearTimeout(copiedTimer.current);
                  copiedTimer.current = window.setTimeout(() => setCopiedHex(null), 1200);
                }}
                data-interactive
              >
                <span key={copiedHex === hex ? "ok" : "hex"} className="tm-palette-hex">
                  {copiedHex === hex ? <Check size={11} /> : hex.replace("#", "")}
                </span>
              </button>
            ))}
          </div>
          <div className="tm-palette-actions">
            <button
              className="tm-btn-secondary"
              onClick={() => {
                armInk();
                setPrimaryColor(palette.seed.hex);
              }}
            >
              {tr("设为主色")} {palette.seed.hex}
            </button>
            {/* 整组套用：梯度两端作深浅双档底/文字色 + 基准色作主色，一次
                切到自定义主题（三个 setter 同一点击内提交，React 批处理成
                单次渲染 → 水墨只晕一场）。 */}
            <button
              className="tm-btn-secondary"
              onClick={() => {
                armInk();
                setPreset("custom");
                setCustomColors(paletteToCustomColors(palette));
                setPrimaryColor(palette.seed.hex);
              }}
            >
              {tr("套用为自定义主题")}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

/**/
function PresetGallerySection() {
  const tr = useT();
  const extra = useSettingsStore(useShallow((st) => st.extra));
  const setExtra = useSettingsStore((st) => st.setExtra);
  const [draft, setDraft] = useState(extra.presetGallerySource);
  const [items, setItems] = useState<GalleryPreset[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [installingId, setInstallingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /* 已安装标记：画廊包装的是小组件样式预设（style-presets），同名即已装
     （导入同名跳过，重复点击是无效操作）——按钮置灰 + 成功色徽标。安装
     成功后即时补录；跨窗删除/导入的漂移在 items 变化时重算。 */
  const [installedNames, setInstalledNames] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    setInstalledNames(new Set(listStylePresets().map((p) => p.name)));
  }, [items]);

  /* 跨窗同步跟随：另一窗口改了画廊源（广播进 store）时本地 draft 对齐，
     否则输入框停留旧值、加载按旧源发请求（此前 useState 初值只取一次）。 */
  useEffect(() => {
    setDraft(extra.presetGallerySource);
  }, [extra.presetGallerySource]);

  const commit = () => {
    const v = draft.trim();
    if (v !== extra.presetGallerySource) setExtra({ presetGallerySource: v });
  };

  const load = async () => {
    setBusy(true);
    setError(null);
    try {
      const list = await fetchGalleryManifest(draft);
      if (list.length === 0) setError(tr("画廊清单为空或格式不正确"));
      setItems(list);
    } catch (e) {
      setItems(null);
      setError(`${tr("画廊加载失败：")}${commandErrorMessage(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const install = async (preset: GalleryPreset) => {
    const manifestUrl = resolveGalleryManifestUrl(draft);
    if (!manifestUrl) return;
    setInstallingId(preset.id);
    setError(null);
    try {
      const r = await installGalleryPreset(manifestUrl, preset);
      pushAppToast(tr("预设已安装"), `${r.added} ${tr("项新增")} · ${r.skipped} ${tr("项跳过")}`, "info");
      // 安装成功即补录（added>0 才真正入库；同名跳过时本就已在集合里）。
      if (r.added > 0) setInstalledNames((prev) => new Set(prev).add(preset.name));
    } catch (e) {
      setError(`${tr("安装失败：")}${commandErrorMessage(e)}`);
    } finally {
      setInstallingId(null);
    }
  };

  const fmtSize = (n: number) =>
    n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`;

  return (
    <section className="tm-section">
      <SectionTitle id="style.preset-gallery" fx text={tr("在线预设画廊")} />
      {!isTauri() ? (
        <EmptyState variant="inline" text={tr("在线画廊仅在桌面应用中可用")} />
      ) : (
        <>
          <SettingRow title="画廊源" desc="GitHub 仓库地址，或 gallery-manifest.json 直链" icon={Layers}>
            <input
              className="tm-text-input"
              style={{ width: 280 }}
              value={draft}
              placeholder="https://github.com/user/vela-presets"
              aria-label={tr("画廊源")}
              onChange={(e) => setDraft(e.target.value)}
              onBlur={commit}
              onKeyDown={(e) => {
                if (e.key === "Enter") commit();
              }}
            />
          </SettingRow>
          <SettingRow title={tr("加载画廊")} desc={tr("拉取清单并列出可安装的预设包（下载强制 sha256 校验）")}>
            <button className="tm-btn-secondary" onClick={() => void load()} disabled={busy || !draft.trim()}>
              {busy ? tr("加载中…") : tr("加载")}
            </button>
          </SettingRow>
          {error && <div className="tm-monitor-msg">{error}</div>}
          {items && items.length > 0 && (
            <div className="tm-gallery-list" data-interactive>
              {items.map((p) => (
                <div key={p.id} className="tm-gallery-card">
                  <div className="tm-gallery-info">
                    <span className="tm-gallery-name">{p.name}</span>
                    {p.desc && <span className="tm-gallery-desc">{p.desc}</span>}
                    {p.size > 0 && <span className="tm-gallery-size">{fmtSize(p.size)}</span>}
                    {installedNames.has(p.name) && <span className="tm-gallery-installed">{tr("已安装")}</span>}
                  </div>
                  <button
                    className="tm-btn-primary"
                    disabled={installingId !== null || installedNames.has(p.name)}
                    onClick={() => void install(p)}
                  >
                    {installingId === p.id ? tr("安装中…") : installedNames.has(p.name) ? tr("已安装") : tr("安装")}
                  </button>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </section>
  );
}
