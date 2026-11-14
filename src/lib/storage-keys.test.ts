import { describe, expect, it } from "vitest";
import {
  BACKUP_FLAG_KEY,
  BACKUP_SNAPSHOT_KEY,
  CRASH_LOG_KEY,
  DEBUG_SYNC_KEY,
  LEGACY_LOG_KEY,
  LEGACY_MIRROR_BASELINE_KEY,
  LEGACY_STATE_KEY,
  MIGRATION_FLAG_KEY,
  MIRROR_BASELINE_KEY,
  PENDING_NAV_KEY,
  SCREEN_KEY_PREFIX,
  isMirroredStorageKey,
  notesTrashKey,
  screenLayoutKey,
  screenWidgetsKeyPrefix,
  widgetConfigKey
} from "./storage-keys";

describe("storage-keys 镜像契约", () => {
  it("focus-desk.* 的普通数据键进镜像", () => {
    expect(isMirroredStorageKey("focus-desk.notes.abc")).toBe(true);
    expect(isMirroredStorageKey("focus-desk.widget-config.abc.v1")).toBe(true);
    expect(isMirroredStorageKey("focus-desk.screen.0.widgets.home.v1")).toBe(true);
  });

  it("瞬态键与 legacy 快照不进镜像", () => {
    for (const key of [
      PENDING_NAV_KEY,
      MIGRATION_FLAG_KEY,
      BACKUP_FLAG_KEY,
      BACKUP_SNAPSHOT_KEY,
      CRASH_LOG_KEY,
      LEGACY_STATE_KEY,
      LEGACY_LOG_KEY,
      /* 镜像基线是本机派生态：随备份搬到新机器会让 local-wins 拿错基线。 */
      MIRROR_BASELINE_KEY,
      DEBUG_SYNC_KEY
    ]) {
      expect(isMirroredStorageKey(key), key).toBe(false);
    }
  });

  it("旧镜像键不在命名空间内，本来就不进镜像（迁移由 mirror-baseline 负责）", () => {
    expect(LEGACY_MIRROR_BASELINE_KEY).toBe("mirror:lastBaseline");
    expect(isMirroredStorageKey(LEGACY_MIRROR_BASELINE_KEY)).toBe(false);
    expect(MIRROR_BASELINE_KEY).toBe("focus-desk.mirror.lastBaseline");
  });

  it("键族 builder 与登记值一致（重构时拼错的护栏）", () => {
    expect(SCREEN_KEY_PREFIX).toBe("focus-desk.screen.");
    expect(screenLayoutKey("0", "home")).toBe("focus-desk.screen.0.widgets.home.v1");
    expect(screenWidgetsKeyPrefix("0")).toBe("focus-desk.screen.0.widgets.");
    expect(widgetConfigKey("w1")).toBe("focus-desk.widget-config.w1.v1");
    expect(notesTrashKey("n1")).toBe("focus-desk.notes.n1.trash");
  });

  it("损坏存证与非本应用键不进镜像", () => {
    expect(isMirroredStorageKey("focus-desk.settings.v1.corrupt-123")).toBe(false);
    expect(isMirroredStorageKey("other-app.settings")).toBe(false);
    expect(isMirroredStorageKey("focus-desk")).toBe(false);
  });
});
