/**/
import { PENDING_NAV_KEY } from "./storage-keys";
import { isTauri, openSettingsWindow } from "./tauri";
import {
  acquireUpdateOp,
  releaseUpdateOp,
  resolveUpdateManifest,
  effectiveUpdateChannel,
  fetchCurrentVersion,
  compareVersions,
  isCheckDue,
  isSkippedVersion
} from "./update-flow";
import { useSettingsStore } from "../store/settings-store";
import { pushAppToast } from "../components/ToastHost";
import { t } from "../i18n-lite";

const HOUR_MS = 3_600_000;

async function maybeCheck(): Promise<void> {
  if (!isTauri()) return;
  const extra = useSettingsStore.getState().extra;
  if (!extra.updateEndpoint.trim() || extra.updateCheckIntervalHours <= 0) return;
  if (!isCheckDue(extra.updateLastCheckAt, extra.updateCheckIntervalHours, Date.now())) return;
  if (!acquireUpdateOp("checking")) return;
  let found: { version: string; skipped: boolean } | null = null;
  try {
    const current = await fetchCurrentVersion();
    if (current) {
      // [UPD-CH] 调度器同样按生效通道解析（Insider 走 Releases API）。
      const remote = await resolveUpdateManifest(
        extra.updateEndpoint,
        extra.updateArtifact,
        effectiveUpdateChannel(extra.updateChannel, extra.updateChannelSetByUser, current)
      );
      if (compareVersions(remote.version, current) > 0) {
        const skipped = isSkippedVersion(remote.version, extra.updateSkipVersion);
        found = { version: remote.version, skipped };
      }
    }
  } catch {
    // 静默：后台检查失败不打扰用户（下次到期再试）。
  } finally {
    releaseUpdateOp();
    useSettingsStore.getState().setExtra({ updateLastCheckAt: Date.now() });
  }
  if (found && !found.skipped) {
    const version = found.version;
    pushAppToast(
      t("发现新版本 v{v}").replace("{v}", () => version),
      "",
      "info",
      {
        // 跳过该版本的入口在更新页（toast 超时消失不等于用户想跳过，不在这里挂跳版）。
        action: {
          label: t("查看"),
          run: () => {
            /* FE-3（第八轮审查）：settingsPage 是 runtime 字段、不在跨窗同步
               白名单——只 setSettingsPage + 置前后设置窗停在原页。与
               openSettingsAt 同款双通道（事件 + pending-nav 兜底）。 */
            useSettingsStore.getState().setSettingsPage("update");
            try {
              localStorage.setItem(PENDING_NAV_KEY, "update");
            } catch {
              // best-effort
            }
            void openSettingsWindow();
            if (isTauri()) {
              void import("@tauri-apps/api/event")
                .then(({ emit }) => emit("app:navigate-settings", { page: "update" }))
                .catch((err: unknown) => console.error("[update] navigate-settings emit failed", err));
            }
          }
        }
      }
    );
  }
}

/** 启动调度器（幂等）：返回清理函数。仅主窗口调用（D-1 同款约束）。 */
export function startUpdateScheduler(): () => void {
  void maybeCheck();
  const timer = window.setInterval(() => void maybeCheck(), HOUR_MS);
  return () => window.clearInterval(timer);
}
