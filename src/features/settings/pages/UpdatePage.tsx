/**/
import { useEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { Check, Download, ExternalLink, History, RefreshCw, RotateCcw, SkipForward } from "lucide-react";
import { openHttpUrl } from "../../../lib/shell";
import { invoke, isTauri } from "../../../lib/tauri";
import { commandErrorMessage } from "../../../lib/command-error";
import { useT } from "../../../i18n-lite";
import { useSettingsStore } from "../../../store/settings-store";
import { useTauriEvent } from "../../../lib/use-tauri-event";
import { Toggle, Segmented, SectionTitle } from "../shared";
import { EmptyState } from "../../../components/ui/EmptyState";
import { renderMiniMd } from "../../../lib/mini-md";
import { SettingRow } from "../../../components/ui/settings-row";
import {
  compareVersions,
  isGithubRepoUrl,
  githubLatestProbeUrl,
  githubFallbackManifest,
  resolveUpdateManifest,
  acquireUpdateOp,
  releaseUpdateOp,
  autoInstallBlockReason,
  isSkippedVersion,
  getUpdateInfo,
  downloadUpdate,
  installUpdate,
  effectiveUpdateChannel,
  githubReleasesApiUrl,
  parseGithubReleases,
  type GhRelease,
  type UpdateChannel
} from "../../../lib/update-flow";
import { recordCurrentVersion, type VersionEntry } from "../../../lib/version-history";

/* 测试锚点（UpdatePage.github.test.ts 从本文件导入；实现移至 lib/update-flow）。 */
export { compareVersions, isGithubRepoUrl, githubLatestProbeUrl, githubFallbackManifest };

type RemoteManifest = {
  version: string;
  notes?: string;
  url?: string;
  /** D-1：签名清单携带的安装包哈希（经 Ed25519 验签后随下载命令传给 Rust）。 */
  sha256?: string;
  sig?: string;
};

/** 用系统默认浏览器打开下载页（统一走 lib/shell 的 http(s) 分支）。 */
async function openExternal(url: string): Promise<void> {
  await openHttpUrl(url).catch((e) => console.warn("[update] 打开外部链接失败", e));
}

/**
 * 更新检查（真实链路）：用户在下方配置「更新源 JSON 地址」，应用通过
 * fetch 拉取 { version, notes, url } 并与当前版本做语义化比较。发现新版本
 * 时展示版本说明。更新源提供 `url` 时，可点击「下载并安装」→ Rust 侧
 * 流式下载 NSIS 安装包并静默安装、重启（E1 应用内自动更新）。
 */
export function UpdatePage() {
  const tr = useT();
  const s = useSettingsStore(
    useShallow((st) => ({
      extra: st.extra,
      setExtra: st.setExtra
    }))
  );
  const endpoint = s.extra.updateEndpoint;
  const autoCheck = s.extra.autoCheckUpdates;
  // 输入框走本地草稿、失焦 / Enter 才提交：此前每个按键即 setExtra（localStorage +
  // SQLite IPC 各落一次盘），且自动检查 effect 依赖 endpoint、失败时 checkedAt
  // 恒空 → 边输入边向半截 URL 发 fetch_url_text。
  const [endpointDraft, setEndpointDraft] = useState(endpoint);
  useEffect(() => {
    setEndpointDraft(endpoint);
  }, [endpoint]);
  const commitEndpoint = () => {
    const v = endpointDraft.trim();
    if (v !== endpoint) s.setExtra({ updateEndpoint: v });
  };
  /* F6-03：安装包文件名与上面的更新源地址同口径——此前 value 直连 store、
     onChange 每键一次 setExtra（全量快照序列化 + localStorage + SQLite IPC），
     同一页两个文本框两种落盘纪律。该字段无网络副作用，只是写盘成本。 */
  const artifact = s.extra.updateArtifact;
  const [artifactDraft, setArtifactDraft] = useState(artifact);
  /* P3（草稿丢失）：pagehide 监听只注册一次，读取时必须拿到**最新**草稿——
     闭包会捕获旧 state。草稿影子在 onChange 里同步写（事件期，不在渲染期），
     持久值影子随之更新，提交时按两者比对去重。 */
  const artifactDraftRef = useRef(artifactDraft);
  const artifactRef = useRef(artifact);
  useEffect(() => {
    artifactDraftRef.current = artifact;
    artifactRef.current = artifact;
    setArtifactDraft(artifact);
  }, [artifact]);
  const commitArtifact = () => {
    const v = artifactDraftRef.current.trim();
    if (v === artifactRef.current) return;
    artifactRef.current = v;
    s.setExtra({ updateArtifact: v });
  };
  /* commitArtifact 每次渲染都是新闭包（虽只读 refs + 稳定 action）；监听器
     经 ref 取最新实现，避免把它塞进 effect 依赖反复解绑重绑。 */
  const commitArtifactRef = useRef(commitArtifact);
  useEffect(() => {
    commitArtifactRef.current = commitArtifact;
  });
  /* P3（草稿丢失）：安装包名此前只在 blur / Enter 提交——焦点还在输入框时直接
     关闭设置窗口（或应用被 reload / 整窗销毁）不会触发 blur，用户刚输入的草稿
     随文档一起消失。pagehide 是文档卸载前最后一个可靠钩子（关窗 / reload 皆
     然），在此补一次提交；卸载时移除监听，避免残留回调写已销毁窗口的 store。 */
  useEffect(() => {
    const onPageHide = () => commitArtifactRef.current();
    window.addEventListener("pagehide", onPageHide);
    return () => window.removeEventListener("pagehide", onPageHide);
  }, []);
  const [current, setCurrent] = useState("");
  /* P1-2：当前版本获取三态——未获取/获取中（current 空串）、成功（版本号）、
     失败（unknown + versionFailed）。此前失败被折进 "unknown" 且按钮永久禁用、
     title 永远显示「正在获取当前版本…」，用户没有任何重试入口。 */
  const [versionFailed, setVersionFailed] = useState(false);
  /* F4 竞态：失败态重试先 await 版本获取再触发 check——但重试按钮闭包里的
     check 是旧渲染（current 仍为 unknown）的，比较基线改从 ref 现取
     （settle 时同步写入，不经本地包装函数以免破坏 exhaustive-deps 稳定分析）。 */
  const currentRef = useRef("");
  const [manifest, setManifest] = useState<RemoteManifest | null>(null); //
  const channel: UpdateChannel = effectiveUpdateChannel(s.extra.updateChannel, s.extra.updateChannelSetByUser, current);
  const [releases, setReleases] = useState<GhRelease[] | null>(null);
  const [rollbackBusy, setRollbackBusy] = useState(false);
  const [rollbackError, setRollbackError] = useState<string | null>(null);
  const [confirmTag, setConfirmTag] = useState<string | null>(null);
  const [history, setHistory] = useState<VersionEntry[]>([]);
  const [hasUpdate, setHasUpdate] = useState(false);
  const [checkedAt, setCheckedAt] = useState<number | null>(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // E1：下载/安装状态。
  const [downloading, setDownloading] = useState(false);
  const [dlProgress, setDlProgress] = useState<{ done: number; total: number } | null>(null);
  const [dlDone, setDlDone] = useState(false);
  /** 卸载标记：慢网络的 check()/下载回调晚到时不再 setState。 */
  const disposedRef = useRef(false);
  useEffect(() => {
    disposedRef.current = false;
    return () => {
      disposedRef.current = true;
    };
  }, []);

  // 当前版本来自 Rust 端（Cargo 包版本），同时展示前端构建时间。挂载与失败
  // 后的重试共用一个入口（P1-2）；返回 Promise 供重试链「版本到手再比较」。
  const loadCurrentVersion = (): Promise<void> => {
    if (!isTauri()) return Promise.resolve();
    return getUpdateInfo()
      .then((r) => {
        if (disposedRef.current) return;
        currentRef.current = r.current_version;
        setCurrent(r.current_version);
        setVersionFailed(false);
      })
      .catch(() => {
        // #A-32：失败不伪造版本号，避免误判「有新版本」；置 failed 标志让
        // 检查按钮转为可重试态。
        if (disposedRef.current) return;
        currentRef.current = "unknown";
        setCurrent("unknown");
        setVersionFailed(true);
      });
  };
  useEffect(() => {
    loadCurrentVersion();
  }, []);

  // [UPD-CH] 本机版本历史：进入更新页即刷新（首次运行记录 firstSeen，
  // 之后每次进来刷 lastSeen；通道变化记作新条目）。
  useEffect(() => {
    if (!current || current === "unknown") return;
    setHistory(recordCurrentVersion(current, channel));
  }, [current, channel]);

  // 订阅下载进度事件（Rust 侧流式下载时上报）。公共 hook（浏览器 no-op +
  // 静默失败），替代手写的「动态 import → listen → disposed 守卫」样板。
  // L1：载荷形状守卫——与其余事件消费者（tray-events 等）同款，不裸取下标。
  useTauriEvent<unknown>("update:progress", (p) => {
    if (!Array.isArray(p) || p.length < 2) return;
    const [done, total] = p;
    if (typeof done !== "number" || typeof total !== "number") return;
    setDlProgress({ done, total });
  });
  useTauriEvent<string>("update:progress-done", () => {
    setDlDone(true);
  });

  const check = async () => {
    const url = endpoint.trim();
    if (!url) {
      setError(tr("请先填写更新源地址"));
      return;
    }
    //
    if (!acquireUpdateOp("checking")) return;
    setChecking(true);
    setError(null);
    try {
      //
      const remote = await resolveUpdateManifest(url, s.extra.updateArtifact, channel);
      // 慢网络下用户可能已离开更新页：卸载后不再 setState（React 18 起
      // no-op 但仍触发一次告警日志，且 checkedAt 会写入过期结果）。
      if (disposedRef.current) return;
      setManifest(remote);
      // 比较基线从 ref 现取：重试链「版本到手再 check」时，按钮闭包里的
      // check 仍是旧渲染（current 尚未回流 state）。
      const cur = currentRef.current;
      setHasUpdate(cur && cur !== "unknown" ? compareVersions(remote.version, cur) > 0 : false);
      setCheckedAt(Date.now());
      s.setExtra({ updateLastCheckAt: Date.now() });
    } catch (e) {
      if (disposedRef.current) return;
      setManifest(null);
      setHasUpdate(false);
      setError(tr("更新源请求失败：{err}", { err: commandErrorMessage(e) }));
      s.setExtra({ updateLastCheckAt: Date.now() });
    } finally {
      releaseUpdateOp();
      if (!disposedRef.current) setChecking(false);
    }
  };

  // 打开更新页自动检查（可在设置关闭）。
  useEffect(() => {
    if (isTauri() && autoCheck && endpoint.trim() && !checkedAt) void check();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 打开页时自动检查一次；check 为本地异步函数，checkedAt 仅作一次性守卫
  }, [autoCheck, endpoint, current]);

  // #A-32：当前版本后到（异步载入晚于检查结果）时，用暂存的 manifest 补一次比较；
  // 版本未知时强制判定无更新，避免「unknown vs 任意版本」被误报为新版本。
  useEffect(() => {
    if (current === "unknown") {
      setHasUpdate(false);
      return;
    }
    if (manifest && current) setHasUpdate(compareVersions(manifest.version, current) > 0);
  }, [current, manifest]);

  /**/
  const downloadAndInstall = async () => {
    if (!manifest?.url || !isTauri()) return;
    if (!acquireUpdateOp("downloading")) return;
    setError(null);
    setDownloading(true);
    setDlProgress(null);
    setDlDone(false);
    try {
      const path = await downloadUpdate({
        url: manifest.url,
        // D-1：清单带签名时以签名锚定的哈希为准（Rust 侧优先于同源 sidecar）。
        // T-5：Rust 侧要求该 (url, sha256) 命中 verify_update_manifest 验签时
        // 登记的后端证据（下载即消费）——本页流程「检查更新 → 点击下载」天然
        // 满足；距检查超 30 分钟时下载会被拒，提示用户重新检查即可。
        expectedSha256: manifest.sha256 ?? null
      });
      setDlDone(true);
      await installUpdate(path);
      // 安装器运行后应用会退出；若未退出则给出提示。
    } catch (e) {
      setError(tr("更新失败：{err}", { err: commandErrorMessage(e) }));
    } finally {
      releaseUpdateOp();
      setDownloading(false);
    }
  };

  /**/
  const installRelease = async (rel: GhRelease) => {
    if (!rel.url || !isTauri()) return;
    if (!acquireUpdateOp("downloading")) return;
    setError(null);
    setDownloading(true);
    setDlProgress(null);
    setDlDone(false);
    try {
      const path = await downloadUpdate({
        url: rel.url,
        // 回滚列表来自 GitHub Releases API（无签名清单）：P0-2 起 Rust 侧
        // 无旁路可走，这里必被 fail-closed 拒绝并回传阻断文案，用户改用
        // 「打开下载页」手动安装。
        expectedSha256: null
      });
      setDlDone(true);
      await installUpdate(path);
    } catch (e) {
      setError(tr("回滚失败：{err}", { err: commandErrorMessage(e) }));
    } finally {
      releaseUpdateOp();
      setDownloading(false);
      setConfirmTag(null);
    }
  };

  const loadReleases = async () => {
    if (!isGithubRepoUrl(endpoint.trim())) {
      setRollbackError(tr("回滚列表仅支持 GitHub 仓库形式的更新源"));
      return;
    }
    setRollbackBusy(true);
    setRollbackError(null);
    try {
      const text = await invoke<string>("fetch_url_text", {
        url: githubReleasesApiUrl(endpoint.trim()),
        purpose: "update"
      });
      const list = parseGithubReleases(JSON.parse(text), s.extra.updateArtifact);
      if (list.length === 0) setRollbackError(tr("仓库没有可用的发布版本"));
      setReleases(list);
    } catch (e) {
      setRollbackError(tr("发布列表请求失败：{err}", { err: commandErrorMessage(e) }));
      setReleases(null);
    } finally {
      setRollbackBusy(false);
    }
  };

  const buildTime = (() => {
    try {
      const d = new Date(__BUILD_TIME__);
      if (Number.isNaN(d.getTime())) return "";
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    } catch {
      return "";
    }
  })();

  const progressPct =
    dlProgress && dlProgress.total > 0 ? Math.min(100, Math.round((dlProgress.done / dlProgress.total) * 100)) : null;
  const fmtSize = (bytes: number) =>
    bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`;
  /* FE-14：无签名清单（缺 sha256/sig 对）的自动安装阻断原因；非 null 时下载
     按钮区改渲染「打开下载页」+ 原因文案（与 Rust fail-closed 同口径，
     lib/update-flow.autoInstallBlockReason 此前零消费者）。 */
  const installBlocked = autoInstallBlockReason(manifest);
  /* F6-04：定时检查频率的规范档位只有 0 / 24 / 168，其余值（导入、旧版、
     手改 JSON）严格判为自定义，详见下方 Segmented 处注释。 */
  const intervalHours = s.extra.updateCheckIntervalHours;
  const intervalId = intervalHours === 0 ? "0" : intervalHours === 24 ? "24" : intervalHours === 168 ? "168" : "custom";

  return (
    <section className="tm-section">
      <SectionTitle fx text={tr("更新")} />
      {!isTauri() ? (
        <EmptyState variant="inline" text={tr("更新检查仅在桌面应用（Tauri）中可用。当前可通过浏览器模式预览界面。")} />
      ) : (
        <>
          <div className="tm-update-card">
            <div className="tm-update-row">
              <span>{tr("当前版本")}</span>
              {/* P1-2：获取失败时如实展示（悬停有原因提示），不再静默显示「—」。 */}
              <b title={versionFailed ? tr("当前版本获取失败") : undefined}>
                {versionFailed ? tr("获取失败") : `v${current && current !== "unknown" ? current : "—"}`}
              </b>
            </div>
            {buildTime && (
              <div className="tm-update-row">
                <span>{tr("构建时间")}</span>
                <b>{buildTime}</b>
              </div>
            )}
            {manifest && (
              <>
                <div className="tm-update-row">
                  <span>{tr("更新源版本")}</span>
                  <b>v{manifest.version}</b>
                </div>
                {/**/}
                {manifest.notes && (
                  <div className="tm-update-note" data-testid="update-changelog">
                    {renderMiniMd(manifest.notes)}
                  </div>
                )}
                {checkedAt && (
                  <div className="tm-update-note muted">
                    {tr("检查于 {t}", { t: new Date(checkedAt).toLocaleTimeString() })}
                  </div>
                )}
              </>
            )}
            {!manifest && !error && !checking && (
              <div className="tm-update-note muted">
                {endpoint.trim()
                  ? tr("尚未检查，点击下方「检查更新」")
                  : tr("未配置更新源：填写一个返回 { version, notes, url } 的 JSON 地址即可启用真实更新检查")}
              </div>
            )}
            {hasUpdate &&
              manifest?.url &&
              !downloading &&
              !isSkippedVersion(manifest.version, s.extra.updateSkipVersion) && (
                <>
                  <div className="tm-update-actions">
                    {/* FE-14（第九轮审查）：无签名清单（GitHub 302 兜底直链 /
                        Insider Releases API——这两条路径天然没有 sha256/sig）的
                        主按钮不再渲染「下载并安装」：点击后必被 Rust
                        download_update fail-closed 拒绝
                        （system_integration.rs）。改渲染「打开下载页」主按钮
                        （manifest.url 走既有 openExternal 外链通道），阻断原因
                        用 autoInstallBlockReason 的同口径文案；Rust 侧二次把关
                        不动。 */}
                    {installBlocked ? (
                      <button className="tm-btn-primary tm-update-dl" onClick={() => void openExternal(manifest.url!)}>
                        <ExternalLink size={14} /> {tr("打开下载页")}
                      </button>
                    ) : (
                      <>
                        <button
                          className="tm-btn-primary tm-update-dl"
                          onClick={() => void downloadAndInstall()}
                          disabled={downloading}
                        >
                          <Download size={14} /> {tr("下载并安装 v{version}", { version: manifest.version })}
                        </button>
                        <button
                          className="tm-btn-secondary tm-update-dl"
                          onClick={() => void openExternal(manifest.url!)}
                        >
                          <ExternalLink size={14} /> {tr("打开下载页")}
                        </button>
                      </>
                    )}
                    {/**/}
                    <button
                      className="tm-btn-secondary tm-update-dl"
                      onClick={() => s.setExtra({ updateSkipVersion: manifest.version })}
                      title={tr("本版本不再提示，直到更高版本发布")}
                    >
                      <SkipForward size={14} /> {tr("跳过此版本")}
                    </button>
                  </div>
                  {installBlocked && (
                    <div className="tm-update-note muted" data-testid="update-unsigned-reason">
                      {installBlocked}
                    </div>
                  )}
                </>
              )}
            {hasUpdate && manifest && isSkippedVersion(manifest.version, s.extra.updateSkipVersion) && (
              <div className="tm-update-note muted">
                {tr("已跳过 v{version}", { version: manifest.version })}
                <button
                  className="tm-btn-secondary"
                  style={{ marginLeft: 8 }}
                  onClick={() => s.setExtra({ updateSkipVersion: "" })}
                >
                  {tr("撤销跳过")}
                </button>
              </div>
            )}
            {downloading && (
              <div className="tm-update-note tm-update-progress">
                <div className="tm-update-progress-bar" aria-hidden="true">
                  <i style={{ transform: `scaleX(${(dlDone ? 100 : (progressPct ?? 4)) / 100})` }} />
                </div>
                <span className="tm-update-progress-text" key={dlDone ? "done" : (progressPct ?? "indeterminate")}>
                  {dlDone
                    ? tr("下载完成，正在安装…")
                    : progressPct != null
                      ? `${tr("正在下载 {done} / {total}", { done: fmtSize(dlProgress!.done), total: fmtSize(dlProgress!.total) })} (${progressPct}%)`
                      : tr("正在下载…")}
                </span>
              </div>
            )}
            {hasUpdate && !manifest?.url && (
              <div className="tm-update-note ok">
                <Check size={13} /> {tr("发现新版本，但更新源未提供下载地址")}
              </div>
            )}
            {!hasUpdate && manifest && (
              <div className="tm-update-note ok">
                <Check size={13} /> {tr("已是最新版本")}
              </div>
            )}
          </div>

          <SettingRow
            id="update.endpoint"
            title={tr("更新源地址")}
            desc={tr("返回 { version, notes, url } 的 JSON 链接，或直接填 GitHub 仓库地址")}
          >
            <div className="tm-location-controls">
              <input
                className="tm-text-input"
                value={endpointDraft}
                placeholder="https://example.com/vela-latest.json"
                aria-label={tr("更新源地址")}
                onChange={(e) => setEndpointDraft(e.target.value)}
                onBlur={commitEndpoint}
                onKeyDown={(e) => {
                  if (e.key === "Enter") commitEndpoint();
                }}
              />
            </div>
          </SettingRow>

          <SettingRow
            title={tr("安装包文件名")}
            desc={tr("GitHub 仓库地址兜底直链用的固定产物名（发布时上传不带版本号的同名文件与 .sha256）")}
          >
            <div className="tm-location-controls">
              <input
                className="tm-text-input"
                value={artifactDraft}
                placeholder="Vela-win-Setup.exe"
                aria-label={tr("安装包文件名")}
                onChange={(e) => {
                  artifactDraftRef.current = e.target.value;
                  setArtifactDraft(e.target.value);
                }}
                onBlur={commitArtifact}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) commitArtifact();
                }}
              />
            </div>
          </SettingRow>

          <SettingRow id="update.auto-check" title={tr("打开页面时自动检查")} desc={tr("进入更新页自动请求一次更新源")}>
            <Toggle
              on={autoCheck}
              onChange={(v) => s.setExtra({ autoCheckUpdates: v })}
              ariaLabel={tr("打开页面时自动检查")}
            />
          </SettingRow>

          {/**/}
          <SettingRow
            title={tr("更新通道")}
            desc={
              s.extra.updateChannelSetByUser
                ? tr("稳定通道只收正式版；Insider 通道预发布优先，新功能先到")
                : tr("未手动选择时跟随安装包来源（版本含 -insider 即 Insider）")
            }
          >
            <Segmented
              value={channel}
              options={[
                { id: "stable", label: tr("稳定通道") },
                { id: "insider", label: tr("Insider 通道") }
              ]}
              onChange={(v) => s.setExtra({ updateChannel: v, updateChannelSetByUser: true })}
            />
          </SettingRow>

          {/**/}
          <SettingRow
            title={tr("从仓库加载可回滚的版本")}
            desc={tr("列出最近 20 个发布，点击安装即回滚（同一套校验与静默安装）")}
          >
            <button
              className="tm-btn-secondary"
              onClick={() => void loadReleases()}
              disabled={rollbackBusy || !endpoint.trim()}
            >
              <RotateCcw size={13} /> {rollbackBusy ? tr("加载中…") : tr("加载版本列表")}
            </button>
          </SettingRow>
          {rollbackError && <div className="tm-monitor-msg">{rollbackError}</div>}
          {releases && releases.length > 0 && (
            <div className="tm-update-rollback" data-interactive>
              {releases.map((rel) => (
                <div key={rel.tag} className="tm-update-rollback-row">
                  <span className="tm-update-rollback-version">
                    v{rel.version}
                    {rel.prerelease && <i className="tm-update-prerelease">{tr("预发布")}</i>}
                    {rel.version === current && <i className="tm-update-current-badge">{tr("当前")}</i>}
                  </span>
                  <span className="tm-update-rollback-date">
                    {rel.publishedAt ? new Date(rel.publishedAt).toLocaleDateString() : ""}
                  </span>
                  {rel.url ? (
                    confirmTag === rel.tag ? (
                      <button
                        className="tm-btn-primary"
                        disabled={downloading}
                        onClick={() => void installRelease(rel)}
                      >
                        {downloading ? tr("正在下载…") : tr("确认安装")}
                      </button>
                    ) : (
                      <button
                        className="tm-btn-secondary"
                        disabled={downloading}
                        onClick={() => setConfirmTag(rel.tag)}
                      >
                        {tr("安装此版本")}
                      </button>
                    )
                  ) : (
                    <span className="tm-update-note muted">{tr("无可安装资产")}</span>
                  )}
                </div>
              ))}
            </div>
          )}

          {/**/}
          <SettingRow title={tr("本机版本历史")} desc={tr("这台电脑运行过哪些版本（首次 / 最近）")}>
            <History size={15} style={{ color: "var(--muted-3)", flexShrink: 0 }} />
          </SettingRow>
          {history.length > 0 ? (
            <div className="tm-update-rollback" data-interactive>
              {history.map((h) => (
                <div key={`${h.version}-${h.channel}`} className="tm-update-rollback-row">
                  <span className="tm-update-rollback-version">
                    v{h.version}
                    {h.channel === "insider" && <i className="tm-update-prerelease">Insider</i>}
                    {h.version === current && <i className="tm-update-current-badge">{tr("当前")}</i>}
                  </span>
                  <span className="tm-update-rollback-date">
                    {tr("首次 {d}", { d: new Date(h.firstSeen).toLocaleDateString() })} ·{" "}
                    {tr("最近 {d}", { d: new Date(h.lastSeen).toLocaleDateString() })}
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <div className="tm-update-note muted">{tr("暂无记录")}</div>
          )}

          {/**/}
          <SettingRow title={tr("定时检查频率")} desc={tr("应用启动后按此周期在后台检查更新（发现新版本弹提醒）")}>
            {/* F6-04：回显严格匹配规范值（0 / 24 / 168）。此前按阈值分桶
                （>=168 显示「每周」、>=1 显示「每天」），导入或手改 JSON 得到的
                48 会显示成「每天」而调度器按 48 小时执行——显示与生效不一致。
                非规范值现据实补一段「每 {n} 小时」，点任一规范档位即回到枚举。 */}
            <Segmented
              value={intervalId}
              options={[
                { id: "24", label: tr("每天") },
                { id: "168", label: tr("每周") },
                { id: "0", label: tr("仅手动") },
                ...(intervalId === "custom" ? [{ id: "custom", label: tr("每 {n} 小时", { n: intervalHours }) }] : [])
              ]}
              onChange={(v) => {
                if (v === "custom") return;
                s.setExtra({ updateCheckIntervalHours: Number(v) });
              }}
            />
          </SettingRow>

          <SettingRow id="update.check" title={tr("检查更新")} desc={tr("立即向更新源查询新版本")}>
            <button
              className="tm-btn-secondary"
              onClick={() => {
                // 失败态点击 = 先重试取版本、到手后再检查（P1-2：不再永久禁用；
                // F4：避免 check 与版本获取同拍，先以 unknown 比较闪出误导性的
                // 「已是最新版本」）。
                if (versionFailed) void loadCurrentVersion().then(() => void check());
                else void check();
              }}
              disabled={checking || !endpoint.trim() || (current === "unknown" && !versionFailed)}
              title={
                versionFailed
                  ? tr("当前版本获取失败，点击重试")
                  : current === "unknown"
                    ? tr("正在获取当前版本…")
                    : undefined
              }
            >
              <RefreshCw size={13} className={checking ? "spin" : ""} /> {checking ? tr("检查中…") : tr("检查")}
            </button>
          </SettingRow>
          {error && <div className="tm-monitor-msg">{error}</div>}
        </>
      )}
    </section>
  );
}
